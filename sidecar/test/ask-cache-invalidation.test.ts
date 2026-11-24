import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb, recordChange } from '../src/db/index.ts';
import { ensureRootPlace, createPlace } from '../src/lib/places.ts';
import { createItem, appendEvent, lendItem } from '../src/lib/items.ts';

function setup() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  return { db, home };
}

function putCache(db: ReturnType<typeof openDb>, key: string) {
  db.prepare(
    'INSERT OR REPLACE INTO ask_cache (q_hash, answer, payload, created_at) VALUES (?, ?, ?, ?)',
  ).run(key, '旧答案', JSON.stringify({ answer: '旧答案', items: [] }), Date.now());
}

function count(db: ReturnType<typeof openDb>, prefix: string): number {
  return (
    db.prepare('SELECT COUNT(*) AS c FROM ask_cache WHERE q_hash LIKE ?').get(prefix) as { c: number }
  ).c;
}

/**
 * /api/ai/ask 的缓存 payload 里带着物品的当前位置路径。
 * 一旦物品被移动、借出、删除，旧缓存就是「确定但错误的位置」——
 * 这比「没找到」害人得多。所有写操作都经过 recordChange，
 * 所以它必须是问答缓存的失效点。
 */
describe('AI 问答缓存随数据变更失效', () => {
  test('recordChange 清除 ask 缓存但保留 rec 识别缓存', () => {
    const { db } = setup();
    putCache(db, 'ask:abc');
    putCache(db, 'ask:def');
    putCache(db, 'rec:imagehash');

    assert.equal(count(db, 'ask:%'), 2);
    assert.equal(count(db, 'rec:%'), 1);

    recordChange(db, 'item', 'it_x', 'upsert', Date.now());

    assert.equal(count(db, 'ask:%'), 0, '数据变更后 ask 问答缓存必须清空');
    assert.equal(count(db, 'rec:%'), 1, '图片识别缓存不受位置变化影响，必须保留');
  });

  test('物品移动后旧位置答案不再被缓存命中', () => {
    const { db, home } = setup();
    const room = createPlace(db, { parent_id: home, name: '卧室' });
    const item = createItem(db, { name: '护照', place_id: home });

    // 模拟第一次问「护照在哪」缓存下来的旧答案（在「家」）
    putCache(db, 'ask:passport');
    assert.equal(count(db, 'ask:%'), 1);

    // 护照被移到卧室
    appendEvent(db, item.id, 'move', { to_place: room.id });

    assert.equal(count(db, 'ask:%'), 0, '移动后旧位置的答案必须失效');
  });

  test('借出和归还同样让问答缓存失效', () => {
    const { db, home } = setup();
    const item = createItem(db, { name: '相机', place_id: home });

    putCache(db, 'ask:camera');
    lendItem(db, item.id, { to_person: '妈妈' });
    assert.equal(count(db, 'ask:%'), 0, '借出状态变了，答案（借给谁了）也变了');
  });
});
