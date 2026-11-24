/**
 * 数据清理
 *
 * 三张表会随时间无限增长，必须定期修剪：
 *  - changes：增量同步日志。客户端同步过后就没用了，但永远不知道
 *    所有客户端都同步到哪了，所以按时间保留（默认 30 天）
 *  - op_log：幂等日志。保留多久必须覆盖「客户端可能离线多久」——
 *    离线队列里的 op_id 在联网前会一直重发，日志删早了就会被当成新操作
 *    再执行一次（同一件东西建两遍）。所以默认留 180 天，而不是 7 天
 *  - lends：物品被删后留下的孤儿借出记录
 *
 * 用启动时跑一次 + 每日跑一次的策略，不做复杂的调度。
 */
import type { DB } from '../db/index.ts';
import { readdir, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';

export interface CleanupStats {
  changes_deleted: number;
  op_log_deleted: number;
  orphan_lends_deleted: number;
  stale_cache_deleted: number;
  expired_tokens_deleted: number;
  orphan_photos_deleted: number;
  photo_bytes_freed: number;
}

const DAY = 86_400_000;

export interface CleanupOptions {
  /** changes 保留天数，默认 30 */
  changesRetentionDays?: number;
  /**
   * op_log 保留天数，默认 180。
   *
   * 这不是「日志留多久好看」的问题，而是幂等的有效期：
   * 客户端离线队列里的操作会带着原 op_id 一直重试，日志一旦先被清掉，
   * 同一次创建就会被服务端当成新操作执行第二遍，静默产生重复物品。
   */
  opLogRetentionDays?: number;
  /** 问答缓存保留天数，默认 7 */
  cacheRetentionDays?: number;
  /** 数据目录，用于清理孤儿照片。不传就跳过照片清理 */
  dataDir?: string;
  /**
   * 孤儿照片的最小保留时长，默认 1 天。
   *
   * 为什么要留一天：刚上传完照片、还没来得及写 items 记录的那一瞬间，
   * 文件在磁盘上但没有数据库引用。如果立刻删就会误删。
   */
  orphanPhotoGraceMs?: number;
}

export function cleanup(db: DB, opts: CleanupOptions = {}): CleanupStats {
  const now = Date.now();
  const changesCutoff = now - (opts.changesRetentionDays ?? 30) * DAY;
  const opLogCutoff = now - (opts.opLogRetentionDays ?? 180) * DAY;
  const cacheCutoff = now - (opts.cacheRetentionDays ?? 7) * DAY;

  const stats: CleanupStats = {
    changes_deleted: 0,
    op_log_deleted: 0,
    orphan_lends_deleted: 0,
    stale_cache_deleted: 0,
    expired_tokens_deleted: 0,
    orphan_photos_deleted: 0,
    photo_bytes_freed: 0,
  };

  // 1. 过期的变更日志
  // 永远保留最新一条 change（哪怕它本身已经过期）。
  //
  // 否则一个安静的家庭 30 天没有新增/移动，changes 表会被清空；
  // 之后每次 /api/sync 都会因为「min/max 为 null」触发全量同步，
  // 每 5 分钟把所有物品重拉、客户端缓存全清一遍。
  // 留下最后一条，客户端游标 = 它时就能正常走空增量。
  const c1 = db
    .prepare('DELETE FROM changes WHERE at < ? AND id < (SELECT MAX(id) FROM changes)')
    .run(changesCutoff);
  stats.changes_deleted = Number(c1.changes ?? 0);

  // 2. 过期的幂等日志
  const c2 = db.prepare('DELETE FROM op_log WHERE applied_at < ?').run(opLogCutoff);
  stats.op_log_deleted = Number(c2.changes ?? 0);

  // 3. 孤儿借出记录：对应的物品已经不存在（或被软删除）
  const c3 = db
    .prepare(
      `DELETE FROM lends
       WHERE returned_at IS NULL
         AND item_id NOT IN (SELECT id FROM items WHERE deleted_at IS NULL)`,
    )
    .run();
  stats.orphan_lends_deleted = Number(c3.changes ?? 0);

  // 4. 过期问答缓存（识别缓存 rec: 前缀保留，因为图片内容不会变）
  const c4 = db
    .prepare(`DELETE FROM ask_cache WHERE created_at < ? AND q_hash NOT LIKE 'rec:%'`)
    .run(cacheCutoff);
  stats.stale_cache_deleted = Number(c4.changes ?? 0);

  // 5. 过期令牌
  const c5 = db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(now);
  stats.expired_tokens_deleted = Number(c5.changes ?? 0);

  return stats;
}

/**
 * 清理没有被任何地方引用的照片文件。
 *
 * 物品被删除时只删数据库记录，磁盘文件会留下来。
 * 一年下来可能积累几百 MB 的无用照片。
 *
 * 因为要读目录，单独拆成异步函数，不放进同步的 cleanup。
 */
export async function cleanupOrphanPhotos(
  db: DB,
  dataDir: string,
  graceMs = DAY,
): Promise<{ deleted: number; bytes_freed: number }> {
  const dir = join(dataDir, 'photos');
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return { deleted: 0, bytes_freed: 0 }; // 目录还不存在
  }

  // 收集所有仍被引用的文件名。
  // 注意包含已软删除的物品：软删除可恢复，删了图就恢复不回来了。
  const referenced = new Set<string>();

  const photoRows = db
    .prepare(`SELECT photo FROM items WHERE photo IS NOT NULL`)
    .all() as { photo: string }[];
  for (const r of photoRows) referenced.add(r.photo);

  const thumbRows = db
    .prepare(`SELECT thumb FROM items WHERE thumb IS NOT NULL`)
    .all() as { thumb: string }[];
  for (const r of thumbRows) referenced.add(r.thumb);

  const placePhotoRows = db
    .prepare(`SELECT photo FROM places WHERE photo IS NOT NULL`)
    .all() as { photo: string }[];
  for (const r of placePhotoRows) referenced.add(r.photo);

  let deleted = 0;
  let bytesFreed = 0;
  const cutoff = Date.now() - graceMs;

  for (const name of files) {
    if (referenced.has(name)) continue;

    const full = join(dir, name);
    try {
      const st = await stat(full);
      // 太新的文件可能是正在上传的，跳过
      if (st.mtimeMs > cutoff) continue;
      await unlink(full);
      deleted++;
      bytesFreed += st.size;
    } catch {
      /* 单个文件失败不影响其他 */
    }
  }

  return { deleted, bytes_freed: bytesFreed };
}

/** 各表当前规模，用于诊断 */
export function tableSizes(db: DB): Record<string, number> {
  const q = (sql: string) => (db.prepare(sql).get() as { c: number }).c ?? 0;
  return {
    items: q('SELECT COUNT(*) c FROM items'),
    places: q('SELECT COUNT(*) c FROM places'),
    events: q('SELECT COUNT(*) c FROM events'),
    changes: q('SELECT COUNT(*) c FROM changes'),
    op_log: q('SELECT COUNT(*) c FROM op_log'),
    lends: q('SELECT COUNT(*) c FROM lends'),
    corrections: q('SELECT COUNT(*) c FROM corrections'),
    ask_cache: q('SELECT COUNT(*) c FROM ask_cache'),
    ai_calls: q('SELECT COUNT(*) c FROM ai_calls'),
    tokens: q('SELECT COUNT(*) c FROM tokens'),
  };
}
