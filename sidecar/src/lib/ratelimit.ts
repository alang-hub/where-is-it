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
/**
 * 全局按 IP 的失败计数：防「固定 IP、换用户名」撞库。
 * 只按「用户+IP」计数时，攻击者每次换个名字就有新的 5 次机会，第二层防护形同虚设。
 */
const ipRecords = new Map<string, AttemptRecord>();

/** 连续失败多少次触发锁定（单个「用户+IP」组合） */
const MAX_ATTEMPTS = 5;
/** 同一 IP 跨所有用户名的失败上限：比单用户阈值高，避免家人偶尔记错名就被全局锁 */
const MAX_ATTEMPTS_PER_IP = 20;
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
function sweepMap(map: Map<string, AttemptRecord>, now: number): void {
  if (map.size < 500) return;
  for (const [k, v] of map) {
    if (now - v.firstAt > SWEEP_AGE_MS && (!v.lockedUntil || v.lockedUntil < now)) {
      map.delete(k);
    }
  }
}

function sweep(now: number): void {
  sweepMap(records, now);
  sweepMap(ipRecords, now);
}

/** 判断一条记录当前是否处于锁定态，并处理锁定过期/窗口过期 */
function statusOf(rec: AttemptRecord | undefined, now: number): RateCheck {
  if (!rec) return { allowed: true, remaining: MAX_ATTEMPTS };
  if (rec.lockedUntil && rec.lockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000),
      remaining: 0,
    };
  }
  // 锁定已过期或窗口已过：调用方会删掉记录，这里先返回放行
  if ((rec.lockedUntil && rec.lockedUntil <= now) || now - rec.firstAt > WINDOW_MS) {
    return { allowed: true, remaining: MAX_ATTEMPTS };
  }
  return { allowed: true, remaining: Math.max(0, MAX_ATTEMPTS - rec.count) };
}

export interface RateCheck {
  allowed: boolean;
  retryAfterSec?: number;
  remaining?: number;
}

/** 登录前检查是否被锁（用户维度 + IP 维度，任一命中即拒绝） */
export function checkLoginAllowed(user: string, ip: string): RateCheck {
  const now = Date.now();
  sweep(now);

  const userCheck = statusOf(records.get(keyOf(user, ip)), now);
  if (!userCheck.allowed) return userCheck;

  const ipCheck = statusOf(ipRecords.get(ip), now);
  if (!ipCheck.allowed) return ipCheck;

  // 单用户维度的剩余次数给客户端看就够了（IP 维度阈值更高，不会先触发）
  return userCheck;
}

/** 在某个 Map 上记一次失败，返回是否触发锁定 */
function bump(map: Map<string, AttemptRecord>, key: string, max: number, now: number): boolean {
  const rec = map.get(key);
  if (!rec || now - rec.firstAt > WINDOW_MS || (rec.lockedUntil && rec.lockedUntil <= now)) {
    map.set(key, { count: 1, firstAt: now, lockedUntil: null });
    return false;
  }
  rec.count++;
  if (rec.count >= max) {
    rec.lockedUntil = now + LOCK_MS;
    return true;
  }
  return false;
}

/** 登录失败：同时累计「用户+IP」和「IP」两个维度 */
export function recordLoginFailure(user: string, ip: string): { locked: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const userLocked = bump(records, keyOf(user, ip), MAX_ATTEMPTS, now);
  const ipLocked = bump(ipRecords, ip, MAX_ATTEMPTS_PER_IP, now);
  if (userLocked || ipLocked) {
    return { locked: true, retryAfterSec: Math.ceil(LOCK_MS / 1000) };
  }
  return { locked: false };
}

/**
 * 登录成功：清掉这个「用户+IP」组合的失败记录。
 * 不清 IP 全局计数——那层是防撞库的，一个账号登录成功不代表这个 IP 干净，
 * 且让攻击者能用「先登对一个号」来重置全局计数等于自废武功。它会随窗口自然过期。
 */
export function clearLoginFailures(user: string, ip: string): void {
  records.delete(keyOf(user, ip));
}

/** 仅供测试：重置全部状态 */
export function _resetRateLimiter(): void {
  records.clear();
  ipRecords.clear();
}

export const RATE_LIMIT_CONFIG = { MAX_ATTEMPTS, MAX_ATTEMPTS_PER_IP, WINDOW_MS, LOCK_MS };
