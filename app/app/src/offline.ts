/**
 * 本地离线缓存与写入队列
 *
 * 设计目标：
 *  1. 断网时仍能浏览已同步的数据（只读可用）
 *  2. 断网时的写入进队列，联网后自动补发
 *  3. 联网时以服务器为准，本地只做镜像
 *
 * 冲突策略：不做花哨的三方合并。离线操作带原始时间戳，
 * 联网后按发生顺序推给服务端，服务端按序执行 = 后写胜。
 * 家用场景下几个人同时改同一件东西的概率极低，
 * 为它做 CRDT 是过度设计。
 */
import * as SQLite from 'expo-sqlite';
import type { Item, PlaceNode } from './api';

const DB_NAME = 'whereisit.db';

/**
 * 离线库只在原生平台启用。
 *
 * expo-sqlite 的 Web 实现依赖 wa-sqlite 的 wasm，
 * 在浏览器里初始化可能失败；而且 Web 版本来就不是发布目标。
 * 这里统一判断，Web 上所有缓存操作退化为空操作，
 * 让 App 的在线功能照常工作，不会因为缓存层挂掉而整页白屏。
 */
const WEB = typeof window !== 'undefined' && typeof document !== 'undefined';

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await db.execAsync(`
        PRAGMA journal_mode = WAL;

        CREATE TABLE IF NOT EXISTS cache_items (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS cache_places (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- 离线写入队列：按 seq 顺序补发
        CREATE TABLE IF NOT EXISTS op_queue (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          op_id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT
        );

        CREATE TABLE IF NOT EXISTS sync_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_queue_at ON op_queue(at);
      `);
      return db;
    })();
  }
  return dbPromise;
}

/** 包一层：Web 或数据库不可用时返回兜底值，不抛错 */
async function withDb<T>(fn: (db: SQLite.SQLiteDatabase) => Promise<T>, fallback: T): Promise<T> {
  if (WEB) return fallback;
  try {
    const db = await getDb();
    return await fn(db);
  } catch {
    return fallback;
  }
}

/* ────────────────── 缓存读写 ────────────────── */

export async function cacheItems(items: Item[]): Promise<void> {
  if (WEB || items.length === 0) return;
  if (items.length === 0) return;
  const db = await getDb();
  const ts = Date.now();
  await db.withTransactionAsync(async () => {
    for (const it of items) {
      await db.runAsync(
        'INSERT OR REPLACE INTO cache_items (id, payload, updated_at) VALUES (?, ?, ?)',
        it.id,
        JSON.stringify(it),
        ts,
      );
    }
  });
}

export async function cachePlaces(places: unknown[]): Promise<void> {
  if (WEB || places.length === 0) return;
  if (places.length === 0) return;
  const db = await getDb();
  const ts = Date.now();
  await db.withTransactionAsync(async () => {
    for (const p of places) {
      const id = (p as { id: string }).id;
      await db.runAsync(
        'INSERT OR REPLACE INTO cache_places (id, payload, updated_at) VALUES (?, ?, ?)',
        id,
        JSON.stringify(p),
        ts,
      );
    }
  });
}

export async function removeCachedItem(id: string): Promise<void> {
  if (WEB) return;
  const db = await getDb();
  await db.runAsync('DELETE FROM cache_items WHERE id = ?', id);
}

export async function removeCachedPlace(id: string): Promise<void> {
  if (WEB) return;
  const db = await getDb();
  await db.runAsync('DELETE FROM cache_places WHERE id = ?', id);
}

/** 离线浏览：全部物品（按更新时间倒序） */
export async function getCachedItems(limit = 100): Promise<Item[]> {
  if (WEB) return [];
  const db = await getDb();
  // 多取一些再做过滤：/api/sync 会把 discard 物品也同步下来（客户端需要收到
  // 状态变更），但在线列表按 ITEM_ALIVE 隐藏了它们，离线缓存也必须一致隐藏。
  const rows = await db.getAllAsync<{ payload: string }>(
    'SELECT payload FROM cache_items ORDER BY updated_at DESC LIMIT ?',
    limit * 2,
  );
  return rows
    .map((r) => JSON.parse(r.payload) as Item)
    .filter((it) => it.last_type !== 'discard' && !it.deleted_at)
    .slice(0, limit);
}

export async function getCachedItem(id: string): Promise<Item | null> {
  if (WEB) return null;
  const db = await getDb();
  const row = await db.getFirstAsync<{ payload: string }>(
    'SELECT payload FROM cache_items WHERE id = ?',
    id,
  );
  return row ? (JSON.parse(row.payload) as Item) : null;
}

/**
 * 从缓存重建位置树。
 *
 * 缓存是扁平的（服务端树被拍平后存进来），这里重新组装。
 * 注意：如果某个节点的父节点不在缓存里（父被删了，或缓存只同步了一部分），
 * 这个节点会被丢弃而不是当作根——否则已删除的位置会突然出现在首页。
 * 与服务端 getPlaceTree 的行为保持一致。
 */
export async function getCachedPlaces(): Promise<PlaceNode[]> {
  if (WEB) return [];
  const db = await getDb();
  const rows = await db.getAllAsync<{ payload: string }>(
    'SELECT payload FROM cache_places ORDER BY updated_at DESC',
  );

  const byId = new Map<string, PlaceNode>();
  for (const r of rows) {
    try {
      const p = JSON.parse(r.payload) as PlaceNode & { path?: string };
      if (!p?.id) continue;
      byId.set(p.id, {
        ...p,
        // 缓存里没有 item_count / photo 时给安全默认值，避免 UI 崩
        item_count: p.item_count ?? 0,
        photo: p.photo ?? null,
        children: [],
      });
    } catch {
      // 单条损坏不影响其他记录
    }
  }

  const roots: PlaceNode[] = [];
  for (const node of byId.values()) {
    if (!node.parent_id) {
      roots.push(node);
      continue;
    }
    const parent = byId.get(node.parent_id);
    if (parent) {
      parent.children.push(node);
    }
    // 父节点缺失 → 丢弃（父已删除），不当作根
  }

  // 稳定排序，避免每次渲染顺序跳动
  const sortRec = (nodes: PlaceNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    for (const n of nodes) sortRec(n.children);
  };
  sortRec(roots);

  return roots;
}

/** 离线本地搜索：无需联网也能找东西 */
export async function searchCached(q: string, limit = 40): Promise<Item[]> {
  if (WEB) return [];
  const db = await getDb();
  const all = await db.getAllAsync<{ payload: string }>(
    'SELECT payload FROM cache_items ORDER BY updated_at DESC LIMIT 1000',
  );
  // 和在线列表保持一致：已删除/已丢弃的物品不参与离线浏览和搜索
  const items = all
    .map((r) => JSON.parse(r.payload) as Item)
    .filter((it) => it.last_type !== 'discard' && !it.deleted_at);
  const needle = q.trim().toLowerCase();
  if (!needle) return items.slice(0, limit);

  const scored: { item: Item; s: number }[] = [];
  for (const it of items) {
    const hay = `${it.name} ${it.category} ${it.path} ${it.note ?? ''}`.toLowerCase();
    let s = 0;
    if (hay.includes(needle)) s += 2;
    const chars = [...new Set(needle)].filter((c) => c.trim());
    if (chars.length) {
      const hit = chars.filter((c) => hay.includes(c)).length;
      s += hit / chars.length;
    }
    if (s > 0.4) scored.push({ item: it, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.item);
}

export async function cacheStats(): Promise<{ items: number; places: number; pending: number }> {
  if (WEB) return { items: 0, places: 0, pending: 0 };
  const db = await getDb();
  const a = await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) AS c FROM cache_items');
  const b = await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) AS c FROM cache_places');
  const c = await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) AS c FROM op_queue');
  return { items: a?.c ?? 0, places: b?.c ?? 0, pending: c?.c ?? 0 };
}

/* ────────────────── 同步游标 ────────────────── */

export async function getSyncCursor(): Promise<number> {
  if (WEB) return 0;
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM sync_meta WHERE key = 'cursor'`,
  );
  return row ? Number(row.value) : 0;
}

export async function setSyncCursor(cursor: number): Promise<void> {
  if (WEB) return;
  const db = await getDb();
  await db.runAsync(
    `INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('cursor', ?)`,
    String(cursor),
  );
}

/* ────────────────── 离线写入队列 ────────────────── */

export type QueueKind = 'create_item' | 'move_item' | 'lend' | 'return' | 'rename_item';

export interface QueuedOp {
  seq: number;
  op_id: string;
  kind: QueueKind;
  payload: Record<string, unknown>;
  at: number;
  attempts: number;
  last_error: string | null;
}

function newOpId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 断网时把写操作排进队列 */
export async function enqueueOp(kind: QueueKind, payload: Record<string, unknown>): Promise<string> {
  const opId = newOpId();
  // Web 上没有本地库，直接返回一个 id 让调用方继续（在线状态下本来也不该走到这）
  if (WEB) return opId;

  const db = await getDb();
  await db.runAsync(
    'INSERT INTO op_queue (op_id, kind, payload, at) VALUES (?, ?, ?, ?)',
    opId,
    kind,
    JSON.stringify(payload),
    Date.now(),
  );
  return opId;
}

export async function getPendingOps(limit = 100): Promise<QueuedOp[]> {
  if (WEB) return [];
  const db = await getDb();
  const rows = await db.getAllAsync<{
    seq: number;
    op_id: string;
    kind: string;
    payload: string;
    at: number;
    attempts: number;
    last_error: string | null;
  }>('SELECT * FROM op_queue ORDER BY at ASC, seq ASC LIMIT ?', limit);
  return rows.map((r) => ({
    ...r,
    kind: r.kind as QueueKind,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
  }));
}

export async function pendingCount(): Promise<number> {
  if (WEB) return 0;
  const db = await getDb();
  const r = await db.getFirstAsync<{ c: number }>('SELECT COUNT(*) AS c FROM op_queue');
  return r?.c ?? 0;
}

export async function removeOps(opIds: string[]): Promise<void> {
  if (WEB) return;
  if (opIds.length === 0) return;
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const id of opIds) {
      await db.runAsync('DELETE FROM op_queue WHERE op_id = ?', id);
    }
  });
}

export async function bumpOpFailures(opIds: string[], error: string): Promise<void> {
  if (WEB) return;
  if (opIds.length === 0) return;
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const id of opIds) {
      await db.runAsync(
        'UPDATE op_queue SET attempts = attempts + 1, last_error = ? WHERE op_id = ?',
        error.slice(0, 300),
        id,
      );
    }
  });
}

/** 反复失败的操作用户可能已经不需要了，允许手动清掉 */
export async function clearQueue(): Promise<void> {
  if (WEB) return;
  const db = await getDb();
  await db.runAsync('DELETE FROM op_queue');
}

/** 彻底清空（退出登录时用） */
export async function wipeCache(): Promise<void> {
  if (WEB) return;
  const db = await getDb();
  await db.execAsync(`
    DELETE FROM cache_items; DELETE FROM cache_places;
    DELETE FROM op_queue; DELETE FROM sync_meta;
  `);
}
