import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace } from '../src/lib/places.ts';
import { _resetRateLimiter, RATE_LIMIT_CONFIG } from '../src/lib/ratelimit.ts';
import { createApp } from '../src/app.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  return db;
}

const savedTrustProxy = process.env.TRUST_PROXY;

/**
 * 家庭直连部署没有可信代理。clientIp() 除了 XFF，还读 X-Real-IP。
 * 上一轮只堵了 XFF，X-Real-IP 第 83 行仍在「不信代理」时照读不误——
 * 攻击者每次换一个假 X-Real-IP 就得到一个新的限流桶，PIN 可无限撞。
 */
describe('登录限流不能被伪造 X-Real-IP 绕过（回归）', () => {
  beforeEach(() => {
    _resetRateLimiter();
    delete process.env.TRUST_PROXY;
  });
  afterEach(() => {
    if (savedTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = savedTrustProxy;
  });

  test('每次换一个假 X-Real-IP 的暴力尝试仍会被锁定', async () => {
    const db = freshDb();
    const app = createApp({ db, dataDir: '/tmp/test-xrealip' });

    let sawLock = false;
    for (let i = 1; i <= RATE_LIMIT_CONFIG.MAX_ATTEMPTS + 2; i++) {
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-real-ip': `198.51.100.${i}`, // 每次伪造一个新 IP
        },
        body: JSON.stringify({ name: 'nobody', pin: 'wrongpin' }),
      });
      if (res.status === 429) {
        sawLock = true;
        break;
      }
    }

    assert.ok(sawLock, '伪造 X-Real-IP 不该让限流失效');
  });
});
