/**
 * 查询参数解析工具
 *
 * 直接用 Number(c.req.query('limit')) 有两个坑：
 *   - ?limit=abc → NaN，拼进 SQL 会变成 "LIMIT NaN" → 语法错误 → 500
 *   - ?limit=-5 或 ?limit=999999 → 负数或超大值，逻辑没兜住
 * 统一在这里处理，路由层只关心业务。
 */

export interface NumberOpts {
  min?: number;
  max?: number;
  fallback: number;
}

export function parseIntParam(raw: string | undefined | null, opts: NumberOpts): number {
  if (raw === undefined || raw === null || raw.trim() === '') return opts.fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return opts.fallback;

  const t = Math.trunc(n);
  const min = opts.min ?? Number.MIN_SAFE_INTEGER;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  return Math.min(Math.max(t, min), max);
}

/** limit 参数的常用预设：1..200，默认 50 */
export function parseLimit(raw: string | undefined | null, fallback = 50, max = 200): number {
  return parseIntParam(raw, { min: 1, max, fallback });
}
