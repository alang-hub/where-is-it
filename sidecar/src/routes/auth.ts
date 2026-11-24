import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware } from '../lib/middleware.ts';
import type { DB } from '../db/index.ts';
import {
  hashPin,
  verifyPin,
  newToken,
  hashToken,
  TOKEN_TTL_MS,
} from '../lib/auth.ts';
import { now } from '../lib/id.ts';
import type { AuthUser } from '../lib/middleware.ts';
import {
  checkLoginAllowed,
  recordLoginFailure,
  clearLoginFailures,
} from '../lib/ratelimit.ts';

const routes = new Hono<AppEnv>();

/** 取客户端 IP：优先反代传的 X-Forwarded-For 第一段 */
function clientIp(c: { req: { header: (n: string) => string | undefined } }): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return c.req.header('x-real-ip') ?? 'unknown';
}

/** 签发令牌，返回明文和过期时间 */
function issueToken(db: DB, userId: number): { token: string; expires_at: number } {
  const ts = now();
  const token = newToken();
  const expiresAt = ts + TOKEN_TTL_MS;

  db.prepare(
    'INSERT INTO tokens (token_hash, user_id, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(hashToken(token), userId, ts, ts, expiresAt);

  // 顺手清理该用户已过期的令牌，避免表无限增长
  db.prepare('DELETE FROM tokens WHERE user_id = ? AND expires_at < ?').run(userId, ts);

  return { token, expires_at: expiresAt };
}

/** 首次使用：无任何用户时，允许创建第一个 owner */
routes.get('/status', (c) => {
  const db = c.get('db');
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  return c.json({ initialized: (row.c ?? 0) > 0 });
});

routes.post('/setup', async (c) => {
  const db = c.get('db');
  const row = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  if ((row.c ?? 0) > 0) {
    return c.json({ error: '系统已初始化，请直接登录' }, 400);
  }

  const body = (await c.req.json().catch(() => ({}))) as { name?: string; pin?: string };
  const name = body.name?.trim();
  const pin = body.pin?.trim();

  if (!name) return c.json({ error: '请填写名字' }, 400);
  if (name.length > 30) return c.json({ error: '名字太长了' }, 400);
  if (!pin || pin.length < 4) return c.json({ error: '密码至少 4 位' }, 400);
  if (pin.length > 64) return c.json({ error: '密码太长了' }, 400);

  const ts = now();
  const res = db
    .prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(name, 'owner', hashPin(pin), ts);

  const userId = Number(res.lastInsertRowid);
  const issued = issueToken(db, userId);

  return c.json({
    token: issued.token,
    expires_at: issued.expires_at,
    user: { id: userId, name, role: 'owner' },
  });
});

/**
 * 登录
 *
 * 有失败次数限制：6 位 PIN 只有 100 万种组合，
 * 不限流的话脚本几小时就能撞开。
 */
routes.post('/login', async (c) => {
  const db = c.get('db');
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; pin?: string };
  const name = body.name?.trim();
  const pin = body.pin?.trim();
  const ip = clientIp(c);

  if (!name || !pin) return c.json({ error: '请填写名字和密码' }, 400);
  if (name.length > 30 || pin.length > 64) {
    return c.json({ error: '名字或密码不对' }, 401);
  }

  // 先查是否已被锁定
  const gate = checkLoginAllowed(name, ip);
  if (!gate.allowed) {
    return c.json(
      {
        error: `尝试次数太多了，请 ${Math.ceil((gate.retryAfterSec ?? 900) / 60)} 分钟后再试`,
      },
      429,
    );
  }

  const user = db
    .prepare('SELECT id, name, role, pin_hash FROM users WHERE name = ?')
    .get(name) as (AuthUser & { pin_hash: string }) | undefined;

  // 用户不存在和密码错误返回同样的信息，不泄露账号是否存在
  if (!user || !verifyPin(pin, user.pin_hash)) {
    const r = recordLoginFailure(name, ip);
    if (r.locked) {
      return c.json(
        { error: `密码错误次数过多，账号已锁定 ${Math.ceil((r.retryAfterSec ?? 900) / 60)} 分钟` },
        429,
      );
    }
    return c.json({ error: '名字或密码不对' }, 401);
  }

  clearLoginFailures(name, ip);
  const issued = issueToken(db, user.id);

  return c.json({
    token: issued.token,
    expires_at: issued.expires_at,
    user: { id: user.id, name: user.name, role: user.role },
  });
});

routes.post('/logout', authMiddleware, (c) => {
  const db = c.get('db');
  const header = c.req.header('authorization') ?? '';
  const token = header.slice(7).trim();
  db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hashToken(token));
  return c.json({ ok: true });
});

/** 退出所有设备 */
routes.post('/logout-all', authMiddleware, (c) => {
  const db = c.get('db');
  const user = c.get('user');
  const header = c.req.header('authorization') ?? '';
  const current = hashToken(header.slice(7).trim());

  db.prepare('DELETE FROM tokens WHERE user_id = ? AND token_hash != ?').run(user.id, current);
  return c.json({ ok: true });
});

routes.get('/me', authMiddleware, (c) => c.json({ user: c.get('user') }));

/** 修改密码：需要旧密码，成功后吊销其他所有会话 */
routes.post('/change-pin', authMiddleware, async (c) => {
  const db = c.get('db');
  const user = c.get('user');
  const body = (await c.req.json().catch(() => ({}))) as {
    old_pin?: string;
    new_pin?: string;
  };

  const oldPin = body.old_pin?.trim();
  const newPin = body.new_pin?.trim();

  if (!oldPin || !newPin) return c.json({ error: '请填写原密码和新密码' }, 400);
  if (newPin.length < 4) return c.json({ error: '新密码至少 4 位' }, 400);
  if (newPin.length > 64) return c.json({ error: '新密码太长了' }, 400);
  if (newPin === oldPin) return c.json({ error: '新密码不能和旧的一样' }, 400);

  const row = db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(user.id) as
    | { pin_hash: string }
    | undefined;
  if (!row || !verifyPin(oldPin, row.pin_hash)) {
    return c.json({ error: '原密码不对' }, 401);
  }

  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin(newPin), user.id);

  // 改密码后让其他设备重新登录（当前设备保留）
  const header = c.req.header('authorization') ?? '';
  const current = hashToken(header.slice(7).trim());
  db.prepare('DELETE FROM tokens WHERE user_id = ? AND token_hash != ?').run(user.id, current);

  return c.json({ ok: true });
});

export default routes;
