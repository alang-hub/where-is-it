/**
 * 第六轮：离线时间线与在线建单幂等的回归测试
 *
 * 这一轮修的都是「本地看起来正常、换设备/断网才炸」的问题：
 *
 *  1. /sync/push 注释写着按 op.at 后写胜，代码却完全没用 at。
 *     旧操作按推送顺序执行，能把家人刚改的位置覆盖回去。
 *  2. 离线队列里「先创建、后移动」的事件时间全是服务端 now()，
 *     物品创建时间也被写成同步时间，历史时间线失真。
 *  3. 在线 POST /items 超时后切备用地址重试，服务端没有幂等键，
 *     会重复建一批物品。
 *  4. 在线请求实际已提交、响应丢失后转进离线队列，补发时又建一遍。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace, createPlace } from '../src/lib/places.ts';
import { createItem, appendEvent, getItem } from '../src/lib/items.ts';
import { sha256 } from '../src/lib/auth.ts';
import { loadAiConfigForDb, readAiConfigOverrides } from '../src/lib/ai.ts';
import { createApp } from '../src/app.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  return { db, home };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'finder-round6-'));
}

async function call(
  server: ReturnType<typeof createApp>,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await server.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function freshUser(server: ReturnType<typeof createApp>): Promise<string> {
  const r = await call(server, 'POST', '/api/auth/register', { name: '测试', pin: 'test123456' });
  assert.equal(r.status, 201);
  return (r.json.token as string) ?? '';
}

function push(
  server: ReturnType<typeof createApp>,
  token: string,
  ops: unknown[],
) {
  return call(server, 'POST', '/api/sync/push', { ops }, token);
}

describe('离线事件时间线（回归）', () => {
  test('create_item 的 at 写进 created_at 和 place 事件，而不是同步时间', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const base = Date.now() - 86_400_000;

      const r = await push(server, token, [
        {
          op_id: 'op-create-old',
          kind: 'create_item',
          at: base,
          payload: { name: '离线相机', place_id: home },
        },
      ]);
      assert.equal(r.status, 200);
      const result = (r.json.results as { ok: boolean; item?: { id: string } }[])[0]!;
      assert.equal(result.ok, true);
      assert.ok(result.item);
      const item = getItem(db, result.item!.id);
      assert.ok(item);
      assert.equal(item!.created_at, base, '物品入库时间应还原为离线操作时间');
      const ev = db
        .prepare('SELECT at FROM events WHERE item_id = ? ORDER BY id ASC LIMIT 1')
        .get(item!.id) as { at: number };
      assert.equal(ev.at, base, '创建事件时间应与客户端操作时间一致');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('同一批先创建后移动：move 不会被创建事件的「服务端 now」误判为旧操作', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const box = createPlace(db, { name: '抽屉', kind: 'container', parent_id: home });
      const base = Date.now() - 3_600_000;

      const created = await push(server, token, [
        {
          op_id: 'op-create-for-move',
          kind: 'create_item',
          at: base,
          payload: { name: '数据线', place_id: home },
        },
      ]);
      const item = (created.json.results as { item: { id: string } }[])[0]!.item;

      const moved = await push(server, token, [
        {
          op_id: 'op-move-after-create',
          kind: 'move_item',
          at: base + 60_000,
          payload: { item_id: item.id, to_place_id: box.id },
        },
      ]);
      const moveResult = (moved.json.results as { ok: boolean; replayed?: boolean }[])[0]!;
      assert.equal(moveResult.ok, true);
      assert.notEqual(moveResult.replayed, true, '刚创建后的移动不能被当成旧操作跳过');

      const after = getItem(db, item.id);
      assert.equal(after!.place_id, box.id, '应移动到抽屉');
      const evs = db
        .prepare('SELECT type, at FROM events WHERE item_id = ? ORDER BY id ASC')
        .all(item.id) as { type: string; at: number }[];
      assert.deepEqual(
        evs.map((e) => e.type),
        ['place', 'move'],
      );
      assert.deepEqual(
        evs.map((e) => e.at),
        [base, base + 60_000],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('服务端已有更新事件时，更旧的离线 move 被跳过且不覆盖新位置', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const room = createPlace(db, { name: '卧室', kind: 'room', parent_id: home });
      const other = createPlace(db, { name: '阳台', kind: 'room', parent_id: home });
      const item = createItem(db, { name: '遥控器', place_id: home });

      // 模拟家人刚在线把它挪到卧室（服务端事件时间 = 现在）
      appendEvent(db, item.id, 'move', { to_place: room.id, at: Date.now() + 10_000 });
      assert.equal(getItem(db, item.id)!.place_id, room.id);

      // 这台手机离线一小时，补发的旧 move 目标是阳台
      const r = await push(server, token, [
        {
          op_id: 'op-stale-move',
          kind: 'move_item',
          at: Date.now() - 3_600_000,
          payload: { item_id: item.id, to_place_id: other.id },
        },
      ]);
      const result = (r.json.results as { ok: boolean; replayed?: boolean }[])[0]!;
      assert.equal(result.ok, true, '旧操作应被安全丢弃，而不是让客户端无限重试');
      assert.equal(result.replayed, true);
      assert.equal(getItem(db, item.id)!.place_id, room.id, '不能被旧操作覆盖回阳台');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('在线建单幂等（回归）', () => {
  test('同一 request_id 重发两次只创建一批物品', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const body = {
        request_id: 'req-http-1',
        place_id: home,
        items: [{ name: '护照', category: '证件' }],
      };

      const first = await call(server, 'POST', '/api/items', body, token);
      assert.equal(first.status, 201);
      assert.equal((first.json.items as unknown[]).length, 1);
      assert.notEqual(first.json.replayed, true);

      const second = await call(server, 'POST', '/api/items', body, token);
      assert.equal(second.status, 201);
      assert.equal(second.json.replayed, true, '第二次应命中幂等记录');
      assert.equal(((second.json.items as { id: string }[])[0]!).id, ((first.json.items as { id: string }[])[0]!).id);

      const count = db
        .prepare('SELECT COUNT(*) AS c FROM items WHERE name = ? AND deleted_at IS NULL')
        .get('护照') as { c: number };
      assert.equal(count.c, 1, '重发不能变成两件');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('借出/归还同一个 request_id 不会重复落库', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const item = createItem(db, { name: '充电宝', place_id: home });

      const lendBody = { type: 'lend', to_person: '妈妈', request_id: 'req-event-lend' };
      const lend1 = await call(server, 'POST', `/api/items/${item.id}/event`, lendBody, token);
      assert.equal(lend1.status, 200);
      const lend2 = await call(server, 'POST', `/api/items/${item.id}/event`, lendBody, token);
      assert.equal(lend2.status, 200);
      assert.equal(lend2.json.lend_id, lend1.json.lend_id, '重发应返回同一笔借出');

      const lends = db.prepare('SELECT COUNT(*) AS c FROM lends WHERE item_id = ?').get(item.id) as {
        c: number;
      };
      assert.equal(lends.c, 1, '借出不能落两笔');
      const lendEvents = db
        .prepare("SELECT COUNT(*) AS c FROM events WHERE item_id = ? AND type = 'lend'")
        .get(item.id) as { c: number };
      assert.equal(lendEvents.c, 1, '借出不能写两条事件');

      const returnBody = { type: 'return', request_id: 'req-event-return' };
      const ret1 = await call(server, 'POST', `/api/items/${item.id}/event`, returnBody, token);
      assert.equal(ret1.status, 200);
      const ret2 = await call(server, 'POST', `/api/items/${item.id}/event`, returnBody, token);
      assert.equal(ret2.status, 200);
      const open = db
        .prepare('SELECT COUNT(*) AS c FROM lends WHERE item_id = ? AND returned_at IS NULL')
        .get(item.id) as { c: number };
      assert.equal(open.c, 0);
      const returns = db
        .prepare("SELECT COUNT(*) AS c FROM events WHERE item_id = ? AND type = 'return'")
        .get(item.id) as { c: number };
      assert.equal(returns.c, 1, '归还不能写两条事件');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('在线借出已提交但响应丢失，离线补发能认领', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const item = createItem(db, { name: '雨伞', place_id: home });

      const first = await call(
        server,
        'POST',
        `/api/items/${item.id}/event`,
        { type: 'lend', to_person: '爸爸', request_id: 'req-event-reclaim' },
        token,
      );
      assert.equal(first.status, 200);

      const r = await push(server, token, [
        {
          op_id: 'op-reclaim-lend',
          kind: 'lend',
          at: Date.now(),
          payload: {
            item_id: item.id,
            to_person: '爸爸',
            client_request_id: 'req-event-reclaim',
          },
        },
      ]);
      const result = (r.json.results as { ok: boolean }[])[0]!;
      assert.equal(result.ok, true);
      const lends = db.prepare('SELECT COUNT(*) AS c FROM lends WHERE item_id = ?').get(item.id) as {
        c: number;
      };
      assert.equal(lends.c, 1, '补发不能再借出一笔');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('在线批次提交成功但响应丢失时，离线队列能认领已有物品', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const body = {
        request_id: 'req-http-2',
        place_id: home,
        items: [
          { name: '甲', category: '其他' },
          { name: '乙', category: '其他' },
        ],
      };
      const first = await call(server, 'POST', '/api/items', body, token);
      assert.equal(first.status, 201);
      const ids = (first.json.items as { id: string }[]).map((i) => i.id);

      // 模拟客户端没收到响应，把第二条转进离线队列
      const r = await push(server, token, [
        {
          op_id: 'op-reclaim-2',
          kind: 'create_item',
          at: Date.now(),
          payload: {
            name: '乙',
            category: '其他',
            place_id: home,
            client_request_id: 'req-http-2',
            client_item_index: 1,
          },
        },
      ]);
      const result = (r.json.results as { ok: boolean; item?: { id: string } }[])[0]!;
      assert.equal(result.ok, true);
      assert.equal(result.item!.id, ids[1], '应复用在线批次里已创建的第二件');
      const count = db
        .prepare('SELECT COUNT(*) AS c FROM items WHERE deleted_at IS NULL')
        .get() as { c: number };
      assert.equal(count.c, 2, '补发不能把乙再建一遍');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AI 接口配置（设置页）', () => {
  test('owner 保存 Key 后接口只回显掩码，配置写入 settings 表并立即可读', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const fullKey = 'sk-1234567890abcdef';

      const before = await call(server, 'GET', '/api/admin/ai-config', undefined, token);
      assert.equal(before.status, 200);

      const saved = await call(
        server,
        'PUT',
        '/api/admin/ai-config',
        { api_key: fullKey, base_url: 'https://example.com/v1' },
        token,
      );
      assert.equal(saved.status, 200);
      assert.equal(saved.json.configured, true);
      assert.equal(saved.json.base_url, 'https://example.com/v1');
      assert.ok(!JSON.stringify(saved.json).includes(fullKey), '完整 Key 绝不能回显');

      const row = db
        .prepare("SELECT value FROM settings WHERE key = 'ai_config'")
        .get() as { value: string } | undefined;
      assert.ok(row, '配置应写入 settings 表');
      assert.ok(row!.value.includes(fullKey), '数据库里保存的是完整 Key，供服务端调用');

      const cfg = loadAiConfigForDb(db, {} as NodeJS.ProcessEnv);
      assert.equal(cfg.apiKey, fullKey);
      assert.equal(cfg.baseUrl, 'https://example.com/v1');

      const cleared = await call(server, 'PUT', '/api/admin/ai-config', { clear_key: true }, token);
      assert.equal(cleared.status, 200);
      const afterClear = readAiConfigOverrides(db);
      assert.equal(afterClear.apiKey, undefined, '清除 Key 后应回落到部署环境变量');
      assert.equal(afterClear.baseUrl, 'https://example.com/v1', '清 Key 不应顺手清掉接口地址');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('离线改名（第 7 轮前端联动）', () => {
  test('rename_item 不因家人后来移动过位置而被判过期，备注和分类也要保存', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const item = createItem(db, { name: '旧名字', place_id: home, note: '旧备注' });
      const box = createPlace(db, { name: '新抽屉', kind: 'container', parent_id: home });
      // 家人后来移动了这件东西：item_current.last_at 比离线改名操作更新
      appendEvent(db, item.id, 'move', { to_place: box.id });

      const r = await push(server, token, [
        {
          op_id: 'op-rename-with-note',
          kind: 'rename_item',
          at: Date.now() - 3_600_000,
          payload: { item_id: item.id, name: '新名字', category: '工具', note: '新备注' },
        },
      ]);
      const result = (r.json.results as { ok: boolean; replayed?: boolean; error?: string }[])[0]!;
      assert.equal(result.ok, true);
      assert.equal(result.replayed, undefined, '改名不该被位置事件的时间戳丢弃');

      const row = db.prepare('SELECT name, category, note FROM items WHERE id = ?').get(item.id) as {
        name: string;
        category: string;
        note: string | null;
      };
      assert.equal(row.name, '新名字');
      assert.equal(row.category, '工具');
      assert.equal(row.note, '新备注', '离线改名必须把备注一起同步，不能只改名字');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('上传文件不产生孤儿（回归）', () => {
  test('新建位置失败时，刚落盘的照片会被删掉', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const png = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
        'hex',
      );
      const form = new FormData();
      form.append('name', '不存在的柜子');
      form.append('parent_id', 'pl_missing_parent');
      form.append('photo', new File([png], 'x.png', { type: 'image/png' }));

      const res = await server.request('/api/places', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      // 父位置不存在是业务错误（404），不应变成 500
      assert.equal(res.status, 404);
      const photosDir = join(dir, 'photos');
      assert.equal(existsSync(photosDir) && readdirSync(photosDir).length > 0, false, '失败请求不能留下照片');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('统计口径与脏缓存（回归）', () => {
  test('丢弃物品不再进入 AI 准确率分母', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const ai = createItem(db, { name: 'AI 护照', place_id: home, name_source: 'ai' });
      createItem(db, { name: '手工雨伞', place_id: home, name_source: 'manual' });
      appendEvent(db, ai.id, 'discard');

      const stats = await call(server, 'GET', '/api/ai/stats', undefined, token);
      assert.equal(stats.status, 200);
      assert.equal(stats.json.items_total, 1, 'AI 统计应排除已丢弃物品');

      const insights = await call(server, 'GET', '/api/ai/insights', undefined, token);
      assert.equal(insights.status, 200);
      assert.equal(insights.json.total_items, 1, '洞察总数应排除已丢弃物品');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ask_cache 里一条损坏 JSON 不会把 /api/ai/ask 变成 500', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const q = '测试缓存';
      const qHash = `ask:${sha256(q.toLowerCase())}`;
      db.prepare('INSERT INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?, ?, ?, ?)').run(
        qHash,
        '旧答案',
        '这不是 JSON',
        Date.now(),
      );

      const r = await call(server, 'POST', '/api/ai/ask', { q }, token);
      assert.equal(r.status, 200, '脏缓存应被删掉重算，而不是 500');
      const row = db.prepare('SELECT COUNT(*) AS c FROM ask_cache WHERE q_hash = ?').get(qHash) as {
        c: number;
      };
      assert.equal(row.c, 0, '损坏的缓存行应被清理');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
