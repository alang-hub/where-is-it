/**
 * 第四轮复查的回归测试
 *
 * 这一轮不是「假想的边界」，都是读代码时能复现的真问题：
 *  1. op_log 只留 7 天：离线超过 7 天的手机回来补发，会重复建单
 *  2. note/photo/kind 等字段传对象或数字 → SQLite TypeError → 500
 *  3. 搜索词里的 % / _ 被当成 LIKE 通配符，搜「%」能命中整个库
 *  4. AI 环境变量填错（DAILY_AI_LIMIT=abc）→ NaN，AI 静默永久不可用
 *  5. 给不存在的物品传照片 → 先落盘再 404，留下孤儿文件
 *  6. /places/:id/items 固定 200 条且没有游标 → 大位置静默截断
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace, createPlace, updatePlace } from '../src/lib/places.ts';
import {
  createItem,
  appendEvent,
  listItems,
  updateItem,
  lendItem,
} from '../src/lib/items.ts';
import { cleanup } from '../src/lib/cleanup.ts';
import { loadAiConfig } from '../src/lib/ai.ts';
import { createApp } from '../src/app.ts';

const DAY = 86_400_000;

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  return { db, home };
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
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function freshUser(server: ReturnType<typeof createApp>) {
  const r = await call(server, 'POST', '/api/auth/register', {
    name: '测试',
    pin: 'test123456',
  });
  return r.json.token as string;
}

/* ────────────────── 1. 幂等日志保留期 ────────────────── */

describe('op_log 要覆盖离线队列的有效期（回归）', () => {
  test('离线 8 天后重发的 op_id 仍能命中幂等日志', () => {
    const db = openDb(':memory:');
    const now = Date.now();
    db.prepare('INSERT INTO op_log (op_id, kind, result, applied_at) VALUES (?,?,?,?)').run(
      'offline-8d',
      'create_item',
      '{"id":"it_x"}',
      now - 8 * DAY,
    );
    db.prepare('INSERT INTO op_log (op_id, kind, result, applied_at) VALUES (?,?,?,?)').run(
      'too-old',
      'create_item',
      null,
      now - 200 * DAY,
    );

    const s = cleanup(db);

    // 7 天版本会把它一起删掉，手机回来补发时同一件东西被建第二遍
    assert.equal(s.op_log_deleted, 1, '只该删 200 天前的那条');
    const row = db.prepare('SELECT op_id FROM op_log WHERE op_id = ?').get('offline-8d');
    assert.ok(row, '8 天前的幂等记录必须还在');
  });
});

/* ────────────────── 2. 脏字段类型不能 500 ────────────────── */

describe('JSON 脏字段一律 400，不把 TypeError 漏成 500（回归）', () => {
  test('appendEvent 的 note 传对象 → 400', () => {
    const { db, home } = freshDb();
    const it = createItem(db, { name: '护照', place_id: home });
    assert.throws(
      () => appendEvent(db, it.id, 'discard', { note: { a: 1 } as unknown as string }),
      /备注必须是文字/,
    );
  });

  test('appendEvent 的 to_place 传数字 → 400', () => {
    const { db, home } = freshDb();
    const it = createItem(db, { name: '护照', place_id: home });
    assert.throws(
      () => appendEvent(db, it.id, 'move', { to_place: 123 as unknown as string }),
      /目标位置参数不合法/,
    );
  });

  test('createItem 的 note/photo 传对象 → 400', () => {
    const { db, home } = freshDb();
    assert.throws(
      () => createItem(db, { name: '护照', place_id: home, note: {} as unknown as string }),
      /备注必须是文字/,
    );
    assert.throws(
      () => createItem(db, { name: '护照', place_id: home, photo: {} as unknown as string }),
      /照片字段必须是文字/,
    );
  });

  test('createItem 的 ai_confidence 传字符串 → 400', () => {
    const { db, home } = freshDb();
    assert.throws(
      () =>
        createItem(db, {
          name: '护照',
          place_id: home,
          ai_confidence: '0.9' as unknown as number,
        }),
      /置信度必须是数字/,
    );
  });

  test('updateItem 的 photo 传数组 → 400', () => {
    const { db, home } = freshDb();
    const it = createItem(db, { name: '护照', place_id: home });
    assert.throws(
      () => updateItem(db, it.id, { photo: [] as unknown as string }),
      /照片字段必须是文字/,
    );
  });

  test('updatePlace 的 note/kind/photo 传对象 → 400', () => {
    const { db } = freshDb();
    const p = createPlace(db, { name: '盒子' });
    assert.throws(() => updatePlace(db, p.id, { note: {} as unknown as string }), /位置说明必须是文字/);
    assert.throws(() => updatePlace(db, p.id, { kind: {} as unknown as string }), /位置类型必须是文字/);
    assert.throws(() => updatePlace(db, p.id, { photo: {} as unknown as string }), /位置照片必须是文件名/);
  });

  test('借出时 due_at 是字符串 → 400（不能存进去变成 NaN 天）', () => {
    const { db, home } = freshDb();
    const it = createItem(db, { name: '相机', place_id: home });
    assert.throws(
      () => lendItem(db, it.id, { to_person: '妈妈', due_at: '明天' as unknown as number }),
      /约定归还时间不合法/,
    );
  });

  test('HTTP：事件 note 传对象是 400，不是 500', async () => {
    const db = openDb(':memory:');
    ensureRootPlace(db);
    const server = createApp({ db, dataDir: tempDir() });
    const token = await freshUser(server);
    const home = await call(server, 'POST', '/api/places', { name: '家', kind: 'house' }, token);
    const pid = (home.json.place as { id: string }).id;
    const created = await call(server, 'POST', '/api/items', { name: '护照', place_id: pid }, token);
    const id = (created.json.items as { id: string }[])[0]!.id;

    const r = await call(server, 'POST', `/api/items/${id}/event`, { type: 'discard', note: {} }, token);
    assert.equal(r.status, 400, `应该是 400，实际 ${r.status}`);
    assert.match(String(r.json.error), /备注必须是文字/);
  });
});

/* ────────────────── 3. LIKE 通配符 ────────────────── */

describe('搜索里的 % / _ 是字面字符，不是通配符（回归）', () => {
  test('搜「%」不能命中所有东西', () => {
    const { db, home } = freshDb();
    createItem(db, { name: '护照', place_id: home });
    createItem(db, { name: '充电线', place_id: home });

    assert.equal(listItems(db, { q: '%', limit: 50 }).items.length, 0);
    assert.equal(listItems(db, { q: '_', limit: 50 }).items.length, 0);
  });

  test('搜「100%」只命中名字里真的有 100% 的', () => {
    const { db, home } = freshDb();
    createItem(db, { name: '100%纯棉毛巾', place_id: home });
    createItem(db, { name: '毛巾', place_id: home });

    const r = listItems(db, { q: '100%', limit: 50 });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0]!.name, '100%纯棉毛巾');
  });

  test('反斜杠也按字面处理，不会让 ESCAPE 语法出错', () => {
    const { db, home } = freshDb();
    createItem(db, { name: 'A\\B 转接头', place_id: home });
    createItem(db, { name: '普通转接头', place_id: home });
    assert.doesNotThrow(() => listItems(db, { q: '\\', limit: 50 }));
  });
});

/* ────────────────── 4. AI 环境变量 NaN ────────────────── */

describe('AI 环境变量填错时回落到默认值（回归）', () => {
  test('DAILY_AI_LIMIT=abc / AI_TIMEOUT_MS=abc', () => {
    const cfg = loadAiConfig({
      DAILY_AI_LIMIT: 'abc',
      AI_TIMEOUT_MS: 'abc',
    } as NodeJS.ProcessEnv);
    assert.equal(cfg.dailyLimit, 300);
    assert.equal(cfg.timeoutMs, 25_000);
  });

  test('显式 0 可以关闭额度；负数超时回落默认', () => {
    const cfg = loadAiConfig({
      DAILY_AI_LIMIT: '0',
      AI_TIMEOUT_MS: '-5',
    } as NodeJS.ProcessEnv);
    assert.equal(cfg.dailyLimit, 0);
    assert.equal(cfg.timeoutMs, 25_000);
  });
});

/* ────────────────── 5. 照片接口先校验物品 ────────────────── */

describe('给不存在的物品传照片不能留下孤儿文件（回归）', () => {
  test('404 时照片目录不产生文件', async () => {
    const dir = tempDir();
    const db = openDb(':memory:');
    ensureRootPlace(db);
    const server = createApp({ db, dataDir: dir });
    const token = await freshUser(server);

    const fd = new FormData();
    fd.append('photo', new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }));
    const res = await server.request('/api/items/it_not_exists/photo', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: fd,
    });

    assert.equal(res.status, 404);
    const photos = join(dir, 'photos');
    assert.equal(existsSync(photos) ? readdirSync(photos).length : 0, 0);
    rmSync(dir, { recursive: true, force: true });
  });
});

/* ────────────────── 6. 位置物品分页 ────────────────── */

describe('/places/:id/items 超过 200 条要能继续翻（回归）', () => {
  test('返回 next_cursor，第二页不重复', async () => {
    const db = openDb(':memory:');
    ensureRootPlace(db);
    const server = createApp({ db, dataDir: tempDir() });
    const token = await freshUser(server);
    const home = await call(server, 'POST', '/api/places', { name: '家', kind: 'house' }, token);
    const pid = (home.json.place as { id: string }).id;

    for (let i = 0; i < 3; i++) {
      await call(server, 'POST', '/api/items', { name: `物品${i}`, place_id: pid }, token);
    }

    const p1 = await call(server, 'GET', `/api/places/${pid}/items?limit=2`, undefined, token);
    const first = p1.json.items as { id: string }[];
    assert.equal(first.length, 2);
    assert.ok(p1.json.next_cursor, '第一页之后应该还有游标');

    const p2 = await call(
      server,
      'GET',
      `/api/places/${pid}/items?limit=2&cursor=${encodeURIComponent(String(p1.json.next_cursor))}`,
      undefined,
      token,
    );
    const second = p2.json.items as { id: string }[];
    assert.equal(second.length, 1);
    assert.equal(p2.json.next_cursor, null);
    assert.equal(new Set([...first, ...second].map((x) => x.id)).size, 3);
  });
});

/* ────────────────── 工具 ────────────────── */

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'whereisit-test-'));
  tempDirs.push(d);
  return d;
}

process.on('exit', () => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响测试结果 */
    }
  }
});
