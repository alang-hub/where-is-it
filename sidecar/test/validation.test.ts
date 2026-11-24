import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace, createPlace, updatePlace } from '../src/lib/places.ts';
import { createItem, updateItem } from '../src/lib/items.ts';
import { saveImage } from '../src/lib/images.ts';

/** 测试产生的图片目录，跑完清理掉，别留在仓库里 */
const TMP_IMG_DIR = './.test-images-tmp';
after(async () => {
  await rm(TMP_IMG_DIR, { recursive: true, force: true }).catch(() => {});
});

function setup() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
  return { db, home };
}

describe('输入长度校验（回归）', () => {
  test('物品名称超长被拒', () => {
    const { db, home } = setup();
    assert.throws(() => createItem(db, { name: 'x'.repeat(201), place_id: home }), /太长了/);
  });

  test('200 字刚好通过', () => {
    const { db, home } = setup();
    const item = createItem(db, { name: 'x'.repeat(200), place_id: home });
    assert.ok(item.id);
  });

  test('空白名称被拒', () => {
    const { db, home } = setup();
    assert.throws(() => createItem(db, { name: '   ', place_id: home }), /不能为空/);
  });

  test('改名时也校验长度', () => {
    const { db, home } = setup();
    const item = createItem(db, { name: '正常', place_id: home });
    assert.throws(() => updateItem(db, item.id, { name: 'y'.repeat(300) }), /太长了/);
  });

  test('备注超长被拒', () => {
    const { db, home } = setup();
    const item = createItem(db, { name: '正常', place_id: home });
    assert.throws(() => updateItem(db, item.id, { note: 'z'.repeat(2001) }), /备注太长/);
  });

  test('位置名超长被拒', () => {
    const { db, home } = setup();
    assert.throws(() => createPlace(db, { parent_id: home, name: 'x'.repeat(101) }), /太长了/);
  });

  test('位置改名不能置空', () => {
    const { db, home } = setup();
    const p = createPlace(db, { parent_id: home, name: '卧室' });
    assert.throws(() => updatePlace(db, p.id, { name: '  ' }), /不能为空/);
  });
});

describe('图片 magic bytes 校验（回归）', () => {
  const tmpDir = TMP_IMG_DIR;

  test('HTML 伪装成 WebP 被拒', async () => {
    await assert.rejects(
      () => saveImage(tmpDir, Buffer.from('<html>evil</html>'.padEnd(20, ' ')), 'image/webp'),
      /不是有效的图片文件/,
    );
  });

  test('纯文本被拒', async () => {
    await assert.rejects(
      () => saveImage(tmpDir, Buffer.from('this is just text, not an image'), 'image/png'),
      /不是有效的图片文件/,
    );
  });

  test('空 buffer 被拒', async () => {
    await assert.rejects(() => saveImage(tmpDir, Buffer.alloc(0), 'image/webp'), /图片为空/);
  });

  test('真实 PNG 通过，并按内容定扩展名', async () => {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
      'hex',
    );
    // 故意声明成 webp，应按实际内容存成 .png
    const r = await saveImage(tmpDir, png, 'image/webp');
    assert.ok(r.photo.endsWith('.png'), `应按内容识别为 png，实际 ${r.photo}`);
  });

  test('真实 JPEG 通过', async () => {
    const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300', 'hex');
    const r = await saveImage(tmpDir, jpeg, 'image/jpeg');
    assert.ok(r.photo.endsWith('.jpg'));
  });

  test('真实 WebP 通过', async () => {
    // RIFF....WEBPVP8
    const webp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from('WEBPVP8 '),
      Buffer.alloc(20),
    ]);
    const r = await saveImage(tmpDir, webp, 'image/webp');
    assert.ok(r.photo.endsWith('.webp'));
  });

  test('相同内容去重', async () => {
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
      'hex',
    );
    const a = await saveImage(tmpDir, png, 'image/png');
    const b = await saveImage(tmpDir, png, 'image/png');
    assert.equal(a.photo, b.photo, '相同内容应映射到同一文件名');
    assert.equal(b.deduped, true, '第二次应命中去重');
  });
});
