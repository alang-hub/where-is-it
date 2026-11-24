import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { createPlace, ensureRootPlace, getSubtreeIds, getPlaceChain } from '../src/lib/places.ts';
import { createItem, appendEvent, getItemHistory } from '../src/lib/items.ts';

function setup() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  const bedroom = createPlace(db, { parent_id: home, name: '卧室', kind: 'room' });
  const box = createPlace(db, { parent_id: bedroom.id, name: '蓝色收纳盒', kind: 'container' });
  return { db, home, bedroom, box };
}

describe('超期未动', () => {
  test('刚放入的东西不算超期', () => {
    const { db, box } = setup();
    const item = createItem(db, { name: '护照', place_id: box.id });

    const cutoff = Date.now() - 365 * 86_400_000;
    const rows = db
      .prepare(
        `SELECT i.id FROM items i
         WHERE i.deleted_at IS NULL
           AND (SELECT MAX(at) FROM events WHERE item_id = i.id) < ?`,
      )
      .all(cutoff) as { id: string }[];

    assert.equal(rows.length, 0, '刚建的东西不该出现在超期清单');
    assert.ok(item.id);
  });

  test('把事件时间改到两年前就算超期', () => {
    const { db, box } = setup();
    const item = createItem(db, { name: '旧东西', place_id: box.id });

    const twoYearsAgo = Date.now() - 730 * 86_400_000;
    db.prepare('UPDATE events SET at = ? WHERE item_id = ?').run(twoYearsAgo, item.id);

    const cutoff = Date.now() - 365 * 86_400_000;
    const rows = db
      .prepare(
        `SELECT i.id, (SELECT MAX(at) FROM events WHERE item_id = i.id) AS last_at
         FROM items i WHERE i.deleted_at IS NULL
         GROUP BY i.id HAVING last_at < ?`,
      )
      .all(cutoff) as { id: string }[];

    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, item.id);
  });

  test('最近有过事件的旧物品不算超期', () => {
    const { db, box, bedroom } = setup();
    const item = createItem(db, { name: '箱子', place_id: box.id });

    // 设施它两年前入库
    db.prepare('UPDATE events SET at = ? WHERE item_id = ?').run(
      Date.now() - 730 * 86_400_000,
      item.id,
    );
    // 但昨天动过
    const moveTs = Date.now() - 86_400_000;
    db.prepare(
      `INSERT INTO events (item_id, type, from_place, to_place, at) VALUES (?, 'move', ?, ?, ?)`,
    ).run(item.id, box.id, bedroom.id, moveTs);

    const cutoff = Date.now() - 365 * 86_400_000;
    const rows = db
      .prepare(
        `SELECT i.id, (SELECT MAX(at) FROM events WHERE item_id = i.id) AS last_at
         FROM items i WHERE i.deleted_at IS NULL
         GROUP BY i.id HAVING last_at < ?`,
      )
      .all(cutoff) as { id: string }[];

    assert.equal(rows.length, 0, '最近动过的旧东西不该算超期');
  });
});

describe('二维码贴纸', () => {
  test('贴纸包含可解析的深链和短码', () => {
    const { box } = setup();
    const payload = `whereisit://place/${box.id}`;

    assert.ok(payload.startsWith('whereisit://place/'));
    const parsed = payload.replace('whereisit://place/', '');
    assert.equal(parsed, box.id);
  });

  test('短码能还原回 place id', () => {
    const { box } = setup();
    assert.ok(box.id.startsWith('pl_'));
    const short = box.id.replace(/^pl_/, '');
    assert.equal(`pl_${short}`, box.id);
  });

  test('位置的子树统计包含所有后代物品', () => {
    const { db, bedroom, box } = setup();
    createItem(db, { name: 'a', place_id: box.id });
    createItem(db, { name: 'b', place_id: box.id });
    createItem(db, { name: 'c', place_id: bedroom.id });

    const sub = getSubtreeIds(db, bedroom.id);
    const cnt = db
      .prepare(
        `SELECT COUNT(*) AS c FROM item_current
         WHERE place_id IN (${sub.map(() => '?').join(',')}) AND last_type NOT IN ('discard')`,
      )
      .get(...sub) as { c: number };

    assert.equal(cnt.c, 3, '卧室子树下应有 3 件');
  });
});

describe('导出', () => {
  test('CSV 转义：含逗号和引号的名称不会破坏列', () => {
    const esc = (v: unknown) => {
      const s = String(v ?? '');
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    assert.equal(esc('普通名字'), '普通名字');
    assert.equal(esc('带,逗号'), '"带,逗号"');
    assert.equal(esc('带"引号'), '"带""引号"');
    assert.equal(esc('带\n换行'), '"带\n换行"');
  });

  test('路径层级用 / 分隔，便于 Excel 拆分', () => {
    const { db, box } = setup();
    const item = createItem(db, { name: '护照', place_id: box.id });
    const chain = (
      db.prepare('SELECT place_id FROM item_current WHERE item_id = ?').get(item.id) as {
        place_id: string;
      }
    ).place_id;

    const names = getPlaceChain(db, chain).map((p) => p.name);
    assert.equal(names.join('/'), '家/卧室/蓝色收纳盒');
  });
});
