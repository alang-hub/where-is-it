/**
 * 部署自检与管理
 *
 * 为什么需要：Docker 部署完之后，人面对三个容器（caddy / sidecar / 卷）
 * 不知道服务到底正常不正常。原来的 /api/health 只回一个 ok，
 * 它证明不了「照片目录可写」「磁盘还剩多少」「AI 到底配没配上」。
 *
 * 这里把部署相关的事实一次性报全，任何一环出问题都能直接指出来。
 * 全部只读，除了 /admin/backup 会生成一份数据库快照。
 */
import { Hono } from 'hono';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import { statfs, stat, readdir, unlink, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tableSizes } from '../lib/cleanup.ts';
import { aiLoad, loadAiConfigForDb, checkDailyQuota, saveAiConfigOverrides } from '../lib/ai.ts';
import { readJsonObject } from '../lib/params.ts';
import { now } from '../lib/id.ts';

const routes = new Hono<AppEnv>();
routes.use('*', authMiddleware, ownerOnly);

/** 模块加载时刻 ≈ 进程启动时刻（index.ts 里 import 这里之前就起了服务） */
const STARTED_AT = Date.now();

/**
 * 目录统计缓存
 *
 * 按 dataDir 分键。原来只存一个全局对象，换个 dataDir 就读到上一个目录
 * 的数字——测试里立刻暴露了，生产里表现为「改了卷路径但界面数字不变」。
 */
const statCache = new Map<string, { at: number; data: PhotoStats }>();
const PHOTO_CACHE_MS = 30_000;

interface PhotoStats {
  files: number;
  bytes: number;
  entries: number;
  readable: boolean;
  /**
   * 目录是否存在。
   *
   * 照片目录是拍第一张照片时才 lazy 创建的。
   * 刚部署、还没拍过照的库里没有这个目录——那是正常的，
   * 不能报成红色的「读不到」，否则用户以为部署坏了。
   */
  exists: boolean;
  error?: string;
}

async function measurePhotos(dataDir: string): Promise<PhotoStats> {
  const hit = statCache.get(dataDir);
  if (hit && now() - hit.at < PHOTO_CACHE_MS) return hit.data;

  const dir = join(dataDir, 'photos');
  let data: PhotoStats = { files: 0, bytes: 0, entries: 0, readable: false, exists: false };
  try {
    const names = await readdir(dir);
    data.readable = true;
    data.exists = true;
    data.entries = names.length;
    for (const name of names) {
      // 目录读得到但单个文件可能已被清理任务删掉，跳过即可
      const st = await stat(join(dir, name)).catch(() => null);
      if (st?.isFile()) {
        data.files++;
        data.bytes += st.size;
      }
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    data.exists = code !== 'ENOENT';
    data.error = e instanceof Error ? e.message : String(e);
    // 目录不存在是正常状态，不算错误
    if (code === 'ENOENT') data.error = undefined;
  }

  statCache.set(dataDir, { at: now(), data });
  return data;
}

/** 测试用：绕过缓存直接测，避免上一个用例的缓存污染 */
export const measurePhotosForTest = (dataDir: string): Promise<PhotoStats> => {
  statCache.delete(dataDir);
  return measurePhotos(dataDir);
};

/** 测试用：清空所有缓存 */
export function clearAdminCache(): void {
  statCache.clear();
  writeProbe = null;
}

/** 密钥只报形态，永远不回显原文 */
function maskKey(key: string): string | null {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 3)}***${key.slice(-3)}`;
}

/** 磁盘剩余。取不到就报 null，不要编一个数字出来 */
async function diskFree(dir: string): Promise<{ free: number; total: number } | null> {
  try {
    const s = await statfs(dir);
    return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch {
    return null;
  }
}

/**
 * 数据目录可写性
 *
 * 容器里最常见的部署事故是卷挂载权限不对（宿主目录属主是 root，
 * 容器里跑的是 uid 1001），表现为「能读能查，但拍照一律失败」。
 * 这个错误要到用户按下快门才暴露。这里主动写一个探针文件。
 */
let writeProbe: { at: number; ok: boolean; error?: string } | null = null;

async function checkWritable(dataDir: string): Promise<{ ok: boolean; error?: string }> {
  if (writeProbe && now() - writeProbe.at < PHOTO_CACHE_MS) {
    return { ok: writeProbe.ok, error: writeProbe.error };
  }

  const probe = join(dataDir, '.write-probe');
  let result: { ok: boolean; error?: string };
  try {
    await writeFile(probe, String(now()), { flag: 'w' });
    await unlink(probe).catch(() => undefined);
    result = { ok: true };
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  writeProbe = { at: now(), ...result };
  return result;
}

async function fileSize(path: string): Promise<number | null> {
  const st = await stat(path).catch(() => null);
  return st?.isFile() ? st.size : null;
}

/**
 * 部署体检
 *
 * 每一项要么给出确切的数字，要么明确说「取不到」，不留「看起来正常」的空白。
 */
routes.get('/admin/system', async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const cfg = loadAiConfigForDb(db);

  const dbPath = process.env.DB_PATH ?? join(dataDir, 'sidecar.db');
  const [dbBytes, walBytes, photos, disk, writable] = await Promise.all([
    fileSize(dbPath),
    fileSize(`${dbPath}-wal`),
    measurePhotos(dataDir),
    diskFree(dataDir),
    checkWritable(dataDir),
  ]);

  const quota = checkDailyQuota(db, cfg.dailyLimit);
  const sqliteVersion = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;

  // 最近一次清理时间：清理任务不写库，用 changes 表最新一条做近似没意义。
  // 直接读进程环境里的启动时间 + 固定 24h 周期，说明「多久跑一次」而不是「上次跑了」。
  return c.json({
    service: {
      name: '东西放哪了',
      version: 1,
      started_at: STARTED_AT,
      uptime_ms: now() - STARTED_AT,
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      pid: process.pid,
      data_dir: dataDir,
    },
    storage: {
      db_path: dbPath,
      db_bytes: dbBytes,
      wal_bytes: walBytes,
      photos,
      disk,
      writable,
    },
    tables: tableSizes(db),
    ai: {
      configured: Boolean(cfg.apiKey),
      key_masked: maskKey(cfg.apiKey),
      base_url: cfg.baseUrl,
      vision_model: cfg.visionModel,
      chat_model: cfg.chatModel,
      daily_limit: cfg.dailyLimit,
      used_today: quota.used,
      remaining_today: Math.max(0, cfg.dailyLimit - quota.used),
      load: aiLoad(),
    },
    sqlite: { version: sqliteVersion, journal_mode: 'WAL' },
  });
});

/**
 * 设置页读取 AI 接口状态。
 * 只返回掩码，绝不回显完整 key；家人手机上即使打开设置页也拿不到原文。
 */
routes.get('/admin/ai-config', (c) => {
  const cfg = loadAiConfigForDb(c.get('db'));
  return c.json({
    configured: Boolean(cfg.apiKey),
    key_masked: maskKey(cfg.apiKey),
    base_url: cfg.baseUrl,
    vision_model: cfg.visionModel,
    chat_model: cfg.chatModel,
    daily_limit: cfg.dailyLimit,
  });
});

/**
 * 设置 AI API Key / 兼容端点。
 *
 * 只允许 owner 改；key 存在 NAS 的 SQLite 里，不随备份以外的通道外泄。
 * 空字符串表示清除覆盖，重新使用 deploy/.env 里的配置。
 */
routes.put('/admin/ai-config', async (c) => {
  const body = (await readJsonObject(c.req)) as {
    api_key?: unknown;
    base_url?: unknown;
    daily_limit?: unknown;
    clear_key?: unknown;
  };

  const patch: { apiKey?: string; baseUrl?: string; dailyLimit?: number } = {};

  if (body.clear_key === true) patch.apiKey = '';
  if (body.api_key !== undefined) {
    if (typeof body.api_key !== 'string') return c.json({ error: 'API Key 必须是文本' }, 400);
    const key = body.api_key.trim();
    if (key.length > 512) return c.json({ error: 'API Key 太长了' }, 400);
    // 留空 = 不改已有配置；要清空请用 clear_key
    if (key) patch.apiKey = key;
  }

  if (body.base_url !== undefined) {
    if (typeof body.base_url !== 'string') return c.json({ error: '接口地址必须是文本' }, 400);
    const base = body.base_url.trim();
    if (base.length > 500) return c.json({ error: '接口地址太长了' }, 400);
    if (base && !/^https?:\/\//i.test(base)) {
      return c.json({ error: '接口地址要以 http:// 或 https:// 开头' }, 400);
    }
    patch.baseUrl = base;
  }

  if (body.daily_limit !== undefined) {
    if (typeof body.daily_limit !== 'number' || !Number.isFinite(body.daily_limit)) {
      return c.json({ error: '每日额度必须是数字' }, 400);
    }
    patch.dailyLimit = Math.max(0, Math.trunc(body.daily_limit));
  }

  if (Object.keys(patch).length === 0) {
    return c.json({ error: '没有要保存的配置' }, 400);
  }

  saveAiConfigOverrides(c.get('db'), patch);
  const cfg = loadAiConfigForDb(c.get('db'));
  return c.json({
    ok: true,
    configured: Boolean(cfg.apiKey),
    key_masked: maskKey(cfg.apiKey),
    base_url: cfg.baseUrl,
    vision_model: cfg.visionModel,
    chat_model: cfg.chatModel,
    daily_limit: cfg.dailyLimit,
  });
});

/**
 * 数据库快照下载
 *
 * 为什么不能直接让用户去拷 sidecar.db：
 * WAL 模式下还有 sidecar.db-wal 没落盘，只拷主文件会丢最近的写入，
 * 拷出来的库打开一看少几条数据，比没有备份更糟。
 * VACUUM INTO 会写出一份自洽的完整副本。
 */
routes.get('/admin/backup', async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  // 加随机后缀：stamp 只精确到秒，两个设备/标签页同一秒点备份会拿到同一个
  // 临时路径，先完成的那个把文件 unlink 掉，另一个就 500 或读到半截文件。
  // VACUUM INTO 要求目标文件独占，路径必须每次唯一。
  const tmp = join(dataDir, `.backup-${stamp}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);

  try {
    await unlink(tmp).catch(() => undefined);
    db.prepare('VACUUM INTO ?').run(tmp);
    const buf = await readFile(tmp);

    return new Response(buf, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="whereisit-${stamp}.db"`,
        'content-length': String(buf.length),
      },
    });
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
});

/**
 * 运行一次清理
 *
 * 定期任务在 index.ts 里每天跑一次，但用户可能刚删了一堆东西、
 * 想知道空间什么时候回来。给一个手动触发的入口。
 */
routes.post('/admin/cleanup', async (c) => {
  const db = c.get('db');
  const dataDir = c.get('dataDir');
  const { cleanup, cleanupOrphanPhotos } = await import('../lib/cleanup.ts');

  const s = cleanup(db);
  const photos = await cleanupOrphanPhotos(db, dataDir).catch(() => ({ deleted: 0, bytes_freed: 0 }));

  // 清完照片后缓存就过期了
  statCache.clear();

  return c.json({
    changes_deleted: s.changes_deleted,
    op_log_deleted: s.op_log_deleted,
    orphan_lends_deleted: s.orphan_lends_deleted,
    stale_cache_deleted: s.stale_cache_deleted,
    expired_tokens_deleted: s.expired_tokens_deleted,
    orphan_photos_deleted: photos.deleted,
    photo_bytes_freed: photos.bytes_freed,
  });
});

export default routes;
