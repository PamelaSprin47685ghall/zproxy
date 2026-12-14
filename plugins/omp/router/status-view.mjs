// Router status snapshot projection: one store transaction -> StatusSnapshotV3.

import { hostname } from "node:os";
import { AFFINITY_WINDOW_MINUTES } from "./affinity.mjs";
import { PERF_WINDOW_MINUTES } from "./perf.mjs";
import { buildSnapshot } from "./status-page/snapshot.mjs";

const MINUTE_MS = 60_000;

/** A JSON answer with no-store caching. */
export function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function emptyStatusData(store) {
  return {
    available: false,
    mode: store?.mode === "memory" ? "memory" : "unavailable",
    reason: "共享状态不可用",
    epoch: null,
    tokenTotals: null,
    perfRows: [],
    speedRows: [],
    workerRows: [],
    capacityRows: [],
    healthRows: [],
    proofRows: [],
    affinityStats: null,
  };
}

function readStatusData(store, now, period) {
  const minute = Math.floor(now / MINUTE_MS);
  const request = {
    now,
    period,
    perfSinceMinute: minute - (PERF_WINDOW_MINUTES - 1),
    perfUntilMinute: minute,
    affinitySinceMinute: minute - (AFFINITY_WINDOW_MINUTES - 1),
    workerSince: now - 5 * MINUTE_MS,
    healthSince: now - 7 * 24 * 60 * MINUTE_MS,
  };
  if (typeof store?.readStatusData === "function") return store.readStatusData(request);
  return emptyStatusData(store);
}

function speedSnapshot(speed, rows, at) {
  if (typeof speed?.snapshotFromRows === "function") {
    try {
      return speed.snapshotFromRows(rows ?? [], at);
    } catch {
      return {};
    }
  }
  return {};
}

function statusLimitOf(policy, key) {
  const value = Number(policy?.maxInFlight?.(key));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The route strategy graph, stripped of credentials and ranking state. */
export function buildTopology(planData, routeSet, hiddenRoutes) {
  const visit = (node) => {
    if (!node) return null;
    if (node.type === "model") {
      return {
        type: "model",
        model: node.model,
        tier: node.tier ?? null,
        effort: node.effort ?? null,
        offPeakOnly: node.offPeakOnly ?? null,
      };
    }
    return {
      type: node.type,
      children: (node.children ?? []).map(visit).filter(Boolean),
    };
  };
  const out = {};
  for (const [routeId, route] of Object.entries(planData?.routes ?? {})) {
    if (!routeSet.has(routeId) || hiddenRoutes?.has(routeId)) continue;
    out[routeId] = { graph: visit(route.graph) };
  }
  return out;
}

function buildStatusRoutes(ctx, period, at, speed, global) {
  const topology = buildTopology(ctx.planData, ctx.routeSet, ctx.hiddenRoutes);
  const routes = [];
  for (const routeId of ctx.routeSet) {
    if (ctx.hiddenRoutes?.has(routeId)) continue;
    const info = ctx.routeInfo(routeId);
    const channels = [];
    const byModel = new Map();
    for (const candidate of ctx.candidatesFor(routeId, period, at, { temperature: 0 })) {
      const traits = ctx.catalog.find?.(candidate.model);
      const eligible = Boolean(
        traits &&
          traits.contextWindow >= info.contextWindow &&
          [...info.require].every((modality) => traits.input?.includes(modality)),
      );
      if (!eligible && ctx.catalog.ready) continue;
      let channel = byModel.get(candidate.model);
      if (!channel) {
        channel = {
          model: candidate.model,
          effort: candidate.effort ?? null,
          posterior: speed[candidate.model] ?? null,
          units: [],
        };
        byModel.set(candidate.model, channel);
        channels.push(channel);
      }
      const unit = {
        unitKey: candidate.unitKey,
        displayName: candidate.unit.label,
        provider: candidate.provider,
        model: candidate.model,
      };
      if (!global) {
        const row = ctx.health?.localRow?.(candidate.unitKey, candidate.model) ?? null;
        const scope = ctx.capacityScope(candidate);
        unit.health = row?.state ?? "alive";
        unit.reason = row?.reason ?? null;
        unit.nextProbeAt = row?.state === "alive" ? row?.probeLeaseUntil || null : row?.until || null;
        unit.capacityHeld = typeof ctx.capacity?.localHeld === "function" ? ctx.capacity.localHeld(scope.key) : 0;
        unit.capacityMax = scope.limit;
        unit.capacityScope = scope.modelScoped ? "unit_model" : "unit";
        unit.stale = false;
      }
      channel.units.push(unit);
    }
    routes.push({
      id: routeId,
      title: ctx.displayNameOf(routeId),
      graph: topology[routeId]?.graph ?? null,
      channels,
    });
  }
  return routes;
}

function buildStatusCapacityRows(ctx, rows, routes, now) {
  const labels = ctx.accountLabels();
  const groups = new Map();
  const seed = (identity, base) => {
    let group = groups.get(identity);
    if (!group) {
      group = {
        ...base,
        held: 0,
        updatedAt: 0,
        worker: null,
        synthetic: true,
      };
      groups.set(identity, group);
    }
    return group;
  };

  for (const route of routes) {
    for (const channel of route.channels) {
      for (const unit of channel.units) {
        const unitKey = unit.unitKey;
        if (typeof unitKey !== "string" || unitKey === "") continue;
        const model = channel.model;
        const modelLimit = statusLimitOf(ctx.policy, model);
        const unitLimit = statusLimitOf(ctx.policy, unitKey);
        const modelScoped = modelLimit > 0;
        const identity = `${unitKey}\0${modelScoped ? model : ""}`;
        seed(identity, {
          unitKey,
          model: modelScoped ? model : null,
          scope: modelScoped ? "unit_model" : "unit",
          max: modelLimit > 0 ? modelLimit : unitLimit,
          displayName: labels.get(unitKey)?.label ?? unit.displayName,
        });
      }
    }
  }

  for (const row of rows) {
    const text = String(row.unit ?? "");
    if (text === "") continue;
    const space = text.lastIndexOf(" ");
    const unitKey = space > 0 ? text.slice(0, space) : text;
    if (unitKey === "") continue;
    const keyModel = row.model ?? (space > 0 ? text.slice(space + 1) : null);
    const modelLimit = keyModel ? statusLimitOf(ctx.policy, keyModel) : 0;
    const unitLimit = statusLimitOf(ctx.policy, unitKey);
    const modelScoped = modelLimit > 0;
    const identity = `${unitKey}\0${modelScoped ? keyModel : ""}`;
    const group = seed(identity, {
      unitKey,
      model: modelScoped ? keyModel : null,
      scope: modelScoped ? "unit_model" : "unit",
      max: modelLimit > 0 ? modelLimit : unitLimit,
      displayName: labels.get(unitKey)?.label,
    });
    group.synthetic = false;
    group.held += Math.max(0, Number(row.held) || 0);
    const rawAt = row.updatedAt ?? row.updated_at;
    const numeric = Number(rawAt);
    const at = Number.isFinite(numeric) ? numeric : Date.parse(rawAt) || 0;
    if (at >= group.updatedAt) {
      group.updatedAt = at;
      group.worker = row.worker;
    }
  }

  return [...groups.values()].map((group) => ({
    unit: group.scope === "unit_model" ? `${group.unitKey} ${group.model}` : group.unitKey,
    model: group.model,
    worker: group.worker ?? "*",
    held: group.held,
    max: group.max,
    scope: group.scope,
    updatedAt: group.synthetic || group.max === 0 ? now : group.updatedAt || now,
    ...(group.displayName ? { displayName: group.displayName } : {}),
    ...(group.synthetic ? { synthetic: true } : {}),
  }));
}

function buildStatusHealthRows(ctx, rows) {
  const labels = ctx.accountLabels();
  return rows.map((row) => {
    const key = typeof row.key === "string" ? row.key : "";
    const space = key.indexOf(" ");
    const unitKey = space > 0 ? key.slice(0, space) : key;
    const label = labels.get(unitKey)?.label;
    return label ? { ...row, displayName: label } : row;
  });
}

/** Build the StatusSnapshotV3 document from one router context in a single store read. */
export function buildRouterStatusView(ctx) {
  const at = ctx.now();
  const now = at.getTime();
  const periodId = ctx.periodAt(at);
  const data = readStatusData(ctx.store, now, periodId);
  const mode = data.mode === "sqlite" || data.mode === "memory" ? data.mode : "unavailable";
  const global = mode === "sqlite" && data.available === true;
  const store = {
    mode,
    available: global,
    reason: data.reason ?? (global ? null : "共享状态不可用"),
  };
  const routes = buildStatusRoutes(ctx, periodId, at, speedSnapshot(ctx.speed, data.speedRows, now), global);
  return buildSnapshot({
    now,
    nowMinute: Math.floor(now / MINUTE_MS),
    idFactory: ctx.idFactory,
    answeredBy: ctx.store?.worker ?? `${hostname()}:${process.pid}`,
    buildVersion: ctx.buildVersion ?? "—",
    epoch: data.epoch ?? null,
    store,
    period: {
      id: periodId,
      label: periodId === "peak" ? "高峰时段" : "闲时时段",
      nextSwitch: ctx.nextSwitch(at),
    },
    catalog: Boolean(ctx.catalog?.ready),
    routes,
    perfRows: data.perfRows ?? [],
    workerRows: data.workerRows ?? [],
    capacityRows: global ? buildStatusCapacityRows(ctx, data.capacityRows ?? [], routes, now) : [],
    healthRows: global ? buildStatusHealthRows(ctx, data.healthRows ?? []) : [],
    proofRows: data.proofRows ?? [],
    affinityStats: data.affinityStats ?? null,
    tokenTotals: data.tokenTotals ?? null,
  });
}

/** Format the status JSON HTTP response, returning 503 if SQLite store is unavailable. */
export function buildRouterStatusResponse(ctx) {
  const snapshot = buildRouterStatusView(ctx);
  if (snapshot.store.mode === "sqlite" && snapshot.store.available === false) {
    return jsonResponse(503, {
      error: "store_unavailable",
      snapshotId: snapshot.snapshotId,
      generatedAt: snapshot.generatedAt,
      buildVersion: snapshot.buildVersion,
    });
  }
  return jsonResponse(200, snapshot);
}
