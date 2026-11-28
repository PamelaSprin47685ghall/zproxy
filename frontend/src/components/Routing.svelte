<script>
  import { fmtInt, fmtTime } from '../lib/data.js'

  let { routing, raw = null, receivedAt = null, nowMs = Date.now() } = $props()

  const PERF_ORDER = ['M13', 'M14', 'M15', 'M16', 'M17', 'M18', 'M19']
  const PRIMARY_LABELS = { period: '时段', inFlight: '在途请求', channels: '通道', tokens: 'Token 账本' }
  const STATE_LABELS = { alive: '可用', cooling: '冷却', busy: '繁忙', loading: '载入中', empty: '无通道', unknown: '待检查' }
  const FILTERS = [{ key: 'all', label: '全部路由' }, { key: 'attention', label: '需关注' }]

  let subtab = $state('')
  let filter = $state('all')
  let routeQuery = $state('')
  let runtimeOnlyIssues = $state(false)
  let expandedRoutes = $state({})
  let initializedExpand = $state(false)
  let copied = $state('')

  const metrics = $derived(routing?.metrics ?? [])
  const byId = $derived(new Map(metrics.map((metric) => [metric.id, metric])))
  const routes = $derived(routing?.routes ?? null)
  const windows = $derived(groupWindows(metrics))

  const tiles = $derived(
    (routing?.overview?.primary ?? []).map((tile) => ({
      key: tile.key,
      label: PRIMARY_LABELS[tile.key] ?? tile.key,
      items: (tile.metricIds ?? []).map((id) => byId.get(id)).filter(Boolean),
      detail: (tile.detailMetricIds ?? []).map((id) => byId.get(id)).filter(Boolean),
    })),
  )

  const attentionCount = $derived((routes ?? []).filter(needsAttention).length)

  const runtimeIssueCount = $derived.by(() => {
    let count = 0
    for (const w of routing?.workers ?? []) { if (w.stale) count += 1 }
    for (const h of routing?.health?.rows ?? []) { if (h.health !== 'alive') count += 1 }
    return count
  })

  const subtabs = $derived.by(() => {
    const list = []
    if (routes !== null) {
      list.push({ key: 'routes', label: '路由与通道', count: routes.length, warn: attentionCount })
    }
    if (routing?.diagnostics) {
      list.push({ key: 'diagnostics', label: '模型诊断', count: routing.diagnostics.rows?.length ?? null, warn: 0 })
    }
    const hasRuntime = routing?.workers !== null
      || (routing?.capacity && routing.capacity.rows !== null)
      || (routing?.health && routing.health.rows !== null)
    if (hasRuntime) {
      list.push({ key: 'runtime', label: '进程与账号', count: null, warn: runtimeIssueCount })
    }
    if (routing?.tokenTotals || windows.length > 0) {
      list.push({ key: 'ledger', label: 'Token 与口径', count: null, warn: 0 })
    }
    if (routes === null && (routing?.aggregate?.length ?? 0) > 0) {
      list.push({ key: 'legacy', label: '聚合投影', count: routing.aggregate.length, warn: 0 })
    }
    return list
  })

  const activeSubtab = $derived(
    subtabs.some((t) => t.key === subtab) ? subtab : (subtabs[0]?.key ?? ''),
  )

  // Smart default expansion: expand routes that need attention, or all routes if <= 2.
  $effect(() => {
    if (!initializedExpand && Array.isArray(routes) && routes.length > 0) {
      const next = {}
      const expandAllByDefault = routes.length <= 2
      for (const route of routes) {
        if (expandAllByDefault || needsAttention(route)) next[route.id] = true
      }
      expandedRoutes = next
      initializedExpand = true
    }
  })

  function needsAttention(route) {
    if (route.state !== 'alive') return true
    return route.channels.some((channel) => channel.units.some((unit) => unit.stale || unit.health !== 'alive'))
  }

  function channelHasIssue(channel) {
    return channel.units.some((unit) => unit.stale || unit.health !== 'alive')
  }

  function matchesQuery(route, q) {
    if (!q) return true
    if (route.title.toLowerCase().includes(q) || route.id.toLowerCase().includes(q)) return true
    return route.channels.some((ch) =>
      ch.model.toLowerCase().includes(q)
      || ch.units.some((u) => u.displayName.toLowerCase().includes(q) || (u.provider ?? '').toLowerCase().includes(q)),
    )
  }

  const visibleRoutes = $derived.by(() => {
    const q = routeQuery.trim().toLowerCase()
    return (routes ?? []).filter((route) => {
      if (filter === 'attention' && !needsAttention(route)) return false
      return matchesQuery(route, q)
    })
  })

  const allExpanded = $derived(
    visibleRoutes.length > 0 && visibleRoutes.every((route) => Boolean(expandedRoutes[route.id])),
  )

  function toggleRoute(id) {
    expandedRoutes = { ...expandedRoutes, [id]: !expandedRoutes[id] }
  }

  function toggleAllRoutes() {
    const target = !allExpanded
    const next = { ...expandedRoutes }
    for (const route of visibleRoutes) next[route.id] = target
    expandedRoutes = next
  }

  function resetRouteFilters() {
    routeQuery = ''
    filter = 'all'
  }

  const filteredWorkers = $derived(
    (routing?.workers ?? []).filter((w) => !runtimeOnlyIssues || w.stale),
  )
  const filteredHealth = $derived(
    (routing?.health?.rows ?? []).filter((r) => !runtimeOnlyIssues || r.health !== 'alive'),
  )
  const filteredCapacity = $derived(
    (routing?.capacity?.rows ?? []).filter((r) => !runtimeOnlyIssues || r.stale || (r.max > 0 && r.held >= r.max)),
  )

  function groupWindows(list) {
    const groups = new Map()
    for (const metric of list) {
      if (!groups.has(metric.window)) groups.set(metric.window, [])
      groups.get(metric.window).push(metric)
    }
    return [...groups.entries()].map(([label, items]) => ({ label, items }))
  }

  function flatten(node, depth = 0, out = []) {
    if (!node) return out
    out.push({ ...node, depth: Math.min(depth, 6) })
    for (const child of node.children ?? []) flatten(child, depth + 1, out)
    return out
  }

  function past(iso) {
    if (typeof iso !== 'string') return null
    const at = new Date(iso).getTime()
    if (Number.isNaN(at)) return null
    const seconds = Math.max(0, Math.round((nowMs - at) / 1000))
    if (seconds < 60) return `${seconds} 秒前`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes} 分钟前`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours} 小时前`
    return `${Math.floor(hours / 24)} 天前`
  }

  function ahead(iso) {
    if (typeof iso !== 'string') return null
    const at = new Date(iso).getTime()
    if (Number.isNaN(at)) return null
    const seconds = Math.round((at - nowMs) / 1000)
    if (seconds <= 0) return '即将'
    if (seconds < 60) return `${seconds} 秒后`
    const minutes = Math.ceil(seconds / 60)
    if (minutes < 60) return `${minutes} 分钟后`
    return `${Math.round(minutes / 60)} 小时后`
  }

  function loadText(capacity) {
    if (capacity === null) return null
    if (capacity.max === 0) return `${fmtInt(capacity.held ?? 0)}/不限`
    return `${fmtInt(capacity.held ?? 0)}/${fmtInt(capacity.max)}`
  }

  async function copyRoutingJson() {
    if (raw === null) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(raw, null, 2))
      copied = '已复制'
    } catch {
      copied = '复制失败'
    }
    setTimeout(() => { copied = '' }, 2_000)
  }
</script>

{#if routing.available === false}
  <section class="card unavailable-card" role="status">
    <div class="card-head tight">
      <div>
        <h2>{routing.reason ?? '路由统计暂不可用'}</h2>
        <p>{raw?.detail ?? '当前节点未启用 OMP 路由插件，或远端暂未返回路由快照。用量统计不受影响。'}</p>
      </div>
    </div>
  </section>
{:else}
  {#if routing.notices && routing.notices.length > 0}
    <div class="notices" role="status">
      {#each routing.notices as notice, index (notice.code ?? index)}
        <div class="notice {notice.level ?? 'info'}">
          <strong>{notice.title ?? '提示'}</strong><span>{notice.message}</span>
        </div>
      {/each}
    </div>
  {/if}

  {#if tiles.length > 0}
    <div class="tiles">
      {#each tiles as tile (tile.key)}
        <section class="tile">
          <h2>{tile.label}</h2>
          {#each tile.items as item (item.id)}
            <p class="tile-big" class:quiet={!item.available}>{item.value}</p>
            <p class="tile-label">{item.label}{#if item.reason}<span class="tile-reason">{item.reason}</span>{/if}</p>
          {/each}
          {#if tile.detail.length > 0}
            <dl class="tile-detail">
              {#each tile.detail as item (item.id)}
                <div><dt>{item.label}</dt><dd>{item.value}</dd></div>
              {/each}
            </dl>
          {/if}
        </section>
      {/each}
    </div>
  {/if}

  {#if routing.meta.length > 0}
    <dl class="route-meta">
      {#each routing.meta as item}
        <div><dt>{item.label}</dt><dd>{item.value}</dd></div>
      {/each}
    </dl>
  {/if}

  {#if subtabs.length > 0}
    <div class="subnav-bar">
      <div class="subtabs" role="tablist" aria-label="路由观测分区">
        {#each subtabs as item (item.key)}
          <button
            type="button"
            role="tab"
            class="subtab"
            class:active={activeSubtab === item.key}
            aria-selected={activeSubtab === item.key}
            onclick={() => { subtab = item.key }}
          >
            <span>{item.label}</span>
            {#if item.count !== null}
              <span class="subtab-count">{item.count}</span>
            {/if}
            {#if item.warn > 0}
              <span class="chip-count" title="{item.warn} 项需关注">{item.warn}</span>
            {/if}
          </button>
        {/each}
      </div>
      {#if raw !== null}
        <button type="button" class="ghost" onclick={copyRoutingJson} title="复制路由 JSON 快照">
          {copied || '复制 JSON'}
        </button>
      {/if}
    </div>
  {/if}

  {#if activeSubtab === 'routes' && routes !== null}
    <section class="section" aria-label="运行路由">
      <div class="route-toolbar">
        <label class="search">
          <span class="sr">搜索路由、模型或账号</span>
          <input type="search" placeholder="搜索路由、模型或账号…" bind:value={routeQuery} />
        </label>
        <div class="chips" role="group" aria-label="路由筛选">
          {#each FILTERS as option (option.key)}
            <button
              type="button"
              class="chip"
              class:active={filter === option.key}
              aria-pressed={filter === option.key}
              onclick={() => { filter = option.key }}
            >
              {option.label}
              {#if option.key === 'attention' && attentionCount > 0}
                <span class="chip-count">{attentionCount}</span>
              {/if}
            </button>
          {/each}
        </div>
        {#if visibleRoutes.length > 0}
          <button type="button" class="ghost expand-all" onclick={toggleAllRoutes}>
            {allExpanded ? '全部收起' : '全部展开'}
          </button>
        {/if}
      </div>

      {#if visibleRoutes.length === 0}
        <div class="absent-row">
          <span>
            {routeQuery.trim()
              ? '没有匹配当前关键词的路由、模型或账号。'
              : filter === 'attention' ? '所有路由与账号目前均处于可用状态。' : '服务端报告了 0 条路由。'}
          </span>
          {#if routeQuery.trim() || filter !== 'all'}
            <button type="button" class="link" onclick={resetRouteFilters}>重置筛选</button>
          {/if}
        </div>
      {:else}
        {#each visibleRoutes as route (route.id)}
          {@const isOpen = Boolean(expandedRoutes[route.id])}
          <article class="route" class:route-warn={needsAttention(route)}>
            <button
              type="button"
              class="route-summary-btn"
              aria-expanded={isOpen}
              onclick={() => toggleRoute(route.id)}
            >
              <div class="route-head-inner">
                <div class="route-title">
                  <h3>{route.title}</h3>
                  <code class="route-id">{route.id}</code>
                  <span class="route-strategy-inline">{route.strategy}</span>
                </div>
                <div class="route-facts">
                  <span class="badge {route.state}">{STATE_LABELS[route.state] ?? route.state}</span>
                  <span class="route-count"><b>{fmtInt(route.available)}</b> / {fmtInt(route.totalUnits)} 可用</span>
                  {#if route.totalUnits > 0}
                    <progress class="route-meter" max={route.totalUnits} value={route.available} aria-hidden="true"></progress>
                  {/if}
                  <span class="route-chev" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                </div>
              </div>

              {#if route.channels.length > 0 && !isOpen}
                <div class="channel-strip">
                  {#each route.channels as channel (channel.id ?? channel.model)}
                    <span class="channel-pill" class:issue={channelHasIssue(channel)}>
                      <span class="cp-model">{channel.model}</span>
                      {#if channel.effort && channel.effort !== '—'}<span class="cp-meta">{channel.effort}</span>{/if}
                      <span class="cp-count">{fmtInt(channel.available)}/{fmtInt(channel.totalUnits)}</span>
                      {#if channel.metrics.M13?.available}<span class="cp-meta">{channel.metrics.M13.value}</span>{/if}
                    </span>
                  {/each}
                </div>
              {/if}
            </button>

            {#if isOpen}
              {#if route.graph}
                <details class="strategy-fold">
                  <summary>策略树（{route.strategy}）</summary>
                  <div class="strategy">
                    <ol class="tree">
                      {#each flatten(route.graph) as node, index (index)}
                        <li class="node depth-{node.depth}">
                          {#if node.type === 'model'}
                            <span class="node-model">{node.label}</span>
                            {#if node.effort}<span class="node-tag">{node.effort}</span>{/if}
                            {#if node.tier}<span class="node-tag">{node.tier}</span>{/if}
                            {#if node.offPeakOnly}<span class="node-tag warn">仅闲时</span>{/if}
                          {:else}
                            <span class="node-op">{node.label}</span><span class="node-type">{node.type}</span>
                          {/if}
                        </li>
                      {/each}
                    </ol>
                  </div>
                </details>
              {/if}

              <div class="channels">
                {#each route.channels as channel (channel.id ?? channel.model)}
                  <section class="channel">
                    <div class="channel-head">
                      <h4>{channel.model}</h4>
                      {#if channel.effort && channel.effort !== '—'}<span class="channel-effort">{channel.effort}</span>{/if}
                      <span class="channel-count"><b>{fmtInt(channel.available)}</b> / {fmtInt(channel.totalUnits)} 可用</span>
                    </div>
                    <dl class="channel-metrics">
                      {#each PERF_ORDER as id (id)}
                        {@const metric = channel.metrics[id]}
                        {#if metric}
                          <div class:quiet={!metric.available}>
                            <dt title={metric.reason ?? metric.window}>{metric.label}</dt>
                            <dd>{metric.value}</dd>
                          </div>
                        {/if}
                      {/each}
                    </dl>
                    {#if channel.units.length > 0}
                      <ul class="units">
                        {#each channel.units as unit (unit.unitRef ?? unit.displayName)}
                          <li class="unit {unit.health}" class:stale={unit.stale}>
                            <span class="unit-name">{unit.displayName}</span>
                            <span class="unit-health">{unit.healthLabel}</span>
                            {#if loadText(unit.capacity)}<span class="unit-load">{loadText(unit.capacity)}</span>{/if}
                            {#if unit.reason}<span class="unit-reason">{unit.reason}</span>{/if}
                            {#if past(unit.coolingSince)}<span class="unit-since">冷却 {past(unit.coolingSince)}</span>{/if}
                            {#if ahead(unit.nextProbeAt)}<span class="unit-next">探测 {ahead(unit.nextProbeAt)}</span>{/if}
                            {#if unit.stale}<span class="unit-stale">心跳过期</span>{/if}
                          </li>
                        {/each}
                      </ul>
                    {/if}
                  </section>
                {/each}
              </div>
            {/if}
          </article>
        {/each}
      {/if}
    </section>
  {/if}

  {#if activeSubtab === 'diagnostics' && routing.diagnostics}
    <section class="section" aria-labelledby="diagnostics-heading">
      <div class="section-head">
        <div>
          <h2 id="diagnostics-heading">模型耗时诊断</h2>
          <p>近 {routing.diagnostics.windowMinutes ?? '—'} 分钟滚动窗口；完整样本与删失样本分列统计。</p>
        </div>
      </div>
      {#if routing.diagnostics.available === false}
        <p class="absent">{routing.diagnostics.reason ?? '服务端未提供诊断样本。'}</p>
      {:else if !routing.diagnostics.rows || routing.diagnostics.rows.length === 0}
        <p class="absent">窗口内暂无可用样本。</p>
      {:else}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap" tabindex="0" role="region" aria-label="模型耗时诊断">
          <table class="data-table">
            <thead><tr>
              <th scope="col">模型</th><th scope="col" class="is-numeric">完整</th><th scope="col" class="is-numeric">删失</th>
              <th scope="col" class="is-numeric">升级前混合</th><th scope="col" class="is-numeric">完整耗时均值</th>
              <th scope="col" class="is-numeric">TTFT 样本</th><th scope="col" class="is-numeric">速度样本</th><th scope="col" class="is-numeric">tokens/s</th>
            </tr></thead>
            <tbody>
              {#each routing.diagnostics.rows as row (row.model)}
                <tr>
                  <th scope="row" class="mono">{row.model}</th>
                  <td class="is-numeric">{fmtInt(row.complete)}</td>
                  <td class="is-numeric">{fmtInt(row.imputed)}</td>
                  <td class="is-numeric">{fmtInt(row.legacyMixed)}</td>
                  <td class="is-numeric">{row.meanText ?? (row.meanMs === null ? '—' : `${fmtInt(row.meanMs)} ms`)}</td>
                  <td class="is-numeric">{fmtInt(row.ttft)}</td>
                  <td class="is-numeric">{fmtInt(row.speed)}</td>
                  <td class="is-numeric">{row.tokensPerSecond === null ? '—' : row.tokensPerSecond.toFixed(1)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </section>
  {/if}

  {#if activeSubtab === 'runtime'}
    <section class="section" aria-label="进程与账号状态">
      <div class="section-head">
        <div>
          <h2>进程与账号状态</h2>
          <p>工作进程心跳、账号健康与共享池并发租约。</p>
        </div>
        <button
          type="button"
          class="chip"
          class:active={runtimeOnlyIssues}
          aria-pressed={runtimeOnlyIssues}
          onclick={() => { runtimeOnlyIssues = !runtimeOnlyIssues }}
        >
          仅看异常/过期
          {#if runtimeIssueCount > 0}<span class="chip-count">{runtimeIssueCount}</span>{/if}
        </button>
      </div>

      {#if routing.workers !== null}
        {#if filteredWorkers.length === 0}
          <p class="absent">{runtimeOnlyIssues ? '所有工作进程心跳正常。' : '服务端报告了 0 个工作进程。'}</p>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap" tabindex="0" role="region" aria-label="工作进程明细">
            <table class="data-table">
              <caption>工作进程（{filteredWorkers.length}）</caption>
              <thead><tr><th scope="col">进程</th><th scope="col">响应者</th><th scope="col" class="is-numeric">在途</th><th scope="col">目录就绪</th><th scope="col" class="is-numeric">心跳</th><th scope="col">构建</th></tr></thead>
              <tbody>
                {#each filteredWorkers as worker, index (worker.worker ?? index)}
                  <tr class:stale={worker.stale}>
                    <th scope="row" class="mono">{worker.worker}</th>
                    <td class="mono">{worker.answeredBy ?? '—'}</td>
                    <td class="is-numeric">{fmtInt(worker.inFlight)}</td>
                    <td>{worker.catalogReady ? '已就绪' : '加载中'}</td>
                    <td class="is-numeric">{worker.ageMs === null ? '—' : `${(worker.ageMs / 1000).toFixed(1)} s`}</td>
                    <td class="mono">{worker.buildVersion ?? '—'}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      {/if}

      {#if routing.health && routing.health.rows !== null}
        {#if routing.health.available === false}
          <p class="absent">{routing.health.reason ?? '服务端未提供健康视图。'}</p>
        {:else if filteredHealth.length === 0}
          <p class="absent">{runtimeOnlyIssues ? '所有账号均处于可用状态。' : '当前没有账号健康记录。'}</p>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap" tabindex="0" role="region" aria-label="账号健康">
            <table class="data-table">
              <caption>账号健康（{filteredHealth.length}）</caption>
              <thead><tr><th scope="col">账号</th><th scope="col">提供方</th><th scope="col">模型</th><th scope="col">健康</th><th scope="col" class="wrap">原因</th><th scope="col">下次探测</th></tr></thead>
              <tbody>
                {#each filteredHealth as row, index (index)}
                  <tr>
                    <th scope="row" class="mono">{row.displayName}</th>
                    <td>{row.provider ?? '—'}</td>
                    <td class="mono">{row.model ?? '—'}</td>
                    <td class="unit-{row.health}">{STATE_LABELS[row.health] ?? row.health}</td>
                    <td class="wrap">{row.reason ?? '—'}</td>
                    <td>{ahead(row.nextProbeAt) ?? '—'}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      {/if}

      {#if routing.capacity && routing.capacity.rows !== null}
        {#if routing.capacity.available === false}
          <p class="absent">{routing.capacity.reason ?? '服务端未提供并发租约。'}</p>
        {:else if filteredCapacity.length === 0}
          <p class="absent">{runtimeOnlyIssues ? '当前没有异常或满载的并发租约。' : '当前没有并发租约。'}</p>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap" tabindex="0" role="region" aria-label="账号并发租约">
            <table class="data-table">
              <caption>账号并发租约（{filteredCapacity.length}）</caption>
              <thead><tr><th scope="col">账号</th><th scope="col">提供方</th><th scope="col">模型</th><th scope="col">范围</th><th scope="col" class="is-numeric">已占用</th><th scope="col" class="is-numeric">上限</th><th scope="col">工作进程</th></tr></thead>
              <tbody>
                {#each filteredCapacity as row, index (index)}
                  <tr class:stale={row.stale}>
                    <th scope="row" class="mono">{row.displayName}</th>
                    <td>{row.provider ?? '—'}</td>
                    <td class="mono">{row.model ?? '—'}</td>
                    <td>{row.scope ?? '—'}</td>
                    <td class="is-numeric">{fmtInt(row.held)}</td>
                    <td class="is-numeric">{row.max === 0 ? '不限' : fmtInt(row.max)}</td>
                    <td class="mono">{row.worker ?? '—'}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      {/if}
    </section>
  {/if}

  {#if activeSubtab === 'ledger'}
    {#if routing.tokenTotals}
      <section class="section" aria-labelledby="ledger-heading">
        <div class="section-head">
          <div>
            <h2 id="ledger-heading">Token 账本</h2>
            <p>自统计纪元累计；官方标价等效值仅作参考估算，并非实际账单。</p>
          </div>
        </div>
        <dl class="ledger-totals">
          {#each routing.tokenTotals.tiers as tier (tier.key)}
            <div><dt>{tier.label}</dt><dd>{fmtInt(tier.count)}</dd></div>
          {/each}
          {#if routing.tokenTotals.official}
            <div><dt>官方标价等效</dt><dd>{routing.tokenTotals.official.amount.toFixed(2)} {routing.tokenTotals.official.currency}</dd></div>
          {/if}
        </dl>
        {#if routing.tokenTotals.complete !== null}
          <p class="ledger-note">
            上报覆盖：{fmtInt(routing.tokenTotals.complete)}{#if routing.tokenTotals.total !== null} / {fmtInt(routing.tokenTotals.total)}{/if} 个请求
            {#if routing.tokenTotals.official && routing.tokenTotals.official.priced !== null}
              · 已定价 {fmtInt(routing.tokenTotals.official.priced)} / {fmtInt(routing.tokenTotals.official.total)} 个模型
            {/if}
          </p>
        {/if}
      </section>
    {/if}

    {#if windows.length > 0}
      <section class="section" aria-labelledby="metrics-heading">
        <div class="section-head">
          <div>
            <h2 id="metrics-heading">指标明细（M01–M27）</h2>
            <p>“—” 表示服务端判定该指标当前不可用，不按 0 处理。</p>
          </div>
        </div>
        <div class="card compact">
          <div class="metrics">
            {#each windows as group (group.label)}
              <table class="metric-table">
                <caption>{group.label}</caption>
                <tbody>
                  {#each group.items as item (item.id)}
                    <tr class:quiet={!item.available}>
                      <th scope="row"><span class="m-id">{item.id}</span><span class="m-label">{item.label}</span></th>
                      <td class="m-value {item.tone}">{item.value}</td>
                      <td class="m-scope">{item.scope ?? ''}</td>
                    </tr>
                    {#if !item.available && item.reason}
                      <tr class="mt-reason"><td colspan="3">{item.reason}</td></tr>
                    {/if}
                  {/each}
                </tbody>
              </table>
            {/each}
          </div>
        </div>
      </section>
    {/if}
  {/if}

  {#if activeSubtab === 'legacy' && routes === null && routing.aggregate.length > 0}
    <section class="section" aria-labelledby="legacy-heading">
      <div class="section-head">
        <div>
          <h2 id="legacy-heading">聚合投影</h2>
          <p>当前插件仅提供聚合计数，不含逐路由与逐模型明细。</p>
        </div>
      </div>
      <div class="aggregate">
        {#each routing.aggregate as group (group.key)}
          <div class="agg-group">
            <h3>{group.label}{#if group.scope}<span class="agg-scope">{group.scope}</span>{/if}</h3>
            <dl>
              {#each group.items as item (item.label)}
                <div><dt>{item.label}</dt><dd>{item.text}</dd></div>
              {/each}
            </dl>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  <details class="card notes">
    <summary>口径说明与快照信息</summary>
    <div class="notes-body">
      <p>路由观测数据由远端 OMP 插件在共享池上聚合，脱敏输出，不含密钥、账号凭据或主机名；缺失项显示为 “—”。</p>
      <dl class="meta">
        <div><dt>快照生成</dt><dd>{fmtTime(routing.generatedAt) ?? '未提供'}</dd></div>
        <div><dt>本页读取</dt><dd>{fmtTime(receivedAt) ?? '—'}</dd></div>
        <div><dt>快照标识</dt><dd>{routing.snapshotId ?? '未提供'}</dd></div>
        <div><dt>构建版本</dt><dd>{routing.buildVersion ?? '未提供'}</dd></div>
      </dl>
    </div>
  </details>
{/if}
