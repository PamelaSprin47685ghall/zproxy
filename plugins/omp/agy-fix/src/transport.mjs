// Enhanced ACP transport wrapper for Antigravity CLI.
//
// Strictly public ACP protocol only — zero direct SQLite reads or writes against
// agy's conversation database. Provides three capabilities transparently on top
// of omp's own resolveAgyBinary / ensureAgyInstalled / McpBridge / ClientSideConnection:
//   1. In-process system-prompt demotion (1:1 agy-shim replacement; automatically
//      bypasses an external agy-shim binary if PI_AGY_PATH still points to it).
//   2. Official public ACP `session/fork` (`unstable_forkSession`) on Happy Path 1B.
//   3. Zero-garbage `prompt + tight retry-cancel` chunked ingestion on Fallback 2.

import * as fs from "node:fs";
import * as path from "node:path";
import { CHUNK_BUDGET, REPLAY_SAFE_LIMIT, blocksTotalBytes, splitPromptBlocks } from "./chunker.mjs";
import { createDemoter, injectSystemPrompt, isDemoterEnabled, systemBlockBytes, wrapSystemPrompt } from "./demoter.mjs";

const AGENT_NAME = "bridge";
const BRIDGE_AGENT_MD = `---
name: bridge
description: Host-provided system prompt and tools.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: true
---
`;

const INITIAL_CANCEL_DELAY_MS = 25;
const CANCEL_RETRY_MS = 50;
const POST_INGEST_DRAIN_MS = 30;
const INGEST_CHUNK_TIMEOUT_MS = 30_000;
const ACCOUNT_DISABLED_NOTICE =
	/^\s*⚠\uFE0F?\s*This service has been disabled in this account for violation of Terms of Service\b/i;

function makeAccountDisabledError(detail, ProviderHttpError) {
	const clean = String(detail ?? "This service has been disabled in this account").trim();
	const msg = `Antigravity CLI account disabled (403): ${clean}`;
	if (typeof ProviderHttpError === "function") {
		return new ProviderHttpError(msg, 403, { code: "ACCOUNT_DISABLED" });
	}
	return Object.assign(new Error(msg), { name: "ProviderHttpError", status: 403, code: "ACCOUNT_DISABLED" });
}

export class ForkFallbackError extends Error {
	constructor(message, cause) {
		super(message, cause ? { cause } : undefined);
		this.name = "ForkFallbackError";
	}
}

export class RestoreFallbackError extends Error {
	constructor(message, cause) {
		super(message, cause ? { cause } : undefined);
		this.name = "RestoreFallbackError";
	}
}

export class ChunkIngestError extends Error {
	constructor(message, cause) {
		super(message, cause ? { cause } : undefined);
		this.name = "ChunkIngestError";
	}
}

/**
 * Resolve the real agy executable.
 * - If PI_AGY_PATH is unset, delegates to omp's resolveAgyBinary().
 * - If PI_AGY_PATH points to an external `agy-shim` binary, bypasses the shim
 *   directly to AGY_SHIM_REAL or omp's managed agy release (no redundant
 *   subprocess, and no double-demotion).
 * - If PI_AGY_PATH points to any other custom executable, respects it verbatim.
 */
export async function resolveRealAgyBinary(
	{ resolveAgyBinary, ensureAgyInstalled, agyGeminiDir },
	env = process.env,
) {
	const override = env?.PI_AGY_PATH;
	const isExternalShim =
		typeof override === "string" &&
		override.trim() !== "" &&
		/^agy-shim(?:\.exe)?$/i.test(path.basename(override.trim()));

	if (isExternalShim && isDemoterEnabled(env)) {
		if (typeof env.AGY_SHIM_REAL === "string" && env.AGY_SHIM_REAL.trim() !== "") {
			return env.AGY_SHIM_REAL.trim();
		}
		if (typeof ensureAgyInstalled === "function" && typeof agyGeminiDir === "function") {
			const binDir = path.join(path.dirname(agyGeminiDir()), "bin");
			return ensureAgyInstalled(binDir);
		}
	}
	return resolveAgyBinary();
}

async function ensureBridgeAgentDefinition(geminiDir) {
	const target = path.join(geminiDir, "config", "agents", `${AGENT_NAME}.md`);
	try {
		if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === BRIDGE_AGENT_MD) return;
	} catch {
		// Re-write below.
	}
	await fs.promises.mkdir(path.dirname(target), { recursive: true });
	await fs.promises.writeFile(target, BRIDGE_AGENT_MD, "utf8");
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Push one pre-chunk into `sessionId` via `prompt` + controlled `cancel`
 * retries until `prompt` settles with `stopReason: "cancelled"` and zero
 * assistant/thought output bytes. Uses paced awaited cancels so agy's stdin
 * pipe never accumulates stale in-flight `session/cancel` notifications.
 */
export async function sendIngestChunk(
	rawConnection,
	sessionId,
	blocks,
	controller,
	{
		initialDelayMs = INITIAL_CANCEL_DELAY_MS,
		retryMs = CANCEL_RETRY_MS,
		timeoutMs = INGEST_CHUNK_TIMEOUT_MS,
		signal = null,
		transportId = null,
		ProviderHttpError = null,
	} = {},
) {
	if (signal?.aborted) {
		throw new ChunkIngestError("Chunk ingestion aborted before send");
	}
	let settled = false;
	const cancelOnce = async () => {
		try {
			await rawConnection.cancel({ sessionId });
		} catch {
			// Best-effort cancel.
		}
	};
	const cancelNow = () => {
		void cancelOnce();
	};

	controller.beginIngest(cancelNow, transportId);
	let timer = null;
	let onAbort = null;
	try {
		const promptPromise = Promise.resolve(rawConnection.prompt({ sessionId, prompt: blocks })).finally(() => {
			settled = true;
		});
		// Prevent unhandled rejection if timeout/abort wins the race before prompt settles.
		promptPromise.catch(() => undefined);

		const guardPromise = new Promise((_, reject) => {
			timer = setTimeout(() => {
				settled = true;
				cancelNow();
				reject(new ChunkIngestError(`Chunk ingestion timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			if (signal) {
				onAbort = () => {
					settled = true;
					cancelNow();
					reject(new ChunkIngestError("Chunk ingestion aborted"));
				};
				if (signal.aborted) {
					onAbort();
				} else {
					signal.addEventListener("abort", onAbort, { once: true });
				}
			}
		});

		const deadline = Date.now() + timeoutMs;
		const nudger = (async () => {
			await sleep(initialDelayMs);
			while (!settled) {
				if (signal?.aborted || Date.now() > deadline) {
					await cancelOnce();
					break;
				}
				await cancelOnce();
				if (settled) break;
				await sleep(retryMs);
			}
		})();

		const response = await Promise.race([promptPromise, guardPromise]);
		settled = true;
		await nudger;

		if (signal?.aborted) {
			throw new ChunkIngestError("Chunk ingestion aborted");
		}
		const disabled = controller.consumeDisabledAccountNotice?.();
		if (disabled) {
			throw makeAccountDisabledError(disabled, ProviderHttpError);
		}
		if (response?.stopReason !== "cancelled") {
			throw new ChunkIngestError(
				`Expected cancelled stopReason during prefix ingestion, got ${String(response?.stopReason)}`,
			);
		}
		if (controller.sawIngestOutput()) {
			throw new ChunkIngestError("Unexpected assistant output emitted during prefix ingestion");
		}
		return response;
	} finally {
		settled = true;
		clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		controller.endIngest(transportId);
	}
}

const MAX_KNOWN_SENTINELS = 64;

export function createTransportController({ demoter = null, tipRegistry = null, log = null } = {}) {
	// Step-level armed intent: survives old subprocess shutdown (`#stopProcess`)
	// while `innerHost.step` restarts a fresh agy process for the current step.
	let forkSourceId = null;
	let expectRestore = false;
	let chunkedSend = null;
	let activeStepSignal = null;
	const knownSentinels = new Set();

	// Per-transport runtime state: scoped to the active subprocess so closing
	// a retiring process never wipes armed step intent or a newer process.
	let ingesting = false;
	let sawOutputDuringIngest = false;
	let ingestCancel = null;
	let activeIngestTransport = null;
	let inFlightPrompts = 0;
	let activePromptTransport = null;
	let sawVisibleOutput = false;
	let disabledAccountNotice = null;

	const activeDemoter = demoter ?? createDemoter({ enabled: isDemoterEnabled() });

	return {
		demoter: activeDemoter,
		tipRegistry,
		log,

		setStepSignal(signal) {
			activeStepSignal = signal ?? null;
		},

		getStepSignal() {
			return activeStepSignal;
		},

		registerSentinel(token) {
			if (typeof token !== "string" || !token) return;
			knownSentinels.add(token);
			if (knownSentinels.size > MAX_KNOWN_SENTINELS) {
				const oldest = knownSentinels.values().next().value;
				if (oldest !== undefined) knownSentinels.delete(oldest);
			}
		},

		containsKnownSentinel(blocks) {
			if (knownSentinels.size === 0 || !Array.isArray(blocks)) return false;
			for (const block of blocks) {
				if (block?.type !== "text" || typeof block.text !== "string") continue;
				for (const token of knownSentinels) {
					if (block.text.includes(token)) return true;
				}
			}
			return false;
		},

		armFork(conversationId) {
			forkSourceId = typeof conversationId === "string" && conversationId ? conversationId : null;
		},

		consumeForkTarget() {
			const id = forkSourceId;
			forkSourceId = null;
			return id;
		},

		armRestore() {
			expectRestore = true;
		},

		consumeRestoreGuard() {
			const armed = expectRestore;
			expectRestore = false;
			return armed;
		},

		armChunks(prefixChunks, finalBlocks) {
			chunkedSend = { prefixChunks, finalBlocks };
		},

		consumeChunkedSend() {
			const pending = chunkedSend;
			chunkedSend = null;
			return pending;
		},

		clearArmed() {
			forkSourceId = null;
			expectRestore = false;
			chunkedSend = null;
		},

		beginIngest(cancelFn, transportId = null) {
			ingesting = true;
			sawOutputDuringIngest = false;
			disabledAccountNotice = null;
			ingestCancel = cancelFn;
			activeIngestTransport = transportId;
		},

		endIngest(transportId = null) {
			if (transportId !== null && activeIngestTransport !== null && activeIngestTransport !== transportId) return;
			ingesting = false;
			ingestCancel = null;
			activeIngestTransport = null;
		},

		isIngesting() {
			return ingesting;
		},

		noteIngestUpdate(update) {
			if (!ingesting) return false;
			const kind = update?.sessionUpdate;
			if (
				(kind === "agent_message_chunk" || kind === "agent_thought_chunk") &&
				update?.content?.type === "text" &&
				typeof update.content.text === "string" &&
				update.content.text.length > 0
			) {
				if (kind === "agent_message_chunk" && ACCOUNT_DISABLED_NOTICE.test(update.content.text)) {
					disabledAccountNotice = update.content.text.trim();
				}
				sawOutputDuringIngest = true;
				try {
					ingestCancel?.();
				} catch {
					// Ignore cancel error.
				}
			}
			return true;
		},

		sawIngestOutput() {
			return sawOutputDuringIngest;
		},

		/**
		 * Inspect a live-turn update. Returns true to suppress standalone
		 * Google ToS account-disabled banners on the first VISIBLE content
		 * chunk (even if reasoning/thinking chunks preceded it) so they surface
		 * as HTTP 403 instead of leaking as HTTP 200 chat output.
		 */
		noteTurnUpdate(update) {
			const kind = update?.sessionUpdate;
			if (kind === "tool_call") {
				sawVisibleOutput = true;
				return false;
			}
			if (kind === "agent_message_chunk" && update?.content?.type === "text" && typeof update.content.text === "string") {
				const text = update.content.text;
				if (!sawVisibleOutput && ACCOUNT_DISABLED_NOTICE.test(text)) {
					disabledAccountNotice = text.trim();
					return true;
				}
				if (disabledAccountNotice !== null) {
					return true;
				}
				if (text.trim().length > 0) {
					sawVisibleOutput = true;
				}
			}
			return false;
		},

		consumeDisabledAccountNotice() {
			const notice = disabledAccountNotice;
			disabledAccountNotice = null;
			return notice;
		},

		beginPrompt(transportId = null) {
			inFlightPrompts += 1;
			activePromptTransport = transportId;
			sawVisibleOutput = false;
			disabledAccountNotice = null;
		},

		endPrompt(transportId = null) {
			if (transportId !== null && activePromptTransport !== null && activePromptTransport !== transportId) return;
			inFlightPrompts = Math.max(0, inFlightPrompts - 1);
			if (inFlightPrompts === 0) activePromptTransport = null;
		},

		hasInFlightPrompt() {
			return inFlightPrompts > 0;
		},

		/**
		 * Clean up per-transport state when a retiring agy subprocess closes.
		 * Preserves step-level armed intent (`chunkedSend`, `forkSourceId`,
		 * `expectRestore`, `activeStepSignal`) so `innerHost.#stopProcess()`
		 * during `#abandonTurn()` / `#startProcess()` / `#loadConversation()`
		 * never wipes the current step's armed plan before the replacement
		 * subprocess consumes it.
		 */
		onTransportClose(transportId = null, ownedSessionIds = null) {
			if (ownedSessionIds) {
				for (const sessionId of ownedSessionIds) {
					activeDemoter.onCloseSession(sessionId);
				}
			}
			if (transportId === null || activeIngestTransport === transportId) {
				ingesting = false;
				sawOutputDuringIngest = false;
				ingestCancel = null;
				activeIngestTransport = null;
			}
			if (transportId === null || activePromptTransport === transportId) {
				inFlightPrompts = 0;
				activePromptTransport = null;
				sawVisibleOutput = false;
				disabledAccountNotice = null;
			}
		},

		reset() {
			forkSourceId = null;
			expectRestore = false;
			chunkedSend = null;
			ingesting = false;
			sawOutputDuringIngest = false;
			ingestCancel = null;
			activeIngestTransport = null;
			inFlightPrompts = 0;
			activePromptTransport = null;
			sawVisibleOutput = false;
			disabledAccountNotice = null;
		},
	};
}

function mergeSystemIntoChunks(prefixChunks, systemText, maxChunkBytes = CHUNK_BUDGET) {
	if (!systemText) return prefixChunks;
	const sysBytes = systemBlockBytes(systemText);
	if (Array.isArray(prefixChunks) && prefixChunks.length > 0) {
		const firstBytes = blocksTotalBytes(prefixChunks[0]);
		if (sysBytes + firstBytes <= maxChunkBytes) {
			return [injectSystemPrompt(prefixChunks[0], systemText), ...prefixChunks.slice(1)];
		}
	}
	const sysBlock = { type: "text", text: wrapSystemPrompt(systemText) };
	const sysSplit = splitPromptBlocks([sysBlock], maxChunkBytes);
	const sysChunks = sysSplit.chunked ? [...sysSplit.prefixChunks, sysSplit.finalBlocks] : [sysSplit.finalBlocks];
	return Array.isArray(prefixChunks) && prefixChunks.length > 0 ? [...sysChunks, ...prefixChunks] : sysChunks;
}

/**
 * Wrap an ACP ClientSideConnection with:
 * - system-prompt demotion (1:1 agy-shim replacement),
 * - official ACP `session/fork` when controller is armed for Happy Path 1B,
 * - zero-garbage `prompt + retry-cancel` chunked ingestion on Fallback 2 or
 *   oversized single prompts.
 */
export function wrapAcpConnection(
	rawConnection,
	controller,
	{
		initialDelayMs = INITIAL_CANCEL_DELAY_MS,
		retryMs = CANCEL_RETRY_MS,
		drainMs = POST_INGEST_DRAIN_MS,
		ProviderHttpError = null,
	} = {},
) {
	const { demoter, tipRegistry } = controller;
	const transportId = Symbol("agy-fix.transport");
	const ownedSessionIds = new Set();
	const lastConfigBySession = new Map();

	async function drainAfterIngest(sessionId) {
		const lastCfg = lastConfigBySession.get(sessionId);
		if (lastCfg && typeof rawConnection.setSessionConfigOption === "function") {
			// FIFO RPC round-trip barrier: guarantees agy has already drained every
			// earlier `session/cancel` notification from stdin before final prompt runs.
			try {
				await rawConnection.setSessionConfigOption(lastCfg);
			} catch {
				// Best-effort barrier.
			}
		}
		if (drainMs > 0) {
			await sleep(drainMs);
		}
	}

	async function runFinalPrompt(params, promptBlocks) {
		controller.beginPrompt(transportId);
		try {
			const response = await rawConnection.prompt({ ...params, prompt: promptBlocks });
			const disabled = controller.consumeDisabledAccountNotice();
			if (disabled) {
				throw makeAccountDisabledError(disabled, ProviderHttpError);
			}
			return response;
		} finally {
			controller.endPrompt(transportId);
		}
	}

	return {
		get signal() {
			return rawConnection.signal;
		},

		onTransportClosed() {
			lastConfigBySession.clear();
			controller.onTransportClose?.(transportId, ownedSessionIds);
			ownedSessionIds.clear();
		},

		initialize(params) {
			return rawConnection.initialize(params);
		},

		async newSession(params) {
			if (controller.consumeRestoreGuard()) {
				throw new RestoreFallbackError(
					"Tier 1A restore silently degraded to fresh newSession; aborting so patch.mjs can fall back cleanly",
				);
			}
			const forkSourceId = controller.consumeForkTarget();
			if (forkSourceId) {
				const cleaned = demoter.beforeExistingSession("session/fork", params);
				try {
					const forked = await rawConnection.unstable_forkSession({
						sessionId: forkSourceId,
						cwd: cleaned.cwd,
						mcpServers: cleaned.mcpServers ?? [],
						...(cleaned._meta ? { _meta: cleaned._meta } : {}),
					});
					if (typeof forked?.sessionId === "string" && forked.sessionId) {
						ownedSessionIds.add(forked.sessionId);
					}
					return forked;
				} catch (error) {
					throw new ForkFallbackError(
						`Official ACP session/fork failed for ${forkSourceId}: ${String(error?.message ?? error)}`,
						error,
					);
				}
			}

			const { params: cleaned, system } = demoter.beforeNewSession(params);
			const created = await rawConnection.newSession(cleaned);
			if (typeof created?.sessionId === "string" && created.sessionId) {
				ownedSessionIds.add(created.sessionId);
			}
			demoter.afterNewSession(created?.sessionId, system);
			return created;
		},

		async loadSession(params) {
			const cleaned = demoter.beforeExistingSession("session/load", params);
			const loaded = await rawConnection.loadSession(cleaned);
			controller.consumeRestoreGuard();
			return loaded;
		},

		resumeSession(params) {
			const cleaned = demoter.beforeExistingSession("session/resume", params);
			return rawConnection.resumeSession(cleaned);
		},

		unstable_forkSession(params) {
			const cleaned = demoter.beforeExistingSession("session/fork", params);
			return rawConnection.unstable_forkSession(cleaned);
		},

		closeSession(params) {
			if (typeof params?.sessionId === "string") {
				lastConfigBySession.delete(params.sessionId);
				ownedSessionIds.delete(params.sessionId);
			}
			demoter.onCloseSession(params?.sessionId);
			return rawConnection.closeSession(params);
		},

		setSessionConfigOption(params) {
			if (typeof params?.sessionId === "string" && params.sessionId) {
				lastConfigBySession.set(params.sessionId, { ...params });
			}
			return rawConnection.setSessionConfigOption(params);
		},

		cancel(params) {
			return rawConnection.cancel(params);
		},

		async prompt(params) {
			const sessionId = params?.sessionId;
			tipRegistry?.invalidate?.(sessionId);
			const systemText = demoter.consumeSystem(sessionId);
			const chunked = controller.consumeChunkedSend();
			const stepSignal = controller.getStepSignal();

			if (chunked) {
				const prefixChunks = mergeSystemIntoChunks(chunked.prefixChunks, systemText);
				for (const chunk of prefixChunks) {
					await sendIngestChunk(rawConnection, sessionId, chunk, controller, {
						initialDelayMs,
						retryMs,
						signal: stepSignal,
						transportId,
						ProviderHttpError,
					});
				}
				await drainAfterIngest(sessionId);
				return await runFinalPrompt(params, chunked.finalBlocks);
			}

			const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
			// Poka-yoke invariant: never allow an internal unexpanded sentinel
			// placeholder to reach the model as a literal user turn.
			if (controller.containsKnownSentinel?.(promptBlocks)) {
				throw new RestoreFallbackError(
					"Refused to send unexpanded agy-fix sentinel prompt to Antigravity CLI",
				);
			}

			const combined = systemText ? injectSystemPrompt(promptBlocks, systemText) : promptBlocks;

			// Safety net: if a fresh/idle prompt (including demoted system prompt)
			// exceeds REPLAY_SAFE_LIMIT, chunk it cleanly without touching parked steers.
			if (!controller.hasInFlightPrompt() && blocksTotalBytes(combined) > REPLAY_SAFE_LIMIT) {
				const split = splitPromptBlocks(combined, CHUNK_BUDGET);
				if (split.chunked) {
					for (const chunk of split.prefixChunks) {
						await sendIngestChunk(rawConnection, sessionId, chunk, controller, {
							initialDelayMs,
							retryMs,
							signal: stepSignal,
							transportId,
							ProviderHttpError,
						});
					}
					await drainAfterIngest(sessionId);
					return await runFinalPrompt(params, split.finalBlocks);
				}
			}

			return await runFinalPrompt(params, combined);
		},
	};
}

/**
 * Create a production `startTransport` callback for `new AgyHost(dir, { startTransport })`
 * using omp's own runtime modules.
 */
export function createEnhancedStartTransport(ompApi, controller, env = process.env, { goMemLimit = null, goGc = null } = {}) {
	const {
		resolveAgyBinary,
		ensureAgyInstalled,
		agyGeminiDir,
		agyCredentialEnv,
		McpBridge,
		ClientSideConnection,
		ndJsonStream,
		which,
		ProviderHttpError,
	} = ompApi;

	return async function startEnhancedTransport(options) {
		const binary = await resolveRealAgyBinary({ resolveAgyBinary, ensureAgyInstalled, agyGeminiDir }, env);
		options.signal?.throwIfAborted?.();
		if (typeof which === "function" && !which("nc")) {
			throw new Error("Antigravity CLI needs nc (netcat) on PATH for its tool bridge");
		}
		await ensureBridgeAgentDefinition(options.geminiDir);
		options.signal?.throwIfAborted?.();

		let closeProcess;
		let closed = false;
		const wrappedOnCall = async (name, args, callerId) => {
			if (!closed && typeof callerId === "string" && callerId) {
				controller.tipRegistry?.invalidate?.(callerId);
			}
			const result = await options.onCall(name, args, callerId);
			// Only invalidate on return when the agy process is still alive to
			// receive the tool response; if Esc/close killed agy while parked,
			// the on-disk DB tip did not advance.
			if (!closed && typeof callerId === "string" && callerId) {
				controller.tipRegistry?.invalidate?.(callerId);
			}
			return result;
		};

		const bridge = new McpBridge(options.tools, wrappedOnCall, () => closeProcess?.());
		try {
			const childEnv = {
				...Bun.env,
				...agyCredentialEnv(),
				AGY_CLI_DISABLE_AUTO_UPDATE: "1",
				...(goMemLimit ? { GOMEMLIMIT: goMemLimit } : {}),
				...(goGc ? { GOGC: goGc } : {}),
			};
			const agyArgs = [
				binary,
				"acp",
				"--agent",
				AGENT_NAME,
				"--gemini-dir",
				options.geminiDir,
				"--ide-mcp-port",
				String(bridge.port),
				"--dangerously-skip-permissions",
			];
			if (env?.AGY_ENABLE_TELEMETRY !== "1") {
				agyArgs.push("--disable-telemetry");
			}
			if (process.platform !== "win32" && env?.AGY_KEEP_FILE_LOGS !== "1") {
				agyArgs.push("--log-file", "/dev/null");
			}
			const child = Bun.spawn(
				agyArgs,
				{
					cwd: options.cwd,
					stdin: "pipe",
					stdout: "pipe",
					stderr: "ignore",
					env: childEnv,
				},
			);
			let connection = null;
			const close = () => {
				if (closed) return;
				closed = true;
				connection?.onTransportClosed?.();
				bridge.close();
				child.kill("SIGKILL");
			};
			closeProcess = close;

			try {
				const input = new WritableStream({
					write: async (chunk) => {
						child.stdin.write(chunk);
						await child.stdin.flush();
					},
					close: async () => {
						await child.stdin.end();
					},
				});

				const rawConnection = new ClientSideConnection(
					() => ({
						requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
						sessionUpdate: (notification) => {
							if (controller.noteIngestUpdate(notification?.update)) return;
							if (controller.noteTurnUpdate(notification?.update)) return;
							options.onUpdate(notification);
						},
					}),
					ndJsonStream(input, child.stdout),
				);

				connection = wrapAcpConnection(rawConnection, controller, { ProviderHttpError });
				return { connection, exited: child.exited, close };
			} catch (error) {
				close();
				throw error;
			}
		} catch (error) {
			bridge.close();
			throw error;
		}
	};
}
