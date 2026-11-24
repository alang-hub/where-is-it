import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

const KEYLEN = 32;

/** scrypt 派生 PIN 哈希，格式 scrypt$<salt-hex>$<hash-hex> */
export function hashPin(pin: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pin, salt, KEYLEN);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/** 恒定时间比对，避免时序侧信道 */
export function verifyPin(pin: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1]!, 'hex');
  const expected = Buffer.from(parts[2]!, 'hex');
  const actual = scryptSync(pin, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 生成访问令牌（返回明文，库里只存 sha256） */
export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 内容哈希，用于图片去重与问答缓存键 */
export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Token 有效期
 *
 * 90 天：对「每天都会打开」的 App 来说等于永久，
 * 但对丢失的设备是个兜底——最久 90 天后自动失效。
 * 每次使用会顺延（见 middleware 的滑动续期）。
 */
export const TOKEN_TTL_MS = 90 * 86_400_000;
/** 剩余有效期少于这个值就顺延，避免每次请求都写库 */
export const TOKEN_RENEW_THRESHOLD_MS = 30 * 86_400_000;
