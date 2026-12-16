// Memory-bounded subprocess governor for Antigravity CLI (`agy`).
//
// Each live `agy acp` child shows ~290 MiB RSS, but ~145 MiB of that is the
// shared agy executable mapping. Add ~145-155 MiB private anonymous memory
// per extra process. On small VPS hosts, unbounded concurrent requests or
// upstream's 10-minute idle linger / abandoned `#park` tool calls exhaust
// RAM+swap and trigger Linux OOM kills.
//
// Invariants enforced globally across all AgyHost instances in one process:
// 1. At most `maxActive` requests run `step()` concurrently; excess callers
//    wait in an abort-aware FIFO queue (never returning spurious 503s).
// 2. At most `maxLive` (`>= maxActive`) `agy` OS subprocesses exist at once.
//    Before spawning past `maxLive`, the governor evicts the oldest idle
//    (`end_turn`) host first, then the oldest parked (`toolUse`) host, and
//    waits briefly for the evicted child to exit so Linux reclaims its RSS
//    before the replacement process starts.
// 3. Inactive hosts (both `end_turn` idle and abandoned `#park` tool calls)
//    close automatically after `idleStopMs` / `parkedStopMs`, preventing
//    permanent process leaks while preserving disk history and `tipRegistry`
//    tips for Tier 1A `loadSession` and Tier 1B `session/fork`.

import * as os from "node:os";

const MIB = 1024 * 1024;
// Fixed resident base (OS, zproxy, Bun worker, one shared agy image) plus the
// measured private anonymous increment per additional agy process.
const BASE_RESERVED_MIB = 768;
const PER_PROCESS_INCREMENT_MIB = 160;
const MIN_ACTIVE = 2;
const MAX_ACTIVE_DEFAULT = 32;
const MAX_LIVE_DEFAULT = 48;
const SMALL_HOST_MIB = 4096;
const DEFAULT_SMALL_IDLE_STOP_MS = 30_000;
const DEFAULT_LARGE_IDLE_STOP_MS = 120_000;
const DEFAULT_SMALL_PARKED_STOP_MS = 60_000;
const DEFAULT_LARGE_PARKED_STOP_MS = 180_000;
const DEFAULT_EVICT_WAIT_MS = 1_000;
const DEFAULT_SMALL_GO_MEM_LIMIT = "140MiB";
const DEFAULT_SMALL_GO_GC = "50";
const DEFAULT_GC_MIN_INTERVAL_MS = 5_000;
const DEFAULT_SMALL_MAX_DISK_BYTES = 512 * MIB;
const DEFAULT_LARGE_MAX_DISK_BYTES = 1024 * MIB;
const DEFAULT_SMALL_MIN_FREE_BYTES = 1024 * MIB;
const DEFAULT_LARGE_MIN_FREE_BYTES = 2048 * MIB;

function parsePositiveInt(raw) {
	if (raw === undefined || raw === null) return null;
	const text = String(raw).trim();
	if (!/^\d+$/.test(text)) return null;
	const value = Number(text);
	return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseNonNegativeInt(raw) {
	if (raw === undefined || raw === null) return null;
	const text = String(raw).trim();
	if (!/^\d+$/.test(text)) return null;
	const value = Number(text);
	return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sleep(ms) {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

function makeAbortError(signal) {
	const reason = signal?.reason;
	if (reason instanceof Error) return reason;
	return new Error("Request was aborted");
}

/**
 * Derive process and memory bounds from total host RAM, allowing explicit
 * environment overrides (`AGY_MAX_ACTIVE`, `AGY_MAX_CONCURRENT`,
 * `AGY_MAX_LIVE`, `AGY_IDLE_STOP_MS`, `AGY_PARKED_STOP_MS`,
 * `AGY_MAX_DISK_BYTES`, `AGY_MIN_FREE_BYTES`).
 */
export function computeProcessBudget({ totalMemBytes = os.totalmem(), env = process.env } = {}) {
	const totalMiB = Math.max(512, Math.floor(Number(totalMemBytes || 0) / MIB));
	const smallHost = totalMiB <= SMALL_HOST_MIB;

	const autoActive = Math.max(
		MIN_ACTIVE,
		Math.min(MAX_ACTIVE_DEFAULT, Math.floor((totalMiB - BASE_RESERVED_MIB) / PER_PROCESS_INCREMENT_MIB)),
	);
	const envActive = parsePositiveInt(env?.AGY_MAX_ACTIVE ?? env?.AGY_MAX_CONCURRENT);
	const maxActive = envActive ?? autoActive;

	const autoLive = smallHost ? maxActive : Math.min(MAX_LIVE_DEFAULT, Math.round(maxActive * 1.5));
	const envLive = parsePositiveInt(env?.AGY_MAX_LIVE);
	// Theorem invariant: maxLive >= maxActive guarantees an evictable slot
	// always exists whenever an active permit holder needs to spawn.
	const maxLive = Math.max(maxActive, envLive ?? autoLive);

	const idleStopMs =
		parsePositiveInt(env?.AGY_IDLE_STOP_MS) ??
		(smallHost ? DEFAULT_SMALL_IDLE_STOP_MS : DEFAULT_LARGE_IDLE_STOP_MS);
	const parkedStopMs =
		parsePositiveInt(env?.AGY_PARKED_STOP_MS) ??
		(smallHost ? DEFAULT_SMALL_PARKED_STOP_MS : DEFAULT_LARGE_PARKED_STOP_MS);
	const maxTipTextBytes =
		parsePositiveInt(env?.AGY_MAX_TIP_TEXT_BYTES) ?? (smallHost ? 4 * MIB : 16 * MIB);
	const maxHostTextBytes = smallHost ? 512 * 1024 : 4 * MIB;
	const maxDiskBytes =
		parseNonNegativeInt(env?.AGY_MAX_DISK_BYTES) ??
		(smallHost ? DEFAULT_SMALL_MAX_DISK_BYTES : DEFAULT_LARGE_MAX_DISK_BYTES);
	const minFreeBytes =
		parseNonNegativeInt(env?.AGY_MIN_FREE_BYTES) ??
		(smallHost ? DEFAULT_SMALL_MIN_FREE_BYTES : DEFAULT_LARGE_MIN_FREE_BYTES);

	// `agy` is a Go binary; on tight-memory hosts (<=4 GiB), soft-capping Go's
	// heap with GOMEMLIMIT + lower GOGC keeps per-process private RSS lean
	// while honoring any explicit operator GOMEMLIMIT / GOGC override.
	const agyGoMemLimit =
		(typeof env?.AGY_GOMEMLIMIT === "string" && env.AGY_GOMEMLIMIT.trim()) ||
		(typeof env?.GOMEMLIMIT === "string" && env.GOMEMLIMIT.trim()) ||
		(smallHost ? DEFAULT_SMALL_GO_MEM_LIMIT : null);
	const agyGoGc =
		(typeof env?.AGY_GOGC === "string" && env.AGY_GOGC.trim()) ||
		(typeof env?.GOGC === "string" && env.GOGC.trim()) ||
		(smallHost ? DEFAULT_SMALL_GO_GC : null);

	return {
		smallHost,
		maxActive,
		maxLive,
		idleStopMs,
		parkedStopMs,
		maxTipTextBytes,
		maxHostTextBytes,
		maxDiskBytes,
		minFreeBytes,
		agyGoMemLimit,
		agyGoGc,
		evictWaitMs: DEFAULT_EVICT_WAIT_MS,
	};
}

export function createProcessGovernor(options = {}) {
	const defaults = computeProcessBudget({
		totalMemBytes: options.totalMemBytes,
		env: options.env,
	});
	const smallHost = defaults.smallHost;
	const maxActive = Math.max(1, options.maxActive ?? defaults.maxActive);
	const maxLive = Math.max(maxActive, options.maxLive ?? defaults.maxLive);
	const idleStopMs = Math.max(1, options.idleStopMs ?? defaults.idleStopMs);
	const parkedStopMs = Math.max(1, options.parkedStopMs ?? defaults.parkedStopMs);
	const evictWaitMs = Math.max(0, options.evictWaitMs ?? defaults.evictWaitMs);
	const log = typeof options.log === "function" ? options.log : null;

	let activeSteps = 0;
	let spawningCount = 0;
	let lastGcAt = 0;
	let completedSinceGc = 0;
	/** FIFO wait queue for step permits. */
	const waiters = [];
	/** Live transports in LRU order (oldest first), keyed by unique transport token. */
	const liveTransports = new Map();
	/** Latest active transport token per owner handle. */
	const ownerTokens = new Map();
	/** Pending inactivity timer per owner handle. */
	const idleTimers = new Map();
	/** Owners currently inside step(). */
	const activeOwners = new Set();

	function clearIdleTimer(owner) {
		const timer = idleTimers.get(owner);
		if (timer !== undefined) {
			clearTimeout(timer);
			idleTimers.delete(owner);
		}
	}

	function touchOwner(owner) {
		const token = ownerTokens.get(owner);
		if (!token) return;
		const entry = liveTransports.get(token);
		if (!entry) return;
		liveTransports.delete(token);
		liveTransports.set(token, entry);
	}

	function unregisterTransport(token) {
		const entry = liveTransports.get(token);
		if (!entry) return;
		liveTransports.delete(token);
		if (ownerTokens.get(entry.owner) === token) {
			ownerTokens.delete(entry.owner);
			clearIdleTimer(entry.owner);
		}
	}

	function pickEvictionVictim(excludeOwner) {
		// Priority 1: oldest non-active, non-parked (end_turn idle) transport.
		for (const entry of liveTransports.values()) {
			if (entry.owner === excludeOwner) continue;
			if (activeOwners.has(entry.owner)) continue;
			if (!entry.owner.isParked?.()) return entry;
		}
		// Priority 2: oldest non-active parked (toolUse) transport.
		for (const entry of liveTransports.values()) {
			if (entry.owner === excludeOwner) continue;
			if (activeOwners.has(entry.owner)) continue;
			return entry;
		}
		return null;
	}

	function evictEntry(entry, reason) {
		unregisterTransport(entry.token);
		log?.(`evicting agy subprocess (${reason}); live=${liveTransports.size}/${maxLive}`);
		try {
			entry.owner.evict?.();
		} catch {
			// Best-effort owner teardown.
		}
		try {
			entry.close?.();
		} catch {
			// Best-effort transport close.
		}
	}

	async function waitForExit(exitedPromise) {
		if (!exitedPromise || evictWaitMs <= 0) return;
		try {
			await Promise.race([
				Promise.resolve(exitedPromise).catch(() => undefined),
				sleep(evictWaitMs),
			]);
		} catch {
			// Ignore exit wait error.
		}
	}

	function armIdleTimer(owner) {
		clearIdleTimer(owner);
		if (activeOwners.has(owner)) return;
		const token = ownerTokens.get(owner);
		if (!token || !liveTransports.has(token)) return;
		const parked = Boolean(owner.isParked?.());
		const delayMs = parked ? parkedStopMs : idleStopMs;
		const timer = setTimeout(() => {
			idleTimers.delete(owner);
			if (activeOwners.has(owner)) return;
			const currentToken = ownerTokens.get(owner);
			if (currentToken !== token) return;
			const entry = liveTransports.get(token);
			if (!entry) return;
			evictEntry(entry, parked ? "parked-timeout" : "idle-timeout");
		}, delayMs);
		timer.unref?.();
		idleTimers.set(owner, timer);
	}

	function wakeNextWaiter() {
		while (activeSteps < maxActive && waiters.length > 0) {
			const next = waiters.shift();
			if (next.done) continue;
			next.done = true;
			if (next.signal && next.onAbort) {
				next.signal.removeEventListener("abort", next.onAbort);
			}
			activeSteps += 1;
			next.resolve(makeRelease());
		}
	}

	function maybeHintGc() {
		if (!smallHost || typeof globalThis.Bun?.gc !== "function") return;
		completedSinceGc += 1;
		const now = Date.now();
		if (now - lastGcAt < DEFAULT_GC_MIN_INTERVAL_MS) return;
		if (activeSteps > 0 && completedSinceGc < 4) return;
		lastGcAt = now;
		completedSinceGc = 0;
		try {
			globalThis.Bun.gc(false);
		} catch {
			// Best-effort incremental GC hint.
		}
	}

	function makeRelease() {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			activeSteps = Math.max(0, activeSteps - 1);
			wakeNextWaiter();
			maybeHintGc();
		};
	}

	return {
		maxActive,
		maxLive,
		idleStopMs,
		parkedStopMs,

		stats() {
			return {
				activeSteps,
				queuedSteps: waiters.filter((w) => !w.done).length,
				liveTransports: liveTransports.size,
				spawning: spawningCount,
				maxActive,
				maxLive,
			};
		},

		acquireStep(signal = null) {
			if (signal?.aborted) {
				return Promise.reject(makeAbortError(signal));
			}
			if (activeSteps < maxActive) {
				activeSteps += 1;
				return Promise.resolve(makeRelease());
			}
			return new Promise((resolve, reject) => {
				const waiter = { done: false, resolve, reject, signal, onAbort: null };
				if (signal) {
					waiter.onAbort = () => {
						if (waiter.done) return;
						waiter.done = true;
						const idx = waiters.indexOf(waiter);
						if (idx !== -1) waiters.splice(idx, 1);
						reject(makeAbortError(signal));
					};
					signal.addEventListener("abort", waiter.onAbort, { once: true });
				}
				waiters.push(waiter);
			});
		},

		markStepStart(owner) {
			if (!owner) return;
			activeOwners.add(owner);
			clearIdleTimer(owner);
			touchOwner(owner);
		},

		markStepEnd(owner) {
			if (!owner) return;
			activeOwners.delete(owner);
			touchOwner(owner);
			armIdleTimer(owner);
		},

		async closeAndAwaitExit(owner, closeFn) {
			if (!owner) {
				await closeFn?.();
				return;
			}
			const token = ownerTokens.get(owner);
			const entry = token ? liveTransports.get(token) : null;
			const exited = entry?.exited ?? null;
			clearIdleTimer(owner);
			activeOwners.delete(owner);
			try {
				await closeFn?.();
			} finally {
				if (token) unregisterTransport(token);
				if (exited) await waitForExit(exited);
			}
		},

		onOwnerClosed(owner) {
			if (!owner) return;
			clearIdleTimer(owner);
			const token = ownerTokens.get(owner);
			if (token) unregisterTransport(token);
		},

		wrapStartTransport(owner, rawStartTransport) {
			return async (transportOptions) => {
				transportOptions?.signal?.throwIfAborted?.();

				// Reserve a spawn slot synchronously before any await so concurrent
				// active steps cannot race past `maxLive`.
				spawningCount += 1;
				let reserved = true;
				const releaseReservation = () => {
					if (!reserved) return;
					reserved = false;
					spawningCount = Math.max(0, spawningCount - 1);
				};
				const evictedExits = [];
				try {
					while (liveTransports.size + spawningCount > maxLive) {
						const victim = pickEvictionVictim(owner);
						if (!victim) break;
						evictEntry(victim, victim.owner.isParked?.() ? "lru-parked-evict" : "lru-idle-evict");
						if (victim.exited) evictedExits.push(victim.exited);
					}
					if (evictedExits.length > 0) {
						await Promise.all(evictedExits.map(waitForExit));
					}
					transportOptions?.signal?.throwIfAborted?.();

					const transport = await rawStartTransport(transportOptions);
					if (transportOptions?.signal?.aborted) {
						try {
							transport.close?.();
						} catch {
							// Best-effort abort cleanup.
						}
						throw makeAbortError(transportOptions.signal);
					}
					const token = Symbol("agy-fix.live-transport");
					const origClose = transport.close;
					const wrappedClose = () => {
						unregisterTransport(token);
						return origClose.call(transport);
					};
					const entry = {
						token,
						owner,
						close: wrappedClose,
						exited: transport.exited,
					};

					// Replace any prior stale token for this same owner.
					const previousToken = ownerTokens.get(owner);
					if (previousToken && previousToken !== token) {
						unregisterTransport(previousToken);
					}
					liveTransports.set(token, entry);
					ownerTokens.set(owner, token);
					releaseReservation();

					Promise.resolve(transport.exited)
						.catch(() => undefined)
						.finally(() => {
							unregisterTransport(token);
							if (!activeOwners.has(owner)) {
								try {
									owner.onProcessExited?.();
								} catch {
									// Ignore cleanup error.
								}
							}
						});

					return {
						...transport,
						close: wrappedClose,
					};
				} finally {
					releaseReservation();
				}
			};
		},

		dispose() {
			for (const timer of idleTimers.values()) clearTimeout(timer);
			idleTimers.clear();
			activeOwners.clear();
			ownerTokens.clear();
			for (const entry of [...liveTransports.values()]) {
				try {
					entry.close?.();
				} catch {
					// Ignore teardown error.
				}
			}
			liveTransports.clear();
			for (const waiter of waiters.splice(0)) {
				if (waiter.done) continue;
				waiter.done = true;
				if (waiter.signal && waiter.onAbort) {
					waiter.signal.removeEventListener("abort", waiter.onAbort);
				}
				waiter.reject(new Error("Antigravity CLI process governor disposed"));
			}
			activeSteps = 0;
			spawningCount = 0;
		},
	};
}
