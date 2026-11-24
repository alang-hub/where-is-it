import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { createPlace, ensureRootPlace } from '../src/lib/places.ts';
import { createItem, getItem, listItems, updateItem } from '../src/lib/items.ts';
import { search } from '../src/lib/search.ts';
import { chatAnswer, loadAiConfig } from '../src/lib/ai.ts';
import { deleteUser } from '../src/lib/users.ts';

function setup() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);

  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  const bedroom = createPlace(db, { parent_id: home, name: '卧室', kind: 'room' });
  const box = createPlace(db, { parent_id: bedroom.id, name: '蓝色收纳盒', kind: 'container' });

  const uid = Number(
    (db.prepare("INSERT INTO users (name, role, pin_hash, created_at) VALUES ('妈妈', 'member', 'x', ?)").run(Date.now()) as { lastInsertRowid: number }).lastInsertRowid,
  );

  return { db, home, bedroom, box, uid };
}

describe('详细说明（记录的核心信息）', () => {
  test('新建时 note 会真的写进库', () => {
    const { db, box, uid } = setup();
    const it = createItem(db, {
      name: '白色65W充电头',
      category: '电源',
      note: '插头是折叠的，压在说明书下面',
      place_id: box.id,
      created_by: uid,
    });

    const back = getItem(db, it.id);
    assert.equal(back?.note, '插头是折叠的，压在说明书下面');
  });

  test('详细说明能被检索到（FTS）', () => {
    const { db, box } = setup();
    createItem(db, {
      name: '充电头',
      category: '电源',
      note: '折叠插头的那款',
      place_id: box.id,
    });

    // 名字里没有「折叠」，只有 note 里有
    const hits = search(db, { q: '折叠' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.name, '充电头');
  });

  test('详细说明能通过列表接口的 q 搜到', () => {
    const { db, box } = setup();
    createItem(db, {
      name: '充电头',
      category: '电源',
      note: '床底下那个纸箱里',
      place_id: box.id,
    });

    assert.equal(listItems(db, { q: '纸箱' }).items.length, 1);
  });

  test('详情里备注可以改，改完旧值不残留', () => {
    const { db, box } = setup();
    const it = createItem(db, { name: '钥匙', note: '在门口', place_id: box.id });

    updateItem(db, it.id, { note: '其实在鞋柜第二层' });
    assert.equal(getItem(db, it.id)?.note, '其实在鞋柜第二层');
  });

  test('说明可以清空', () => {
    const { db, box } = setup();
    const it = createItem(db, { name: '钥匙', note: '在门口', place_id: box.id });

    updateItem(db, it.id, { note: null });
    assert.equal(getItem(db, it.id)?.note, null);
  });
});

describe('上传人', () => {
  test('记录带上传人昵称', () => {
    const { db, box, uid } = setup();
    const it = createItem(db, { name: '护照', place_id: box.id, created_by: uid });
    assert.equal(it.creator_name, '妈妈');
  });

  test('改名后历史记录上的名字跟着变（不冗余存名字）', () => {
    const { db, box, uid } = setup();
    const it = createItem(db, { name: '护照', place_id: box.id, created_by: uid });
    db.prepare("UPDATE users SET name = '妈' WHERE id = ?").run(uid);

    assert.equal(getItem(db, it.id)?.creator_name, '妈');
  });

  test('上传人被删掉时不留空白', () => {
    const { db, box, uid } = setup();
    const it = createItem(db, { name: '护照', place_id: box.id, created_by: uid });

    // 删人要先把归属解绑，否则外键直接挡住删除。
    // 这条测试就是在守这个行为：删得掉，且记录不丢。
    deleteUser(db, uid, -1);

    const back = getItem(db, it.id);
    assert.ok(back, '人走了，东西还在');
    assert.equal(back?.creator_name, '家人');
  });

  test('列表里每条都有 creator_name（不会漏 JOIN）', () => {
    const { db, box, uid } = setup();
    createItem(db, { name: 'A', place_id: box.id, created_by: uid });
    createItem(db, { name: 'B', place_id: box.id, created_by: uid });

    const rows = listItems(db, { limit: 10 }).items;
    assert.equal(rows.length, 2);
    for (const r of rows) assert.equal(r.creator_name, '妈妈');
  });
});

describe('AI 多轮对话的兜底回答', () => {
  // 没配密钥时 chatAnswer 必须走本地确定性回答，不能抛错、不能返回空串
  const noKey = loadAiConfig({} as NodeJS.ProcessEnv);

  test('没命中时明确说没找到，不编位置', async () => {
    const r = await chatAnswer(noKey, '我的钻石在哪', [], []);
    assert.equal(r.degraded, true);
    assert.match(r.answer, /没找到/);
    assert.doesNotMatch(r.answer, /在.*里/);
  });

  test('命中时说出完整位置路径', async () => {
    const r = await chatAnswer(noKey, '护照在哪', [], [
      {
        name: '护照',
        path: '家 › 卧室 › 蓝色收纳盒',
        category: '文件',
        note: null,
        is_lent: false,
        lent_to: null,
        creator_name: '妈妈',
      },
    ]);
    assert.match(r.answer, /护照/);
    assert.match(r.answer, /蓝色收纳盒/);
  });

  test('借出状态优先说出来（人不在家，位置没变）', async () => {
    const r = await chatAnswer(noKey, '护照在哪', [], [
      {
        name: '护照',
        path: '家 › 卧室 › 蓝色收纳盒',
        category: '文件',
        note: null,
        is_lent: true,
        lent_to: '爸爸',
        creator_name: '妈妈',
      },
    ]);
    assert.match(r.answer, /借给爸爸/);
    // 位置也要给出来：知道借给谁之后，人还想知道回来后放哪
    assert.match(r.answer, /蓝色收纳盒/);
  });

  test('多件命中时说明还有几件相关', async () => {
    const r = await chatAnswer(noKey, '充电线在哪', [], [
      { name: 'Type-C线', path: '家 › 书房', category: '线材', note: null, is_lent: false, lent_to: null, creator_name: '我' },
      { name: 'Lightning线', path: '家 › 客厅', category: '线材', note: null, is_lent: false, lent_to: null, creator_name: '我' },
    ]);
    assert.match(r.answer, /另外还有 1 件/);
  });
});

/**
 * 虚词不能当成检索词
 *
 * 这一组是回归测试，守的是一个很严重的行为：
 * 中文逐字分词会把「在哪」的「在」也变成检索词，
 * 而「在」几乎出现在每条备注里，于是问什么都能"命中"，
 * 回答出一个确定但错误的位置。找不到比找错好得多。
 */
describe('检索不把虚词当关键词', () => {
  test('问库里没有的东西，不会因为「在」字误命中', () => {
    const { db, box } = setup();
    createItem(db, {
      name: '充电头',
      category: '电源',
      note: '放在抽屉里',
      place_id: box.id,
    });

    // 「我的钻石项链在哪」→ 有效词只剩「钻石项链」，库里没有 → 不该命中
    assert.equal(search(db, { q: '我的钻石项链在哪' }).length, 0);
  });

  test('虚词全被剔干净时不会把整库捞出来', () => {
    const { db, box } = setup();
    for (let i = 0; i < 5; i++) {
      createItem(db, { name: `东西${i}`, note: '在这里', place_id: box.id });
    }

    // 「在哪」全是虚词，没有有效检索词 → 不贡献命中（交给 UI 提示换个说法）
    assert.equal(search(db, { q: '在哪' }).length, 0);
    assert.equal(search(db, { q: '我的呢' }).length, 0);
  });

  test('真实名词照常命中', () => {
    const { db, box } = setup();
    createItem(db, { name: '护照', category: '文件', place_id: box.id });

    const hits = search(db, { q: '我的护照在哪' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.name, '护照');
  });

  test('OR 兜底不会只凭一个字命中', () => {
    const { db, box } = setup();
    createItem(db, { name: '充电头', category: '电源', place_id: box.id });

    // 「电冰箱」和「充电头」只共享一个「电」字，不该算命中
    assert.equal(search(db, { q: '电冰箱' }).length, 0);
  });
});
