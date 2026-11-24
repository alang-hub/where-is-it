import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { createPlace, ensureRootPlace } from '../src/lib/places.ts';
import { createItem, createItems, listItems } from '../src/lib/items.ts';
import { tokenizeForFts, buildFtsQuery } from '../src/lib/fts.ts';
import { search, fallbackSuggestions } from '../src/lib/search.ts';

function setup() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  const bedroom = createPlace(db, { parent_id: home, name: '卧室', kind: 'room' });
  const closet = createPlace(db, { parent_id: bedroom.id, name: '衣柜', kind: 'furniture' });
  const box = createPlace(db, { parent_id: closet.id, name: '蓝色收纳盒', kind: 'container' });
  const kitchen = createPlace(db, { parent_id: home, name: '厨房', kind: 'room' });
  return { db, home, bedroom, closet, box, kitchen };
}

describe('中文分词', () => {
  test('汉字逐字拆开，英文保留', () => {
    assert.equal(tokenizeForFts('护照'), '护 照');
    assert.equal(tokenizeForFts('Type-C数据线'), 'Type-C 数 据 线');
    assert.equal(tokenizeForFts('白色65W充电头'), '白 色 65W 充 电 头');
  });

  test('空值与空白安全', () => {
    assert.equal(tokenizeForFts(''), '');
    assert.equal(tokenizeForFts(null), '');
    assert.equal(tokenizeForFts(undefined), '');
    assert.equal(tokenizeForFts('   '), '');
  });

  test('查询串把多词用 AND 连接', () => {
    const q = buildFtsQuery('护照 蓝色');
    assert.ok(q.includes('AND'));
  });
});

describe('搜索', () => {
  test('中文子串命中（FTS 逐字切分的价值）', () => {
    const { db, box } = setup();
    createItem(db, { name: '护照', category: '文件', place_id: box.id });

    // 「护照」完整词能搜到
    assert.equal(listItems(db, { q: '护照' }).items.length, 1);
    // 「护」单词也能搜到——这是 unicode61 分词做不到的
    assert.equal(listItems(db, { q: '护' }).items.length, 1);
  });

  test('搜中间片段能命中长名字', () => {
    const { db, box } = setup();
    createItem(db, { name: 'Type-C数据线', category: '线材', place_id: box.id });
    assert.equal(listItems(db, { q: '数据' }).items.length, 1);
    assert.equal(listItems(db, { q: '据线' }).items.length, 1);
  });

  test('英文与数字混合能命中', () => {
    const { db, box } = setup();
    createItem(db, { name: '白色65W充电头', category: '电源', place_id: box.id });
    assert.equal(listItems(db, { q: '65W' }).items.length, 1);
  });

  test('按位置过滤只返回该位置的物品', () => {
    const { db, box, kitchen } = setup();
    createItem(db, { name: '护照', place_id: box.id });
    createItem(db, { name: '锅铲', place_id: kitchen.id });

    const inBox = listItems(db, { place_id: box.id, include_descendants: false });
    assert.equal(inBox.items.length, 1);
    assert.equal(inBox.items[0]!.name, '护照');
  });

  test('按位置过滤含后代时会把子容器物品带出来', () => {
    const { db, closet, box } = setup();
    createItem(db, { name: '护照', place_id: box.id });
    // closet 是 box 的父，含后代应能查到
    const r = listItems(db, { place_id: closet.id, include_descendants: true });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0]!.name, '护照');
  });

  test('搜不到时返回空而不是报错', () => {
    const { db, box } = setup();
    createItem(db, { name: '护照', place_id: box.id });
    assert.equal(listItems(db, { q: '完全不存在的东西xyz' }).items.length, 0);
  });

  test('三路检索能合并去重', () => {
    const { db, box } = setup();
    createItem(db, { name: '黑色移动硬盘', category: '电子', place_id: box.id });
    const hits = search(db, { q: '移动硬盘', limit: 10 });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0]!.name, '黑色移动硬盘');
    // matched_by 应记录命中了哪些路
    assert.ok(hits[0]!.matched_by.length >= 1);
  });

  test('结构化 + 关键词同时候选不会重复出现', () => {
    const { db, box } = setup();
    createItem(db, { name: '护照', category: '文件', place_id: box.id });
    const hits = search(db, { q: '护照', category: '文件', limit: 10 });
    const ids = hits.map((h) => h.id);
    assert.equal(ids.length, new Set(ids).size);
  });

  test('兜底建议返回有照片的物品', () => {
    const { db, box } = setup();
    createItem(db, { name: '有照片', place_id: box.id, photo: 'a.webp' });
    createItem(db, { name: '无照片', place_id: box.id });
    const s = fallbackSuggestions(db, 3);
    assert.equal(s.length, 1);
    assert.equal(s[0]!.name, '有照片');
  });
});

describe('分页', () => {
  test('cursor 翻页不重复不遗漏', () => {
    const { db, box } = setup();
    for (let i = 0; i < 7; i++) {
      createItem(db, { name: `物品${i}`, place_id: box.id });
    }
    const p1 = listItems(db, { limit: 3 });
    assert.equal(p1.items.length, 3);
    assert.ok(p1.next_cursor);

    const p2 = listItems(db, { limit: 3, cursor: p1.next_cursor });
    assert.equal(p2.items.length, 3);

    const ids1 = new Set(p1.items.map((i) => i.id));
    for (const it of p2.items) assert.ok(!ids1.has(it.id), '第二页不应重复第一页');
  });

  test('★ 同毫秒批量创建时翻页不重不漏（回归）', () => {
    const { db, box } = setup();

    // 批量入库时所有物品的 created_at 通常是同一个毫秒值。
    // 这里直接手工把时间戳全部改成相同值，模拟最极端情况。
    const sameTs = Date.now();
    for (let i = 0; i < 10; i++) {
      const it = createItem(db, { name: `批量${i}`, place_id: box.id });
      db.prepare('UPDATE items SET created_at = ? WHERE id = ?').run(sameTs, it.id);
    }

    // 逐页取完
    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const page = listItems(db, { limit: 3, cursor });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.next_cursor;
      guard++;
      assert.ok(guard < 20, '翻页未终止，可能是游标死循环');
    } while (cursor);

    assert.equal(seen.length, 10, `应取到全部 10 件，实际 ${seen.length} 件`);
    assert.equal(new Set(seen).size, 10, '不应有重复');
  });

  test('批量入库的真实路径（createItems）也能正确分页', () => {
    const { db, box } = setup();
    // 走真实的批量创建入口
    createItems(
      db,
      Array.from({ length: 8 }, (_, i) => ({ name: `抽屉里的东西${i}`, place_id: box.id })),
      box.id,
    );

    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const page = listItems(db, { limit: 3, cursor });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.next_cursor;
      guard++;
      assert.ok(guard < 20);
    } while (cursor);

    assert.equal(seen.length, 8);
    assert.equal(new Set(seen).size, 8);
  });
});
