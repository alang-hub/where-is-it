/**
 * 新增能力的端到端验证
 *
 * 覆盖这一轮改造的三件事：
 *   1. 记录 = 照片 + 名称 + 详细说明 + 位置，且 note 真的落到库里
 *   2. 每条记录带上传人；改昵称后显示跟着变
 *   3. AI 多轮对话接口（含「那个呢」这类追问、无命中时的明确提示）
 *
 * 用法：PORT=3210 node test/round2-e2e.mjs
 */
const BASE = `http://127.0.0.1:${process.env.PORT ?? 3210}`;
let TOKEN = '';
let pass = 0;
let fail = 0;
const failures = [];

const ok = (m) => {
  console.log(`  ✅ ${m}`);
  pass++;
};
const bad = (m, extra) => {
  console.log(`  ❌ ${m}${extra ? `\n     ${extra}` : ''}`);
  fail++;
  failures.push(m);
};
const section = (t) => console.log(`\n═══ ${t} ═══`);

async function api(method, path, body, form) {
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
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

/** 一张最小的合法 PNG（1x1），用来测换图 */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** 换一张不同内容的 PNG，避免被内容哈希去重成同一张 */
const PNG_1PX_B = Buffer.concat([PNG_1PX, Buffer.from([0])]);

function photoForm(buf, extra = {}) {
  const form = new FormData();
  form.append('photo', new Blob([buf], { type: 'image/png' }), 'x.png');
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return form;
}

async function main() {
  section('0. 准备账号与位置');
  const status = await api('GET', '/api/auth/status');
  if (status.body.initialized) {
    // 已初始化：用已有账号登录（换台机器跑也能过）
    const login = await api('POST', '/api/auth/login', { name: '管理员', pin: 'admin123456' });
    if (login.body.token) {
      TOKEN = login.body.token;
      ok('登录已有管理员');
    } else {
      bad('登录失败，且系统已初始化', JSON.stringify(login.body));
      return;
    }
  } else {
    const reg = await api('POST', '/api/auth/register', { name: '管理员', pin: 'admin123456' });
    if (reg.body.token) {
      TOKEN = reg.body.token;
      ok('首次注册成为管理员');
    } else {
      bad('注册失败', JSON.stringify(reg.body));
      return;
    }
  }

  const me = await api('GET', '/api/auth/me');
  const myName = me.body.user?.name;
  if (myName) ok(`当前账号：${myName}`);
  else bad('读不到当前账号', JSON.stringify(me.body));

  const tree = await api('GET', '/api/places');
  const home = tree.body.tree?.[0];
  if (!home) {
    bad('没有根位置', JSON.stringify(tree.body));
    return;
  }

  const mk = async (parent, name, kind) => {
    const r = await api('POST', '/api/places', { parent_id: parent, name, kind });
    return r.body.place?.id;
  };
  const room = await mk(home.id, `测试房间${Date.now() % 10000}`, 'room');
  const box = await mk(room, '抽屉A', 'container');
  if (room && box) ok('建好两层位置');
  else bad('建位置失败');

  section('1. 拍照入库：名称 + 详细说明 + 位置');

  const postItems = async (items, placeId, withPhoto) => {
    const form = new FormData();
    form.append('items', JSON.stringify(items));
    form.append('place_id', placeId);
    if (withPhoto) form.append('photo', new Blob([PNG_1PX], { type: 'image/png' }), 'a.png');
    return api('POST', '/api/items', null, form);
  };

  const created = await postItems(
    [
      {
        name: '白色65W充电头',
        category: '电源',
        note: '插头是折叠的，压在说明书下面',
        name_source: 'manual',
        category_source: 'manual',
      },
      {
        name: 'Type-C线',
        category: '线材',
        note: '一米长，黑色',
        name_source: 'manual',
        category_source: 'manual',
      },
    ],
    box,
    true,
  );

  if (created.status === 201 && created.body.items?.length === 2) {
    ok('一次入库两件，共用一张照片');
  } else {
    bad('入库失败', `${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);
    return;
  }

  const [head, cable] = created.body.items;
  if (head.note === '插头是折叠的，压在说明书下面') ok('详细说明被保存下来了（之前会丢）');
  else bad('详细说明丢了', `note=${JSON.stringify(head.note)}`);

  if (head.photo) ok('照片已挂到记录上');
  else bad('记录没有照片');

  if (head.creator_name === myName) ok(`上传人标注正确：${head.creator_name}`);
  else bad('上传人不对', `${head.creator_name} != ${myName}`);

  if (head.path?.includes('抽屉A')) ok(`位置路径完整：${head.path}`);
  else bad('位置路径不对', head.path);

  section('2. 详细说明参与检索');

  const byNote = await api('GET', `/api/items?q=${encodeURIComponent('折叠')}`);
  if (byNote.body.items?.some((i) => i.name === '白色65W充电头')) {
    ok('用说明里的词「折叠」能搜到');
  } else {
    bad('说明没进检索', JSON.stringify(byNote.body).slice(0, 200));
  }

  const byNote2 = await api('GET', `/api/items?q=${encodeURIComponent('一米长')}`);
  if (byNote2.body.items?.some((i) => i.name === 'Type-C线')) ok('用说明里的词「一米长」能搜到');
  else bad('第二条的说明没进检索');

  section('3. 修改信息 / 换照片 / 删除');

  const patched = await api('PATCH', `/api/items/${head.id}`, {
    name: '白色65W氮化镓充电头',
    note: '改过了：其实在抽屉最里侧',
  });
  if (patched.status === 200 && patched.body.item?.note === '改过了：其实在抽屉最里侧') {
    ok('改名和改说明都生效');
  } else {
    bad('修改失败', JSON.stringify(patched.body).slice(0, 200));
  }

  const newPhoto = await api('POST', `/api/items/${head.id}/photo`, null, photoForm(PNG_1PX_B));
  if (newPhoto.status === 200 && newPhoto.body.item?.photo) {
    ok(`换照片成功（photo=${newPhoto.body.item.photo}）`);
  } else {
    bad('换照片失败', `${newPhoto.status} ${JSON.stringify(newPhoto.body).slice(0, 200)}`);
  }

  const reload = await api('GET', `/api/items/${head.id}`);
  if (reload.body.item?.name === '白色65W氮化镓充电头') ok('详情读回的是改后的名字');
  else bad('详情没更新');

  section('4. 多人：改昵称后历史记录跟着变');

  const renamed = await api('PATCH', '/api/auth/me', { name: `测试人${Date.now() % 1000}` });
  if (renamed.status === 200 && renamed.body.user?.name) {
    ok(`昵称改成 ${renamed.body.user.name}`);
  } else {
    bad('改昵称失败', JSON.stringify(renamed.body));
  }

  const afterRename = await api('GET', `/api/items/${cable.id}`);
  if (afterRename.body.item?.creator_name === renamed.body.user?.name) {
    ok('旧记录的上传人名字自动更新（没有冗余存名字）');
  } else {
    bad('上传人没跟着变', `${afterRename.body.item?.creator_name} != ${renamed.body.user?.name}`);
  }

  // 改回去，别污染数据
  await api('PATCH', '/api/auth/me', { name: myName });

  section('5. AI 多轮对话');

  const chat1 = await api('POST', '/api/ai/chat', { q: '充电头在哪', history: [] });
  if (chat1.status === 200 && typeof chat1.body.answer === 'string' && chat1.body.answer.length > 0) {
    ok(`第一轮有回答：${chat1.body.answer.slice(0, 40)}`);
  } else {
    bad('对话接口没返回回答', JSON.stringify(chat1.body).slice(0, 200));
  }

  if (chat1.body.matched > 0) ok(`命中了 ${chat1.body.matched} 条记录`);
  else bad('没命中已知存在的记录');

  if (Array.isArray(chat1.body.items) && chat1.body.items.length > 0) {
    const it = chat1.body.items[0];
    if (it.name && it.path !== undefined && 'creator_name' in it) {
      ok('返回的记录带名字、位置、上传人（可以直接点进去）');
    } else {
      bad('记录字段不全', JSON.stringify(it).slice(0, 160));
    }
  }

  // 追问：带上一轮历史，且问句本身没有主语
  const chat2 = await api('POST', '/api/ai/chat', {
    q: '那个线呢',
    history: [
      { role: 'user', content: '充电头在哪' },
      { role: 'assistant', content: chat1.body.answer },
    ],
  });
  if (chat2.status === 200 && chat2.body.answer) {
    ok(`追问有回答：${chat2.body.answer.slice(0, 40)}`);
  } else {
    bad('追问失败', JSON.stringify(chat2.body).slice(0, 200));
  }

  // 问一个库里肯定没有的东西
  const miss = await api('POST', '/api/ai/chat', { q: '我的钻石项链在哪', history: [] });
  if (miss.status === 200 && miss.body.matched === 0) {
    ok('没找到时 matched=0');
    if (/没找到|不记得|没有/.test(miss.body.answer)) ok('并且明确说了没找到，没有编位置');
    else bad('没命中但回答含糊', miss.body.answer);
  } else {
    bad('无命中场景处理不对', JSON.stringify(miss.body).slice(0, 200));
  }

  // 空问题必须被拒
  const empty = await api('POST', '/api/ai/chat', { q: '   ' });
  if (empty.status === 400) ok('空问题返回 400');
  else bad('空问题没有被拒', String(empty.status));

  section('6. 清理');

  const del = await api('DELETE', `/api/items/${head.id}`);
  if (del.status === 200) ok('删除一条记录');
  else bad('删除失败', String(del.status));

  const listAfter = await api('GET', `/api/items?q=${encodeURIComponent('氮化镓')}`);
  if (!listAfter.body.items?.some((i) => i.id === head.id)) ok('删掉的不再出现在列表里');
  else bad('删掉的还在列表里');

  console.log(`\n${'─'.repeat(42)}`);
  console.log(`  通过 ${pass}　失败 ${fail}`);
  if (fail > 0) {
    console.log(`\n  失败项：`);
    for (const f of failures) console.log(`   · ${f}`);
  }
  console.log(`${'─'.repeat(42)}\n`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('脚本崩了：', e);
  process.exit(1);
});
