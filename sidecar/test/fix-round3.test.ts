/**
 * 第三轮修复的验证：
 *  1. /api/stats.open_lends 与「借出未还」清单口径一致（软删除/丢弃不算）
 *  2. /setup 兼容端点不再接受 4 位弱口令（与 /register 统一为 6 位）
 *  3. /ai/ask 与 /ai/chat 一样拒绝超长问题
 *  4. TRUST_PROXY=1 时 XFF 取最后一段（代理追加的真实 IP），不被首段伪造绕过限流
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setDb } from '../src/db/index.ts';
import { ensureRootPlace, createPlace } from '../src/lib/places.ts';
import { createItem, lendItem, appendEvent, updateItem, returnItem } from '../src/lib/items.ts';
import { hashPin, newToken, hashToken, TOKEN_TTL_MS } from '../src/lib/auth.ts';
import { now } from '../src/lib/id.ts';
import { createApp } from '../src/app.ts';
import { _resetRateLimiter, RATE_LIMIT_CONFIG, recordLoginFailure, checkLoginAllowed } from '../src/lib/ratelimit.ts';

function freshDb() {
  const db = openDb(':memory:');
  ensureRootPlace(db);
  setDb(db);
  return db;
}

/** 造一个带管理员 token 的 app，返回 Authorization 头 */
function authedApp(db: ReturnType<typeof freshDb>) {
  const ts = now();
  db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)').run(
    'u', 'owner', hashPin('admin123456'), ts,
  );
  const uid = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
  const token = newToken();
  db.prepare('INSERT INTO tokens (token_hash,user_id,created_at,last_seen,expires_at) VALUES (?,?,?,?,?)')
    .run(hashToken(token), uid, ts, ts, ts + TOKEN_TTL_MS);
  const app = createApp({ db, dataDir: '/tmp/test-nowhere' });
  return { app, headers: { authorization: `Bearer ${token}` } };
}

describe('★ 统计口径一致性（回归）', () => {
  test('借出中的物品被软删除后，stats.open_lends 不该再计入', async () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    const it = createItem(db, { name: '借出去的相机', place_id: home });
    lendItem(db, it.id, { to_person: '妈妈' });
    const { app, headers } = authedApp(db);

    let stats = await (await app.request('/api/stats', { headers })).json() as { open_lends: number };
    assert.equal(stats.open_lends, 1, '删除前应有 1 件借出未还');

    db.prepare('UPDATE items SET deleted_at = ? WHERE id = ?').run(now(), it.id);
    stats = await (await app.request('/api/stats', { headers })).json() as { open_lends: number };
    assert.equal(stats.open_lends, 0, '软删除后不该再计入——点进去清单也是空的');
  });

  test('借出中的物品被标记丢弃后，stats.open_lends 不该再计入', async () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    const it = createItem(db, { name: '借出去的坏相机', place_id: home });
    lendItem(db, it.id, { to_person: '妈妈' });
    // appendEvent('discard') 会自动关掉 open lend，这里两种口径都应归零
    appendEvent(db, it.id, 'discard');
    const { app, headers } = authedApp(db);
    const stats = await (await app.request('/api/stats', { headers })).json() as { open_lends: number };
    assert.equal(stats.open_lends, 0);
  });
});

describe('★ 密码规则统一（回归）', () => {
  test('/setup 兼容端点拒绝 4 位弱口令', async () => {
    const db = freshDb(); // 空库，/setup 才会受理
    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });
    const res = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '管理员', pin: '1234' }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as { error?: string };
    assert.match(body.error ?? '', /6 位/);
  });

  test('/setup 接受 6 位口令', async () => {
    const db = freshDb();
    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });
    const res = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '管理员', pin: 'admin123456' }),
    });
    assert.equal(res.status, 200);
  });
});

describe('★ /ai/ask 长度上限（回归）', () => {
  test('超长问题被 400 拒绝，且不需要 AI key', async () => {
    const db = freshDb();
    const { app, headers } = authedApp(db);
    const res = await app.request('/api/ai/ask', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ q: '找东西'.repeat(300) }),
    });
    assert.equal(res.status, 400);
  });
});

describe('★ category 脏类型不再 500（回归）', () => {
  test('createItem 传对象分类被 400 拒绝', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    assert.throws(
      () => createItem(db, { name: 'x', category: {} as unknown as string, place_id: home }),
      /分类必须是文字/,
    );
  });

  test('updateItem 传数组分类被 400 拒绝', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    const it = createItem(db, { name: 'x', place_id: home });
    assert.throws(
      () => updateItem(db, it.id, { category: [] as unknown as string }),
      /分类必须是文字/,
    );
  });

  test('正常字符串分类照常入库、空值退成「其他」', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    const a = createItem(db, { name: 'A', category: '工具', place_id: home });
    const b = createItem(db, { name: 'B', category: null as unknown as undefined, place_id: home });
    assert.equal(a.category, '工具');
    assert.equal(b.category, '其他');
  });
});

describe('★ lost 状态机（回归）', () => {
  test('丢失后不能直接归还', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    const it = createItem(db, { name: '丢了的东西', place_id: home });
    lendItem(db, it.id, { to_person: '妈妈' });
    appendEvent(db, it.id, 'lost');
    assert.throws(() => returnItem(db, it.id), /找回来/);
  });

  test('丢失后 found 找回即可恢复操作', () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    const it = createItem(db, { name: '丢了的东西', place_id: home });
    appendEvent(db, it.id, 'lost');
    appendEvent(db, it.id, 'found');
    // found 之后可以正常移动，不再被状态机挡
    const room = createPlace(db, { parent_id: home, name: '卧室' });
    assert.doesNotThrow(() => appendEvent(db, it.id, 'move', { to_place: room.id }));
  });
});

describe('★ search limit NaN 归一化（回归）', () => {
  test('limit 为 NaN 时用默认值而不是返回空', async () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    createItem(db, { name: '测试物品', place_id: home });
    const { search } = await import('../src/lib/search.ts');
    const hits = search(db, { q: '测试', limit: Number('abc') });
    assert.ok(hits.length >= 1, 'NaN limit 不该导致空结果');
  });
});

describe('★ 变更日志裁剪后强制全量同步（回归）', () => {
  test('游标早于现存最小 change id 时返回 needs_full_sync 与完整快照', async () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    createItem(db, { name: '物品A', place_id: home });
    createItem(db, { name: '物品B', place_id: home });
    const { app, headers } = authedApp(db);

    // 全新客户端（since=0）直接给全量快照。
    // 根位置「家」在初始化时创建、没有写 changes，单靠增量拿不到它；
    // 而且 30 天前的变更可能已被 cleanup 删掉，增量的起点并不可信。
    const normal = await (await app.request('/api/sync?since=0', { headers })).json() as {
      needs_full_sync: boolean;
      items: unknown[];
    };
    assert.equal(normal.needs_full_sync, true);
    assert.equal(normal.items.length, 2);

    // 模拟「客户端游标很旧，旧变更已被清理」：删掉最早那批 change，
    // 只留一条 id 很大的，再用一个很小的 since 请求
    db.prepare('DELETE FROM changes').run();
    db.prepare("INSERT INTO changes (entity, entity_id, op, at) VALUES ('item', 'x', 'upsert', ?)").run(Date.now());

    const full = await (await app.request('/api/sync?since=1', { headers })).json() as {
      needs_full_sync: boolean;
      items: { name: string }[];
      places: unknown[];
      cursor: number;
    };
    assert.equal(full.needs_full_sync, true, '游标之后的变更已被清理，必须全量重拉');
    assert.equal(full.items.length, 2, '全量快照应包含所有在库物品');
    assert.deepEqual(full.items.map((i) => i.name).sort(), ['物品A', '物品B']);
    assert.ok(full.places.length >= 1, '全量快照应包含位置');
  });

  test('游标等于最新时不触发全量', async () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    createItem(db, { name: '物品A', place_id: home });
    const { app, headers } = authedApp(db);
    const maxId = (db.prepare('SELECT MAX(id) AS m FROM changes').get() as { m: number }).m;
    const r = await (await app.request(`/api/sync?since=${maxId}`, { headers })).json() as {
      needs_full_sync: boolean;
    };
    assert.equal(r.needs_full_sync, false);
  });
});

describe('★ CSV 导出防公式注入（回归）', () => {
  test('以 = + - @ 开头的名称在 CSV 里被强制转成文本', async () => {
    const db = freshDb();
    const home = (db.prepare("SELECT id FROM places WHERE kind='house'").get() as { id: string }).id;
    for (const name of ['=1+1', '+cmd', '@SUM(A1)', '-2+3']) {
      createItem(db, { name, place_id: home });
    }
    const { app, headers } = authedApp(db);
    const res = await app.request('/api/export?format=csv', { headers });
    const csv = await res.text();
    // 每个危险名称前都应有一个单引号前缀（字段不含分隔符时不会被双引号包裹）
    assert.match(csv, /'=1\+1/);
    assert.match(csv, /'\+cmd/);
    assert.match(csv, /'@SUM\(A1\)/);
    assert.match(csv, /'-2\+3/);
  });
});

describe('★ 全局 IP 限流防换用户名撞库（回归）', () => {
  beforeEach(() => _resetRateLimiter());

  test('固定 IP 换不同用户名，累计失败仍会触发全局锁定', () => {
    const ip = '10.0.0.99';
    const maxIp = RATE_LIMIT_CONFIG.MAX_ATTEMPTS_PER_IP;
    // 每个用户名只用 1 次失败，永远达不到「单用户 5 次」阈值
    for (let i = 0; i < maxIp; i++) {
      const r = recordLoginFailure(`user${i}`, ip);
      if (i < maxIp - 1) assert.equal(r.locked, false, `第 ${i + 1} 次不该锁`);
      else assert.equal(r.locked, true, `第 ${maxIp} 次应触发全局 IP 锁定`);
    }
    // 换一个从没用过的用户名，也应该被锁
    const gate = checkLoginAllowed('brand-new-user', ip);
    assert.equal(gate.allowed, false, '同一 IP 换用户名仍应被全局锁定拦住');
  });

  test('不同 IP 之间互不影响', () => {
    const ipA = '10.0.0.1';
    const ipB = '10.0.0.2';
    for (let i = 0; i < 6; i++) recordLoginFailure('same-user', ipA);
    assert.equal(checkLoginAllowed('same-user', ipA).allowed, false);
    assert.equal(checkLoginAllowed('same-user', ipB).allowed, true, '另一个 IP 不该被连坐');
  });
});

describe('★ TRUST_PROXY XFF 取最后一段（回归）', () => {
  beforeEach(() => { _resetRateLimiter(); process.env.TRUST_PROXY = '1'; });
  afterEach(() => { delete process.env.TRUST_PROXY; _resetRateLimiter(); });

  test('每次换 XFF 首段的暴力尝试仍会命中同一限流桶', async () => {
    const db = freshDb();
    db.prepare('INSERT INTO users (name, role, pin_hash, created_at) VALUES (?,?,?,?)')
      .run('u', 'owner', hashPin('admin123456'), now());
    const app = createApp({ db, dataDir: '/tmp/test-nowhere' });

    // 真实代理 IP 固定为 10.0.0.1，攻击者在首段随便伪造。
    // 取最后一段的实现里，clientIp 恒为 10.0.0.1 → 同一个限流桶 → 会被锁。
    let sawLock = false;
    for (let i = 0; i < 12; i++) {
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `1.2.3.${i + 1}, 10.0.0.1`,
        },
        body: JSON.stringify({ name: 'u', pin: 'wrongpin' }),
      });
      if (res.status === 429) { sawLock = true; break; }
    }
    assert.ok(sawLock, '换首段伪造 IP 不该绕过限流（应取最后一段真实 IP）');
  });
});
