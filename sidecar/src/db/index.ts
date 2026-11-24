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
  // 问答答案依赖物品位置/状态，任何数据变更都让它过期。
  db.prepare("DELETE FROM ask_cache WHERE q_hash NOT LIKE 'rec:%'").run();
}

/** SQLite 返回的行是 null 原型对象，转成普通对象方便 JSON 化 */
export function plain<T>(row: T): T {
  return row ? ({ ...row } as T) : row;
}

export function plainAll<T>(rows: T[]): T[] {
  return rows.map((r) => ({ ...r }));
}
