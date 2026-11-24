/**
 * 第五轮：五个优化项的回归测试
 *
 *  1. 请求体没有服务端上限（Caddy 只在反代路径上兜底）
 *  2. createItems / 整柜搬迁逐条清 ask_cache
 *  3. recordChanges 批量写 changes
 *  4. Web 管理页位置物品只显示前 200 件，没有下一页
 *  5. getItemHistory 的冗余条件 / static 的死判断
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setDb, recordChanges, withBatchedAskInvalidation } from '../src/db/index.ts';
import { ensureRootPlace, createPlace, updatePlace } from '../src/lib/places.ts';
import { createItem, createItems, getItemHistory, appendEvent, lendItem, returnItem } from '../src/lib/items.ts';
import { createApp } from '../src/app.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  return { db, home };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'finder-round5-'));
}

function seedAskCache(db: ReturnType<typeof openDb>, n: number) {
  const stmt = db.prepare(
    'INSERT INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?, ?, ?, ?)',
  );
  for (let i = 0; i < n; i++) stmt.run(`ask:${i}`, 'answer', '{}', 1000 + i);
  stmt.run('rec:photo-1', '识别结果', '{}', 1000);
}

function askCount(db: ReturnType<typeof openDb>, prefix: string) {
  return (
    db.prepare('SELECT COUNT(*) AS c FROM ask_cache WHERE q_hash LIKE ?').get(`${prefix}%`) as {
      c: number;
    }
  ).c;
}

async function freshUser(server: ReturnType<typeof createApp>) {
  const res = await server.request('/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '测试', pin: 'test123456' }),
  });
  return ((await res.json()) as { token: string }).token;
}

/* ────────────────── 1. 请求体上限 ────────────────── */

describe('请求体大小限制（新增）', () => {
  test('登录/注册这类匿名接口超过 64KB → 413，而不是整包读进内存', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const huge = JSON.stringify({
        name: '测试',
        pin: 'test123456',
        pad: 'x'.repeat(70 * 1024),
      });
      const res = await server.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: huge,
      });
      assert.equal(res.status, 413);
      const json = (await res.json()) as { error?: string };
      assert.match(json.error ?? '', /太大/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('其它接口超过 30MB → 413（Caddy 被绕过时仍有防线）', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const huge = JSON.stringify({ pad: 'x'.repeat(31 * 1024 * 1024) });
      const res = await server.request('/api/places', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: huge,
      });
      assert.equal(res.status, 413);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ────────────────── 2. 批量写入 ────────────────── */

describe('批量写 changes / 合并 ask 缓存失效（新增）', () => {
  test('recordChanges 写 N 条 change，只留 rec: 缓存', () => {
    const { db } = freshDb();
    seedAskCache(db, 3);

    const inserted = recordChanges(db, 'item', ['it_a', 'it_b', 'it_c'], 'upsert', 2000);
    assert.equal(inserted, 3);
    const rows = db
      .prepare("SELECT entity_id FROM changes WHERE entity = 'item' ORDER BY id")
      .all() as { entity_id: string }[];
    assert.deepEqual(
      rows.map((r) => r.entity_id),
      ['it_a', 'it_b', 'it_c'],
    );
    assert.equal(askCount(db, 'ask:'), 0, '位置相关答案必须失效');
    assert.equal(askCount(db, 'rec:'), 1, '图片识别缓存与位置无关，保留');
  });

  test('传空列表不写库，也不误清问答缓存', () => {
    const { db } = freshDb();
    seedAskCache(db, 1);
    assert.equal(recordChanges(db, 'item', [], 'upsert', 2000), 0);
    assert.equal(askCount(db, 'ask:'), 1);
  });

  test('withBatchedAskInvalidation 在整批结束后才清缓存', () => {
    const { db } = freshDb();
    seedAskCache(db, 2);
    db.prepare('DELETE FROM changes').run();
    withBatchedAskInvalidation(db, () => {
      recordChanges(db, 'item', ['it_1'], 'upsert', 2000);
      recordChanges(db, 'item', ['it_2'], 'upsert', 2001);
    });
    assert.equal(askCount(db, 'ask:'), 0);
    assert.equal(askCount(db, 'rec:'), 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM changes').get() as { c: number }).c, 2);
  });

  test('createItems 批量导入后问答缓存同样失效', () => {
    const { db, home } = freshDb();
    seedAskCache(db, 2);
    db.prepare('DELETE FROM changes').run();
    const created = createItems(
      db,
      [
        { name: '螺丝刀', place_id: home },
        { name: '胶带', place_id: home },
        { name: '电池', place_id: home },
      ],
      home,
    );
    assert.equal(created.length, 3);
    assert.equal(askCount(db, 'ask:'), 0);
    assert.equal(askCount(db, 'rec:'), 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM changes').get() as { c: number }).c, 3);
  });

  test('整柜搬迁：子树里每件物品都补 item change', () => {
    const { db, home } = freshDb();
    const cabinet = createPlace(db, { parent_id: home, name: '工具柜', kind: 'cabinet' });
    const target = createPlace(db, { parent_id: home, name: '储藏间', kind: 'room' });
    for (const name of ['钳子', '扳手', '电钻']) {
      createItem(db, { name, place_id: cabinet.id });
    }
    db.prepare('DELETE FROM changes').run();
    seedAskCache(db, 1);

    const moved = updatePlace(db, cabinet.id, { parent_id: target.id });
    assert.equal(moved.affectedItems, 3);
    const itemChanges = db
      .prepare("SELECT COUNT(*) AS c FROM changes WHERE entity = 'item'")
      .get() as { c: number };
    assert.equal(itemChanges.c, 3, '三件物品都要有新路径的同步记录');
    assert.equal(askCount(db, 'ask:'), 0, '路径变了，旧答案必须失效');
  });

  test('父位置改名后，子位置自己也要收到 place change', () => {
    const { db, home } = freshDb();
    const parent = createPlace(db, { parent_id: home, name: '旧柜子', kind: 'cabinet' });
    const child = createPlace(db, { parent_id: parent.id, name: '上层', kind: 'shelf' });
    db.prepare('DELETE FROM changes').run();

    updatePlace(db, parent.id, { name: '新柜子' });

    const changed = new Set(
      (db.prepare("SELECT entity_id FROM changes WHERE entity = 'place'").all() as {
        entity_id: string;
      }[]).map((r) => r.entity_id),
    );
    assert.ok(changed.has(parent.id), '父位置本身要同步');
    assert.ok(changed.has(child.id), '否则客户端里子位置的 path 还停在旧名字');
  });
});

/* ────────────────── 3. Web 管理页分页 ────────────────── */

describe('Web 管理页位置物品加载更多（新增）', () => {
  test('页面包含 loadMoreBtn，不再显示「只列出最近 200 件」', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const res = await server.request('/admin');
      const html = await res.text();
      assert.ok(html.includes('loadMoreBtn'), '要有加载更多按钮');
      assert.ok(html.includes('loadMorePlace'), '要有追加下一页的实现');
      assert.ok(!html.includes('只列出最近 200 件'), '旧的截断提示应已移除');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ────────────────── 4. 脏 JSON 与短列表 ────────────────── */

describe('合法但类型不对的 JSON 不能 500（回归）', () => {
  test('登录体传 null → 400「请填写名字和密码」，不是 500', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const res = await server.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });
      assert.equal(res.status, 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('新建物品体传 null → 400，不是 TypeError 500', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: 'null',
      });
      assert.equal(res.status, 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('items 数组里混入 null → 400，不是展开 null 崩成 500', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ items: [{ name: '正常物品' }, null], place_id: null }),
      });
      assert.equal(res.status, 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('批量贴纸 place_ids 不是数组 → 400', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/places/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ place_ids: 'pl_x' }),
      });
      assert.equal(res.status, 400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('增量同步的游标回退（新增）', () => {
  test('全新客户端 since=0，但最早的变更已被清理时也要全量', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    createItem(db, { name: '户口本', place_id: home });
    // 模拟 cleanup 删掉了最早的 change（比如 30 天前的根位置创建）
    db.prepare('DELETE FROM changes WHERE id = (SELECT MIN(id) FROM changes)').run();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/sync?since=0', {
        headers: { authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as { needs_full_sync: boolean; items: { name: string }[] };
      assert.equal(json.needs_full_sync, true, '否则新手机只同步到最近 30 天的变更');
      assert.ok(json.items.some((it) => it.name === '户口本'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('changes 表为空时全量同步的 cursor 回到 0，不沿用旧大游标', async () => {
    const { db } = freshDb();
    const dir = tempDir();
    db.prepare('DELETE FROM changes').run();
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/sync?since=999999', {
        headers: { authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as { needs_full_sync: boolean; cursor: number };
      assert.equal(json.needs_full_sync, true);
      assert.equal(json.cursor, 0, '之后新增的 change 才不会被 id > since 过滤掉');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('客户端游标比服务端最大 change id 还大时，必须触发全量同步', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    createItem(db, { name: '护照', place_id: home });
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      // 模拟「服务端从旧备份恢复」：客户端游标还在很前面
      const res = await server.request('/api/sync?since=999999', {
        headers: { authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as { needs_full_sync: boolean; items: { name: string }[] };
      assert.equal(json.needs_full_sync, true);
      assert.ok(json.items.some((it) => it.name === '护照'), '全量快照要包含现有物品');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('搜索建议与超期清单（回归）', () => {
  test('suggest 把 % 当字面量，不会把所有东西都列出来', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    createItem(db, { name: '螺丝刀', place_id: home });
    createItem(db, { name: '胶带', place_id: home });
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/suggest?q=%25', {
        headers: { authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as { items: string[] };
      assert.deepEqual(json.items, [], '% 不能当通配符');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('标记丢弃的东西不再出现在「长期没动」清单里', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    const item = createItem(db, { name: '旧数据线', place_id: home });
    appendEvent(db, item.id, 'discard', { actor_id: null });
    // 把事件时间整体挪到一年前，否则刚发生的事件会因为它「最近动过」而被排除
    db.prepare('UPDATE events SET at = ? WHERE item_id = ?').run(Date.now() - 400 * 86_400_000, item.id);
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);
      const res = await server.request('/api/stale-items?days=365', {
        headers: { authorization: `Bearer ${token}` },
      });
      const json = (await res.json()) as { items: { id: string }[] };
      assert.ok(!json.items.some((x) => x.id === item.id), '丢弃的东西不该再劝人断舍离');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('丢弃的物品不计入 stats，也不进导出清单', async () => {
    const { db, home } = freshDb();
    const dir = tempDir();
    const item = createItem(db, { name: '不要的箱子', place_id: home });
    appendEvent(db, item.id, 'discard', { actor_id: null });
    try {
      const server = createApp({ db, dataDir: dir });
      const token = await freshUser(server);

      const statsRes = await server.request('/api/stats', {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(((await statsRes.json()) as { items: number }).items, 0);

      const exportRes = await server.request('/api/export?format=json', {
        headers: { authorization: `Bearer ${token}` },
      });
      const exported = (await exportRes.json()) as { count: number; items: { 名称: string }[] };
      assert.equal(exported.count, 0);
      assert.ok(!exported.items.some((x) => x.名称 === '不要的箱子'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ────────────────── 5. 状态机一致性 ────────────────── */

describe('借出记录与事件流保持一致（回归）', () => {
  test('已丢弃的东西不能归还，且借出记录不能被提前关掉', () => {
    const { db, home } = freshDb();
    const item = createItem(db, { name: '借出去的伞', place_id: home });
    lendItem(db, item.id, { to_person: '妈妈' });
    appendEvent(db, item.id, 'discard', {});

    // 丢弃会主动结束这笔借出（这是正常路径）
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS c FROM lends WHERE item_id = ? AND returned_at IS NULL').get(item.id) as {
        c: number;
      }).c,
      0,
      '丢弃应自动关掉未归还的借出记录',
    );

    // 模拟旧版本留下的脏数据：物品已丢弃，但借出记录还是 open。
    // 归还必须先被挡住，不能先 UPDATE 再让 appendEvent 抛错。
    db.prepare('UPDATE lends SET returned_at = NULL WHERE item_id = ?').run(item.id);
    assert.throws(() => returnItem(db, item.id, {}), /已经标记丢弃/);
    assert.ok(
      (db.prepare('SELECT id FROM lends WHERE item_id = ? AND returned_at IS NULL').get(item.id) as
        | { id: number }
        | undefined),
      '失败时借出记录必须仍然保持未归还，不能留下半截状态',
    );
  });

  test('归还备注类型不对时，先报错再动借出记录', () => {
    const { db, home } = freshDb();
    const item = createItem(db, { name: '相机', place_id: home });
    lendItem(db, item.id, { to_person: '同学' });

    assert.throws(
      () => returnItem(db, item.id, { note: { bad: true } as unknown as string }),
      /备注/,
    );
    assert.ok(
      (db.prepare('SELECT id FROM lends WHERE item_id = ? AND returned_at IS NULL').get(item.id) as
        | { id: number }
        | undefined),
      '校验失败时借出记录必须还在',
    );
  });
});

/* ────────────────── 6. 历史查询去冗余 ────────────────── */
describe('getItemHistory 去冗余条件（回归）', () => {
  test('时间线仍返回全部事件，路径可解析', () => {
    const { db, home } = freshDb();
    const box = createPlace(db, { parent_id: home, name: '收纳盒', kind: 'box' });
    const item = createItem(db, { name: '钥匙', place_id: box.id });
    const history = getItemHistory(db, item.id);
    assert.ok(history.length >= 1);
    assert.equal(history[0].item_id, item.id);
    assert.equal(history[0].path_to, '家 › 收纳盒');
  });
});
