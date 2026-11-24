/**
 * 软删除与类型校验的回归测试
 *
 * 这两组都是「实测出来的真 bug」，不是假想的边界：
 *
 * 1. 软删除的物品仍然计入位置件数
 *    —— item_current 视图只有事件流推导出的位置，不含 deleted_at。
 *    直接 COUNT(*) 会把删掉的东西算进去，于是：
 *      · 位置卡片写「3 件」，点进去只有 1 件
 *      · 明明删光了，删位置却报「这个位置里还有 2 件东西」
 *
 * 2. JSON 请求体里字段类型不对 → 500
 *    —— 可选链 body.q?.trim() 只挡 null/undefined，挡不住类型错误。
 *    发 {"q": 123} 就是 TypeError → 「服务器内部错误」，
 *    真实原因（类型不对）被藏起来，排查方向从一开始就错。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.ts';
import { createApp } from '../src/app.ts';
import { createPlace, deletePlace, getPlaceTree, updatePlace } from '../src/lib/places.ts';
import {
  createItem,
  deleteItem,
  getItem,
  restoreItem,
  listItems,
  appendEvent,
  lendItem,
  getOpenLends,
} from '../src/lib/items.ts';

function setup() {
  const db = openDb(':memory:');
  const home = createPlace(db, { name: '家', kind: 'house' });
  return { db, home };
}

describe('位置件数不含软删除物品（回归）', () => {
  test('删掉一件后，父位置和子位置的计数都减 1', () => {
    const { db, home } = setup();
    const room = createPlace(db, { name: '卧室', kind: 'room', parent_id: home.id });
    const a = createItem(db, { name: '护照', place_id: room.id });
    const b = createItem(db, { name: '户口本', place_id: room.id });

    let tree = getPlaceTree(db)[0]!;
    assert.equal(tree.item_count, 2);
    assert.equal(tree.children[0]!.item_count, 2);

    deleteItem(db, b.id);

    tree = getPlaceTree(db)[0]!;
    assert.equal(tree.item_count, 1, '家 的计数应变成 1');
    assert.equal(tree.children[0]!.item_count, 1, '卧室 的计数应变成 1');
    // a 还在，别把活着的也一起排除了
    assert.ok(getItem(db, a.id));
  });

  test('东西删光后，位置能真的删掉', () => {
    const { db, home } = setup();
    const box = createPlace(db, { name: '收纳盒', kind: 'container', parent_id: home.id });
    const it = createItem(db, { name: '旧充电器', place_id: box.id });

    deleteItem(db, it.id);

    // 之前这一步会抛「这个位置里还有 1 件东西」，但列表里已经看不到那件
    assert.doesNotThrow(() => deletePlace(db, box.id));
  });

  test('恢复的物品会重新计入计数', () => {
    const { db, home } = setup();
    const it = createItem(db, { name: '护照', place_id: home.id });
    deleteItem(db, it.id);
    assert.equal(getPlaceTree(db)[0]!.item_count, 0);

    restoreItem(db, it.id);
    assert.equal(getPlaceTree(db)[0]!.item_count, 1);
  });

  test('标记丢弃的物品也不计入（和软删除分开两回事）', () => {
    const { db, home } = setup();
    const it = createItem(db, { name: '坏掉的数据线', place_id: home.id });
    // 直接写一条 discard 事件，模拟 UI 上的「丢弃」
    db.prepare(
      `INSERT INTO events (item_id, type, from_place, to_place, actor_id, at, note)
       VALUES (?, 'discard', ?, NULL, NULL, ?, NULL)`,
    ).run(it.id, home.id, Date.now());

    assert.equal(getPlaceTree(db)[0]!.item_count, 0);
  });

  test('搬迁容器时 affectedItems 不含已删除的', () => {
    const { db, home } = setup();
    const room = createPlace(db, { name: '卧室', kind: 'room', parent_id: home.id });
    const kit = createPlace(db, { name: '厨房', kind: 'room', parent_id: home.id });
    const box = createPlace(db, { name: '蓝盒', kind: 'container', parent_id: room.id });

    const a = createItem(db, { name: '护照', place_id: box.id });
    const b = createItem(db, { name: '户口本', place_id: box.id });
    deleteItem(db, b.id);

    const r = updatePlace(db, box.id, { parent_id: kit.id }, null);
    assert.equal(r.affectedItems, 1, '只有 1 件活着的东西会跟着换路径');
    assert.ok(getItem(db, a.id)!.path.includes('厨房'));
  });
});

/* ────────────────── 类型校验 ────────────────── */

function app() {
  const db = openDb(':memory:');
  return { db, server: createApp({ db, dataDir: './.test-type-tmp' }) };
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
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json: json as Record<string, unknown> };
}

async function freshUser(server: ReturnType<typeof createApp>) {
  const r = await call(server, 'POST', '/api/auth/register', { name: '测试', pin: 'test123456' });
  return r.json.token as string;
}

describe('请求体字段类型不对时返回 400 而不是 500（回归）', () => {
  test('对话接口 q 传数字', async () => {
    const { server } = app();
    const token = await freshUser(server);
    const r = await call(server, 'POST', '/api/ai/chat', { q: 123 }, token);
    assert.equal(r.status, 400, '类型不对应该是 400');
    assert.match(String(r.json.error), /想找什么/);
  });

  test('对话接口 q 传对象', async () => {
    const { server } = app();
    const token = await freshUser(server);
    const r = await call(server, 'POST', '/api/ai/chat', { q: { a: 1 } }, token);
    assert.equal(r.status, 400);
  });

  test('问答接口 q 传数字', async () => {
    const { server } = app();
    const token = await freshUser(server);
    const r = await call(server, 'POST', '/api/ai/ask', { q: 123 }, token);
    assert.equal(r.status, 400);
  });

  test('注册 name / pin 传数字', async () => {
    const { server } = app();
    const a = await call(server, 'POST', '/api/auth/register', { name: 123, pin: 'abcdef1' });
    assert.equal(a.status, 400);
    const b = await call(server, 'POST', '/api/auth/register', { name: 'A', pin: 123456 });
    assert.equal(b.status, 400);
  });

  test('登录 name 传对象', async () => {
    const { server } = app();
    const r = await call(server, 'POST', '/api/auth/login', { name: {}, pin: 'abcdef1' });
    assert.equal(r.status, 400);
  });

  test('建物品 name 传数字 / 数组', async () => {
    const { server } = app();
    const token = await freshUser(server);
    const home = await call(server, 'POST', '/api/places', { name: '家', kind: 'house' }, token);
    const pid = (home.json.place as { id: string }).id;

    for (const bad of [123, [], {}, true]) {
      const r = await call(server, 'POST', '/api/items', { name: bad, place_id: pid }, token);
      assert.equal(r.status, 400, `name=${JSON.stringify(bad)} 应该 400`);
    }
  });

  test('建物品什么都没传 → 提示不能为空，而不是必须是文字', async () => {
    const { server } = app();
    const token = await freshUser(server);
    const r = await call(server, 'POST', '/api/items', {}, token);
    assert.equal(r.status, 400);
    assert.match(String(r.json.error), /不能为空/);
  });

  test('建位置 name 传数字', async () => {
    const { server } = app();
    const token = await freshUser(server);
    const r = await call(server, 'POST', '/api/places', { name: 123 }, token);
    assert.equal(r.status, 400);
  });
});

/* ────────────────── 翻页游标 ────────────────── */

describe('翻页游标坏了要报错，不能悄悄回到第一页（回归）', () => {
  test('正常游标能连续翻页且不重复', () => {
    const { db, home } = setup();
    for (let i = 0; i < 5; i++) createItem(db, { name: `物品${i}`, place_id: home.id });

    const p1 = listItems(db, { limit: 2 });
    const p2 = listItems(db, { limit: 2, cursor: p1.next_cursor });

    const ids = new Set([...p1.items, ...p2.items].map((x) => x.id));
    assert.equal(ids.size, 4, '两页之间不能有重复');
  });

  test('游标被截断（id 部分丢失）时抛 400，而不是重复第一页', () => {
    const { db, home } = setup();
    for (let i = 0; i < 5; i++) createItem(db, { name: `物品${i}`, place_id: home.id });

    const p1 = listItems(db, { limit: 2 });
    const broken = `${p1.items[0]!.created_at}|`; // 时间戳在，id 没了

    // 之前：解析失败 → 不加任何条件 → 原样返回第一页 →
    // 用户下拉十次看到的都是同样的内容，还以为库里就这些
    assert.throws(() => listItems(db, { limit: 2, cursor: broken }), /翻页参数不合法/);
  });

  test('完全乱写的游标同样抛错', () => {
    const { db, home } = setup();
    createItem(db, { name: '护照', place_id: home.id });
    assert.throws(() => listItems(db, { cursor: 'garbage' }), /翻页参数不合法/);
  });

  test('不传游标时照常返回第一页', () => {
    const { db, home } = setup();
    createItem(db, { name: '护照', place_id: home.id });
    assert.doesNotThrow(() => listItems(db, { limit: 10 }));
  });
});

/* ────────────────── 离线同步：脏操作不能整批打断 ────────────────── */

async function placeToken(server: ReturnType<typeof createApp>) {
  const token = await freshUser(server);
  const home = await call(server, 'POST', '/api/places', { name: '家', kind: 'house' }, token);
  return { token, pid: (home.json.place as { id: string }).id };
}

describe('离线补发：一条脏数据不该让整批失败（回归）', () => {
  test('ops 里混入 null，其余操作照常执行', async () => {
    const { server } = app();
    const { token, pid } = await placeToken(server);

    const r = await call(
      server,
      'POST',
      '/api/sync/push',
      {
        ops: [
          null,
          { op_id: 'good-1', kind: 'create_item', at: Date.now(), payload: { name: '护照', place_id: pid } },
        ],
      },
      token,
    );

    // 之前：null 触发 TypeError → 整批 500，good-1 永远补发不上去
    assert.equal(r.status, 200);
    const results = r.json.results as { op_id: string; ok: boolean }[];
    assert.equal(results.length, 2);
    assert.equal(results[0]!.ok, false);
    assert.equal(results[1]!.ok, true, '正常的那个必须成功');
  });

  test('缺 op_id 的操作被单独拒绝', async () => {
    const { server } = app();
    const { token } = await placeToken(server);
    const r = await call(server, 'POST', '/api/sync/push', { ops: [{}] }, token);
    assert.equal(r.status, 200);
    const first = (r.json.results as { ok: boolean; error: string }[])[0]!;
    assert.equal(first.ok, false);
    assert.match(first.error, /op_id/);
  });

  test('内部数据库错误不原样回给客户端', async () => {
    const { server } = app();
    const { token } = await placeToken(server);
    const r = await call(
      server,
      'POST',
      '/api/sync/push',
      { ops: [{ op_id: 'bad-sql', kind: 'create_item', at: Date.now(), payload: { place_id: 123 } }] },
      token,
    );
    const first = (r.json.results as { ok: boolean; error: string }[])[0]!;
    assert.equal(first.ok, false);
    assert.doesNotMatch(first.error, /SQLite|bound to|TypeError/i, '内部细节不该外泄');
  });

  test('同一 op_id 重发不重复入库', async () => {
    const { server } = app();
    const { token, pid } = await placeToken(server);
    const op = { op_id: 'dup-1', kind: 'create_item', at: Date.now(), payload: { name: '护照', place_id: pid } };

    await call(server, 'POST', '/api/sync/push', { ops: [op] }, token);
    const r2 = await call(server, 'POST', '/api/sync/push', { ops: [op] }, token);
    assert.equal((r2.json.results as { replayed?: boolean }[])[0]!.replayed, true);

    const list = await call(server, 'GET', '/api/items', undefined, token);
    assert.equal((list.json.items as unknown[]).length, 1, '重发不能变成两件');
  });
});

/* ────────────────── 丢弃后的物品不该还能被操作 ────────────────── */

describe('标记丢弃后不能继续搬运或借出（回归）', () => {
  function discarded() {
    const { db, home } = setup();
    const room = createPlace(db, { name: '卧室', kind: 'room', parent_id: home.id });
    const it = createItem(db, { name: '坏数据线', place_id: home.id });
    appendEvent(db, it.id, 'discard', { to_place: null });
    return { db, home, room, it };
  }

  test('丢弃后不能再 move', () => {
    const { db, room, it } = discarded();
    assert.throws(
      () => appendEvent(db, it.id, 'move', { to_place: room.id }),
      /已经标记丢弃/,
    );
  });

  test('丢弃后不能再借出', () => {
    const { db, it } = discarded();
    assert.throws(() => lendItem(db, it.id, { to_person: '妈妈' }), /已经标记丢弃/);
  });

  test('丢弃的东西不会出现在借出未还清单里', () => {
    const { db, it } = discarded();
    assert.throws(() => lendItem(db, it.id, { to_person: '妈妈' }));
    assert.equal(getOpenLends(db).length, 0);
  });

  test('found 之后恢复正常，可以继续移动', () => {
    const { db, room, it } = discarded();
    appendEvent(db, it.id, 'found', { to_place: null });
    assert.ok(getItem(db, it.id), '找回后应该重新可见');

    appendEvent(db, it.id, 'move', { to_place: room.id });
    assert.match(getItem(db, it.id)!.path, /卧室/);
  });

  test('先借出、后丢弃的东西从「借出未还」清单里消失', () => {
    const { db, home } = setup();
    const it = createItem(db, { name: '借出去的相机', place_id: home.id });
    lendItem(db, it.id, { to_person: '舅舅' });
    assert.equal(getOpenLends(db).length, 1, '借出时应该在清单里');

    // 还回来发现坏了 → 标记丢弃。
    // 之前这条会永远挂在清单里催你还，且没有任何入口能清掉。
    appendEvent(db, it.id, 'return', { note: '还回来了但坏了' });
    appendEvent(db, it.id, 'discard', { to_place: null });

    assert.equal(getOpenLends(db).length, 0, '丢弃后不该再催还');
  });

  test('借出人填成数字被拒（不写进数据库）', () => {
    const { db, home } = setup();
    const it = createItem(db, { name: '护照', place_id: home.id });
    assert.throws(
      () => lendItem(db, it.id, { to_person: 123 as unknown as string }),
      /请填写借给谁/,
    );
  });
});
