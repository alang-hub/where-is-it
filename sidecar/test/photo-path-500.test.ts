import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace } from '../src/lib/places.ts';
import { createApp } from '../src/app.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  return db;
}

/**
 * /photos/:file 的路径校验里，第 43 行 `decoded !== decodeURIComponent(decoded)`
 * 是在 if 条件里直接调 decodeURIComponent，没有 try/catch 保护。
 * 一次解码后残留非法百分号（如 %25zz → %zz）时第二次解码抛 URIError，
 * 冒泡成 500「服务器内部错误」。应该返回 4xx。
 * 图片服务不要求认证，所以未登录用户也能稳定触发。
 */
describe('照片路径非法编码返回 4xx 而非 500', () => {
  const db = freshDb();
  const app = createApp({ db, dataDir: '/tmp/test-photo-path' });

  for (const path of ['/photos/%25zz', '/photos/%25', '/photos/abc%25def']) {
    test(`${path} 不返回 500`, async () => {
      const res = await app.request(path);
      assert.ok(
        res.status >= 400 && res.status < 500,
        `${path} 应返回 4xx，实际 ${res.status}`,
      );
    });
  }

  test('正常文件名仍能走完流程（404 图片不存在，而不是报错）', async () => {
    const res = await app.request('/photos/abc123.webp');
    assert.equal(res.status, 404);
  });
});
