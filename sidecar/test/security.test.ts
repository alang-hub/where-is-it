import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace } from '../src/lib/places.ts';
import { createItem, listItems } from '../src/lib/items.ts';
import {
  checkLoginAllowed,
  recordLoginFailure,
  clearLoginFailures,
  _resetRateLimiter,
  RATE_LIMIT_CONFIG,
} from '../src/lib/ratelimit.ts';
import { parseIntParam, parseLimit } from '../src/lib/params.ts';
import {
  hashPin,
  hashToken,
  newToken,
  TOKEN_TTL_MS,
  TOKEN_RENEW_THRESHOLD_MS,
} from '../src/lib/auth.ts';
import { now } from '../src/lib/id.ts';
import { createApp } from '../src/app.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  return db;
}

describe('★ 登录限流（回归）', () => {
  beforeEach(() => _resetRateLimiter());

  test('连续失败达到阈值后锁定', () => {
    const user = 'alice';
    const ip = '1.1.1.1';

    // 前 N-1 次不锁
    for (let i = 0; i < RATE_LIMIT_CONFIG.MAX_ATTEMPTS - 1; i++) {
      const r = recordLoginFailure(user, ip);
      assert.equal(r.locked, false, `第 ${i + 1} 次不该锁`);
    }

    // 第 N 次锁定
    const final = recordLoginFailure(user, ip);
    assert.equal(final.locked, true, '达到阈值应锁定');
    assert.ok((final.retryAfterSec ?? 0) > 0);

    // 锁定期间检查应被拒
    const gate = checkLoginAllowed(user, ip);
    assert.equal(gate.allowed, false);
    assert.ok((gate.retryAfterSec ?? 0) > 0);
  });

  test('锁定期间即使密码正确也不放行', () => {
    const user = 'bob';
    const ip = '2.2.2.2';
    for (let i = 0; i < RATE_LIMIT_CONFIG.MAX_ATTEMPTS; i++) recordLoginFailure(user, ip);

    assert.equal(checkLoginAllowed(user, ip).allowed, false);
  });

  test('登录成功清空失败计数', () => {
    const user = 'carol';
    const ip = '3.3.3.3';
    recordLoginFailure(user, ip);
    recordLoginFailure(user, ip);

    clearLoginFailures(user, ip);

    // 清空后重新计数，不该直接锁定
    const r = recordLoginFailure(user, ip);
    assert.equal(r.locked, false);
  });

  test('不同 IP 或不同用户互不影响', () => {
    const ip = '4.4.4.4';
    for (let i = 0; i < RATE_LIMIT_CONFIG.MAX_ATTEMPTS; i++) recordLoginFailure('dave', ip);

    assert.equal(checkLoginAllowed('dave', ip).allowed, false, 'dave@ip 应锁定');
    assert.equal(checkLoginAllowed('dave', '5.5.5.5').allowed, true, '换 IP 应放行');
    assert.equal(checkLoginAllowed('eve', ip).allowed, true, '换用户应放行');
  });

  test('剩余次数递减', () => {
    const user = 'frank';
    const ip = '6.6.6.6';
    assert.equal(checkLoginAllowed(user, ip).remaining, RATE_LIMIT_CONFIG.MAX_ATTEMPTS);
    recordLoginFailure(user, ip);
    assert.equal(checkLoginAllowed(user, ip).remaining, RATE_LIMIT_CONFIG.MAX_ATTEMPTS - 1);
  });
});

describe('★ 查询参数健壮性（回归）', () => {
  test('NaN 不会导致 SQL 语法错误', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    for (let i = 0; i < 3; i++) createItem(db, { name: `物品${i}`, place_id: home });

    // 之前 limit=NaN 会拼出 "LIMIT NaN" 直接抛错
    for (const lim of [NaN, undefined, null] as const) {
      const r = listItems(db, { limit: lim as number | undefined });
      assert.ok(Array.isArray(r.items), `limit=${String(lim)} 不该抛错`);
    }
  });

  test('limit 被夹在 1..200', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    for (let i = 0; i < 5; i++) createItem(db, { name: `x${i}`, place_id: home });

    assert.ok(listItems(db, { limit: 0 }).items.length >= 1, 'limit=0 应至少返回 1 条');
    assert.ok(listItems(db, { limit: -1 }).items.length >= 1, '负数应回到 1');
    assert.equal(listItems(db, { limit: 1e9 }).items.length, 5, '超大值应被夹到 200');
  });

  test('parseIntParam 各种脏输入', () => {
    const opts = { min: 1, max: 100, fallback: 50 };
    assert.equal(parseIntParam('abc', opts), 50, '非数字用兜底');
    assert.equal(parseIntParam('', opts), 50, '空串用兜底');
    assert.equal(parseIntParam(undefined, opts), 50);
    assert.equal(parseIntParam(null, opts), 50);
    assert.equal(parseIntParam('0', opts), 1, '低于下限夹到 1');
    assert.equal(parseIntParam('999', opts), 100, '高于上限夹到 100');
    assert.equal(parseIntParam('42', opts), 42);
    assert.equal(parseIntParam('42.9', opts), 42, '小数截断');
    assert.equal(parseIntParam('Infinity', opts), 50, 'Infinity 用兜底');
    assert.equal(parseIntParam('-Infinity', opts), 50);
    assert.equal(parseIntParam('NaN', opts), 50, '字符串 NaN 用兜底');
  });

  test('parseLimit 默认 50、上限 200', () => {
    assert.equal(parseLimit(undefined), 50);
    assert.equal(parseLimit('abc'), 50);
    assert.equal(parseLimit('500'), 200);
    assert.equal(parseLimit('10'), 10);
    assert.equal(parseLimit('500', 100, 500), 500, '可自定义上限');
  });
});

describe('★ Token 过期与续期（回归）', () => {
  test('过期 token 被拒绝', async () => {
    const db = freshDb();
    const ts = now();
    db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)').run(
      'u',
      'owner',
      hashPin('1234'),
      ts,
    );
    const uid = (db.prepare('SELECT id FROM users').get() as { id: number }).id;

    const expired = newToken();
    db.prepare(
      'INSERT INTO tokens (token_hash,user_id,created_at,last_seen,expires_at) VALUES (?,?,?,?,?)',
    ).run(hashToken(expired), uid, ts, ts, ts - 1000);

    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });
    const res = await app.request('/api/items', {
      headers: { authorization: `Bearer ${expired}` },
    });

    assert.equal(res.status, 401, '过期 token 应返回 401');
  });

  test('快过期的 token 会滑动续期', async () => {
    const db = freshDb();
    const ts = now();
    db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)').run(
      'u',
      'owner',
      hashPin('1234'),
      ts,
    );
    const uid = (db.prepare('SELECT id FROM users').get() as { id: number }).id;

    // 剩余 5 天，低于 30 天阈值
    const soon = newToken();
    db.prepare(
      'INSERT INTO tokens (token_hash,user_id,created_at,last_seen,expires_at) VALUES (?,?,?,?,?)',
    ).run(hashToken(soon), uid, ts, ts, ts + 5 * 86_400_000);

    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });
    const res = await app.request('/api/items', {
      headers: { authorization: `Bearer ${soon}` },
    });
    assert.equal(res.status, 200);

    const after = db
      .prepare('SELECT expires_at FROM tokens WHERE token_hash = ?')
      .get(hashToken(soon)) as { expires_at: number };
    const remainDays = Math.round((after.expires_at - now()) / 86_400_000);
    assert.ok(
      remainDays >= 88,
      `续期后应回到约 90 天，实际 ${remainDays} 天`,
    );
  });

  test('剩余充足时不重复写库续期', async () => {
    const db = freshDb();
    const ts = now();
    db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)').run(
      'u',
      'owner',
      hashPin('1234'),
      ts,
    );
    const uid = (db.prepare('SELECT id FROM users').get() as { id: number }).id;

    const fresh = newToken();
    const originalExpiry = ts + TOKEN_TTL_MS;
    db.prepare(
      'INSERT INTO tokens (token_hash,user_id,created_at,last_seen,expires_at) VALUES (?,?,?,?,?)',
    ).run(hashToken(fresh), uid, ts, ts, originalExpiry);

    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });
    await app.request('/api/items', { headers: { authorization: `Bearer ${fresh}` } });

    const after = db
      .prepare('SELECT expires_at FROM tokens WHERE token_hash = ?')
      .get(hashToken(fresh)) as { expires_at: number };

    // 不应改变到期时间（只更新 last_seen）
    assert.equal(after.expires_at, originalExpiry, '剩余充足时不该顺延');
  });

  test('TTL 与续期阈值关系合理', () => {
    assert.ok(TOKEN_RENEW_THRESHOLD_MS < TOKEN_TTL_MS, '续期阈值必须小于有效期');
  });
});

describe('★ 无认证的接口', () => {
  test('所有业务接口都需要 token', async () => {
    const db = freshDb();
    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });

    const guarded = [
      ['GET', '/api/items'],
      ['GET', '/api/places'],
      ['POST', '/api/items'],
      ['GET', '/api/lends/open'],
      ['GET', '/api/stale-items'],
      ['GET', '/api/export'],
      ['GET', '/api/suggest?q=a'],
      ['GET', '/api/ai/insights'],
    ] as const;

    for (const [method, path] of guarded) {
      const res = await app.request(path, { method });
      assert.equal(res.status, 401, `${method} ${path} 应要求认证`);
    }
  });

  test('健康检查与登录不需要 token', async () => {
    const db = freshDb();
    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });

    const health = await app.request('/api/health');
    assert.equal(health.status, 200, '健康检查应公开');

    const login = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', pin: 'y' }),
    });
    // 不该因为「没有 token」而被拦（那会是 401 之外的额外检查），
    // 用户不存在应返回 401，缺少字段应 400，被限流应 429
    assert.ok(
      [400, 401, 429].includes(login.status),
      `登录接口应可达，实际 ${login.status}`,
    );
    _resetRateLimiter();
  });
});

describe('★ 登录限流不能被伪造 X-Forwarded-For 绕过（回归）', () => {
  const savedTrustProxy = process.env.TRUST_PROXY;
  beforeEach(() => {
    _resetRateLimiter();
    // 家庭直连部署没有可信代理，测试默认这一档
    delete process.env.TRUST_PROXY;
  });

  test('每次换一个假 XFF 的暴力尝试仍会被锁定', async () => {
    const db = freshDb();
    const app = createApp({ db, dataDir: '/tmp/test-xff' });

    let sawLock = false;
    for (let i = 1; i <= RATE_LIMIT_CONFIG.MAX_ATTEMPTS + 1; i++) {
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `10.9.9.${i}`, // 每次都伪造一个新 IP
        },
        body: JSON.stringify({ name: 'nobody', pin: 'wrongpin' }),
      });
      if (res.status === 429) {
        sawLock = true;
        break;
      }
    }

    // 修复前：每个假 IP 都是独立的限流桶，永远锁不住 → 6 位 PIN 可无限撞
    assert.ok(sawLock, '伪造 XFF 不该让限流失效');
  });

  test('显式 TRUST_PROXY=1 时仍采信 XFF（真代理场景不回归）', async () => {
    process.env.TRUST_PROXY = '1';
    try {
      const db = freshDb();
      const app = createApp({ db, dataDir: '/tmp/test-xff-trusted' });

      // 两个不同 XFF 各失败 1 次，都不该锁
      for (const ip of ['203.0.113.1', '203.0.113.2']) {
        const res = await app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
          body: JSON.stringify({ name: 'nobody', pin: 'wrongpin' }),
        });
        assert.equal(res.status, 401, `可信代理下 ${ip} 的首次失败不该被锁`);
      }
    } finally {
      if (savedTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = savedTrustProxy;
    }
  });
});
