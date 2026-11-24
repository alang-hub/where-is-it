import type { DB } from '../db/index.ts';
import { recordChange, withBatchedAskInvalidation } from '../db/index.ts';
import { newId, now } from '../lib/id.ts';
import { tokenizeForFts } from './fts.ts';
import {
  HttpError,
  getPlaceChain,
  getPlaceChainCached,
  type Place,
  type PlaceChainCache,
} from './places.ts';

export const CATEGORIES = [
  '线材', '电源', '工具', '衣物', '文件', '药品',
  '食品', '厨具', '电子', '洗护', '文具', '其他',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const EVENT_TYPES = [
  'place', 'move', 'lend', 'return', 'lost', 'found', 'discard',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export type Source = 'ai' | 'manual' | 'ai_edited';

export interface Item {
  id: string;
  name: string;
  category: string;
  note: string | null;
  photo: string | null;
  thumb: string | null;
  name_source: Source;
  category_source: Source;
  ai_confidence: number | null;
  ai_raw: string | null;
  ai_model: string | null;
  created_at: number;
  created_by: number | null;
  deleted_at: number | null;
}

export interface Event {
  id: number;
  item_id: string | null;
  type: string;
  from_place: string | null;
  to_place: string | null;
  place_id: string | null;
  actor_id: number | null;
  at: number;
  note: string | null;
  derived_from_container: number | null;
}

export interface ItemWithLocation extends Item {
  place_id: string | null;
  last_type: string | null;
  last_at: number | null;
  path: string;
  place_chain: { id: string; name: string }[];
  is_lent: boolean;
  lent_to: string | null;
  /**
   * 上传人昵称。
   *
   * 一家人共用一份库，「这条是谁记的」是真实需求：
   * 东西找不到时，先问记账的人往往比翻记录更快。
   * 用 LEFT JOIN 取，不留冗余列，改名后历史记录自动跟着变。
   */
  creator_name: string;
}

/** 维护 FTS 索引（中文逐字切分） */
function upsertFts(db: DB, item: Item): void {
  db.prepare('DELETE FROM items_fts WHERE item_id = ?').run(item.id);
  db.prepare(
    'INSERT INTO items_fts (name_tok, category_tok, note_tok, item_id) VALUES (?, ?, ?, ?)',
  ).run(
    tokenizeForFts(item.name),
    tokenizeForFts(item.category),
    tokenizeForFts(item.note ?? ''),
    item.id,
  );
}

function deleteFts(db: DB, itemId: string): void {
  db.prepare('DELETE FROM items_fts WHERE item_id = ?').run(itemId);
}

/**
 * 把一行物品 + 其当前位置补全成完整对象
 *
 * cache 用于批量场景：50 条记录通常落在少数几个位置上，
 * 传同一个 Map 可以避免重复的递归 CTE 查询。
 * openLends 是预取的借出映射，避免每行一次查询。
 */
function decorate(
  db: DB,
  item: Item & { place_id?: string | null; last_type?: string | null; last_at?: number | null; creator_name?: string | null },
  cache?: PlaceChainCache,
  openLends?: Map<string, string>,
): ItemWithLocation {
  const placeId = item.place_id ?? null;
  const chain: Place[] = placeId ? getPlaceChainCached(db, placeId, cache) : [];

  const lentTo = openLends
    ? (openLends.get(item.id) ?? null)
    : ((
        db
          .prepare('SELECT to_person FROM lends WHERE item_id = ? AND returned_at IS NULL LIMIT 1')
          .get(item.id) as { to_person: string } | undefined
      )?.to_person ?? null);

  return {
    ...item,
    place_id: placeId,
    last_type: item.last_type ?? null,
    last_at: item.last_at ?? null,
    path: chain.map((p) => p.name).join(' › '),
    place_chain: chain.map((p) => ({ id: p.id, name: p.name })),
    is_lent: lentTo !== null,
    lent_to: lentTo,
    // 上传人已注销时不能显示空白，退成「家人」比一片空白诚实
    creator_name: item.creator_name || '家人',
  };
}

/** 批量取「哪些物品当前处于借出状态」，避免 N+1 */
function loadOpenLends(db: DB, itemIds: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (itemIds.length === 0) return map;
  const rows = db
    .prepare(
      `SELECT item_id, to_person FROM lends
       WHERE returned_at IS NULL AND item_id IN (${itemIds.map(() => '?').join(',')})`,
    )
    .all(...itemIds) as { item_id: string; to_person: string }[];
  for (const r of rows) map.set(r.item_id, r.to_person);
  return map;
}

/**
 * 统一的「物品仍在库中」条件
 *
 * 两个维度：
 *  - deleted_at IS NULL：没被软删除
 *  - last_type != 'discard'：没被标记丢弃
 *
 * 之前这两个判断散落在各处，导致「位置里的计数不含丢弃物品，
 * 但列表和搜索仍然显示」的不一致。统一到 alive.ts，改一处即可。
 */
import { ITEM_ALIVE, ALIVE_IN_PLACE, ITEM_ALIVE_SUBQ } from './alive.ts';
export { ITEM_ALIVE, ITEM_ALIVE_SUBQ, ALIVE_IN_PLACE };

const ITEM_SELECT = `
  SELECT i.*, ic.place_id, ic.last_type, ic.last_at, u.name AS creator_name
  FROM items i
  LEFT JOIN item_current ic ON ic.item_id = i.id
  LEFT JOIN users u ON u.id = i.created_by
`;

export function getItem(db: DB, id: string): ItemWithLocation | null {
  const row = db
    .prepare(`${ITEM_SELECT} WHERE i.id = ? AND ${ITEM_ALIVE}`)
    .get(id) as (Item & { place_id: string | null; last_type: string | null; last_at: number | null }) | undefined;
  return row ? decorate(db, { ...row }) : null;
}

export interface CreateItemInput {
  name: string;
  category?: string;
  note?: string | null;
  photo?: string | null;
  thumb?: string | null;
  place_id?: string | null;
  name_source?: Source;
  category_source?: Source;
  ai_confidence?: number | null;
  ai_raw?: string | null;
  ai_model?: string | null;
  created_by?: number | null;
  /** 客户端操作时间；离线补发时用它还原入库时间，在线请求不传则取 now() */
  at?: number;
}

/**
 * 客户端事件时间归一化
 *
 * 离线补发带的是「操作发生时」的时间戳，不能直接信：
 *  - 字符串/NaN 会让 item_current 排序变成垃圾
 *  - 设备时钟走到未来会永久压住之后所有事件
 *
 * 合法值夹到 [1, fallback]，非法值回落到 fallback（服务端当前时间）。
 * 这里只负责时间本身，冲突丢弃由 /sync/push 在业务层判断。
 */
export function coerceEventAt(raw: unknown, fallback: number = now()): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.trunc(raw), fallback);
}

/** 名称长度上限：够用又不至于撑爆 UI 和索引 */
const MAX_NAME_LEN = 200;
const MAX_NOTE_LEN = 2000;

/**
 * 名称校验
 *
 * 参数类型写成 unknown 而不是 string：调用方是 JSON 请求体，
 * 里面装什么都可能。写成 string 只是让 TypeScript 闭嘴，
 * 运行时该是什么还是什么——传进来数字就是数字，
 * `123.trim()` 直接 TypeError → 500「服务器内部错误」。
 *
 * 校验函数是最后一道防线，它必须自己挡住类型问题，
 * 而不是信任上游的 `as { name?: string }` 断言。
 */
export function validateName(name: unknown, label = '名称'): string {
  // 缺失和类型错是两件事，分开报：
  // 「没填」用户能自己补，而「类型不对」是客户端 bug，
  // 两者混成一句「必须是文字」会让人以为是自己输入的问题。
  if (name === undefined || name === null) {
    throw new HttpError(400, `${label}不能为空`);
  }
  if (typeof name !== 'string') {
    throw new HttpError(400, `${label}必须是文字`);
  }
  const t = name.trim();
  if (!t) throw new HttpError(400, `${label}不能为空`);
  if (t.length > MAX_NAME_LEN) {
    throw new HttpError(400, `${label}太长了（最多 ${MAX_NAME_LEN} 字）`);
  }
  return t;
}

export function validateNote(note: unknown): string | null {
  if (note === null || note === undefined) return null;
  if (typeof note !== 'string') {
    throw new HttpError(400, '备注必须是文字');
  }
  if (note.length > MAX_NOTE_LEN) {
    throw new HttpError(400, `备注太长了（最多 ${MAX_NOTE_LEN} 字）`);
  }
  return note;
}

/**
 * 分类校验：和 name/note 一样，category 也来自 JSON 请求体，可能是对象/数组/数字。
 *
 * 之前 createItem 把 input.category 原样塞进 SQL，传 `{"category":{}}` 时
 * node:sqlite 绑定对象参数抛 TypeError → 500「服务器内部错误」；
 * updateItem 传数组则是 "Unknown named parameter '0'"。
 * 这是最后一道防线，必须自己挡住类型问题，不能靠上游的 `as string` 断言。
 *
 * 不强制 CATEGORIES 白名单：历史库里可能有自定义分类，硬卡白名单会让
 * 老数据改不动。只保证「是字符串、长度合理」，脏类型一律 400。
 */
export function validateCategory(raw: unknown): string {
  if (raw === undefined || raw === null) return '其他';
  if (typeof raw !== 'string') throw new HttpError(400, '分类必须是文字');
  const t = raw.trim();
  if (!t) return '其他';
  if (t.length > 40) throw new HttpError(400, '分类太长了（最多 40 字）');
  return t;
}

/**
 * 照片文件名字段校验
 *
 * photo / thumb 只应该收到服务端自己生成的文件名（内容哈希 + 扩展名）。
 * JSON 请求体里传对象/数字会直接绑进 SQL，node:sqlite 抛 TypeError → 500；
 * 传 ../xxx 这种路径虽然静态接口只接受单层文件名，但也没有理由把它存进库。
 */
export function validatePhotoRef(raw: unknown, label = '照片'): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new HttpError(400, `${label}字段必须是文字`);
  const t = raw.trim();
  if (!t) return null;
  if (t.length > 200) throw new HttpError(400, `${label}文件名太长了`);
  if (/[\\/]/.test(t) || t === '.' || t === '..') {
    throw new HttpError(400, `${label}文件名不合法`);
  }
  return t;
}

/** 名称/分类来源：只允许这三个值，脏值一律 400 */
export function validateSource(raw: unknown): Source {
  if (raw === undefined || raw === null) return 'manual';
  if (raw === 'ai' || raw === 'manual' || raw === 'ai_edited') return raw;
  throw new HttpError(400, '来源字段不合法');
}

/** AI 置信度：0..1 的有限数字，超出范围夹到边界，脏类型 400 */
export function validateConfidence(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new HttpError(400, 'AI 置信度必须是数字');
  }
  return Math.max(0, Math.min(1, raw));
}

/** AI 原始结果：客户端应以 JSON 字符串提交，对象/数组一律 400 */
export function validateAiRaw(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new HttpError(400, 'AI 原始结果必须是 JSON 字符串');
  if (raw.length > 2000) throw new HttpError(400, 'AI 原始结果太长了');
  return raw;
}

/** 新建物品并写入首条 place 事件 */
export function createItem(db: DB, input: CreateItemInput): ItemWithLocation {
  const name = validateName(input.name, '物品名称');
  const category = validateCategory(input.category);
  // 这些字段同样来自 JSON，不能假设客户端守规矩。
  // 之前 note / photo / thumb / ai_* 直接塞进 SQL：对象或数组会 TypeError → 500。
  const note = validateNote(input.note);
  const photo = validatePhotoRef(input.photo, '物品照片');
  const thumb = validatePhotoRef(input.thumb, '缩略图');
  const nameSource = validateSource(input.name_source);
  const categorySource = validateSource(input.category_source);
  const confidence = validateConfidence(input.ai_confidence);
  const aiRaw = validateAiRaw(input.ai_raw);
  const aiModel = input.ai_model ?? null;
  if (aiModel !== null && typeof aiModel !== 'string') {
    throw new HttpError(400, 'AI 模型名不合法');
  }
  const placeId = input.place_id ?? null;
  if (placeId !== null && typeof placeId !== 'string') {
    throw new HttpError(400, '存放位置参数不合法');
  }

  if (placeId) {
    const place = db.prepare('SELECT id, archived_at FROM places WHERE id = ?').get(placeId) as
      | { id: string; archived_at: number | null }
      | undefined;
    if (!place) throw new HttpError(404, '存放位置不存在');
    // 位置已删除时不能再往里放东西，否则物品会挂在一个不存在的位置上
    if (place.archived_at) {
      throw new HttpError(400, '这个位置已经被删除了，换个地方放吧');
    }
  }

  const id = newId('it');
  const serverNow = now();
  // 离线补发时用客户端操作时间，让同一批「先创建、后移动」的事件顺序成立；
  // changes 仍然用服务端时间，避免旧事件一写入就被 cleanup 当成过期日志删掉。
  const ts = coerceEventAt(input.at, serverNow);
  db.prepare(
    `INSERT INTO items (
       id, name, category, note, photo, thumb,
       name_source, category_source, ai_confidence, ai_raw, ai_model,
       created_at, created_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    name,
    category,
    note,
    photo,
    thumb,
    nameSource,
    categorySource,
    confidence,
    aiRaw,
    aiModel,
    ts,
    input.created_by ?? null,
  );

  if (placeId) {
    db.prepare(
      `INSERT INTO events (item_id, type, from_place, to_place, actor_id, at, note)
       VALUES (?, 'place', NULL, ?, ?, ?, NULL)`,
    ).run(id, placeId, input.created_by ?? null, ts);
  }

  // changes 用服务端时间：即使 created_at 是离线补发的旧时间，
  // 这条变更记录也不该一写进来就超过 cleanup 的 30 天保留期。
  recordChange(db, 'item', id, 'upsert', serverNow);
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Item;
  upsertFts(db, { ...item });

  // 记录 AI 纠错样本：只有「AI 给过、人改过」才值得学
  if ((nameSource === 'ai_edited' || categorySource === 'ai_edited') && aiRaw) {
    try {
      const raw = JSON.parse(aiRaw) as { name?: string; category?: string };
      if (raw?.name || raw?.category) {
        db.prepare(
          `INSERT INTO corrections (ai_name, final_name, ai_category, final_category, place_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          raw.name ?? null,
          name,
          raw.category ?? null,
          category,
          placeId,
          ts,
        );
      }
    } catch {
      /* ai_raw 不是合法 JSON 就跳过，不影响主流程 */
    }
  }

  return getItem(db, id)!;
}

/** 批量新建（一次拍照识别出多件） */
export function createItems(db: DB, items: CreateItemInput[], placeId: string | null): ItemWithLocation[] {
  /**
   * 整批只清一次问答缓存。
   *
   * 一次识别 10 件、每件都走 recordChange 的话，原来会连着做 10 次
   * `DELETE FROM ask_cache`。缓存里通常只有几条问答，但逐条扫描没必要；
   * 而且 createItem 失败会让前面的记录保留——每件自己的 change 仍立即写入，
   * 只是 DELETE 推迟到整批结束，不会丢同步记录。
   */
  return withBatchedAskInvalidation(db, () =>
    items.map((it) => createItem(db, { ...it, place_id: it.place_id ?? placeId })),
  );
}

export function updateItem(
  db: DB,
  id: string,
  patch: { name?: string; category?: string; note?: string | null; photo?: string | null; thumb?: string | null },
): ItemWithLocation {
  const existing = db.prepare('SELECT * FROM items WHERE id = ? AND deleted_at IS NULL').get(id) as Item | undefined;
  if (!existing) throw new HttpError(404, '物品不存在');

  const fields: string[] = [];
  const vals: (string | null)[] = [];
  const ts = now();

  if (patch.name !== undefined) {
    fields.push('name = ?');
    vals.push(validateName(patch.name, '物品名称'));
    // 人改过的名字，来源就不再是纯 AI 了
    if (existing.name_source === 'ai' && patch.name.trim() !== existing.name) {
      fields.push('name_source = ?');
      vals.push('ai_edited');
    }
  }
  if (patch.category !== undefined) {
    const category = validateCategory(patch.category);
    fields.push('category = ?');
    vals.push(category);
    if (existing.category_source === 'ai' && category !== existing.category) {
      fields.push('category_source = ?');
      vals.push('ai_edited');
    }
  }
  if (patch.note !== undefined) {
    fields.push('note = ?');
    vals.push(validateNote(patch.note));
  }
  if (patch.photo !== undefined) {
    fields.push('photo = ?');
    vals.push(validatePhotoRef(patch.photo, '物品照片'));
  }
  if (patch.thumb !== undefined) {
    fields.push('thumb = ?');
    vals.push(validatePhotoRef(patch.thumb, '缩略图'));
  }

  if (fields.length > 0) {
    vals.push(id);
    db.prepare(`UPDATE items SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  }

  const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Item;
  upsertFts(db, { ...updated });
  recordChange(db, 'item', id, 'upsert', ts);
  return getItem(db, id)!;
}

/** 软删除，owner 可恢复 */
export function deleteItem(db: DB, id: string): void {
  const ts = now();
  const res = db.prepare('UPDATE items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(ts, id);
  if (res.changes === 0) throw new HttpError(404, '物品不存在或已删除');
  deleteFts(db, id);
  recordChange(db, 'item', id, 'delete', ts);
}

export function restoreItem(db: DB, id: string): ItemWithLocation {
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Item | undefined;
  if (!row) throw new HttpError(404, '物品不存在');
  const ts = now();
  db.prepare('UPDATE items SET deleted_at = NULL WHERE id = ?').run(id);
  upsertFts(db, { ...row, deleted_at: null });

  /**
   * 如果这件东西在删除前被标记过 discard，光清 deleted_at 是不够的：
   * item_current.last_type 还是 'discard'，ITEM_ALIVE 的两个条件里
   * 「!discard」那项不满足，getItem/listItems/搜索依旧看不到它——
   * 用户点了「恢复」却什么都没发生。
   *
   * appendEvent 规定 discard 之后只有 found 能翻转状态，
   * 所以这里补一条 found 事件把它恢复成正常可见。
   * 顺序不能颠倒：appendEvent 要求 deleted_at IS NULL（刚清掉才满足）。
   */
  const cur = db.prepare('SELECT last_type FROM item_current WHERE item_id = ?').get(id) as
    | { last_type: string | null }
    | undefined;
  if (cur?.last_type === 'discard') {
    appendEvent(db, id, 'found', { actor_id: row.created_by });
  }

  recordChange(db, 'item', id, 'upsert', ts);
  const restored = getItem(db, id);
  if (!restored) throw new HttpError(404, '物品恢复后仍不可见');
  return restored;
}

/**
 * 追加一条物品事件
 *
 * 关键约束：只有 place / move 会改变物理位置。
 * lend / return / lost / found 都不改变东西实际在哪——护照借给妈妈了，
 * 它依然是「放在蓝色收纳盒里，只是人不在家」。
 * 所以这类事件的 to_place 一律沿用当前位置，否则 item_current
 * 会算出一个空位置，路径就丢了。
 */
export function appendEvent(
  db: DB,
  itemId: string,
  type: EventType,
  opts: { to_place?: string | null; note?: string | null; actor_id?: number | null; at?: number } = {},
): Event {
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND deleted_at IS NULL').get(itemId) as Item | undefined;
  if (!item) throw new HttpError(404, '物品不存在');

  const cur = db.prepare('SELECT place_id, last_type FROM item_current WHERE item_id = ?').get(itemId) as
    | { place_id: string | null; last_type: string | null }
    | undefined;
  const fromPlace = cur?.place_id ?? null;

  /**
   * 已丢弃的东西不能再被搬运或借出。
   *
   * 丢弃在列表、搜索、位置计数里都已经不可见了，
   * 但它仍然留在库里（历史要能查）。之前这里不看 last_type，
   * 于是会出现很荒诞的状态：
   *   · 一件扔掉的坏数据线还能被「移到卧室」
   *   · 还能被借给妈妈，然后出现在「借出未还」清单里催你还
   *
   * 唯一允许的后续操作是 found（找回来了），
   * 它会把状态改回正常，之后一切照旧。
   */
  const discarded = cur?.last_type === 'discard';
  if (discarded && type !== 'found') {
    throw new HttpError(400, '这件东西已经标记丢弃了，先「找回来」再操作');
  }

  /**
   * 已标记丢失（lost）的东西只能 found（找回）或 discard（不找了，扔掉）。
   * 之前不约束，导致一件「丢了」的东西还能被直接 return / lend / move，
   * 状态机从 lost 静默跳到别的态，「丢失」这个信号就此消失。
   * 想还回去得先 found 找回，这是符合直觉的流程。
   */
  const lostState = cur?.last_type === 'lost';
  if (lostState && type !== 'found' && type !== 'discard') {
    throw new HttpError(400, '这件东西已标记丢失，先「找回来」再操作');
  }

  // to_place 来自 JSON，可能是对象/数字；先归一化再查库，
  // 否则 node:sqlite 绑定对象会 TypeError → 500。
  const targetPlace = opts.to_place ?? null;
  if (targetPlace !== null && typeof targetPlace !== 'string') {
    throw new HttpError(400, '目标位置参数不合法');
  }
  const note = validateNote(opts.note);

  if (targetPlace) {
    const place = db.prepare('SELECT id, archived_at FROM places WHERE id = ?').get(targetPlace) as
      | { id: string; archived_at: number | null }
      | undefined;
    if (!place) throw new HttpError(404, '目标位置不存在');
    if (place.archived_at) throw new HttpError(400, '目标位置已经被删除了');
  }
  if ((type === 'move' || type === 'place') && !targetPlace) {
    throw new HttpError(400, '移动或入库必须指定目标位置');
  }

  // 只有 move/place 会改变物理位置。lend/return/lost/found/discard 一律沿用
  // 当前位置。之前非位置分支写的是 `opts.to_place ?? fromPlace`——客户端
  // 给借出事件透传了 to_place_id 就能偷偷改位置（家 → 卧室），违反注释约定。
  const changesLocation = type === 'move' || type === 'place';
  const toPlace = changesLocation ? targetPlace : fromPlace;

  const serverNow = now();
  const ts = coerceEventAt(opts.at, serverNow);
  const res = db
    .prepare(
      `INSERT INTO events (item_id, type, from_place, to_place, actor_id, at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(itemId, type, fromPlace, toPlace, opts.actor_id ?? null, ts, note);

  // 变更日志用服务端时间，避免离线补发的旧事件被 cleanup 立刻裁掉。
  recordChange(db, 'item', itemId, 'upsert', serverNow);

  /**
   * 丢弃时自动关掉仍在借出的记录。
   *
   * getOpenLends / 搜索虽然已经按 discard 过滤了，但 lends 表本身、
   * /api/stats 的 open_lends、/api/sync 下发的 lends 三处没滤——
   * 于是一件"借给妈妈又扔掉"的东西还在这些口径里挂着 open lend，
   * 客户端离线缓存会把它显示成"借出中"。丢弃即视为这笔借出结束。
   */
  if (type === 'discard') {
    const open = db
      .prepare('SELECT id FROM lends WHERE item_id = ? AND returned_at IS NULL')
      .all(itemId) as { id: number }[];
    for (const l of open) {
      db.prepare('UPDATE lends SET returned_at = ? WHERE id = ?').run(ts, l.id);
      // 同样用服务端时间，保证 lend 的增量变更能被客户端正常拉到。
      recordChange(db, 'lend', String(l.id), 'upsert', serverNow);
    }
  }

  return db.prepare('SELECT * FROM events WHERE id = ?').get(Number(res.lastInsertRowid)) as Event;
}

/** 物品完整时间线（含随容器搬迁的派生记录） */
export function getItemHistory(db: DB, itemId: string): (Event & { path_from: string; path_to: string; is_derived: boolean })[] {
  const rows = db
    .prepare(
      `SELECT * FROM events
       WHERE item_id = ?
       ORDER BY at DESC, id DESC`,
    )
    .all(itemId) as Event[];

  // 一条时间线里同一个位置会被反复解析（尤其是「家 › 客厅」这种固定前缀）。
  // 请求内缓存一次，避免每条事件都跑一遍递归 CTE。
  const cache: PlaceChainCache = new Map();
  return rows.map((e) => ({
    ...e,
    path_from: e.from_place ? getPlaceChainCached(db, e.from_place, cache).map((p) => p.name).join(' › ') : '',
    path_to: e.to_place ? getPlaceChainCached(db, e.to_place, cache).map((p) => p.name).join(' › ') : '',
    is_derived: e.derived_from_container !== null,
  }));
}

/* ────────────────────────── 借出 ────────────────────────── */

export function lendItem(
  db: DB,
  itemId: string,
  input: { to_person: string; due_at?: number | null; note?: string | null; actor_id?: number | null; at?: number },
): { event: Event; lend_id: number } {
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND deleted_at IS NULL').get(itemId) as Item | undefined;
  if (!item) throw new HttpError(404, '物品不存在');

  // 已丢弃的东西不该出现在「借出未还」清单里被人追着要回来
  const state = db.prepare('SELECT last_type FROM item_current WHERE item_id = ?').get(itemId) as
    | { last_type: string | null }
    | undefined;
  if (state?.last_type === 'discard') {
    throw new HttpError(400, '这件东西已经标记丢弃了，不能借出');
  }
  // 丢失的东西不能直接借出——否则 lends 表先插入、appendEvent 再被状态机拒绝，
  // 会留下没有对应事件的孤儿借出记录。要在写 lends 之前就挡住。
  if (state?.last_type === 'lost') {
    throw new HttpError(400, '这件东西已标记丢失，找回来才能借出');
  }

  // 借出前把名字也校验一遍：to_person 来自请求体，可能是数字
  if (typeof input.to_person !== 'string' || !input.to_person.trim()) {
    throw new HttpError(400, '请填写借给谁');
  }

  // due_at / note 同样来自 JSON：字符串时间戳会让 days_out 变成 NaN，
  // 对象 note 则在写 lends 时 TypeError → 500。写库前统一挡住。
  const dueAt = input.due_at ?? null;
  if (dueAt !== null && (typeof dueAt !== 'number' || !Number.isFinite(dueAt))) {
    throw new HttpError(400, '约定归还时间不合法');
  }
  const note = validateNote(input.note);

  const open = db
    .prepare('SELECT id FROM lends WHERE item_id = ? AND returned_at IS NULL LIMIT 1')
    .get(itemId);
  if (open) throw new HttpError(400, '这件东西已经借出去了，先归还再借');

  const serverNow = now();
  const ts = coerceEventAt(input.at, serverNow);
  const res = db
    .prepare(
      `INSERT INTO lends (item_id, to_person, out_at, due_at, actor_id, note)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(itemId, input.to_person.trim(), ts, dueAt, input.actor_id ?? null, note);

  // 事件时间与 lends.out_at 用同一个值，否则「按借出日期排序」和
  // 「按事件时间排序」会得出两个不同的先后顺序。
  const event = appendEvent(db, itemId, 'lend', { note: input.to_person, actor_id: input.actor_id, at: ts });
  recordChange(db, 'lend', String(res.lastInsertRowid), 'upsert', serverNow);
  return { event, lend_id: Number(res.lastInsertRowid) };
}

export function returnItem(
  db: DB,
  itemId: string,
  opts: { note?: string | null; actor_id?: number | null; at?: number } = {},
): Event {
  const open = db
    .prepare('SELECT id FROM lends WHERE item_id = ? AND returned_at IS NULL LIMIT 1')
    .get(itemId) as { id: number } | undefined;
  if (!open) throw new HttpError(400, '这件东西没有借出记录');

  // 丢失的东西不该被直接「归还」：先在 UPDATE lends 之前挡住，
  // 避免关掉借出记录后 appendEvent 才抛错、留下不一致的状态。
  const state = db.prepare('SELECT last_type FROM item_current WHERE item_id = ?').get(itemId) as
    | { last_type: string | null }
    | undefined;
  if (state?.last_type === 'lost') {
    throw new HttpError(400, '这件东西已标记丢失，找回来才能归还');
  }
  // 丢弃同样要在 UPDATE lends 之前挡住。否则借出记录先被关掉，
  // 后面 appendEvent 才因为「已丢弃」抛错，留下一条已归还但没有 return 事件的脏数据。
  if (state?.last_type === 'discard') {
    throw new HttpError(400, '这件东西已经标记丢弃了，不能归还');
  }

  const serverNow = now();
  const ts = coerceEventAt(opts.at, serverNow);
  // note 来自请求体，可能是数字/对象。必须先校验再 UPDATE lends：
  // 否则借出记录已经关掉，appendEvent 才因为 note 类型抛 400，
  // 留下「已归还但没有 return 事件」的半截状态。
  const note = validateNote(opts.note);
  db.prepare('UPDATE lends SET returned_at = ? WHERE id = ?').run(ts, open.id);
  recordChange(db, 'lend', String(open.id), 'upsert', serverNow);
  return appendEvent(db, itemId, 'return', { note, actor_id: opts.actor_id, at: ts });
}

/** 借出未还清单 */
export function getOpenLends(db: DB): {
  lend_id: number;
  item_id: string;
  item_name: string;
  thumb: string | null;
  to_person: string;
  out_at: number;
  due_at: number | null;
  days_out: number;
  overdue: boolean;
}[] {
  const rows = db
    .prepare(
      `SELECT l.id AS lend_id, l.item_id, i.name AS item_name, i.thumb,
              l.to_person, l.out_at, l.due_at
       FROM lends l JOIN items i ON i.id = l.item_id
       WHERE l.returned_at IS NULL
         AND i.deleted_at IS NULL
         -- 已标记丢弃的东西不该继续挂在「借出未还」里催你还。
         -- 典型场景：东西借出去，回来发现坏了，标记丢弃——
         -- 之前这条会永远留在这个清单里，还没有任何入口能清掉它。
         AND NOT EXISTS (
           SELECT 1 FROM item_current ic
           WHERE ic.item_id = i.id AND ic.last_type = 'discard'
         )
       ORDER BY l.out_at DESC`,
    )
    .all() as {
    lend_id: number;
    item_id: string;
    item_name: string;
    thumb: string | null;
    to_person: string;
    out_at: number;
    due_at: number | null;
  }[];

  const t = now();
  return rows.map((r) => ({
    ...r,
    days_out: Math.floor((t - r.out_at) / 86_400_000),
    overdue: r.due_at !== null && r.due_at < t,
  }));
}

/* ────────────────────────── 查询 ────────────────────────── */

export interface ListItemsOptions {
  place_id?: string | null;
  q?: string | null;
  include_descendants?: boolean;
  limit?: number;
  cursor?: string | null;
}

/**
 * 分页游标用 (created_at, id) 复合键，不能用单一时间戳。
 *
 * 批量入库时多件物品在同一毫秒创建，若只用 created_at 做游标，
 * 翻页会重复或漏掉同毫秒的记录。复合键保证全序唯一。
 * 编码成 "createdAt|id" 对客户端不透明。
 */
function encodeCursor(createdAt: number, id: string): string {
  return `${createdAt}|${id}`;
}

function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  const sep = cursor.indexOf('|');
  if (sep < 0) return null;
  const createdAt = Number(cursor.slice(0, sep));
  const id = cursor.slice(sep + 1);
  if (!Number.isFinite(createdAt) || !id) return null;
  return { createdAt, id };
}

export function listItems(db: DB, opts: ListItemsOptions = {}): { items: ItemWithLocation[]; next_cursor: string | null } {
  /**
   * limit 必须兜底。
   *
   * 路由层是 Number(c.req.query('limit'))，用户传 ?limit=abc 就是 NaN。
   * Math.min(Math.max(NaN, 1), 200) 结果还是 NaN，拼进 SQL 会变成
   * "LIMIT NaN" 直接语法错误 → 500。这里统一归一化。
   */
  const raw = Number(opts.limit);
  const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 200) : 50;

  // 统一过滤：软删除 + 已丢弃都不出现在列表里
  const where: string[] = [ITEM_ALIVE];
  const params: (string | number)[] = [];

  if (opts.place_id) {
    if (opts.include_descendants) {
      // 递归取整棵子树
      where.push(
        `ic.place_id IN (
           WITH RECURSIVE sub(id, depth) AS (
             SELECT id, 0 FROM places WHERE id = ?
             UNION ALL
             SELECT p.id, sub.depth + 1 FROM places p JOIN sub ON p.parent_id = sub.id WHERE sub.depth < 64
           ) SELECT id FROM sub
         )`,
      );
      params.push(opts.place_id);
    } else {
      where.push('ic.place_id = ?');
      params.push(opts.place_id);
    }
  }

  if (opts.q) {
    // 关键词命中用 LIKE 实现（不依赖 FTS 语法，任何字符都安全）。
    // FTS 索引仍用于 /api/ai/ask 的搜索路径，那里有独立的三路检索。
    //
    // 注意 % 和 _ 是 LIKE 的通配符：用户搜「100%」「A_01」时不能原样拼进去，
    // 否则搜「%」会匹配整个库，搜「_」会匹配任意单字。
    const escaped = opts.q.trim().replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    where.push(
      `(i.name LIKE ? ESCAPE '\\' OR i.category LIKE ? ESCAPE '\\' OR COALESCE(i.note, '') LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like);
  }

  if (opts.cursor) {
    const cur = decodeCursor(opts.cursor);
    if (!cur) {
      /**
      * 游标解析失败必须报错，不能静默忽略。
      *
      * 之前是 `if (cur) { ... }` —— 解析失败就什么条件都不加，
      * 结果等于「从头再查一次」。客户端拿着它自己的 next_cursor
      * 去翻页时，只要游标被截断/转义坏掉（URL 里 `|` 是合法字符，
      * 但某些代理和手柄会吃掉它），就会无限重复第一页：
      * 用户下拉十次看到的是同样的 30 条，还以为库里就这么多东西。
      *
      * 翻页失败要能被发现，而不是伪装成「没有更多了」。
      */
      throw new HttpError(400, '翻页参数不合法，请下拉刷新重新加载');
    }
    // 复合游标：严格小于上一页最后一条 (created_at, id)
    where.push('(i.created_at < ? OR (i.created_at = ? AND i.id < ?))');
    params.push(cur.createdAt, cur.createdAt, cur.id);
  }

  const sql = `${ITEM_SELECT}
    WHERE ${where.join(' AND ')}
    ORDER BY i.created_at DESC, i.id DESC
    LIMIT ${limit + 1}`;

  const rows = db.prepare(sql).all(...params) as (Item & {
    place_id: string | null;
    last_type: string | null;
    last_at: number | null;
  })[];

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  // 批量场景：共享路径缓存 + 一次查出所有借出状态
  const cache: PlaceChainCache = new Map();
  const lends = loadOpenLends(db, page.map((r) => r.id));

  return {
    items: page.map((r) => decorate(db, { ...r }, cache, lends)),
    next_cursor: hasMore && last ? encodeCursor(last.created_at, last.id) : null,
  };
}
