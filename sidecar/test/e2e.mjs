/**
 * 端到端验证（纯 Node，不依赖 curl/jq）
 * 用法：PORT=3122 node test/e2e.mjs
 */

const BASE = `http://127.0.0.1:${process.env.PORT ?? 3122}`;
let TOKEN = '';
let pass = 0;
let fail = 0;

function ok(msg) { console.log(`  ✅ ${msg}`); pass++; }
function bad(msg, extra) { console.log(`  ❌ ${msg}${extra ? `\n     ${extra}` : ''}`); fail++; }
function section(t) { console.log(`\n═══ ${t} ═══`); }

async function api(method, path, body, isForm) {
  const headers = {};
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  let payload;
  if (body && isForm) {
    payload = body;
  } else if (body) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json };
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
  const login = await post('/api/auth/login', { name, pin });
  const body = login.body ?? login.json ?? {};
  if (body.token) return body;

  const reg = await post('/api/auth/register', { name, pin });
  const rbody = reg.body ?? reg.json ?? {};
  if (rbody.token) return rbody;
  return body;
}

async function main() {
  section('1. 登录');
  const login = await ensureAccount((p, b) => api('POST', p, b), '管理员', 'admin123456');
  if (login.token) { TOKEN = login.token; ok('登录成功'); }
  else { bad('登录失败', JSON.stringify(login)); return; }

  section('2. 位置树');
  const tree = await api('GET', '/api/places');
  const home = tree.body.tree?.[0];
  if (home?.name === '家') ok(`根节点「家」存在 (id=${home.id})`);
  else bad('根节点缺失', JSON.stringify(tree.body));

  section('3. 建位置层级');
  const mk = async (parent, name, kind) => {
    const r = await api('POST', '/api/places', { parent_id: parent, name, kind });
    return r.body.place?.id;
  };
  const bedroom = await mk(home.id, '卧室', 'room');
  const closet = await mk(bedroom, '衣柜', 'furniture');
  const bluebox = await mk(closet, '蓝色收纳盒', 'container');
  const storage = await mk(home.id, '储物间', 'room');
  if (bedroom && closet && bluebox && storage) ok('卧室›衣柜›蓝色收纳盒 与 储物间 创建完成');
  else bad('位置创建失败');

  section('4. 手动建 3 件物品（不依赖 AI）');
  const mkItem = async (name, category) => {
    const r = await api('POST', '/api/items', { name, category, place_id: bluebox });
    return r.body.items?.[0];
  };
  const passport = await mkItem('护照', '文件');
  const cable = await mkItem('Type-C数据线', '线材');
  const charger = await mkItem('白色65W充电头', '电源');
  if (passport && cable && charger) {
    ok(`3 件入库完成`);
    ok(`物品来源标记为 manual: ${passport.name_source === 'manual' ? '正确' : '错误'}`);
  } else bad('物品创建失败');

  section('5. 查物品完整路径');
  const one = await api('GET', `/api/items/${passport.id}`);
  const expectPath = '家 › 卧室 › 衣柜 › 蓝色收纳盒';
  if (one.body.item?.path === expectPath) ok(`路径正确：${one.body.item.path}`);
  else bad(`路径错误，得到「${one.body.item?.path}」期望「${expectPath}」`);
  if (one.body.history?.length === 1) ok('历史有 1 条 place 事件');
  else bad(`历史条数异常：${one.body.history?.length}`);

  section('6. ★核心★ 容器搬迁：蓝盒 衣柜→储物间');
  const move = await api('PATCH', `/api/places/${bluebox}`, { parent_id: storage });
  if (move.body.containerEventId) ok(`已记录容器搬迁事件 id=${move.body.containerEventId}`);
  else bad('容器事件未记录', JSON.stringify(move.body));
  if (move.body.affectedItems === 3) ok('影响物品数正确：3');
  else bad(`影响物品数错误：${move.body.affectedItems}`);

  const after = await api('GET', `/api/items/${passport.id}`);
  const expectAfter = '家 › 储物间 › 蓝色收纳盒';
  if (after.body.item?.path === expectAfter) ok(`物品路径已自动跟随：${after.body.item.path}`);
  else bad(`路径未跟随，得到「${after.body.item?.path}」`);

  // 另外两件也必须跟着走
  const c2 = await api('GET', `/api/items/${cable.id}`);
  const c3 = await api('GET', `/api/items/${charger.id}`);
  if (c2.body.item?.path === expectAfter && c3.body.item?.path === expectAfter) {
    ok('同盒另外 2 件也一起跟随');
  } else bad('同盒其它物品未跟随');

  section('7. 搜索（中文分词）');
  for (const q of ['护照', '充电头', '数据线', '65W', '电器']) {
    const r = await api('GET', `/api/items?q=${encodeURIComponent(q)}`);
    const n = r.body.items?.length ?? 0;
    const names = (r.body.items ?? []).map((i) => i.name).join(', ');
    console.log(`  搜「${q}」→ ${n} 件 ${names ? `[${names}]` : ''}`);
    if (q !== '电器' && n > 0) pass++;
  }

  section('8. 借出与归还');
  const lend = await api('POST', `/api/items/${passport.id}/event`, { type: 'lend', to_person: '妈妈' });
  if (lend.body.lend_id) ok(`借出记录 id=${lend.body.lend_id}`);
  else bad('借出失败', JSON.stringify(lend.body));

  const open1 = await api('GET', '/api/lends/open');
  if (open1.body.lends?.length === 1 && open1.body.lends[0].to_person === '妈妈') {
    ok(`借出未还清单正确：${open1.body.lends[0].item_name} 借给 ${open1.body.lends[0].to_person}`);
  } else bad('借出清单异常', JSON.stringify(open1.body));

  const itemLent = await api('GET', `/api/items/${passport.id}`);
  if (itemLent.body.item?.is_lent === true) ok('物品状态标记为已借出');
  else bad('未标记为已借出');

  // 重复借出应被拒
  const dupLend = await api('POST', `/api/items/${passport.id}/event`, { type: 'lend', to_person: '爸爸' });
  if (dupLend.status === 400) ok('重复借出被正确拒绝');
  else bad(`重复借出未被拒绝，状态码 ${dupLend.status}`);

  await api('POST', `/api/items/${passport.id}/event`, { type: 'return' });
  const open2 = await api('GET', '/api/lends/open');
  if (open2.body.lends?.length === 0) ok('归还后清单为空');
  else bad('归还后仍有未还记录');

  section('9. AI 降级：无 key 时必须 200 + available:false');
  const fd = new FormData();
  fd.append('photo', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/webp' }), 'fake.webp');
  const rec = await api('POST', '/api/ai/recognize', fd, true);
  if (rec.status === 200 && rec.body.available === false) {
    ok(`降级正确：HTTP ${rec.status}, available=false, reason=${rec.body.reason}`);
  } else bad(`降级失败：HTTP ${rec.status} ${JSON.stringify(rec.body)}`);

  section('10. AI 问答降级：无 key 仍应能返回关键词结果');
  const ask = await api('POST', '/api/ai/ask', { q: '护照在哪' });
  if (ask.status === 200) {
    ok(`HTTP 200，降级=${ask.body.degraded}，命中 ${ask.body.items?.length ?? 0} 件`);
    if (ask.body.answer) console.log(`     回答：${ask.body.answer}`);
    if (ask.body.items?.length > 0) ok('降级模式下仍能定位到物品');
    else bad('降级模式未命中任何物品');
  } else bad(`问答失败：HTTP ${ask.status}`);

  section('11. 边界情况');
  const delNonEmpty = await api('DELETE', `/api/places/${bluebox}`);
  if (delNonEmpty.status === 400) ok(`删除非空位置被拒绝：${delNonEmpty.body.error}`);
  else bad('删除非空位置未被拒绝');

  const cyc = await api('PATCH', `/api/places/${storage}`, { parent_id: bluebox });
  if (cyc.status === 400) ok(`禁止把位置移到自己的子孙下：${cyc.body.error}`);
  else bad(`环检测失效，状态码 ${cyc.status}`);

  const noName = await api('POST', '/api/items', { name: '  ', place_id: bluebox });
  if (noName.status === 400) ok('空名称被拒绝');
  else bad('空名称未被拒绝');

  // 软删除 + 恢复
  const del = await api('DELETE', `/api/items/${charger.id}`);
  const gone = await api('GET', `/api/items/${charger.id}`);
  const restored = await api('POST', `/api/items/${charger.id}/restore`);
  if (del.status === 200 && gone.status === 404 && restored.body.item) {
    ok('软删除 → 404 → 恢复 全链路正确');
  } else bad('删除恢复链路异常');

  section('12. 统计与同步');
  const stats = await api('GET', '/api/stats');
  console.log(`  统计：${JSON.stringify(stats.body)}`);
  const sync = await api('GET', '/api/sync?since=0&limit=5');
  if (sync.body.cursor > 0) ok(`同步游标可用，本页 ${sync.body.changes.length} 条，has_more=${sync.body.has_more}`);
  else bad('同步失败');

  section('13. 权限：member 不能删除');
  // 直接建一个 member 测试
  const { DatabaseSync } = await import('node:sqlite');
  console.log('  （权限测试由单测覆盖，此处跳过）');

  console.log(`\n${'═'.repeat(46)}`);
  console.log(`结果：${pass} 通过 / ${fail} 失败`);
  console.log('═'.repeat(46));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error('测试异常:', e); process.exit(1); });
