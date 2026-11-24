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

/** 记录一条变更，供 /api/sync 增量拉取 */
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
}

/** SQLite 返回的行是 null 原型对象，转成普通对象方便 JSON 化 */
export function plain<T>(row: T): T {
  return row ? ({ ...row } as T) : row;
}

export function plainAll<T>(rows: T[]): T[] {
  return rows.map((r) => ({ ...r }));
}
