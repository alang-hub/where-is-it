import type { DB } from '../db/index.ts';
import { recordChange, recordChanges } from '../db/index.ts';
import { newId, now } from '../lib/id.ts';
import { ALIVE_IN_PLACE } from './alive.ts';

export interface Place {
  id: string;
  parent_id: string | null;
  name: string;
  kind: string;
  photo: string | null;
  note: string | null;
  sort_order: number;
  created_at: number;
  archived_at: number | null;
}

export const PLACE_KINDS = ['house', 'room', 'furniture', 'container', 'temp'] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

/** 取单个位置 */
export function getPlace(db: DB, id: string): Place | null {
  const row = db.prepare('SELECT * FROM places WHERE id = ?').get(id) as Place | undefined;
  return row ? { ...row } : null;
}

/**
 * 位置名称校验（最后一道防线）
 *
 * 参数是 unknown：调用方是 JSON 请求体，类型断言 `as { name?: string }`
 * 只是让编译器闭嘴，运行时传数字进来 `.trim()` 就炸。
 * 校验函数必须自己挡住，而不是假设上游守规矩。
 */
export function validatePlaceName(raw: unknown, maxLen = 100): string {
  if (typeof raw !== 'string') throw new HttpError(400, '位置名称必须是文字');
  const t = raw.trim();
  if (!t) throw new HttpError(400, '位置名称不能为空');
  if (t.length > maxLen) throw new HttpError(400, `位置名称太长了（最多 ${maxLen} 字）`);
  return t;
}

/** 位置的备注/说明：null 合法，脏类型 400 */
export function validatePlaceNote(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new HttpError(400, '位置说明必须是文字');
  if (raw.length > 2000) throw new HttpError(400, '位置说明太长了（最多 2000 字）');
  return raw;
}

/** 位置类型：只做类型和长度校验，保留旧数据里的自定义值 */
export function validatePlaceKind(raw: unknown): string {
  if (raw === undefined || raw === null) return 'container';
  if (typeof raw !== 'string') throw new HttpError(400, '位置类型必须是文字');
  const t = raw.trim();
  if (!t) return 'container';
  if (t.length > 20) throw new HttpError(400, '位置类型太长了（最多 20 字）');
  return t;
}

/** 位置照片文件名：和物品照片同一套规则（服务端生成，单层文件名） */
export function validatePlacePhoto(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new HttpError(400, '位置照片必须是文件名');
  const t = raw.trim();
  if (!t) return null;
  if (t.length > 200 || /[\\/]/.test(t) || t === '.' || t === '..') {
    throw new HttpError(400, '位置照片文件名不合法');
  }
  return t;
}

/**
 * 路径缓存（单次请求内有效）
 *
 * listItems 一次返回 50 条，每条都要算一次完整路径。
 * 同一个盒子里的 50 件东西共用同一条路径，重复算 50 次纯属浪费。
 * 用 Map 做批量场景的去重；不传 cache 就退回单次查询。
 */
export type PlaceChainCache = Map<string, Place[]>;

export function getPlaceChainCached(db: DB, id: string, cache?: PlaceChainCache): Place[] {
  if (!cache) return getPlaceChain(db, id);
  const hit = cache.get(id);
  if (hit) return hit;
  const chain = getPlaceChain(db, id);
  cache.set(id, chain);
  return chain;
}

/**
 * 从根到该位置的完整路径。
 * 用递归 CTE 向上找祖先，再倒序输出「家 › 卧室 › 衣柜 › 蓝盒」。
 */
export function getPlaceChain(db: DB, id: string): Place[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE chain(id, parent_id, name, kind, photo, note, sort_order, created_at, archived_at, depth) AS (
         SELECT id, parent_id, name, kind, photo, note, sort_order, created_at, archived_at, 0
         FROM places WHERE id = ?
         UNION ALL
         SELECT p.id, p.parent_id, p.name, p.kind, p.photo, p.note, p.sort_order, p.created_at, p.archived_at, chain.depth + 1
         FROM places p JOIN chain ON p.id = chain.parent_id
         WHERE chain.depth < 64
       )
       SELECT id, parent_id, name, kind, photo, note, sort_order, created_at, archived_at
       FROM chain ORDER BY depth DESC`,
    )
    .all(id) as Place[];
  return rows.map((r) => ({ ...r }));
}

/** 路径名串：家 › 卧室 › 衣柜 */
export function getPlacePathLabel(db: DB, id: string | null): string {
  if (!id) return '';
  return getPlaceChain(db, id).map((p) => p.name).join(' › ');
}

/**
 * 该位置的全部后代 id（含自身）。
 * 带 visited 集合防环——虽然写入时已校验，但读路径也不能假设数据永远干净。
 */
export function getSubtreeIds(db: DB, rootId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE sub(id, depth) AS (
         SELECT id, 0 FROM places WHERE id = ?
         UNION ALL
         SELECT p.id, sub.depth + 1 FROM places p JOIN sub ON p.parent_id = sub.id
         WHERE sub.depth < 64
       )
       SELECT id FROM sub`,
    )
    .all(rootId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** 判断 maybeDescendant 是否为 ancestorId 的后代（或自身） */
export function isSelfOrDescendant(db: DB, ancestorId: string, maybeDescendant: string): boolean {
  if (ancestorId === maybeDescendant) return true;
  return getSubtreeIds(db, ancestorId).includes(maybeDescendant);
}

export interface PlaceNode extends Place {
  children: PlaceNode[];
  item_count: number;
}

/**
 * 构建嵌套位置树
 *
 * item_count 是**含后代**的总数。
 *
 * 之前只统计「直接放在这个位置」的物品，导致「家」显示 0 件——
 * 东西实际都在卧室、厨房的盒子里。用户看到父位置是空的会以为数据丢了。
 */
export function getPlaceTree(db: DB): PlaceNode[] {
  const rows = db
    .prepare(
      `SELECT p.* FROM places p WHERE p.archived_at IS NULL
       ORDER BY p.sort_order ASC, p.created_at ASC`,
    )
    .all() as Place[];

  // 一次查出「每个位置直接有多少件」
  //
  // 必须排除软删除的：item_current 只有事件流推导出的当前位置，
  // 不含 deleted_at。删掉的物品仍然留在 item_current 里，
  // 直接 COUNT 会让位置卡片显示「3 件」而列表只有 1 件，
  // 并且让空位置永远删不掉。
  const directRows = db
    .prepare(
      `SELECT ic.place_id AS place_id, COUNT(*) AS c FROM item_current ic
       WHERE ${ALIVE_IN_PLACE('ic')}
       GROUP BY ic.place_id`,
    )
    .all() as { place_id: string; c: number }[];

  const directCount = new Map<string, number>();
  for (const r of directRows) directCount.set(r.place_id, r.c);

  const byId = new Map<string, PlaceNode>();
  for (const r of rows) {
    byId.set(r.id, { ...r, children: [], item_count: directCount.get(r.id) ?? 0 });
  }

  const roots: PlaceNode[] = [];
  for (const node of byId.values()) {
    if (node.parent_id) {
      const parent = byId.get(node.parent_id);
      // 父节点不在集合里（已归档）→ 这个节点也不该出现
      if (parent) parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // 自底向上累加：父位置的计数 = 自身直接计数 + 所有子位置计数
  const accumulate = (node: PlaceNode): number => {
    let total = directCount.get(node.id) ?? 0;
    for (const child of node.children) total += accumulate(child);
    node.item_count = total;
    return total;
  };
  for (const r of roots) accumulate(r);

  return roots;
}

/** 判断位置是否已归档（软删除） */
export function isPlaceArchived(db: DB, id: string): boolean {
  const row = db.prepare('SELECT archived_at FROM places WHERE id = ?').get(id) as
    | { archived_at: number | null }
    | undefined;
  return !!row?.archived_at;
}

export function createPlace(
  db: DB,
  input: { parent_id?: string | null; name: string; kind?: string; photo?: string | null; note?: string | null },
): Place {
  const id = newId('pl');
  const ts = now();
  const parentId = input.parent_id ?? null;
  if (parentId !== null && typeof parentId !== 'string') {
    throw new HttpError(400, '父位置参数不合法');
  }
  // kind / photo / note 都来自 JSON，类型不对时不能直接绑进 SQL
  const kind = validatePlaceKind(input.kind);
  const photo = validatePlacePhoto(input.photo);
  const note = validatePlaceNote(input.note);

  if (parentId) {
    const parent = getPlace(db, parentId);
    if (!parent) throw new HttpError(404, '父位置不存在');
    // 不能在已归档的位置下新建：那个位置已经删了，新建的东西会变成孤儿
    if (parent.archived_at) {
      throw new HttpError(400, '这个位置已经被删除了，不能在它下面新建');
    }
  }

  // 同 validateName：JSON 请求体里的 name 可能是任何类型，
  // 直接 .trim() 遇到数字会 TypeError → 500。
  const name = validatePlaceName(input.name);
  if (!name) throw new HttpError(400, '位置名称不能为空');

  db.prepare(
    `INSERT INTO places (id, parent_id, name, kind, photo, note, sort_order, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, parentId, name, kind, photo, note, 0, ts);
  recordChange(db, 'place', id, 'upsert', ts);
  return getPlace(db, id)!;
}

/**
 * 更新位置。移动位置（改 parent_id）时会记一条容器搬迁事件，
 * 物品自身的 location 不动——它们还在同一个盒子里，只是盒子换了地方。
 */
export function updatePlace(
  db: DB,
  id: string,
  patch: { name?: string; note?: string | null; parent_id?: string | null; kind?: string; photo?: string | null },
  actorId: number | null = null,
): { place: Place; containerEventId: number | null; affectedItems: number } {
  const existing = getPlace(db, id);
  if (!existing) throw new HttpError(404, '位置不存在');

  // parent_id 可能是对象/数字；先挡住再进 SQL
  if (patch.parent_id !== undefined && patch.parent_id !== null && typeof patch.parent_id !== 'string') {
    throw new HttpError(400, '父位置参数不合法');
  }

  const ts = now();
  let containerEventId: number | null = null;
  let affectedItems = 0;
  // 搬迁时算过一次子树，下面补 item change 时直接复用，避免同一个递归 CTE 跑两遍
  let subtreeIds: string[] | null = null;

  const movingParent = patch.parent_id !== undefined && patch.parent_id !== existing.parent_id;

  if (movingParent) {
    const newParent = patch.parent_id;
    if (newParent) {
      const parent = getPlace(db, newParent);
      if (!parent) throw new HttpError(404, '目标父位置不存在');
      if (parent.archived_at) {
        throw new HttpError(400, '目标父位置已经被删除了');
      }
      // 不能把位置挂到自己或自己的后代下面，否则树成环
      if (isSelfOrDescendant(db, id, newParent)) {
        throw new HttpError(400, '不能把位置移动到它自己或它的子位置下');
      }
    }
    // 先统计会跟着一起“换路径”的物品数量
    subtreeIds = getSubtreeIds(db, id);
    const subtree = subtreeIds;
    const ph = subtree.map(() => '?').join(',');
    const cnt = db
      .prepare(
        `SELECT COUNT(*) AS c FROM item_current ic
         WHERE ic.place_id IN (${ph}) AND ${ALIVE_IN_PLACE('ic')}`,
      )
      .get(...subtree) as { c: number };
    affectedItems = cnt.c ?? 0;

    // 记容器搬迁事件（item_id 为 NULL，place_id 指向被搬的容器）
    const res = db
      .prepare(
        `INSERT INTO events (item_id, type, from_place, to_place, place_id, actor_id, at, note)
         VALUES (NULL, 'move_container', ?, ?, ?, ?, ?, NULL)`,
      )
      .run(existing.parent_id, newParent, id, actorId, ts);
    containerEventId = Number(res.lastInsertRowid);
  }

  const fields: string[] = [];
  const vals: (string | number | null)[] = [];
  if (patch.name !== undefined) {
    // 走统一校验：改名同样可能是数字/对象
    fields.push('name = ?');
    vals.push(validatePlaceName(patch.name));
  }
  if (patch.note !== undefined) {
    fields.push('note = ?');
    vals.push(validatePlaceNote(patch.note));
  }
  if (patch.kind !== undefined) {
    fields.push('kind = ?');
    vals.push(validatePlaceKind(patch.kind));
  }
  if (patch.photo !== undefined) {
    fields.push('photo = ?');
    vals.push(validatePlacePhoto(patch.photo));
  }
  if (movingParent) {
    fields.push('parent_id = ?');
    vals.push(patch.parent_id ?? null);
  }
  if (fields.length > 0) {
    vals.push(id);
    db.prepare(`UPDATE places SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  }

  recordChange(db, 'place', id, 'upsert', ts);

  /**
   * 位置改名或搬迁后，子树里所有物品的派生路径（item.path / place_chain）都变了。
   * 但物品自身的 events 没动，item_current 也没有新事件——如果不额外记 item change，
   * /api/sync 只返回 place 变更，客户端缓存里每件物品的 path 还是旧位置，
   * 离线时按旧名显示、按新名搜不到。
   *
   * 给子树内仍在库中的物品各补一条 item change，让增量同步把它们的新路径带下去。
   */
  const affectsPath = patch.name !== undefined || movingParent;
  if (affectsPath) {
    subtreeIds = subtreeIds ?? getSubtreeIds(db, id);
    const tree = subtreeIds;

    // 子位置自己的 parent_id 没变，但它们的 path（家 › 旧名 › 子）变了。
    // 只给物品发 change 不够：设置页/Web 位置列表读的是 place.path，
    // 不刷新子位置就会一直显示旧路径。排除自身，避免和上面那条重复。
    const children = tree.filter((x) => x !== id);
    if (children.length > 0) {
      recordChanges(db, 'place', children, 'upsert', ts);
    }

    if (tree.length > 0) {
      const ph = tree.map(() => '?').join(',');
      const affected = db
        .prepare(
          `SELECT ic.item_id FROM item_current ic
           WHERE ic.place_id IN (${ph}) AND ${ALIVE_IN_PLACE('ic')}`,
        )
        .all(...tree) as { item_id: string }[];
      // 整柜搬迁：500 件物品也只写 1 批 changes、清 1 次问答缓存
      recordChanges(db, 'item', affected.map((a) => a.item_id), 'upsert', ts);
    }
  }

  return { place: getPlace(db, id)!, containerEventId, affectedItems };
}

/** 删除位置：必须为空（无子位置、无物品） */
export function deletePlace(db: DB, id: string): void {
  const existing = getPlace(db, id);
  if (!existing) throw new HttpError(404, '位置不存在');

  const childCount = db
    .prepare('SELECT COUNT(*) AS c FROM places WHERE parent_id = ? AND archived_at IS NULL')
    .get(id) as { c: number };
  if ((childCount.c ?? 0) > 0) {
    throw new HttpError(400, `这个位置下还有 ${childCount.c} 个子位置，先把它们移走`);
  }

  const itemCount = db
    .prepare(
      `SELECT COUNT(*) AS c FROM item_current ic
       WHERE ic.place_id = ? AND ${ALIVE_IN_PLACE('ic')}`,
    )
    .get(id) as { c: number };
  if ((itemCount.c ?? 0) > 0) {
    throw new HttpError(400, `这个位置里还有 ${itemCount.c} 件东西，先把它们移走`);
  }

  const ts = now();
  db.prepare('UPDATE places SET archived_at = ? WHERE id = ?').run(ts, id);
  recordChange(db, 'place', id, 'delete', ts);
}

/** 首次启动建一棵最小骨架 */
export function ensureRootPlace(db: DB): void {
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM places').get() as { c: number };
  if ((cnt.c ?? 0) > 0) return;
  const ts = now();
  const id = newId('pl');
  db.prepare(
    `INSERT INTO places (id, parent_id, name, kind, sort_order, created_at)
     VALUES (?, NULL, '家', 'house', 0, ?)`,
  ).run(id, ts);
  recordChange(db, 'place', id, 'upsert', ts);
}

/** 统一的 HTTP 错误类型，方便路由层转成响应 */
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'HttpError';
  }
}
