// Candidate cooldown tracking, single-flight liveness probing, and fenced lease recovery.

import { STATUS_CODES } from "node:http";
import { PROBE_STATE, report } from "../shim/contracts.mjs";
import { VERDICT_SOURCE } from "./attempt.mjs";
import { probeEffort } from "./effort.mjs";
import { FAILURE } from "./failures.mjs";
import { FAULT_KIND } from "./faults.mjs";
import { formatForPath, probeBody } from "./formats.mjs";

export const SHORT_COOLDOWN_MS = 30_000;
export const LONG_COOLDOWN_MS = 1_800_000;
export const BUSY_PROBE_MS = 60_000;
export const PROBE_LEASE_MS = 180_000;

/** "upstream 429 Too Many Requests": what failed, without any upstream text. */
export function sanitizedReason(verdict) {
  const text = STATUS_CODES[verdict.status];
  return `${verdict.source} ${verdict.status}${text ? ` ${text}` : ""}`;
}

/** Map a probe verdict onto the three canonical probe states. */
export function classifyProbeVerdict(verdict) {
  if (verdict.ok) return PROBE_STATE.ALIVE;
  if (
    verdict.source === VERDICT_SOURCE.NETWORK ||
    verdict.source === VERDICT_SOURCE.TIMEOUT ||
    verdict.source === VERDICT_SOURCE.CREDENTIAL ||
    verdict.category === "quota"
  ) {
    return PROBE_STATE.DEAD;
  }
  const status = Number(verdict.status) || 0;
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return PROBE_STATE.BUSY;
  }
  return PROBE_STATE.DEAD;
}

function nowMs(now) {
  const value = now();
  return value instanceof Date ? value.getTime() : Number(value);
}

/**
 * Own candidate health lookups, cooldown benching, background probe timers,
 * and single-flight fenced probes for a LazyRouter instance.
 */
export function createCandidateProber({
  health,
  capacity,
  catalog,
  dispatcher,
  settings,
  now = () => new Date(),
  emit = () => {},
  capacityScope,
  newAttempt,
}) {
  const probesInFlight = new Map();
  const probeTimers = new Map();
  const cooling = new Map();

  const candidateKey = (candidate) => `${candidate.unitKey}\n${candidate.model}`;

  const healthState = (candidate) => health.stateOf(candidate.unitKey, candidate.model) ?? PROBE_STATE.ALIVE;

  const isAlive = (candidate) => healthState(candidate) === PROBE_STATE.ALIVE;

  const rememberCooling = (candidate, reason, until) => {
    cooling.set(candidateKey(candidate), {
      reason,
      since: nowMs(now),
      nextProbeAt: until,
      candidate,
    });
  };

  const forgetCooling = (candidate) => {
    cooling.delete(candidateKey(candidate));
  };

  const releaseProbeLease = (candidate, lease, state, reason) => {
    const at = nowMs(now);
    if (state === PROBE_STATE.ALIVE) {
      health.markAlive(candidate.unitKey, candidate.model, { fence: lease.fence });
      forgetCooling(candidate);
      return;
    }
    if (state === PROBE_STATE.BUSY) {
      const until = at + BUSY_PROBE_MS;
      const applied = health.markDead(candidate.unitKey, candidate.model, {
        state: PROBE_STATE.BUSY,
        reason: `busy: ${reason}`,
        until,
        fence: lease.fence,
      });
      if (applied === false) return;
      rememberCooling(candidate, `busy: ${reason}`, until);
      return;
    }
    const until = at + settings.probeIntervalMs;
    const applied = health.markDead(candidate.unitKey, candidate.model, {
      reason,
      until,
      fence: lease.fence,
    });
    if (applied === false) return;
    rememberCooling(candidate, reason, until);
  };

  const runProbe = async (candidate, { background }) => {
    const lease = health.claimProbe(candidate.unitKey, candidate.model, PROBE_LEASE_MS);
    if (!lease?.claimed) return PROBE_STATE.BUSY;

    const scope = capacityScope(candidate);
    if (scope.limit > 0 && !capacity.hasRoom(scope.key)) {
      releaseProbeLease(candidate, lease, PROBE_STATE.BUSY, "provider capacity is full");
      return PROBE_STATE.BUSY;
    }
    const slot = capacity.slot(scope.key);
    if (!slot.granted) {
      releaseProbeLease(candidate, lease, PROBE_STATE.BUSY, "provider capacity is full");
      return PROBE_STATE.BUSY;
    }

    const started = Date.now();
    let state = PROBE_STATE.DEAD;
    try {
      const traits = catalog.find(candidate.model);
      const body = probeBody({
        model: candidate.model,
        effort: probeEffort(traits),
        maxTokens: settings.probeMaxTokens,
        prompt: settings.probePrompt,
      });
      const attempt = await newAttempt(candidate, traits, FAULT_KIND.PROBE, body.reasoning_effort);
      const outcome = await dispatcher.run(
        attempt,
        dispatcher.internalRequest("/v1/chat/completions", body),
        {
          format: formatForPath("/v1/chat/completions"),
          headerTimeoutMs: settings.probeTimeoutMs,
        },
      );
      try {
        await outcome.response?.body?.cancel();
      } catch {
        // A probe body that is already gone needs no drain.
      }
      state = classifyProbeVerdict(outcome.verdict);
      releaseProbeLease(candidate, lease, state, sanitizedReason(outcome.verdict));
    } catch (error) {
      releaseProbeLease(candidate, lease, PROBE_STATE.DEAD, String(error?.message ?? error));
    } finally {
      slot.release();
    }

    if (!background) {
      emit("probe", {
        unit: candidate.unit.label,
        model: candidate.model,
        state,
        ms: Date.now() - started,
      });
    }
    return state;
  };

  /** Send one liveness probe. Concurrent probes of the same pair share a call. */
  const probe = (candidate, { background = false } = {}) => {
    const key = candidateKey(candidate);
    const running = probesInFlight.get(key);
    if (running) return running;
    const task = runProbe(candidate, { background }).finally(() => probesInFlight.delete(key));
    probesInFlight.set(key, task);
    return task;
  };

  /** Schedule one background recovery probe for a cooling candidate. */
  const scheduleProbe = (candidate, delayMs) => {
    const key = candidateKey(candidate);
    if (probeTimers.has(key)) return;
    const timer = setTimeout(
      () => {
        probeTimers.delete(key);
        void probe(candidate, { background: true })
          .then((state) => {
            if (state === PROBE_STATE.ALIVE) {
              forgetCooling(candidate);
              return;
            }
            const next = state === PROBE_STATE.BUSY ? BUSY_PROBE_MS : settings.probeIntervalMs;
            scheduleProbe(candidate, next);
          })
          .catch((error) => {
            report("lazy-router: background probe failed", {
              error: error instanceof Error ? error.message : String(error),
            });
            scheduleProbe(candidate, settings.probeIntervalMs);
          });
      },
      Math.max(1_000, delayMs),
    );
    timer.unref?.();
    probeTimers.set(key, timer);
  };

  /** Ensure a cooling candidate has a local recovery probe timer. */
  const ensureProbe = (candidate) => {
    const key = candidateKey(candidate);
    if (probeTimers.has(key)) return;
    const entry = cooling.get(key);
    const delay = entry ? Math.max(1_000, entry.nextProbeAt - nowMs(now)) : SHORT_COOLDOWN_MS;
    scheduleProbe(candidate, delay);
  };

  /** Bench a (unit, model) pair and schedule its recovery probe. */
  const bench = (candidate, kind, verdict) => {
    const reason = sanitizedReason(verdict);
    // An uncategorized 429 is treated as a short-lived rate limit, whereas a
    // 429 carrying explicit quota exhaustion wording (verdict.category === "quota")
    // means the account is out of quota and must cool down for the full interval.
    const temporary =
      kind === FAILURE.THROTTLE ||
      kind === FAILURE.TRANSIENT ||
      kind === FAILURE.STALE_CONNECTION ||
      (kind === FAILURE.QUOTA && verdict.status === 429 && verdict.category !== "quota");
    const probeIntervalMs = temporary ? SHORT_COOLDOWN_MS : LONG_COOLDOWN_MS;
    const until = nowMs(now) + probeIntervalMs;
    const applied = health.markDead(candidate.unitKey, candidate.model, {
      reason:
        kind === FAILURE.QUOTA
          ? `quota: ${reason}`
          : kind === FAILURE.CREDENTIAL
            ? `credential: ${reason}`
            : kind === FAILURE.THROTTLE
              ? `throttle: ${reason}`
              : temporary
                ? `transient: ${reason}`
                : reason,
      until,
    });
    // A rejected write is authoritative: the shared row keeps its stronger
    // cooldown, and no local status metadata may contradict it.
    if (applied === false) return;
    rememberCooling(candidate, reason, until);
    scheduleProbe(candidate, probeIntervalMs);
  };

  const dispose = () => {
    for (const timer of probeTimers.values()) clearTimeout(timer);
    probeTimers.clear();
    probesInFlight.clear();
    cooling.clear();
  };

  return {
    probesInFlight,
    probeTimers,
    cooling,
    candidateKey,
    healthState,
    isAlive,
    rememberCooling,
    forgetCooling,
    bench,
    scheduleProbe,
    ensureProbe,
    probe,
    dispose,
  };
}
