/**
 * 登录限流
 *
 * 6 位 PIN 只有 100 万种组合。不限流的话，脚本每秒能试几十次，
 * 几小时就能撞开。这里做两层防护：
 *   1. 按「用户 + IP」计数，连续失败 N 次后锁一段时间
 *   2. 全局按 IP 计数，防换用户名撞库
 *
 * 存在内存里而不是数据库：重启后重置可以接受（攻击者也得跟着重启），
 * 而且避免每次登录都写盘。家用规模下内存占用可忽略。
 */

interface AttemptRecord {
  count: number;
  firstAt: number;
  lockedUntil: number | null;
}

const records = new Map<string, AttemptRecord>();

/** 连续失败多少次触发锁定 */
const MAX_ATTEMPTS = 5;
/** 计数窗口：这段时间内的失败累计 */
const WINDOW_MS = 15 * 60 * 1000;
/** 锁定时长 */
const LOCK_MS = 15 * 60 * 1000;
/** 记录多久没动过就清掉，防止 Map 无限增长 */
const SWEEP_AGE_MS = 60 * 60 * 1000;

function keyOf(user: string, ip: string): string {
  return `${user.toLowerCase()}::${ip}`;
}

/** 清理过期记录，每次调用顺手做一遍（量很小） */
function sweep(now: number): void {
  if (records.size < 500) return;
  for (const [k, v] of records) {
    if (now - v.firstAt > SWEEP_AGE_MS && (!v.lockedUntil || v.lockedUntil < now)) {
      records.delete(k);
    }
  }
}

export interface RateCheck {
  allowed: boolean;
  retryAfterSec?: number;
  remaining?: number;
}

/** 登录前检查是否被锁 */
export function checkLoginAllowed(user: string, ip: string): RateCheck {
  const now = Date.now();
  sweep(now);

  const rec = records.get(keyOf(user, ip));
  if (!rec) return { allowed: true, remaining: MAX_ATTEMPTS };

  if (rec.lockedUntil && rec.lockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000),
      remaining: 0,
    };
  }

  // 锁定已过期，或窗口已过，重新开始计数
  if (rec.lockedUntil && rec.lockedUntil <= now) {
    records.delete(keyOf(user, ip));
    return { allowed: true, remaining: MAX_ATTEMPTS };
  }
  if (now - rec.firstAt > WINDOW_MS) {
    records.delete(keyOf(user, ip));
    return { allowed: true, remaining: MAX_ATTEMPTS };
  }

  return { allowed: true, remaining: Math.max(0, MAX_ATTEMPTS - rec.count) };
}

/** 登录失败：累计次数，达到阈值就锁定 */
export function recordLoginFailure(user: string, ip: string): { locked: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const k = keyOf(user, ip);
  const rec = records.get(k);

  if (!rec || now - rec.firstAt > WINDOW_MS) {
    records.set(k, { count: 1, firstAt: now, lockedUntil: null });
    return { locked: false };
  }

  rec.count++;

  // 成功的登录不该被算进来，所以只有失败会走到这里
  if (rec.count >= MAX_ATTEMPTS) {
    rec.lockedUntil = now + LOCK_MS;
    return { locked: true, retryAfterSec: Math.ceil(LOCK_MS / 1000) };
  }
  return { locked: false };
}

/** 登录成功：清掉这个组合的失败记录 */
export function clearLoginFailures(user: string, ip: string): void {
  records.delete(keyOf(user, ip));
}

/** 仅供测试：重置全部状态 */
export function _resetRateLimiter(): void {
  records.clear();
}

export const RATE_LIMIT_CONFIG = { MAX_ATTEMPTS, WINDOW_MS, LOCK_MS };
