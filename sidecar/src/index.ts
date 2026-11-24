import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { openDb, setDb } from './db/index.ts';
import { ensureRootPlace } from './lib/places.ts';
import { hashPin } from './lib/auth.ts';
import { now } from './lib/id.ts';
import { mkdirSync } from 'node:fs';
import { getSetupCode } from './routes/auth.ts';

const DATA_DIR = process.env.DATA_DIR ?? './data';
const PORT = Number(process.env.PORT ?? 3000);
const DB_PATH = process.env.DB_PATH ?? `${DATA_DIR}/sidecar.db`;

mkdirSync(DATA_DIR, { recursive: true });

const db = openDb(DB_PATH === ':memory:' ? ':memory:' : DB_PATH);
setDb(db);

ensureRootPlace(db);

/**
 * 不再自动创建管理员账号。
 *
 * 原来的做法是读 .env 里的 BOOTSTRAP_NAME / BOOTSTRAP_PIN 建一个 owner。
 * 问题在于：部署时很容易把机器本身的登录密码填进去，变成「App 密码 = NAS 密码」，
 * 而且这个密码会一直躺在 .env 里。
 *
 * 现在改成首次打开页面时自己注册：库里没有用户 → 前端显示「创建管理员」表单。
 * 见 routes/auth.ts 的 /auth/status 与 /auth/setup。
 *
 * 如果想恢复傻瓜式初始化，可以设置 BOOTSTRAP_NAME + BOOTSTRAP_PIN 开启（见下）。
 */
const bootstrapName = process.env.BOOTSTRAP_NAME?.trim();
const bootstrapPin = process.env.BOOTSTRAP_PIN?.trim();
const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
if ((userCount.c ?? 0) === 0 && bootstrapName && bootstrapPin) {
  db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?, ?, ?, ?)').run(
    bootstrapName,
    'owner',
    hashPin(bootstrapPin),
    now(),
  );
  console.log(`[初始化] 已按 .env 创建管理员「${bootstrapName}」`);
} else if ((userCount.c ?? 0) === 0) {
  console.log('[初始化] 还没有任何账号 —— 打开网页或 App 注册第一个管理员即可');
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

  // 邀请码要打在日志里——这是「部署者才知道」的那把钥匙。
  // 没设 SETUP_CODE 时这里是随机的，重启会变（已注册的账号不受影响）。
  //
  // 无论有没有用户都打印：注册完第一个管理员后，还得靠这个码拉家人进来。
  const { code, generated } = getSetupCode();
  const n = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c ?? 0;
  console.log('──────────────────────────────────────');
  if (n === 0) {
    console.log('还没有任何账号。打开网页注册第一个管理员即可（不需要邀请码）。');
  }
  console.log(`家庭成员注册邀请码：${code}`);
  if (generated) {
    console.log('（每次重启会变。想固定就设 SETUP_CODE 环境变量）');
  }
  console.log('──────────────────────────────────────');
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
