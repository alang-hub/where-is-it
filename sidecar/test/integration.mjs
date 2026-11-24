/**
 * 前后端联调验证
 *
 * 不重新写一套请求，而是模拟客户端 api.ts 里的每一个调用，
 * 逐个检查：接口是否存在、状态码是否 2xx、返回字段是否和客户端类型定义一致。
 *
 * 这一步能抓住"单测都过但前后端对不上"的问题。
 */

const BASE = `http://127.0.0.1:${process.env.PORT ?? 4001}/api`;
let TOKEN = '';
let pass = 0;
let fail = 0;
const failures = [];

const ok = (m) => {
  console.log(`  ✅ ${m}`);
  pass++;
};
const bad = (m, detail) => {
  console.log(`  ❌ ${m}${detail ? `\n       ${detail}` : ''}`);
  fail++;
  failures.push(m);
};

async function call(method, path, body, form) {
  const headers = {};
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { _raw: text };
  }
  return { status: res.status, body: json, headers: res.headers };
}

/** 检查对象必须包含某些字段（类型层面的契约） */
function hasFields(label, obj, fields) {
  if (!obj || typeof obj !== 'object') {
    bad(`${label} 不是对象`, JSON.stringify(obj)?.slice(0, 120));
    return;
  }
  const missing = fields.filter((f) => !(f in obj));
  if (missing.length) bad(`${label} 缺字段: ${missing.join(', ')}`);
  else ok(`${label} 字段完整`);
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
  console.log('\n═══ 1. 认证链路 ═══');
  // ensureAccount 返回的是登录/注册的响应体本身（不是 {status, body} 包装）
  const auth = await ensureAccount((p, b) => call('POST', p, b), '管理员', 'admin123456');
  if (auth.token) {
    TOKEN = auth.token;
    ok('login 返回 token');
    hasFields('login 响应', auth, ['token', 'user']);
    hasFields('login.user', auth.user, ['id', 'name', 'role']);
  } else {
    bad('login 失败', JSON.stringify(auth));
    return;
  }

  const me = await call('GET', '/auth/me');
  if (me.status === 200 && me.body.user) ok('me 可用');
  else bad('me 失败', `HTTP ${me.status}`);

  console.log('\n═══ 2. 位置 ═══');
  const tree = await call('GET', '/places');
  if (tree.status === 200 && Array.isArray(tree.body.tree)) {
    ok('places 返回 tree 数组');
    const root = tree.body.tree[0];
    hasFields('places.tree[0]', root, ['id', 'name', 'kind', 'children', 'item_count']);
    if (Array.isArray(root.children)) ok('tree 节点含 children 数组');
    else bad('tree 节点缺 children');
  } else bad('places 失败');

  const flat = await call('GET', '/places/flat');
  if (flat.status === 200 && Array.isArray(flat.body.places)) {
    ok('places/flat 返回数组');
    // 客户端 Item 详情页用到 photo，之前漏过这个字段
    hasFields('places/flat[0]', flat.body.places[0], ['id', 'parent_id', 'name', 'kind', 'photo', 'path']);
  } else bad('places/flat 失败');

  const home = tree.body.tree[0].id;
  const mkPlace = await call('POST', '/places', { parent_id: home, name: '联调室', kind: 'room' });
  if (mkPlace.status === 201 && mkPlace.body.place) {
    ok('创建位置成功');
    hasFields('创建位置响应.place', mkPlace.body.place, ['id', 'name', 'kind', 'parent_id']);
  } else bad('创建位置失败', `HTTP ${mkPlace.status} ${JSON.stringify(mkPlace.body)}`);
  const roomId = mkPlace.body.place.id;

  const box = await call('POST', '/places', { parent_id: roomId, name: '联调盒', kind: 'container' });
  const boxId = box.body.place.id;
  ok('创建嵌套位置成功');

  const getPlace = await call('GET', `/places/${boxId}`);
  if (getPlace.status === 200) {
    hasFields('GET /places/:id 响应', getPlace.body, ['place', 'chain']);
    if (Array.isArray(getPlace.body.chain) && getPlace.body.chain.length === 3) {
      ok('chain 返回完整路径 3 层');
    } else bad('chain 层数不对', JSON.stringify(getPlace.body.chain));
  } else bad('GET /places/:id 失败');

  const placeItems = await call('GET', `/places/${boxId}/items?descendants=1`);
  if (placeItems.status === 200 && Array.isArray(placeItems.body.items)) ok('places/:id/items 可用');
  else bad('places/:id/items 失败');

  const label = await call('GET', `/places/${boxId}/label`);
  if (label.status === 200) {
    hasFields('label 响应', label.body, ['place_id', 'name', 'path', 'payload', 'short_code', 'item_count']);
    // 客户端扫码依赖这个格式
    if (label.body.payload === `whereisit://place/${boxId}`) ok('label.payload 格式正确');
    else bad('label.payload 格式错', label.body.payload);
  } else bad('label 失败');

  const labels = await call('POST', '/places/labels', { place_ids: [boxId] });
  if (labels.status === 200 && Array.isArray(labels.body.labels)) ok('批量贴纸可用');
  else bad('批量贴纸失败');

  console.log('\n═══ 3. 物品 ═══');
  const create = await call('POST', '/items', {
    items: [
      { name: '联调测试物', category: '文件', name_source: 'manual', category_source: 'manual' },
    ],
    place_id: boxId,
  });
  if (create.status === 201 && Array.isArray(create.body.items)) {
    ok('创建物品成功');
    const it = create.body.items[0];
    // 客户端 Item 类型要求的全部字段
    hasFields('Item', it, [
      'id', 'name', 'category', 'note', 'photo', 'thumb',
      'path', 'place_id', 'place_chain', 'is_lent', 'lent_to',
      'last_type', 'last_at', 'name_source', 'ai_confidence', 'created_at',
      'deleted_at',
    ]);
  } else bad('创建物品失败', `HTTP ${create.status} ${JSON.stringify(create.body)}`);
  const itemId = create.body.items[0]?.id;

  const list = await call('GET', '/items?limit=10');
  if (list.status === 200) {
    hasFields('items 列表响应', list.body, ['items', 'next_cursor']);
    if (Array.isArray(list.body.items)) ok('items 数组正常');
  } else bad('items 列表失败');

  // 客户端会传 ?limit=abc 这种情况吗？验一下不炸
  const weird = await call('GET', '/items?limit=abc&q=');
  if (weird.status === 200) ok('异常 limit 不崩（返回 200）');
  else bad('异常 limit 崩了', `HTTP ${weird.status}`);

  const detail = await call('GET', `/items/${itemId}`);
  if (detail.status === 200) {
    hasFields('GET /items/:id 响应', detail.body, ['item', 'history']);
    if (Array.isArray(detail.body.history)) ok('history 是数组');
  } else bad('物品详情失败');

  const hist = await call('GET', `/items/${itemId}/history`);
  if (hist.status === 200) {
    hasFields('history 响应', hist.body, ['history', 'item']);
    hasFields('history.item', hist.body.item, ['discarded', 'deleted', 'path']);
  } else bad('history 失败');

  const patch = await call('PATCH', `/items/${itemId}`, { name: '改名后的联调物' });
  if (patch.status === 200 && patch.body.item?.name === '改名后的联调物') ok('PATCH 改名生效');
  else bad('PATCH 失败', `HTTP ${patch.status}`);

  console.log('\n═══ 4. 事件与借出 ═══');
  const move = await call('POST', `/items/${itemId}/move`, { to_place_id: roomId });
  if (move.status === 200) ok('移动可用');
  else bad('移动失败', `HTTP ${move.status}`);

  const lend = await call('POST', `/items/${itemId}/event`, { type: 'lend', to_person: '联调员' });
  if (lend.status === 200) ok('借出可用');
  else bad('借出失败', `HTTP ${lend.status} ${JSON.stringify(lend.body)}`);

  const lends = await call('GET', '/lends/open');
  if (lends.status === 200 && Array.isArray(lends.body.lends)) {
    ok('借出清单可用');
    if (lends.body.lends.length > 0) {
      hasFields('lend 项', lends.body.lends[0], [
        'lend_id', 'item_id', 'item_name', 'to_person', 'out_at', 'due_at', 'days_out', 'overdue',
      ]);
    }
  } else bad('借出清单失败');

  const ret = await call('POST', `/items/${itemId}/event`, { type: 'return' });
  if (ret.status === 200) ok('归还可用');
  else bad('归还失败');

  console.log('\n═══ 5. AI（无 key 降级路径）═══');
  const fd = new FormData();
  // 真实 PNG，避免被 magic bytes 校验挡掉
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001',
    'hex',
  );
  fd.append('photo', new Blob([png], { type: 'image/png' }), 'a.png');
  const rec = await call('POST', '/ai/recognize', undefined, fd);
  if (rec.status === 200) {
    hasFields('recognize 响应', rec.body, ['available', 'items']);
    if (rec.body.available === false && Array.isArray(rec.body.items)) {
      ok('无 key 时 available=false 且 items 为空数组（客户端据此走手填）');
    }
  } else bad('recognize 失败', `HTTP ${rec.status}`);

  const ask = await call('POST', '/ai/ask', { q: '联调物在哪' });
  if (ask.status === 200) {
    hasFields('ask 响应', ask.body, ['answer', 'items', 'suggestions', 'degraded']);
    if (ask.body.degraded === true) ok('无 key 时降级标记正确');
  } else bad('ask 失败', `HTTP ${ask.status}`);

  const stats = await call('GET', '/ai/stats');
  if (stats.status === 200) ok('ai/stats 可用');
  else bad('ai/stats 失败', `HTTP ${stats.status}`);

  const insights = await call('GET', '/ai/insights');
  if (insights.status === 200) {
    hasFields('insights 响应', insights.body, [
      'total_items', 'ai_assisted', 'ai_accepted', 'ai_edited',
      'acceptance_rate', 'corrections', 'category_confusion',
    ]);
  } else bad('ai/insights 失败', `HTTP ${insights.status}`);

  console.log('\n═══ 6. 同步 ═══');
  const sync = await call('GET', '/sync?since=0&limit=200');
  if (sync.status === 200) {
    hasFields('sync 响应', sync.body, ['cursor', 'has_more', 'server_time', 'changes', 'items', 'places', 'lends']);
  } else bad('sync 失败');

  const push = await call('POST', '/sync/push', {
    ops: [
      {
        op_id: `联调-${Date.now()}`,
        kind: 'create_item',
        at: Date.now(),
        payload: { name: '离线补发的物品', category: '其他', place_id: boxId },
      },
    ],
  });
  if (push.status === 200) {
    hasFields('push 响应', push.body, ['results', 'cursor']);
    if (push.body.results?.[0]?.ok) ok('离线推送成功执行');
    else bad('离线推送执行失败', JSON.stringify(push.body.results));
  } else bad('sync/push 失败', `HTTP ${push.status}`);

  // AI 字段必须原样落库。
  // 之前离线补发只搬了 name_source，category_source / ai_confidence / ai_raw
  // 全丢，导致离线录入的识别结果被当成人工填写：
  // AI 准确率统计失真，「AI 识别后又改过」也判断不出来。
  {
    const opId = `联调-ai字段-${Date.now()}`;
    const raw = JSON.stringify({ name: 'AI 原话', category: '电源' });
    const p2 = await call('POST', '/sync/push', {
      ops: [
        {
          op_id: opId,
          kind: 'create_item',
          at: Date.now(),
          payload: {
            name: '白色65W充电头',
            category: '电源',
            place_id: boxId,
            name_source: 'ai_edited',
            category_source: 'ai_edited',
            ai_confidence: 0.83,
            ai_raw: raw,
          },
        },
      ],
    });
    const itemId = p2.body?.results?.[0]?.item?.id;
    if (!itemId) {
      bad('离线补发 AI 字段：没有返回 item');
    } else {
      const detail = await call('GET', `/items/${itemId}`);
      const it = detail.body?.item ?? {};
      const checks = [
        ['name_source', it.name_source, 'ai_edited'],
        ['category_source', it.category_source, 'ai_edited'],
        ['ai_confidence', it.ai_confidence, 0.83],
        ['ai_raw', it.ai_raw, raw],
      ];
      const wrong = checks.filter(([, got, want]) => got !== want);
      if (wrong.length === 0) ok('离线补发保留全部 AI 字段');
      else bad('离线补发丢失 AI 字段', wrong.map(([k, g]) => `${k}=${g}`).join(', '));
    }
  }

  console.log('\n═══ 7. 统计 / 超期 / 导出 / 建议 ═══');
  const st = await call('GET', '/stats');
  if (st.status === 200) {
    hasFields('stats 响应', st.body, ['items', 'places', 'open_lends', 'lost']);
  } else bad('stats 失败');

  const stale = await call('GET', '/stale-items?days=365');
  if (stale.status === 200 && Array.isArray(stale.body.items)) ok('stale-items 可用');
  else bad('stale-items 失败');

  const sug = await call('GET', `/suggest?q=${encodeURIComponent('联调')}`);
  if (sug.status === 200) {
    hasFields('suggest 响应', sug.body, ['items', 'categories', 'places']);
  } else bad('suggest 失败');

  const exp = await call('GET', '/export?format=json');
  if (exp.status === 200) {
    hasFields('export 响应', exp.body, ['exported_at', 'count', 'items']);
  } else bad('export 失败', `HTTP ${exp.status}`);

  console.log('\n═══ 8. 收尾接口 ═══');
  const delItem = await call('DELETE', `/items/${itemId}`);
  if (delItem.status === 200) ok('删除物品可用');
  else bad('删除物品失败');

  const restore = await call('POST', `/items/${itemId}/restore`);
  if (restore.status === 200) ok('恢复物品可用');
  else bad('恢复物品失败');

  const delPlace = await call('DELETE', `/places/${boxId}`);
  if (delPlace.status === 400) ok('删除非空位置被正确拒绝');
  else bad(`删除非空位置返回 ${delPlace.status}（应 400）`);

  // 原密码错时必须 401。
  // 注意新密码要是合法的（>=6 位），否则会先被长度校验拦成 400，
  // 那样测到的就不是「原密码校验」这件事了。
  const changePin = await call('POST', '/auth/change-pin', { old_pin: 'wrongwrong', new_pin: 'newpass5678' });
  if (changePin.status === 401) ok('改密码需验证原密码');
  else bad(`改密码未校验原密码，返回 ${changePin.status} ${JSON.stringify(changePin.body)}`);

  // 新密码太短要被拒（和注册保持同一条规则）
  const tooShort = await call('POST', '/auth/change-pin', { old_pin: 'admin123456', new_pin: '123' });
  if (tooShort.status === 400) ok('新密码不足 6 位被拒');
  else bad(`短密码没被拒，返回 ${tooShort.status}`);

  const logoutAll = await call('POST', '/auth/logout-all');
  // 会把当前 token 之外的全清掉，当前 token 仍可用
  if (logoutAll.status === 200) ok('logout-all 可用');
  else bad('logout-all 失败');

  const stillMe = await call('GET', '/auth/me');
  if (stillMe.status === 200) ok('logout-all 后当前设备仍可用');
  else bad('logout-all 误杀了当前会话');

  console.log(`\n${'═'.repeat(50)}`);
  console.log(`联调结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) {
    console.log('\n失败项：');
    failures.forEach((f) => console.log('  -', f));
  }
  console.log('═'.repeat(50));
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('联调异常:', e);
  process.exit(1);
});
