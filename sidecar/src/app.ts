import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import type { AppEnv } from './lib/middleware.ts';
import type { DB } from './db/index.ts';
import { HttpError } from './lib/places.ts';
import authRoutes from './routes/auth.ts';
import placeRoutes from './routes/places.ts';
import itemRoutes from './routes/items.ts';
import aiRoutes from './routes/ai.ts';
import syncRoutes from './routes/sync.ts';
import extrasRoutes from './routes/extras.ts';
import adminRoutes from './routes/admin.ts';
import { serveStatic } from './lib/static.ts';
import { ADMIN_HTML } from './lib/webui.ts';

export interface AppDeps {
  db: DB;
  dataDir: string;
}

export function createApp(deps: AppDeps) {
  const app = new Hono<AppEnv>();

  /**
   * 上下文注入必须在所有路由之前注册。
   * Hono 的 use('*') 只对“之后注册”的处理器生效，顺序错了路由里拿不到 db。
   */
  app.use('*', async (c, next) => {
    c.set('db', deps.db);
    c.set('dataDir', deps.dataDir);
    await next();
  });

  app.use('*', logger());

  /**
   * CORS
   *
   * 客户端是原生 App，本来不受 CORS 限制，这里只为调试时的浏览器访问留口子。
   * 注意：credentials:true 与 origin:'*' 是非法组合（浏览器会直接拒绝），
   * 所以要么回显具体 origin，要么关掉 credentials。这里选择回显 origin。
   * 认证走 Authorization 头而不是 Cookie，因此不需要 credentials。
   */
  app.use(
    '*',
    cors({
      origin: (origin) => origin ?? '*',
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: false,
      maxAge: 86400,
    }),
  );

  // 健康检查（不需要认证）
  app.get('/api/health', (c) => {
    const db = deps.db;
    // 真正探一下数据库，能连上才算健康——只回一个静态的 {ok:true} 没意义
    let dbOk = true;
    let items = 0;
    try {
      const r = db.prepare('SELECT COUNT(*) AS c FROM items WHERE deleted_at IS NULL').get() as { c: number };
      items = r.c ?? 0;
    } catch {
      dbOk = false;
    }

    return c.json(
      {
        ok: dbOk,
        service: 'where-is-it',
        version: 1,
        time: Date.now(),
        db: dbOk ? 'ok' : 'error',
        items,
      },
      dbOk ? 200 : 503,
    );
  });

  app.route('/api/auth', authRoutes);
  app.route('/api', placeRoutes);
  app.route('/api', itemRoutes);
  app.route('/api', aiRoutes);
  app.route('/api', syncRoutes);
  app.route('/api', extrasRoutes);
  app.route('/api', adminRoutes);

  // 图片静态服务
  app.get('/photos/*', serveStatic());

  /**
   * 内置 Web 管理页
   *
   * 家人没装 App 时，浏览器打开域名就能查东西。
   * 单文件内嵌，不依赖外部资源，离线也能加载。
   */
  app.get('/', (c) => c.html(ADMIN_HTML));
  app.get('/admin', (c) => c.html(ADMIN_HTML));

  app.notFound((c) => c.json({ error: '接口不存在' }, 404));

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: err.message }, err.status as 400);
    }
    console.error('[未捕获错误]', err);
    return c.json({ error: '服务器内部错误' }, 500);
  });

  return app;
}
