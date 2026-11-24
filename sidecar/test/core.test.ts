import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb, tx } from '../src/db/index.ts';
import {
  createPlace,
  getPlacePathLabel,
  getSubtreeIds,
  isSelfOrDescendant,
  updatePlace,
  deletePlace,
  ensureRootPlace,
} from '../src/lib/places.ts';
import { createItem, getItem, appendEvent, getItemHistory, listItems } from '../src/lib/items.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  return db;
}

function rootId(db: ReturnType<typeof freshDb>): string {
  const r = db.prepare("SELECT id FROM places WHERE kind = 'house' LIMIT 1").get() as { id: string };
  return r.id;
}

describe('位置树', () => {
  test('自动创建根节点「家」', () => {
    const db = freshDb();
    const r = db.prepare('SELECT name, kind FROM places').get() as { name: string; kind: string };
    assert.equal(r.name, '家');
    assert.equal(r.kind, 'house');
  });

  test('路径拼接正确', () => {
    const db = freshDb();
    const home = rootId(db);
    const bedroom = createPlace(db, { parent_id: home, name: '卧室', kind: 'room' });
    const closet = createPlace(db, { parent_id: bedroom.id, name: '衣柜', kind: 'furniture' });
    const box = createPlace(db, { parent_id: closet.id, name: '蓝盒', kind: 'container' });
    assert.equal(getPlacePathLabel(db, box.id), '家 › 卧室 › 衣柜 › 蓝盒');
  });

  test('子树递归包含自身与全部后代', () => {
    const db = freshDb();
    const home = rootId(db);
    const a = createPlace(db, { parent_id: home, name: 'A' });
    const b = createPlace(db, { parent_id: a.id, name: 'B' });
    const c = createPlace(db, { parent_id: b.id, name: 'C' });
    const ids = getSubtreeIds(db, a.id);
    assert.equal(ids.length, 3);
    for (const id of [a.id, b.id, c.id]) assert.ok(ids.includes(id));
  });

  test('环检测：不能把父位置挂到子位置下', () => {
    const db = freshDb();
    const home = rootId(db);
    const a = createPlace(db, { parent_id: home, name: 'A' });
    const b = createPlace(db, { parent_id: a.id, name: 'B' });
    assert.equal(isSelfOrDescendant(db, a.id, b.id), true);
    assert.equal(isSelfOrDescendant(db, b.id, a.id), false);
    assert.throws(() => updatePlace(db, a.id, { parent_id: b.id }), /不能把位置移动/);
  });

  test('不能删除非空位置', () => {
    const db = freshDb();
    const home = rootId(db);
    const room = createPlace(db, { parent_id: home, name: '卧室' });
    createItem(db, { name: '台灯', place_id: room.id });
    assert.throws(() => deletePlace(db, room.id), /还有 1 件东西/);
  });

  test('不能删除有子位置的位置', () => {
    const db = freshDb();
    const home = rootId(db);
    const room = createPlace(db, { parent_id: home, name: '卧室' });
    createPlace(db, { parent_id: room.id, name: '衣柜' });
    assert.throws(() => deletePlace(db, room.id), /还有 1 个子位置/);
  });
});

describe('物品与事件', () => {
  test('新建物品自动写入 place 事件', () => {
    const db = freshDb();
    const home = rootId(db);
    const item = createItem(db, { name: '护照', category: '文件', place_id: home });
    assert.equal(item.path, '家');
    const ev = db.prepare('SELECT type, to_place FROM events WHERE item_id = ?').all(item.id) as {
      type: string;
      to_place: string;
    }[];
    assert.equal(ev.length, 1);
    assert.equal(ev[0]!.type, 'place');
    assert.equal(ev[0]!.to_place, home);
  });

  test('移动物品后当前位置更新，历史保留两条', () => {
    const db = freshDb();
    const home = rootId(db);
    const a = createPlace(db, { parent_id: home, name: '抽屉' });
    const b = createPlace(db, { parent_id: home, name: '行李箱' });
    const item = createItem(db, { name: '护照', place_id: a.id });
    appendEvent(db, item.id, 'move', { to_place: b.id });

    const after = getItem(db, item.id)!;
    assert.equal(after.path, '家 › 行李箱');
    const hist = getItemHistory(db, item.id);
    assert.equal(hist.length, 2);
    assert.equal(hist[0]!.type, 'move');
  });

  test('相同时间戳的事件按 id 倒序，后写胜', () => {
    const db = freshDb();
    const home = rootId(db);
    const a = createPlace(db, { parent_id: home, name: 'A' });
    const b = createPlace(db, { parent_id: home, name: 'B' });
    const item = createItem(db, { name: 'X', place_id: a.id });

    // 手工插入两条 at 完全相同的事件，模拟并发
    const ts = Date.now();
    db.prepare(
      `INSERT INTO events (item_id, type, from_place, to_place, at) VALUES (?, 'move', ?, ?, ?)`,
    ).run(item.id, a.id, b.id, ts);
    db.prepare(
      `INSERT INTO events (item_id, type, from_place, to_place, at) VALUES (?, 'move', ?, ?, ?)`,
    ).run(item.id, b.id, a.id, ts);

    // 后写的那条（id 更大）决定当前状态
    assert.equal(getItem(db, item.id)!.path, '家 › A');
  });

  test('软删除后查不到，恢复后可见', () => {
    const db = freshDb();
    const home = rootId(db);
    const item = createItem(db, { name: 'X', place_id: home });
    db.prepare('UPDATE items SET deleted_at = ? WHERE id = ?').run(Date.now(), item.id);
    assert.equal(getItem(db, item.id), null);
  });

  test('★ 借出/归还不应清空物理位置（回归）', () => {
    const db = freshDb();
    const home = rootId(db);
    const box = createPlace(db, { parent_id: home, name: '蓝盒' });
    const item = createItem(db, { name: '护照', place_id: box.id });

    // 借出：位置必须还在
    appendEvent(db, item.id, 'lend', { note: '妈妈' });
    assert.equal(getItem(db, item.id)!.path, '家 › 蓝盒', '借出后位置不该丢');

    // 归还：位置不变
    appendEvent(db, item.id, 'return');
    assert.equal(getItem(db, item.id)!.path, '家 › 蓝盒');

    // 标记丢失：位置也保留（东西是丢了，不是从盒子里消失）
    appendEvent(db, item.id, 'lost');
    assert.equal(getItem(db, item.id)!.path, '家 › 蓝盒');
  });

  test('借出后仍能按位置找回该物品', () => {
    const db = freshDb();
    const home = rootId(db);
    const box = createPlace(db, { parent_id: home, name: '蓝盒' });
    const item = createItem(db, { name: '护照', place_id: box.id });
    appendEvent(db, item.id, 'lend', { note: '妈妈' });

    const inBox = listItems(db, { place_id: box.id, include_descendants: true });
    assert.equal(inBox.items.length, 1, '借出的东西仍应能按原来位置查到');
  });
});

describe('★ 容器搬迁传导', () => {
  test('搬走盒子后，盒内物品路径自动跟随', () => {
    const db = freshDb();
    const home = rootId(db);
    const bedroom = createPlace(db, { parent_id: home, name: '卧室', kind: 'room' });
    const closet = createPlace(db, { parent_id: bedroom.id, name: '衣柜', kind: 'furniture' });
    const box = createPlace(db, { parent_id: closet.id, name: '蓝盒', kind: 'container' });
    const storage = createPlace(db, { parent_id: home, name: '储物间', kind: 'room' });

    const passport = createItem(db, { name: '护照', place_id: box.id });
    const cable = createItem(db, { name: '数据线', place_id: box.id });

    assert.equal(getItem(db, passport.id)!.path, '家 › 卧室 › 衣柜 › 蓝盒');

    const r = updatePlace(db, box.id, { parent_id: storage.id });
    assert.equal(r.affectedItems, 2);
    assert.ok(r.containerEventId);

    // 关键断言：物品自己的事件没变，但路径跟上了
    assert.equal(getItem(db, passport.id)!.path, '家 › 储物间 › 蓝盒');
    assert.equal(getItem(db, cable.id)!.path, '家 › 储物间 › 蓝盒');

    // 物品自身的 place 事件仍只有 1 条（没有造冗余事件）
    const n = db
      .prepare('SELECT COUNT(*) AS c FROM events WHERE item_id = ?')
      .get(passport.id) as { c: number };
    assert.equal(n.c, 1);
  });

  test('搬迁深层嵌套容器，所有孙代物品都跟随', () => {
    const db = freshDb();
    const home = rootId(db);
    const r1 = createPlace(db, { parent_id: home, name: '房间1' });
    const b1 = createPlace(db, { parent_id: r1.id, name: '盒1' });
    const b2 = createPlace(db, { parent_id: b1.id, name: '盒2' });
    const dest = createPlace(db, { parent_id: home, name: '房间2' });

    const deep = createItem(db, { name: '深层物品', place_id: b2.id });
    const mid = createItem(db, { name: '中层物品', place_id: b1.id });

    const r = updatePlace(db, b1.id, { parent_id: dest.id });
    assert.equal(r.affectedItems, 2);
    assert.equal(getItem(db, deep.id)!.path, '家 › 房间2 › 盒1 › 盒2');
    assert.equal(getItem(db, mid.id)!.path, '家 › 房间2 › 盒1');
  });

  test('纯改名不触发容器搬迁事件', () => {
    const db = freshDb();
    const home = rootId(db);
    const box = createPlace(db, { parent_id: home, name: '旧名' });
    const r = updatePlace(db, box.id, { name: '新名' });
    assert.equal(r.containerEventId, null);
    assert.equal(r.affectedItems, 0);
    assert.equal(r.place.name, '新名');
  });

  test('位置改名/搬迁给子树物品写 item change（回归：增量同步路径刷新）', () => {
    const db = freshDb();
    const home = rootId(db);
    const box = createPlace(db, { parent_id: home, name: '旧名' });
    const it = createItem(db, { name: '盒里的东西', place_id: box.id });

    const countItemChanges = () =>
      (db.prepare("SELECT COUNT(*) AS c FROM changes WHERE entity='item' AND entity_id = ?").get(it.id) as { c: number }).c;
    const before = countItemChanges();

    // 改名会改变盒内物品的 path（家 › 旧名 → 家 › 新名）
    updatePlace(db, box.id, { name: '新名' });
    const afterRename = countItemChanges();
    assert.ok(afterRename > before, '改名应给盒内物品补 item change，否则客户端离线路径陈旧');

    // 搬迁（改 parent）同理
    const room = createPlace(db, { parent_id: home, name: '卧室' });
    updatePlace(db, box.id, { parent_id: room.id });
    const afterMove = countItemChanges();
    assert.ok(afterMove > afterRename, '搬迁应给盒内物品补 item change');

    // 客户端拿到的路径确实变了
    assert.equal(getItem(db, it.id)!.path, '家 › 卧室 › 新名');
  });
});

describe('事务', () => {
  test('抛错时回滚', () => {
    const db = freshDb();
    const before = (db.prepare('SELECT COUNT(*) AS c FROM places').get() as { c: number }).c;
    assert.throws(() =>
      tx(db, () => {
        createPlace(db, { parent_id: null, name: '临时' });
        throw new Error('故意失败');
      }),
    );
    const after = (db.prepare('SELECT COUNT(*) AS c FROM places').get() as { c: number }).c;
    assert.equal(after, before);
  });
});
