/**
 * 部署自检接口
 *
 * 这组接口存在的目的：Docker 部署后，人从浏览器里就能确认
 * 「磁盘还够不够、照片目录可不可写、AI 配没配上、备份能不能下」。
 * 不需要 exec 进容器敲命令。
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.ts';
import { createApp } from '../src/app.ts';
import { createPlace } from '../src/lib/places.ts';
import { createItem } from '../src/lib/items.ts';
import { hashPin } from '../src/lib/auth.ts';

let dir: string;
let app: ReturnType<typeof createApp>;
let db: ReturnType<typeof openDb>;
let token = '';

async function req(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await app.request(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  // 二进制响应不能按文本读，否则 UTF-8 解码会把内容改坏
  if ((res.headers.get('content-type') ?? '').includes('octet-stream')) {
    return { status: res.status, body: {}, res, text: '' };
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json as Record<string, unknown>, res, text };
}

describe('部署自检', () => {
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'whereisit-admin-'));
    mkdirSync(join(dir, 'photos'), { recursive: true });
    // 放一张假照片，验证体积统计真的在数文件
    writeFileSync(join(dir, 'photos', 'a.webp'), Buffer.alloc(2048, 1));

    db = openDb(join(dir, 'test.db'));
    // 自检接口按 DB_PATH 报数据库文件体积，测试里得让两边指向同一个文件
    process.env.DB_PATH = join(dir, 'test.db');
    db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)').run(
      '老板',
      'owner',
      hashPin('1234'),
      Date.now(),
    );
    db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)').run(
      '家人',
      'member',
      hashPin('1234'),
      Date.now(),
    );

    app = createApp({ db, dataDir: dir });

    const login = await req('POST', '/api/auth/login', { name: '老板', pin: '1234' });
    token = login.body.token as string;
  });

  after(() => {
    db.close();
    delete process.env.DB_PATH;
    // Windows 上刚关掉的库文件句柄可能还没释放，rmSync 会 EPERM
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('未登录访问自检接口被拒', async () => {
    const saved = token;
    token = '';
    const r = await req('GET', '/api/admin/system');
    assert.equal(r.status, 401);
    token = saved;
  });

  test('非管理员访问自检接口被拒', async () => {
    const saved = token;
    const member = await req('POST', '/api/auth/login', { name: '家人', pin: '1234' });
    token = member.body.token as string;
    const r = await req('GET', '/api/admin/system');
    assert.equal(r.status, 403);
    token = saved;
  });

  test('系统信息包含全部关键字段', async () => {
    const r = await req('GET', '/api/admin/system');
    assert.equal(r.status, 200);

    const b = r.body as Record<string, Record<string, unknown>>;
    for (const k of ['service', 'storage', 'tables', 'ai', 'sqlite']) {
      assert.ok(b[k], `缺少 ${k}`);
    }

    const svc = b.service as Record<string, unknown>;
    assert.ok(typeof svc.uptime_ms === 'number');
    assert.ok(svc.uptime_ms as number >= 0);
    assert.ok(typeof svc.node === 'string');

    const storage = b.storage as Record<string, unknown>;
    const photos = storage.photos as Record<string, unknown>;
    assert.equal(photos.readable, true, '照片目录应该可读');
    assert.equal(photos.files, 1, '应该数到刚放进去的那个文件');
    assert.equal(photos.bytes, 2048);

    // 数据目录可写性探针必须能成功（否则拍照会全失败）
    const writable = storage.writable as Record<string, unknown>;
    assert.equal(writable.ok, true, '数据目录应该可写');

    // 数据库文件体积：刚建的库必然有内容
    assert.ok((storage.db_bytes as number) > 0);
  });

  test('照片目录不存在时报"还没创建"而不是报错', async () => {
    // 刚部署、还没拍过照的库里没有 photos 目录，这是正常的。
    // 注意：measurePhotos 有 30 秒缓存，所以这里必须用独立 dataDir
    // 并绕过缓存——直接测函数本身才不会被上一个 case 的缓存结果污染。
    const empty = mkdtempSync(join(tmpdir(), 'whereisit-empty-'));
    try {
      const { measurePhotosForTest } = await import('../src/routes/admin.ts');
      const p = await measurePhotosForTest(empty);
      assert.equal(p.exists, false);
      assert.equal(p.files, 0);
      // 关键：不该带 error，否则界面会显示红色「读不到」
      assert.equal(p.error, undefined);
    } finally {
      rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test('密钥永远不回显原文', async () => {
    process.env.AI_API_KEY = 'sk-abcdefghijklmnopqrstuvwxyz';
    try {
      const r = await req('GET', '/api/admin/system');
      const ai = (r.body as Record<string, Record<string, unknown>>).ai;
      assert.equal(ai.configured, true);
      const masked = ai.key_masked as string;
      assert.ok(!masked.includes('abcdefghij'), '不该出现原始密钥中段');
      assert.ok(masked.startsWith('sk-'));
      assert.ok(masked.endsWith('xyz'));
    } finally {
      delete process.env.AI_API_KEY;
    }
  });

  test('未配置 AI 时明确报未配置，而不是假装正常', async () => {
    delete process.env.AI_API_KEY;
    const r = await req('GET', '/api/admin/system');
    const ai = (r.body as Record<string, Record<string, unknown>>).ai;
    assert.equal(ai.configured, false);
    assert.equal(ai.key_masked, null);
  });

  test('表统计能反映真实写入', async () => {
    const place = createPlace(db, { parent_id: null, name: '客厅', kind: 'room' });
    createItem(db, { name: '遥控器', category: '电子', place_id: place.id, created_by: 1 });

    const r = await req('GET', '/api/admin/system');
    const tables = (r.body as Record<string, Record<string, number>>).tables;
    assert.ok(tables!.items >= 1, `items 应该 >= 1，实际 ${tables!.items}`);
    assert.ok(tables!.places >= 1);
  });

  test('备份导出的是可打开的自洽数据库', async () => {
    const r = await req('GET', '/api/admin/backup');
    assert.equal(r.status, 200);
    assert.equal(r.res.headers.get('content-type'), 'application/octet-stream');
    assert.ok((r.res.headers.get('content-disposition') ?? '').includes('attachment'));

    // 必须按字节读，不能走 text()——UTF-8 解码会把二进制内容改坏
    const buf = Buffer.from(await r.res.arrayBuffer());

    // 响应体必须是合法的 SQLite 文件（魔数 SQLite format 3\0）
    assert.ok(buf.subarray(0, 15).toString('latin1').startsWith('SQLite format 3'), '导出的不是 SQLite 文件');

    // 真正打开它，确认数据和源库一致 —— 这才是「备份可用」
    const backupPath = join(dir, 'verify-backup.db');
    writeFileSync(backupPath, buf);
    const bdb = openDb(backupPath);
    try {
      const n = (bdb.prepare('SELECT COUNT(*) AS c FROM items').get() as { c: number }).c;
      const src = (db.prepare('SELECT COUNT(*) AS c FROM items').get() as { c: number }).c;
      assert.equal(n, src, '备份里的物品数应和源库一致');
    } finally {
      bdb.close();
      rmSync(backupPath, { force: true });
    }
  });

  test('备份文件不留在数据目录里（不占用户空间）', async () => {
    await req('GET', '/api/admin/backup');
    const { readdirSync } = await import('node:fs');
    const leftovers = readdirSync(dir).filter((f) => f.startsWith('.backup-'));
    assert.equal(leftovers.length, 0, `临时备份文件没清掉：${leftovers.join(',')}`);
  });

  test('并发两次备份互不干扰，各自返回完整可用的库', async () => {
    // 之前临时文件名只精确到秒，两次并发拿到同一个路径：
    // 先完成的 unlink 掉对方正在写的文件 → 500 或读到半截备份。
    const [a, b] = await Promise.all([
      req('GET', '/api/admin/backup'),
      req('GET', '/api/admin/backup'),
    ]);
    assert.equal(a.status, 200, '并发备份 A 应成功');
    assert.equal(b.status, 200, '并发备份 B 应成功');

    for (const r of [a, b]) {
      const buf = Buffer.from(await r.res.arrayBuffer());
      assert.ok(buf.subarray(0, 15).toString('latin1').startsWith('SQLite format 3'), '并发备份也必须完整');
    }
  });

  test('手动清理返回各项计数', async () => {
    db.prepare('INSERT INTO op_log (op_id, kind, result, applied_at) VALUES (?,?,?,?)').run(
      'old-op',
      'item_create',
      '{}',
      // 幂等日志现在默认保留 180 天（要覆盖离线队列的有效期），
      // 所以过期样本必须放到 180 天以前。
      Date.now() - 200 * 86_400_000,
    );

    const r = await req('POST', '/api/admin/cleanup');
    assert.equal(r.status, 200);
    const b = r.body as Record<string, number>;
    assert.ok(b.op_log_deleted >= 1, '应该清掉过期的幂等记录');
    assert.equal(typeof b.orphan_photos_deleted, 'number');
    assert.equal(typeof b.photo_bytes_freed, 'number');
  });

  test('健康检查探数据库而不是回死值', async () => {
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal((r.body as Record<string, unknown>).db, 'ok');
    assert.ok((r.body as Record<string, number>).items! >= 0);
  });
});
