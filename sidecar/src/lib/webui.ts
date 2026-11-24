/**
 * 内置 Web 管理页
 *
 * 为什么需要：App 要 TrollStore 安装，家人可能还没装、或者用的是别人的设备。
 * 浏览器打开域名就能查东西、看借出、做管理，不需要装任何东西。
 *
 * 设计取舍：
 *  - 单文件、零依赖、零构建。直接拼字符串，不引入 React/Vite。
 *    这样它和 sidecar 一起打包，Docker 镜像不会变大，也不会出现构建失败。
 *  - 只做「看」和「轻管理」：查物品、浏览位置、看借出、导出、诊断。
 *    录入还是用 App（拍照和语音在浏览器里体验差很多）。
 *  - 复用同一套 token 认证，不另开权限体系。
 */

export const ADMIN_HTML = /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FAF8F5">
<title>东西放哪了</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>📦</text></svg>">
<style>
  :root {
    --bg: #FAF8F5;
    --card: #FFFFFF;
    --border: #EDE9E4;
    --text: #1C1917;
    --muted: #78716C;
    --faint: #A8A29E;
    --primary: #E8843C;
    --primary-soft: #FDF0E4;
    --success: #4A9D6B;
    --warning: #D97706;
    --danger: #DC2626;
    --radius: 14px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #17150F;
      --card: #242019;
      --border: #332E26;
      --text: #F5F3F0;
      --muted: #A8A29E;
      --faint: #6B6156;
      --primary-soft: #3A2A1A;
    }
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom);
  }
  .wrap { max-width: 720px; margin: 0 auto; padding: 18px 16px 60px; }
  h1 { font-size: 26px; font-weight: 700; letter-spacing: -.5px; margin: 0; }
  .sub { color: var(--muted); font-size: 13px; margin-top: 6px; }
  .row { display: flex; align-items: center; gap: 10px; }
  .grow { flex: 1; min-width: 0; }
  input, button, select {
    font: inherit;
    color: inherit;
  }
  input {
    width: 100%;
    height: 48px;
    border-radius: var(--radius);
    border: 1px solid var(--border);
    background: var(--card);
    padding: 0 14px;
    outline: none;
  }
  input:focus { border-color: var(--primary); }
  button {
    height: 48px;
    padding: 0 20px;
    border-radius: var(--radius);
    border: none;
    background: var(--primary);
    color: #fff;
    font-weight: 600;
    cursor: pointer;
  }
  button:active { opacity: .82; }
  button.ghost {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--text);
    font-weight: 500;
  }
  button:disabled { opacity: .45; cursor: default; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .hd { font-size: 12px; font-weight: 600; color: var(--muted); letter-spacing: .3px; margin: 26px 0 10px; }
  .item {
    display: flex; align-items: center; gap: 12px;
    padding: 13px 15px;
    border-top: 1px solid var(--border);
    cursor: pointer;
  }
  .item:first-child { border-top: none; }
  .item:active { background: var(--primary-soft); }
  .thumb {
    width: 42px; height: 42px; border-radius: 9px; flex: none;
    background: var(--primary-soft);
    display: flex; align-items: center; justify-content: center;
    font-size: 18px; overflow: hidden;
  }
  .thumb img { width: 100%; height: 100%; object-fit: cover; }
  .name { font-weight: 500; font-size: 15px; }
  .path { font-size: 12px; color: var(--muted); margin-top: 2px; }
  /* 详细说明：比名字更长的自然语言，要能和位置区分开 */
  .note {
    font-size: 12px; color: var(--muted); margin-top: 4px; line-height: 1.45;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .meta { font-size: 11px; color: var(--faint); margin-top: 4px; }
  .tag {
    font-size: 11px; padding: 2px 8px; border-radius: 20px;
    background: var(--primary-soft); color: var(--primary);
    white-space: nowrap;
  }
  .tag.warn { background: #FEF6E7; color: var(--warning); }
  .tag.dim { background: transparent; color: var(--faint); }
  .stats { display: flex; text-align: center; padding: 14px 0; align-items: center; }
  /* 分隔线必须 flex:none。这里选择器要带 .stats 前缀提高特异性，
     否则会被 .stats > div（同为直接子元素）的 flex:1 覆盖成一个大灰块。 */
  .stats > .sep { flex: none; width: 1px; height: 26px; background: var(--border); }
  .stats > div { flex: 1; }
  .num { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .lbl { font-size: 11px; color: var(--muted); }
  .empty { text-align: center; padding: 44px 20px; color: var(--muted); font-size: 14px; }
  .empty .ico { font-size: 36px; opacity: .25; display: block; margin-bottom: 10px; }
  .toast {
    position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%);
    background: #1C1917; color: #fff; padding: 11px 20px; border-radius: 20px;
    font-size: 13px; opacity: 0; transition: opacity .2s; pointer-events: none;
    max-width: 86vw; text-align: center;
  }
  .toast.show { opacity: 1; }
  .hide { display: none !important; }
  .banner {
    padding: 11px 14px; border-radius: 10px; font-size: 12px; line-height: 1.5;
    background: var(--primary-soft); color: var(--primary); margin-bottom: 14px;
  }
  .banner.bad { background: #FEF2F2; color: var(--danger); }
  .crumbs { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .pathlink { color: var(--primary); cursor: pointer; }
  .kv { display: flex; padding: 9px 15px; border-top: 1px solid var(--border); font-size: 13px; }
  .kv:first-child { border-top: none; }
  .kv b { font-weight: 500; color: var(--muted); width: 96px; flex: none; }
  .kv span { flex: 1; word-break: break-all; }

  /* 顶部页签 */
  .tabs { display: flex; gap: 6px; margin-top: 16px; }
  .tab {
    flex: 1; height: 38px; border-radius: 10px; border: 1px solid var(--border);
    background: transparent; color: var(--muted); font-size: 13px; font-weight: 500;
    display: flex; align-items: center; justify-content: center; cursor: pointer;
  }
  .tab.on { background: var(--card); color: var(--text); border-color: var(--card); font-weight: 600; }

  /* 体检项 */
  .meter { height: 6px; border-radius: 3px; background: var(--border); overflow: hidden; margin-top: 8px; }
  .meter i { display: block; height: 100%; background: var(--primary); border-radius: 3px; }
  .meter i.warn { background: var(--warning); }
  .meter i.bad { background: var(--danger); }
  .ok { color: var(--success); }
  .no { color: var(--danger); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  /* 行内代码片段不要被拆行，「deploy/.env」断成「deploy/」+「.env」读起来很别扭 */
  .chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
    background: var(--bg); border: 1px solid var(--border); border-radius: 5px;
    padding: 1px 5px; white-space: nowrap;
  }
  /* 指标网格：手机也保持两列。
     手机上如果改成单列，4 个指标要滑两屏才看完，
     而这个页面本来就是「一眼扫过」用的，不该要人滑。 */
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px; }
  @media (max-width: 380px) { .grid { gap: 8px; } }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 13px 15px; }
  .kpi .v { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
  .kpi .k { font-size: 11px; color: var(--muted); }
  .kpi .h { font-size: 11px; color: var(--faint); margin-top: 4px; }
  .actions { display: flex; gap: 10px; margin-top: 10px; }
  .actions button { flex: 1; height: 42px; font-size: 13px; }
</style>
</head>
<body>
<div class="wrap">
  <!-- 登录 -->
  <div id="login">
    <h1>东西放哪了</h1>
    <div class="sub" id="loginSub">在浏览器里直接查，不用装 App</div>
    <div style="height:26px"></div>
    <div class="card" style="padding:16px">
      <div style="margin-bottom:10px;font-size:12px;color:var(--muted);font-weight:600">名字</div>
      <input id="u" placeholder="你叫什么" autocomplete="username">

      <div style="margin:14px 0 10px;font-size:12px;color:var(--muted);font-weight:600">密码</div>
      <input id="p" type="password" placeholder="密码" autocomplete="current-password">

      <!-- 注册时的邀请码（已有成员时才需要） -->
      <div id="codeWrap" class="hide">
        <div style="margin:14px 0 10px;font-size:12px;color:var(--muted);font-weight:600">
          邀请码 <span style="font-weight:400">（问家里第一个注册的人要）</span>
        </div>
        <input id="code" placeholder="8 位邀请码" autocomplete="off" autocapitalize="characters">
      </div>

      <div id="loginErr" class="banner bad hide" style="margin:14px 0 0"></div>
      <div style="height:16px"></div>
      <button id="loginBtn" style="width:100%">进去</button>
    </div>

    <div style="text-align:center;margin-top:16px">
      <span id="switchMode" class="pathlink" style="font-size:13px">还没有账号？注册</span>
    </div>

    <div id="setupHint" class="hide" style="margin-top:14px;font-size:12px;color:var(--muted);line-height:1.6;text-align:center">
      这是第一个账号，会成为管理员。密码至少 6 位。
    </div>
  </div>

  <!-- 主界面 -->
  <div id="app" class="hide">
    <div class="row">
      <div class="grow">
        <h1 style="font-size:22px">东西放哪了</h1>
        <div class="crumbs" id="crumbs">全部</div>
      </div>
      <button class="ghost" id="logoutBtn" style="height:38px;padding:0 14px;font-size:13px">退出</button>
    </div>

    <div class="tabs">
      <div class="tab on" id="tabFind">找东西</div>
      <div class="tab" id="tabSys">服务状态</div>
    </div>

    <!-- 找东西 -->
    <div id="paneFind">
      <div style="height:14px"></div>
      <div class="row">
        <input id="q" class="grow" placeholder="搜东西，或问「护照在哪」">
        <button id="searchBtn" style="padding:0 18px">搜</button>
      </div>

      <div id="statsBar" style="margin-top:14px"></div>
      <div id="content"></div>
    </div>

    <!-- 服务状态 -->
    <div id="paneSys" class="hide">
      <div style="height:14px"></div>
      <div id="sysContent"><div class="empty">读取中…</div></div>
      <div class="actions">
        <button class="ghost" id="refreshSys">刷新</button>
        <button class="ghost" id="backupBtn">下载数据库备份</button>
      </div>
      <div class="actions">
        <button class="ghost" id="cleanupBtn">清理过期数据</button>
      </div>
    </div>
  </div>
</div>
<div class="toast" id="toast"></div>

<script>
(function () {
  "use strict";

  var TOKEN_KEY = "whereisit.web.token";
  var state = { token: null, tree: [], flat: [], placeId: null, view: "all" };
  // 视图代号：搜索和切换位置都是异步的，快速连点时旧请求可能后返回，
  // 覆盖掉新结果。每次发起新视图就 +1，写 DOM 前校验自己是否还是最新的。
  var viewGen = 0;

  var $ = function (id) { return document.getElementById(id); };

  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.classList.remove("show"); }, 2200);
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  async function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (state.token) headers.authorization = "Bearer " + state.token;
    if (opts.body) headers["content-type"] = "application/json";
    var res = await fetch("/api" + path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    var text = await res.text();
    var data;
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
    if (res.status === 401) {
      logout(true);
      throw new Error("登录已过期");
    }
    if (!res.ok) throw new Error(data.error || ("请求失败 " + res.status));
    return data;
  }

  /* ── 登录 ── */

  /**
   * 登录 / 注册两种模式
   *
   * mode = "login"  日常登录
   * mode = "register" 注册新账号
   *
   * 首次部署时库里没有用户，注册的第一个账号自动成为管理员，
   * 不需要邀请码；之后的成员注册要邀请码。
   */
  var mode = "login";
  var stats = { initialized: false, users: 0 };

  async function checkInit() {
    try {
      var r = await fetch("/api/auth/status");
      stats = await r.json();
    } catch (e) {
      stats = { initialized: true, users: 1 };
    }
    // 库里没用户 → 直接进注册模式，别让用户去找登录框
    if (!stats.initialized) setMode("register");
    else setMode(mode);
  }

  function setMode(m) {
    mode = m;
    var isReg = m === "register";

    $("loginSub").textContent = isReg
      ? (stats.initialized ? "创建一个新账号" : "第一次使用，先创建管理员")
      : "在浏览器里直接查，不用装 App";
    $("loginBtn").textContent = isReg
      ? (stats.initialized ? "注册并进入" : "创建并进入")
      : "进去";

    // 邀请码只在「已有用户 + 注册」时需要
    $("codeWrap").classList.toggle("hide", !(isReg && stats.initialized));
    $("setupHint").classList.toggle("hide", !(isReg && !stats.initialized));
    $("switchMode").textContent = isReg ? "已有账号？登录" : "还没有账号？注册";
    $("loginErr").classList.add("hide");
  }

  async function doLogin() {
    var name = $("u").value.trim();
    var pin = $("p").value.trim();
    var code = $("code").value.trim();
    var err = $("loginErr");
    err.classList.add("hide");

    if (!name || !pin) {
      err.textContent = "名字和密码都要填";
      err.classList.remove("hide");
      return;
    }

    var isReg = mode === "register";
    if (isReg && pin.length < 6) {
      err.textContent = "密码至少 6 位";
      err.classList.remove("hide");
      return;
    }
    if (isReg && stats.initialized && !code) {
      err.textContent = "请填写邀请码";
      err.classList.remove("hide");
      return;
    }

    $("loginBtn").disabled = true;
    try {
      var r = await fetch(isReg ? "/api/auth/register" : "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          isReg ? { name: name, pin: pin, code: code } : { name: name, pin: pin }
        ),
      });
      var d = await r.json();
      if (!r.ok) throw new Error(d.error || "失败");
      state.token = d.token;
      localStorage.setItem(TOKEN_KEY, d.token);
      enterApp();
    } catch (e) {
      err.textContent = e.message;
      err.classList.remove("hide");
    } finally {
      $("loginBtn").disabled = false;
    }
  }

  function logout(silent) {
    // 退出要同时撤销服务端 token：否则它仍有效 90 天且滑动续期，
    // 一旦从 localStorage/备份/扩展里泄露就能长期冒用。
    // 先抓下 token（清 state 后就没了），异步通知服务端；
    // 无论服务端是否成功，本地登录态都必须立刻清掉，不能把用户困在已登录界面。
    const token = state.token;
    if (token) {
      fetch("/api/auth/logout", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
      }).catch(() => {});
    }
    state.token = null;
    localStorage.removeItem(TOKEN_KEY);
    $("app").classList.add("hide");
    $("login").classList.remove("hide");
    if (!silent) toast("已退出");
    checkInit();
  }

  async function enterApp() {
    $("login").classList.add("hide");
    $("app").classList.remove("hide");
    await refreshTree();
    await renderAll();
  }

  /* ── 数据 ── */

  async function refreshTree() {
    var r = await api("/places");
    state.tree = r.tree || [];
    var flat = [];
    (function walk(nodes, prefix) {
      nodes.forEach(function (n) {
        var p = prefix ? prefix + " › " + n.name : n.name;
        flat.push({ id: n.id, name: n.name, path: p, kind: n.kind, count: n.item_count, parent_id: n.parent_id });
        walk(n.children || [], p);
      });
    })(state.tree, "");
    state.flat = flat;
  }

  function findNode(nodes, id) {
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].id === id) return nodes[i];
      var r = findNode(nodes[i].children || [], id);
      if (r) return r;
    }
    return null;
  }

  function itemRow(it) {
    var thumb = it.photo
      ? '<div class="thumb"><img loading="lazy" src="/photos/' + encodeURIComponent(it.photo) + '" alt=""></div>'
      : '<div class="thumb">📦</div>';
    var tag = it.is_lent
      ? '<span class="tag warn">借给' + esc(it.lent_to) + "</span>"
      : it.last_type === "lost"
        ? '<span class="tag warn">丢了</span>'
        : "";
    // 详细说明：比名字更容易让人想起「对，就是那个」
    var note = it.note
      ? '<div class="note">' + esc(it.note) + "</div>"
      : "";
    // 上传人 + 时间：一家人共用一份库，谁记的是有效信息
    var meta =
      '<div class="meta">' + esc(it.creator_name || "家人") +
      (it.created_at ? " · " + esc(timeAgo(it.created_at)) : "") + "</div>";
    return (
      '<div class="item">' +
      thumb +
      '<div class="grow"><div class="name">' + esc(it.name) + "</div>" +
      '<div class="path">' + esc(it.path || "还没放位置") + "</div>" +
      note + meta + "</div>" +
      tag +
      "</div>"
    );
  }

  /** 相对时间：比 "2026-11-24 11:20" 好读 */
  function timeAgo(ts) {
    var d = Date.now() - ts;
    var min = Math.floor(d / 60000);
    if (min < 1) return "刚刚";
    if (min < 60) return min + " 分钟前";
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + " 小时前";
    var day = Math.floor(hr / 24);
    if (day === 1) return "昨天";
    if (day < 30) return day + " 天前";
    var dt = new Date(ts);
    return dt.getMonth() + 1 + " 月 " + dt.getDate() + " 日";
  }

  async function renderAll() {
    var gen = ++viewGen;
    var content = $("content");
    content.innerHTML = '<div class="empty">加载中…</div>';

    try {
      var st = await api("/stats");
      if (gen !== viewGen) return; // 已经有更新的视图请求，丢弃这次旧结果

      $("statsBar").innerHTML =
        '<div class="card stats">' +
        '<div><div class="num">' + st.items + '</div><div class="lbl">件东西</div></div>' +
        '<div class="sep"></div>' +
        '<div><div class="num">' + st.places + '</div><div class="lbl">个位置</div></div>' +
        '<div class="sep"></div>' +
        '<div><div class="num" style="' + (st.open_lends > 0 ? "color:var(--warning)" : "") + '">' + st.open_lends +
        '</div><div class="lbl">借出未还</div></div>' +
        "</div>";

      var html = "";

      // 位置导航
      if (state.view === "all") {
        $("crumbs").textContent = "全部位置";
        html += '<div class="hd">位置</div><div class="card">';
        state.flat
          .filter(function (f) { return !f.parent_id; })
          .forEach(function (f) {
            html +=
              '<div class="item" data-place="' + esc(f.id) + '">' +
              '<div class="thumb">🗄️</div>' +
              '<div class="grow"><div class="name">' + esc(f.name) + "</div>" +
              '<div class="path">' + f.count + " 件</div></div>" +
              '<span class="tag dim">›</span></div>';
          });
        html += "</div>";

        var recent = await api("/items?limit=20");
        html += '<div class="hd">最近放进去的</div><div class="card">';
        if (!recent.items.length) {
          html += '<div class="empty"><span class="ico">📦</span>还没有东西，去 App 里拍一张或说一句</div>';
        } else {
          recent.items.forEach(function (it) { html += itemRow(it); });
        }
        html += "</div>";
      } else {
        var node = findNode(state.tree, state.view);
        var here = state.flat.find(function (f) { return f.id === state.view; });
        $("crumbs").innerHTML =
          '<span class="pathlink" data-place="">全部</span>' +
          (here ? " › " + esc(here.path) : "");

        // 子容器
        if (node && node.children && node.children.length) {
          html += '<div class="hd">里面的容器</div><div class="card">';
          node.children.forEach(function (c) {
            html +=
              '<div class="item" data-place="' + esc(c.id) + '">' +
              '<div class="thumb">🗄️</div>' +
              '<div class="grow"><div class="name">' + esc(c.name) + "</div>" +
              '<div class="path">' + c.item_count + " 件</div></div>" +
              '<span class="tag dim">›</span></div>';
          });
          html += "</div>";
        }

        var res = await api("/places/" + encodeURIComponent(state.view) + "/items?descendants=1");
        if (gen !== viewGen) return; // 第二个 await 之后也要再校验一次
        // 后端返回 next_cursor 表示还有下一页；这里只取第一页，
        // 达到上限时如实标注，别让用户以为「这个位置只有 200 件」。
        var capped = !!res.next_cursor;
        html +=
          '<div class="hd">这里的东西（<span id="placeItemCount">' +
          res.items.length +
          '</span><span id="placeMorePlus">' +
          (capped ? '+' : '') +
          '</span>）</div><div class="card">';
        if (!res.items.length) {
          html += '<div class="empty"><span class="ico">📦</span>这个位置还是空的</div>';
        } else {
          res.items.forEach(function (it) { html += itemRow(it); });
          if (capped) {
            // 第一页之后还有：按钮追加下一页，而不是告诉用户「去用 App」
            html +=
              '<button class="ghost" id="loadMoreBtn" data-cursor="' +
              esc(res.next_cursor) +
              '" style="width:100%;height:42px;font-size:13px;margin-top:6px">加载更多</button>';
          }
        }
        html += "</div>";
      }

      content.innerHTML = html;

      // 绑定位置跳转
      content.querySelectorAll("[data-place]").forEach(function (el) {
        el.addEventListener("click", function () {
          var id = el.getAttribute("data-place");
          state.view = id || "all";
          renderAll();
        });
      });

      // 位置物品分页：追加下一页，保留已经渲染的行
      var moreBtn = document.getElementById("loadMoreBtn");
      if (moreBtn) {
        moreBtn.addEventListener("click", function () { loadMorePlace(gen, moreBtn); });
      }
    } catch (e) {
      if (gen !== viewGen) return;
      content.innerHTML = '<div class="banner bad">' + esc(e.message) + "</div>";
    }
  }

  /** 位置视图追加下一页（/places/:id/items 的 cursor 分页） */
  async function loadMorePlace(gen, btn) {
    if (btn.disabled) return;
    var place = state.view;
    var cursor = btn.getAttribute("data-cursor") || "";
    if (!place || place === "all" || !cursor) return;

    btn.disabled = true;
    btn.textContent = "加载中…";
    try {
      var res = await api(
        "/places/" + encodeURIComponent(place) +
        "/items?descendants=1&limit=200&cursor=" + encodeURIComponent(cursor),
      );
      // 期间切了位置/刷新过，丢掉这批结果
      if (gen !== viewGen) return;

      btn.insertAdjacentHTML("beforebegin", res.items.map(itemRow).join(""));
      var countEl = document.getElementById("placeItemCount");
      if (countEl) {
        countEl.textContent = String((parseInt(countEl.textContent, 10) || 0) + res.items.length);
      }

      if (res.next_cursor) {
        btn.disabled = false;
        btn.textContent = "加载更多";
        btn.setAttribute("data-cursor", res.next_cursor);
      } else {
        var plus = document.getElementById("placeMorePlus");
        if (plus) plus.textContent = "";
        btn.remove();
      }
    } catch (e) {
      if (gen !== viewGen) return;
      btn.disabled = false;
      btn.textContent = "加载更多";
      toast(e.message);
    }
  }

  /* ── 服务状态 ── */

  function bytes(n) {
    if (n == null) return "—";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }

  function dur(ms) {
    if (ms == null) return "—";
    var s = Math.floor(ms / 1000);
    if (s < 60) return s + " 秒";
    var m = Math.floor(s / 60);
    if (m < 60) return m + " 分钟";
    var h = Math.floor(m / 60);
    if (h < 24) return h + " 小时";
    return Math.floor(h / 24) + " 天";
  }

  function kv(label, value, cls) {
    return (
      '<div class="kv"><b>' + esc(label) + "</b><span" +
      (cls ? ' class="' + cls + '"' : "") + ">" + value + "</span></div>"
    );
  }

  // 数值兜底：后端某个统计字段缺失/为 null/是 NaN 时显示「—」，
  // 而不是给用户一片 undefined / NaN。保持纯展示，不做业务判断。
  function num(v) {
    return typeof v === "number" && isFinite(v) ? String(v) : "—";
  }

  function kpi(label, value, hint) {
    return (
      '<div class="kpi"><div class="k">' + esc(label) + '</div><div class="v">' + num(value) + "</div>" +
      (hint ? '<div class="h">' + esc(hint) + "</div>" : "") +
      "</div>"
    );
  }

  async function renderSys() {
    var box = $("sysContent");
    box.innerHTML = '<div class="empty">读取中…</div>';

    try {
      var d = await api("/admin/system");
      var html = "";

      // ── 磁盘水位 ──
      if (d.storage.disk && Number(d.storage.disk.total) > 0 && isFinite(d.storage.disk.free)) {
        // free 为 null/非数时算出的 NaN 会产出无效的 width:NaN%，进度条直接不显示；
        // 钳制到 0..100 也防止 free>total 时宽度溢出容器。
        var usedPct = Math.max(0, Math.min(100, Math.round((1 - d.storage.disk.free / d.storage.disk.total) * 100)));
        var cls = usedPct > 92 ? "bad" : usedPct > 80 ? "warn" : "";
        html += '<div class="hd">磁盘</div><div class="card" style="padding:15px">';
        html += '<div class="row"><div class="grow" style="font-weight:600">剩余 ' +
          bytes(d.storage.disk.free) + '</div><div style="color:var(--muted);font-size:12px">已用 ' +
          usedPct + '%</div></div>';
        html += '<div class="meter"><i class="' + cls + '" style="width:' + usedPct + '%"></i></div>';
        html += '<div class="h" style="margin-top:8px;font-size:11px;color:var(--faint)">总容量 ' +
          bytes(d.storage.disk.total) + " · 数据目录 " + esc(d.service.data_dir) + "</div>";
        html += "</div>";
        if (usedPct > 90) {
          html += '<div class="banner bad" style="margin-top:10px">磁盘快满了，照片存不进去。建议先导出清理，或者扩卷。</div>';
        }
      } else {
        html += '<div class="banner">磁盘信息读不到（容器里可能没有 statfs 权限），容量需要自己在 NAS 上看。</div>';
      }

      // ── 四项关键指标 ──
      html += '<div class="hd">规模</div><div class="grid">';
      html += kpi("物品", d.tables.items, "含已删除与丢弃");
      html += kpi("位置", d.tables.places, "全树节点数");
      html += kpi("照片文件", d.storage.photos.files, bytes(d.storage.photos.bytes));
      html += kpi("运行时长", dur(d.service.uptime_ms), "启动于 " + new Date(d.service.started_at).toLocaleString("zh-CN"));
      html += "</div>";

      // ── AI ──
      html += '<div class="hd">AI</div><div class="card">';
      html += kv("状态", d.ai.configured ? '<span class="ok">已配置</span>' : '<span class="no">未配置</span>');
      if (d.ai.configured) {
        html += kv("密钥", '<span class="mono">' + esc(d.ai.key_masked) + "</span>");
        html += kv("端点", '<span class="mono">' + esc(d.ai.base_url) + "</span>");
        html += kv("识别模型", esc(d.ai.vision_model));
        html += kv("问答模型", esc(d.ai.chat_model));
        html += kv("今日用量", num(d.ai.used_today) + " / " + num(d.ai.daily_limit) + " 次");
        html += kv("并发", num(d.ai.load.active) + " 进行中，" + num(d.ai.load.queued) + " 排队");
      } else {
        html += kv("影响", "拍照不会自动识别名字，问答只做关键词检索");
        html += kv(
          "怎么配",
          "<span class='chip'>AI_API_KEY</span> 写进 <span class='chip'>deploy/.env</span>，" +
            "再 <span class='chip'>docker compose up -d</span>",
        );
      }
      html += "</div>";

      // ── 存储明细 ──
      html += '<div class="hd">存储</div><div class="card">';
      // WAL 模式下最近的写入还在 -wal 文件里没合并进主库，
      // 主库文件可能只有几 KB 而 WAL 有 1MB。只报主库大小会让人以为数据丢了。
      var dbTotal = (d.storage.db_bytes || 0) + (d.storage.wal_bytes || 0);
      html += kv("数据库合计", bytes(dbTotal) + "（主库 " + bytes(d.storage.db_bytes) +
        " + WAL " + bytes(d.storage.wal_bytes) + "）");

      var ph = d.storage.photos;
      var phText;
      if (!ph.exists) {
        // 刚部署还没拍过照，目录是懒创建的，这是正常状态
        phText = '<span style="color:var(--muted)">还没创建（拍第一张照片时自动建）</span>';
      } else if (ph.readable) {
        phText = ph.files + " 个文件，" + bytes(ph.bytes);
      } else {
        phText = '<span class="no">读不到：' + esc(ph.error || "权限不足") + "</span>";
      }
      html += kv("照片目录", phText);

      html += kv("数据目录可写",
        d.storage.writable.ok
          ? '<span class="ok">正常</span>'
          : '<span class="no">不可写：' + esc(d.storage.writable.error || "权限不足") + "</span>");
      html += kv("数据库路径", '<span class="mono">' + esc(d.storage.db_path) + "</span>");
      html += "</div>";

      if (!d.storage.writable.ok) {
        // 注意：这里所有 HTML 属性都用单引号。双引号字符串里再写 \" 会被
        // 模板字面量提前消化掉，产出的 JS 语法错误——整段脚本失效。
        html +=
          '<div class="banner bad" style="margin-top:10px">' +
          "数据目录写不进去，拍照会全部失败。通常是卷挂载属主不对——" +
          "容器里跑的是 uid 1001，宿主目录属主得对得上。<br>修：<span class='mono'>" +
          "sudo chown -R 1001:1001 deploy/data/app</span></div>";
      }

      // ── 表分布 ──
      html += '<div class="hd">数据表</div><div class="card">';
      Object.keys(d.tables).forEach(function (k) {
        html += kv(k, d.tables[k]);
      });
      html += "</div>";

      // ── 运行环境 ──
      html += '<div class="hd">运行环境</div><div class="card">';
      html += kv("Node", d.service.node);
      html += kv("平台", d.service.platform);
      html += kv("SQLite", d.sqlite.version + " · " + d.sqlite.journal_mode);
      html += kv("时区", d.service.timezone);
      html += kv("PID", d.service.pid);
      html += "</div>";

      html += '<div class="hd">健康检查</div><div class="card">';
      html += kv("接口", '<a class="pathlink mono" href="/api/health" target="_blank">/api/health</a>');
      html += "</div>";

      box.innerHTML = html;
    } catch (e) {
      // 非 owner 会 403，说清楚而不是一句报错
      var msg = /只有管理员/.test(e.message)
        ? "服务状态只有管理员能看。用管理员账号登录后再打开这个页签。"
        : e.message;
      box.innerHTML = '<div class="banner bad">' + esc(msg) + "</div>";
    }
  }

  /* ── 备份与清理 ── */

  async function doBackup() {
    var btn = $("backupBtn");
    btn.disabled = true;
    btn.textContent = "生成中…";
    try {
      // 不能直接 window.open：带不上 Authorization 头，会被当成未登录
      var res = await fetch("/api/admin/backup", {
        headers: { authorization: "Bearer " + state.token },
      });
      // 和 api() 保持一致：token 失效要退回登录页，不能让界面卡在
      // 「已登录但每个请求都 401」的状态。
      if (res.status === 401) {
        logout(true);
        throw new Error("登录已过期，请重新登录");
      }
      if (!res.ok) {
        // 把后端的错误文案读出来（尤其 403「只有管理员能做这个操作」），
        // 而不是只显示「备份失败 403」。
        var errText = await res.text().catch(function () { return ""; });
        var errMsg = "备份失败 " + res.status;
        try {
          var d = JSON.parse(errText);
          if (d.error) errMsg = d.error;
        } catch (e) {}
        throw new Error(errMsg);
      }

      var blob = await res.blob();
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      var stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      a.href = url;
      a.download = "whereisit-" + stamp + ".db";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      toast("备份已下载（" + bytes(blob.size) + "）");
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "下载数据库备份";
    }
  }

  async function doCleanup() {
    var btn = $("cleanupBtn");
    btn.disabled = true;
    btn.textContent = "清理中…";
    try {
      var r = await api("/admin/cleanup", { method: "POST" });
      var n =
        r.changes_deleted + r.op_log_deleted + r.orphan_lends_deleted +
        r.stale_cache_deleted + r.expired_tokens_deleted;
      toast("清掉 " + n + " 条记录、" + r.orphan_photos_deleted + " 张照片（" + bytes(r.photo_bytes_freed) + "）");
      await renderSys();
    } catch (e) {
      toast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "清理过期数据";
    }
  }

  /* ── 搜索 ── */

  async function doSearch() {
    var q = $("q").value.trim();
    if (!q) { state.view = "all"; renderAll(); return; }

    var gen = ++viewGen;
    var content = $("content");
    content.innerHTML = '<div class="empty">搜索中…</div>';
    $("crumbs").textContent = "搜索：" + q;

    try {
      var r = await api("/ai/ask", { method: "POST", body: { q: q } });
      if (gen !== viewGen) return; // 快速连搜/搜完立刻切位置：丢弃旧结果
      var html = "";

      if (r.answer) {
        html +=
          '<div style="font-size:17px;line-height:1.6;font-weight:500;margin-bottom:6px">' +
          esc(r.answer) + "</div>";
        if (r.degraded) {
          html += '<div class="banner">AI 暂时不可用，这是关键词检索的结果</div>';
        }
      }

      html += '<div class="hd">找到 ' + (r.items ? r.items.length : 0) + ' 件</div><div class="card">';
      if (!r.items || !r.items.length) {
        html +=
          '<div class="empty"><span class="ico">🔍</span>没找到。换个说法试试，比如只说颜色或用途</div>';
      } else {
        r.items.forEach(function (it) { html += itemRow(it); });
      }
      html += "</div>";

      content.innerHTML = html;
      $("statsBar").innerHTML = "";
    } catch (e) {
      if (gen !== viewGen) return;
      content.innerHTML = '<div class="banner bad">' + esc(e.message) + "</div>";
    }
  }

  /* ── 页签 ── */

  function showTab(name) {
    var find = name === "find";
    $("tabFind").classList.toggle("on", find);
    $("tabSys").classList.toggle("on", !find);
    $("paneFind").classList.toggle("hide", !find);
    $("paneSys").classList.toggle("hide", find);
    if (!find) renderSys();
  }

  /* ── 事件 ── */

  $("loginBtn").addEventListener("click", doLogin);
  $("p").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
  $("code").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
  $("logoutBtn").addEventListener("click", function () { logout(false); });
  $("searchBtn").addEventListener("click", doSearch);
  $("q").addEventListener("keydown", function (e) { if (e.key === "Enter") doSearch(); });
  $("switchMode").addEventListener("click", function () {
    setMode(mode === "login" ? "register" : "login");
  });
  $("tabFind").addEventListener("click", function () { showTab("find"); });
  $("tabSys").addEventListener("click", function () { showTab("sys"); });
  $("refreshSys").addEventListener("click", renderSys);
  $("backupBtn").addEventListener("click", doBackup);
  $("cleanupBtn").addEventListener("click", doCleanup);

  // 有旧 token 就直接进；否则先看看系统初始化没有
  var saved = localStorage.getItem(TOKEN_KEY);
  if (saved) {
    state.token = saved;
    api("/auth/me")
      .then(enterApp)
      .catch(function () { logout(true); });
  } else {
    checkInit();
  }
})();
</script>
</body>
</html>`;
