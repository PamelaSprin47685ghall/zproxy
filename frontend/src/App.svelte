<script>
  import { onMount } from 'svelte'
  import UsageView from './components/UsageView.svelte'
  import Routing from './components/Routing.svelte'
  import { normalize, normalizeRouting, fmtTime } from './lib/data.js'

  let { initialPage = 'stats' } = $props()

  const POLL_MS = 15_000
  const CACHE_KEY = 'zproxy-status-v2'
  const THEME_KEY = 'zproxy-theme'
  const AUTO_KEY = 'zproxy-auto-refresh'

  // svelte-ignore state_referenced_locally
  let tab = $state(initialPage === 'routing' ? 'routing' : 'stats')
  let theme = $state('auto')
  let autoRefresh = $state(true)
  let nowMs = $state(Date.now())

  // Usage statistics state
  let usageData = $state(null)
  let usageRaw = $state(null)
  let usageGeneratedAt = $state(null)
  let usageReceivedAt = $state(null)
  let usageLoading = $state(false)
  let usageError = $state('')

  // Routing observability state (public, no admin login required)
  let routingData = $state(null)
  let routingRaw = $state(null)
  let routingReceivedAt = $state(null)
  let routingLoading = $state(false)
  let routingError = $state('')
  let routingFetchedOnce = $state(false)

  function looksLikeSnapshot(body) {
    if (body === null || typeof body !== 'object') return false
    return typeof body.available === 'boolean'
      || Array.isArray(body.routes)
      || typeof body.schemaVersion === 'number'
      || body.tokenTotals !== undefined
      || body.metrics !== undefined
      || body.aggregate !== undefined
  }

  function routeNeedsAttention(route) {
    if (route.state !== 'alive') return true
    return route.channels.some((ch) => ch.units.some((u) => u.stale || u.health !== 'alive'))
  }

  const routingAttentionCount = $derived(
    (routingData?.routes ?? []).filter(routeNeedsAttention).length,
  )

  const activeLoading = $derived(tab === 'routing' ? routingLoading : usageLoading)
  const activeError = $derived(tab === 'routing' ? routingError : usageError)
  const activeReceivedAt = $derived(tab === 'routing' ? routingReceivedAt : usageReceivedAt)
  const activeHasData = $derived(tab === 'routing' ? routingData !== null : usageData !== null)

  const linkState = $derived(
    activeError ? 'degraded'
      : !autoRefresh ? 'paused'
        : activeLoading && !activeHasData ? 'connecting'
          : 'live',
  )

  const ageText = $derived.by(() => {
    if (!activeReceivedAt) return ''
    const seconds = Math.max(0, Math.round((nowMs - new Date(activeReceivedAt).getTime()) / 1000))
    if (seconds < 5) return '刚刚'
    if (seconds < 60) return `${seconds}s 前`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes}m 前`
    return `${Math.floor(minutes / 60)}h 前`
  })

  const linkLabel = $derived(
    linkState === 'live' ? '实时'
      : linkState === 'paused' ? '已暂停'
        : linkState === 'degraded' ? '快照'
          : '连接中',
  )

  function applyTheme(next) {
    theme = next
    const root = document.documentElement
    if (next === 'auto') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', next)
    try { localStorage.setItem(THEME_KEY, next) } catch {}
  }

  function toggleAutoRefresh() {
    autoRefresh = !autoRefresh
    try { localStorage.setItem(AUTO_KEY, autoRefresh ? '1' : '0') } catch {}
    if (autoRefresh) refreshActive()
  }

  function switchTab(next, event) {
    if (event) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
      event.preventDefault()
    }
    if (next === tab) return
    tab = next
    const targetPath = next === 'routing' ? '/routing' : '/reports'
    document.title = next === 'routing' ? 'zproxy · 路由观测' : 'zproxy · 使用统计'
    try {
      if (window.location.pathname !== targetPath) {
        window.history.pushState({ tab: next }, '', targetPath)
      }
    } catch {}
    if (next === 'routing' && !routingFetchedOnce) loadRouting()
    if (next === 'stats' && !usageData && !usageLoading) loadUsage()
  }

  function restoreUsageCache() {
    try {
      const saved = sessionStorage.getItem(CACHE_KEY)
      if (!saved) return
      const parsed = JSON.parse(saved)
      usageRaw = parsed.payload ?? null
      usageData = normalize(parsed.payload)
      usageGeneratedAt = parsed.generatedAt ?? null
      usageReceivedAt = parsed.receivedAt ?? null
    } catch {
      sessionStorage.removeItem(CACHE_KEY)
    }
  }

  async function loadUsage() {
    if (usageLoading) return
    usageLoading = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetch('/api/reports', {
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`服务器返回 ${response.status}`)
      const payload = await response.json()
      const next = normalize(payload)
      usageRaw = payload
      usageData = next
      usageGeneratedAt = next.generatedAt
      usageReceivedAt = new Date().toISOString()
      usageError = ''
      try {
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({
          payload, generatedAt: next.generatedAt, receivedAt: usageReceivedAt,
        }))
      } catch {}
    } catch (cause) {
      const reason = cause?.name === 'AbortError' ? '读取超时（8 秒）' : (cause?.message ?? '网络错误')
      usageError = usageData
        ? `刷新失败：${reason}。当前展示 ${fmtTime(usageGeneratedAt) ?? '更早'} 的缓存快照。`
        : `无法读取统计：${reason}。`
    } finally {
      clearTimeout(timer)
      usageLoading = false
    }
  }

  async function loadRouting() {
    if (routingLoading) return
    routingLoading = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await fetch('/api/routing', {
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`服务器返回 ${response.status}`)
      const body = await response.json()
      if (!looksLikeSnapshot(body)) throw new Error('响应格式不是有效的路由快照')
      routingRaw = body
      routingData = normalizeRouting(body)
      routingReceivedAt = new Date().toISOString()
      routingError = ''
      routingFetchedOnce = true
    } catch (cause) {
      const reason = cause?.name === 'AbortError' ? '读取超时（8 秒）' : (cause?.message ?? '网络错误')
      routingError = routingData
        ? `刷新失败：${reason}。页面保留上次成功读取的快照。`
        : `无法读取路由统计：${reason}。`
      routingFetchedOnce = true
    } finally {
      clearTimeout(timer)
      routingLoading = false
    }
  }

  function refreshActive() {
    if (tab === 'routing') loadRouting()
    else loadUsage()
  }

  onMount(() => {
    try {
      const savedTheme = localStorage.getItem(THEME_KEY)
      if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'auto') applyTheme(savedTheme)
      const savedAuto = localStorage.getItem(AUTO_KEY)
      if (savedAuto === '0') autoRefresh = false
    } catch {}

    restoreUsageCache()
    if (tab === 'routing') {
      loadRouting()
    } else {
      loadUsage()
      // Lightly prefetch routing status so any attention badge surfaces on the tab.
      loadRouting()
    }

    const poll = setInterval(() => {
      if (document.visibilityState === 'visible' && autoRefresh) refreshActive()
    }, POLL_MS)
    const tick = setInterval(() => { nowMs = Date.now() }, 1_000)
    const onVisible = () => {
      if (document.visibilityState === 'visible' && autoRefresh) refreshActive()
    }
    const onPopState = () => {
      const next = window.location.pathname === '/routing' ? 'routing' : 'stats'
      tab = next
      document.title = next === 'routing' ? 'zproxy · 路由观测' : 'zproxy · 使用统计'
      if (next === 'routing' && !routingFetchedOnce) loadRouting()
      if (next === 'stats' && !usageData && !usageLoading) loadUsage()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('popstate', onPopState)
    return () => {
      clearInterval(poll)
      clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('popstate', onPopState)
    }
  })
</script>

<div class="shell">
  <a class="skip-link" href="#main-content">跳到主要内容</a>
  <header class="topbar">
    <div class="top-left">
      <a class="brand" href="/reports" onclick={(e) => switchTab('stats', e)}>
        <span class="mark" aria-hidden="true"></span>
        <span class="brand-name">zproxy</span>
      </a>
      <nav class="nav-tabs" aria-label="统计视图">
        <a
          href="/reports"
          class="nav-tab"
          class:active={tab === 'stats'}
          aria-current={tab === 'stats' ? 'page' : undefined}
          onclick={(e) => switchTab('stats', e)}
        >用量统计</a>
        <a
          href="/routing"
          class="nav-tab"
          class:active={tab === 'routing'}
          aria-current={tab === 'routing' ? 'page' : undefined}
          onclick={(e) => switchTab('routing', e)}
        >
          路由观测
          {#if routingAttentionCount > 0}
            <span class="nav-badge" aria-label="{routingAttentionCount} 条路由需关注">{routingAttentionCount}</span>
          {/if}
        </a>
      </nav>
    </div>

    <div class="controls">
      <button
        type="button"
        class="link-state {linkState}"
        aria-pressed={autoRefresh}
        onclick={toggleAutoRefresh}
        title={autoRefresh ? '每 15 秒自动刷新，点击暂停' : '自动刷新已暂停，点击恢复'}
      >
        <i aria-hidden="true"></i>
        <span>{linkLabel}{#if ageText} · {ageText}{/if}</span>
      </button>
      <button
        class="refresh"
        type="button"
        onclick={refreshActive}
        disabled={activeLoading}
        aria-label="立即刷新当前统计"
      >{activeLoading ? '刷新中…' : '刷新'}</button>
      <div class="seg" role="group" aria-label="配色">
        {#each [['auto', '自动'], ['light', '浅色'], ['dark', '深色']] as option}
          <button
            type="button"
            class:on={theme === option[0]}
            aria-pressed={theme === option[0]}
            onclick={() => applyTheme(option[0])}
          >{option[1]}</button>
        {/each}
      </div>
      <a class="ghost nav-admin" href="/admin">管理</a>
    </div>
  </header>

  {#if activeError}
    <div class="banner" role="status">
      <strong>{activeHasData ? '刷新失败，当前显示缓存快照' : '统计暂不可用'}</strong>
      <span>{activeError}</span>
      <button type="button" class="link" onclick={refreshActive}>重试</button>
    </div>
  {/if}

  <main class="wrap" id="main-content" tabindex="-1">
    {#if tab === 'stats'}
      <UsageView
        data={usageData}
        raw={usageRaw}
        generatedAt={usageGeneratedAt}
        receivedAt={usageReceivedAt}
        {nowMs}
        {autoRefresh}
        onOpenRouting={(e) => switchTab('routing', e)}
      />
    {:else if routingData === null}
      <section class="card">
        {#if routingLoading}
          <p class="absent" aria-busy="true">正在读取路由统计…</p>
        {:else}
          <p class="absent">暂未获取到路由统计快照。<button type="button" class="link inline-retry" onclick={loadRouting}>重新加载</button></p>
        {/if}
      </section>
    {:else}
      <Routing
        routing={routingData}
        raw={routingRaw}
        receivedAt={routingReceivedAt}
        {nowMs}
      />
    {/if}
  </main>

  <footer class="foot">
    zproxy 公开统计 · 不含凭据与密钥 ·
    <a href="/reports" onclick={(e) => switchTab('stats', e)}>用量统计</a> ·
    <a href="/routing" onclick={(e) => switchTab('routing', e)}>路由观测</a> ·
    <a href="/admin">用户管理</a>
  </footer>
</div>
