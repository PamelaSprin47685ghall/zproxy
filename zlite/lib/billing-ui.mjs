export function renderBillingHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>公益 AI 服务中心</title>
<style>
  :root {
    --bg: #0f172a;
    --card: #1e293b;
    --card-2: #0b1220;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --border: #334155;
    --accent: #38bdf8;
    --accent-2: #0284c7;
    --ok: #22c55e;
    --ok-bg: rgba(34, 197, 94, 0.14);
    --warn: #f59e0b;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --err: #ef4444;
    --err-bg: rgba(239, 68, 68, 0.14);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.5; padding: 24px 16px 64px;
  }
  .wrap { max-width: 1020px; margin: 0 auto; }
  header {
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start;
    gap: 16px; margin-bottom: 24px; padding-bottom: 20px; border-bottom: 1px solid var(--border);
  }
  h1 { margin: 0 0 6px; font-size: 24px; font-weight: 700; }
  h2 { margin: 0 0 14px; font-size: 17px; font-weight: 600; }
  h3 { margin: 20px 0 10px; font-size: 15px; font-weight: 600; color: var(--muted); }
  .sub { color: var(--muted); font-size: 13px; }
  .badge {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
    border-radius: 999px; font-size: 12px; font-weight: 600;
  }
  .badge-peak { background: var(--warn-bg); color: var(--warn); border: 1px solid rgba(245,158,11,0.35); }
  .badge-off { background: var(--ok-bg); color: var(--ok); border: 1px solid rgba(34,197,94,0.35); }
  .badge-err { background: var(--err-bg); color: var(--err); border: 1px solid rgba(239,68,68,0.35); }
  .rates-box {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 12px 16px; font-size: 13px; min-width: 280px;
  }
  .rates-box div + div { margin-top: 4px; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 14px;
    padding: 20px; margin-bottom: 20px;
  }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  input[type="text"], input[type="number"], input[type="password"] {
    flex: 1 1 220px; background: var(--card-2); border: 1px solid var(--border);
    color: var(--text); border-radius: 8px; padding: 10px 12px; font-size: 14px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  input:focus { outline: 2px solid var(--accent); border-color: transparent; }
  button {
    background: var(--accent-2); color: #fff; border: none; border-radius: 8px;
    padding: 10px 16px; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: var(--accent); color: #0f172a; }
  button.ghost { background: transparent; border: 1px solid var(--border); color: var(--text); padding: 6px 10px; font-size: 12px; }
  button.ghost:hover { border-color: var(--accent); color: var(--accent); background: transparent; }
  .msg { margin-top: 12px; padding: 10px 12px; border-radius: 8px; font-size: 13px; display: none; }
  .msg.show { display: block; }
  .msg.ok { background: var(--ok-bg); color: #86efac; border: 1px solid rgba(34,197,94,0.35); }
  .msg.err { background: var(--err-bg); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-top: 14px; }
  .kpi {
    background: var(--card-2); border: 1px solid var(--border); border-radius: 10px; padding: 14px;
  }
  .kpi.big { border-color: rgba(56,189,248,0.5); background: rgba(2,132,199,0.12); grid-column: span 2; }
  @media (max-width: 600px) { .kpi.big { grid-column: span 1; } }
  .kpi-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .kpi-val { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .kpi.big .kpi-val { font-size: 30px; color: var(--accent); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); white-space: nowrap; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  td.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .table-wrap { overflow-x: auto; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>公益 AI 服务中心</h1>
      <div class="sub" style="margin-top:4px">API 端点：<code style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--accent);background:var(--card-2);padding:2px 6px;border-radius:6px;border:1px solid var(--border)">https://g.kw92.cyou/v1</code></div>
      <div class="sub">模型：<strong>gemini-helium</strong>（472K 上下文 / 64K 输出 / 常开单档思考）</div>
      <div class="sub" style="margin-top:4px">事件溯源账本（append-only JSONL） · 累计记账总额不可重置</div>
    </div>
    <div class="rates-box" id="ratesBox">
      <div class="row" style="justify-content:space-between">
        <span id="periodBadge" class="badge badge-off">加载中…</span>
        <span class="sub" id="bjTime"></span>
      </div>
      <div class="sub" id="activeRates">当前扣减率 (deepseek-flash)：加载中…</div>
      <div class="sub" style="font-size:11px">V4.1-Flash 官方参考 (每 1M tokens)：空闲 0.02/1.00/4.00 · 高峰 0.04/2.00/8.00</div>
      <div class="sub" style="font-size:11px">峰谷规则：北京时间工作日 09:00-12:00、14:00-18:00，其余时间及法定节假日消耗减半</div>
    </div>
  </header>

  <section class="card">
    <h2>公开额度查询</h2>
    <div class="row">
      <input type="text" id="queryUuid" placeholder="填入你的 API UUID 查询剩余额度" />
      <button id="btnQuery">查询额度</button>
    </div>
    <div id="queryMsg" class="msg"></div>
    <div id="queryResult" class="hidden">
      <div class="grid">
        <div class="kpi"><div class="kpi-label">剩余额度</div><div class="kpi-val" id="qBalance">0.00</div></div>
        <div class="kpi"><div class="kpi-label">累计记账</div><div class="kpi-val" id="qRecharged">0.00</div></div>
        <div class="kpi"><div class="kpi-label">累计使用</div><div class="kpi-val" id="qSpent">0.00</div></div>
        <div class="kpi"><div class="kpi-label">调用次数</div><div class="kpi-val" id="qCount">0</div></div>
        <div class="kpi"><div class="kpi-label">状态</div><div class="kpi-val" style="font-size:16px" id="qStatus">-</div></div>
      </div>
      <h3>记账记录</h3>
      <div class="table-wrap"><table><thead><tr><th>时间</th><th>额度</th><th>备注</th></tr></thead><tbody id="qRechargesTbody"></tbody></table></div>
      <h3>调用扣减记录</h3>
      <div class="table-wrap"><table><thead><tr><th>时间</th><th>模型</th><th>时段</th><th>输入 (总/命中/未命中)</th><th>输出 (完成/思考)</th><th>使用</th></tr></thead><tbody id="qUsagesTbody"></tbody></table></div>
    </div>
  </section>

  <section class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:12px">
      <h2 style="margin:0">管理员后台</h2>
      <div class="row hidden" id="adminHeaderBtns">
        <button class="ghost" id="btnRefresh">刷新数据</button>
        <button class="ghost" id="btnLogout">退出登录</button>
      </div>
    </div>

    <div id="adminLoginBox">
      <div class="row">
        <input type="password" id="rootUuidInput" placeholder="输入 Root UUID 管理员登录" />
        <button id="btnAdminLogin">登录</button>
      </div>
      <div id="adminLoginMsg" class="msg"></div>
    </div>

    <div id="adminPanel" class="hidden">
      <div class="grid">
        <div class="kpi big">
          <div class="kpi-label">累计记账总额（仅记账，不可重置，含管理员自身与所有用户）</div>
          <div class="kpi-val" id="aTotalRecharged">0.00</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">累计使用</div>
          <div class="kpi-val" id="aTotalSpent">0.00</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">账户总额度</div>
          <div class="kpi-val" id="aTotalBalance">0.00</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">活跃 Key 数 / JSONL 事件数</div>
          <div class="kpi-val" style="font-size:18px" id="aCounts">0 / 0</div>
        </div>
      </div>

      <h3>记账</h3>
      <div class="row">
        <input type="text" id="rechargeUuid" placeholder="留空则自动生成新 UUID" />
        <input type="number" id="rechargeAmount" placeholder="记账额度（支持负数）" step="0.01" style="max-width:180px" />
        <input type="text" id="rechargeNote" placeholder="备注（可选）" style="max-width:200px" />
        <button id="btnRecharge">确认记账</button>
      </div>
      <div id="rechargeMsg" class="msg"></div>

      <h3>全部 UUID 账户</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>UUID</th><th>额度</th><th>累计记账</th><th>累计使用</th><th>请求数</th><th>状态</th><th>操作</th></tr></thead>
          <tbody id="keysTbody"></tbody>
        </table>
      </div>

      <h3>最近记账流水（追加写，不可删除）</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>时间</th><th>目标 UUID</th><th>额度</th><th>类型</th><th>备注</th></tr></thead>
          <tbody id="rechargesTbody"></tbody>
        </table>
      </div>

      <h3>最近调用扣减流水</h3>
      <div class="table-wrap">
        <table>
          <thead><tr><th>时间</th><th>UUID</th><th>模型</th><th>时段</th><th>输入(命中/未命中)</th><th>输出(含思考)</th><th>扣减</th></tr></thead>
          <tbody id="usagesTbody"></tbody>
        </table>
      </div>
    </div>
  </section>
</div>

<script>
(function() {
  const SESSION_KEY = "zlite_admin_root_uuid";
  const $ = (id) => document.getElementById(id);
  const showMsg = (el, text, ok) => {
    el.textContent = text;
    el.className = "msg show " + (ok ? "ok" : "err");
  };
  const clearMsg = (el) => { el.className = "msg"; el.textContent = ""; };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  const fmtTime = (iso) => { try { return new Date(iso).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }); } catch { return iso || ""; } };
  const fmtSigned = (cny) => { const s = String(cny ?? "0.00"); return s.startsWith("-") ? s : "+" + s; };

  async function loadPricing() {
    try {
      const r = await fetch("/api/pricing");
      const d = await r.json();
      const badge = $("periodBadge");
      badge.textContent = d.isPeak ? "当前：高峰时段" : "当前：空闲消耗减半";
      badge.className = "badge " + (d.isPeak ? "badge-peak" : "badge-off");
      $("bjTime").textContent = d.beijingTime || "";
      $("activeRates").textContent = "当前扣减率 (" + d.tier + ")：命中 " + d.rates.cacheHit + " / 未命中 " + d.rates.cacheMiss + " / 输出 " + d.rates.output + " (每百万 tokens)";
    } catch {}
  }

  async function queryBalance() {
    clearMsg($("queryMsg"));
    const uuid = $("queryUuid").value.trim();
    if (!uuid) { showMsg($("queryMsg"), "请输入 UUID", false); return; }
    try {
      const r = await fetch("/api/balance?uuid=" + encodeURIComponent(uuid));
      const d = await r.json();
      if (!r.ok) {
        $("queryResult").classList.add("hidden");
        showMsg($("queryMsg"), d.error?.message || "查询失败", false);
        return;
      }
      $("qBalance").textContent = "" + d.balanceCny;
      $("qRecharged").textContent = "" + d.rechargedCny;
      $("qSpent").textContent = "" + d.spentCny;
      $("qCount").textContent = String(d.requestCount);
      const st = $("qStatus");
      if (d.status === "active") {
        st.innerHTML = '<span class="badge badge-off">正常</span>';
      } else {
        st.innerHTML = '<span class="badge badge-err">记账额度不足</span>';
      }
      $("qRechargesTbody").innerHTML = (d.recentRecharges || []).map((rec) => "<tr><td>" + esc(fmtTime(rec.ts)) + "</td><td>" + esc(fmtSigned(rec.amountCny)) + "</td><td>" + esc(rec.note) + "</td></tr>").join("") || "<tr><td colspan=3 class=sub>暂无记账记录</td></tr>";
      $("qUsagesTbody").innerHTML = (d.recentUsages || []).map((u) => { const miss = Math.max(0, (u.promptTokens || 0) - (u.cachedTokens || 0)); const pb = u.isPeak ? '<span class="badge badge-peak" style="padding:1px 6px;font-size:11px">高峰</span>' : '<span class="badge badge-off" style="padding:1px 6px;font-size:11px">空闲</span>'; return "<tr><td>" + esc(fmtTime(u.ts)) + "</td><td>" + esc(u.model) + "</td><td>" + pb + "</td><td>" + esc(u.promptTokens) + " / " + esc(u.cachedTokens) + " / " + esc(miss) + "</td><td>" + esc(u.completionTokens) + " / " + esc(u.reasoningTokens) + "</td><td>-" + esc(u.costCny) + "</td></tr>"; }).join("") || "<tr><td colspan=6 class=sub>暂无调用扣减记录</td></tr>";
      $("queryResult").classList.remove("hidden");
      if (!d.exists) showMsg($("queryMsg"), "该 UUID 暂无记账记录，当前记账额度 0.00，无法调用 API。", false);
    } catch (e) {
      showMsg($("queryMsg"), "网络错误：" + e.message, false);
    }
  }

  function renderOverview(d) {
    $("aTotalRecharged").textContent = "" + d.totalRechargedCny;
    $("aTotalSpent").textContent = "" + d.totalSpentCny;
    $("aTotalBalance").textContent = "" + d.totalBalanceCny;
    $("aCounts").textContent = d.keyCount + " / " + d.eventCount;

    $("keysTbody").innerHTML = (d.keys || []).map((k) =>
      '<tr>' +
      '<td class="mono">' + esc(k.uuid) + (k.isRoot ? ' <span class="badge badge-peak" style="padding:1px 6px;font-size:10px">Root</span>' : '') + '</td>' +
      '<td>' + esc(k.balanceCny) + '</td>' +
      '<td>' + esc(k.rechargedCny) + '</td>' +
      '<td>' + esc(k.spentCny) + '</td>' +
      '<td>' + esc(k.requestCount) + '</td>' +
      '<td>' + (k.status === "active" ? '<span class="badge badge-off">正常</span>' : '<span class="badge badge-err">额度不足</span>') + '</td>' +
      '<td><button class="ghost" data-fill="' + esc(k.uuid) + '">填入记账</button></td>' +
      '</tr>'
    ).join("") || '<tr><td colspan="7" class="sub">暂无账户</td></tr>';

    document.querySelectorAll("[data-fill]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("rechargeUuid").value = btn.getAttribute("data-fill");
        $("rechargeAmount").focus();
      });
    });

    $("rechargesTbody").innerHTML = (d.recentRecharges || []).map((r) =>
      '<tr>' +
      '<td>' + esc(fmtTime(r.ts)) + '</td>' +
      '<td class="mono">' + esc(r.targetUuid) + '</td>' +
      '<td>' + esc(fmtSigned(r.amountCny)) + '</td>' +
      '<td>' + (r.isNewUuid ? "新生成" : (r.amountNano < 0 ? "负数扣减" : "已有账户")) + '</td>' +
      '<td>' + esc(r.note) + '</td>' +
      '</tr>'
    ).join("") || '<tr><td colspan="5" class="sub">暂无记账记录</td></tr>';

    $("usagesTbody").innerHTML = (d.recentUsages || []).map((u) => {
      const miss = Math.max(0, (u.promptTokens || 0) - (u.cachedTokens || 0));
      return '<tr>' +
        '<td>' + esc(fmtTime(u.ts)) + '</td>' +
        '<td class="mono">' + esc(u.uuid) + '</td>' +
        '<td>' + esc(u.model) + '</td>' +
        '<td>' + (u.isPeak ? "高峰" : "空闲") + '</td>' +
        '<td>' + esc(u.cachedTokens) + ' / ' + esc(miss) + '</td>' +
        '<td>' + esc(u.completionTokens) + ' (' + esc(u.reasoningTokens) + ')</td>' +
        '<td>-' + esc(u.costCny) + '</td>' +
        '</tr>';
    }).join("") || '<tr><td colspan="7" class="sub">暂无调用记录</td></tr>';
  }

  async function loadAdminOverview(token) {
    clearMsg($("adminLoginMsg"));
    try {
      const r = await fetch("/api/admin/overview", {
        method: "POST",
        headers: { "Authorization": "Bearer " + token },
      });
      const d = await r.json();
      if (!r.ok) {
        sessionStorage.removeItem(SESSION_KEY);
        $("adminPanel").classList.add("hidden");
        $("adminHeaderBtns").classList.add("hidden");
        $("adminLoginBox").classList.remove("hidden");
        showMsg($("adminLoginMsg"), d.error?.message || "管理员鉴权失败", false);
        return false;
      }
      sessionStorage.setItem(SESSION_KEY, token);
      $("adminLoginBox").classList.add("hidden");
      $("adminPanel").classList.remove("hidden");
      $("adminHeaderBtns").classList.remove("hidden");
      renderOverview(d);
      return true;
    } catch (e) {
      showMsg($("adminLoginMsg"), "网络错误：" + e.message, false);
      return false;
    }
  }

  async function doRecharge() {
    clearMsg($("rechargeMsg"));
    const token = sessionStorage.getItem(SESSION_KEY) || "";
    if (!token) { showMsg($("rechargeMsg"), "请先登录管理员", false); return; }
    const targetUuid = $("rechargeUuid").value.trim();
    const amountCny = $("rechargeAmount").value.trim();
    const note = $("rechargeNote").value.trim();
    if (!amountCny) { showMsg($("rechargeMsg"), "请输入记账额度", false); return; }
    try {
      const r = await fetch("/api/admin/recharge", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
        body: JSON.stringify({ targetUuid, amountCny, note }),
      });
      const d = await r.json();
      if (!r.ok) { showMsg($("rechargeMsg"), d.error?.message || "记账失败", false); return; }
      const msgEl = $("rechargeMsg");
      msgEl.className = "msg show ok";
      const isNeg = d.event.amountNano < 0;
      const label = isNeg ? "已扣减账户额度" : (d.isNewUuid ? "已生成新 UUID 并记账" : "已向账户记账");
      msgEl.innerHTML = esc(label) + ' <strong class="mono">' + esc(d.uuid) + '</strong> ' + esc(fmtSigned(d.event.amountCny ?? d.amountCny ?? amountCny)) +
        ' · 累计总额 ' + esc(d.totalRechargedCny) +
        ' <button class="ghost" id="btnCopyUuid" style="margin-left:8px">复制 UUID</button>';
      $("btnCopyUuid").addEventListener("click", () => {
        navigator.clipboard?.writeText(d.uuid).then(() => { $("btnCopyUuid").textContent = "已复制"; });
      });
      $("rechargeAmount").value = "";
      $("rechargeNote").value = "";
      if (d.isNewUuid) $("rechargeUuid").value = "";
      await loadAdminOverview(token);
    } catch (e) {
      showMsg($("rechargeMsg"), "网络错误：" + e.message, false);
    }
  }

  $("btnQuery").addEventListener("click", queryBalance);
  $("queryUuid").addEventListener("keydown", (e) => { if (e.key === "Enter") queryBalance(); });
  $("btnAdminLogin").addEventListener("click", () => {
    const t = $("rootUuidInput").value.trim();
    if (!t) { showMsg($("adminLoginMsg"), "请输入 Root UUID", false); return; }
    loadAdminOverview(t);
  });
  $("rootUuidInput").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btnAdminLogin").click(); });
  $("btnRefresh").addEventListener("click", () => {
    const t = sessionStorage.getItem(SESSION_KEY) || "";
    if (t) loadAdminOverview(t);
    loadPricing();
  });
  $("btnLogout").addEventListener("click", () => {
    sessionStorage.removeItem(SESSION_KEY);
    $("rootUuidInput").value = "";
    $("adminPanel").classList.add("hidden");
    $("adminHeaderBtns").classList.add("hidden");
    $("adminLoginBox").classList.remove("hidden");
  });
  $("btnRecharge").addEventListener("click", doRecharge);

  loadPricing();
  setInterval(loadPricing, 30000);
  const saved = sessionStorage.getItem(SESSION_KEY);
  if (saved) loadAdminOverview(saved);
})();
</script>
</body>
</html>`;
}
