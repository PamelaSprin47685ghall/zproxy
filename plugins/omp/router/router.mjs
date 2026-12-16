// The lazy router: ranks alive candidates and fails over on the provider's
// first answer.
//
// Selection is "exhaust one, then the next": candidates are tried in ranked
// order, skipping entries that are cooling or cannot serve the request. Prefix
// affinity moves the unit that last served the conversation to the front.
// A limited unit is skipped while its slots are full, or when admission keeps
// its slots for requests with a warmer prefix.
//
// A failed attempt is handled by whose fault it was (failures.mjs). A client
// that went away ends the request on the spot and never counts against the
// unit. A connection that died before an answer is retried at once on a fresh
// connection. Exhausted quota benches the (unit, model) pair without a probe.
// Any other failure earns the unit one probe: a dead probe benches it, a live
// probe earns one retry, and a busy probe benches nothing.

import { randomBytes } from "node:crypto";
import { extractErrorText, OVERFLOW_TEXT, redactErrorText } from "../lib/errors.mjs";
import { isEventStream, rebuildResponse } from "../lib/sse.mjs";
import { createUsageTap } from "../lib/usage.mjs";
import { PROBE_STATE, report } from "../shim/contracts.mjs";
import { refreshExtensionProviders } from "../shim/host-bridge.mjs";
import { withBody } from "../shim/inbound.mjs";
import { AdmissionControl } from "./admission.mjs";
import { PrefixAffinity } from "./affinity.mjs";
import { Attempt } from "./attempt.mjs";
import { canonicalBytes, prefixDigests } from "./canonical.mjs";
import { InFlightTracker } from "./capacity.mjs";
import { CyclicSpeed } from "./cyclic-speed.mjs";
import { GatewayDispatcher } from "./dispatcher.mjs";
import { isPassthrough, resolveEffort } from "./effort.mjs";
import { CLIENT_CLOSED_STATUS, classifyFailure, FAILURE, requestContextRequirement } from "./failures.mjs";
import { FAULT_KIND } from "./faults.mjs";
import { containsImage, rewriteBody } from "./formats.mjs";
import { ModelPerf } from "./perf.mjs";
import { createCandidateProber, sanitizedReason } from "./prober.mjs";
import { rewriteResponseModel } from "./protocol-codec.mjs";
import { buildRouterStatusResponse, buildRouterStatusView, jsonResponse } from "./status-view.mjs";
import { buildAccountIndex, releaseWhenSettled, unitFor } from "./units.mjs";

const NO_CANDIDATE_STATUS = 503;
const MINUTE_MS = 60_000;
const TIER_WAIT_MS = 16_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;

export { createUsageTap, sanitizedReason };

/** Response headers that tell a client which unit served it. */
export const SERVED_BY_HEADERS = Object.freeze({
  unit: "x-lazy-router-unit",
  model: "x-lazy-router-model",
});

/**
 * Statuses that can be the gateway rejecting a malformed candidate request
 * before any provider call. Account-status replies (401, 402, 403, 429) and
 * the gateway's own retryable errors (404, 408) must always fail over.
 */
const CLIENT_REJECTION_STATUS = new Set([400, 413, 422]);

/** True for a client-side rejection that says nothing about account health. */
function isGatewayRequestRejection(outcome) {
  const { status, message = "", detail = "" } = outcome.verdict;
  if (!CLIENT_REJECTION_STATUS.has(status)) return false;
  // A pre-flight context-length overflow is a true client request limit
  // (`FAILURE.REQUEST`), not an adapter bug (`FAILURE.ADAPTER`): preserve it so
  // `#exhausted()` surfaces HTTP 400 `invalid_request_error` to trigger
  // downstream auto-compaction instead of returning 503.
  if (OVERFLOW_TEXT.test(detail || message)) return false;
  if (!outcome.upstreamContacted) return true;
  return /GenerateContentRequest\.contents: contents is not specified/i.test(detail || message);
}

/** Format a candidate model identifier without duplicating an existing provider prefix. */
function candidateModelName(candidate) {
  const model = String(candidate?.model ?? "");
  if (model.includes("/")) return model;
  return candidate?.provider ? `${candidate.provider}/${model}` : model;
}

/** Same response, plus the served-by headers. */
function decorate(response, candidate, publicModel) {
  const headers = new Headers(response.headers);
  headers.set(SERVED_BY_HEADERS.unit, candidate.unit.label);
  headers.set(SERVED_BY_HEADERS.model, publicModel);
  return rebuildResponse(response, response.body, { headers });
}

/** `snap_` plus 16 hex characters, unique per snapshot render. */
function defaultSnapshotId() {
  return `snap_${randomBytes(8).toString("hex")}`;
}

/** Wait for a promise at most `ms`, then continue. */
async function waitBounded(promise, ms) {
  if (!promise) return;
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Every provider named by a model leaf in the plan. */
function planProvidersOf(planData) {
  const providers = new Set();
  const visit = (node) => {
    if (!node) return;
    if (node.type === "model") {
      const slash = typeof node.model === "string" ? node.model.indexOf("/") : -1;
      if (slash > 0) providers.add(node.model.slice(0, slash));
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  for (const route of Object.values(planData?.routes ?? {})) visit(route.graph);
  return providers;
}

export class LazyRouter {
  /**
   * @param {{policy: object, catalog: object, health: object, dispatcher: object,
   *   faults: object, affinity?: object, capacity?: object, admission?: object,
   *   perf?: object, speed?: object, store?: object, credentials?: object,
   *   accountDirectory?: object, planData?: object, emit: Function,
   *   settings: object, now?: () => Date, pinnedProviders?: Set<string>,
   *   buildVersion?: string|null, idFactory?: () => string}} deps
   */
  constructor({
    policy,
    catalog,
    health,
    dispatcher,
    faults,
    affinity,
    capacity,
    admission,
    perf,
    speed,
    store = null,
    concurrencyProof = null,
    credentials = null,
    accountDirectory = null,
    planData = {},
    emit,
    settings,
    now = () => new Date(),
    pinnedProviders = new Set(),
    buildVersion = null,
    idFactory = defaultSnapshotId,
  }) {
    this.policy = policy;
    this.catalog = catalog;
    this.health = health;
    this.dispatcher = dispatcher;
    this.faults = faults;
    this.affinity = affinity;
    this.perf = perf;
    this.speed = speed;
    this.store = store;
    this.concurrencyProof = concurrencyProof;
    this.buildVersion = typeof buildVersion === "string" && buildVersion !== "" ? buildVersion : null;
    this.idFactory = typeof idFactory === "function" ? idFactory : defaultSnapshotId;
    this.credentials = credentials;
    this.accountDirectory = accountDirectory;
    this.planData = planData;
    this.emit = emit;
    this.settings = settings;
    this.now = now;
    this.pinnedProviders = pinnedProviders;
    this.routeSet = new Set(Array.isArray(policy.routeNames) ? policy.routeNames : []);
    // A direct Antigravity model the plan injects stays callable by its own name,
    // but only the lazy aliases are published. Every listing filters these out.
    this.hiddenRoutes = new Set();
    this.planProviders = planProvidersOf(planData);
    this.skipsReported = new Set();
    this.accountIndex = new Map();
    this.accountIndexVersion = -1;
    this.switchCache = null;
    this.catalogRefresh = undefined;
    this.capacityLimits = new Map();

    // Capacity limits are looked up by key, and a model-scoped limit uses a
    // key that combines the unit and the model.
    this.capacity =
      capacity ??
      new InFlightTracker({
        limitOf: (key) => this.capacityLimits.get(key) ?? 0,
      });
    this.admission = admission ?? new AdmissionControl({});
    this.affinity = affinity ?? new PrefixAffinity({});
    this.perf = perf ?? new ModelPerf({});
    this.speed = speed ?? new CyclicSpeed({});
    this.prober = createCandidateProber({
      health: this.health,
      capacity: this.capacity,
      catalog: this.catalog,
      dispatcher: this.dispatcher,
      settings: this.settings,
      now: this.now,
      emit: this.emit,
      capacityScope: (candidate) => this.#capacityScope(candidate),
      newAttempt: (candidate, traits, faultKind, effort) => this.#newAttempt(candidate, traits, faultKind, effort),
    });
    this.probesInFlight = this.prober.probesInFlight;
    this.probeTimers = this.prober.probeTimers;
    this.cooling = this.prober.cooling;
  }

  /** True when `model` names one of the router's routes. */
  handles(model) {
    return typeof model === "string" && this.routeSet.has(model);
  }

  /* ---------------------------------------------------------------- */
  /* Route metadata                                                    */
  /* ---------------------------------------------------------------- */

  /** The exact client-facing id of one route. */
  modelIdOf(routeId) {
    return this.policy.modelIdOf(routeId);
  }

  /** The display name of one route. It never gets a second prefix. */
  displayNameOf(routeId) {
    const value = this.policy.displayNameOf?.(routeId);
    return typeof value === "string" && value !== "" ? value : routeId;
  }

  /** Route settings from the plan, with the policy as the first source. */
  routeInfo(routeId) {
    const route = this.planData?.routes?.[routeId] ?? {};
    return {
      id: routeId,
      displayName: this.displayNameOf(routeId),
      contextWindow:
        this.policy.contextWindowOf?.(routeId) ??
        route.contextWindow ??
        this.planData.contextWindow ??
        DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens:
        this.policy.maxOutputTokensOf?.(routeId) ??
        route.maxOutputTokens ??
        this.planData.maxOutputTokens ??
        DEFAULT_MAX_OUTPUT_TOKENS,
      input: Array.isArray(route.input) ? route.input : ["text"],
      require: Array.isArray(route.require) ? route.require : [],
      rescue: route.rescue === true,
    };
  }

  /** /v1/models entries for the published routes. */
  advertisedModels() {
    return [...this.routeSet]
      .filter((routeId) => !this.hiddenRoutes?.has(routeId))
      .map((routeId) => {
      const info = this.routeInfo(routeId);
      return {
        id: this.modelIdOf(routeId),
        object: "model",
        owned_by: "lazy-router",
        api: "openai-completions",
        display_name: info.displayName,
        input_modalities: info.input,
        context_length: info.contextWindow,
        max_output_tokens: info.maxOutputTokens,
      };
    });
  }

  /** The account label index, rebuilt when the account list changes. */
  #accountLabels() {
    const version = this.accountDirectory?.version ?? -1;
    if (this.accountIndexVersion !== version) {
      this.accountIndex = buildAccountIndex(this.accountDirectory?.all() ?? []);
      this.accountIndexVersion = version;
    }
    return this.accountIndex;
  }

  /** Accounts in the shape ComposedPolicy expects. */
  #policyAccounts() {
    const rows = this.accountDirectory?.all() ?? [];
    const accounts = rows.map((row) => ({
      provider: row.provider,
      account: row.id,
      tier: row.tier,
    }));
    // A provider with no credential row can still serve through an environment
    // key or a plugin token. Give it one account-level placeholder so its
    // untiered leaves remain reachable.
    const known = new Set(rows.map((row) => row.provider));
    for (const provider of this.planProviders) {
      if (!known.has(provider)) accounts.push({ provider, account: "default", tier: null });
    }
    return accounts;
  }

  /** Every candidate of one route in one period, with its unit. */
  #candidates(routeId, period, at = this.now(), options = {}) {
    const accounts = this.#policyAccounts();
    const tierOf = (provider, account) => this.accountDirectory?.tierOf(provider, account);
    // One runtime weight set governs every ranking site: the policy scores
    // with `settings.routing`, never a silent preset default.
    const raw = this.policy.candidatesFor(routeId, {
      ...options,
      settings: options.settings ?? this.settings?.routing,
      period,
      tierOf,
      accounts,
      at,
    });
    const list = Array.isArray(raw) ? raw : (raw?.candidates ?? []);
    const labels = this.#accountLabels();
    return list.map((candidate) => ({ ...candidate, unit: unitFor(candidate, labels) }));
  }

  /** The period of one instant. */
  #periodAt(date) {
    const value = this.policy.periodAt?.(date);
    return value === "peak" || value === "offPeak" ? value : "offPeak";
  }

  /** The next period switch, computed at most once a minute. */
  #nextSwitch(now) {
    const minute = Math.floor(now.getTime() / MINUTE_MS);
    if (this.switchCache?.minute === minute) return this.switchCache.next;
    const current = this.#periodAt(now);
    const start = minute * MINUTE_MS;
    const coarse = 15 * MINUTE_MS;
    let next;
    for (let at = start + coarse; at <= start + 21 * 24 * 60 * MINUTE_MS; at += coarse) {
      if (this.#periodAt(new Date(at)) === current) continue;
      for (let exact = at - coarse + MINUTE_MS; exact <= at; exact += MINUTE_MS) {
        const period = this.#periodAt(new Date(exact));
        if (period !== current) {
          next = { at: new Date(exact).toISOString(), period };
          break;
        }
      }
      if (next) break;
    }
    this.switchCache = { minute, next: next ?? null };
    return this.switchCache.next;
  }

  /* ---------------------------------------------------------------- */
  /* Capacity and health                                               */
  /* ---------------------------------------------------------------- */

  /** The capacity key and limit for one candidate. */
  #capacityScope(candidate) {
    const unitLimit = Number(this.policy.maxInFlight(candidate.unitKey)) || 0;
    const modelLimit = candidate.model ? Number(this.policy.maxInFlight(candidate.model)) || 0 : 0;
    if (modelLimit > 0) {
      const key = `${candidate.unitKey} ${candidate.model}`;
      this.capacityLimits.set(key, modelLimit);
      return { key, limit: modelLimit, modelScoped: true };
    }
    if (unitLimit > 0) {
      this.capacityLimits.set(candidate.unitKey, unitLimit);
      return { key: candidate.unitKey, limit: unitLimit, modelScoped: false };
    }
    return { key: candidate.unitKey, limit: 0, modelScoped: false };
  }

  /** The health state of one candidate. */
  #healthState(candidate) {
    return this.prober.healthState(candidate);
  }

  /** True when the candidate can take traffic now. */
  #isAlive(candidate) {
    return this.prober.isAlive(candidate);
  }

  /** Internal cooldown map key. */
  #candidateKey(candidate) {
    return this.prober.candidateKey(candidate);
  }

  /** Bench a (unit, model) pair and schedule its recovery probe. */
  #bench(candidate, kind, verdict) {
    this.prober.bench(candidate, kind, verdict);
  }

  /** Ensure a cooling candidate has a local probe timer. */
  #ensureProbe(candidate) {
    this.prober.ensureProbe(candidate);
  }

  /**
   * Send one liveness probe. Concurrent probes of the same pair share a call.
   * @returns {Promise<string>} one of PROBE_STATE
   */
  probe(candidate, options) {
    return this.prober.probe(candidate, options);
  }

  /* ---------------------------------------------------------------- */
  /* Serving                                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Serve one lazy request.
   * @param {object} format adapter from formats.mjs
   * @param {object} body parsed client body
   * @param {Request} request the client's request
   */
  async serve(format, body, request) {
    // The epoch belongs to the request, not to the moment a provider answers:
    // a reset that lands mid-flight must not split one request across epochs.
    const epoch = this.store?.captureTokenEpoch?.() ?? null;
    // The first request must not race an empty catalog. Catalog refresh is
    // local (models.db / host snapshot); a bounded await covers a slow disk.
    if (!this.catalog.gatewaySnapshotFresh && this.catalog.host.size === 0) {
      await waitBounded(this.ensureCatalog(), 5_000);
    }
    await waitBounded(this.accountDirectory?.ready, TIER_WAIT_MS);

    const route = body.model;
    const now = this.now();
    const period = this.#periodAt(now);
    const info = this.routeInfo(route);
    // Expand once to learn the unit keys, then expand again with affinity and
    // performance evidence so the policy's rating nodes can rank their groups.
    const unranked = this.#candidates(route, period, now);
    const transcript = canonicalBytes(format.transcript(body));
    const image = containsImage(format.conversation(body));
    const needs = new Set([...info.require, ...(image ? ["image"] : [])]);
    const requested = format.readEffort(body);
    const digests = prefixDigests(transcript);
    const unitKeys = [...new Set(unranked.map((candidate) => candidate.unitKey))];
    let affinityShare = 0;
    let affinityUnit = null;
    if (typeof this.affinity.lookup === "function") {
      const found = this.affinity.lookup(unitKeys, { digests, transcriptLength: transcript.length });
      affinityShare = found.share;
      affinityUnit = found.matchedUnit;
    }
    const shareFor = (candidate) => (affinityUnit && candidate.unitKey === affinityUnit ? affinityShare : 0);
    const cachedBytesFor = (candidate) => shareFor(candidate) * transcript.length;

    const perf = this.#perfMap(period);
    const candidates = this.#candidates(route, period, now, {
      perfOf: (candidate) => perf[candidate.model],
      affinityOf: (candidate) => ({
        share: shareFor(candidate),
        bytes: cachedBytesFor(candidate),
      }),
      temperature: this.settings.routing?.temperature,
    });

    const attempted = [];
    const context = {
      route,
      info,
      period,
      format,
      body,
      request,
      requested,
      attempted,
      transcript,
      digests,
      epoch,
      shareFor,
      cachedBytesFor,
      startedAt: Date.now(),
    };

    const ranked = this.#availableCandidates(candidates, needs, info.contextWindow).map((candidate) => ({
      candidate,
      routing: {
        score: candidate.ratingScore ?? 0,
        affinityStickiness: shareFor(candidate) > 0 ? 1 : 0,
        temperature: this.settings.routing?.temperature ?? 0,
        effectiveTemperature: this.settings.routing?.temperature ?? 0,
      },
    }));
    let lastFailure;
    const held = [];
    const rejectedModels = new Set();
    let minimumContext = info.contextWindow;

    for (const { candidate, routing } of ranked) {
      context.routing = routing;
      if (request.signal?.aborted) return this.#clientGone(format, { route, period });
      if (rejectedModels.has(candidate.model)) continue;
      if (!this.#fitsCandidate(candidate, needs, minimumContext)) continue;
      const state = this.#healthState(candidate);
      if (state !== PROBE_STATE.ALIVE) {
        this.#ensureProbe(candidate);
        continue;
      }

      const claim = this.#claimSlot(candidate, context, {
        onAdmissionDenied: () => held.push({ candidate, routing }),
      });
      if (!claim) continue;
      const result = await this.#serveWith(candidate, claim.slot, context);
      if (result.response) return result.response;
      lastFailure = result.failure;
      if (result.failure?.kind === FAILURE.ADAPTER || result.failure?.kind === FAILURE.REQUEST) {
        rejectedModels.add(candidate.model);
        minimumContext = Math.max(
          minimumContext,
          requestContextRequirement(result.failure.verdict.detail || result.failure.verdict.message || ""),
        );
      }
    }

    // A cache-poor request can be denied by admission on every limited unit
    // while those units still have free hard slots. Give it one last pass,
    // without bypassing capacity, health, or modality checks.
    for (const { candidate, routing } of held) {
      if (request.signal?.aborted) return this.#clientGone(format, { route, period });
      if (rejectedModels.has(candidate.model) || !this.#isAlive(candidate)) continue;
      if (!this.#fitsCandidate(candidate, needs, minimumContext)) continue;
      context.routing = routing;
      const claim = this.#claimSlot(candidate, context, { bypassAdmission: true });
      if (!claim) continue;
      this.emit("admission-rescue", {
        route,
        period,
        unit: candidate.unit.label,
        model: candidate.model,
      });
      const result = await this.#serveWith(candidate, claim.slot, context);
      if (result.response) return result.response;
      lastFailure = result.failure;
      if (result.failure?.kind === FAILURE.ADAPTER || result.failure?.kind === FAILURE.REQUEST) {
        rejectedModels.add(candidate.model);
        minimumContext = Math.max(
          minimumContext,
          requestContextRequirement(result.failure.verdict.detail || result.failure.verdict.message || ""),
        );
      }
    }

    return this.#exhausted(format, route, period, lastFailure, attempted, candidates);
  }

  /** True when the catalog says this candidate can serve the request. */
  #fitsCandidate(candidate, needs, minimumContext) {
    const traits = this.catalog.find(candidate.model);
    if (!traits) {
      this.#reportSkip(candidate, "model not routable on this gateway");
      return false;
    }
    if (traits.contextWindow < minimumContext) {
      this.#reportSkip(candidate, `context ${traits.contextWindow} < required ${minimumContext}`);
      return false;
    }
    if (![...needs].every((modality) => traits.input.includes(modality))) {
      this.#reportSkip(candidate, `missing input modality: ${[...needs].join(", ")}`);
      return false;
    }
    return true;
  }

  /** Report one skip reason per candidate. */
  #reportSkip(candidate, reason) {
    const key = `${candidate.unit.label} ${candidate.model} ${reason}`;
    if (this.skipsReported.has(key)) return;
    this.skipsReported.add(key);
    this.emit("skip", { unit: candidate.unit.label, model: candidate.model, reason });
  }

  /** Candidates that can take traffic now, in the policy's order. */
  #availableCandidates(candidates, needs, minimumContext) {
    return candidates.filter((candidate) => {
      if (!this.#isAlive(candidate)) {
        this.#ensureProbe(candidate);
        return false;
      }
      if (!this.#fitsCandidate(candidate, needs, minimumContext)) return false;
      const scope = this.#capacityScope(candidate);
      return scope.limit === 0 || this.capacity.hasRoom(scope.key);
    });
  }

  /** A perf map keyed by model, from the store's summaries. */
  #perfMap(period) {
    const models = this.#uniqueModels();
    if (typeof this.perf.summaries === "function") return this.perf.summaries(models, period);
    const map = {};
    for (const model of models) {
      const summary = this.perf.summary?.(model, period);
      if (summary) map[model] = summary;
    }
    return map;
  }

  /** Every model named by one route in either period. */
  #uniqueModels() {
    const models = new Set();
    for (const routeId of this.routeSet) {
      for (const period of ["peak", "offPeak"]) {
        for (const candidate of this.#candidates(routeId, period, this.now())) models.add(candidate.model);
      }
    }
    return models;
  }

  /**
   * The slot for one candidate, or undefined when admission or capacity holds
   * the request back.
   */
  #claimSlot(candidate, context, { bypassAdmission = false, onAdmissionDenied } = {}) {
    const scope = this.#capacityScope(candidate);
    const share = context.shareFor(candidate);
    const where = { route: context.route, unit: candidate.unit.label, model: candidate.model, cachedShare: share };

    if (scope.limit > 0 && !scope.modelScoped && !bypassAdmission) {
      this.admission.record(candidate.unitKey, share);
      const windowCount = this.admission.windowCount?.(candidate.unitKey) ?? 0;
      if (!this.admission.admits(candidate.unitKey, share, scope.limit, windowCount)) {
        this.emit("held-back", { ...where, reason: "admission", window: windowCount });
        onAdmissionDenied?.();
        return undefined;
      }
    }
    if (scope.limit > 0 && !this.capacity.hasRoom(scope.key)) {
      this.emit("held-back", {
        ...where,
        reason: "capacity",
        inFlight: this.capacity.inFlight(scope.key),
        maxInFlight: scope.limit,
      });
      return undefined;
    }
    const slot = this.capacity.slot(scope.key);
    if (!slot.granted) {
      this.emit("held-back", { ...where, reason: "capacity", maxInFlight: scope.limit });
      return undefined;
    }
    return { slot, scope };
  }

  /**
   * One candidate's turn: the attempt and, depending on how it failed, at most
   * one recovery. Every slot that does not carry the served response is
   * released here.
   */
  async #serveWith(candidate, slot, context) {
    const { route, info, period, format, body, request, requested } = context;
    const traits = this.catalog.find(candidate.model);
    // A passthrough entry sends the caller's own level, even when it is
    // absent: the route must not upgrade a request the client left open.
    const passthrough = isPassthrough(candidate.effort);
    const effort = passthrough
      ? requested
      : resolveEffort({ policy: candidate.effort, requested, traits });
    const where = { route, period, unit: candidate.unit.label, model: candidate.model };
    this.emit("route", {
      ...where,
      format: format.name,
      requestedEffort: requested ?? null,
      effort: effort ?? null,
      maxTokens: info.maxOutputTokens,
      stream: body.stream === true,
      affinity: context.shareFor(candidate) > 0,
      cachedShare: context.shareFor(candidate),
      cachedBytes: context.cachedBytesFor(candidate),
      affinityStickiness: context.routing?.affinityStickiness ?? 0,
      affinityLockStickiness: context.routing?.affinityLockStickiness ?? 0,
      routingScore: context.routing?.score ?? null,
      selectionScore: context.routing?.selectionScore ?? null,
      posteriorDraw: context.routing?.posteriorDraw ?? null,
      temperature: context.routing?.temperature ?? 0,
      effectiveTemperature: context.routing?.effectiveTemperature ?? 0,
      intelligence: candidate.intelligence ?? 50,
      cost: candidate.cost ?? 1,
      costRating: context.routing?.costRating ?? 0,
      rating: context.routing?.rating ?? null,
      rd: context.routing?.rd ?? null,
    });

    let attemptSlot = slot;
    let attemptStartedAt = Date.now();
    let outcome;
    for (let tries = 1; ; tries += 1) {
      const payload = rewriteBody(format, body, {
        model: candidate.model,
        effort,
        maxTokens: info.maxOutputTokens,
        preserveEffort: passthrough,
      });
      try {
        outcome = await this.#attempt(candidate, traits, format, request, payload, attemptSlot);
      } catch (error) {
        attemptSlot.release();
        this.emit("attempt-error", {
          ...where,
          try: tries,
          error: redactErrorText(String(error?.message ?? error), 300),
        });
        const detail = extractErrorText(error?.detail ?? error?.message ?? String(error ?? ""), 1000);
        const verdict = {
          ok: false,
          status: 502,
          source: VERDICT_SOURCE.NETWORK,
          message: "attempt failed before a response",
          category: "network",
          detail,
        };
        this.emit("attempt-failed", { ...where, try: tries, failure: FAILURE.UNIT, ...this.#describe(verdict) });
        const failure = { candidate, verdict, kind: FAILURE.UNIT };
        context.attempted?.push(failure);
        return { failure };
      }

      if (outcome.verdict.ok) {
        return { response: this.#served(where, outcome, candidate, attemptSlot, context, attemptStartedAt) };
      }

      attemptSlot.release();
      const kind = classifyFailure(outcome, request.signal);
      const failure = { candidate, verdict: outcome.verdict, kind };
      context.attempted?.push(failure);
      if (kind === FAILURE.CLIENT_GONE) {
        this.speed?.observe(candidate.model, {
          elapsedMs: Date.now() - attemptStartedAt,
          at: attemptStartedAt,
          censored: true,
        });
        return { response: this.#clientGone(format, where) };
      }
      if (tries === 1 && isGatewayRequestRejection(outcome)) {
        // Keep failing over across other models/providers while skipping repeat
        // attempts against the same model and preserving every prior attempt.
        if (!outcome.verdict.gatewayRequestRejected) failure.kind = FAILURE.ADAPTER;
        this.emit("rejected", { ...where, ...this.#describe(outcome.verdict) });
        return { failure };
      }
      this.emit("attempt-failed", { ...where, try: tries, failure: kind, ...this.#describe(outcome.verdict) });
      if (kind === FAILURE.REQUEST || kind === FAILURE.ADAPTER) {
        return { failure };
      }

      const recovery = tries === 1 ? await this.#recovery(kind, candidate) : undefined;
      if (!recovery?.retry) {
        if (recovery?.bench !== false) this.#bench(candidate, kind, outcome.verdict);
        return { failure };
      }
      if (request.signal?.aborted) return { response: this.#clientGone(format, where) };
      this.emit(recovery.event, where);

      const scope = this.#capacityScope(candidate);
      const nextSlot = this.capacity.slot(scope.key);
      if (!nextSlot.granted) {
        // The retry is owed, but the global limit still wins.
        return { failure };
      }
      attemptSlot = nextSlot;
      attemptStartedAt = Date.now();
    }
  }

  /**
   * How to recover from a first failure.
   * @returns {Promise<{retry: boolean, bench?: boolean, event?: string}>}
   */
  async #recovery(kind, candidate) {
    switch (kind) {
      case FAILURE.STALE_CONNECTION:
        return { retry: true, event: "retry-fresh-connection" };
      case FAILURE.QUOTA:
      case FAILURE.THROTTLE:
      case FAILURE.CREDENTIAL:
      case FAILURE.TRANSIENT:
        return { retry: false };
      default: {
        const state = await this.probe(candidate, { background: false });
        if (state === PROBE_STATE.ALIVE) return { retry: true, event: "retry-same-unit" };
        if (state === PROBE_STATE.BUSY) return { retry: false, bench: false };
        return { retry: false };
      }
    }
  }

  /** Build one attempt and run it through the gateway. */
  async #attempt(candidate, traits, format, request, payload, slot) {
    const proof = this.concurrencyProof?.begin?.(candidate.model);
    try {
      const { hosts, paths, allowHttp } = this.#upstreamSpec(candidate, traits);
      const attempt = await this.#newAttempt(candidate, traits, FAULT_KIND.REQUEST, format.readEffort(payload), {
        hosts,
        paths,
        allowHttp,
      });
      if (candidate.unit.credentialId !== undefined && this.pinnedProviders.has(candidate.provider)) {
        const credential = await this.credentials?.resolve(candidate.provider, { id: candidate.unit.credentialId });
        attempt.transportSecret = credential?.secret;
      }

      const payloadText = JSON.stringify(payload);
      // withBody drops both stale body headers and shares the parsed body.
      const replay = withBody(request, payloadText, payload);

      const outcome = await this.dispatcher.run(attempt, replay, {
        format,
        headerTimeoutMs: this.#headerTimeout(candidate),
        onOutput: () => proof?.firstToken?.(),
      });
      if (!outcome.verdict.ok) proof?.finish?.(false);
      else outcome.proof = proof;
      return outcome;
    } catch (error) {
      proof?.finish?.(false);
      slot.release();
      throw error;
    }
  }

  /** The explicit host and path allowlist for one attempt. */
  #upstreamSpec(candidate, traits) {
    const configured = this.settings.upstreamHosts?.[candidate.provider];
    const raw = configured || traits?.baseUrl;
    if (typeof raw !== "string" || raw === "") {
      if (!this.skipsReported.has(`upstream:${candidate.provider}`)) {
        this.skipsReported.add(`upstream:${candidate.provider}`);
        this.emit("skip", {
          unit: candidate.unit.label,
          model: candidate.model,
          reason: "no upstream base URL; account pin cannot be applied",
        });
      }
      return { hosts: [], paths: [], allowHttp: false };
    }
    const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    try {
      const url = new URL(text);
      const hosts = new Set([url.hostname]);
      return { hosts: [...hosts], paths: [url.pathname], allowHttp: url.protocol === "http:" };
    } catch {
      return { hosts: [], paths: [], allowHttp: false };
    }
  }

  /** The header timeout of one provider. */
  #headerTimeout(candidate) {
    return this.settings.providerHeaderTimeoutMs?.[candidate.provider] ?? this.settings.headerTimeoutMs;
  }

  /** Build one Attempt. */
  async #newAttempt(candidate, traits, faultKind, effort, upstream = null) {
    const spec = upstream ?? this.#upstreamSpec(candidate, traits);
    return new Attempt({
      unit: candidate.unit,
      model: candidate.model,
      effort,
      upstreamHosts: spec.hosts,
      upstreamPaths: spec.paths,
      allowHttp: spec.allowHttp,
      fault: this.faults.take(candidate.unit.label, faultKind),
    });
  }

  /** Hand a good response to the client and record what it proved. */
  #served(where, outcome, candidate, slot, context, startedAt) {
    const { request, digests, period } = context;
    this.emit("served", { ...where, status: outcome.response.status, via: outcome.verdict.source });
    if (candidate.unit.credentialId !== undefined && !outcome.upstreamContacted) {
      this.emit("pin-unverified", where);
    }

    let measured = outcome.response;
    if (typeof this.perf.wrapStream === "function") {
      measured = this.perf.wrapStream(measured, {
        model: candidate.model,
        period,
        startedAt,
        signal: request.signal,
      });
    }
    measured = this.#usageTap(measured, candidate, context.epoch);
    const settled = releaseWhenSettled(measured, {
      release: () => slot.release(),
      onEnd: (ok) => {
        outcome.proof?.finish?.(ok);
        // Headers alone (or an adapter-only response) do not warm a prefix.
        // Never let an interrupted stream change the next request's route.
        if (ok && outcome.upstreamContacted) {
          try {
            this.affinity.remember(candidate.unit.key, digests);
          } catch {
            // Affinity is advisory; a store failure must not break the stream.
          }
        }
        // A clean end is a complete sample; an abort or stream error is
        // censored. Both update the model's speed posterior.
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        try {
          this.speed?.observe?.(candidate.model, {
            elapsedMs,
            at: startedAt,
            ...(ok ? {} : { censored: true }),
          });
        } catch {
          // Measurement must never fail the response.
        }
      },
      signal: request.signal,
    });
    const publicResponse = rewriteResponseModel(context.format, settled, context.body.model);
    return decorate(publicResponse, candidate, context.body.model);
  }

  /** Copy token usage from a stream into the shared store. */
  #usageTap(response, candidate, epoch = null) {
    if (!this.store?.addTokenTotals) return response;
    return createUsageTap(response, {
      onUsage: (usage) => this.store.addTokenTotals(epoch, candidate.provider, candidate.model, usage),
    });
  }

  #clientGone(format, where) {
    this.emit("client-gone", where);
    return jsonResponse(CLIENT_CLOSED_STATUS, format.errorBody("client closed request", "request_aborted"));
  }

  /** Redacted summary of cooling/unavailable candidates when none could be attempted. */
  #coolingSummary(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return "";
    const entries = [];
    const seen = new Set();
    for (const candidate of candidates) {
      const key = this.#candidateKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      const row =
        this.health?.readRow?.(candidate.unitKey, candidate.model) ??
        this.health?.localRow?.(candidate.unitKey, candidate.model) ??
        null;
      const local = this.cooling.get(key);
      const state = row?.state ?? this.#healthState(candidate);
      if (state === PROBE_STATE.ALIVE && !local) continue;
      const rawReason = row?.reason || local?.reason || state || "unavailable";
      const reason = redactErrorText(String(rawReason), 240) || "unavailable";
      const untilMs = Number(row?.until || local?.nextProbeAt || 0);
      const untilText = Number.isFinite(untilMs) && untilMs > 0 ? ` until ${new Date(untilMs).toISOString()}` : "";
      const unitLabel = redactErrorText(String(candidate?.unit?.label ?? ""), 120) || "unit";
      entries.push(`${candidateModelName(candidate)} (${unitLabel}): ${reason}${untilText}`);
    }
    if (entries.length === 0) return "";
    const entryCap = Math.min(400, Math.max(40, Math.floor(7000 / entries.length)));
    return entries.map((line) => (line.length > entryCap ? `${line.slice(0, entryCap - 1)}…` : line)).join("; ");
  }

  /** No candidate could serve the request. The id is the client-facing id. */
  #exhausted(format, routeId, period, lastFailure, attempted = [], candidates = []) {
    const id = this.modelIdOf(routeId);
    const list = attempted.length > 0 ? attempted : lastFailure ? [lastFailure] : [];
    const entryCap = Math.min(1000, Math.max(40, Math.floor(7000 / Math.max(list.length, 1))));
    const failureText = (failure) => {
      const { candidate, verdict } = failure;
      const raw = redactErrorText(String(verdict?.detail || verdict?.message || ""), entryCap + 1);
      const text = raw.length > entryCap ? `${raw.slice(0, entryCap - 1)}…` : raw;
      const unitLabel = redactErrorText(String(candidate?.unit?.label ?? ""), 120) || "unit";
      return `${candidateModelName(candidate)} (${unitLabel}): ${text || "no error detail"}`;
    };
    if (!lastFailure && attempted.length === 0) {
      this.emit("exhausted", { route: routeId, period, reason: "no alive candidate" });
      const coolingDetails = this.#coolingSummary(candidates);
      const message = coolingDetails
        ? `${id}: every candidate is cooling or unavailable: ${coolingDetails}`.slice(0, 8000)
        : `${id}: every candidate is cooling or unavailable; see the status page for the next probe times`;
      return jsonResponse(NO_CANDIDATE_STATUS, format.errorBody(message, "lazy_router_unavailable"));
    }
    const summaryFailure = lastFailure ?? list.at(-1);
    const { candidate, verdict, kind } = summaryFailure;
    this.emit("exhausted", {
      route: routeId,
      period,
      lastUnit: candidate.unit.label,
      failure: kind,
      ...this.#describe(verdict),
    });
    const allRequest = list.length > 0 && list.every((entry) => entry.kind === FAILURE.REQUEST);
    if (allRequest) {
      const lines = list.map(failureText).join("; ");
      const message = `${id}: request is incompatible with available models: ${lines}`.slice(0, 8000);
      return jsonResponse(400, format.errorBody(message, "invalid_request_error"));
    }
    const lines = list.map(failureText).join("; ");
    const message = `${id}: no healthy candidate could serve this request. Attempts: ${lines}`.slice(0, 8000);
    return jsonResponse(
      NO_CANDIDATE_STATUS,
      format.errorBody(message, "lazy_router_unavailable"),
    );
  }

  /** Internal event detail. Never rendered on the public status page. */
  #describe(verdict) {
    return {
      status: verdict.status,
      source: verdict.source,
      error: redactErrorText(String(verdict.message ?? ""), 300),
      detail: redactErrorText(String(verdict.detail ?? ""), 1000),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Catalog and status                                                */
  /* ---------------------------------------------------------------- */

  /**
   * Refresh the gateway model snapshot in the background. A status GET never
   * waits for the host. Errors are reported and swallowed.
   */
  ensureCatalog() {
    if (!this.catalogRefresh) {
      this.catalogRefresh = Promise.resolve()
        .then(() => refreshExtensionProviders({ credentials: this.credentials }))
        .then(() => this.catalog.refresh())
        .catch((error) => {
          report("lazy-router: catalog refresh failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.catalogRefresh = undefined;
        });
    }
    return this.catalogRefresh;
  }

  #statusContext() {
    return {
      now: this.now,
      periodAt: (date) => this.#periodAt(date),
      nextSwitch: (date) => this.#nextSwitch(date),
      store: this.store,
      speed: this.speed,
      catalog: this.catalog,
      health: this.health,
      capacity: this.capacity,
      policy: this.policy,
      planData: this.planData,
      routeSet: this.routeSet,
      hiddenRoutes: this.hiddenRoutes,
      displayNameOf: (routeId) => this.displayNameOf(routeId),
      routeInfo: (routeId) => this.routeInfo(routeId),
      candidatesFor: (routeId, period, at, opts) => this.#candidates(routeId, period, at, opts),
      capacityScope: (candidate) => this.#capacityScope(candidate),
      accountLabels: () => this.#accountLabels(),
      idFactory: this.idFactory,
      buildVersion: this.buildVersion,
    };
  }

  /** The status JSON. It never carries an account id, e-mail, key, or upstream text. */
  status() {
    return buildRouterStatusResponse(this.#statusContext());
  }

  /**
   * The status data itself, shared by the JSON endpoint and the page.
   * One `readStatusData()` transaction and one `buildSnapshot()`; no
   * per-candidate store query and no alternate-period computation.
   */
  statusView() {
    return buildRouterStatusView(this.#statusContext());
  }

  /**
   * Measure a request the router does not serve: a direct model still feeds
   * perf, speed, and token totals, under the epoch captured at request start.
   * The body stays byte-identical.
   */
  measureDirect(model, response, startedAt, signal, epoch = null) {
    if (typeof model !== "string" || model.length === 0) return response;
    if (typeof this.perf.wrapStream !== "function") return response;
    const started =
      startedAt instanceof Date ? startedAt.getTime() : Number.isFinite(startedAt) ? startedAt : Date.now();
    const period = this.#periodAt(new Date(started));
    let measured = this.perf.wrapStream(response, {
      model,
      period,
      startedAt: started,
      signal,
      onObservation: (sample) => {
        try {
          this.speed?.observe?.(model, {
            elapsedMs: sample.totalMs,
            at: started,
            ...(sample.imputed ? { censored: true } : {}),
          });
        } catch {
          // Measurement must never fail the response.
        }
      },
    });
    if (typeof this.store?.addTokenTotals === "function") {
      const slash = model.indexOf("/");
      const provider = slash > 0 ? model.slice(0, slash) : model;
      const requestEpoch = epoch ?? this.store.captureTokenEpoch?.() ?? null;
      measured = createUsageTap(measured, {
        onUsage: (usage) => this.store.addTokenTotals(requestEpoch, provider, model, usage),
        mode: isEventStream(measured) ? "sse" : "json",
      });
    }
    return measured;
  }

  /** Stop every timer this router owns. */
  dispose() {
    this.prober.dispose();
  }
}

/** Re-export the imports a feature or test needs without a second import path. */
export { GatewayDispatcher };
