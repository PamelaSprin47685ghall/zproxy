// Enhanced ACP transport wrapper for Antigravity CLI.
//
// Strictly public ACP protocol only — zero direct SQLite reads or writes against
// agy's conversation database. Provides three capabilities transparently on top
// of omp's own resolveAgyBinary / ensureAgyInstalled / McpBridge / ClientSideConnection:
//   1. In-process system-prompt demotion (1:1 agy-shim replacement; automatically
//      bypasses an external agy-shim binary if PI_AGY_PATH still points to it).
//   2. Official public ACP `session/fork` (`unstable_forkSession`) on Happy Path 1B.
//   3. Zero-garbage `prompt + tight retry-cancel` chunked ingestion on Fallback 2.

import { CHUNK_BUDGET, REPLAY_SAFE_LIMIT, blocksTotalBytes, splitPromptBlocks } from "./chunker.mjs";
import { createDemoter, injectSystemPrompt, isDemoterEnabled, stripSystemPrompt } from "./demoter.mjs";
import {
	ACCOUNT_DISABLED_NOTICE,
	AGENT_NAME,
	attachSystemToFinalBlocks,
	CANCEL_RETRY_MS,
	ChunkIngestError,
	ensureBridgeAgentDefinition,
	ForkFallbackError,
	INITIAL_CANCEL_DELAY_MS,
	makeAccountDisabledError,
	POST_INGEST_DRAIN_MS,
	resolveRealAgyBinary,
	RestoreFallbackError,
	sendIngestChunk,
	sleep,
} from "./ingest.mjs";
import { createSessionToolsTracker, FALSE_SERVER_RESTART_GUARD, MAX_KNOWN_SENTINELS } from "./session-tools-tracker.mjs";

export {
	ChunkIngestError,
	FALSE_SERVER_RESTART_GUARD,
	ForkFallbackError,
	resolveRealAgyBinary,
	RestoreFallbackError,
	sendIngestChunk,
};

export function createTransportController({
	demoter = null,
	tipRegistry = null,
	log = null,
	resolveStorePath = null,
	resolveModelLimit = null,
} = {}) {
	// Step-level armed intent: survives old subprocess shutdown (`#stopProcess`)
	// while `innerHost.step` restarts a fresh agy process for the current step.
	let forkSourceId = null;
	let expectRestore = false;
	let chunkedSend = null;
	let activeStepSignal = null;
	let activeStepRawSystem = "";
	let activeStepModel = null;
	let activeStepTurnDirective = "";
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
	const toolsTracker = createSessionToolsTracker({
		demoter: activeDemoter,
		resolveStorePath,
		resolveModelLimit,
		log,
	});

	return {
		demoter: activeDemoter,
		tipRegistry,
		log,

		setStepSignal(signal) {
			activeStepSignal = signal ?? null;
		},

		setStepContext({ rawSystem = "", model = null, turnDirective = "" } = {}) {
			activeStepRawSystem = typeof rawSystem === "string" ? rawSystem : "";
			activeStepModel = model ?? null;
			activeStepTurnDirective = typeof turnDirective === "string" ? turnDirective : "";
		},

		consumeTurnDirective() {
			const directive = activeStepTurnDirective;
			activeStepTurnDirective = "";
			return directive || null;
		},

		recordSessionSystem(sessionId, filteredSystem, options) {
			toolsTracker.recordSessionSystem(sessionId, filteredSystem, options);
		},

		noteSessionLimit(sessionId, maxTokenLimit) {
			toolsTracker.noteSessionLimit(sessionId, maxTokenLimit);
		},

		noteSessionLoadedFromDisk(sessionId) {
			toolsTracker.noteSessionLoadedFromDisk(sessionId);
		},

		consumeReloadGuard(sessionId) {
			return toolsTracker.consumeReloadGuard(sessionId);
		},

		noteSessionInjected(sessionId, minStepIdx = 0) {
			toolsTracker.noteSessionInjected(sessionId, minStepIdx);
		},

		consumeReinjectSystem(sessionId, promptBlocks) {
			return toolsTracker.consumeReinjectSystem(sessionId, promptBlocks, {
				rawSystem: activeStepRawSystem,
				model: activeStepModel,
			});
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
		 * chunk so they surface as HTTP 403 instead of leaking as HTTP 200 chat output.
		 */
		noteTurnUpdate(update, sessionId = null) {
			const kind = update?.sessionUpdate;
			if (kind === "usage_update" && typeof update?.used === "number" && Number.isFinite(update.used)) {
				toolsTracker.noteUsageUpdate(sessionId, update.used);
				return false;
			}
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

		onTransportClose(transportId = null, ownedSessionIds = null) {
			if (ownedSessionIds) {
				for (const sessionId of ownedSessionIds) {
					activeDemoter.onCloseSession(sessionId);
					toolsTracker.onCloseSession(sessionId);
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

		onCloseSession(sessionId) {
			toolsTracker.onCloseSession(sessionId);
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
			toolsTracker.clear();
		},
	};
}

/**
 * Wrap an ACP ClientSideConnection with system-prompt demotion, official
 * ACP `session/fork`, and zero-garbage chunked ingestion.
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
				const rawSystem = stripSystemPrompt(params).system;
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
						const filtered = rawSystem ? demoter.filterRawSystem?.(rawSystem) : undefined;
						controller.recordSessionSystem?.(forked.sessionId, filtered);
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
				controller.recordSessionSystem?.(created.sessionId, system, { injectedNow: true });
			}
			demoter.afterNewSession(created?.sessionId, system);
			return created;
		},

		async loadSession(params) {
			const rawSystem = stripSystemPrompt(params).system;
			const cleaned = demoter.beforeExistingSession("session/load", params);
			const loaded = await rawConnection.loadSession(cleaned);
			controller.consumeRestoreGuard();
			if (typeof params?.sessionId === "string" && params.sessionId) {
				const filtered = rawSystem ? demoter.filterRawSystem?.(rawSystem) : undefined;
				controller.recordSessionSystem?.(params.sessionId, filtered);
				controller.noteSessionLoadedFromDisk?.(params.sessionId);
			}
			return loaded;
		},

		resumeSession(params) {
			const rawSystem = stripSystemPrompt(params).system;
			const cleaned = demoter.beforeExistingSession("session/resume", params);
			if (typeof params?.sessionId === "string" && params.sessionId) {
				const filtered = rawSystem ? demoter.filterRawSystem?.(rawSystem) : undefined;
				controller.recordSessionSystem?.(params.sessionId, filtered);
			}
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
				controller.onCloseSession?.(params.sessionId);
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
			const turnDirective = controller.consumeTurnDirective?.() ?? null;
			const appendTurnDirective = (blocks) => {
				if (!turnDirective) return blocks;
				const list = Array.isArray(blocks) ? blocks.slice() : [];
				list.push({ type: "text", text: `\n\n${turnDirective}` });
				return list;
			};

			const reloadGuard =
				controller.hasInFlightPrompt() ? null : controller.consumeReloadGuard?.(sessionId) ?? null;
			const mergeDeveloperParts = (...parts) => {
				const valid = parts.filter((p) => typeof p === "string" && p.trim().length > 0);
				return valid.length > 0 ? valid.join("\n\n") : null;
			};

			if (chunked) {
				const chunkSystem = mergeDeveloperParts(systemText, reloadGuard);
				const { prefixChunks, finalBlocks } = attachSystemToFinalBlocks(
					chunked.prefixChunks,
					appendTurnDirective(chunked.finalBlocks),
					chunkSystem,
				);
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
				if (chunkSystem) {
					controller.noteSessionInjected?.(sessionId, prefixChunks.length);
				}
				return await runFinalPrompt(params, finalBlocks);
			}

			const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
			// Poka-yoke invariant: never allow an internal unexpanded sentinel
			// placeholder to reach the model as a literal user turn.
			if (controller.containsKnownSentinel?.(promptBlocks)) {
				throw new RestoreFallbackError(
					"Refused to send unexpanded agy-fix sentinel prompt to Antigravity CLI",
				);
			}

			const reinjectText =
				systemText || controller.hasInFlightPrompt()
					? null
					: controller.consumeReinjectSystem?.(sessionId, promptBlocks) ?? null;
			const effectiveSystem = mergeDeveloperParts(systemText || reinjectText, reloadGuard);
			const basePromptWithDirective = appendTurnDirective(promptBlocks);
			const combined = effectiveSystem
				? injectSystemPrompt(basePromptWithDirective, effectiveSystem)
				: basePromptWithDirective;

			if (!controller.hasInFlightPrompt() && blocksTotalBytes(combined) > REPLAY_SAFE_LIMIT) {
				const split = splitPromptBlocks(basePromptWithDirective, CHUNK_BUDGET);
				const { prefixChunks, finalBlocks } = attachSystemToFinalBlocks(
					split.prefixChunks,
					split.finalBlocks,
					effectiveSystem,
				);
				if (prefixChunks.length > 0) {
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
					if (effectiveSystem) {
						controller.noteSessionInjected?.(sessionId, prefixChunks.length);
					}
					return await runFinalPrompt(params, finalBlocks);
				}
				return await runFinalPrompt(params, finalBlocks);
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
							if (controller.noteTurnUpdate(notification?.update, notification?.sessionId)) return;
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
