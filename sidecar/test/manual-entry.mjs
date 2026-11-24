/**
 * 纯文字录入的接口验证
 *
 * 文字录入不需要照片，走的是同一个 POST /items，
 * 但 payload 里没有 photo、没有 ai_* 字段。
 * 这里确认服务端在不带这些字段时也能正确处理。
 */

const BASE = `http://127.0.0.1:${process.env.PORT ?? 4401}/api`;
let TOKEN = '';
let pass = 0;
let fail = 0;

const ok = (m) => { console.log(`  ✅ ${m}`); pass++; };
const bad = (m, d) => { console.log(`  ❌ ${m}${d ? `\n       ${d}` : ''}`); fail++; };

async function call(method, path, body) {
  const headers = {};
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { _raw: text }; }
  return { status: res.status, body: json };
}

/**
 * 自建账号：早期这里写死 { name: '管理员', pin: '1234' }，
 * 依赖外面先手动建好账号。密码规则改成至少 6 位之后
 * 它就永远登不进去，整个脚本直接 exit(1)——等于从来没跑过。
 */
async function ensureAccount(name, pin) {
  const login = await call('POST', '/auth/login', { name, pin });
  if (login.body?.token) return login.body.token;
  const reg = await call('POST', '/auth/register', { name, pin });
  return reg.body?.token;
}

TOKEN = await ensureAccount('管理员', 'admin123456');
if (!TOKEN) { console.error('登录失败（注册也没成功）'); process.exit(1); }

console.log('\n═══ 纯文字录入 ═══');

const tree = await call('GET', '/places');
const home = tree.body.tree[0].id;

const room = await call('POST', '/places', { parent_id: home, name: '玄关', kind: 'room' });
const boxId = (await call('POST', '/places', { parent_id: room.body.place.id, name: '鞋柜', kind: 'furniture' })).body.place.id;

// 1. 完全不带可选字段
const minimal = await call('POST', '/items', {
  items: [{ name: '最简单的录入' }],
  place_id: boxId,
});
if (minimal.status === 201 && minimal.body.items?.length === 1) {
  ok('只给名字也能入库（分类默认「其他」）');
  const it = minimal.body.items[0];
  if (it.category === '其他') ok('分类默认值正确');
  else bad('分类默认值错误', it.category);
  if (it.name_source === 'manual') ok('来源标记为 manual');
  else bad('来源标记错误', it.name_source);
  if (it.photo === null) ok('无照片时 photo 为 null');
  else bad('photo 应为 null', String(it.photo));
  if (it.ai_confidence === null) ok('未走 AI 时 ai_confidence 为 null');
  else bad('ai_confidence 应为 null');
} else bad('最简录入失败', `HTTP ${minimal.status}`);

// 2. 带备注
const withNote = await call('POST', '/items', {
  items: [{ name: '带备注的', note: '放在最上层' }],
  place_id: boxId,
});
if (withNote.body.items?.[0]?.note === '放在最上层') ok('备注能保存');
else bad('备注未保存', JSON.stringify(withNote.body.items?.[0]?.note));

// 3. 一次多行
const batch = await call('POST', '/items', {
  items: [
    { name: '键盘', category: '电子' },
    { name: '鼠标', category: '电子' },
    { name: '鼠标垫', category: '其他' },
  ],
  place_id: boxId,
});
if (batch.body.items?.length === 3) ok('一次录多行正常');
else bad('批量录入失败', `HTTP ${batch.status}`);

// 4. 空名字要拒绝
const emptyName = await call('POST', '/items', { items: [{ name: '   ' }], place_id: boxId });
if (emptyName.status === 400) ok('空白名字被拒绝');
else bad('空白名字未被拒绝', `HTTP ${emptyName.status}`);

// 5. 超长名字要拒绝
const longName = await call('POST', '/items', {
  items: [{ name: 'x'.repeat(300) }],
  place_id: boxId,
});
if (longName.status === 400) ok('超长名字被拒绝');
else bad('超长名字未被拒绝', `HTTP ${longName.status}`);

// 6. 文字录入的物品能被搜索到
const search = await call('GET', `/items?q=${encodeURIComponent('最简')}`);
if (search.body.items?.some((i) => i.name === '最简单的录入')) ok('文字录入的物品能被搜到');
else bad('搜索不到文字录入的物品');

// 7. 来源统计应该全是 manual
const stats = await call('GET', '/ai/insights');
if (stats.body.ai_assisted === 0) ok('文字录入不计入 AI 统计（不计费）');
else bad('文字录入被错误计入 AI 统计', String(stats.body.ai_assisted));

// 8. 位置计数应包含文字录入的
const tree2 = await call('GET', '/places');
const findBox = (nodes) => {
  for (const n of nodes) {
    if (n.id === boxId) return n;
    const r = findBox(n.children);
    if (r) return r;
  }
  return null;
};
const boxNode = findBox(tree2.body.tree);
if (boxNode?.item_count === 5) ok('位置计数正确（5 件文字录入）');
else bad(`位置计数错误，得到 ${boxNode?.item_count}，期望 5`);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
