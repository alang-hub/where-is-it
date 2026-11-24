/**
 * 注册与账号管理
 *
 * 设计取舍：
 *
 * 这个服务会暴露在家里局域网（甚至公网 IPv6）上，
 * 如果「库里没用户时谁都能注册成 owner」，那就是把家门钥匙挂在门上——
 * 谁先访问谁拿到管理员。
 *
 * 所以注册要一个**邀请码**，默认就是注册码 SETUP_CODE：
 *  - 环境变量 SETUP_CODE 有值 → 用它
 *  - 没设 → 启动时随机生成一个，打印在容器日志里
 *
 * 这样部署者（能看 docker logs 的人）天然持有邀请码，
 * 而拿到网页地址的外人不行。
 */
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { AppEnv } from '../lib/middleware.ts';
import { authMiddleware, ownerOnly } from '../lib/middleware.ts';
import type { DB } from '../db/index.ts';
import { hashPin, verifyPin, newToken, hashToken, TOKEN_TTL_MS } from '../lib/auth.ts';
import { now } from '../lib/id.ts';
import { checkLoginAllowed, recordLoginFailure, clearLoginFailures } from '../lib/ratelimit.ts';
import { deleteUser } from '../lib/users.ts';
import { trimmed, readJsonObject } from '../lib/params.ts';

const routes = new Hono<AppEnv>();

/**
 * 注册码
 *
 * 每次取用时读环境变量，而不是模块加载时固化成常量。
 * 原因很实际：写死在模块顶层的话，测试里再设 process.env 就来不及了——
 * 模块已经被 import 过了。运行期读取让配置和测试都简单。
 *
 * 随机值只生成一次并缓存，保证同一进程内多次读取结果一致
 * （不然每调一次都换码，日志里打印的那个立刻失效）。
 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
let cachedRandomCode: string | null = null;
let cachedGenerated = false;

export function getSetupCode(): { code: string; generated: boolean } {
  const fromEnv = (process.env.SETUP_CODE ?? '').trim();
  if (fromEnv) return { code: fromEnv, generated: false };

  if (!cachedRandomCode) {
    // 去掉易混字符（0/O、1/l/i），方便手抄
    const bytes = randomBytes(8);
    let out = '';
    for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
    cachedRandomCode = out;
    cachedGenerated = true;
  }
  return { code: cachedRandomCode, generated: cachedGenerated };
}

/**
 * 取客户端 IP，用于登录/邀请码限流。
 *
 * 关键：**默认不信 X-Forwarded-For**。
 *
 * 这个服务是内网直连 HTTP（compose 里没有反向代理），
 * 任何人都能自己发一个 `X-Forwarded-For: 1.2.3.4` 头。
 * 之前无条件信它，等于限流可以随便绕过：
 * 每换一个假 IP 就有 5 次新的 PIN 尝试，6 位密码几小时就撞开。
 *
 * 只有显式设了 TRUST_PROXY=1（前面确实有可信反向代理）时才读 XFF。
 * 拿不到 IP 时统一落到 'unknown' 聚合——
 * 宁可让所有请求共用一个限流桶，也不要让攻击者靠伪造头分流。
 */
function clientIp(c: { req: { header: (n: string) => string | undefined } }): string {
  // 只有前面确实站着可信反向代理时才读代理头。
  // 注意：x-real-ip 和 x-forwarded-for 一样是客户端随便能伪造的——
  // 上一轮只堵了 XFF，这里若不跟着堵，换 X-Real-IP 一样能分流限流桶。
  if ((process.env.TRUST_PROXY ?? '').trim() === '1') {
    const xff = c.req.header('x-forwarded-for');
    if (xff) {
      // 取**最后一段**：反向代理（如 Caddy/Nginx）会把真正的对端 IP
      // 追加到客户端自带的 XFF 后面，形成 "<客户端伪造值>, <真实IP>"。
      // 取第一段等于客户端自己说了算，换个假 IP 就得到一个新限流桶 → 可无限撞 PIN。
      // 取最后一段才是「离本服务最近的那一跳代理写入的地址」。
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
    const real = c.req.header('x-real-ip')?.trim();
    if (real) return real;
  }
  // 直连部署：一律聚合到 unknown，宁可共用限流桶也不让伪造头分流。
  return 'unknown';
}

function issueToken(db: DB, userId: number): { token: string; expires_at: number } {
  const ts = now();
  const token = newToken();
  const expiresAt = ts + TOKEN_TTL_MS;
  db.prepare(
    'INSERT INTO tokens (token_hash, user_id, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(hashToken(token), userId, ts, ts, expiresAt);
  db.prepare('DELETE FROM tokens WHERE user_id = ? AND expires_at < ?').run(userId, ts);
  return { token, expires_at: expiresAt };
}

/** 用户数。用来判断「首次注册」还是「新增家庭账号」 */
function userCount(db: DB): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c ?? 0;
}

/**
 * 系统状态：客户端据此决定显示「注册」还是「登录」
 *
 * needs_code 用来告诉客户端要不要显示注册码输入框。
 * 首次注册（库里没用户）不需要码——那时还没有 owner，
 * 谁部署的谁知道地址，先让它把管理员建起来；
 * 之后的成员注册才需要邀请码。
 */
routes.get('/status', (c) => {
  const db = c.get('db');
  const n = userCount(db);
  return c.json({
    initialized: n > 0,
    users: n,
    /** 是否开放给已有账号的人自己加人（要邀请码） */
    joinable: n > 0,
  });
});

/**
 * 注册
 *
 * 两种情形：
 *  1. 库里一个用户都没有 → 创建 owner，不需要邀请码
 *     （这时还没有任何账号，也不可能被「抢先注册」——部署者自己就是第一个访问的）
 *  2. 已有用户 → 创建 member，必须提供邀请码
 */
routes.post('/register', async (c) => {
  const db = c.get('db');
  const body = (await readJsonObject(c.req)) as {
    name?: string;
    pin?: string;
    code?: string;
  };

  // 一律用 trimmed：可选链只挡 null/undefined，挡不住类型错误。
  // 有人发 {"name": 123} 时 body.name?.trim 是 undefined，
  // 调 undefined() 就是 TypeError → 500「服务器内部错误」，
  // 而真实原因是「名字不是字符串」，本该是 400。
  const name = trimmed(body.name);
  const pin = trimmed(body.pin);
  const code = trimmed(body.code);

  if (!name) return c.json({ error: '请填写名字' }, 400);
  if (name.length > 30) return c.json({ error: '名字最多 30 个字' }, 400);
  if (!pin || pin.length < 6) return c.json({ error: '密码至少 6 位' }, 400);
  if (pin.length > 64) return c.json({ error: '密码太长了' }, 400);

  const n = userCount(db);
  const isFirst = n === 0;

  // 已经不是第一个用户了 → 要邀请码
  if (!isFirst) {
    if (!code) return c.json({ error: '请填写邀请码' }, 400);
    const expected = getSetupCode().code;
    if (code.toUpperCase() !== expected.toUpperCase()) {
      // 和登录一样按 IP 限流，避免暴力猜邀请码
      const ip = clientIp(c);
      const gate = checkLoginAllowed(`__invite__${ip}`, ip);
      if (!gate.allowed) {
        return c.json(
          { error: `尝试次数太多了，请 ${Math.ceil((gate.retryAfterSec ?? 900) / 60)} 分钟后再试` },
          429,
        );
      }
      recordLoginFailure(`__invite__${ip}`, ip);
      return c.json({ error: '邀请码不对' }, 403);
    }
  }

  // 名字不能重复
  const dup = db.prepare('SELECT id FROM users WHERE name = ?').get(name) as
    | { id: number }
    | undefined;
  if (dup) {
    return c.json({ error: '这个名字已经有人用了，换一个' }, 409);
  }

  const ts = now();
  const role = isFirst ? 'owner' : 'member';
  const res = db
    .prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(name, role, hashPin(pin), ts);

  const userId = Number(res.lastInsertRowid);
  const issued = issueToken(db, userId);

  return c.json(
    {
      token: issued.token,
      expires_at: issued.expires_at,
      user: { id: userId, name, role },
      /** 告诉客户端这是不是第一个（管理员）账号 */
      is_first: isFirst,
    },
    201,
  );
});

/**
 * 兼容旧的 /setup 路径
 * 早期版本用这个，保留以免老客户端失效。
 */
routes.post('/setup', async (c) => {
  const db = c.get('db');
  if (userCount(db) > 0) {
    return c.json({ error: '系统已初始化，请直接登录' }, 400);
  }
  const body = (await readJsonObject(c.req)) as { name?: string; pin?: string };
  const name = trimmed(body.name);
  const pin = trimmed(body.pin);
  if (!name) return c.json({ error: '请填写名字' }, 400);
  if (name.length > 30) return c.json({ error: '名字太长了' }, 400);
  // 和 /register 统一为至少 6 位：这个兼容端点曾在「统一密码规则」时被漏改，
  // 留着 4 位弱口令等于开了一个后门（且同样没有邀请码/限流）。
  if (!pin || pin.length < 6) return c.json({ error: '密码至少 6 位' }, 400);
  if (pin.length > 64) return c.json({ error: '密码太长了' }, 400);

  const ts = now();
  const res = db
    .prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(name, 'owner', hashPin(pin), ts);
  const userId = Number(res.lastInsertRowid);
  const issued = issueToken(db, userId);
  return c.json({
    token: issued.token,
    expires_at: issued.expires_at,
    user: { id: userId, name, role: 'owner' },
  });
});

/** 登录 */
routes.post('/login', async (c) => {
  const db = c.get('db');
  const body = (await readJsonObject(c.req)) as { name?: string; pin?: string };
  const name = trimmed(body.name);
  const pin = trimmed(body.pin);
  const ip = clientIp(c);

  if (!name || !pin) return c.json({ error: '请填写名字和密码' }, 400);
  if (name.length > 30 || pin.length > 64) {
    return c.json({ error: '名字或密码不对' }, 401);
  }

  const gate = checkLoginAllowed(name, ip);
  if (!gate.allowed) {
    return c.json(
      { error: `尝试次数太多了，请 ${Math.ceil((gate.retryAfterSec ?? 900) / 60)} 分钟后再试` },
      429,
    );
  }

  const user = db
    .prepare('SELECT id, name, role, pin_hash FROM users WHERE name = ?')
    .get(name) as { id: number; name: string; role: 'owner' | 'member'; pin_hash: string } | undefined;

  if (!user || !verifyPin(pin, user.pin_hash)) {
    const r = recordLoginFailure(name, ip);
    if (r.locked) {
      return c.json(
        { error: `密码错误次数过多，账号已锁定 ${Math.ceil((r.retryAfterSec ?? 900) / 60)} 分钟` },
        429,
      );
    }
    return c.json({ error: '名字或密码不对' }, 401);
  }

  clearLoginFailures(name, ip);
  const issued = issueToken(db, user.id);

  return c.json({
    token: issued.token,
    expires_at: issued.expires_at,
    user: { id: user.id, name: user.name, role: user.role },
  });
});

routes.post('/logout', authMiddleware, (c) => {
  const db = c.get('db');
  const header = c.req.header('authorization') ?? '';
  const token = header.slice(7).trim();
  db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hashToken(token));
  return c.json({ ok: true });
});

routes.post('/logout-all', authMiddleware, (c) => {
  const db = c.get('db');
  const user = c.get('user');
  const header = c.req.header('authorization') ?? '';
  const current = hashToken(header.slice(7).trim());
  db.prepare('DELETE FROM tokens WHERE user_id = ? AND token_hash != ?').run(user.id, current);
  return c.json({ ok: true });
});

routes.get('/me', authMiddleware, (c) => c.json({ user: c.get('user') }));

/**
 * 改昵称
 *
 * 单独一个接口，不走「重建账号」。
 * 昵称在物品的创建人上只存 user_id，改名后历史记录自动跟着变——
 * 这也是当初没在 items 表冗余存名字的原因。
 */
routes.patch('/me', authMiddleware, async (c) => {
  const db = c.get('db');
  const me = c.get('user');
  const body = (await readJsonObject(c.req)) as { name?: string };
  const name = trimmed(body.name);

  if (!name) return c.json({ error: '昵称不能为空' }, 400);
  if (name.length > 30) return c.json({ error: '昵称最多 30 个字' }, 400);
  if (name === me.name) return c.json({ user: me, unchanged: true });

  const dup = db.prepare('SELECT id FROM users WHERE name = ? AND id != ?').get(name, me.id) as
    | { id: number }
    | undefined;
  if (dup) return c.json({ error: '这个名字已经有人用了' }, 409);

  db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, me.id);
  return c.json({ user: { ...me, name } });
});

/** 家庭成员列表（owner 可见，用于管理） */
routes.get('/users', authMiddleware, ownerOnly, (c) => {
  const db = c.get('db');
  const rows = db.prepare('SELECT id, name, role, created_at FROM users ORDER BY id').all();
  return c.json({ users: rows });
});

/**
 * 删掉某个成员
 *
 * 不能连坐删掉他记的东西——所以他记过的记录要先解绑，
 * 否则外键会挡住删除，接口直接 500。具体见 lib/users.ts。
 */
routes.delete('/users/:id', authMiddleware, ownerOnly, (c) => {
  const db = c.get('db');
  const me = c.get('user');
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) return c.json({ error: '参数不对' }, 400);

  deleteUser(db, id, me.id);
  return c.json({ ok: true });
});

/** 修改密码：需要旧密码，成功后吊销其他所有会话 */
routes.post('/change-pin', authMiddleware, async (c) => {
  const db = c.get('db');
  const user = c.get('user');
  const body = (await readJsonObject(c.req)) as { old_pin?: string; new_pin?: string };

  const oldPin = trimmed(body.old_pin);
  const newPin = trimmed(body.new_pin);

  if (!oldPin || !newPin) return c.json({ error: '请填写原密码和新密码' }, 400);
  if (newPin.length < 6) return c.json({ error: '新密码至少 6 位' }, 400);
  if (newPin.length > 64) return c.json({ error: '新密码太长了' }, 400);
  if (newPin === oldPin) return c.json({ error: '新密码不能和旧的一样' }, 400);

  const row = db.prepare('SELECT pin_hash FROM users WHERE id = ?').get(user.id) as
    | { pin_hash: string }
    | undefined;
  if (!row || !verifyPin(oldPin, row.pin_hash)) {
    return c.json({ error: '原密码不对' }, 401);
  }

  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(hashPin(newPin), user.id);

  const header = c.req.header('authorization') ?? '';
  const current = hashToken(header.slice(7).trim());
  db.prepare('DELETE FROM tokens WHERE user_id = ? AND token_hash != ?').run(user.id, current);

  return c.json({ ok: true });
});

export default routes;
