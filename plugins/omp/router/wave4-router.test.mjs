import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAccountCooldowns } from "../remote-routing.mjs";
import { PROBE_STATE } from "../shim/contracts.mjs";
import { VERDICT_SOURCE } from "./attempt.mjs";
import { FAILURE } from "./failures.mjs";
import {
  BUSY_PROBE_MS,
  classifyProbeVerdict,
  createCandidateProber,
  LONG_COOLDOWN_MS,
  PROBE_LEASE_MS,
  sanitizedReason as proberSanitizedReason,
  SHORT_COOLDOWN_MS,
} from "./prober.mjs";
import {
  createUsageTap,
  LazyRouter,
  sanitizedReason as routerSanitizedReason,
  SERVED_BY_HEADERS,
} from "./router.mjs";
import * as stateStoreMod from "./state-store.mjs";
import * as snapshotMod from "./status-page/snapshot.mjs";
import {
  buildAffinity,
  buildCapacity,
  buildDiagnostics,
  buildHealth,
  buildNotices,
  buildProof,
  buildSnapshot,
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
} from "./status-page/snapshot.mjs";
import * as storeSchemaMod from "./store-schema.mjs";
import {
  ensureTokenEpoch,
  migrateStatusV3,
  prepareStatements,
  reasonRank,
  STATE_SCHEMA,
  STATE_VERSION,
  STATUS_V3_FEATURE,
  STATUS_V3_SCHEMA,
} from "./store-schema.mjs";

// ---------------------------------------------------------------------------
// 1. prober.mjs: verdict classification, benching, single-flight & fencing
// ---------------------------------------------------------------------------

function makeCandidate(unitKey = "openai/acct-1", model = "openai/gpt-5", label = "openai#1") {
  return {
    unitKey,
    model,
    provider: unitKey.split("/")[0],
    unit: { label },
  };
}

function createProberHarness({
  clockStart = 1_700_000_000_000,
  healthOverrides = {},
  capacityOverrides = {},
  dispatcherRun,
  scope = { key: "openai/acct-1", limit: 2, modelScoped: false },
  settings = {},
} = {}) {
  let clock = clockStart;
  const events = [];
  const markDeadCalls = [];
  const markAliveCalls = [];
  const claimCalls = [];
  const slotReleases = [];
  const attemptCalls = [];
  const dispatcherCalls = [];

  const health = {
    stateOf: () => PROBE_STATE.ALIVE,
    markDead: (unitKey, model, opts) => {
      markDeadCalls.push({ unitKey, model, ...opts });
      return true;
    },
    markAlive: (unitKey, model, opts) => {
      markAliveCalls.push({ unitKey, model, ...opts });
      return true;
    },
    claimProbe: (unitKey, model, leaseMs) => {
      claimCalls.push({ unitKey, model, leaseMs });
      return { claimed: true, fence: claimCalls.length };
    },
    ...healthOverrides,
  };

  const capacity = {
    hasRoom: () => true,
    slot: (key) => {
      let released = false;
      const entry = { key, releases: 0 };
      slotReleases.push(entry);
      return {
        granted: true,
        release() {
          if (!released) {
            released = true;
            entry.releases += 1;
          }
        },
      };
    },
    ...capacityOverrides,
  };

  const catalog = {
    find: () => ({ reasoning: false, efforts: [] }),
  };

  const dispatcher = {
    internalRequest: (path, body) => ({ path, body }),
    run: async (attempt, request, opts) => {
      dispatcherCalls.push({ attempt, request, opts });
      if (dispatcherRun) return dispatcherRun(attempt, request, opts);
      return { verdict: { ok: true, status: 200, source: VERDICT_SOURCE.UPSTREAM }, response: null };
    },
  };

  const prober = createCandidateProber({
    health,
    capacity,
    catalog,
    dispatcher,
    policy: { maxInFlight: () => scope.limit },
    settings: {
      probeIntervalMs: 600_000,
      probeMaxTokens: 16,
      probePrompt: "ping",
      probeTimeoutMs: 5_000,
      ...settings,
    },
    now: () => new Date(clock),
    emit: (name, payload) => events.push({ name, payload }),
    capacityScope: () => scope,
    newAttempt: async (candidate, traits, faultKind, effort) => {
      const attempt = { candidate, traits, faultKind, effort };
      attemptCalls.push(attempt);
      return attempt;
    },
  });

  return {
    prober,
    getClock: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    events,
    markDeadCalls,
    markAliveCalls,
    claimCalls,
    slotReleases,
    attemptCalls,
    dispatcherCalls,
  };
}

describe("prober.mjs: constants, verdict classification, benching & single-flight fencing", () => {
  test("exports exact cooldown/lease constants and stays aligned with router.mjs re-exports", () => {
    expect(SHORT_COOLDOWN_MS).toBe(30_000);
    expect(LONG_COOLDOWN_MS).toBe(1_800_000);
    expect(BUSY_PROBE_MS).toBe(60_000);
    expect(PROBE_LEASE_MS).toBe(180_000);
    expect(typeof LazyRouter).toBe("function");
    expect(typeof createUsageTap).toBe("function");
    expect(SERVED_BY_HEADERS).toEqual({
      unit: "x-lazy-router-unit",
      model: "x-lazy-router-model",
    });

    // sanitizedReason must never leak upstream error text or credentials.
    const verdict = {
      source: VERDICT_SOURCE.UPSTREAM,
      status: 429,
      detail: "Bearer sk-secret-1234567890 quota blown",
      message: "raw upstream message",
    };
    expect(proberSanitizedReason(verdict)).toBe("upstream 429 Too Many Requests");
    expect(routerSanitizedReason(verdict)).toBe(proberSanitizedReason(verdict));
    expect(proberSanitizedReason({ source: VERDICT_SOURCE.NETWORK, status: 0 })).toBe("network 0");
  });

  test.each([
    // [label, verdict, expectedState]
    ["ok overrides everything -> ALIVE", { ok: true, status: 500, source: VERDICT_SOURCE.NETWORK, category: "quota" }, PROBE_STATE.ALIVE],
    ["NETWORK source beats 503 status -> DEAD", { ok: false, status: 503, source: VERDICT_SOURCE.NETWORK }, PROBE_STATE.DEAD],
    ["TIMEOUT source beats 408 status -> DEAD", { ok: false, status: 408, source: VERDICT_SOURCE.TIMEOUT }, PROBE_STATE.DEAD],
    ["CREDENTIAL source beats 429 status -> DEAD", { ok: false, status: 429, source: VERDICT_SOURCE.CREDENTIAL }, PROBE_STATE.DEAD],
    ["category=quota beats 429 status -> DEAD", { ok: false, status: 429, source: VERDICT_SOURCE.UPSTREAM, category: "quota" }, PROBE_STATE.DEAD],
    ["category=quota beats 500 status -> DEAD", { ok: false, status: 500, source: VERDICT_SOURCE.UPSTREAM, category: "quota" }, PROBE_STATE.DEAD],
    ["upstream 408 without timeout source -> BUSY", { ok: false, status: 408, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.BUSY],
    ["upstream 429 without quota category -> BUSY", { ok: false, status: 429, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.BUSY],
    ["upstream 500 -> BUSY", { ok: false, status: 500, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.BUSY],
    ["upstream 503 -> BUSY", { ok: false, status: 503, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.BUSY],
    ["upstream 599 upper bound -> BUSY", { ok: false, status: 599, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.BUSY],
    ["upstream 401 -> DEAD", { ok: false, status: 401, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.DEAD],
    ["upstream 403 -> DEAD", { ok: false, status: 403, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.DEAD],
    ["upstream 400 -> DEAD", { ok: false, status: 400, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.DEAD],
    ["status 600 out of 5xx range -> DEAD", { ok: false, status: 600, source: VERDICT_SOURCE.UPSTREAM }, PROBE_STATE.DEAD],
  ])("classifyProbeVerdict: %s", (_label, verdict, expected) => {
    expect(classifyProbeVerdict(verdict)).toBe(expected);
  });

  test.each([
    // [label, kind, verdict, markDeadReturns, expectedCooldownMs, expectedReasonPrefix, shouldTrackLocal]
    [
      "429 non-quota QUOTA -> SHORT_COOLDOWN_MS",
      FAILURE.QUOTA,
      { source: VERDICT_SOURCE.UPSTREAM, status: 429 },
      true,
      SHORT_COOLDOWN_MS,
      "quota: upstream 429",
      true,
    ],
    [
      "429 explicit category=quota -> LONG_COOLDOWN_MS",
      FAILURE.QUOTA,
      { source: VERDICT_SOURCE.UPSTREAM, status: 429, category: "quota" },
      true,
      LONG_COOLDOWN_MS,
      "quota: upstream 429",
      true,
    ],
    [
      "402 QUOTA -> LONG_COOLDOWN_MS",
      FAILURE.QUOTA,
      { source: VERDICT_SOURCE.UPSTREAM, status: 402 },
      true,
      LONG_COOLDOWN_MS,
      "quota: upstream 402",
      true,
    ],
    [
      "THROTTLE 429 -> SHORT_COOLDOWN_MS with throttle prefix",
      FAILURE.THROTTLE,
      { source: VERDICT_SOURCE.UPSTREAM, status: 429 },
      true,
      SHORT_COOLDOWN_MS,
      "throttle: upstream 429",
      true,
    ],
    [
      "TRANSIENT 503 -> SHORT_COOLDOWN_MS with transient prefix",
      FAILURE.TRANSIENT,
      { source: VERDICT_SOURCE.UPSTREAM, status: 503 },
      true,
      SHORT_COOLDOWN_MS,
      "transient: upstream 503",
      true,
    ],
    [
      "STALE_CONNECTION -> SHORT_COOLDOWN_MS with transient prefix",
      FAILURE.STALE_CONNECTION,
      { source: VERDICT_SOURCE.NETWORK, status: 0 },
      true,
      SHORT_COOLDOWN_MS,
      "transient: network 0",
      true,
    ],
    [
      "CREDENTIAL 401 -> LONG_COOLDOWN_MS with credential prefix",
      FAILURE.CREDENTIAL,
      { source: VERDICT_SOURCE.UPSTREAM, status: 401 },
      true,
      LONG_COOLDOWN_MS,
      "credential: upstream 401",
      true,
    ],
    [
      "UNIT failure -> LONG_COOLDOWN_MS with bare sanitized reason",
      FAILURE.UNIT,
      { source: VERDICT_SOURCE.UPSTREAM, status: 500 },
      true,
      LONG_COOLDOWN_MS,
      "upstream 500",
      true,
    ],
    [
      "rejected markDead(false) on stronger shared cooldown MUST NOT pollute cooling or timers",
      FAILURE.THROTTLE,
      { source: VERDICT_SOURCE.UPSTREAM, status: 429 },
      false,
      SHORT_COOLDOWN_MS,
      "throttle: upstream 429",
      false,
    ],
  ])("bench: %s", (_label, kind, verdict, markDeadReturns, expectedCooldownMs, expectedPrefix, shouldTrackLocal) => {
    const h = createProberHarness({
      healthOverrides: {
        markDead: (unitKey, model, opts) => {
          h.markDeadCalls.push({ unitKey, model, ...opts });
          return markDeadReturns;
        },
      },
    });
    const candidate = makeCandidate();
    try {
      h.prober.bench(candidate, kind, verdict);
      expect(h.markDeadCalls).toHaveLength(1);
      expect(h.markDeadCalls[0].until).toBe(h.getClock() + expectedCooldownMs);
      expect(h.markDeadCalls[0].reason.startsWith(expectedPrefix)).toBe(true);

      const key = h.prober.candidateKey(candidate);
      if (shouldTrackLocal) {
        expect(h.prober.cooling.has(key)).toBe(true);
        expect(h.prober.cooling.get(key).nextProbeAt).toBe(h.getClock() + expectedCooldownMs);
        expect(h.prober.probeTimers.has(key)).toBe(true);
        // ensureProbe must be idempotent when a timer already exists.
        const firstTimer = h.prober.probeTimers.get(key);
        h.prober.ensureProbe(candidate);
        expect(h.prober.probeTimers.get(key)).toBe(firstTimer);
      } else {
        expect(h.prober.cooling.has(key)).toBe(false);
        expect(h.prober.probeTimers.has(key)).toBe(false);
      }
    } finally {
      h.prober.dispose();
    }
  });

  test("probe enforces single-flight per (unitKey, model), isolates sibling models, cancels body, uses fence, and clears cooling on ALIVE", async () => {
    const gates = new Map();
    let bodyCancelled = 0;
    const h = createProberHarness({
      dispatcherRun: async (attempt) => {
        const d = Promise.withResolvers();
        gates.set(attempt.candidate.model, d);
        await d.promise;
        return {
          verdict: { ok: true, status: 200, source: VERDICT_SOURCE.UPSTREAM },
          response: {
            body: {
              cancel: async () => {
                bodyCancelled += 1;
              },
            },
          },
        };
      },
    });
    const c1 = makeCandidate("openai/acct-1", "openai/gpt-5");
    const c2 = makeCandidate("openai/acct-1", "openai/gpt-5-mini");
    try {
      h.prober.rememberCooling(c1, "upstream 429", h.getClock() + SHORT_COOLDOWN_MS);
      expect(h.prober.cooling.has(h.prober.candidateKey(c1))).toBe(true);

      // Concurrent probes of the exact same (unitKey, model) coalesce to one Promise and one run.
      const p1 = h.prober.probe(c1);
      const p2 = h.prober.probe(c1);
      expect(p1).toBe(p2);
      expect(h.prober.probesInFlight.size).toBe(1);

      // A sibling model on the same unitKey runs independently as a background probe.
      const pOther = h.prober.probe(c2, { background: true });
      expect(pOther).not.toBe(p1);
      expect(h.prober.probesInFlight.size).toBe(2);

      await new Promise((r) => setTimeout(r, 0));
      expect(h.dispatcherCalls).toHaveLength(2);
      expect(h.claimCalls).toEqual([
        { unitKey: c1.unitKey, model: c1.model, leaseMs: PROBE_LEASE_MS },
        { unitKey: c2.unitKey, model: c2.model, leaseMs: PROBE_LEASE_MS },
      ]);

      gates.get(c1.model).resolve();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe(PROBE_STATE.ALIVE);
      expect(r2).toBe(PROBE_STATE.ALIVE);
      expect(h.markAliveCalls).toEqual([{ unitKey: c1.unitKey, model: c1.model, fence: 1 }]);
      expect(h.prober.cooling.has(h.prober.candidateKey(c1))).toBe(false);
      expect(h.events).toHaveLength(1);
      expect(h.events[0].name).toBe("probe");
      expect(h.events[0].payload).toMatchObject({ unit: c1.unit.label, model: c1.model, state: PROBE_STATE.ALIVE });

      // Background probe resolves cleanly without emitting a foreground "probe" event.
      gates.get(c2.model).resolve();
      expect(await pOther).toBe(PROBE_STATE.ALIVE);
      expect(h.events).toHaveLength(1);
      expect(h.prober.probesInFlight.size).toBe(0);
      expect(bodyCancelled).toBe(2);
      expect(h.slotReleases).toEqual([
        { key: "openai/acct-1", releases: 1 },
        { key: "openai/acct-1", releases: 1 },
      ]);
    } finally {
      for (const gate of gates.values()) gate.resolve();
      h.prober.dispose();
    }
  });

  test("probe handles lease contention, capacity exhaustion, thrown errors, stale fence rejection, and dispose()", async () => {
    const candidate = makeCandidate();

    // 1. Unclaimed lease -> BUSY without touching capacity or dispatcher.
    const hContended = createProberHarness({
      healthOverrides: { claimProbe: () => ({ claimed: false }) },
    });
    try {
      expect(await hContended.prober.probe(candidate)).toBe(PROBE_STATE.BUSY);
      expect(hContended.dispatcherCalls).toHaveLength(0);
      expect(hContended.markDeadCalls).toHaveLength(0);
    } finally {
      hContended.prober.dispose();
    }

    // 2. Capacity full (hasRoom=false) -> releases lease as BUSY with fence.
    const hFull = createProberHarness({
      capacityOverrides: { hasRoom: () => false },
    });
    try {
      expect(await hFull.prober.probe(candidate)).toBe(PROBE_STATE.BUSY);
      expect(hFull.dispatcherCalls).toHaveLength(0);
      expect(hFull.markDeadCalls).toHaveLength(1);
      expect(hFull.markDeadCalls[0]).toMatchObject({
        state: PROBE_STATE.BUSY,
        fence: 1,
        until: hFull.getClock() + BUSY_PROBE_MS,
      });
    } finally {
      hFull.prober.dispose();
    }

    // 3. Slot denied -> releases lease as BUSY with fence.
    const hNoSlot = createProberHarness({
      capacityOverrides: { slot: () => ({ granted: false, release() {} }) },
    });
    try {
      expect(await hNoSlot.prober.probe(candidate)).toBe(PROBE_STATE.BUSY);
      expect(hNoSlot.dispatcherCalls).toHaveLength(0);
      expect(hNoSlot.markDeadCalls[0]).toMatchObject({ state: PROBE_STATE.BUSY, fence: 1 });
    } finally {
      hNoSlot.prober.dispose();
    }

    // 4. Dispatcher throws -> marks DEAD with fence, releases slot, respects probeIntervalMs,
    //    and when markDead returns false (stale fence), refuses to pollute local cooling.
    const hThrowStale = createProberHarness({
      dispatcherRun: async () => {
        throw new Error("socket reset by peer");
      },
      healthOverrides: {
        markDead: (unitKey, model, opts) => {
          hThrowStale.markDeadCalls.push({ unitKey, model, ...opts });
          return false;
        },
      },
      settings: { probeIntervalMs: 420_000 },
    });
    try {
      expect(await hThrowStale.prober.probe(candidate)).toBe(PROBE_STATE.DEAD);
      expect(hThrowStale.slotReleases).toEqual([{ key: "openai/acct-1", releases: 1 }]);
      expect(hThrowStale.markDeadCalls[0]).toMatchObject({
        fence: 1,
        until: hThrowStale.getClock() + 420_000,
        reason: "socket reset by peer",
      });
      expect(hThrowStale.prober.cooling.size).toBe(0);
    } finally {
      hThrowStale.prober.dispose();
    }

    // 5. dispose() clears probeTimers, probesInFlight, and cooling completely.
    const hDispose = createProberHarness();
    hDispose.prober.bench(candidate, FAILURE.THROTTLE, { source: VERDICT_SOURCE.UPSTREAM, status: 429 });
    expect(hDispose.prober.probeTimers.size).toBe(1);
    expect(hDispose.prober.cooling.size).toBe(1);
    hDispose.prober.dispose();
    expect(hDispose.prober.probeTimers.size).toBe(0);
    expect(hDispose.prober.probesInFlight.size).toBe(0);
    expect(hDispose.prober.cooling.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. store-schema.mjs & state-store.mjs: migration idempotency, reasonRank & SQL
// ---------------------------------------------------------------------------

describe("store-schema.mjs & state-store.mjs: v2->v3 migration, reasonRank & prepared statements", () => {
  test("store-schema.mjs exports schema/migration/statement symbols and state-store.mjs re-exports legacy public API", () => {
    expect(STATE_VERSION).toBe(2);
    expect(STATUS_V3_FEATURE).toBe("status-v3");
    expect(typeof STATE_SCHEMA).toBe("string");
    expect(typeof STATUS_V3_SCHEMA).toBe("string");
    expect(typeof migrateStatusV3).toBe("function");
    expect(typeof ensureTokenEpoch).toBe("function");
    expect(typeof reasonRank).toBe("function");
    expect(typeof prepareStatements).toBe("function");

    expect(stateStoreMod.STATE_VERSION).toBe(storeSchemaMod.STATE_VERSION);
    expect(stateStoreMod.STATUS_V3_FEATURE).toBe(storeSchemaMod.STATUS_V3_FEATURE);
    expect(stateStoreMod.STATE_SCHEMA).toBe(storeSchemaMod.STATE_SCHEMA);
    expect(stateStoreMod.migrateStatusV3).toBe(storeSchemaMod.migrateStatusV3);
    expect(stateStoreMod.ensureTokenEpoch).toBe(storeSchemaMod.ensureTokenEpoch);
    expect(stateStoreMod.reasonRank).toBe(storeSchemaMod.reasonRank);
    expect(typeof stateStoreMod.StateStore).toBe("function");
  });

  test("migrateStatusV3 is strictly idempotent on a native v2 DB, segregates legacy_mixed buckets, and backfills legacy epoch", () => {
    const db = new Database(":memory:");
    try {
      db.exec(STATE_SCHEMA);
      db.exec(`PRAGMA user_version = ${STATE_VERSION}`);
      const sinceIso = "2026-01-15T08:00:00.000Z";
      db.query("INSERT INTO metadata (name, value) VALUES ('since', ?)").run(sinceIso);

      // 1) Pure complete v2 bucket (imputed_n = 0) -> adopted into complete_*.
      db.query(
        `INSERT INTO perf (model, period, minute, total_ms, total_n, total_log, total_log_sq, imputed_n, updated_at)
         VALUES ('openai/gpt-5', 'peak', 100, 500, 5, 10.5, 25.0, 0, 1000)`,
      ).run();
      // 2) Mixed v2 bucket (imputed_n > 0) -> marked legacy_mixed = 1, complete_n MUST stay 0.
      db.query(
        `INSERT INTO perf (model, period, minute, total_ms, total_n, total_log, total_log_sq, imputed_n, updated_at)
         VALUES ('openai/gpt-5', 'peak', 101, 900, 5, 15.0, 50.0, 2, 1000)`,
      ).run();
      // 3) Empty v2 bucket (total_n = 0, imputed_n = 0) -> stays clean zero.
      db.query(
        `INSERT INTO perf (model, period, minute, total_ms, total_n, total_log, total_log_sq, imputed_n, updated_at)
         VALUES ('openai/gpt-5', 'peak', 102, 0, 0, 0, 0, 0, 1000)`,
      ).run();

      db.query(
        `INSERT INTO totals (provider, model, uncached_input, cached_input, output, complete, seen_uncached, seen_cached, seen_output)
         VALUES ('mistral', 'zai-glm-5-3-flash', 1000, 500, 250, 3, 3, 2, 3)`,
      ).run();

      // Run migration TWICE with distinct timestamps to catch non-idempotent DDL or double backfill.
      migrateStatusV3(db, 1_700_000_000_000);
      migrateStatusV3(db, 1_700_000_123_000);

      const perfRows = db
        .query("SELECT minute, complete_ms, complete_log, complete_log_sq, complete_n, imputed_n, legacy_mixed FROM perf ORDER BY minute")
        .all();
      expect(perfRows).toEqual([
        { minute: 100, complete_ms: 500, complete_log: 10.5, complete_log_sq: 25, complete_n: 5, imputed_n: 0, legacy_mixed: 0 },
        { minute: 101, complete_ms: 0, complete_log: 0, complete_log_sq: 0, complete_n: 0, imputed_n: 2, legacy_mixed: 1 },
        { minute: 102, complete_ms: 0, complete_log: 0, complete_log_sq: 0, complete_n: 0, imputed_n: 0, legacy_mixed: 0 },
      ]);

      const epoch = ensureTokenEpoch(db, 1_700_000_200_000);
      expect(epoch).toEqual({ id: "legacy", since: sinceIso });

      const migratedTotals = db
        .query("SELECT epoch, provider, model, uncached_input, cached_input, output, complete FROM token_totals")
        .all();
      expect(migratedTotals).toEqual([
        {
          epoch: "legacy",
          provider: "mistral",
          model: "zai-glm-5-3-flash",
          uncached_input: 1000,
          cached_input: 500,
          output: 250,
          complete: 3,
        },
      ]);
    } finally {
      db.close();
    }

    // Fresh DB without legacy totals creates a unique epoch and preserves it across calls.
    const fresh = new Database(":memory:");
    try {
      fresh.exec(STATE_SCHEMA);
      migrateStatusV3(fresh, 1_700_000_000_000);
      const first = ensureTokenEpoch(fresh, 1_700_000_000_000);
      const second = ensureTokenEpoch(fresh, 1_700_000_999_000);
      expect(first.id.startsWith("epoch_")).toBe(true);
      expect(second).toEqual(first);
    } finally {
      fresh.close();
    }
  });

  test.each([
    [null, 0],
    [undefined, 0],
    ["", 0],
    ["timeout waiting for first byte", 1],
    ["upstream 502 bad gateway", 1],
    ["quota exhausted", 2],
    ["upstream 429 Too Many Requests", 2],
    ["rate limit exceeded", 2],
    ["provider capacity overloaded", 2],
    ["credential revoked", 3],
    ["upstream 401 Unauthorized", 3],
    ["upstream 403 Forbidden", 3],
    ["account suspended for billing violation", 3],
    ["401 auth error mentioning quota and 429", 3],
  ])("reasonRank(%j) === %d", (reason, expected) => {
    expect(reasonRank(reason)).toBe(expected);
  });

  test("prepareStatements(db) exposes all core statements and executes cleanly inside a transaction", () => {
    const db = new Database(":memory:");
    try {
      db.exec(STATE_SCHEMA);
      migrateStatusV3(db, 1_700_000_000_000);
      const epoch = ensureTokenEpoch(db, 1_700_000_000_000);
      const stmts = prepareStatements(db);

      const requiredKeys = [
        "ensureMeta",
        "reserve",
        "sumHeld",
        "allHeld",
        "dropHeld",
        "deleteEmpty",
        "readHealth",
        "listHealth",
        "claimLease",
        "writeHealth",
        "writeHealthFenced",
        "markAliveFenced",
        "upsertCooldown",
        "selectCooldowns",
        "dropCooldowns",
        "writePerf",
        "selectPerf",
        "addTotals",
        "addEpochTotals",
        "selectEpochTotals",
        "writeWorkerLoad",
        "selectWorkerLoads",
        "selectCapacityRows",
        "selectHealthRows",
        "selectProofRows",
      ];
      for (const key of requiredKeys) {
        expect(typeof stmts[key]?.run).toBe("function");
      }

      const now = 1_700_000_000_000;
      const runTx = db.transaction(() => {
        const r1 = stmts.reserve.run("openai/a1", "w1", now, "openai/a1", 1);
        const r2 = stmts.reserve.run("openai/a1", "w2", now, "openai/a1", 1);
        expect(r1.changes).toBe(1);
        expect(r2.changes).toBe(0);
        expect(stmts.sumHeld.get("openai/a1").held).toBe(1);

        const lease1 = stmts.claimLease.get({ $key: "openai/a1 openai/gpt-5", $alive: "alive", $until: now + 1000, $now: now });
        expect(lease1.fencing_token).toBe(1);
        const lease2 = stmts.claimLease.get({ $key: "openai/a1 openai/gpt-5", $alive: "alive", $until: now + 5000, $now: now + 2000 });
        expect(lease2.fencing_token).toBe(2);

        const staleWrite = stmts.writeHealthFenced.run({
          $key: "openai/a1 openai/gpt-5",
          $state: "dead",
          $until: now + 60_000,
          $reason: "stale",
          $rank: 2,
          $updatedAt: now + 2001,
          $fence: 1,
        });
        expect(staleWrite.changes).toBe(0);

        const liveWrite = stmts.writeHealthFenced.run({
          $key: "openai/a1 openai/gpt-5",
          $state: "dead",
          $until: now + 60_000,
          $reason: "quota: 429",
          $rank: 2,
          $updatedAt: now + 2001,
          $fence: 2,
        });
        expect(liveWrite.changes).toBe(1);

        stmts.writePerf.run("openai/gpt-5", "peak", 50, 100, 1, 20, 1, 20, 200, 1, 300, 1, 5.7, 32.5, 0, 300, 5.7, 32.5, 1, 0, 0, now);
        stmts.writePerf.run("openai/gpt-5", "peak", 50, 50, 1, 10, 1, 10, 100, 1, 150, 1, 5.0, 25.0, 0, 150, 5.0, 25.0, 1, 0, 1, now + 1);
        const perf = stmts.selectPerf.all("peak", 50);
        expect(perf).toHaveLength(1);
        expect(perf[0].completeN).toBe(2);
        expect(perf[0].completeMs).toBe(450);
        expect(perf[0].legacyMixed).toBe(1);

        stmts.addEpochTotals.run(epoch.id, "mistral", "zai-glm-5-3-flash", 100, 50, 25, 1, 1, 1, now);
        const rows = stmts.selectEpochTotals.all(epoch.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].uncachedInput).toBe(100);
      });
      runTx();
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. status-page/{primitives,views,metrics,snapshot}.mjs: purity & snapshot
// ---------------------------------------------------------------------------

function assertNoUndefinedDeep(value, path = "$") {
  expect(value, `unexpected undefined at ${path}`).not.toBeUndefined();
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoUndefinedDeep(value[i], `${path}[${i}]`);
  } else if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      assertNoUndefinedDeep(entry, `${path}.${key}`);
    }
  }
}

describe("status-page/{primitives,views,metrics,snapshot}.mjs: purity, security & snapshot contracts", () => {
  test("all four status-page snapshot modules have zero node:/bun: imports (pure JS contract)", () => {
    const files = ["primitives.mjs", "views.mjs", "metrics.mjs", "snapshot.mjs"];
    const forbiddenImport =
      /\b(?:from\s*["'](?:node:|bun:)|import\s*(?:\(\s*)?["'](?:node:|bun:)|require\s*\(\s*["'](?:node:|bun:))/;
    for (const file of files) {
      const url = new URL(`./status-page/${file}`, import.meta.url);
      const source = readFileSync(fileURLToPath(url), "utf8");
      expect(forbiddenImport.test(source), `${file} must not import node:* or bun:*`).toBe(false);
    }
  });

  test("snapshot.mjs preserves all 17 original public exports", () => {
    const expectedExports = [
      "STATUS_SCHEMA_VERSION",
      "PERIOD_LABELS",
      "safeUrl",
      "sanitizeStatusReason",
      "escapeJsonForTemplate",
      "unitRef",
      "buildWorkers",
      "buildCapacity",
      "buildHealth",
      "buildProof",
      "buildAffinity",
      "buildTokenTotals",
      "buildDiagnostics",
      "toRouteView",
      "buildSnapshotMetrics",
      "buildNotices",
      "buildSnapshot",
    ];
    for (const name of expectedExports) {
      expect(Object.hasOwn(snapshotMod, name), `missing export ${name}`).toBe(true);
    }
    expect(STATUS_SCHEMA_VERSION).toBe(3);
    expect(PERIOD_LABELS).toEqual({ peak: "高峰时段", offPeak: "闲时时段" });
    expect(typeof buildWorkers).toBe("function");
    expect(typeof buildCapacity).toBe("function");
    expect(typeof buildHealth).toBe("function");
    expect(typeof buildProof).toBe("function");
    expect(typeof buildAffinity).toBe("function");
    expect(typeof buildTokenTotals).toBe("function");
    expect(typeof buildDiagnostics).toBe("function");
    expect(typeof toRouteView).toBe("function");
    expect(typeof buildSnapshotMetrics).toBe("function");
    expect(typeof buildNotices).toBe("function");
    expect(typeof buildSnapshot).toBe("function");
  });

  test.each([
    ["https://docs.mistral.ai/models/zai-glm-5-3", "https://docs.mistral.ai/models/zai-glm-5-3"],
    ["http://docs.mistral.ai/models", null],
    ["javascript:alert(1)", null],
    ["data:text/html,<script>", null],
    ["https://user:secret@docs.mistral.ai/models", null],
    ["https://user@docs.mistral.ai/models", null],
    ["not-a-url", null],
    ["", null],
    [null, null],
  ])("safeUrl(%j) === %j", (input, expected) => {
    expect(safeUrl(input)).toBe(expected);
  });

  test("sanitizeStatusReason strips secrets/URLs/emails/control chars and truncates at 120 chars", () => {
    expect(sanitizeStatusReason(null)).toBeNull();
    expect(sanitizeStatusReason(undefined)).toBeNull();
    expect(sanitizeStatusReason("   \r\n\t\u0000  ")).toBeNull();

    const hostile =
      "err\u0000\r\nhttps://priv.internal/x?k=1 Bearer eyJhbGciOiJub25lIn0 alice@corp.example sk-abcdef1234567890 api_key=topsecret";
    const cleaned = sanitizeStatusReason(hostile);
    expect(cleaned).not.toBeNull();
    expect(cleaned).not.toMatch(/https?:\/\//i);
    expect(cleaned).not.toContain("eyJhbGci");
    expect(cleaned).not.toContain("alice@corp.example");
    expect(cleaned).not.toContain("sk-abcdef");
    expect(cleaned).not.toContain("topsecret");
    expect(cleaned).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    const longReason = "x".repeat(250);
    expect(sanitizeStatusReason(longReason).length).toBeLessThanOrEqual(120);
  });

  test("escapeJsonForTemplate neutralizes <, U+2028, U+2029 and round-trips via JSON.parse", () => {
    const payload = { html: "</script><img src=x>", ls: "a\u2028b", ps: "c\u2029d" };
    const escaped = escapeJsonForTemplate(payload);
    expect(escaped).not.toContain("<");
    expect(escaped).not.toContain("\u2028");
    expect(escaped).not.toContain("\u2029");
    expect(escaped).toContain("\\u003c");
    expect(escaped).toContain("\\u2028");
    expect(escaped).toContain("\\u2029");
    expect(JSON.parse(escaped)).toEqual(payload);
  });

  test("unitRef is deterministic, 16-hex wire hash, collision-safe across delimiter shifts, and never exposes raw id", () => {
    const refA = unitRef("openai", "alice@example.com");
    expect(refA).toMatch(/^u_[0-9a-f]{16}$/);
    expect(refA).toBe(unitRef("openai", "alice@example.com"));
    expect(refA).not.toContain("alice");
    expect(unitRef("a/b", "c")).not.toBe(unitRef("a", "b/c"));
  });

  test("buildSnapshot in memory & unavailable modes disables all global metrics and emits zero undefined keys", () => {
    const now = Date.UTC(2026, 10, 1, 12, 0, 0);
    const memSnap = buildSnapshot({
      now,
      idFactory: () => "snap_mem001",
      answeredBy: "host:1",
      store: { mode: "memory", available: true },
      catalog: true,
      period: { id: "peak" },
      routes: [
        {
          id: "fast",
          title: "Fast Route",
          channels: [{ model: "mistral/zai-glm-5-3-flash", units: [{ unitKey: "mistral/secret@corp.com", displayName: "m1" }] }],
        },
      ],
      tokenTotals: {
        epoch: { id: "e1", since: new Date(now - 60_000).toISOString() },
        rows: [{ provider: "mistral", model: "zai-glm-5-3-flash", uncachedInput: 1000, cachedInput: 0, output: 500, complete: 1, seenUncached: 1, seenCached: 0, seenOutput: 1 }],
      },
      affinityStats: { hits: 5, lookups: 10 },
    });

    assertNoUndefinedDeep(memSnap);
    for (const id of ["M03", "M05", "M07", "M08", "M09", "M10", "M11", "M12", "M26"]) {
      expect(memSnap.metrics[id].available, `${id} must be unavailable in memory mode`).toBe(false);
    }
    expect(memSnap.notices.some((n) => n.code === "memory_store")).toBe(true);
    expect(JSON.stringify(memSnap)).not.toContain("secret@corp.com");

    const unavailSnap = buildSnapshot({
      now,
      idFactory: () => "snap_down001",
      store: { mode: "sqlite", available: false, reason: "disk error" },
      catalog: false,
    });
    assertNoUndefinedDeep(unavailSnap);
    expect(unavailSnap.notices.some((n) => n.code === "store_unavailable" && n.action === "retry")).toBe(true);
    expect(unavailSnap.notices.some((n) => n.code === "catalog_loading")).toBe(true);
  });

  test("buildSnapshot in sqlite global mode computes M01-M27, deduplicates channels, isolates model vs unit capacity, and excludes legacy_mixed from M18", () => {
    const now = Date.UTC(2026, 10, 1, 12, 0, 0);
    const nowMinute = Math.floor(now / 60_000);
    const modelA = "mistral/zai-glm-5-3-flash";
    const modelB = "mistral/unpriced-model";
    const unitKey = "mistral/acct-secret-42";

    const snap = buildSnapshot({
      now,
      nowMinute,
      idFactory: () => "snap_full001",
      answeredBy: "host:10",
      buildVersion: "5.0.0",
      store: { mode: "sqlite", available: true },
      catalog: true,
      period: {
        id: "peak",
        nextSwitch: { at: new Date(now + 3_600_000).toISOString(), period: "offPeak" },
      },
      workerRows: [
        { worker: "host:10", buildVersion: "5.0.0", viewSchema: 3, inFlight: 4, catalogReady: true, updatedAt: now - 1_000 },
        // Stale worker (> 5000ms) must NOT be summed into M03 and must trigger worker_stale notice.
        { worker: "host:11", buildVersion: "5.0.0", viewSchema: 3, inFlight: 99, catalogReady: true, updatedAt: now - 12_000 },
      ],
      routes: [
        {
          id: "route-a",
          title: "Route A",
          graph: { type: "rating", children: [{ type: "model", model: modelA }, { type: "model", model: modelB }] },
          channels: [
            {
              model: modelA,
              effort: "medium",
              posterior: { totalMs: 1200, rd: 0.25, weight: 8.5, censored: 1 },
              units: [{ unitKey, displayName: "m-acct-1", provider: "mistral", model: modelA }],
            },
            {
              model: modelB,
              units: [{ unitKey, displayName: "m-acct-1", provider: "mistral", model: modelB }],
            },
          ],
        },
        // Second route referencing the SAME (unitKey, modelA) must NOT double-count M05.
        {
          id: "route-b",
          title: "Route B",
          graph: { type: "fallback", children: [{ type: "model", model: modelA }] },
          channels: [
            {
              model: modelA,
              units: [{ unitKey, displayName: "m-acct-1", provider: "mistral", model: modelA }],
            },
          ],
        },
      ],
      capacityRows: [
        // Exact model-scoped limit for modelA; unlimited unit fallback for modelB.
        { unit: `${unitKey} ${modelA}`, model: modelA, scope: "unit_model", held: 2, max: 5, worker: "host:10", updatedAt: now - 500, displayName: "m-acct-1" },
        { unit: unitKey, model: null, scope: "unit", held: 0, max: 0, worker: "*", updatedAt: now, displayName: "m-acct-1" },
      ],
      healthRows: [
        // Active cooling on modelA; EXPIRED dead row on modelB must render alive.
        { key: `${unitKey} ${modelA}`, state: "dead", until: now + 60_000, reason: "quota: 429", updatedAt: now - 1_000, displayName: "m-acct-1" },
        { key: `${unitKey} ${modelB}`, state: "dead", until: now - 1_000, reason: "old fault", updatedAt: now - 10_000, displayName: "m-acct-1" },
      ],
      proofRows: [{ model: modelA, verified: 6, until: now + 600_000 }],
      affinityStats: { hits: 3, lookups: 4 },
      perfRows: [
        // Clean complete bucket: mean = 1000ms.
        { model: modelA, minute: nowMinute - 1, completeMs: 2000, completeN: 2, imputedCount: 1, legacyMixed: 0, ttftCount: 2, speedCount: 2, speedTokens: 100, generationMs: 1000 },
        // Legacy mixed bucket: huge totalMs must NOT pollute M18 meanTotalMs.
        { model: modelA, minute: nowMinute, totalMs: 999_999, totalCount: 10, completeMs: 0, completeN: 0, imputedCount: 4, legacyMixed: 1 },
      ],
      tokenTotals: {
        epoch: { id: "e-live", since: new Date(now - 3_600_000).toISOString() },
        rows: [
          {
            provider: "mistral",
            model: "zai-glm-5-3-flash",
            uncachedInput: 1_000_000,
            cachedInput: 1_000_000,
            output: 1_000_000,
            complete: 10,
            seenUncached: 10,
            seenCached: 5,
            seenOutput: 10,
          },
          {
            provider: "mistral",
            model: "unpriced-model",
            uncachedInput: 500,
            cachedInput: 0,
            output: 100,
            complete: 2,
            seenUncached: 2,
            seenCached: 0,
            seenOutput: 2,
          },
        ],
      },
    });

    assertNoUndefinedDeep(snap);
    expect(snap.schemaVersion).toBe(3);
    expect(snap.snapshotId).toBe("snap_full001");
    expect(snap.metrics.M01.value).toBe("高峰时段");
    expect(snap.metrics.M02.available).toBe(true);
    expect(snap.metrics.M03.exact).toBe("4");
    expect(snap.notices.some((n) => n.code === "worker_stale")).toBe(true);
    expect(snap.metrics.M05.value).toBe("可用 1 · 冷却 1 · 繁忙 0 · 通道 2");
    expect(snap.metrics.M06.value).toBe("2 条路由 · 2 个模型");
    expect(snap.metrics.M07.exact).toBe("3/4");
    expect(snap.metrics.M08.available).toBe(true);
    expect(snap.metrics.M09.available).toBe(true);
    expect(snap.metrics.M10.available).toBe(true);
    expect(snap.metrics.M11.available).toBe(true);
    expect(snap.metrics.M12.available).toBe(true);
    expect(snap.tokenTotals.officialValue.pricedModels).toBe(1);
    expect(snap.tokenTotals.officialValue.valueUsd).toBeCloseTo(0.15 + 0.03 + 0.5, 6);
    expect(snap.metrics.M24.available).toBe(true);
    expect(snap.metrics.M25.available).toBe(false);
    expect(snap.metrics.M26.available).toBe(true);
    expect(snap.metrics.M27.detail).toBe("snap_full001");

    // Channel perf M13-M19: M18 uses only the clean bucket (2000/2 = 1000ms).
    const chanA = snap.routes[0].channels[0];
    const chanB = snap.routes[0].channels[1];
    const diagA = snap.diagnostics.rows.find((r) => r.model === modelA);
    expect(diagA.meanTotalMs).toBe(1000);
    expect(diagA.legacyMixedSamples).toBe(4);
    expect(chanA.perf.M13.available).toBe(true);
    expect(chanA.perf.M17.exact).toBe("6");
    expect(chanA.perf.M18.available).toBe(true);
    expect(chanA.perf.M19.exact).toBe("完整 2 / 删失 1");

    // Unit metrics M20-M23: modelA has cooling + 2/5 exact limit; modelB has expired->alive + unlimited unit fallback.
    expect(chanA.units[0].health).toBe("cooling");
    expect(chanA.units[0].metrics.M20.value).toBe("冷却");
    expect(chanA.units[0].metrics.M21.exact).toBe("2/5");
    expect(chanA.units[0].metrics.M22.available).toBe(true);
    expect(chanA.units[0].metrics.M23.value).toBe("quota: 429");

    expect(chanB.units[0].health).toBe("alive");
    expect(chanB.units[0].metrics.M20.value).toBe("可用");
    expect(chanB.units[0].metrics.M21.value).toBe("不限");
    expect(chanB.units[0].metrics.M23.available).toBe(false);

    // Zero raw account id leakage anywhere in the serialized snapshot.
    expect(JSON.stringify(snap)).not.toContain("acct-secret-42");
  });

  test("LazyRouter.status() delegates to status-view.mjs: returns 503 on unavailable sqlite store and 200 on memory store", async () => {
    const baseDeps = {
      policy: {
        routeNames: ["fast"],
        modelIdOf: (id) => id,
        displayNameOf: (id) => id,
        candidatesFor: () => [],
        maxInFlight: () => 0,
        periodAt: () => "peak",
      },
      catalog: { ready: true, find: () => null },
      health: { stateOf: () => PROBE_STATE.ALIVE, localRow: () => null },
      dispatcher: {},
      faults: {},
      emit: () => {},
      settings: { probeIntervalMs: 60_000 },
      now: () => new Date(Date.UTC(2026, 10, 1, 12, 0, 0)),
      idFactory: () => "snap_router_status",
    };

    const downRouter = new LazyRouter({
      ...baseDeps,
      store: {
        mode: "sqlite",
        worker: "host:down",
        readStatusData: () => ({ available: false, mode: "sqlite", reason: "db locked" }),
      },
    });
    try {
      const res503 = downRouter.status();
      expect(res503.status).toBe(503);
      const body503 = await res503.json();
      expect(body503).toMatchObject({ error: "store_unavailable", snapshotId: "snap_router_status" });
    } finally {
      downRouter.dispose();
    }

    const memRouter = new LazyRouter({
      ...baseDeps,
      store: {
        mode: "memory",
        worker: "host:mem",
        readStatusData: () => ({ available: false, mode: "memory", reason: "memory only" }),
      },
    });
    try {
      const res200 = memRouter.status();
      expect(res200.status).toBe(200);
      const body200 = await res200.json();
      expect(body200.schemaVersion).toBe(3);
      expect(body200.store.mode).toBe("memory");
      expect(body200.metrics.M26.available).toBe(false);
    } finally {
      memRouter.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. remote-routing.mjs: createAccountCooldowns bounded memory & monotonicity
// ---------------------------------------------------------------------------

describe("remote-routing.mjs: createAccountCooldowns memory bound & monotonic extension", () => {
  test("auto-sweeps expired cooldown entries on block() past threshold so map cannot grow unbounded", () => {
    let clock = 1_700_000_000_000;
    const cooldowns = createAccountCooldowns({ now: () => clock });
    expect(typeof cooldowns.size).toBe("function");

    // Insert > 300 short-TTL accounts while clock stays at t = 0.
    for (let i = 0; i < 320; i += 1) {
      cooldowns.block("openai", `acct-${i}`, 1_000);
    }
    expect(cooldowns.size()).toBe(320);

    // Advance past expiration of all 320 entries, then insert 1 fresh account.
    clock += 2_000;
    cooldowns.block("openai", "fresh-acct", 60_000);

    // Lazy auto-sweep must have evicted all 320 expired entries, leaving only the fresh one.
    expect(cooldowns.size()).toBe(1);
    expect(cooldowns.blocked("openai", "fresh-acct")).toBe(true);
    expect(cooldowns.blocked("openai", "acct-0")).toBe(false);
    expect(cooldowns.blocked("openai", "acct-319")).toBe(false);
  });

  test("rolling churn of expired accounts stays strictly bounded over time", () => {
    let clock = 1_000_000;
    const cooldowns = createAccountCooldowns({ now: () => clock });

    for (let i = 0; i < 600; i += 1) {
      clock += 10;
      cooldowns.block("anthropic", `ephemeral-${i}`, 50);
    }
    expect(cooldowns.size()).toBeLessThanOrEqual(260);
    cooldowns.sweep();
    expect(cooldowns.size()).toBeLessThanOrEqual(5);
  });

  test("block() extends monotonically and never shortens an existing longer cooldown", () => {
    let clock = 10_000;
    const cooldowns = createAccountCooldowns({ now: () => clock });

    // Initial 60s cooldown -> deadline 70_000.
    cooldowns.block("google", "g1", 60_000);
    expect(cooldowns.blocked("google", "g1")).toBe(true);

    // Shorter 5s refusal at t = 11_000 (deadline 16_000) MUST NOT shorten 70_000.
    clock = 11_000;
    cooldowns.block("google", "g1", 5_000);
    clock = 25_000;
    expect(cooldowns.blocked("google", "g1")).toBe(true);

    // Later refusal extending beyond 70_000 (at t = 40_000 + 60_000 = 100_000) MUST extend.
    clock = 40_000;
    cooldowns.block("google", "g1", 60_000);
    clock = 80_000;
    expect(cooldowns.blocked("google", "g1")).toBe(true);

    // At exact deadline 100_000, cooldown expires and read evicts entry.
    clock = 100_000;
    expect(cooldowns.blocked("google", "g1")).toBe(false);
    expect(cooldowns.size()).toBe(0);
  });

  test("ignores null/undefined accounts, clamps non-positive durations to >= 1ms, and sweep() drops only expired rows", () => {
    let clock = 5_000;
    const cooldowns = createAccountCooldowns({ now: () => clock });

    cooldowns.block("openai", null, 10_000);
    cooldowns.block("openai", undefined, 10_000);
    expect(cooldowns.size()).toBe(0);
    expect(cooldowns.blocked("openai", null)).toBe(false);
    expect(cooldowns.blocked("openai", undefined)).toBe(false);

    // Non-positive duration still benches for at least 1ms.
    cooldowns.block("openai", "zero-ttl", 0);
    cooldowns.block("openai", "neg-ttl", -500);
    cooldowns.block("openai", "long-ttl", 5_000);
    expect(cooldowns.blocked("openai", "zero-ttl")).toBe(true);
    expect(cooldowns.blocked("openai", "neg-ttl")).toBe(true);
    expect(cooldowns.size()).toBe(3);

    clock += 1;
    cooldowns.sweep();
    expect(cooldowns.size()).toBe(1);
    expect(cooldowns.blocked("openai", "long-ttl")).toBe(true);
  });
});
