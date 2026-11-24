/**
 * 同步引擎
 *
 * 三件事：
 *  1. 拉：把服务端增量变更写进本地缓存
 *  2. 推：把离线期间的写操作按序补发给服务端
 *  3. 状态：给 UI 提供「在线/离线/待同步数量」
 *
 * 顺序很重要：先推后拉。
 * 否则刚在离线时新建的东西会被拉取结果覆盖掉。
 */
import { create } from 'zustand';
import { api, type Item, type PlaceNode } from './api';
import {
  cacheItems,
  cachePlaces,
  getSyncCursor,
  setSyncCursor,
  getPendingOps,
  removeOps,
  bumpOpFailures,
  pendingCount,
  getCachedItems,
  getCachedPlaces,
  searchCached,
  removeCachedItem,
  removeCachedPlace,
  wipeCacheKeepQueue,
} from './offline';

export type SyncState = 'idle' | 'syncing' | 'offline' | 'error';

interface SyncStore {
  state: SyncState;
  lastSyncAt: number | null;
  pending: number;
  lastError: string | null;
  /** 是否处于离线模式（读缓存） */
  offlineMode: boolean;

  /** 完整同步：先推后拉 */
  sync: () => Promise<void>;
  /** 只拉取（轻量，页面切换时用） */
  pull: () => Promise<void>;
  /** 读：优先在线，失败回落缓存 */
  loadItems: (opts?: { q?: string; limit?: number }) => Promise<{ items: Item[]; fromCache: boolean }>;
  loadPlaces: () => Promise<PlaceNode[]>;
  refreshPending: () => Promise<void>;
  clearAll: () => Promise<void>;
}

export const useSync = create<SyncStore>((set, get) => ({
  state: 'idle',
  lastSyncAt: null,
  pending: 0,
  lastError: null,
  offlineMode: false,

  sync: async () => {
    if (get().state === 'syncing') return;
    set({ state: 'syncing', lastError: null });
    // 推送失败也要让用户看见：之前 set(lastError) 会被结尾的成功
    // set({lastError:null}) 覆盖，等于把推送失败吞掉。
    let pushError: string | null = null;

    try {
      // ── 1. 先推：离线期间的写入 ──
      //
      // 队列一次只取 100 条（路由上限也是 100），但离线一整天可能攒下
      // 远不止 100 条。原来只推一批就结束，剩下的一直躺在手机里，
      // 要等用户下次手动同步或重启——期间服务端看起来「少了半天的记录」。
      // 这里循环排空，最多 5 批（500 条），避免一次请求占太久。
      // 有一批里出现失败就停下：失败项还留在队列里，继续循环只会重复撞同一个错。
      for (let round = 0; round < 5; round++) {
        const ops = await getPendingOps(100);
        if (ops.length === 0) break;

        try {
          const r = await api.pushOps(
            ops.map((o) => ({ op_id: o.op_id, kind: o.kind, at: o.at, payload: o.payload })),
          );

          const okIds = r.results.filter((x) => x.ok).map((x) => x.op_id);
          const failed = r.results.filter((x) => !x.ok);

          await removeOps(okIds);
          if (failed.length > 0) {
            await bumpOpFailures(
              failed.map((f) => f.op_id),
              failed.map((f) => f.error ?? '未知错误').join('; '),
            );
            // 之前只 bump 失败次数，不设置 pushError，结尾就会把状态设成 idle。
            // 结果是队列里明明有推不上去的操作，界面却只显示「N 项等着同步」，
            // 用户看不到到底卡在哪一条。
            const firstError = failed[0]?.error ?? '这条离线记录没能同步';
            pushError = failed.length > 1
              ? `有 ${failed.length} 项离线记录没能同步：${firstError}`
              : firstError;
            break;
          }
        } catch (e) {
          // 推送失败不算致命：可能是网络又断了，保留队列下次再试。
          // 但要留住原因并在结尾显示，不能被成功分支的 lastError:null 抹掉。
          pushError = e instanceof Error ? e.message : '离线记录没能同步，稍后重试';
          break;
        }
      }

      // ── 2. 再拉：服务端增量 ──
      let cursor = await getSyncCursor();
      let guard = 0;
      let hasMore = true;

      while (hasMore && guard < 40) {
        const r = await api.sync(cursor);

        // 服务端变更日志已被裁剪到我们的游标之后：旧缓存已经不可信，
        // 先整个丢掉，再把这次返回的完整快照写进去。否则离线太久的用户
        // 会永远停留在一半的旧数据上（被清理掉的那批变更再也补不回来）。
        if (r.needs_full_sync) {
          // 保留 op_queue：第一步推送失败的离线操作还要继续重试，不能丢
          await wipeCacheKeepQueue();
        }

        // 服务端返回的 items 里，被删的会带 deleted_at。
        // 这些要从本地缓存移除，否则离线时还能看到已经删掉的东西。
        // discard 同理：它没进软删除，但在列表/搜索里已经不可见。
        const kept = r.items.filter((it) => !it.deleted_at && it.last_type !== 'discard');
        const gone = r.items.filter((it) => it.deleted_at || it.last_type === 'discard');
        await cacheItems(kept as Item[]);
        for (const it of gone) await removeCachedItem(it.id);

        // 位置同理：archived_at 非空的是已删除的
        const places = r.places as { id: string; archived_at?: number | null }[];
        const livePlaces = places.filter((p) => !p.archived_at);
        await cachePlaces(livePlaces);
        for (const p of places.filter((x) => x.archived_at)) {
          await removeCachedPlace(p.id);
        }

        cursor = r.cursor;
        await setSyncCursor(cursor);
        hasMore = r.has_more;
        guard++;
      }

      const pending = await pendingCount();
      set({
        // 有操作没推上去 → 状态是 error，让用户看见而不是假装同步完成
        state: pushError ? 'error' : 'idle',
        lastSyncAt: Date.now(),
        pending,
        offlineMode: false,
        lastError: pushError,
      });
    } catch (e) {
      const pending = await pendingCount().catch(() => 0);
      set({
        state: 'offline',
        offlineMode: true,
        pending,
        lastError: e instanceof Error ? e.message : '同步失败',
      });
    }
  },

  pull: async () => {
    try {
      let cursor = await getSyncCursor();
      let hasMore = true;
      let guard = 0;

      // 和 sync 一样要翻页：/api/sync 一次最多返回 limit 条变更。
      // 只拉第一页就把 cursor 推到最后一条，下一批变更要等 5 分钟后
      // 的定时器才补——期间首页/位置页看到的都是旧数据。
      while (hasMore && guard < 40) {
        const r = await api.sync(cursor);

        // 定时轻量拉取也可能撞上「变更日志已裁剪」：同样要先清旧缓存再写快照
        if (r.needs_full_sync) await wipeCacheKeepQueue();

        // 丢弃和软删除一样，都是「用户已把它从清单里拿掉」。
        // 不能留在离线缓存里，否则断网时首页/位置页又会把它翻出来。
        const kept = r.items.filter((it) => !it.deleted_at && it.last_type !== 'discard');
        await cacheItems(kept as Item[]);
        for (const it of r.items.filter((x) => x.deleted_at || x.last_type === 'discard')) {
          await removeCachedItem(it.id);
        }

        const places = r.places as { id: string; archived_at?: number | null }[];
        await cachePlaces(places.filter((p) => !p.archived_at));
        for (const p of places.filter((x) => x.archived_at)) await removeCachedPlace(p.id);

        cursor = r.cursor;
        await setSyncCursor(cursor);
        hasMore = r.has_more;
        guard++;
      }

      // 定时 pull 只负责拉数据，不能替 push 下结论：
      // 如果上一轮 push 失败、队列里还有东西，这里把 state 改回 idle
      // 会让「推送失败」的错误条在 5 分钟后凭空消失，只剩待同步数量。
      set((s) => ({
        lastSyncAt: Date.now(),
        offlineMode: false,
        state: s.state === 'error' && s.pending > 0 ? 'error' : 'idle',
        lastError: s.state === 'error' && s.pending > 0 ? s.lastError : null,
      }));
    } catch {
      set({ offlineMode: true, state: 'offline' });
    }
  },

  loadItems: async (opts = {}) => {
    try {
      const r = await api.items({ q: opts.q, limit: opts.limit ?? 60 });
      await cacheItems(r.items);
      // 网络已经恢复：别让页面内容回来了、顶部却还挂着「离线中」。
      // state 之前只在 pull/sync 里回 idle，而首页直接调 api.items，
      // 断网后再打开首页会一直显示离线状态，直到五分钟后的定时 pull。
      set((s) => ({
        offlineMode: false,
        state: s.state === 'offline' ? 'idle' : s.state,
        lastError: s.state === 'offline' ? null : s.lastError,
      }));
      return { items: r.items, fromCache: false };
    } catch {
      // 在线失败 → 走缓存，用户至少还能看
      const items = opts.q ? await searchCached(opts.q, opts.limit ?? 60) : await getCachedItems(opts.limit ?? 60);
      set({ offlineMode: true, state: 'offline' });
      return { items, fromCache: true };
    }
  },

  loadPlaces: async () => {
    try {
      const r = await api.placeTree();
      // 把树拍平存进缓存
      const flat: unknown[] = [];
      const walk = (nodes: typeof r.tree) => {
        for (const n of nodes) {
          const { children, ...rest } = n;
          flat.push(rest);
          if (children?.length) walk(children);
        }
      };
      walk(r.tree);
      await cachePlaces(flat);
      set((s) => ({
        offlineMode: false,
        state: s.state === 'offline' ? 'idle' : s.state,
        lastError: s.state === 'offline' ? null : s.lastError,
      }));
      return r.tree;
    } catch {
      set({ offlineMode: true, state: 'offline' });
      return getCachedPlaces();
    }
  },

  refreshPending: async () => set({ pending: await pendingCount() }),

  clearAll: async () => {
    // 设置页的「清理本地缓存」只该清离线副本和同步游标。
    // 之前调用 wipeCache() 会把 op_queue 一起删掉——用户断网时记的移动/借还
    // 还没补发，点一下“清缓存”就永久丢了，而界面还写着「NAS 上的记录不会少」。
    await wipeCacheKeepQueue();
    const pending = await pendingCount();
    set({ lastSyncAt: null, pending, offlineMode: false, state: 'idle', lastError: null });
  },
}));

/* ────────────────── 在线优先 + 离线回落的写入 ────────────────── */

/**
 * 写操作包装器
 *
 * 在线：直接调服务端
 * 离线：入队，返回 queued=true，UI 显示「已保存，联网后自动同步」
 *
 * 注意只对网络类错误入队。业务错误（404、400 等）必须直接抛给用户，
 * 否则会出现「提示成功但实际什么都没做」的假象。
 */
export async function writeOrQueue<T>(
  online: (requestId: string) => Promise<T>,
  kind: Parameters<typeof import('./offline').enqueueOp>[0],
  payload: Record<string, unknown>,
): Promise<{ result: T; queued: false } | { result: null; queued: true }> {
  // 这次写操作的幂等键：在线重试、以及超时后转离线队列补发，都用同一个键。
  // 服务端 http_event:<用户>:<request_id> 命中就直接返回第一次的结果。
  const requestId = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const result = await online(requestId);
    return { result, queued: false };
  } catch (e) {
    if (!isNetworkError(e)) throw e;

    const { enqueueOp } = await import('./offline');
    await enqueueOp(kind, { ...payload, client_request_id: requestId });
    await useSync.getState().refreshPending();
    return { result: null, queued: true };
  }
}

/**
 * 判断是否属于「网络不通」而不是「业务被拒」。
 *
 * 优先看 ApiError.status —— 它比错误文案可靠：
 *   · status 0      = 请求没发出去 / 连不上（fetch 超时、DNS 失败、CORS 等）
 *   · status >= 500 = 服务端或网关故障（502 Bad Gateway / 503 Service Unavailable）
 *     这类是「暂时不可用」，应当入队等联网后补发，而不是当成业务错误让用户丢数据
 *   · 1xx~4xx       = 服务端明确答复「这件事不行」（校验失败、没权限、找不着），
 *     入队重试一万次也不会成功，必须当场报错
 *
 * 之前的写法只看中文文案 /连不上|network|.../：反向代理返回 502
 * "Service Unavailable"、DNS "ENOTFOUND"/"getaddrinfo failed" 时匹配不到，
 * 于是把网络故障误判成业务错误 → 不入队 → 用户以为东西丢了。
 * 文案匹配只作为 status 缺失时的兜底（例如原生层抛的非 ApiError）。
 */
export function isNetworkError(e: unknown): boolean {
  const status = (e as { status?: number })?.status;
  if (typeof status === 'number') {
    if (status >= 500) return true;
    if (status > 0) return false; // 1xx~4xx：明确的业务答复
    // status === 0：连不上，落入下面的文案兜底或直接视为网络错
    return true;
  }
  // 兜底文案匹配：既看 Error.message，也看普通对象的 message 字段
  // （有些原生层/第三方会 throw { message: 'getaddrinfo ENOTFOUND' } 而非 Error 实例）
  const msg = e instanceof Error
    ? e.message
    : (e as { message?: string })?.message ?? String(e);
  return /连不上|network|timeout|abort|fetch|failed|ENOTFOUND|getaddrinfo|ECONN/i.test(msg);
}
