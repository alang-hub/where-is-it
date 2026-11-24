/**
 * 注册与账号管理
 *
 * 这一组的存在理由：账号体系是「谁能看到家里东西放在哪」的唯一关口。
 * 之前的设计是启动时按 .env 建一个 owner，等于强制所有人共用一个账号，
 * 而且很自然会把机器登录密码填进去 —— 那是错的。
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.ts';
import { createApp } from '../src/app.ts';
import { hashPin } from '../src/lib/auth.ts';

let dir: string;
let app: ReturnType<typeof createApp>;
let db: ReturnType<typeof openDb>;
const CODE = 'TESTCODE1';

async function req(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.request(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json as Record<string, unknown> };
}

describe('注册与账号管理', () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'whereisit-auth-'));
    process.env.DB_PATH = join(dir, 'test.db');
    process.env.SETUP_CODE = CODE;
    db = openDb(process.env.DB_PATH);
    app = createApp({ db, dataDir: dir });
  });

  after(() => {
    db.close();
    delete process.env.DB_PATH;
    delete process.env.SETUP_CODE;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('空库时 status 明确说还没初始化', async () => {
    const r = await req('GET', '/api/auth/status');
    assert.equal(r.status, 200);
    assert.equal(r.body.initialized, false);
    assert.equal(r.body.users, 0);
  });

  test('第一个注册的人成为管理员，且不需要邀请码', async () => {
    const r = await req('POST', '/api/auth/register', { name: '爸爸', pin: 'pass123456' });
    assert.equal(r.status, 201);
    const u = r.body.user as Record<string, unknown>;
    assert.equal(u.role, 'owner');
    assert.equal(u.name, '爸爸');
    assert.equal(r.body.is_first, true);
    assert.ok(typeof r.body.token === 'string' && (r.body.token as string).length > 20);
  });

  test('注册后 status 变成已初始化', async () => {
    const r = await req('GET', '/api/auth/status');
    assert.equal(r.body.initialized, true);
    assert.equal(r.body.users, 1);
    assert.equal(r.body.joinable, true);
  });

  test('密码少于 6 位被拒绝', async () => {
    const r = await req('POST', '/api/auth/register', { name: '小孩', pin: '123' });
    assert.equal(r.status, 400);
    assert.match(r.body.error as string, /6 位/);
  });

  test('第二个账号不给邀请码被拒绝', async () => {
    const r = await req('POST', '/api/auth/register', { name: '妈妈', pin: 'pass123456' });
    assert.equal(r.status, 400);
    assert.match(r.body.error as string, /邀请码/);
  });

  test('邀请码错了被拒绝', async () => {
    const r = await req('POST', '/api/auth/register', {
      name: '妈妈',
      pin: 'pass123456',
      code: 'WRONG123',
    });
    assert.equal(r.status, 403);
  });

  test('邀请码正确时成为普通成员', async () => {
    const r = await req('POST', '/api/auth/register', {
      name: '妈妈',
      pin: 'pass123456',
      code: CODE,
    });
    assert.equal(r.status, 201);
    const u = r.body.user as Record<string, unknown>;
    assert.equal(u.role, 'member');
    assert.equal(r.body.is_first, false);
  });

  test('邀请码不区分大小写', async () => {
    const r = await req('POST', '/api/auth/register', {
      name: '奶奶',
      pin: 'pass123456',
      code: CODE.toLowerCase(),
    });
    assert.equal(r.status, 201);
  });

  test('重名被拒绝', async () => {
    const r = await req('POST', '/api/auth/register', {
      name: '妈妈',
      pin: 'pass123456',
      code: CODE,
    });
    assert.equal(r.status, 409);
    assert.match(r.body.error as string, /已经有人用/);
  });

  test('注册的账号能登录', async () => {
    const r = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'pass123456' });
    assert.equal(r.status, 200);
    assert.equal((r.body.user as Record<string, unknown>).role, 'owner');
  });

  test('密码错登录失败', async () => {
    const r = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'wrongpass' });
    assert.equal(r.status, 401);
  });

  test('成员看不到用户列表，管理员可以', async () => {
    const member = await req('POST', '/api/auth/login', { name: '妈妈', pin: 'pass123456' });
    const asMember = await req('GET', '/api/auth/users', undefined, member.body.token as string);
    assert.equal(asMember.status, 403);

    const owner = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'pass123456' });
    const asOwner = await req('GET', '/api/auth/users', undefined, owner.body.token as string);
    assert.equal(asOwner.status, 200);
    assert.ok((asOwner.body.users as unknown[]).length >= 3);
  });

  test('管理员不能删自己', async () => {
    const owner = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'pass123456' });
    const me = owner.body.user as Record<string, number>;
    const r = await req('DELETE', `/api/auth/users/${me.id}`, undefined, owner.body.token as string);
    assert.equal(r.status, 400);
    assert.match(r.body.error as string, /不能删自己/);
  });

  test('管理员能删掉成员', async () => {
    const owner = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'pass123456' });
    const list = await req('GET', '/api/auth/users', undefined, owner.body.token as string);
    const grandma = (list.body.users as { id: number; name: string }[]).find((u) => u.name === '奶奶');
    assert.ok(grandma, '应该找得到奶奶');

    const r = await req('DELETE', `/api/auth/users/${grandma!.id}`, undefined, owner.body.token as string);
    assert.equal(r.status, 200);

    const after = await req('GET', '/api/auth/users', undefined, owner.body.token as string);
    assert.ok(!(after.body.users as { name: string }[]).some((u) => u.name === '奶奶'));
  });

  test('改密码要求原密码正确', async () => {
    const owner = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'pass123456' });
    const bad = await req(
      'POST',
      '/api/auth/change-pin',
      { old_pin: 'wrongold', new_pin: 'newpass123' },
      owner.body.token as string,
    );
    assert.equal(bad.status, 401);

    const good = await req(
      'POST',
      '/api/auth/change-pin',
      { old_pin: 'pass123456', new_pin: 'newpass123' },
      owner.body.token as string,
    );
    assert.equal(good.status, 200);

    const relogin = await req('POST', '/api/auth/login', { name: '爸爸', pin: 'newpass123' });
    assert.equal(relogin.status, 200);
  });

  test('邀请码暴力尝试会被限流', async () => {
    // 连续错很多次，应该在某一次之后变成 429
    let sawLock = false;
    for (let i = 0; i < 12; i++) {
      const r = await req('POST', '/api/auth/register', {
        name: `爆破${i}`,
        pin: 'pass123456',
        code: `BAD${String(i).padStart(5, '0')}`,
      });
      if (r.status === 429) {
        sawLock = true;
        break;
      }
    }
    assert.ok(sawLock, '连续猜错邀请码应该被限流');
  });
});
