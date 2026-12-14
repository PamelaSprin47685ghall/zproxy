// StatusSnapshotV3: the one status payload shared by the HTML page and the
// JSON endpoint. Pure: no database, DOM, or Node/Bun built-in import.

import { buildNotices, buildSnapshotMetrics } from "./metrics.mjs";
import {
  catalogState,
  defaultSnapshotId,
  escapeJsonForTemplate,
  iso,
  OVERVIEW,
  PERIOD_LABELS,
  safeUrl,
  sanitizeStatusReason,
  STATUS_SCHEMA_VERSION,
  storeState,
  unitRef,
  withoutUndefined,
} from "./primitives.mjs";
import {
  buildAffinity,
  buildCapacity,
  buildDiagnostics,
  buildHealth,
  buildProof,
  buildTokenTotals,
  buildWorkers,
  contextFor,
  toRouteView,
} from "./views.mjs";

export {
  buildAffinity,
  buildCapacity,
  buildDiagnostics,
  buildHealth,
  buildNotices,
  buildProof,
  buildSnapshotMetrics,
  buildTokenTotals,
  buildWorkers,
  escapeJsonForTemplate,
  PERIOD_LABELS,
  safeUrl,
  sanitizeStatusReason,
  STATUS_SCHEMA_VERSION,
  toRouteView,
  unitRef,
};

/** Build exactly one StatusSnapshotV3 from the S2 §3.4 input. */
export function buildSnapshot(input = {}) {
  const rawNow = input?.now instanceof Date ? input.now.getTime() : input?.now;
  const now = Number.isFinite(rawNow) ? rawNow : Date.now();
  const normalized = {
    ...input,
    now,
    nowMinute: Number.isFinite(input?.nowMinute) ? input.nowMinute : Math.floor(now / 60_000),
  };
  const context = contextFor(normalized);
  const snapshotId = typeof normalized.idFactory === "function" ? String(normalized.idFactory()) : defaultSnapshotId();
  context.snapshotId = snapshotId;
  const metrics = buildSnapshotMetrics(normalized);
  const routes = context.routeInputs.map((route) => toRouteView(route, metrics, normalized));
  const epochRaw = normalized.tokenTotals?.epoch ?? normalized.epoch;
  return withoutUndefined({
    schemaVersion: STATUS_SCHEMA_VERSION,
    snapshotId,
    generatedAt: new Date(now).toISOString(),
    answeredBy: String(normalized.answeredBy ?? normalized.store?.worker ?? "unknown"),
    buildVersion: String(normalized.buildVersion ?? "—"),
    epoch: {
      id: typeof epochRaw?.id === "string" && epochRaw.id.length > 0 ? epochRaw.id : null,
      since: iso(epochRaw?.since),
    },
    store: storeState(normalized),
    period: context.period,
    catalog: catalogState(normalized),
    overview: {
      primary: OVERVIEW.primary.map((group) => ({
        key: group.key,
        metricIds: [...group.metricIds],
        ...(group.detailMetricIds ? { detailMetricIds: [...group.detailMetricIds] } : {}),
      })),
      secondary: OVERVIEW.secondary.map((group) => ({ key: group.key, metricIds: [...group.metricIds] })),
    },
    metrics,
    routes,
    diagnostics: context.diagnostics,
    workers: context.workers,
    capacity: context.capacity,
    health: context.health,
    proof: context.proof,
    affinity: context.affinity,
    tokenTotals: context.tokenTotals,
    notices: buildNotices(normalized),
  });
}
