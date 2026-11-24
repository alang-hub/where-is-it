import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SCHEMA_SQL, RUNTIME_PRAGMAS } from './schema.ts';

export type DB = DatabaseSync;

let instance: DB | null = null;

/**
 * 打开数据库。传 ':memory:' 用于测试。
 * 使用 Node 内置 node:sqlite，无需原生编译。
 */
export function openDb(path: string): DB {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  if (path !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(RUNTIME_PRAGMAS);
  db.exec(SCHEMA_SQL);
  return db;
}

export function getDb(): DB {
  if (!instance) throw new Error('DB 尚未初始化，请先调用 setDb() 或 openDb()');
  return instance;
}

export function setDb(db: DB): void {
  instance = db;
}

export function closeDb(): void {
  instance?.close();
  instance = null;
}

/** 在单事务里执行；抛错自动回滚 */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 回滚失败时保留原始错误 */
    }
    throw e;
  }
}

/**
 * 记录一条变更，供 /api/sync 增量拉取。
 *
 * 这里同时是所有写操作的汇聚点，所以也是 AI 问答缓存的失效点。
 * /api/ai/ask 把答案连同物品「当前位置路径」一起缓存（ask: 前缀），
 * 一旦物品被移动/借出/删除，旧缓存就是一条「确定但过期的位置」——
 * 对「找东西」这件事来说，给出错误位置比说没找到害人得多。
 * 因此任何 changes 写入都清空 ask: 缓存。
 *
 * rec: 前缀是「这张图片识别成什么」的缓存，图片内容不变就不失效，保留。
 */
export function recordChange(
  db: DB,
  entity: 'item' | 'place' | 'event' | 'lend',
  entityId: string,
  op: 'upsert' | 'delete',
  at: number,
): void {
  db.prepare(
    'INSERT INTO changes (entity, entity_id, op, at) VALUES (?, ?, ?, ?)',
  ).run(entity, entityId, op, at);
  // 批量导入/整柜搬迁时外面会包一层 withBatchedAskInvalidation，
  // 循环里不必每件都 DELETE 一次，收尾时清一遍就够了。
  if (askBatchDepth > 0 && askBatchDb === db) return;
  clearAskCache(db);
}

/**
 * 一次写多条变更（同一实体、同一操作）。
 *
 * 搬一个装了 500 件东西的柜子时，原来逐条 recordChange 会执行
 * 500 次 INSERT + 500 次 ask_cache DELETE。这里合成若干条多行 INSERT，
 * 缓存只清一次，语义不变。
 *
 * SQLite 对单条语句的变量数有上限（默认 32766），按 500 条/批切开，
 * 最坏情况 5000 件物品也只有 10 条语句。
 */
export function recordChanges(
  db: DB,
  entity: 'item' | 'place' | 'event' | 'lend',
  entityIds: string[],
  op: 'upsert' | 'delete',
  at: number,
): number {
  const ids = [...entityIds];
  if (ids.length === 0) return 0;
  const CHUNK = 500;
  let inserted = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const values = part.map(() => '(?, ?, ?, ?)').join(', ');
    const args: (string | number)[] = [];
    for (const id of part) args.push(entity, id, op, at);
    db.prepare(`INSERT INTO changes (entity, entity_id, op, at) VALUES ${values}`).run(...args);
    inserted += part.length;
  }

  if (!(askBatchDepth > 0 && askBatchDb === db)) clearAskCache(db);
  return inserted;
}

/** 清空问答缓存，但保留 rec: 图片识别缓存；recognize 结果与位置无关 */
function clearAskCache(db: DB): void {
  db.prepare("DELETE FROM ask_cache WHERE q_hash NOT LIKE 'rec:%'").run();
}

/*
 * 批量写入的「延迟清缓存」上下文。
 *
 * 只用于同步的批量循环（createItems / 整柜搬迁）。Node 是单线程的，
 * 同步函数执行期间不会有别的请求插进来，所以模块级状态是安全的。
 * 不要把它包在 async 函数上：await 期间其它请求会看到「应该失效但还没清」的缓存。
 */
let askBatchDb: DB | null = null;
let askBatchDepth = 0;

export function withBatchedAskInvalidation<T>(db: DB, fn: () => T): T {
  const root = askBatchDepth === 0;
  if (root) askBatchDb = db;
  askBatchDepth += 1;
  try {
    return fn();
  } finally {
    askBatchDepth -= 1;
    if (root) {
      const target = askBatchDb;
      askBatchDb = null;
      if (target) clearAskCache(target);
    }
  }
}

/** SQLite 返回的行是 null 原型对象，转成普通对象方便 JSON 化 */
export function plain<T>(row: T): T {
  return row ? ({ ...row } as T) : row;
}

export function plainAll<T>(rows: T[]): T[] {
  return rows.map((r) => ({ ...r }));
}
