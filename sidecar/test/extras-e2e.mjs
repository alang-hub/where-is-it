/**
 * 扩展接口端到端：贴纸 / 导出 / 超期 / 建议 / AI 洞察 / 离线推送
 */
const BASE = `http://127.0.0.1:${process.env.PORT ?? 3301}/api`;
let TOKEN = '';
let pass = 0;
let fail = 0;

const ok = (m) => {
  console.log(`  ✅ ${m}`);
  pass++;
};
const bad = (m, e) => {
  console.log(`  ❌ ${m}${e ? `\n     ${e}` : ''}`);
  fail++;
};
const section = (t) => console.log(`\n═══ ${t} ═══`);

async function api(method, path, body) {
  const headers = {};
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json, text };
}

/**
 * 保证账号存在：先试登录，不行就注册。
 *
 * 早期这些脚本依赖「外面先手动建好 管理员/1234」，
 * 密码规则改成至少 6 位之后就永远登不进去 —— 脚本在第 1 步
 * 直接 return，后面所有断言都没执行，"测试全过" 因此毫无意义。
 *
 * 现在脚本自带前置条件，空库也能跑。
 */
async function ensureAccount(post, name, pin) {
  const login = await post('/auth/login', { name, pin });
  const body = login.body ?? login.json ?? {};
  if (body.token) return body;

  const reg = await post('/auth/register', { name, pin });
  const rbody = reg.body ?? reg.json ?? {};
  if (rbody.token) return rbody;
  return body;
}

async function main() {
  section('1. 登录');
  const login = await ensureAccount((p, b) => api('POST', p, b), '管理员', 'admin123456');
  if (login.token) {
    TOKEN = login.token;
    ok('登录成功');
  } else {
    bad('登录失败', JSON.stringify(login));
    return;
  }

  section('2. 建测试数据');
  const tree = await api('GET', '/places');
  const home = tree.body.tree?.[0]?.id;
  const mk = async (p, n, k) =>
    (await api('POST', '/places', { parent_id: p, name: n, kind: k })).body.place?.id;
  const bedroom = await mk(home, '卧室', 'room');
  const closet = await mk(bedroom, '衣柜', 'furniture');
  const box1 = await mk(closet, '蓝盒', 'container');
  const box2 = await mk(closet, '灰盒', 'container');
  await api('POST', '/items', { name: '护照', category: '文件', place_id: box1 });
  await api('POST', '/items', { name: '户口本', category: '文件', place_id: box1 });
  await api('POST', '/items', { name: '充电器', category: '电源', place_id: box2 });
  ok('测试数据就绪');

  section('3. 单个位置贴纸');
  const label = await api('GET', `/places/${box1}/label`);
  if (label.body.payload === `whereisit://place/${box1}`) ok(`深链正确：${label.body.payload}`);
  else bad('深链格式错误', JSON.stringify(label.body));
  if (label.body.short_code && label.body.short_code.length > 0) ok(`短码：${label.body.short_code}`);
  else bad('短码缺失');
  if (label.body.path === '家 › 卧室 › 衣柜 › 蓝盒') ok(`路径：${label.body.path}`);
  else bad('路径错误', label.body.path);
  if (label.body.item_count >= 2) ok(`物品数：${label.body.item_count}`);
  else bad(`物品数不对：${label.body.item_count}`);

  section('4. 批量贴纸（整个衣柜）');
  const labels = await api('POST', '/places/labels', { place_ids: [box1, box2] });
  if (labels.body.labels?.length === 2) ok('批量返回 2 张');
  else bad('批量贴纸数量错误', JSON.stringify(labels.body));

  section('5. 超期未动');
  const stale = await api('GET', '/stale-items?days=365');
  if (stale.status === 200 && Array.isArray(stale.body.items)) {
    ok(`接口正常，当前超期 ${stale.body.items.length} 件（刚建的不该超期）`);
    if (stale.body.items.length === 0) ok('新建物品正确未计入超期');
    else bad('新建物品被误判为超期');
  } else bad('超期接口异常', JSON.stringify(stale.body).slice(0, 150));

  section('6. 导出 CSV');
  // 注意：fetch().text() 解码时会剥掉 BOM，必须看原始字节才准确
  const csvRes = await fetch(`${BASE}/export?format=csv`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  const csvBytes = Buffer.from(await csvRes.arrayBuffer());
  const hasBom = csvBytes[0] === 0xef && csvBytes[1] === 0xbb && csvBytes[2] === 0xbf;
  if (hasBom) ok('CSV 带 UTF-8 BOM（Excel 中文不乱码）');
  else bad('CSV 缺少 BOM', `前3字节: ${[...csvBytes.slice(0, 3)].map((b) => b.toString(16)).join(' ')}`);

  const csvText = csvBytes.toString('utf8').replace(/^\uFEFF/, '');
  if (csvText.includes('名称,分类,位置')) ok('表头正确');
  else bad('表头错误', csvText.slice(0, 80));
  if (csvText.includes('家 › 卧室 › 衣柜 › 蓝盒')) ok('包含完整路径');
  else bad('CSV 缺少路径');
  if (csvRes.headers.get('content-disposition')?.includes('attachment')) ok('设置了下载头');
  else bad('缺少 content-disposition');

  section('7. 导出 JSON');
  const json = await api('GET', '/export?format=json');
  if (json.body.items?.length >= 3) ok(`JSON 有 ${json.body.items.length} 条`);
  else bad('JSON 条数不对');

  section('8. 输入建议');
  const sug = await api('GET', '/suggest?q=' + encodeURIComponent('护'));
  if (sug.body.items?.includes('护照')) ok(`建议命中：${sug.body.items.join(', ')}`);
  else bad('建议未命中', JSON.stringify(sug.body));

  section('9. AI 洞察');
  const ins = await api('GET', '/ai/insights');
  if (ins.status === 200 && typeof ins.body.total_items === 'number') {
    ok(`总物品 ${ins.body.total_items}，AI 参与 ${ins.body.ai_assisted}`);
  } else bad('AI 洞察异常', JSON.stringify(ins.body).slice(0, 150));

  section('10. 离线推送：批量操作');
  const push = await api('POST', '/sync/push', {
    ops: [
      {
        op_id: 'test-op-1',
        kind: 'create_item',
        at: Date.now(),
        payload: { name: '离线添加的东西', category: '其他', place_id: box2 },
      },
      {
        op_id: 'test-op-2',
        kind: 'move_item',
        at: Date.now(),
        payload: { item_id: 'not-exist-id', to_place_id: box1 },
      },
    ],
  });
  if (push.body.results?.length === 2) ok('返回 2 个结果');
  else bad('推送结果数量错误', JSON.stringify(push.body));

  const r1 = push.body.results?.find((r) => r.op_id === 'test-op-1');
  const r2 = push.body.results?.find((r) => r.op_id === 'test-op-2');
  if (r1?.ok) ok('有效操作执行成功');
  else bad('有效操作失败了', JSON.stringify(r1));
  if (r2 && !r2.ok) ok(`无效操作被单独拒绝且不影响其他：${r2.error}`);
  else bad('无效操作未被拒绝');

  // 验证离线创建的东西真的进去了
  const check = await api('GET', '/items?q=' + encodeURIComponent('离线添加'));
  if (check.body.items?.some((i) => i.name === '离线添加的东西')) ok('离线创建已落库');
  else bad('离线创建未生效');

  section('11. 增量同步含完整信息');
  const sync = await api('GET', '/sync?since=0&limit=200');
  if (sync.body.items?.length > 0) {
    const sample = sync.body.items[0];
    const hasPath = typeof sample.path === 'string';
    const hasChain = Array.isArray(sample.place_chain);
    const hasLent = typeof sample.is_lent === 'boolean';
    if (hasPath && hasChain && hasLent) ok('同步数据含 path / place_chain / is_lent');
    else bad('同步数据字段不全', JSON.stringify({ hasPath, hasChain, hasLent }));
  } else bad('同步无数据');
  if (Array.isArray(sync.body.places)) ok('同步含 places');
  if (Array.isArray(sync.body.lends)) ok('同步含 lends');

  section('12. 权限：member 不能导出');
  // 直接改库造一个 member 不方便，这里用错误 token 验证鉴权生效
  const oldToken = TOKEN;
  TOKEN = 'invalid-token-xxx';
  const forbidden = await api('GET', '/export?format=csv');
  if (forbidden.status === 401) ok('无效 token 被拒绝');
  else bad(`鉴权失效，返回 ${forbidden.status}`);
  TOKEN = oldToken;

  console.log(`\n${'═'.repeat(46)}`);
  console.log(`结果：${pass} 通过 / ${fail} 失败`);
  console.log('═'.repeat(46));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('测试异常:', e);
  process.exit(1);
});
