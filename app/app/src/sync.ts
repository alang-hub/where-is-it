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
  wipeCache,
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
      const ops = await getPendingOps(100);
      if (ops.length > 0) {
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
          }
        } catch (e) {
          // 推送失败不算致命：可能是网络又断了，保留队列下次再试。
          // 但要留住原因并在结尾显示，不能被成功分支的 lastError:null 抹掉。
          pushError = e instanceof Error ? e.message : '离线记录没能同步，稍后重试';
        }
      }

      // ── 2. 再拉：服务端增量 ──
      let cursor = await getSyncCursor();
      let guard = 0;
      let hasMore = true;

      while (hasMore && guard < 40) {
        const r = await api.sync(cursor);

        // 服务端返回的 items 里，被删的会带 deleted_at。
        // 这些要从本地缓存移除，否则离线时还能看到已经删掉的东西。
        const alive = r.items.filter((it) => !it.deleted_at);
        const gone = r.items.filter((it) => it.deleted_at);
        await cacheItems(alive as Item[]);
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
      const cursor = await getSyncCursor();
      const r = await api.sync(cursor);

      const alive = r.items.filter((it) => !it.deleted_at);
      await cacheItems(alive as Item[]);
      for (const it of r.items.filter((x) => x.deleted_at)) await removeCachedItem(it.id);

      const places = r.places as { id: string; archived_at?: number | null }[];
      await cachePlaces(places.filter((p) => !p.archived_at));
      for (const p of places.filter((x) => x.archived_at)) await removeCachedPlace(p.id);

      await setSyncCursor(r.cursor);
      set({ lastSyncAt: Date.now(), offlineMode: false, state: 'idle' });
    } catch {
      set({ offlineMode: true, state: 'offline' });
    }
  },

  loadItems: async (opts = {}) => {
    try {
      const r = await api.items({ q: opts.q, limit: opts.limit ?? 60 });
      await cacheItems(r.items);
      set({ offlineMode: false });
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
      return r.tree;
    } catch {
      set({ offlineMode: true, state: 'offline' });
      return getCachedPlaces();
    }
  },

  refreshPending: async () => set({ pending: await pendingCount() }),

  clearAll: async () => {
    await wipeCache();
    set({ lastSyncAt: null, pending: 0, offlineMode: false, state: 'idle' });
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
  online: () => Promise<T>,
  kind: Parameters<typeof import('./offline').enqueueOp>[0],
  payload: Record<string, unknown>,
): Promise<{ result: T | null; queued: boolean }> {
  try {
    const result = await online();
    return { result, queued: false };
  } catch (e) {
    if (!isNetworkError(e)) throw e;

    const { enqueueOp } = await import('./offline');
    await enqueueOp(kind, payload);
    await useSync.getState().refreshPending();
    return { result: null, queued: true };
  }
}

/** 判断是否属于「网络不通」而不是「业务被拒」 */
export function isNetworkError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  // ApiError 带 status，非 0 的说明服务端有响应，是业务错误
  const status = (e as { status?: number })?.status;
  if (typeof status === 'number' && status > 0 && status < 500) return false;
  return /连不上|network|timeout|abort|fetch|failed/i.test(msg);
}
