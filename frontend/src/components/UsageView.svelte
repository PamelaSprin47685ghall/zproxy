<script>
  import {
    totalOf, fmtInt, fmtBytes, fmtPercent, fmtDuration, fmtTime, fmtHour,
    aggregateReportStats, sortUsers, filterUsers, buildHourlySeries, reportToCsv,
    FILTER_MODES,
  } from '../lib/data.js'

  let {
    data = null,
    raw = null,
    generatedAt = null,
    receivedAt = null,
    nowMs = Date.now(),
    autoRefresh = true,
    onOpenRouting = () => {},
  } = $props()

  const STATUS_LABELS = {
    '2xx': '2xx 成功', '3xx': '3xx 重定向', '4xx': '4xx 客户端错误',
    '5xx': '5xx 服务端错误', noResponse: '未收到响应头', other: '其他',
  }
  const VIEWS = [
    { key: 'results', label: '请求结果' },
    { key: 'traffic', label: '吞吐流量' },
    { key: 'latency', label: '平均耗时' },
  ]
  const SORTS = [
    { key: 'nickname', label: '昵称' },
    { key: 'requests', label: '请求' },
    { key: 'failed', label: '失败' },
    { key: 'averageMs', label: '平均耗时' },
    { key: 'p95', label: 'p95' },
    { key: 'traffic', label: '流量' },
    { key: 'lastSeen', label: '最近活动' },
  ]

  let expanded = $state('')
  let view = $state('results')
  let hoverBar = $state(-1)
  let pinnedBar = $state(-1)
  let query = $state('')
  let mode = $state('all')
  let sortKey = $state('requests')
  let sortDir = $state('desc')
  let copied = $state('')

  const requests = $derived(totalOf(data, 'requests'))
  const succeeded = $derived(totalOf(data, 'succeeded'))
  const failed = $derived(totalOf(data, 'failed'))
  const canceled = $derived(totalOf(data, 'canceled'))
  const active = $derived(totalOf(data, 'active'))
  const requestBytes = $derived(totalOf(data, 'requestBytes'))
  const responseBytes = $derived(totalOf(data, 'responseBytes'))
  const totalBytes = $derived(
    requestBytes === null && responseBytes === null ? null : (requestBytes ?? 0) + (responseBytes ?? 0),
  )
  const durationMs = $derived(totalOf(data, 'durationMs'))
  const completed = $derived(
    succeeded === null && failed === null && canceled === null
      ? null
      : (succeeded ?? 0) + (failed ?? 0) + (canceled ?? 0),
  )
  const averageMs = $derived(completed && completed > 0 && durationMs !== null ? durationMs / completed : null)
  const maxPeakActive = $derived.by(() => {
    const peaks = (data?.users ?? []).map((u) => u.peakActive).filter((v) => typeof v === 'number' && v > 0)
    return peaks.length > 0 ? Math.max(...peaks) : null
  })
  const storeLabel = $derived(
    data?.store ? (data.store.available ? (data.store.mode === 'file' ? '已持久化' : '内存中') : '存储不可用') : null,
  )

  const agg = $derived(data ? aggregateReportStats(data) : null)
  const successTone = $derived(
    agg?.successRate === null || agg?.successRate === undefined ? ''
      : agg.successRate >= 0.98 ? 'good'
        : agg.successRate >= 0.90 ? 'warn'
          : 'bad',
  )
  const hourly = $derived(buildHourlySeries(data?.users ?? [], 24))

  function tickLabel(value) {
    if (view === 'traffic') return fmtBytes(value)
    if (view === 'latency') return fmtDuration(value)
    return fmtInt(Math.round(value))
  }

  const chart = $derived.by(() => {
    if (!hourly || hourly.length === 0) return null
    const points = hourly.map((p) => {
      const ok = p.succeeded ?? 0
      const bad = p.failed ?? 0
      const off = p.canceled ?? 0
      const inB = p.requestBytes ?? 0
      const outB = p.responseBytes ?? 0
      return {
        hour: p.hour,
        ok, bad, off, total: ok + bad + off,
        inB, outB, traffic: inB + outB,
        avg: Number.isFinite(p.averageMs) ? p.averageMs : null,
        successRate: p.successRate ?? null,
        completion: ok + bad + off,
      }
    })
    const values = view === 'results'
      ? points.map((p) => p.total)
      : view === 'traffic' ? points.map((p) => p.traffic) : points.map((p) => p.avg ?? 0)
    const max = Math.max(1, ...values)
    const slot = 720 / points.length
    const width = Math.min(46, Math.max(4, slot * 0.62))
    const scale = 194 / max
    const bars = points.map((p, index) => {
      const x = index * slot + (slot - width) / 2
      let segs
      if (view === 'latency') {
        const h = p.avg === null ? 0 : Math.max(2, p.avg * scale)
        segs = [{ cls: 'bar-lat', y: 200 - h, h }]
      } else if (view === 'traffic') {
        const hi = p.inB * scale
        const ho = p.outB * scale
        segs = [
          { cls: 'bar-in', y: 200 - hi, h: hi },
          { cls: 'bar-out', y: 200 - hi - ho, h: ho },
        ]
      } else {
        const hok = p.ok * scale
        const hbad = p.bad * scale
        const hoff = p.off * scale
        segs = [
          { cls: 'bar-ok', y: 200 - hok, h: hok },
          { cls: 'bar-bad', y: 200 - hok - hbad, h: hbad },
          { cls: 'bar-off', y: 200 - hok - hbad - hoff, h: hoff },
        ]
      }
      return { ...p, x, width, segs }
    })
    const ticks = [1, 0.75, 0.5, 0.25, 0].map((frac) => ({ frac, label: tickLabel(max * frac) }))
    // Evenly pick up to 5 X-axis time labels so the timeline is immediately legible.
    const xIndices = points.length <= 5
      ? points.map((_, i) => i)
      : [0, Math.round((points.length - 1) * 0.25), Math.round((points.length - 1) * 0.5), Math.round((points.length - 1) * 0.75), points.length - 1]
    const xLabels = [...new Set(xIndices)].map((i) => ({ index: i, label: fmtHour(points[i].hour) }))
    return { bars, max, ticks, xLabels }
  })

  const selectedIndex = $derived(
    pinnedBar >= 0 ? pinnedBar
      : hoverBar >= 0 ? hoverBar
        : (chart ? chart.bars.length - 1 : -1),
  )
  const activePoint = $derived(chart && selectedIndex >= 0 ? chart.bars[selectedIndex] ?? null : null)
  const isLatestDefault = $derived(pinnedBar < 0 && hoverBar < 0 && activePoint !== null)

  const siteStatus = $derived.by(() => {
    const parts = agg?.statusBuckets
    if (!Array.isArray(parts)) return null
    const known = parts.filter((part) => part.count !== null && part.count > 0)
    if (known.length === 0) return null
    const total = known.reduce((sum, part) => sum + part.count, 0)
    if (total === 0) return null
    let cursor = 0
    const segments = known.map((part) => {
      const width = (part.count / total) * 100
      const segment = { key: part.key, count: part.count, x: cursor, width }
      cursor += width
      return segment
    })
    return { total, segments }
  })

  const siteLatency = $derived.by(() => {
    const buckets = agg?.latency
    if (!Array.isArray(buckets) || agg?.percentiles === null) return null
    const top = Math.max(0, ...buckets.map((bucket) => bucket.count ?? 0))
    return top > 0 ? { buckets, top } : null
  })

  const siteHeaders = $derived.by(() => {
    const buckets = agg?.headersLatency
    if (!Array.isArray(buckets)) return null
    const top = Math.max(0, ...buckets.map((bucket) => bucket.count ?? 0))
    return top > 0 ? { buckets, top } : null
  })

  const rows = $derived(sortUsers(filterUsers(data?.users ?? [], { query, mode }), sortKey, sortDir))
  const hasFilter = $derived(query.trim().length > 0 || mode !== 'all')

  const ageSeconds = $derived(
    receivedAt ? Math.max(0, Math.round((nowMs - new Date(receivedAt).getTime()) / 1000)) : null,
  )

  function toggle(nickname) {
    expanded = expanded === nickname ? '' : nickname
  }

  function onRowClick(nickname, event) {
    if (event.target.closest('button, a, input')) return
    toggle(nickname)
  }

  function toggleSort(key) {
    if (sortKey === key) sortDir = sortDir === 'desc' ? 'asc' : 'desc'
    else {
      sortKey = key
      sortDir = 'desc'
    }
  }

  function sortMark(key) {
    return sortKey === key ? (sortDir === 'desc' ? '↓' : '↑') : ''
  }

  function resetFilters() {
    query = ''
    mode = 'all'
  }

  function togglePin(index) {
    pinnedBar = pinnedBar === index ? -1 : index
  }

  function downloadCsv() {
    if (!data) return
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')
    const blob = new Blob([reportToCsv(data)], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `zproxy-reports-${stamp}.csv`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  async function copySnapshot() {
    if (raw === null) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(raw, null, 2))
      copied = '已复制'
    } catch {
      copied = '复制失败'
    }
    setTimeout(() => { copied = '' }, 2_000)
  }

  function barAria(point) {
    const hour = fmtHour(point.hour)
    if (view === 'traffic') return `${hour}：上行 ${fmtBytes(point.inB)}，下行 ${fmtBytes(point.outB)}`
    if (view === 'latency') return `${hour}：平均耗时 ${point.avg === null ? '无样本' : fmtDuration(point.avg)}`
    return `${hour}：成功 ${fmtInt(point.ok)}，失败 ${fmtInt(point.bad)}，取消 ${fmtInt(point.off)}`
  }
</script>

<section class="hero" aria-label="全站概览">
  <div class="hero-main">
    <div class="hero-top">
      <p class="eyebrow">当前进行中</p>
      {#if storeLabel}<span class="chip">{storeLabel}</span>{/if}
    </div>
    <p class="huge">{fmtInt(active)}</p>
    <p class="hint">
      已认证活跃请求{#if maxPeakActive !== null} · 历史单用户峰值 {fmtInt(maxPeakActive)}{/if}
    </p>
    {#if maxPeakActive !== null && maxPeakActive > 0}
      <progress
        class="meter"
        max={Math.max(maxPeakActive, active ?? 0)}
        value={active ?? 0}
        aria-label="当前活跃请求相对历史峰值的比例"
      ></progress>
    {/if}
  </div>
  <dl class="hero-grid">
    <div>
      <dt>累计请求</dt>
      <dd>{fmtInt(requests)}</dd>
      <p>成功 {fmtInt(succeeded)} · 取消 {fmtInt(canceled)}</p>
    </div>
    <div>
      <dt>成功率</dt>
      <dd class={successTone}>
        {completed === null || completed === 0 ? '—' : fmtPercent(succeeded ?? 0, completed, 1)}
      </dd>
      <p>失败 {fmtInt(failed)} · 取消 {fmtInt(canceled)} / 完成 {fmtInt(completed)}</p>
    </div>
    <div>
      <dt>平均耗时</dt>
      <dd>{averageMs === null ? '—' : fmtDuration(averageMs)}</dd>
      <p>p50 {agg?.percentiles ? fmtDuration(agg.percentiles.p50) : '—'} · p95 {agg?.percentiles ? fmtDuration(agg.percentiles.p95) : '—'}</p>
    </div>
    <div>
      <dt>总流量</dt>
      <dd>{fmtBytes(totalBytes)}</dd>
      <p>上行 {fmtBytes(requestBytes)} · 下行 {fmtBytes(responseBytes)}</p>
    </div>
  </dl>
</section>

{#if siteStatus || siteLatency || siteHeaders}
  <section class="card compact" aria-label="全站分布">
    <div class="card-head tight">
      <h2>全站分布</h2>
      {#if siteStatus}<p class="card-total">{fmtInt(siteStatus.total)} <span>已完成</span></p>{/if}
    </div>
    {#if siteStatus}
      <div class="statusbar" role="img" aria-label="全站状态码构成">
        <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
          {#each siteStatus.segments as segment (segment.key)}
            <rect x={segment.x} y="0" width={segment.width} height="8" class="seg-{segment.key}"></rect>
          {/each}
        </svg>
      </div>
      <ul class="inline-legend">
        {#each siteStatus.segments as segment (segment.key)}
          <li><i class="seg-dot seg-{segment.key}" aria-hidden="true"></i>{STATUS_LABELS[segment.key] ?? segment.key}<b>{fmtInt(segment.count)}</b></li>
        {/each}
      </ul>
    {/if}
    <div class="dist-grid">
      {#if siteLatency}
        <div>
          <h3>总耗时分布</h3>
          <ul class="progress-list">
            {#each siteLatency.buckets as bucket}
              <li>
                <span class="plabel">{bucket.label}</span>
                <progress max={siteLatency.top} value={bucket.count ?? 0}></progress>
                <span class="pvalue">{fmtInt(bucket.count)}</span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
      {#if siteHeaders}
        <div>
          <h3>响应头等待</h3>
          <ul class="progress-list">
            {#each siteHeaders.buckets as bucket}
              <li>
                <span class="plabel">{bucket.label}</span>
                <progress max={siteHeaders.top} value={bucket.count ?? 0}></progress>
                <span class="pvalue">{fmtInt(bucket.count)}</span>
              </li>
            {/each}
          </ul>
        </div>
      {/if}
    </div>
  </section>
{/if}

<section class="card" aria-label="小时吞吐">
  <div class="card-head">
    <div>
      <h2>24 小时趋势</h2>
      <p>最近 {hourly?.length ?? '—'} 个有记录的小时桶，点击柱体可固定查看明细。</p>
    </div>
    <div class="seg" role="group" aria-label="趋势指标">
      {#each VIEWS as option}
        <button
          type="button"
          class:on={view === option.key}
          aria-pressed={view === option.key}
          onclick={() => { view = option.key; hoverBar = -1; pinnedBar = -1 }}
        >{option.label}</button>
      {/each}
    </div>
  </div>
  {#if hourly === null}
    <p class="absent">服务端尚未提供小时序列数据。</p>
  {:else if hourly.length === 0}
    <p class="absent">当前 24 小时窗口内暂无小时记录。</p>
  {:else if chart}
    <div class="readout" aria-live="polite">
      {#if activePoint}
        <b class="readout-time">{fmtHour(activePoint.hour)}</b>
        {#if pinnedBar >= 0}
          <button type="button" class="pin-badge" onclick={() => { pinnedBar = -1 }}>已固定 · 取消</button>
        {:else if isLatestDefault}
          <span class="readout-tag">最新时段</span>
        {/if}
        {#if view === 'traffic'}
          <span>上行 <b>{fmtBytes(activePoint.inB)}</b></span>
          <span>下行 <b>{fmtBytes(activePoint.outB)}</b></span>
          <span>合计 <b>{fmtBytes(activePoint.traffic)}</b></span>
        {:else if view === 'latency'}
          <span>平均 <b>{activePoint.avg === null ? '无样本' : fmtDuration(activePoint.avg)}</b></span>
          <span>完成 <b>{fmtInt(activePoint.completion)}</b></span>
          <span>成功率 <b>{activePoint.successRate === null ? '—' : fmtPercent(activePoint.ok, activePoint.completion, 1)}</b></span>
        {:else}
          <span>成功 <b>{fmtInt(activePoint.ok)}</b></span>
          <span>失败 <b>{fmtInt(activePoint.bad)}</b></span>
          <span>取消 <b>{fmtInt(activePoint.off)}</b></span>
          <span>成功率 <b>{activePoint.successRate === null ? '—' : fmtPercent(activePoint.ok, activePoint.completion, 1)}</b></span>
        {/if}
      {/if}
    </div>
    <div class="chart">
      <div class="y-axis" aria-hidden="true">
        {#each chart.ticks as tick}
          <span>{tick.label}</span>
        {/each}
      </div>
      <div class="plot-area">
        <div class="plot">
          <svg viewBox="0 0 720 200" preserveAspectRatio="none" aria-hidden="true">
            {#each chart.ticks as tick}
              <line x1="0" x2="720" y1={200 * tick.frac} y2={200 * tick.frac} class="grid"></line>
            {/each}
            {#each chart.bars as bar, index (bar.hour)}
              {#each bar.segs as seg}
                {#if seg.h > 0}
                  <rect
                    x={bar.x}
                    y={seg.y}
                    width={bar.width}
                    height={seg.h}
                    class={seg.cls}
                    class:on={selectedIndex === index && !isLatestDefault}
                  ></rect>
                {/if}
              {/each}
            {/each}
            <line x1="0" x2="720" y1="200" y2="200" class="axis"></line>
          </svg>
          <div class="hits">
            {#each chart.bars as bar, index (bar.hour)}
              <button
                type="button"
                class="hit"
                class:pinned={pinnedBar === index}
                aria-label={barAria(bar)}
                aria-pressed={pinnedBar === index}
                onclick={() => togglePin(index)}
                onpointerenter={() => { hoverBar = index }}
                onpointerleave={() => { hoverBar = -1 }}
                onfocus={() => { hoverBar = index }}
                onblur={() => { hoverBar = -1 }}
              ><span class="sr">{fmtHour(bar.hour)}</span></button>
            {/each}
          </div>
        </div>
        <div class="x-axis" aria-hidden="true">
          {#each chart.xLabels as item (item.index)}
            <span>{item.label}</span>
          {/each}
        </div>
      </div>
    </div>
    <p class="legend">
      {#if view === 'traffic'}
        <i class="dot bar-in"></i>上行 <i class="dot bar-out"></i>下行
      {:else if view === 'latency'}
        <i class="dot bar-lat"></i>平均耗时
      {:else}
        <i class="dot bar-ok"></i>成功 <i class="dot bar-bad"></i>失败 <i class="dot bar-off"></i>取消
      {/if}
      <span class="peak">峰值 {tickLabel(chart.max)} / 小时</span>
    </p>
  {:else}
    <p class="absent">此窗口内没有可绘制的小时数据。</p>
  {/if}
</section>

<section class="card users" aria-label="按用户">
  <div class="card-head">
    <div>
      <h2>用户用量</h2>
      <p>点击任意行展开延迟分布、状态码构成与近期趋势。</p>
    </div>
    <div class="head-actions">
      <p class="card-total">{fmtInt(rows.length)} <span>/ {fmtInt(data?.users.length ?? 0)} 位</span></p>
      <button class="ghost" type="button" onclick={downloadCsv} disabled={!data} title="导出当前快照为 CSV">导出 CSV</button>
      <button class="ghost" type="button" onclick={copySnapshot} disabled={raw === null} title="复制原始 JSON 快照">{copied || '复制 JSON'}</button>
    </div>
  </div>
  <div class="filters">
    <label class="search">
      <span class="sr">按昵称筛选</span>
      <input type="search" placeholder="筛选昵称…" bind:value={query} />
    </label>
    <div class="seg" role="group" aria-label="筛选">
      {#each FILTER_MODES as option}
        <button type="button" class:on={mode === option.key} aria-pressed={mode === option.key} onclick={() => { mode = option.key }}>{option.label}</button>
      {/each}
    </div>
  </div>
  {#if data && data.users.length > 0}
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            {#each SORTS as column}
              <th
                scope="col"
                class:num={column.key !== 'nickname' && column.key !== 'lastSeen'}
                class:sorted={sortKey === column.key}
                aria-sort={sortKey === column.key ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}
              >
                <button type="button" class="sort" onclick={() => toggleSort(column.key)} aria-label="按{column.label}排序">
                  {column.label}<span class="mark-sort" aria-hidden="true">{sortMark(column.key)}</span>
                </button>
              </th>
            {/each}
            <th scope="col" class="num col-opt">成功</th>
            <th scope="col"><span class="sr">展开</span></th>
          </tr>
        </thead>
        <tbody>
          {#each rows as user (user.nickname)}
            <tr
              class="user-row"
              class:open={expanded === user.nickname}
              onclick={(e) => onRowClick(user.nickname, e)}
            >
              <th scope="row">
                <button type="button" class="row-toggle" onclick={() => toggle(user.nickname)} aria-expanded={expanded === user.nickname}>
                  {user.nickname}
                </button>
              </th>
              <td class="num">{fmtInt(user.requests)}</td>
              <td class="num" class:bad={user.failed}>{fmtInt(user.failed)}</td>
              <td class="num">{user.averageMs === null ? '—' : fmtDuration(user.averageMs)}</td>
              <td class="num">{user.percentiles ? fmtDuration(user.percentiles.p95) : '—'}</td>
              <td class="num">{fmtBytes((user.requestBytes ?? 0) + (user.responseBytes ?? 0))}</td>
              <td>{user.lastSeen ? fmtTime(user.lastSeen) : '—'}</td>
              <td class="num col-opt">{fmtInt(user.succeeded)}</td>
              <td class="chev">
                <button
                  type="button"
                  class="chev-btn"
                  onclick={() => toggle(user.nickname)}
                  aria-label={expanded === user.nickname ? `收起 ${user.nickname}` : `展开 ${user.nickname}`}
                  aria-expanded={expanded === user.nickname}
                >{expanded === user.nickname ? '▾' : '▸'}</button>
              </td>
            </tr>
            {#if expanded === user.nickname}
              <tr class="detail-row">
                <td colspan="9">
                  <div class="detail">
                    <div class="detail-block">
                      <h3>延迟分布</h3>
                      {#if user.latency}
                        {@const top = Math.max(1, ...user.latency.map((bucket) => bucket.count))}
                        <ul class="progress-list">
                          {#each user.latency as bucket}
                            <li>
                              <span class="plabel">{bucket.label}</span>
                              <progress max={top} value={bucket.count ?? 0}></progress>
                              <span class="pvalue">{fmtInt(bucket.count)}</span>
                            </li>
                          {/each}
                        </ul>
                        <p class="note">
                          p50 ≈ {user.percentiles ? fmtDuration(user.percentiles.p50) : '—'} · p95 ≈ {user.percentiles ? fmtDuration(user.percentiles.p95) : '—'}（{fmtInt(user.percentiles?.samples ?? 0)} 个样本{#if user.completed && user.percentiles?.samples > 0}，覆盖 {fmtPercent(user.percentiles.samples, user.completed, 1)}{/if}）
                        </p>
                      {:else}
                        <p class="absent">暂无延迟直方图数据。</p>
                      {/if}
                    </div>
                    <div class="detail-block">
                      <h3>结果构成</h3>
                      {#if user.statusBuckets}
                        {@const known = user.statusBuckets.filter((part) => part.count !== null && part.count > 0)}
                        {@const total = known.reduce((sum, part) => sum + part.count, 0)}
                        {#if total > 0}
                          <div class="statusbar" role="img" aria-label="该用户状态码构成">
                            <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
                              {#each known as part, index (part.key)}
                                <rect x={known.slice(0, index).reduce((sum, prev) => sum + (prev.count / total) * 100, 0)} y="0" width={(part.count / total) * 100} height="8" class="seg-{part.key}"></rect>
                              {/each}
                            </svg>
                          </div>
                        {/if}
                        <ul class="inline-legend">
                          {#each user.statusBuckets as part}
                            <li><i class="seg-dot seg-{part.key}" aria-hidden="true"></i>{STATUS_LABELS[part.key] ?? part.key}<b>{fmtInt(part.count)}</b></li>
                          {/each}
                        </ul>
                      {:else}
                        <p class="absent">暂无状态码分桶数据。</p>
                      {/if}
                      <dl class="facts">
                        <div><dt>完成请求</dt><dd>{fmtInt(user.completed)}</dd></div>
                        <div><dt>成功率</dt><dd>{user.successRate === null ? '—' : fmtPercent(user.succeeded, user.completed, 1)}</dd></div>
                        <div><dt>累计耗时</dt><dd>{user.durationMs === null ? '—' : fmtDuration(user.durationMs)}</dd></div>
                        <div><dt>总流量</dt><dd>{fmtBytes((user.requestBytes ?? 0) + (user.responseBytes ?? 0))}</dd></div>
                      </dl>
                    </div>
                    <div class="detail-block">
                      <h3>响应与并发</h3>
                      {#if user.kinds}
                        {@const kindTotal = user.kinds.filter((kind) => kind.count !== null).reduce((sum, kind) => sum + kind.count, 0)}
                        <ul class="inline-legend wide">
                          {#each user.kinds as kind}
                            <li>{kind.label}<b>{fmtInt(kind.count)}</b>{#if kind.count !== null && kindTotal > 0}<em>{fmtPercent(kind.count, kindTotal, 1)}</em>{/if}</li>
                          {/each}
                        </ul>
                      {:else}
                        <p class="absent">暂无请求路径计数。</p>
                      {/if}
                      {#if user.streamed !== null || user.buffered !== null}
                        <dl class="facts">
                          <div><dt>流式响应</dt><dd>{fmtInt(user.streamed)}</dd></div>
                          <div><dt>缓冲响应</dt><dd>{fmtInt(user.buffered)}</dd></div>
                          <div><dt>并发峰值</dt><dd>{fmtInt(user.peakActive)}</dd></div>
                          <div><dt>最近活动</dt><dd>{user.lastSeen ? fmtTime(user.lastSeen) : '—'}</dd></div>
                        </dl>
                      {/if}
                      {#if user.headersLatency}
                        {@const headerTop = Math.max(1, ...user.headersLatency.map((bucket) => bucket.count))}
                        <h3 class="sub">响应头等待</h3>
                        <ul class="progress-list">
                          {#each user.headersLatency as bucket}
                            <li>
                              <span class="plabel">{bucket.label}</span>
                              <progress max={headerTop} value={bucket.count ?? 0}></progress>
                              <span class="pvalue">{fmtInt(bucket.count)}</span>
                            </li>
                          {/each}
                        </ul>
                        {#if user.completed && user.headersCovered !== null}
                          <p class="note">
                            覆盖 {fmtInt(user.headersCovered)} / {fmtInt(user.completed)} 个完成请求{#if user.headersGap > 0 && user.noResponseCount}（其中 {fmtInt(user.noResponseCount)} 个未收到响应头）{/if}。
                          </p>
                        {/if}
                      {/if}
                    </div>
                    <div class="detail-block">
                      <h3>最近 12 小时</h3>
                      {#if user.series === null}
                        <p class="absent">暂无该用户的小时序列。</p>
                      {:else if user.series.length === 0}
                        <p class="absent">近 24 小时内暂无记录。</p>
                      {:else}
                        {@const top = Math.max(1, ...user.series.map((point) => point.succeeded + point.failed + point.canceled))}
                        {@const slice = user.series.slice(-12)}
                        <svg class="mini" viewBox="0 0 120 40" preserveAspectRatio="none" role="img" aria-label="该用户最近 12 小时的请求数">
                          {#each slice as point, index (point.hour)}
                            {@const value = point.succeeded + point.failed + point.canceled}
                            {@const height = value > 0 ? Math.max(1.5, (value / top) * 36) : 0}
                            <rect x={index * 10 + 1} y={40 - height} width="8" height={height} class="mini-bar"></rect>
                          {/each}
                        </svg>
                        <p class="note">{fmtHour(slice[0].hour)} → {fmtHour(slice[slice.length - 1].hour)} · 峰值 {fmtInt(top)} / 小时</p>
                      {/if}
                    </div>
                  </div>
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
    </div>
    {#if rows.length === 0}
      <div class="absent-row">
        <span>没有匹配当前筛选条件的用户。</span>
        {#if hasFilter}
          <button type="button" class="link" onclick={resetFilters}>重置筛选</button>
        {/if}
      </div>
    {/if}
  {:else if data}
    <p class="absent">还没有用户统计。</p>
  {:else}
    <p class="absent" aria-busy="true">正在读取统计…</p>
  {/if}
</section>

<details class="card notes">
  <summary>口径说明与快照信息</summary>
  <div class="notes-body">
    <p>请求、结果与耗时在服务端流式读写时统计；流量为原始正文字节。平均耗时 = 累计耗时 ÷ 完成请求数（成功 + 失败 + 取消），p50/p95 按延迟桶中点估算，缺失项显示为 “—”。</p>
    <p>上游路由策略、通道健康与 Token 账本属于全站共享池视图，已公开展示在 <a href="/routing" onclick={onOpenRouting}>路由观测</a> 标签页中。本页不暴露任何凭据、密钥或内部账号标识。</p>
    <dl class="meta">
      <div><dt>快照生成</dt><dd>{fmtTime(generatedAt) ?? '未提供'}</dd></div>
      <div><dt>本页读取</dt><dd>{fmtTime(receivedAt) ?? '—'}{ageSeconds !== null ? `（${ageSeconds} 秒前）` : ''}</dd></div>
      <div><dt>存储</dt><dd>{storeLabel ?? '未提供'}</dd></div>
      <div><dt>刷新</dt><dd>{autoRefresh ? '每 15 秒自动刷新（隐藏时暂停）' : '已手动暂停'}</dd></div>
    </dl>
  </div>
</details>
