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

/**
 * 从 JSON 请求体里安全地取一个字符串。
 *
 * 为什么需要这个：路由里普遍写 `body.q?.trim()`，
 * 而可选链只挡住 null/undefined，挡不住**类型错误**。
 * 客户端（或任何人）发 `{"q": 123}` 时，
 * `123?.trim` 是 undefined，`undefined()` 直接 TypeError →
 * 全局 onError 接住 → 返回 500「服务器内部错误」。
 *
 * 一个参数类型不对就 500，会把真正的问题藏起来：
 * 客户端看到 500 以为是服务端挂了，服务端日志里只有一行 TypeError，
 * 排查方向从一开始就是错的。
 *
 * 这里返回 undefined 表示「没提供或不是字符串」，
 * 让调用方走各自的 400 分支，报出人看得懂的错。
 */
export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** 取字符串并 trim；非字符串返回 undefined */
export function trimmed(value: unknown): string | undefined {
  const s = str(value);
  return s === undefined ? undefined : s.trim();
}

/** 取字符串并 trim，非字符串或空串返回 fallback */
export function trimmedOr(value: unknown, fallback = ''): string {
  const s = trimmed(value);
  return s ? s : fallback;
}

/**
 * 读 JSON 请求体，且保证拿到的是一个普通对象。
 *
 * `await c.req.json().catch(() => ({}))` 只挡「不是合法 JSON」。
 * 合法但类型不对的 JSON 会原样穿过去：
 *   - `null`        → body.q 直接 TypeError → 全局 onError 500
 *   - `[]` / `"x"`  → 后续字段访问行为各异，大多也是 500
 * 这些都属于「客户端发错了」，应该是 400，而不是让服务端看起来挂了。
 *
 * 非法 JSON、null、数组、标量统一返回空对象，交给各路由原有的
 * 「请填写…」400 分支处理。
 */
export async function readJsonObject(
  req: { json: () => Promise<unknown> },
): Promise<Record<string, unknown>> {
  try {
    const value = await req.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return value as Record<string, unknown>;
  } catch {
    return {};
  }
}
