import type { Context, Next } from 'hono';
import type { DB } from '../db/index.ts';
import { hashToken, TOKEN_TTL_MS, TOKEN_RENEW_THRESHOLD_MS } from './auth.ts';
import { now } from './id.ts';

export interface AuthUser {
  id: number;
  name: string;
  role: 'owner' | 'member';
}

export interface AppEnv {
  Variables: {
    db: DB;
    user: AuthUser;
    dataDir: string;
  };
}

/**
 * 认证中间件
 *
 * 令牌存在 tokens 表，用 sha256 比对。三个要点：
 *  1. 校验 expires_at，过期直接拒绝（防止旧设备令牌永久有效）
 *  2. 滑动续期：剩余有效期不足 30 天时自动顺延，
 *     避免每天用的 App 突然在某天失效
 *  3. 续期只在必要时写库，不是每个请求都 UPDATE
 */
export async function authMiddleware(c: Context<AppEnv>, next: Next) {
  const db = c.get('db');
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (!token) {
    return c.json({ error: '未登录' }, 401);
  }

  const hash = hashToken(token);

  const row = db
    .prepare(
      `SELECT u.id, u.name, u.role, t.expires_at, t.last_seen
       FROM tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`,
    )
    .get(hash) as (AuthUser & { expires_at: number; last_seen: number }) | undefined;

  if (!row) {
    return c.json({ error: '登录已失效，请重新登录' }, 401);
  }

  const ts = now();

  // 过期：删掉这条记录并拒绝，让客户端走重新登录流程
  if (row.expires_at <= ts) {
    db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hash);
    return c.json({ error: '登录已过期，请重新登录' }, 401);
  }

  // 滑动续期：只在剩余不足阈值时才改 expires_at
  const needsRenew = row.expires_at - ts < TOKEN_RENEW_THRESHOLD_MS;
  // last_seen 只做「最近活跃时间」的粗粒度统计，不必每个请求都写。
  // SQLite 是单写锁，App 轮询/多设备并发时每个请求一次 UPDATE 会成为瓶颈。
  // 5 分钟内重复请求直接跳过写库；真要续期时也顺带刷新 last_seen。
  const LAST_SEEN_THROTTLE_MS = 5 * 60 * 1000;
  if (needsRenew || ts - row.last_seen >= LAST_SEEN_THROTTLE_MS) {
    if (needsRenew) {
      db.prepare('UPDATE tokens SET last_seen = ?, expires_at = ? WHERE token_hash = ?').run(
        ts,
        ts + TOKEN_TTL_MS,
        hash,
      );
    } else {
      db.prepare('UPDATE tokens SET last_seen = ? WHERE token_hash = ?').run(ts, hash);
    }
  }

  c.set('user', { id: row.id, name: row.name, role: row.role });
  await next();
}

/** 仅 owner 可执行（删除等） */
export async function ownerOnly(c: Context<AppEnv>, next: Next) {
  const user = c.get('user');
  if (user?.role !== 'owner') {
    return c.json({ error: '只有管理员能做这个操作' }, 403);
  }
  await next();
}
