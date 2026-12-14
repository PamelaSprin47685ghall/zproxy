// Pure domain view builders and indexed context cache for StatusSnapshotV3.
// Zero database, DOM, or Node/Bun built-in imports.

import { officialApiEquivalent } from "../official-rate-value.mjs";
import {
  DASH,
  formatCount,
  formatDecimal,
  formatDuration,
  formatDurationExact,
  formatRelative,
  formatTokensExact,
  UNKNOWN_LABEL,
} from "./format.mjs";
import {
  AFFINITY_WINDOW_MINUTES,
  catalogState,
  cleanNote,
  countOf,
  DIAGNOSTIC_WINDOW_MINUTES,
  epochMillis,
  globalStore,
  HEALTH_LABELS,
  isObject,
  iso,
  metric,
  modelRef,
  numberOr,
  OP_NAMES,
  periodView,
  PROOF_TTL_MINUTES,
  providerOf,
  safeUrl,
  sanitizeStatusReason,
  STALE_MS,
  storeReason,
  storeState,
  TOKEN_SCOPE,
  unavailable,
  unitRef,
} from "./primitives.mjs";

const CONTEXTS = new WeakMap();

// ---- workers -------------------------------------------------------------

function workerMetric(worker, now) {
  return metric("M04", "在途（按 worker）", formatCount(worker.inFlight), {
    exact: formatTokensExact(worker.inFlight),
    unit: "count",
    scope: "per_worker",
    detail: worker.heartbeatAt ? `心跳 ${formatRelative(worker.heartbeatAt, now)}` : "尚无心跳",
    tone: worker.stale ? "warning" : "normal",
  });
}

function buildWorkerList(input) {
  const now = numberOr(input?.now, Date.now());
  const rows = Array.isArray(input?.workerRows) ? input.workerRows : [];
  const workers = rows.filter(isObject).map((row) => {
    const updatedAt = epochMillis(row.updatedAt ?? row.updated_at);
    const ageMs = updatedAt === null ? 0 : Math.max(0, now - updatedAt);
    const worker = String(row.worker ?? row.answeredBy ?? "unknown");
    return {
      worker,
      answeredBy: String(row.answeredBy ?? worker),
      buildVersion: String(row.buildVersion ?? row.build_version ?? input?.buildVersion ?? "—"),
      viewSchema: Number.isFinite(row.viewSchema ?? row.view_schema) ? Number(row.viewSchema ?? row.view_schema) : 3,
      inFlight: countOf(row.inFlight ?? row.in_flight),
      catalogReady: Boolean(row.catalogReady ?? row.catalog_ready),
      heartbeatAt: updatedAt === null ? null : new Date(updatedAt).toISOString(),
      ageMs,
      stale: updatedAt === null || ageMs > STALE_MS,
      scope: worker === input?.answeredBy || updatedAt === null || ageMs > STALE_MS ? "worker" : "global",
      metric: null,
    };
  });
  if (input?.answeredBy && !workers.some((worker) => worker.worker === input.answeredBy)) {
    workers.push({
      worker: String(input.answeredBy),
      answeredBy: String(input.answeredBy),
      buildVersion: String(input.buildVersion ?? "—"),
      viewSchema: 3,
      inFlight: 0,
      catalogReady: catalogState(input).workerReady,
      heartbeatAt: null,
      ageMs: 0,
      stale: true,
      scope: "worker",
      metric: null,
    });
  }
  for (const worker of workers) worker.metric = workerMetric(worker, now);
  return workers;
}

/** @returns {ReturnType<typeof buildWorkerList>} */
export function buildWorkers(workerRows, input = {}) {
  return buildWorkerList({ ...input, workerRows });
}

// ---- capacity ------------------------------------------------------------

function unitParts(unit) {
  const text = typeof unit === "string" ? unit : "";
  const space = text.lastIndexOf(" ");
  const unitKey = space > 0 ? text.slice(0, space) : text;
  const model = space > 0 ? text.slice(space + 1) : null;
  const slash = unitKey.indexOf("/");
  return {
    provider: slash > 0 ? unitKey.slice(0, slash) : unitKey || "unknown",
    accountId: slash > 0 ? unitKey.slice(slash + 1) : unitKey || "unknown",
    model,
  };
}

function displayNameFor(row, provider, ref) {
  for (const alias of [row.displayName, row.label]) {
    if (typeof alias === "string" && alias.length > 0 && !alias.includes("/") && !alias.includes(" ")) return alias;
  }
  const candidate = row.unit ?? row.name;
  if (typeof candidate === "string" && candidate.length > 0 && !candidate.includes("/") && !candidate.includes(" ")) {
    return candidate;
  }
  return `${provider}#${ref.slice(2, 6)}`;
}

function capacityRowView(row, input) {
  const now = numberOr(input?.now, Date.now());
  const parts = unitParts(row.unit);
  const provider = String(row.provider ?? parts.provider);
  const accountId = row.accountId ?? row.account_id ?? parts.accountId;
  const ref =
    typeof row.unitRef === "string" && /^u_[0-9a-f]{16}$/.test(row.unitRef)
      ? row.unitRef
      : unitRef(provider, accountId);
  const model = row.model ?? parts.model ?? null;
  const updatedAt = epochMillis(row.updatedAt ?? row.updated_at);
  const ageMs = updatedAt === null ? 0 : Math.max(0, now - updatedAt);
  return {
    unitRef: ref,
    displayName: displayNameFor(row, provider, ref),
    provider,
    model,
    scope: row.scope === "unit_model" || (row.scope !== "unit" && model !== null) ? "unit_model" : "unit",
    held: countOf(row.held),
    max: countOf(row.max ?? row.maxInFlight),
    worker: String(row.worker ?? "unknown"),
    updatedAt: updatedAt === null ? null : new Date(updatedAt).toISOString(),
    ageMs,
    stale: updatedAt === null || ageMs > STALE_MS,
  };
}

export function buildCapacity(capacityRows, input = {}) {
  const rows = (Array.isArray(capacityRows) ? capacityRows : [])
    .filter(isObject)
    .map((row) => capacityRowView(row, input));
  const live = rows.filter((row) => !row.stale);
  const available = globalStore(input);
  return {
    available,
    reason: available ? null : storeReason(input),
    rows,
    liveCount: live.length,
    staleCount: rows.length - live.length,
  };
}

// ---- health --------------------------------------------------------------

function healthRowView(row, input) {
  const now = numberOr(input?.now, Date.now());
  const key = typeof row.key === "string" ? row.key : "";
  const space = key.indexOf(" ");
  const unitKey = space > 0 ? key.slice(0, space) : key;
  const keyModel = space > 0 ? key.slice(space + 1) : "";
  const slash = unitKey.indexOf("/");
  const provider = String(row.provider ?? (slash > 0 ? unitKey.slice(0, slash) : unitKey || "unknown"));
  const accountId = row.accountId ?? row.account_id ?? (slash > 0 ? unitKey.slice(slash + 1) : unitKey || "unknown");
  const ref =
    typeof row.unitRef === "string" && /^u_[0-9a-f]{16}$/.test(row.unitRef)
      ? row.unitRef
      : unitRef(provider, accountId);
  const model = String(row.model ?? keyModel ?? "");
  const state = row.state === "dead" || row.state === "busy" ? row.state : "alive";
  const untilMs = epochMillis(row.until);
  const probeMs = epochMillis(row.probeLeaseUntil ?? row.probe_lease_until);
  const expired = untilMs !== null && untilMs > 0 && untilMs <= now;
  const visible = expired ? "alive" : state === "dead" ? "cooling" : state === "busy" ? "busy" : "alive";
  const nextProbe =
    visible === "alive"
      ? probeMs !== null && probeMs > now
        ? probeMs
        : null
      : untilMs !== null && untilMs > now
        ? untilMs
        : probeMs !== null && probeMs > now
          ? probeMs
          : null;
  const updatedAt = epochMillis(row.updatedAt ?? row.updated_at);
  return {
    unitRef: ref,
    displayName: displayNameFor(row, provider, ref),
    provider,
    model,
    state: expired ? "alive" : state,
    health: visible,
    reason: visible === "alive" ? null : sanitizeStatusReason(row.reason),
    until: visible === "alive" || untilMs === null || untilMs <= 0 ? null : new Date(untilMs).toISOString(),
    probeLeaseUntil: probeMs === null || probeMs <= 0 ? null : new Date(probeMs).toISOString(),
    nextProbeAt: nextProbe === null ? null : new Date(nextProbe).toISOString(),
    updatedAt: updatedAt === null ? null : new Date(updatedAt).toISOString(),
    ageMs: updatedAt === null ? 0 : Math.max(0, now - updatedAt),
  };
}

export function buildHealth(healthRows, input = {}) {
  const rows = (Array.isArray(healthRows) ? healthRows : []).filter(isObject).map((row) => healthRowView(row, input));
  const available = globalStore(input);
  return { available, reason: available ? null : storeReason(input), rows };
}

// ---- proof, affinity -----------------------------------------------------

export function buildProof(proofRows, now = Date.now(), input = {}) {
  const at = numberOr(now, Date.now());
  const entries = Array.isArray(proofRows)
    ? proofRows.filter(isObject).map((row) => [row.model, row])
    : isObject(proofRows)
      ? Object.entries(proofRows)
      : [];
  const byModel = Object.create(null);
  for (const [model, row] of entries) {
    if (typeof model !== "string" || model.length === 0 || !isObject(row)) continue;
    const until = epochMillis(row.until);
    if (until === null || until <= at) continue;
    byModel[model] = { verified: countOf(row.verified), until: new Date(until).toISOString() };
  }
  const available = globalStore(input);
  return { available, ttlMinutes: PROOF_TTL_MINUTES, byModel };
}

export function buildAffinity(affinityStats, input = {}) {
  const available = globalStore(input) && isObject(affinityStats);
  const hits = countOf(affinityStats?.hits);
  const lookups = countOf(affinityStats?.lookups);
  return {
    available,
    windowMinutes: AFFINITY_WINDOW_MINUTES,
    hits,
    lookups,
    hitRate: lookups > 0 ? hits / lookups : null,
  };
}

// ---- token totals --------------------------------------------------------

function tokenRow(row) {
  const nested = isObject(row.totals) ? row.totals : null;
  const coverage = isObject(row.coverage) ? row.coverage : null;
  return {
    provider: String(row.provider ?? ""),
    model: String(row.model ?? ""),
    uncachedInput: countOf(nested ? nested.uncachedInput : (row.uncachedInput ?? row.uncached_input)),
    cachedInput: countOf(nested ? nested.cachedInput : (row.cachedInput ?? row.cached_input)),
    output: countOf(nested ? nested.output : row.output),
    complete: countOf(nested ? coverage?.complete : row.complete),
    seenUncached: countOf(
      nested ? (coverage?.uncachedInput ?? coverage?.seenUncached) : (row.seenUncached ?? row.seen_uncached),
    ),
    seenCached: countOf(nested ? (coverage?.cachedInput ?? coverage?.seenCached) : (row.seenCached ?? row.seen_cached)),
    seenOutput: countOf(nested ? (coverage?.output ?? coverage?.seenOutput) : (row.seenOutput ?? row.seen_output)),
  };
}

function officialValueFor(rows) {
  const priced = rows.map((row) => ({
    model: modelRef(row.model, row.provider),
    uncachedInput: row.uncachedInput,
    cachedInput: row.cachedInput,
    output: row.output,
  }));
  const value = officialApiEquivalent(priced);
  return {
    ...value,
    models: value.models.map((row) => ({ ...row, source: safeUrl(row.source) })),
    note: cleanNote(value.note),
  };
}

export function buildTokenTotals(tokenTotals, input = {}) {
  const state = storeState(input);
  const available = globalStore(input) && isObject(tokenTotals);
  const epochRaw = tokenTotals?.epoch ?? input?.epoch ?? null;
  const epoch = {
    id: typeof epochRaw?.id === "string" && epochRaw.id.length > 0 ? epochRaw.id : null,
    since: iso(epochRaw?.since),
  };
  if (!available) {
    return {
      available: false,
      mode: state.mode,
      scope: { ...TOKEN_SCOPE },
      epoch,
      totals: { uncachedInput: null, cachedInput: null, output: null },
      coverage: { complete: 0, uncachedInput: 0, cachedInput: 0, output: 0 },
      officialValue: null,
      models: [],
    };
  }
  const rawRows = Array.isArray(tokenTotals.rows)
    ? tokenTotals.rows
    : Array.isArray(tokenTotals.models)
      ? tokenTotals.models
      : [];
  const rows = rawRows.filter(isObject).map(tokenRow);
  const totals = rows.reduce(
    (sum, row) => ({
      uncachedInput: sum.uncachedInput + row.uncachedInput,
      cachedInput: sum.cachedInput + row.cachedInput,
      output: sum.output + row.output,
    }),
    { uncachedInput: 0, cachedInput: 0, output: 0 },
  );
  const coverage = rows.reduce(
    (sum, row) => ({
      complete: sum.complete + row.complete,
      uncachedInput: sum.uncachedInput + row.seenUncached,
      cachedInput: sum.cachedInput + row.seenCached,
      output: sum.output + row.seenOutput,
    }),
    { complete: 0, uncachedInput: 0, cachedInput: 0, output: 0 },
  );
  return {
    available: true,
    mode: state.mode,
    scope: { ...TOKEN_SCOPE },
    epoch,
    totals,
    coverage,
    officialValue: officialValueFor(rows),
    models: rows.map((row) => ({
      provider: row.provider,
      model: row.model,
      uncachedInput: row.uncachedInput,
      cachedInput: row.cachedInput,
      output: row.output,
      complete: row.complete,
    })),
  };
}

// ---- diagnostics ---------------------------------------------------------

function buildDiagnosticRows(perfRows, nowMinute) {
  const since = nowMinute - (DIAGNOSTIC_WINDOW_MINUTES - 1);
  const groups = new Map();
  for (const row of Array.isArray(perfRows) ? perfRows : []) {
    if (!isObject(row) || typeof row.model !== "string") continue;
    const minute = Number(row.minute);
    if (!Number.isFinite(minute) || minute < since || minute > nowMinute) continue;
    let group = groups.get(row.model);
    if (!group) {
      group = {
        model: row.model,
        completeMs: 0,
        completeN: 0,
        imputedN: 0,
        legacyMixed: 0,
        ttftN: 0,
        speedN: 0,
        speedTokens: 0,
        generationMs: 0,
      };
      groups.set(row.model, group);
    }
    const imputedN = countOf(row.imputedCount ?? row.imputed_n);
    const totalN = countOf(row.totalCount ?? row.total_n);
    if (Number(row.legacyMixed ?? row.legacy_mixed) > 0) {
      group.legacyMixed += imputedN > 0 ? imputedN : totalN;
    } else {
      group.completeMs += numberOr(row.completeMs);
      group.completeN += countOf(row.completeN ?? row.completeCount);
      group.imputedN += imputedN;
    }
    group.ttftN += countOf(row.ttftCount ?? row.ttft_n);
    group.speedN += countOf(row.speedCount ?? row.speed_n);
    group.speedTokens += numberOr(row.speedTokens ?? row.speed_tokens);
    group.generationMs += numberOr(row.generationMs ?? row.gen_ms);
  }
  return [...groups.values()]
    .map((group) => {
      const meanTotalMs = group.completeN > 0 ? group.completeMs / group.completeN : null;
      return {
        model: group.model,
        completeSamples: group.completeN,
        imputedSamples: group.imputedN,
        legacyMixedSamples: group.legacyMixed,
        meanTotalMs,
        meanTotalText: meanTotalMs === null ? DASH : formatDuration(meanTotalMs),
        exact: meanTotalMs === null ? UNKNOWN_LABEL : formatDurationExact(meanTotalMs),
        ttftSamples: group.ttftN,
        speedSamples: group.speedN,
        tokensPerSecond: group.generationMs > 0 ? (group.speedTokens / group.generationMs) * 1000 : null,
      };
    })
    .sort((left, right) => right.completeSamples - left.completeSamples || left.model.localeCompare(right.model));
}

export function buildDiagnostics(perfRows, nowMinute, input = {}) {
  const now = numberOr(input?.now, Date.now());
  const minute = Number.isFinite(nowMinute) ? nowMinute : Math.floor(now / 60_000);
  const available = globalStore(input);
  return {
    windowMinutes: DIAGNOSTIC_WINDOW_MINUTES,
    available,
    reason: available ? null : storeReason(input),
    rows: available ? buildDiagnosticRows(perfRows, minute) : [],
  };
}

// ---- route inputs & context ----------------------------------------------

function normalizeUnit(unit, channelModel) {
  const provider = String(unit.provider || providerOf(channelModel) || "unknown");
  let ref = typeof unit.unitRef === "string" && /^u_[0-9a-f]{16}$/.test(unit.unitRef) ? unit.unitRef : null;
  if (!ref) {
    const key = unit.unitKey ?? unit.key;
    if (typeof key === "string" && key.includes("/")) {
      const slash = key.indexOf("/");
      ref = unitRef(key.slice(0, slash), key.slice(slash + 1));
    } else if (unit.accountId !== undefined && unit.accountId !== null) {
      ref = unitRef(provider, unit.accountId);
    } else if (unit.account !== undefined && unit.account !== null) {
      ref = unitRef(provider, unit.account);
    }
  }
  const displayName = displayNameFor(unit, provider, ref ?? unitRef(provider, "unknown"));
  if (!ref) ref = unitRef(provider, `label:${displayName}`);
  const local = isObject(unit.capacity)
    ? {
        held: countOf(unit.capacity.held),
        max: countOf(unit.capacity.max),
        scope: unit.capacity.scope === "unit_model" ? "unit_model" : "unit",
        stale: unit.capacity.stale === true,
        updatedAt: iso(unit.capacity.updatedAt),
      }
    : Number.isFinite(unit.capacityMax ?? unit.maxInFlight ?? unit.inFlight ?? unit.capacityHeld)
      ? {
          held: countOf(unit.capacityHeld ?? unit.inFlight),
          max: countOf(unit.capacityMax ?? unit.maxInFlight),
          scope: unit.capacityScope === "unit_model" ? "unit_model" : "unit",
          stale: unit.stale === true,
          updatedAt: iso(unit.capacityUpdatedAt),
        }
      : null;
  return {
    unitRef: ref,
    displayName,
    provider,
    model: String(unit.model ?? channelModel),
    localHealth: unit.localHealth ?? unit.health ?? "alive",
    localReason: unit.localReason ?? unit.reason ?? null,
    localNextProbeAt: iso(unit.localNextProbeAt ?? unit.nextProbeAt),
    coolingSince: iso(unit.coolingSince),
    capacity: local,
    stale: unit.stale === true,
  };
}

function normalizeChannel(channel) {
  const model = modelRef(channel.model ?? channel.ref, channel.provider);
  const units = (Array.isArray(channel.units) ? channel.units : Array.isArray(channel.rows) ? channel.rows : [])
    .filter(isObject)
    .map((unit) => normalizeUnit(unit, model));
  return {
    model,
    effort: channel.effort ?? channel.effortPolicy ?? null,
    posterior: channel.posterior ?? channel.prediction ?? channel.speed ?? channel.stats ?? null,
    units,
  };
}

function groupRows(rows) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue;
    const model = modelRef(row.model ?? row.ref, row.provider);
    if (!groups.has(model)) {
      groups.set(model, {
        model,
        effort: row.effort ?? row.effortPolicy ?? null,
        posterior: row.posterior ?? row.prediction ?? row.speed ?? null,
        units: [],
      });
    }
    groups.get(model).units.push(row);
  }
  return [...groups.values()];
}

function normalizeRoute(route) {
  const id = String(route.id ?? route.routeId ?? route.name ?? "route");
  const channels = (Array.isArray(route.channels) ? route.channels : groupRows(route.rows))
    .filter(isObject)
    .map(normalizeChannel);
  return {
    id,
    title: String(route.title ?? route.displayName ?? route.name ?? id),
    state: route.state,
    strategy: route.strategy ?? null,
    graph: route.graph ?? null,
    channels,
    available: channels.reduce(
      (sum, channel) => sum + channel.units.filter((unit) => unit.localHealth === "alive").length,
      0,
    ),
    totalUnits: channels.reduce((sum, channel) => sum + channel.units.length, 0),
  };
}

function normalizeRoutes(routes) {
  if (Array.isArray(routes)) return routes.filter(isObject).map(normalizeRoute);
  if (!isObject(routes)) return [];
  if (Array.isArray(routes.channels) || Array.isArray(routes.rows)) return [normalizeRoute(routes)];
  return Object.entries(routes)
    .filter(([, value]) => Array.isArray(value))
    .map(([id, rows]) => normalizeRoute({ id, rows }));
}

function describeGraph(node) {
  if (!isObject(node)) return null;
  if (node.type === "model") {
    return {
      type: "model",
      label: String(node.label ?? node.model ?? "未知模型"),
      tier: node.tier ?? null,
      effort: node.effort ?? null,
      offPeakOnly: node.offPeakOnly ?? null,
      children: [],
    };
  }
  if (node.type === "op") {
    return {
      type: "op",
      label: String(node.label ?? "组合"),
      tier: null,
      effort: null,
      offPeakOnly: null,
      children: (Array.isArray(node.children) ? node.children : []).map(describeGraph).filter(Boolean),
    };
  }
  if (node.type !== "rating" && node.type !== "fallback" && node.type !== "random") return null;
  return {
    type: node.type,
    label: OP_NAMES[node.type],
    tier: null,
    effort: null,
    offPeakOnly: null,
    children: (Array.isArray(node.children) ? node.children : []).map(describeGraph).filter(Boolean),
  };
}

export function contextFor(input) {
  const key = isObject(input) ? input : {};
  const cached = CONTEXTS.get(key);
  if (cached) return cached;
  const workers = buildWorkerList(key);
  const capacity = buildCapacity(key.capacityRows, key);
  const health = buildHealth(key.healthRows, key);
  const proof = buildProof(key.proofRows, key.now, key);
  const affinity = buildAffinity(key.affinityStats, key);
  const tokenTotals = buildTokenTotals(key.tokenTotals, key);
  const diagnostics = buildDiagnostics(key.perfRows, key.nowMinute, key);
  const healthIndex = new Map();
  for (const row of health.rows) {
    healthIndex.set(`${row.unitRef}\0${row.model}`, row);
    if (!row.model) healthIndex.set(`${row.unitRef}\0`, row);
  }
  const capacityIndex = new Map();
  for (const row of capacity.rows) {
    if (row.model) capacityIndex.set(`${row.unitRef}\0${row.model}`, row);
    else capacityIndex.set(`${row.unitRef}\0`, row);
  }
  const context = {
    workers,
    capacity,
    health,
    healthIndex,
    capacityIndex,
    proof,
    affinity,
    tokenTotals,
    diagnostics,
    perfIndex: new Map(diagnostics.rows.map((row) => [row.model, row])),
    routeInputs: normalizeRoutes(key.routes),
    period: periodView(key.period, numberOr(key.now, Date.now())),
    snapshotId: null,
  };
  CONTEXTS.set(key, context);
  return context;
}

export function healthFor(context, ref, model) {
  return context.healthIndex.get(`${ref}\0${model}`) ?? context.healthIndex.get(`${ref}\0`) ?? null;
}

export function capacityFor(context, ref, model) {
  return context.capacityIndex.get(`${ref}\0${model}`) ?? context.capacityIndex.get(`${ref}\0`) ?? null;
}

function unitHealth(unit, row, input) {
  if (row) return row.health;
  if (!globalStore(input)) {
    if (unit.localHealth === "dead" || unit.localHealth === "cooling") return "cooling";
    if (unit.localHealth === "busy") return "busy";
    return "alive";
  }
  return "alive";
}

function unitMetrics(health, row, capacity, input) {
  const global = globalStore(input);
  const label = HEALTH_LABELS[health] ?? HEALTH_LABELS.unknown;
  const m20 = global
    ? metric("M20", "账号健康", label, {
        exact: label,
        unit: "text",
        scope: "global",
        tone: health === "alive" ? "positive" : health === "cooling" ? "warning" : "normal",
      })
    : unavailable("M20", "账号健康", "共享状态不可用", { unit: "text", scope: "global" });

  let m21;
  if (!global) {
    m21 = unavailable("M21", "账号并发", "共享状态不可用", { unit: "count", scope: "global" });
  } else if (!capacity) {
    m21 = unavailable("M21", "账号并发", "无数据", { unit: "count", scope: "global" });
  } else if (capacity.stale) {
    m21 = unavailable("M21", "账号并发", "数据过期", { unit: "count", scope: "global" });
  } else if (capacity.max === 0) {
    m21 = metric("M21", "账号并发", "不限", {
      exact: "不限",
      unit: "count",
      scope: "global",
      detail: "全局 · 无限并发",
      tone: "muted",
    });
  } else {
    m21 = metric("M21", "账号并发", `${formatCount(capacity.held)}/${formatCount(capacity.max)}`, {
      exact: `${capacity.held}/${capacity.max}`,
      unit: "count",
      scope: "global",
      detail: `全局 ${formatCount(capacity.held)}/${formatCount(capacity.max)}`,
    });
  }

  const nextProbe = row?.nextProbeAt ?? null;
  const m22 = global
    ? nextProbe
      ? metric("M22", "下次探测", formatRelative(nextProbe, input?.now), {
          exact: nextProbe,
          unit: "text",
          scope: "global",
          detail: `下次探测 ${nextProbe}`,
        })
      : unavailable("M22", "下次探测", "无数据", { unit: "text", scope: "global" })
    : unavailable("M22", "下次探测", "共享状态不可用", { unit: "text", scope: "global" });

  const reason = health === "alive" ? null : (row?.reason ?? null);
  const m23 = global
    ? reason
      ? metric("M23", "冷却原因", reason, { exact: reason, unit: "text", scope: "global" })
      : unavailable("M23", "冷却原因", "无数据", { unit: "text", scope: "global" })
    : unavailable("M23", "冷却原因", "共享状态不可用", { unit: "text", scope: "global" });

  return { M20: m20, M21: m21, M22: m22, M23: m23 };
}

function channelPerf(channel, context) {
  const posterior = isObject(channel.posterior) ? channel.posterior : {};
  const totalMs = epochMillis(posterior.totalMs);
  const rd = Number.isFinite(posterior.rd) ? posterior.rd : null;
  const weight = Number.isFinite(posterior.weight) ? posterior.weight : null;
  const censored = Number.isFinite(posterior.censored) ? posterior.censored : null;
  const summary = context.perfIndex.get(channel.model) ?? null;
  const proof = context.proof.byModel[channel.model] ?? null;

  const m13 =
    totalMs === null
      ? unavailable("M13", "预测总耗时", "无数据", { unit: "ms", scope: "global" })
      : metric("M13", "预测总耗时", formatDuration(totalMs), {
          exact: formatDurationExact(totalMs),
          unit: "ms",
          scope: "global",
          detail: "全局后验预测",
        });
  const m14 =
    rd === null
      ? unavailable("M14", "RD", "无数据", { unit: "text", scope: "global" })
      : metric("M14", "RD", formatDecimal(rd, 2), {
          exact: String(rd),
          unit: "text",
          scope: "global",
          detail: "RD · 不确定性，不是排名",
        });
  const m15 =
    weight === null
      ? unavailable("M15", "证据权重", "无数据", { unit: "text", scope: "global" })
      : metric("M15", "证据权重", formatDecimal(weight, 1), {
          exact: String(weight),
          unit: "text",
          scope: "global",
          detail: "证据权重",
        });
  const m16 =
    censored === null
      ? unavailable("M16", "右删失", "无数据", { unit: "count", scope: "global" })
      : metric("M16", "右删失", formatCount(censored), {
          exact: formatTokensExact(censored),
          unit: "count",
          scope: "global",
          detail: "右删失",
        });
  const m17 = proof
    ? metric("M17", "无错并发实证", formatCount(proof.verified), {
        exact: formatTokensExact(proof.verified),
        unit: "count",
        scope: "global",
        detail: `全局实证下界 · 有效至 ${proof.until}`,
        tone: "positive",
      })
    : unavailable("M17", "无错并发实证", "无数据", { unit: "count", scope: "global" });
  const completeSamples = summary?.completeSamples ?? 0;
  const imputedSamples = summary?.imputedSamples ?? 0;
  const m18 =
    summary?.meanTotalMs !== null && summary?.meanTotalMs !== undefined
      ? metric("M18", "最近完整耗时", formatDuration(summary.meanTotalMs), {
          exact: formatDurationExact(summary.meanTotalMs),
          unit: "ms",
          scope: "global",
          detail: "近 30 分钟 · 完整样本平均",
          coverage: { observed: completeSamples + imputedSamples, complete: completeSamples },
        })
      : unavailable("M18", "最近完整耗时", "无数据", {
          unit: "ms",
          scope: "global",
        });
  const totalSamples = completeSamples + imputedSamples;
  const m19 =
    totalSamples > 0
      ? metric(
          "M19",
          "30 分钟完整/删失样本",
          `完整 ${formatCount(completeSamples)} / 删失 ${formatCount(imputedSamples)}`,
          {
            exact: `完整 ${completeSamples} / 删失 ${imputedSamples}`,
            unit: "count",
            scope: "global",
            detail: "近 30 分钟样本 · 完整与删失分开",
            coverage: { observed: totalSamples, complete: completeSamples },
          },
        )
      : unavailable("M19", "30 分钟完整/删失样本", "无数据", {
          unit: "count",
          scope: "global",
        });
  return { M13: m13, M14: m14, M15: m15, M16: m16, M17: m17, M18: m18, M19: m19 };
}

function unitView(unit, channel, context, input) {
  const row = healthFor(context, unit.unitRef, channel.model);
  const capacity = capacityFor(context, unit.unitRef, channel.model);
  const health = unitHealth(unit, row, input);
  const label = HEALTH_LABELS[health] ?? HEALTH_LABELS.unknown;
  const stale = capacity?.stale === true || unit.stale === true;
  return {
    unitRef: unit.unitRef,
    displayName: unit.displayName,
    provider: unit.provider,
    model: unit.model,
    health,
    healthLabel: label,
    metrics: unitMetrics(health, row, capacity, input),
    capacity: capacity
      ? {
          held: capacity.held,
          max: capacity.max,
          scope: capacity.scope,
          stale: capacity.stale,
          updatedAt: capacity.updatedAt,
        }
      : null,
    reason: row?.reason ?? (globalStore(input) ? null : sanitizeStatusReason(unit.localReason)),
    nextProbeAt: row?.nextProbeAt ?? (globalStore(input) ? null : unit.localNextProbeAt),
    coolingSince: health === "cooling" ? unit.coolingSince : null,
    stale,
  };
}

function channelView(channel, context, input) {
  const units = channel.units.map((unit) => unitView(unit, channel, context, input));
  const available = units.filter((unit) => unit.health === "alive").length;
  return {
    id: `${String(input?.routeId ?? "")}|${channel.model}`,
    model: channel.model,
    effort: typeof channel.effort === "string" && channel.effort.length > 0 ? channel.effort : DASH,
    available,
    totalUnits: units.length,
    perf: channelPerf(channel, context),
    units,
  };
}

function routeState(channels, input) {
  if (!catalogState(input).ready) return "loading";
  const total = channels.reduce((sum, channel) => sum + channel.totalUnits, 0);
  if (total === 0) return "empty";
  return channels.some((channel) => channel.available > 0) ? "alive" : "cooling";
}

/** One RouteView from the intermediate route input. */
export function toRouteView(route, _metrics, input = {}) {
  const normalized = normalizeRoute(isObject(route) ? route : {});
  const context = contextFor(input);
  const graph = describeGraph(normalized.graph);
  const channels = normalized.channels.map((channel) =>
    channelView(channel, context, { ...input, routeId: normalized.id }),
  );
  const available = channels.reduce((sum, channel) => sum + channel.available, 0);
  const totalUnits = channels.reduce((sum, channel) => sum + channel.totalUnits, 0);
  return {
    id: normalized.id,
    title: normalized.title,
    state: routeState(channels, input),
    available,
    totalUnits,
    strategy: normalized.strategy ?? (graph ? (OP_NAMES[graph.type] ?? graph.label) : "未知策略"),
    graph,
    channels,
  };
}
