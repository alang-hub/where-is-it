/**
 * 第二轮修复的验证：丢弃语义、归档位置、数据清理
 */
import { openDb, setDb, recordChange } from '../src/db/index.ts';
import {
  ensureRootPlace,
  createPlace,
  getPlaceTree,
  deletePlace,
  updatePlace,
} from '../src/lib/places.ts';
import {
  createItem,
  appendEvent,
  getItem,
  listItems,
  lendItem,
  getOpenLends,
  deleteItem,
  restoreItem,
} from '../src/lib/items.ts';
import { search } from '../src/lib/search.ts';
import { cleanup, tableSizes } from '../src/lib/cleanup.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

function setup() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  return { db, home };
}

describe('★ 已丢弃物品的一致性（回归）', () => {
  test('丢弃后：列表、搜索、单查 全部不可见', () => {
    const { db, home } = setup();
    const box = createPlace(db, { parent_id: home, name: '盒子' });
    const item = createItem(db, { name: '要扔的东西', place_id: box.id });

    // 丢弃前各处可见
    assert.equal(listItems(db, {}).items.length, 1);
    assert.equal(search(db, { q: '要扔的东西' }).length, 1);
    assert.ok(getItem(db, item.id));

    appendEvent(db, item.id, 'discard');

    // 丢弃后必须全部不可见——之前列表和搜索仍然能看到，这是 bug
    assert.equal(listItems(db, {}).items.length, 0, '列表不应显示已丢弃的物品');
    assert.equal(search(db, { q: '要扔的东西' }).length, 0, '搜索不应命中已丢弃的物品');
    assert.equal(getItem(db, item.id), null, '单查不应返回已丢弃的物品');

    // 位置计数本来就不含丢弃，现在两边一致了
    const cnt = db
      .prepare(
        `SELECT COUNT(*) c FROM item_current WHERE place_id = ? AND last_type NOT IN ('discard')`,
      )
      .get(box.id) as { c: number };
    assert.equal(cnt.c, 0);
  });

  test('丢弃不影响其他物品', () => {
    const { db, home } = setup();
    const a = createItem(db, { name: 'A', place_id: home });
    const b = createItem(db, { name: 'B', place_id: home });
    appendEvent(db, a.id, 'discard');

    const list = listItems(db, {});
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0]!.name, 'B');
    assert.ok(b.id);
  });

  test('丢弃后删除再恢复，物品重新可见（回归）', () => {
    const { db, home } = setup();
    const it = createItem(db, { name: '坏数据线', place_id: home });
    appendEvent(db, it.id, 'discard');
    deleteItem(db, it.id);
    assert.equal(getItem(db, it.id), null);

    // 之前 restore 只清 deleted_at，last_type 仍是 discard，
    // 恢复后列表/单查依旧看不到，用户以为恢复按钮坏了。
    const restored = restoreItem(db, it.id);
    assert.equal(restored.name, '坏数据线');
    assert.ok(getItem(db, it.id), '恢复后单查应可见');
    assert.ok(listItems(db, {}).items.some((x) => x.id === it.id), '恢复后列表应可见');
    const cur = db.prepare('SELECT last_type FROM item_current WHERE item_id = ?').get(it.id) as
      | { last_type: string }
      | undefined;
    assert.equal(cur?.last_type, 'found', '恢复应补一条 found 事件翻转 discard');
  });

  test('丢弃借出中的物品会自动关闭借出记录（回归）', () => {
    const { db, home } = setup();
    const it = createItem(db, { name: '借出去的相机', place_id: home });
    lendItem(db, it.id, { to_person: '妈妈' });
    assert.equal(getOpenLends(db).length, 1);

    appendEvent(db, it.id, 'discard');

    // getOpenLends 本来按 discard 过滤了，但 lends 表本身、stats、sync
    // 三处没过滤。修复后 discard 会把 open lend 真正关掉，四处口径一致。
    assert.equal(getOpenLends(db).length, 0);
    const open = db.prepare('SELECT COUNT(*) c FROM lends WHERE item_id = ? AND returned_at IS NULL').get(it.id) as { c: number };
    assert.equal(open.c, 0, 'lends 表里不该再留 open 记录');
    const lendChanges = db.prepare("SELECT COUNT(*) c FROM changes WHERE entity='lend'").get() as { c: number };
    assert.ok(lendChanges.c >= 1, '关闭借出要记 lend change 供客户端同步');
  });

  test('借出等非位置事件即使带 to_place 也不改位置（回归）', () => {
    const { db, home } = setup();
    const bedroom = createPlace(db, { parent_id: home, name: '卧室' });
    const it = createItem(db, { name: '护照', place_id: home });

    // 客户端若给借出事件透传了 to_place_id，位置不该被偷偷改掉
    appendEvent(db, it.id, 'lend', { to_place: bedroom.id, note: '妈妈' });
    const cur = db.prepare('SELECT place_id FROM item_current WHERE item_id = ?').get(it.id) as { place_id: string | null };
    assert.equal(cur.place_id, home, '借出不改变物品物理位置');
  });
});

describe('★ 归档位置的完整性（回归）', () => {
  test('不能在已归档位置下建子位置', () => {
    const { db, home } = setup();
    const p = createPlace(db, { parent_id: home, name: '会删的' });
    deletePlace(db, p.id);
    assert.throws(() => createPlace(db, { parent_id: p.id, name: '幽灵' }), /已经被删除/);
  });

  test('不能把物品放进已归档位置', () => {
    const { db, home } = setup();
    const p = createPlace(db, { parent_id: home, name: '会删的' });
    deletePlace(db, p.id);
    assert.throws(() => createItem(db, { name: 'x', place_id: p.id }), /已经被删除/);
  });

  test('不能把物品移动到已归档位置', () => {
    const { db, home } = setup();
    const a = createPlace(db, { parent_id: home, name: 'A' });
    const b = createPlace(db, { parent_id: home, name: 'B' });
    const item = createItem(db, { name: '东西', place_id: a.id });
    deletePlace(db, b.id);
    assert.throws(
      () => appendEvent(db, item.id, 'move', { to_place: b.id }),
      /已经被删除/,
    );
  });

  test('不能把位置移动到已归档父位置下', () => {
    const { db, home } = setup();
    const a = createPlace(db, { parent_id: home, name: 'A' });
    const b = createPlace(db, { parent_id: home, name: 'B' });
    deletePlace(db, b.id);

    assert.throws(() => updatePlace(db, a.id, { parent_id: b.id }), /已经被删除/);
  });

  test('归档位置不出现在树里，其子位置也不出现', () => {
    const { db, home } = setup();
    const p = createPlace(db, { parent_id: home, name: '被删的' });
    const child = createPlace(db, { parent_id: p.id, name: '它的子位置' });

    // 手动模拟"父被删但子还在"的历史遗留状态
    db.prepare('UPDATE places SET archived_at = ? WHERE id = ?').run(Date.now(), p.id);

    const tree = getPlaceTree(db);
    const names: string[] = [];
    const walk = (nodes: typeof tree) => {
      for (const n of nodes) {
        names.push(n.name);
        walk(n.children);
      }
    };
    walk(tree);

    assert.ok(!names.includes('被删的'), '归档位置不该出现在树里');
    assert.ok(!names.includes('它的子位置'), '归档位置下的子位置也不该出现（否则成孤儿）');
    assert.ok(child.id);
  });
});

describe('★ 数据清理（回归）', () => {
  test('清理过期的变更日志', () => {
    const { db, home } = setup();
    const old = Date.now() - 40 * 86_400_000;
    recordChange(db, 'item', 'x1', 'upsert', old);
    recordChange(db, 'item', 'x2', 'upsert', Date.now());

    const before = tableSizes(db).changes;
    const stats = cleanup(db, { changesRetentionDays: 30 });
    assert.equal(stats.changes_deleted, 1);
    assert.equal(tableSizes(db).changes, before - 1);
    assert.ok(home);
  });

  test('清理孤儿借出记录', () => {
    const { db, home } = setup();
    const item = createItem(db, { name: '借出去的', place_id: home });
    lendItem(db, item.id, { to_person: '张三' });
    assert.equal(getOpenLends(db).length, 1);

    // 物品被软删除后，借出记录成了孤儿
    db.prepare('UPDATE items SET deleted_at = ? WHERE id = ?').run(Date.now(), item.id);

    const stats = cleanup(db);
    assert.equal(stats.orphan_lends_deleted, 1, '孤儿借出记录应被清理');

    const orphan = db
      .prepare('SELECT COUNT(*) c FROM lends WHERE item_id = ? AND returned_at IS NULL')
      .get(item.id) as { c: number };
    assert.equal(orphan.c, 0);
  });

  test('清理不影响仍在使用的数据', () => {
    const { db, home } = setup();
    const item = createItem(db, { name: '正常物品', place_id: home });
    recordChange(db, 'item', item.id, 'upsert', Date.now());

    cleanup(db);

    assert.ok(getItem(db, item.id), '正常物品不该被清理');
    assert.equal(listItems(db, {}).items.length, 1);
  });

  test('识别缓存不按时间清理（图片结果长期有效）', () => {
    const { db, home } = setup();
    const old = Date.now() - 60 * 86_400_000;
    db.prepare('INSERT INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?,?,?,?)').run(
      'rec:abc123',
      '',
      '{}',
      old,
    );
    db.prepare('INSERT INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?,?,?,?)').run(
      'ask:xyz789',
      '旧回答',
      '{}',
      old,
    );

    cleanup(db, { cacheRetentionDays: 7 });

    const rec = db.prepare('SELECT COUNT(*) c FROM ask_cache WHERE q_hash = ?').get('rec:abc123') as { c: number };
    const ask = db.prepare('SELECT COUNT(*) c FROM ask_cache WHERE q_hash = ?').get('ask:xyz789') as { c: number };
    assert.equal(rec.c, 1, '识别缓存应保留');
    assert.equal(ask.c, 0, '问答缓存应清理');
    assert.ok(home);
  });
});
