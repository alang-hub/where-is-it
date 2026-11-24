import { randomBytes } from 'node:crypto';

// Crockford base32，去掉 i l o u 这类易混字符，方便口头念、手抄
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** 生成 12 字符的短 ID，可带前缀便于肉眼区分（如 pl_ / it_） */
export function newId(prefix = ''): string {
  const bytes = randomBytes(12);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % 32];
  return prefix ? `${prefix}_${out}` : out;
}

/** 当前时间（unix 毫秒） */
export function now(): number {
  return Date.now();
}
