/**
 * 模糊检索的单字防护（回归）
 *
 * fuzzySearch 里原本有一段"死代码"：
 *   const minLen = needle.length <= 2 ? needle.length : 2;
 *   if (needle.length < minLen) return [];
 * minLen 恒等于 needle.length，判断永远为 false。
 * 读代码的人以为"单字会被挡住"，实际上单字照样走字符覆盖率，
 * 任何名字里带这个字的记录都拿满分（1/1）——
 * 在 AI 对话里这会让模型拿着一整个库的东西去猜位置。
 *
 * 死代码比没有代码更危险：它给人一种虚假的安全感。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.ts';
import { createPlace } from '../src/lib/places.ts';
import { createItem } from '../src/lib/items.ts';
import { search } from '../src/lib/search.ts';

function setup() {
  const db = openDb(':memory:');
  const home = createPlace(db, { name: '家', kind: 'house' });
  // 19 件名字里都带「物」「品」，只有一件带独特数字 7
  for (let i = 0; i < 19; i++) {
    createItem(db, { name: `物品${i}`, place_id: home.id });
  }
  createItem(db, { name: '产品七', note: '编号 7 的特别物品', place_id: home.id });
  return db;
}

describe('模糊检索不让单字污染 AI 结果（回归）', () => {
  test('单字查询时 fuzzy 路不贡献任何结果', () => {
    const db = setup();
    for (const q of ['7', '物', '品']) {
      const hits = search(db, { q, limit: 50 });
      const fromFuzzy = hits.filter((h) => h.matched_by.includes('fuzzy'));
      assert.equal(fromFuzzy.length, 0, `单字「${q}」不该由 fuzzy 路命中`);
    }
  });

  test('双字以上的词仍由 fuzzy 路正常命中', () => {
    const db = setup();
    const hits = search(db, { q: '编号', limit: 50 });
    assert.ok(
      hits.some((h) => h.matched_by.includes('fuzzy') && h.name.includes('产品七')),
      '「编号」应该能模糊命中那条独特物品',
    );
  });

  test('单字仍能通过 FTS 精确路找到对应物品', () => {
    const db = setup();
    const hits = search(db, { q: '七', limit: 50 });
    // FTS 逐字切分，"产品七"里的「七」是精确 token，应该还在
    assert.ok(hits.some((h) => h.name.includes('七')), 'FTS 精确路应保留单字匹配能力');
  });
});
