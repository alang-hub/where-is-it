import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { openDb, setDb } from './db/index.ts';
import { ensureRootPlace } from './lib/places.ts';
import { hashPin } from './lib/auth.ts';
import { now } from './lib/id.ts';
import { mkdirSync } from 'node:fs';

const DATA_DIR = process.env.DATA_DIR ?? './data';
const PORT = Number(process.env.PORT ?? 3000);
const DB_PATH = process.env.DB_PATH ?? `${DATA_DIR}/sidecar.db`;

mkdirSync(DATA_DIR, { recursive: true });

const db = openDb(DB_PATH === ':memory:' ? ':memory:' : DB_PATH);
setDb(db);

ensureRootPlace(db);

// 首次启动自动建 owner 账号（避免用户卡在“没有账号无法 setup”的鸡生蛋问题）
const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
if ((userCount.c ?? 0) === 0) {
  const name = process.env.BOOTSTRAP_NAME ?? '管理员';
  const pin = process.env.BOOTSTRAP_PIN ?? '1234';
  db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?, ?, ?, ?)').run(
    name,
    'owner',
    hashPin(pin),
    now(),
  );
  console.log(`[初始化] 已创建管理员「${name}」，密码「${pin}」——请登录后立刻改掉。`);
}

const app = createApp({ db, dataDir: DATA_DIR });

// 启动时先清一次历史垃圾，然后每天清一次
async function runCleanup() {
  try {
    const { cleanup, cleanupOrphanPhotos } = await import('./lib/cleanup.ts');
    const s = cleanup(db);

    // 照片清理要读目录，单独跑，失败不影响数据库清理
    const photos = await cleanupOrphanPhotos(db, DATA_DIR).catch(() => ({
      deleted: 0,
      bytes_freed: 0,
    }));

    const total =
      s.changes_deleted +
      s.op_log_deleted +
      s.orphan_lends_deleted +
      s.stale_cache_deleted +
      s.expired_tokens_deleted;

    if (total > 0 || photos.deleted > 0) {
      console.log(
        `[清理] 变更 ${s.changes_deleted} / 幂等 ${s.op_log_deleted} / ` +
          `孤儿借出 ${s.orphan_lends_deleted} / 过期缓存 ${s.stale_cache_deleted} / ` +
          `过期令牌 ${s.expired_tokens_deleted} 条，` +
          `孤儿照片 ${photos.deleted} 张（释放 ${(photos.bytes_freed / 1024 / 1024).toFixed(1)} MB）`,
      );
    }
  } catch (e) {
    console.warn('[清理] 失败（不影响服务）:', e);
  }
}

runCleanup();
setInterval(runCleanup, 24 * 60 * 60 * 1000).unref();

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`「东西放哪了」服务端已启动：http://0.0.0.0:${info.port}`);
  console.log(`数据目录：${DATA_DIR}`);
});

const shutdown = () => {
  console.log('\n正在关闭…');
  try {
    db.close();
  } catch {
    /* 已关闭 */
  }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
