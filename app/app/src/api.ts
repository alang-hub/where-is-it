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

/**
 * 给绕开 request() 的调用方（例如导出页的裸 fetch）复用全局 401 处理。
 * 不导出 handler 本身，避免页面拿到后自行决定是否登出。
 */
export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}

/* ────────────────── 配置存取 ────────────────── */

/**
 * 内存缓存
 *
 * 每次请求都读 4 个 AsyncStorage key（主/备地址 + 上次成功的地址 + 时间），
 * photoUrl 每张图也要读一遍——首页 50 张图就是 200 次跨桥调用。
 * 配置只在设置页改，模块里缓存一份即可；写配置时同步更新缓存。
 */
let configCache: { primary: string; fallback: string } | null = null;
let preferredCache: { value: string | null; at: number } | null = null;

export async function getServerConfig(): Promise<{ primary: string; fallback: string }> {
  if (configCache) return configCache;
  const [p, f] = await Promise.all([
    AsyncStorage.getItem(PRIMARY_KEY),
    AsyncStorage.getItem(FALLBACK_KEY),
  ]);
  configCache = { primary: p ?? '', fallback: f ?? '' };
  return configCache;
}

export async function setServerConfig(primary: string, fallback: string): Promise<void> {
  const next = { primary: normalizeBase(primary), fallback: normalizeBase(fallback) };
  await Promise.all([
    AsyncStorage.setItem(PRIMARY_KEY, next.primary),
    AsyncStorage.setItem(FALLBACK_KEY, next.fallback),
    AsyncStorage.removeItem(PREFERRED_KEY),
    AsyncStorage.removeItem(PREFERRED_AT_KEY),
  ]);
  configCache = next;
  preferredCache = { value: null, at: 0 };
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
    // 注意 IPv6 带方括号时不能按 ':' 切：`[::1]:3000`.split(':')[0] 只会得到 '['
    const authority = t.split('/')[0] ?? '';
    const bracketed = authority.startsWith('[');
    const host = bracketed
      ? authority.slice(1, authority.indexOf(']') > 0 ? authority.indexOf(']') : undefined).toLowerCase()
      : authority.split(':')[0]!.toLowerCase().trim();
    const looksIpv6 = bracketed || authority.split(':').length > 2;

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
      // Tailscale 的 100.64.0.0/10 也是明文 HTTP 的常见家庭组网地址。
      // 用户从备用地址提示里复制 `100.x.x.x:3000` 时通常会漏掉 http://，
      // 不能再按公网域名补成 https://，否则备用地址永远连不上。
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
      // IPv6 字面量（家用 NAS 常只开明文 HTTP）
      looksIpv6;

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

/**
 * 内存兜底 token：持久化存储（SecureStore / AsyncStorage）写失败时，
 * 至少让当前会话能用——否则登录显示成功，但 request() 每次 getToken()
 * 都读到 null，紧接着所有请求 401，用户被莫名踢回登录页。
 * 代价是重启后需要重新登录（存储确实没写进去），但当前会话不会立刻崩。
 */
let memoryToken: string | null = null;

export async function getToken(): Promise<string | null> {
  if (memoryToken) return memoryToken;
  try {
    if (isWeb) return await AsyncStorage.getItem(TOKEN_KEY);
    return await SecureStore.getItemAsync(TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function setToken(token: string): Promise<void> {
  memoryToken = token;
  try {
    if (isWeb) await AsyncStorage.setItem(TOKEN_KEY, token);
    else await SecureStore.setItemAsync(TOKEN_KEY, token);
  } catch {
    // 持久化失败：内存 token 已设，当前会话可用；下次冷启动要重新登录。
    console.warn('[token] 持久化失败，本次登录仅在应用运行期间有效');
  }
}

export async function clearToken(): Promise<void> {
  memoryToken = null;
  try {
    if (isWeb) await AsyncStorage.removeItem(TOKEN_KEY);
    else await SecureStore.deleteItemAsync(TOKEN_KEY);
  } catch {
    // 存储删除失败：内存已清，本次会话不会再以旧身份请求。
    // 极端情况下冷启动可能读回旧 token（Keychain 删不掉），但比串号时继续用旧身份好。
    console.warn('[token] 清除持久化 token 失败');
  }
}

/* ────────────────── 地址选择 ────────────────── */

async function getPreferred(): Promise<{ value: string | null; at: number }> {
  if (preferredCache) return preferredCache;
  const [value, at] = await Promise.all([
    AsyncStorage.getItem(PREFERRED_KEY),
    AsyncStorage.getItem(PREFERRED_AT_KEY),
  ]);
  preferredCache = { value, at: Number(at ?? 0) };
  return preferredCache;
}

async function currentBases(): Promise<string[]> {
  const { primary, fallback } = await getServerConfig();
  const preferred = await getPreferred();
  const fresh = Date.now() - preferred.at < PREFERRED_TTL;

  const bases = [primary, fallback].filter(Boolean);
  if (!bases.length) throw new ApiError(0, '还没设置服务器地址');

  // 最近成功的地址优先，省掉一次超时等待
  if (fresh && preferred.value === 'fallback' && fallback) return [fallback, primary].filter(Boolean);
  return bases;
}

async function rememberPreferred(base: string): Promise<void> {
  const { primary } = await getServerConfig();
  const value = base === primary ? 'primary' : 'fallback';
  const at = Date.now();
  preferredCache = { value, at };
  await Promise.all([
    AsyncStorage.setItem(PREFERRED_KEY, value),
    AsyncStorage.setItem(PREFERRED_AT_KEY, String(at)),
  ]);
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

      // 先解析响应体，401 也要拿到后端给的具体文案。
      // 之前在解析前就抛 UnauthorizedError()，把「密码错误」「原密码不对」
      // 等有信息量的提示全换成了硬编码的「登录已失效」，用户被误导。
      const text = await res.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { raw: text };
      }
      const serverError = (data as { error?: string })?.error;

      // 401 是业务信号，不是网络问题，直接抛。
      // 非匿名请求（带 token）的 401 多半是 token 在运行期失效了，
      // 通知全局处理器清 token 并跳登录页，避免界面卡在已登录态反复报错。
      // 登录/注册是 anonymous、改密码是 silent401 —— 它们的 401 只是校验失败，
      // 不该触发全局登出，文案也要如实显示后端的「名字或密码不对 / 原密码不对」。
      if (res.status === 401) {
        if (!opts.anonymous && !opts.silent401) unauthorizedHandler?.();
        throw new UnauthorizedError(serverError ?? '登录已失效，请重新登录');
      }

      if (!res.ok) {
        const msg = serverError ?? `请求失败（${res.status}）`;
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

  /**
   * 位置里的物品。
   * 后端按 limit/cursor 分页；返回 next_cursor 不为空就说明还有下一页，
   * 别再像以前那样把 200 条当成全部。
   */
  placeItems: (id: string, descendants = true, limit = 200, cursor?: string) => {
    const qs = new URLSearchParams({ descendants: descendants ? '1' : '0', limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return request<{ items: Item[]; next_cursor: string | null }>(
      `/api/places/${id}/items?${qs.toString()}`,
    );
  },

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
      /** 离线队列回放时用来认领在线批次里已创建的那一件 */
      client_request_id?: string;
      client_item_index?: number;
    }[];
    place_id: string;
    photo?: { uri: string; name: string; type: string };
    /** 客户端幂等键：超时重试/切备用地址时服务端据此去重 */
    request_id?: string;
  }) => {
    const form = new FormData();
    form.append('items', JSON.stringify(input.items));
    form.append('place_id', input.place_id);
    // 没传就生成一个：request() 内部会跨主备地址重试同一个 FormData，
    // 服务端看到同一个 request_id 就返回第一次建好的那批，而不是再建一遍。
    const requestId =
      input.request_id ?? `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    form.append('request_id', requestId);
    if (input.photo) {
      // React Native 的 FormData 需要这个形状的对象
      form.append('photo', input.photo as unknown as Blob);
    }
    return request<{ items: Item[]; replayed?: boolean }>('/api/items', {
      method: 'POST',
      form,
      timeout: 20000,
    });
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

  moveItem: (id: string, toPlaceId: string, note?: string, requestId?: string) =>
    request<{ event: unknown }>(`/api/items/${id}/move`, {
      method: 'POST',
      body: { to_place_id: toPlaceId, note, request_id: requestId },
    }),

  itemEvent: (
    id: string,
    body: { type: string; to_person?: string; note?: string; due_at?: number },
    requestId?: string,
  ) =>
    request<{ event?: unknown; lend_id?: number }>(`/api/items/${id}/event`, {
      method: 'POST',
      body: { ...body, request_id: requestId },
    }),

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

  /** owner 读取 AI 接口配置；只拿到掩码，完整 key 留在 NAS 上 */
  aiConfig: () =>
    request<{
      configured: boolean;
      key_masked: string | null;
      base_url: string;
      vision_model: string;
      chat_model: string;
      daily_limit: number;
    }>('/api/admin/ai-config'),

  /** 保存 AI Key / 兼容端点。api_key/base_url 传空字符串表示清除覆盖 */
  saveAiConfig: (patch: {
    api_key?: string;
    base_url?: string;
    daily_limit?: number;
    clear_key?: boolean;
  }) =>
    request<{
      ok: true;
      configured: boolean;
      key_masked: string | null;
      base_url: string;
      vision_model: string;
      chat_model: string;
      daily_limit: number;
    }>('/api/admin/ai-config', { method: 'PUT', body: patch }),

  stats: () =>
    request<{ items: number; places: number; open_lends: number; lost: number }>('/api/stats'),

  /* ── 离线同步 ── */
  sync: (since: number) =>
    request<{
      cursor: number;
      has_more: boolean;
      server_time: number;
      /** 服务端变更日志已裁剪到客户端游标之后，必须丢弃旧缓存全量重建 */
      needs_full_sync?: boolean;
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
  // 导出页自己拼 `${base}/api/export?format=...`：它需要跟当前主/备地址一致，
  // 不能在这里缓存一个固定域名（之前这里返回过 "csv"/"json"，是个死代码坑）。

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
 *
 * 缓存键必须含 base：只按 filename 缓存的话，切到备用地址后仍命中
 * 旧 base 拼出的 URL（此时主地址不通）→ 永久裂图。这里把 base 纳入键，
 * 地址一变自然 miss 重算。条目数设上限，避免长列表浏览无限增长。
 */
const photoUrlCache = new Map<string, string>();
const PHOTO_URL_CACHE_MAX = 500;

export async function photoUrl(filename: string | null): Promise<string | null> {
  if (!filename) return null;
  try {
    const bases = await currentBases(); // 内部已按 PREFERRED_KEY 排好优先顺序
    const base = bases[0];
    if (!base) return null;
    const key = `${base}|${filename}`;
    const hit = photoUrlCache.get(key);
    if (hit) return hit;
    const url = `${base}/photos/${encodeURIComponent(filename)}`;
    if (photoUrlCache.size >= PHOTO_URL_CACHE_MAX) {
      // 简单的 FIFO 淘汰：删最早插入的一条
      const oldest = photoUrlCache.keys().next().value;
      if (oldest) photoUrlCache.delete(oldest);
    }
    photoUrlCache.set(key, url);
    return url;
  } catch {
    // 还没配服务器地址（首次启动/退出后）或配置读取失败时，
    // 之前这里会抛出 Promise rejection；调用方都是 `photoUrl(...).then(...)`，
    // 没有 catch，最终变成满屏 UnhandledPromiseRejection。
    // 图片 URL 拼不出来就退回占位图，不该影响页面本身。
    return null;
  }
}

/** 账号切换/退出时清掉图片 URL 缓存，避免串号后残留旧会话拼出的地址 */
export function clearPhotoUrlCache(): void {
  photoUrlCache.clear();
}
