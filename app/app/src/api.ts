/**
 * API 客户端
 *
 * 核心：主备地址自动切换。
 * 家里走 IPv6 域名最快，但在公司 WiFi / 部分公共网络上 IPv6 常常不通，
 * 所以配一个 Tailscale 备用地址。主地址 4 秒超时就切备用，
 * 成功后记住 5 分钟，避免每次请求都先等 4 秒超时。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

const PRIMARY_KEY = 'server.primary';
const FALLBACK_KEY = 'server.fallback';
const TOKEN_KEY = 'auth.token';
const PREFERRED_KEY = 'server.preferred';   // 'primary' | 'fallback'
const PREFERRED_AT_KEY = 'server.preferred_at';

const PRIMARY_TIMEOUT = 4000;
const PREFERRED_TTL = 5 * 60 * 1000;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'ApiError';
  }
}

/** 需要用户重新登录的信号（401） */
export class UnauthorizedError extends ApiError {
  constructor(message = '登录已失效，请重新登录') {
    super(401, message);
  }
}

/**
 * 全局 401 监听：token 在运行期失效（被别处 logout-all 踢下线、服务端清理过期）
 * 时，光在每个页面弹"登录已失效"不够——界面会卡在已登录态反复报错。
 * 由 _layout 注册处理器：清本地 token + 跳登录页。
 * 用回调而非直接 import store/router，避开 api ↔ store 循环依赖。
 */
let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

/* ────────────────── 配置存取 ────────────────── */

export async function getServerConfig(): Promise<{ primary: string; fallback: string }> {
  const [p, f] = await Promise.all([
    AsyncStorage.getItem(PRIMARY_KEY),
    AsyncStorage.getItem(FALLBACK_KEY),
  ]);
  return { primary: p ?? '', fallback: f ?? '' };
}

export async function setServerConfig(primary: string, fallback: string): Promise<void> {
  await Promise.all([
    AsyncStorage.setItem(PRIMARY_KEY, normalizeBase(primary)),
    AsyncStorage.setItem(FALLBACK_KEY, normalizeBase(fallback)),
  ]);
  await AsyncStorage.removeItem(PREFERRED_KEY);
  await AsyncStorage.removeItem(PREFERRED_AT_KEY);
}

/**
 * 归一化服务器地址
 *
 * 三个要点：
 *  1. 用户没写协议时补 https://（公网域名默认走 HTTPS）
 *  2. **但局域网 IP / localhost / .local 补 http://**
 *     内网部署通常只监听明文 HTTP（没有证书，也不该有），
 *     补成 https:// 会连不上，而报错信息是「名字或密码不对」，
 *     看起来像密码错了，完全误导排查方向。
 *  3. 去掉尾部斜杠，避免拼出 //api/xxx
 */
function normalizeBase(url: string): string {
  const t = url.trim();
  if (!t) return '';

  const hasScheme = /^https?:\/\//i.test(t);
  let scheme = 'https://';

  if (!hasScheme) {
    // 取出主机部分（去掉可能的路径和端口）
    const host = (t.split('/')[0] ?? '').split(':')[0]!.toLowerCase().trim();

    const isLan =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.lan') ||
      // 私有网段：10.x / 172.16-31.x / 192.168.x
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      // IPv6 字面量
      /^\[?[0-9a-f:]+:[0-9a-f:]+\]?$/i.test(host);

    if (isLan) scheme = 'http://';
  }

  const withScheme = hasScheme ? t : scheme + t;
  return withScheme.replace(/\/+$/, '');
}

/** 设置页的即时提示：这个地址看起来连不通时给出原因 */
export function describeBaseHint(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^https:\/\/(\d{1,3}\.){3}\d{1,3}(:\d+)?/i.test(t)) {
    return '局域网 IP 一般没有证书，应该用 http:// 开头';
  }
  return null;
}

/* ────────────────── 令牌 ────────────────── */

/**
 * 令牌存取
 *
 * 原生平台用 SecureStore（Keychain），更安全。
 * 但 SecureStore 在 Web 上没有实现，调用会抛
 * "setValueWithKeyAsync is not a function"，导致登录直接卡死。
 * 所以这里按平台分流：Web 退回 AsyncStorage（仅本地调试用途）。
 */
const isWeb = typeof window !== 'undefined' && typeof document !== 'undefined';

export async function getToken(): Promise<string | null> {
  try {
    if (isWeb) return await AsyncStorage.getItem(TOKEN_KEY);
    return await SecureStore.getItemAsync(TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function setToken(token: string): Promise<void> {
  try {
    if (isWeb) await AsyncStorage.setItem(TOKEN_KEY, token);
    else await SecureStore.setItemAsync(TOKEN_KEY, token);
  } catch {
    // 存不进去也不该阻断登录流程，退到内存由调用方持有
  }
}

export async function clearToken(): Promise<void> {
  try {
    if (isWeb) await AsyncStorage.removeItem(TOKEN_KEY);
    else await SecureStore.deleteItemAsync(TOKEN_KEY);
  } catch {
    /* 忽略 */
  }
}

/* ────────────────── 地址选择 ────────────────── */

async function currentBases(): Promise<string[]> {
  const { primary, fallback } = await getServerConfig();
  const preferred = await AsyncStorage.getItem(PREFERRED_KEY);
  const at = Number((await AsyncStorage.getItem(PREFERRED_AT_KEY)) ?? 0);
  const fresh = Date.now() - at < PREFERRED_TTL;

  const bases = [primary, fallback].filter(Boolean);
  if (!bases.length) throw new ApiError(0, '还没设置服务器地址');

  // 最近成功的地址优先，省掉一次超时等待
  if (fresh && preferred === 'fallback' && fallback) return [fallback, primary].filter(Boolean);
  return bases;
}

async function rememberPreferred(base: string): Promise<void> {
  const { primary } = await getServerConfig();
  await AsyncStorage.setItem(PREFERRED_KEY, base === primary ? 'primary' : 'fallback');
  await AsyncStorage.setItem(PREFERRED_AT_KEY, String(Date.now()));
}

/* ────────────────── 请求 ────────────────── */

interface RequestOptions {
  method?: string;
  body?: unknown;
  form?: FormData;
  timeout?: number;
  /** 跳过认证头（登录接口用） */
  anonymous?: boolean;
  /**
   * 该接口的 401 是业务校验失败，不是 token 失效。
   * 例如 change-pin 填错旧密码也返回 401——不该触发全局登出。
   */
  silent401?: boolean;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const bases = await currentBases();
  const token = opts.anonymous ? null : await getToken();

  let lastErr: unknown = null;

  for (const base of bases) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (opts.body !== undefined && !opts.form) headers['content-type'] = 'application/json';

    try {
      const res = await fetchWithTimeout(
        `${base}${path}`,
        {
          method: opts.method ?? 'GET',
          headers,
          body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
        },
        opts.timeout ?? PRIMARY_TIMEOUT,
      );

      // 401 是业务信号，不是网络问题，直接抛。
      // 非匿名请求（带 token）的 401 说明 token 在运行期失效了，
      // 通知全局处理器清 token 并跳登录页，避免界面卡在已登录态反复报错。
      // 登录/注册是 anonymous，它们的 401 只是密码错，不该触发全局登出。
      if (res.status === 401) {
        if (!opts.anonymous && !opts.silent401) unauthorizedHandler?.();
        throw new UnauthorizedError();
      }

      const text = await res.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { raw: text };
      }

      if (!res.ok) {
        const msg = (data as { error?: string })?.error ?? `请求失败（${res.status}）`;
        throw new ApiError(res.status, msg);
      }

      await rememberPreferred(base).catch(() => {});
      return data as T;
    } catch (e) {
      if (e instanceof UnauthorizedError) throw e;
      if (e instanceof ApiError && e.status !== 0 && e.status < 500) throw e;
      // 网络错误或 5xx：记下来，试下一个地址
      lastErr = e;
    }
  }

  if (lastErr instanceof ApiError) throw lastErr;
  throw new ApiError(0, '连不上服务器。检查网络，或确认在主地址不通时已配置备用地址。');
}

/* ────────────────── 具体接口 ────────────────── */

export interface PlaceNode {
  id: string;
  parent_id: string | null;
  name: string;
  kind: string;
  photo: string | null;
  note: string | null;
  item_count: number;
  children: PlaceNode[];
}

export interface Item {
  id: string;
  name: string;
  category: string;
  note: string | null;
  photo: string | null;
  thumb: string | null;
  path: string;
  place_id: string | null;
  place_chain: { id: string; name: string }[];
  is_lent: boolean;
  lent_to: string | null;
  last_type: string | null;
  last_at: number | null;
  name_source: 'ai' | 'manual' | 'ai_edited';
  ai_confidence: number | null;
  created_at: number;
  /** 上传人昵称（服务端 LEFT JOIN users 得到） */
  creator_name: string;
  /** 软删除时间戳；非空表示已删除 */
  deleted_at: number | null;
}

export interface HistoryEntry {
  id: number;
  type: string;
  path_from: string;
  path_to: string;
  at: number;
  note: string | null;
  is_derived: boolean;
}

export interface RecognizeResult {
  available: boolean;
  items: { name: string; category: string; confidence: number }[];
  reason?: string;
  cached?: boolean;
}

export interface AskResult {
  answer: string;
  items: Item[];
  suggestions: Item[];
  degraded: boolean;
  cached?: boolean;
}

/** 多轮对话的一轮 */
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatResult {
  answer: string;
  items: Item[];
  suggestions: Item[];
  degraded: boolean;
  reason: string | null;
  /** 命中的记录数，0 表示确实没找到 */
  matched: number;
}

export interface DraftItem {
  name: string;
  category: string;
  /** 详细说明：颜色、型号、放在哪个格子——比名称更能帮人回忆 */
  note: string;
  confidence: number;
  /** 来源：AI 预填还是手动添加 */
  source: 'ai' | 'manual';
  /** AI 原始建议，用于提交时记录纠错样本 */
  aiRaw?: { name: string; category: string };
}

export const api = {
  /* 认证 */
  login: (name: string, pin: string) =>
    request<{ token: string; user: { id: number; name: string; role: string } }>('/api/auth/login', {
      method: 'POST',
      body: { name, pin },
      anonymous: true,
    }),

  /** 系统是否已初始化。用来决定登录页显示「注册」还是「登录」 */
  authStatus: () =>
    request<{ initialized: boolean; users: number; joinable: boolean }>('/api/auth/status', {
      anonymous: true,
    }),

  /**
   * 注册
   * 第一个注册的账号会自动成为管理员，之后的需要邀请码。
   */
  register: (name: string, pin: string, code?: string) =>
    request<{
      token: string;
      user: { id: number; name: string; role: string };
      is_first: boolean;
    }>('/api/auth/register', {
      method: 'POST',
      body: { name, pin, code: code ?? '' },
      anonymous: true,
    }),

  me: () => request<{ user: { id: number; name: string; role: string } }>('/api/auth/me'),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  logoutAll: () => request<{ ok: boolean }>('/api/auth/logout-all', { method: 'POST' }),

  changePin: (old_pin: string, new_pin: string) =>
    request<{ ok: boolean }>('/api/auth/change-pin', {
      method: 'POST',
      body: { old_pin, new_pin },
      // 旧密码填错也是 401，但那是业务错误，不该把用户踢下线
      silent401: true,
    }),

  /* 位置 */
  placeTree: () => request<{ tree: PlaceNode[] }>('/api/places'),

  flatPlaces: () =>
    request<{
      places: {
        id: string;
        parent_id: string | null;
        name: string;
        kind: string;
        photo: string | null;
        path: string;
      }[];
    }>('/api/places/flat'),

  createPlace: (input: { parent_id: string | null; name: string; kind?: string }) =>
    request<{ place: PlaceNode }>('/api/places', { method: 'POST', body: input }),

  updatePlace: (id: string, patch: { parent_id?: string | null; name?: string }) =>
    request<{ place: PlaceNode; containerEventId: number | null; affectedItems: number }>(
      `/api/places/${id}`,
      { method: 'PATCH', body: patch },
    ),

  deletePlace: (id: string) => request<{ ok: boolean }>(`/api/places/${id}`, { method: 'DELETE' }),

  placeItems: (id: string, descendants = true) =>
    request<{ items: Item[] }>(`/api/places/${id}/items?descendants=${descendants ? '1' : '0'}`),

  /* 物品 */
  items: (params: { place_id?: string; q?: string; limit?: number; cursor?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.place_id) qs.set('place_id', params.place_id);
    if (params.q) qs.set('q', params.q);
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.cursor) qs.set('cursor', params.cursor);
    const s = qs.toString();
    return request<{ items: Item[]; next_cursor: string | null }>(`/api/items${s ? `?${s}` : ''}`);
  },

  item: (id: string) => request<{ item: Item; history: HistoryEntry[] }>(`/api/items/${id}`),

  createItems: (input: {
    items: {
      name: string;
      category: string;
      /** 详细说明，随记录一起入库并参与检索 */
      note?: string | null;
      name_source?: string;
      category_source?: string;
      ai_confidence?: number;
      ai_raw?: string;
    }[];
    place_id: string;
    photo?: { uri: string; name: string; type: string };
  }) => {
    const form = new FormData();
    form.append('items', JSON.stringify(input.items));
    form.append('place_id', input.place_id);
    if (input.photo) {
      // React Native 的 FormData 需要这个形状的对象
      form.append('photo', input.photo as unknown as Blob);
    }
    return request<{ items: Item[] }>('/api/items', { method: 'POST', form, timeout: 20000 });
  },

  updateItem: (id: string, patch: Partial<Pick<Item, 'name' | 'category' | 'note'>>) =>
    request<{ item: Item }>(`/api/items/${id}`, { method: 'PATCH', body: patch }),

  /** 换一张照片（只换图，不动其他字段） */
  replacePhoto: (id: string, photo: { uri: string; name: string; type: string }) => {
    const form = new FormData();
    form.append('photo', photo as unknown as Blob);
    return request<{ item: Item; deduped: boolean }>(`/api/items/${id}/photo`, {
      method: 'POST',
      form,
      timeout: 20000,
    });
  },

  deleteItem: (id: string) => request<{ ok: boolean }>(`/api/items/${id}`, { method: 'DELETE' }),

  moveItem: (id: string, toPlaceId: string, note?: string) =>
    request<{ event: unknown }>(`/api/items/${id}/move`, {
      method: 'POST',
      body: { to_place_id: toPlaceId, note },
    }),

  itemEvent: (id: string, body: { type: string; to_person?: string; note?: string; due_at?: number }) =>
    request<{ event?: unknown; lend_id?: number }>(`/api/items/${id}/event`, { method: 'POST', body }),

  openLends: () =>
    request<{
      lends: {
        lend_id: number;
        item_id: string;
        item_name: string;
        thumb: string | null;
        to_person: string;
        out_at: number;
        due_at: number | null;
        days_out: number;
        overdue: boolean;
      }[];
    }>('/api/lends/open'),

  /* AI */
  recognize: (photo: { uri: string; name: string; type: string }) => {
    const form = new FormData();
    form.append('photo', photo as unknown as Blob);
    // AI 可能慢，给足超时；服务端保证即使失败也返回 200
    return request<RecognizeResult>('/api/ai/recognize', { method: 'POST', form, timeout: 30000 });
  },

  ask: (q: string) =>
    request<AskResult>('/api/ai/ask', { method: 'POST', body: { q }, timeout: 30000 }),

  /**
   * 多轮对话
   * 带上历史，这样「那个呢」「还有别的吗」能接住。
   * 服务端保证即使 AI 挂了也返回本地确定性回答。
   */
  chat: (q: string, history: ChatTurn[]) =>
    request<ChatResult>('/api/ai/chat', {
      method: 'POST',
      body: { q, history: history.slice(-12) },
      timeout: 40000,
    }),

  /** 改昵称 */
  renameMe: (name: string) =>
    request<{ user: { id: number; name: string; role: string }; unchanged?: boolean }>('/api/auth/me', {
      method: 'PATCH',
      body: { name },
    }),

  aiStats: () =>
    request<{
      items_total: number;
      ai_assisted: number;
      ai_accepted_unchanged: number;
      ai_edited: number;
      acceptance_rate: number | null;
      corrections_recorded: number;
      category_errors: { category: string; mistakes: number }[];
    }>('/api/ai/stats'),

  stats: () =>
    request<{ items: number; places: number; open_lends: number; lost: number }>('/api/stats'),

  /* ── 离线同步 ── */
  sync: (since: number) =>
    request<{
      cursor: number;
      has_more: boolean;
      server_time: number;
      changes: { id: number; entity: string; entity_id: string; op: string; at: number }[];
      items: Item[];
      places: unknown[];
      lends: unknown[];
    }>(`/api/sync?since=${since}&limit=500`, { timeout: 15000 }),

  pushOps: (ops: { op_id: string; kind: string; at: number; payload: Record<string, unknown> }[]) =>
    request<{
      results: { op_id: string; ok: boolean; error?: string }[];
      cursor: number;
    }>('/api/sync/push', { method: 'POST', body: { ops }, timeout: 30000 }),

  /* ── 二维码贴纸 ── */
  placeLabel: (id: string) =>
    request<{
      place_id: string;
      name: string;
      path: string;
      payload: string;
      short_code: string;
      item_count: number;
    }>(`/api/places/${id}/label`),

  placeLabels: (place_ids: string[]) =>
    request<{
      labels: {
        place_id: string;
        name: string;
        path: string;
        payload: string;
        short_code: string;
        item_count: number;
      }[];
    }>('/api/places/labels', { method: 'POST', body: { place_ids } }),

  /* ── 超期未动 ── */
  staleItems: (days = 365, limit = 100) =>
    request<{
      days: number;
      items: (Item & { idle_days: number | null })[];
    }>(`/api/stale-items?days=${days}&limit=${limit}`),

  /* ── 导出 ── */
  exportUrl: (format: 'csv' | 'json' = 'csv') => `${format}`,

  /* ── 输入建议 ── */
  suggest: (q: string) =>
    request<{
      items: string[];
      categories: { category: string; c: number }[];
      places: { id: string; name: string }[];
    }>(`/api/suggest?q=${encodeURIComponent(q)}`),

  /* ── AI 洞察 ── */
  aiInsights: () =>
    request<{
      total_items: number;
      ai_assisted: number;
      ai_accepted: number;
      ai_edited: number;
      acceptance_rate: number | null;
      corrections: {
        ai_name: string | null;
        final_name: string | null;
        ai_category: string | null;
        final_category: string | null;
        created_at: number;
      }[];
      category_confusion: { ai_category: string; final_category: string; n: number }[];
    }>('/api/ai/insights'),
};

/**
 * 拼完整图片 URL（图片需要绝对地址）。
 *
 * 必须和 request() 用同一套主备记忆：图片是 <Image> 直接加载的裸 URL，
 * 走不到 request() 的自动切换。之前这里写死 primary || fallback，
 * 一旦主地址不通、文字请求已切到备用地址，所有图片都会裂图。
 */
export async function photoUrl(filename: string | null): Promise<string | null> {
  if (!filename) return null;
  const bases = await currentBases(); // 内部已按 PREFERRED_KEY 排好优先顺序
  const base = bases[0];
  if (!base) return null;
  return `${base}/photos/${encodeURIComponent(filename)}`;
}
