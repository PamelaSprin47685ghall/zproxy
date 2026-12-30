export function renderHndHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>公益 AI 服务中心</title>
<style>
  :root { color-scheme: light; --ink:#172b4d; --muted:#5b6b82; --line:#d9e2ec; --bg:#f5f8fc; --card:#ffffff; --accent:#2563eb; --danger:#b42318; --warn:#fff7e6; --warn-line:#f0c36d; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color:var(--ink); background:var(--bg); line-height:1.6; }
  header { background:#fff; border-bottom:1px solid var(--line); padding:14px 24px; display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; }
  header h1 { margin:0; font-size:18px; letter-spacing:.2px; }
  header .endpoint { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; color:var(--muted); }
  main { max-width:1180px; margin:0 auto; padding:20px 18px 60px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:18px 20px; margin:0 0 16px; }
  .card h2 { margin:0 0 10px; font-size:16px; }
  .muted { color:var(--muted); font-size:13px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:13px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .btn { display:inline-block; border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:8px; padding:8px 14px; font-size:14px; cursor:pointer; text-decoration:none; }
  .btn:hover { border-color:#9fb3c8; }
  .btn.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  .btn.danger { color:var(--danger); border-color:#f3c3bd; }
  .btn:disabled { opacity:.55; cursor:not-allowed; }
  input[type=text], input[type=number], input[type=email], select { border:1px solid var(--line); border-radius:8px; padding:8px 10px; font-size:14px; background:#fff; color:var(--ink); }
  input.wide { width:100%; max-width:620px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:14px; }
  .kv { margin:6px 0; }
  .kv b { font-weight:600; }
  .warn { background:var(--warn); border:1px solid var(--warn-line); border-radius:8px; padding:12px 14px; margin:10px 0; font-size:14px; }
  .error { background:#fdecea; border:1px solid #f3c3bd; color:#8a1f17; border-radius:8px; padding:10px 14px; margin:10px 0; white-space:pre-wrap; }
  .notice { background:#edf5ff; border:1px solid #b8d5ff; border-radius:8px; padding:10px 14px; margin:10px 0; }
  .tag { display:inline-block; border-radius:999px; padding:2px 9px; font-size:12px; border:1px solid var(--line); background:#f8fafc; }
  .tag.ok { background:#eaf8ef; border-color:#a9dfb8; color:#145d2c; }
  .tag.bad { background:#fdecea; border-color:#f0b3ab; color:#8a1f17; }
  table { width:100%; border-collapse:collapse; font-size:13px; margin-top:8px; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:500; font-size:12px; white-space:nowrap; }
  .table-wrap { overflow-x:auto; }
  .codeblock { background:#0f172a; color:#e2e8f0; border:1px solid #1e293b; border-radius:8px; padding:12px 14px; margin:10px 0; overflow-x:auto; white-space:pre; line-height:1.55; font-size:12px; }
  form.inline { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:10px 0; }
  #browser-overlay { position:fixed; inset:0; background:#0f172a; z-index:1000; display:flex; flex-direction:column; }
  #browser-overlay.hidden { display:none; }
  .ovhead { background:#111827; color:#fff; padding:10px 16px; display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
  .ovhead .btn { background:#1f2937; color:#fff; border-color:#374151; }
  .browser { flex:1; width:100%; border:0; background:#000; filter: grayscale(1); }
  .hidden { display:none !important; }
  @media (max-width: 640px) { header { padding:12px 14px; } main { padding:14px 10px 50px; } .card { padding:14px; } }
</style>
</head>
<body>
<header>
  <div>
    <h1>公益 AI 服务中心</h1>
    <div class="endpoint" id="top-endpoint"></div>
  </div>
  <div class="row" id="top-actions"></div>
</header>
<main>
  <div id="app"></div>
  <div id="browser-overlay" class="hidden"></div>
</main>
<script>
(function () {
  "use strict";
  var S = { me: null, admin: null, status: null, error: "", busy: false, pollTimer: null };

  function $(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\\"": "&quot;", "'": "&#39;"})[ch];
    });
  }
  function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (opts.body !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
    return fetch(path, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      credentials: "same-origin",
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok) {
          var err = new Error((data && data.error && data.error.message) || ("请求失败 (" + res.status + ")"));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }
  function formatTime(iso) {
    if (!iso) return "";
    try { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); } catch (e) { return String(iso); }
  }
  function stageText(browser) {
    if (!browser || !browser.active) return "";
    if (browser.stage === "awaiting_google") return "等待在云端浏览器中登录 Google 并授权";
    if (browser.stage === "verifying") return "正在验证并保存 Google 授权";
    if (browser.stage === "bound") return "Google 授权已成功，正在关闭云端浏览器";
    if (browser.stage === "error") return "授权失败：" + (browser.lastError || "请重试");
    return "云端浏览器已连接";
  }
  function headerHtml(me) {
    var user = me && me.user ? me.user : null;
    var endpoint = (me && me.endpoint) || (S.status && S.status.endpoint) || "";
    var actions = "";
    if (user) {
      actions = '<span class="tag">' + esc(user.email) + '</span>' +
        '<span class="tag ' + (user.isAdmin ? "ok" : "") + '">' + (user.isTenantAdmin ? "飞书管理员" : (user.isCoAdmin ? "协管" : "已邀请成员")) + '</span>' +
        '<button class="btn" data-action="logout">退出登录</button>';
    }
    var ep = $("top-endpoint");
    if (ep) ep.textContent = endpoint;
    var ta = $("top-actions");
    if (ta) ta.innerHTML = actions;
  }
  function loginView() {
    var cfg = (S.status && S.status.feishuConfigured) || false;
    var html = '<section class="card"><h2>登录</h2>';
    if (!cfg) {
      html += '<div class="warn">飞书 OAuth 尚未配置。管理员需要在 HND0 配置 FEISHU_APP_ID 与 FEISHU_APP_SECRET，并重启服务后才能登录。</div>';
    } else {
      html += '<p>请使用飞书 OAuth 登录。登录后，已受邀成员可使用公益额度并绑定自己的 Google 账号。</p>' +
        '<p><a class="btn primary" href="/auth/feishu/login">使用飞书 OAuth 登录</a></p>';
    }
    html += '</section><section class="card"><h2>说明</h2>' +
      '<p class="muted">只有 @kw92.edu.kg 域内、经飞书企业超级管理员邀请的成员可以使用服务；管理员身份以飞书企业目录实时校验为准。</p>' +
      '<p class="muted">OpenAI 兼容端点：' + esc((S.status && S.status.endpoint) || "https://ai.kw92.edu.kg/v1") + '</p>' +
      '</section>';
    return html;
  }
  function userView(me) {
    var u = me.user || {};
    var b = me.balance || {};
    var p = me.pricing || {};
    var g = u.google || {};
    var br = me.browser || {};
    var rates = p.rates || (p.schedule ? (p.isPeak ? p.schedule.peak : p.schedule.offPeak) : {});
    var html = '<section class="card"><h2>我的账号</h2>' +
      '<div class="grid">' +
      '<div><div class="kv"><b>姓名：</b>' + esc(u.name || "-") + '</div>' +
      '<div class="kv"><b>飞书邮箱：</b>' + esc(u.email || "-") + '</div>' +
      '<div class="kv"><b>服务端点：</b><span class="mono">' + esc(me.endpoint || "") + '</span></div>' +
      '<div class="kv"><b>个人 API Key：</b></div>' +
      '<div class="row"><input class="mono wide" readonly value="' + esc(u.apiKey || "") + '" id="api-key-input"><button class="btn" data-action="copy-key" data-value="' + esc(u.apiKey || "") + '">复制</button></div>' +
      '<p class="muted">API 调用支持 <span class="mono">Authorization: Bearer &lt;个人 API Key&gt;</span> 或 <span class="mono">x-api-key</span> header；也可使用飞书 OAuth 用户令牌（<span class="mono">u-...</span>）。</p>' +
      '</div>' +
      '<div><div class="kv"><b>当前可用额度：</b>' + esc(b.balanceCny || "0.00") + '</div>' +
      '<div class="kv"><b>已使用：</b>' + esc(b.spentCny || "0.00") + ' · 调用次数：' + esc(b.requestCount || 0) + '</div>' +
      '<div class="kv"><b>当前时段：</b>' + (p.isPeak ? "高峰时段" : "空闲时段") + '</div>' +
      '<p class="muted">扣减率（额度 / 百万 tokens）：缓存命中 ' + esc(rates.cacheHit) + '，缓存未命中 ' + esc(rates.cacheMiss) + '，输出 ' + esc(rates.output) + '。峰值时段：北京时间周一至周五 09:00-12:00、14:00-18:00；其余时间及法定节假日扣减率减半。</p>' +
      '</div></div></section>';

    var nlc = String.fromCharCode(10);
    var q = String.fromCharCode(34);
    var endpoint = me.endpoint || "https://ai.kw92.edu.kg/v1";
    var configGuide = [
      "ai.kw92.edu.kg:",
      "    baseUrl: " + q + endpoint + q,
      "    api: openai-completions",
      "    apiKey: " + (u.apiKey || ""),
      "    models:",
      "      - id: gemini-helium",
      "        name: " + q + "Gemini Helium" + q,
      "        input: [text, image]",
      "        reasoning: false",
      "        contextWindow: 472000",
      "        maxTokens: 64000",
      "        cost: {input: 2.00, output: 8.00, cacheRead: 0.04, cacheWrite: 0}"
    ].join(nlc);
    html += '<section class="card"><h2>客户端配置指南（可复制）</h2>' +
      '<p class="muted">复制以下配置到支持 OpenAI 兼容接口的客户端；apiKey 已填入当前账号的个人 API Key。</p>' +
      '<pre class="codeblock mono" id="config-guide-text">' + esc(configGuide) + '</pre>' +
      '<div class="row"><button class="btn primary" data-action="copy-guide">复制配置</button></div>' +
      '</section>';

    html += '<section class="card"><h2>Google 账号绑定</h2>';
    if (g.bound) {
      html += '<p>已绑定 Google 账号：<strong>' + esc(g.email || "") + '</strong></p>' +
        '<p class="muted">调用模型时实际使用你的 Google 账号授权，同时从公益额度中扣减。你可以重新授权以更新或更换绑定。</p>' +
        '<button class="btn" data-action="browser-start"' + (br.active ? ' disabled' : '') + '>重新授权 Google</button>';
    } else if (g.public && g.label) {
      html += '<p>当前使用的 Google 账号：<strong>' + esc(g.label) + '</strong></p>' +
        '<p class="muted">你尚未绑定自己的 Google 账号，调用模型时使用公共账号，同时从你的公益额度中扣减。绑定自己的 Google 账号后将改为使用你自己的账号。</p>' +
        '<button class="btn" data-action="browser-start"' + (br.active ? ' disabled' : '') + '>绑定我自己的 Google 账号</button>';
    } else {
      html += '<div class="warn">' +
        '<p><strong>请绑定你自己的 Google 账号并完成 OAuth 授权。</strong></p>' +
        '<p>你的飞书邮箱是 <strong>' + esc(u.email || "") + '</strong>。绑定的 Google 账号可以是任意 Gmail 或其他 Google 邮箱，不要求与飞书邮箱一致；系统按飞书身份隔离成员，每个成员的 Google 授权独立保存。</p>' +
        '<p>点击下方按钮后，系统会在 HND0 启动一个独占的轻量云端浏览器，并通过普通 HTTPS/TLS (443) 转发画面；请在浏览器内完成 Google 登录/注册与授权。授权回调由 HND0 本地临时监听器接收，密码和验证码只在浏览器画面中操作，不由本服务保存。</p>' +
        '</div>' +
        '<button class="btn primary" data-action="browser-start"' + (br.active ? ' disabled' : '') + '>打开云端浏览器，登录 Google 并授权</button>';
    }
    if (br.active) {
      html += '<div class="notice"><p>' + esc(stageText(br)) + '</p><button class="btn danger" data-action="browser-stop">关闭云端浏览器</button></div>';
    } else if (br.busy) {
      html += '<p class="muted">另一位用户正在使用云端浏览器，请稍后再试。</p>';
    }
    if (br.lastError) html += '<div class="error">' + esc(br.lastError) + '</div>';
    html += '</section>';

    var recharges = b.recentRecharges || [];
    html += '<section class="card"><h2>额度记账记录</h2>';
    if (!recharges.length) html += '<p class="muted">暂无记账记录。</p>';
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>时间</th><th>额度</th><th>备注</th></tr></thead><tbody>';
      for (var i = 0; i < recharges.length; i++) {
        var r = recharges[i] || {};
        html += '<tr><td>' + esc(formatTime(r.ts)) + '</td><td class="mono">' + esc(r.amountCny) + '</td><td>' + esc(r.note || "") + '</td></tr>';
      }
      html += '</tbody></table></div>';
    }
    html += '</section>';

    var usages = b.recentUsages || [];
    html += '<section class="card"><h2>调用使用记录</h2>';
    if (!usages.length) html += '<p class="muted">暂无使用记录。</p>';
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>时间</th><th>模型</th><th>Prompt</th><th>Completion</th><th>扣减额度</th></tr></thead><tbody>';
      for (var j = 0; j < usages.length; j++) {
        var urow = usages[j] || {};
        html += '<tr><td>' + esc(formatTime(urow.ts)) + '</td><td>' + esc(urow.model || "") + '</td><td>' + esc(urow.promptTokens || 0) + '</td><td>' + esc(urow.completionTokens || 0) + '</td><td class="mono">' + esc(urow.costCny || "") + '</td></tr>';
      }
      html += '</tbody></table></div>';
    }
    html += '</section>';
    return html;
  }
  function adminView(me) {
    var u = me.user || {};
    if (!u.isAdmin) return "";
    var a = S.admin;
    var isTenantAdmin = Boolean(u.isTenantAdmin);
    var html = '<section class="card"><h2>管理员 · 邀请成员</h2>' +
      '<p class="muted">飞书企业超级管理员与协管可执行管理操作（增删协管仅限飞书企业超级管理员），权限在每次操作时实时向飞书目录核验。成员邮箱必须属于 @kw92.edu.kg。</p>' +
      '<form class="inline" data-form="invite">' +
      '<input type="email" name="email" placeholder="成员飞书邮箱，例如 user@kw92.edu.kg" required>' +
      '<input type="text" name="note" placeholder="备注（可选）" maxlength="200">' +
      '<button class="btn primary" type="submit">邀请用户</button>' +
      '</form></section>';
    if (!a) {
      html += '<section class="card"><h2>管理员数据</h2><p class="muted">正在加载…</p></section>';
      return html;
    }
    html += '<section class="card"><h2>管理员 · 成员与额度</h2>' +
      '<form class="inline" data-form="recharge">' +
      '<select name="targetUuid">';
    for (var i = 0; i < a.users.length; i++) {
      var item = a.users[i];
      html += '<option value="' + esc(item.uuid) + '">' + esc(item.email) + (item.active ? "" : "（已停用）") + '</option>';
    }
    html += '</select>' +
      '<input type="text" name="amountCny" placeholder="记账额度（可为负数）" style="width:180px" required>' +
      '<input type="text" name="note" placeholder="备注（可选）" maxlength="200">' +
      '<button class="btn primary" type="submit">记账 / 扣减额度</button>' +
      '</form>' +
      '<p class="muted">负数可用于扣减已有额度，但不能使该成员额度小于 0。</p>' +
      '<div class="table-wrap"><table><thead><tr><th>飞书邮箱</th><th>姓名</th><th>状态</th><th>Google</th><th>公益额度</th><th>调用</th><th>最近登录</th><th>操作</th></tr></thead><tbody>';
    for (var j = 0; j < a.users.length; j++) {
      var member = a.users[j];
      var statusTag = member.active ? '<span class="tag ok">已启用</span>' : '<span class="tag bad">已停用</span>';
      var googleTag = member.googleBound ? '<span class="tag ok">' + esc(member.googleEmail || "已绑定") + '</span>' : '<span class="tag">未绑定</span>';
      var isSelf = member.email === (u.email || "");
      var actionHtml = "";
      if (isSelf) actionHtml = '<span class="muted">当前账号</span>';
      else {
        var canRevoke = isTenantAdmin || (!member.isTenantAdmin && !member.isCoAdmin);
        if (canRevoke) actionHtml += '<button class="btn danger" data-action="revoke" data-email="' + esc(member.email) + '">停用</button> ';
        if (isTenantAdmin && !member.isTenantAdmin) {
          actionHtml += member.isCoAdmin
            ? '<button class="btn" data-action="coadmin-remove" data-email="' + esc(member.email) + '">取消协管</button>'
            : '<button class="btn" data-action="coadmin-add-existing" data-email="' + esc(member.email) + '">设为协管</button>';
        }
        if (!actionHtml) actionHtml = '<span class="muted">不可操作</span>';
      }
      html += '<tr>' +
        '<td>' + esc(member.email) + '</td>' +
        '<td>' + esc(member.name || "") + '</td>' +
        '<td>' + statusTag + (member.isTenantAdmin ? ' <span class="tag">管理员</span>' : '') + (member.isCoAdmin ? ' <span class="tag">协管</span>' : '') + '</td>' +
        '<td>' + googleTag + '</td>' +
        '<td class="mono">' + esc(member.balanceCny) + '</td>' +
        '<td>' + esc(member.requestCount) + '</td>' +
        '<td>' + esc(formatTime(member.lastLoginAt)) + '</td>' +
        '<td>' + actionHtml + '</td>' +
        '</tr>';
    }
    html += '</tbody></table></div>';
    var pending = (a.invites || []).filter(function (item) { return item && item.status === "pending"; });
    if (pending.length) {
      html += '<h3 style="font-size:14px;margin-top:16px">待首次登录邀请</h3><div class="table-wrap"><table><thead><tr><th>邮箱</th><th>邀请人</th><th>创建时间</th></tr></thead><tbody>';
      for (var k = 0; k < pending.length; k++) {
        html += '<tr><td>' + esc(pending[k].email) + '</td><td>' + esc(pending[k].invitedBy || "") + '</td><td>' + esc(formatTime(pending[k].createdAt)) + '</td></tr>';
      }
      html += '</tbody></table></div>';
    }
    html += '</section>';
    if (isTenantAdmin) {
      var coAdmins = a.coAdmins || [];
      html += '<section class="card"><h2>管理员 · 协管设置</h2>' +
        '<p class="muted">协管可执行邀请成员、额度记账、停用普通成员、查看管理员数据与强制关闭云端浏览器等原有管理员操作，但不能增删协管。仅飞书企业超级管理员可设置协管。</p>' +
        '<form class="inline" data-form="coadmin-add">' +
        '<input type="email" name="email" placeholder="协管飞书邮箱，例如 helper@kw92.edu.kg" required>' +
        '<button class="btn primary" type="submit">添加协管</button>' +
        '</form>';
      if (!coAdmins.length) {
        html += '<p class="muted">暂无协管。</p>';
      } else {
        html += '<div class="table-wrap"><table><thead><tr><th>协管邮箱</th><th>姓名</th><th>状态</th><th>添加人</th><th>添加时间</th><th>操作</th></tr></thead><tbody>';
        for (var ci = 0; ci < coAdmins.length; ci++) {
          var ca = coAdmins[ci] || {};
          html += '<tr><td>' + esc(ca.email || "") + '</td><td>' + esc(ca.name || "") + '</td><td>' + (ca.active ? '<span class="tag ok">已启用</span>' : '<span class="tag bad">待登录或已停用</span>') + '</td><td>' + esc(ca.addedBy || "") + '</td><td>' + esc(formatTime(ca.addedAt)) + '</td><td><button class="btn danger" data-action="coadmin-remove" data-email="' + esc(ca.email || "") + '">取消协管</button></td></tr>';
        }
        html += '</tbody></table></div>';
      }
      html += '</section>';
    }
    html += '<section class="card"><h2>管理员 · 平台概况</h2>' +
      '<div class="kv"><b>飞书 OAuth：</b>' + (a.config.feishuConfigured ? "已配置" : "未配置") + ' · <b>Google OAuth：</b>' + (a.config.googleConfigured ? "已配置" : "未配置") + ' · <b>Worker：</b>' + (a.config.workerExists ? "就绪" : "缺失") + '</div>' +
      '<div class="kv"><b>累计记账额度：</b>' + esc(a.billing.totalRechargedCny) + ' · <b>累计使用扣减：</b>' + esc(a.billing.totalSpentCny) + ' · <b>账本事件：</b>' + esc(a.billing.eventCount) + '</div>' +
      '<div class="kv"><b>云端浏览器：</b>' + (a.browser.active ? ("使用中 · " + esc(a.browser.ownerEmail || "") + " · " + esc(a.browser.stage || "")) : "空闲") + '</div>' +
      (a.browser.active ? '<button class="btn danger" data-action="admin-browser-stop">强制关闭云端浏览器</button>' : '') +
      '</section>';
    return html;
  }
  function renderOverlay() {
    var ov = $("browser-overlay");
    if (!ov) return;
    var me = S.me;
    var br = me && me.browser ? me.browser : null;
    if (!me || !br || !br.active || !br.viewerUrl) {
      ov.classList.add("hidden");
      ov.innerHTML = "";
      return;
    }
    ov.classList.remove("hidden");
    var src = br.viewerUrl;
    var existing = ov.querySelector("iframe[data-src]");
    if (existing && existing.getAttribute("data-src") === src) {
      var stage = $("ov-stage");
      if (stage) stage.textContent = stageText(br);
      return;
    }
    ov.innerHTML = '<div class="ovhead"><div><strong>云端浏览器</strong> <span class="muted" id="ov-stage" style="color:#cbd5e1">' + esc(stageText(br)) + '</span></div><button class="btn" data-action="browser-stop">关闭云端浏览器</button></div>' +
      '<iframe class="browser" data-src="' + esc(src) + '" src="' + esc(src) + '" allow="fullscreen; clipboard-read; clipboard-write; autoplay" referrerpolicy="no-referrer"></iframe>';
  }
  function render() {
    var app = $("app");
    if (!app) return;
    if (!S.me) {
      headerHtml(null);
      app.innerHTML = (S.error ? '<div class="error">' + esc(S.error) + '</div>' : "") + loginView();
      renderOverlay();
      return;
    }
    headerHtml(S.me);
    var html = "";
    if (S.error) html += '<div class="error">' + esc(S.error) + '</div>';
    html += userView(S.me);
    html += adminView(S.me);
    app.innerHTML = html;
    renderOverlay();
  }
  function schedulePoll() {
    if (S.pollTimer) clearTimeout(S.pollTimer);
    S.pollTimer = null;
    var me = S.me;
    if (me && me.browser && me.browser.active && me.browser.stage !== "error" && me.browser.stage !== "bound") {
      S.pollTimer = setTimeout(function () { loadMe(); }, 2500);
    } else if (me && me.browser && me.browser.stage === "bound") {
      S.pollTimer = setTimeout(function () { loadMe(); }, 1500);
    }
  }
  function loadStatus() {
    return api("/api/hnd/status").then(function (data) {
      S.status = data;
      return data;
    }).catch(function () { return null; });
  }
  function loadAdmin() {
    if (!S.me || !S.me.user || !S.me.user.isAdmin) { S.admin = null; return Promise.resolve(null); }
    return api("/api/hnd/admin/overview").then(function (data) {
      S.admin = data;
      return data;
    }).catch(function () { S.admin = null; return null; });
  }
  function loadMe() {
    return api("/api/hnd/me").then(function (data) {
      S.me = data;
      S.error = "";
      if (data && data.user && data.user.isAdmin) {
        return loadAdmin().then(function () { render(); schedulePoll(); });
      }
      S.admin = null;
      render();
      schedulePoll();
    }).catch(function (err) {
      if (err && err.status === 401) {
        S.me = null;
        S.admin = null;
        S.error = "";
        render();
        return;
      }
      S.error = (err && err.message) || "加载失败";
      render();
    });
  }
  function actionError(err) {
    S.error = (err && err.message) || "操作失败";
    S.busy = false;
    render();
  }
  function copyFeedback(btn, text) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) return;
    navigator.clipboard.writeText(text).then(function () {
      var old = btn.textContent; btn.textContent = "已复制";
      setTimeout(function () { btn.textContent = old; }, 1200);
    }).catch(function () {});
  }
  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-action]");
    if (!btn) return;
    var action = btn.getAttribute("data-action");
    if (action === "copy-key") {
      copyFeedback(btn, btn.getAttribute("data-value") || "");
      return;
    }
    if (action === "copy-guide") {
      var guideEl = $("config-guide-text");
      copyFeedback(btn, guideEl ? (guideEl.textContent || "") : "");
      return;
    }
    if (action === "logout") {
      fetch("/auth/logout", { method: "POST", credentials: "same-origin" }).then(function () {
        S.me = null; S.admin = null; S.error = ""; render();
      }).catch(function () {});
      return;
    }
    if (action === "browser-start") {
      S.busy = true; S.error = ""; render();
      api("/api/hnd/browser/start", { method: "POST", body: {} }).then(function () {
        S.busy = false; return loadMe();
      }).catch(actionError);
      return;
    }
    if (action === "browser-stop") {
      api("/api/hnd/browser/stop", { method: "POST", body: {} }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
    if (action === "revoke") {
      var email = btn.getAttribute("data-email") || "";
      if (!email) return;
      if (!window.confirm("确认停用 " + email + " 吗？停用后该成员将无法调用 API，Google 绑定也会被清除。")) return;
      api("/api/hnd/admin/revoke", { method: "POST", body: { email: email } }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
    if (action === "coadmin-add-existing" || action === "coadmin-remove") {
      var coEmail = btn.getAttribute("data-email") || "";
      if (!coEmail) return;
      var coEndpoint = action === "coadmin-add-existing" ? "/api/hnd/admin/co-admins/add" : "/api/hnd/admin/co-admins/remove";
      if (action === "coadmin-remove" && !window.confirm("确认取消协管 " + coEmail + " 吗？")) return;
      api(coEndpoint, { method: "POST", body: { email: coEmail } }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
    if (action === "admin-browser-stop") {
      api("/api/hnd/admin/browser-stop", { method: "POST", body: {} }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
  });
  document.addEventListener("submit", function (ev) {
    var form = ev.target.closest("[data-form]");
    if (!form) return;
    ev.preventDefault();
    var kind = form.getAttribute("data-form");
    var body = {};
    if (kind === "invite") {
      body.email = form.elements.email.value.trim();
      body.note = form.elements.note.value.trim();
      api("/api/hnd/admin/invite", { method: "POST", body: body }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
    if (kind === "recharge") {
      body.targetUuid = form.elements.targetUuid.value;
      body.amountCny = form.elements.amountCny.value.trim();
      body.note = form.elements.note.value.trim();
      api("/api/hnd/admin/recharge", { method: "POST", body: body }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
    if (kind === "coadmin-add") {
      body.email = form.elements.email.value.trim();
      api("/api/hnd/admin/co-admins/add", { method: "POST", body: body }).then(function () {
        return loadMe();
      }).catch(actionError);
      return;
    }
  });
  loadStatus().then(function () { return loadMe(); });
})();
</script>
</body>
</html>`;
}
