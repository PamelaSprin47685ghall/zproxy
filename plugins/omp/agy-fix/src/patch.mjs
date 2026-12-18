// Runtime prototype bridge for omp's Antigravity CLI provider.
//
// Zero changes to omp source, zero direct SQLite writes against agy's internal
// tables, zero coupling to Herdchestra. Wraps StepWriter.prototype.finish and
// AgyHost.prototype.{step, close, dispose, replayedDigests, conversationId,
// hasPendingTurn} cleanly with full fail-open behavior.

import {
	createAgyCompactionLimitTracker,
	readAgyConversationState,
} from "./agy-limits.mjs";
import {
	canResumeMapped,
	createAnchor,
	extractPendingToolCallId,
	hasMutatedLivePrefix,
	makeSentinelMessage,
	prefixMatchesAnchor,
	snapshotTranscript,
	stripStaleCheckpointsAfter,
} from "./anchor-state.mjs";
import {
	createGeminiDirResolver,
	findLastAgyConversationId,
	findValidNativeRestore,
	hasNativeCheckpoint,
	isFallbackableReplayError,
	isXmlDialectDefaultEnabled,
} from "./checkpoint-verifier.mjs";
import { CHUNK_BUDGET, REPLAY_SAFE_LIMIT, buildReplayChunks } from "./chunker.mjs";
import {
	createDemoter,
	createSystemPromptRegistry,
	hasInbandToolPrompt,
	isDemoterEnabled,
	shouldFilterToOmpPluginOnly,
	systemBlockBytes,
} from "./demoter.mjs";
import { startDiskGcScheduler } from "./disk-gc.mjs";
import { installOmpHooks } from "./omp-hooks.mjs";
import { computeProcessBudget, createProcessGovernor } from "./process-governor.mjs";
import {
	computeNoThinkingDigest,
	createTipRegistry,
	hashSessionScope,
	stripThinkingMessages,
} from "./tip-registry.mjs";
import {
	createEnhancedStartTransport,
	createTransportController,
} from "./transport.mjs";
import {
	canonicalizeXmlAssistantVariants,
	createCanonicalAssistantMap,
	extractInbandToolsFromSystem,
} from "./xml-bridge.mjs";

export { hasNativeCheckpoint, isXmlDialectDefaultEnabled };

const PATCH_SLOT = Symbol.for("agy-fix.patch-installed.v1");
const INNER_HOST = Symbol("agy-fix.inner-host");

/**
 * Install the idempotent agy-fix prototype patch against omp's live AgyHost
 * and StepWriter classes. Accepts injectable dependencies so unit/integration
 * tests run cleanly without spawning real agy binaries.
 */
export function installAgyFixPatch(
	deps,
	{
		env = process.env,
		log = null,
		startTransportFactory = null,
		governor = null,
		maxActive,
		maxLive,
		idleStopMs,
		parkedStopMs,
		evictWaitMs,
		maxTipTextBytes,
		conversationMaxAgeMs,
		maxDiskBytes,
		minFreeBytes,
	} = {},
) {
	const {
		AgyHost,
		StepWriter,
		ExtensionRunner,
		Agent,
		SessionTools,
		cfgToolsFormat,
		cfgCompactionModelThresholds,
		setProviderHooks,
		getProviderHooks,
		streamAntigravityCli,
		getDialectDefinition,
		renderInbandToolPrompt,
		encodeInbandToolHistory,
		parseInbandToolMessage,
		wrapInbandToolStream,
		transcriptDigest,
		readConversationCheckpoint,
		conversationStorePath,
		agyGeminiDir,
		stableStringifyJson,
	} = deps;

	if (typeof AgyHost !== "function" || typeof AgyHost.prototype?.step !== "function") {
		throw new TypeError("AgyHost class with prototype.step is required");
	}
	if (typeof StepWriter !== "function" || typeof StepWriter.prototype?.finish !== "function") {
		throw new TypeError("StepWriter class with prototype.finish is required");
	}

	if (AgyHost.prototype[PATCH_SLOT]) {
		return AgyHost.prototype[PATCH_SLOT];
	}

	const origStep = AgyHost.prototype.step;
	const origClose = AgyHost.prototype.close;
	const origDispose = AgyHost.prototype.dispose;
	const origReplayedDigests = AgyHost.prototype.replayedDigests;
	const origConvIdDesc = Object.getOwnPropertyDescriptor(AgyHost.prototype, "conversationId");
	const origPendingDesc = Object.getOwnPropertyDescriptor(AgyHost.prototype, "hasPendingTurn");
	const origFinish = StepWriter.prototype.finish;

	const budget = computeProcessBudget({ env });
	const activeGovernor =
		governor ??
		createProcessGovernor({
			env,
			log,
			maxActive,
			maxLive,
			idleStopMs,
			parkedStopMs,
			evictWaitMs,
		});
	const demoterEnabled = isDemoterEnabled(env);
	const onlyOmpPlugin = shouldFilterToOmpPluginOnly(env);
	const systemPromptRegistry = createSystemPromptRegistry();
	const filterSystem = (text) => systemPromptRegistry.resolve(text, { onlyOmpPlugin });
	const tipRegistry = createTipRegistry({
		maxTextBytes: maxTipTextBytes ?? budget.maxTipTextBytes,
	});
	const limitTracker = createAgyCompactionLimitTracker();
	const resolveGeminiDir = deps.resolveGeminiDir ?? createGeminiDirResolver({ agyGeminiDir, conversationStorePath });
	const outerStates = new WeakMap();
	const writerMeta = new WeakMap();
	const xmlBridgeMeta = new WeakMap();
	const liveStates = new Set();
	const inFlightStates = new Set();
	const inFlightProtectedIds = new Map();
	const retiredConversationIds = new Set();
	// Bounded LRU tracking agy's live observed `gen_metadata 1.9.10.1` token count
	// keyed by transcript prefix digest (and optional sessionId) so the pre-flight
	// 400 overflow guard anchors on agy's exact real counter when resuming.
	const observedUsageByDigest = new Map();
	const MAX_OBSERVED_USAGE_ENTRIES = 256;

	function rememberObservedUsage(digests, usedTokens, messageCount) {
		if (
			typeof usedTokens !== "number" ||
			!Number.isSafeInteger(usedTokens) ||
			usedTokens <= 0 ||
			!Number.isInteger(messageCount) ||
			messageCount <= 0
		) {
			return;
		}
		for (const key of digests) {
			if (typeof key !== "string" || !key) continue;
			if (observedUsageByDigest.has(key)) observedUsageByDigest.delete(key);
			observedUsageByDigest.set(key, { usedTokens, messageCount });
			while (observedUsageByDigest.size > MAX_OBSERVED_USAGE_ENTRIES) {
				const oldest = observedUsageByDigest.keys().next().value;
				if (oldest === undefined) break;
				observedUsageByDigest.delete(oldest);
			}
		}
	}

	function resolveObservedUsage(_sessionId, messages) {
		if (observedUsageByDigest.size === 0 || !Array.isArray(messages) || messages.length < 2) return null;
		// Scan backward for the most recent assistant turn whose prefix digest matches.
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			if (messages[i]?.role !== "assistant") continue;
			const slice = messages.slice(0, i + 1);
			const hit =
				observedUsageByDigest.get(transcriptDigest(slice)) ??
				observedUsageByDigest.get(computeNoThinkingDigest(slice, stableStringifyJson));
			if (hit) return { usedTokens: hit.usedTokens, messageCount: i + 1 };
		}
		return null;
	}

	function retireConversationId(conversationId) {
		if (typeof conversationId !== "string" || !conversationId) return;
		retiredConversationIds.add(conversationId);
		while (retiredConversationIds.size > 512) {
			const oldest = retiredConversationIds.values().next().value;
			if (oldest === undefined) break;
			retiredConversationIds.delete(oldest);
		}
	}

	const ompHooks = installOmpHooks({
		Agent,
		SessionTools,
		ExtensionRunner,
		cfgToolsFormat,
		cfgCompactionModelThresholds,
		setProviderHooks,
		getProviderHooks,
		streamAntigravityCli,
		renderInbandToolPrompt,
		encodeInbandToolHistory,
		wrapInbandToolStream,
		ProviderHttpError: deps.ProviderHttpError ?? null,
		filterSystem: demoterEnabled ? filterSystem : null,
		resolveObservedUsage,
		env,
		limitTracker,
		systemPromptRegistry,
		xmlBridgeMeta,
	});

	function retainProtectedId(id) {
		if (typeof id !== "string" || !id) return;
		inFlightProtectedIds.set(id, (inFlightProtectedIds.get(id) ?? 0) + 1);
	}

	function releaseProtectedId(id) {
		if (typeof id !== "string" || !id) return;
		const next = (inFlightProtectedIds.get(id) ?? 0) - 1;
		if (next > 0) inFlightProtectedIds.set(id, next);
		else inFlightProtectedIds.delete(id);
	}

	function isConversationActive(id) {
		if (typeof id !== "string" || !id) return false;
		if ((inFlightProtectedIds.get(id) ?? 0) > 0) return true;
		for (const state of inFlightStates) {
			try {
				if (origConvIdDesc?.get?.call(state.innerHost) === id) return true;
			} catch {}
		}
		for (const state of liveStates) {
			try {
				if (origConvIdDesc?.get?.call(state.innerHost) === id) return true;
			} catch {}
		}
		return false;
	}

	const envTtlRaw = env?.AGY_CONVERSATION_TTL_MS;
	const envTtlMs =
		envTtlRaw !== undefined && /^\d+$/.test(String(envTtlRaw).trim()) ? Number(String(envTtlRaw).trim()) : null;
	const resolvedConversationMaxAgeMs =
		envTtlMs !== null ? envTtlMs : Number.isFinite(conversationMaxAgeMs) ? conversationMaxAgeMs : 0;
	const resolvedMaxDiskBytes =
		resolvedConversationMaxAgeMs > 0
			? Number.isFinite(maxDiskBytes)
				? maxDiskBytes
				: budget.maxDiskBytes
			: 0;
	const resolvedMinFreeBytes =
		resolvedConversationMaxAgeMs > 0
			? Number.isFinite(minFreeBytes)
				? minFreeBytes
				: budget.minFreeBytes
			: 0;
	const diskGc = startDiskGcScheduler({
		agyGeminiDir,
		conversationMaxAgeMs: resolvedConversationMaxAgeMs,
		maxDiskBytes: resolvedMaxDiskBytes,
		minFreeBytes: resolvedMinFreeBytes,
		isConversationActive,
		isConversationProtected: (id) => tipRegistry.has(id) || tipRegistry.hasCheckpointFor(id),
		onEvictConversation: (id) => tipRegistry.evictConversation(id),
		log,
	});

	function createHostState(geminiDir, { busy = false } = {}) {
		const demoter = createDemoter({ enabled: demoterEnabled, filterSystem, onLog: log });
		const resolveStorePath =
			typeof conversationStorePath === "function"
				? (sessionId) => conversationStorePath(geminiDir, sessionId)
				: null;
		const controller = createTransportController({
			demoter,
			tipRegistry,
			log,
			resolveStorePath,
			resolveModelLimit: (provider, modelId) => limitTracker.getLimit(provider, modelId),
		});
		let state = null;
		const ownerHandle = {
			isParked: () => Boolean(state?.innerHost && origPendingDesc?.get?.call(state.innerHost)),
			evict: () => {
				if (!state) return;
				liveStates.delete(state);
				state.anchor = null;
				state.lastTranscript = null;
				state.lastFullTranscript = null;
				state.lastPendingToolCallId = undefined;
				try {
					origClose.call(state.innerHost);
				} catch {}
			},
			onProcessExited: () => {
				if (!state) return;
				liveStates.delete(state);
				if (state.busy) return;
				state.anchor = null;
				state.lastTranscript = null;
				state.lastFullTranscript = null;
				state.lastPendingToolCallId = undefined;
			},
		};
		const rawStartTransport =
			typeof startTransportFactory === "function"
				? startTransportFactory(controller, geminiDir)
				: createEnhancedStartTransport(deps, controller, env, {
						goMemLimit: budget.agyGoMemLimit,
						goGc: budget.agyGoGc,
					});
		const startTransport = activeGovernor.wrapStartTransport(ownerHandle, rawStartTransport);
		// OMP 19.8 moved geminiDir from the AgyHost constructor to step options;
		// the constructor now takes only the options object.
		const inner = AgyHost.length >= 1
			? new AgyHost(geminiDir, {
				startTransport,
				idleStopMs: activeGovernor.idleStopMs + 5_000,
			})
			: new AgyHost({
			startTransport,
			idleStopMs: activeGovernor.idleStopMs + 5_000,
		});
		Object.defineProperty(inner, INNER_HOST, { value: true, enumerable: false });
		state = {
			geminiDir,
			innerHost: inner,
			controller,
			ownerHandle,
			anchor: null,
			lastTranscript: null,
			lastFullTranscript: null,
			lastPendingToolCallId: undefined,
			lastConversationId: null,
			pinnedInnerSystemPrompt: null,
			canonicalToRaw: createCanonicalAssistantMap({ maxBytes: budget.maxHostTextBytes }),
			busy,
		};
		if (!busy) liveStates.add(state);
		return state;
	}

	function ensureOuterState(outer, geminiDir) {
		let state = outerStates.get(outer);
		if (state && state.geminiDir === geminiDir) {
			liveStates.add(state);
			return state;
		}
		if (state) {
			liveStates.delete(state);
			state.anchor = null;
			state.lastTranscript = null;
			state.lastFullTranscript = null;
			state.lastPendingToolCallId = undefined;
			state.lastConversationId = null;
			state.canonicalToRaw?.clear();
			activeGovernor.onOwnerClosed(state.ownerHandle);
			try {
				origClose.call(state.innerHost);
			} catch {}
		}
		state = createHostState(geminiDir);
		outerStates.set(outer, state);
		return state;
	}

	function onOmpCompaction() {
		tipRegistry.clear();
		for (const state of [...liveStates, ...inFlightStates]) {
			const activeConvId = origConvIdDesc?.get ? origConvIdDesc.get.call(state.innerHost) : undefined;
			if (activeConvId) retireConversationId(activeConvId);
			if (state.lastConversationId) retireConversationId(state.lastConversationId);
			state.anchor = null;
			state.lastTranscript = null;
			state.lastFullTranscript = null;
			state.lastPendingToolCallId = undefined;
			state.lastConversationId = null;
			state.pinnedInnerSystemPrompt = null;
			state.canonicalToRaw?.clear();
			state.controller.reset();
			if (!state.busy) {
				liveStates.delete(state);
				activeGovernor.onOwnerClosed(state.ownerHandle);
				try {
					origClose.call(state.innerHost);
				} catch {}
			}
		}
		log?.("omp compaction committed; reset active agy sessions to force fresh session/new");
	}

	// 1. Dense checkpoint + tip recording on EVERY StepWriter.finish (#park toolUse + end_turn)
	StepWriter.prototype.finish = function patchedFinish(reason, providerPayload) {
		const meta = writerMeta.get(this);
		let nextPayload = providerPayload;

		if (
			providerPayload &&
			providerPayload.type === "antigravityCli" &&
			typeof providerPayload.conversationId === "string" &&
			providerPayload.conversationId
		) {
			const convId = providerPayload.conversationId;
			const fullMessages = meta?.fullMessages;
			const rawInputMessages = meta?.rawInputMessages ?? fullMessages;
			const geminiDir = meta?.geminiDir;
			const systemHash = meta?.systemHash ?? "";
			const fullTranscript = Array.isArray(fullMessages) && this.output ? [...fullMessages, this.output] : null;
			const fullDigest = fullTranscript ? transcriptDigest(fullTranscript) : providerPayload.digest;
			const noThinkingDigest = fullTranscript
				? computeNoThinkingDigest(fullTranscript, stableStringifyJson)
				: null;

			const canonicalDigests = [];
			const extraMessagePaths = [];
			// Native (non-XML) AGY turns such as Opus 5.5 must also register the
			// thinking-stripped digest: gateways that strip thinking/history
			// blocks rebuild the transcript without thinking parts, so a
			// full-only registration would miss on every follow-up turn.
			if (noThinkingDigest && noThinkingDigest !== fullDigest && Array.isArray(rawInputMessages)) {
				const rawTranscript = [...rawInputMessages, this.output];
				if (rawInputMessages !== fullMessages) extraMessagePaths.push(rawTranscript);
				canonicalDigests.push(
					{ digest: transcriptDigest(rawTranscript), stripThinking: false, messages: rawTranscript },
					{ digest: computeNoThinkingDigest(rawTranscript, stableStringifyJson), stripThinking: true, messages: rawTranscript },
				);
			}
			if ((meta?.xmlBridge || meta?.xmlMode) && this.output && Array.isArray(rawInputMessages)) {
				const decodeTools = meta.xmlBridge?.activeTools ?? meta.xmlTools ?? [];
				const encodeTools = meta.xmlBridge?.allTools ?? meta.xmlTools ?? [];
				const variants = canonicalizeXmlAssistantVariants(this.output, decodeTools, encodeTools, {
					parseInbandToolMessage,
					encodeInbandToolHistory,
					requireToolCall: true,
				});
				const rawSingle = transcriptDigest([this.output]);
				for (const variant of variants) {
					const canonicalSingle = transcriptDigest([variant]);
					if (canonicalSingle !== rawSingle) {
						meta?.outerState?.canonicalToRaw?.remember(canonicalSingle, this.output);
					}
					const canonicalTranscript = [...rawInputMessages, variant];
					extraMessagePaths.push(canonicalTranscript);
					canonicalDigests.push(
						{ digest: transcriptDigest(canonicalTranscript), stripThinking: false, messages: canonicalTranscript },
						{ digest: computeNoThinkingDigest(canonicalTranscript, stableStringifyJson), stripThinking: true, messages: canonicalTranscript },
					);
				}
				if (variants.length === 0 && rawInputMessages !== fullMessages) {
					const canonicalTranscript = [...rawInputMessages, this.output];
					extraMessagePaths.push(canonicalTranscript);
					canonicalDigests.push(
						{ digest: transcriptDigest(canonicalTranscript), stripThinking: false, messages: canonicalTranscript },
						{ digest: computeNoThinkingDigest(canonicalTranscript, stableStringifyJson), stripThinking: true, messages: canonicalTranscript },
					);
				}
			}

			const digestChanged = fullDigest !== providerPayload.digest;
			nextPayload = { ...providerPayload, digest: fullDigest };

			if (reason === "toolUse") {
				if (nextPayload.checkpoint) {
					const { checkpoint: _mutable, ...withoutCheckpoint } = nextPayload;
					nextPayload = withoutCheckpoint;
				}
			} else if ((!nextPayload.checkpoint || digestChanged) && geminiDir && typeof readConversationCheckpoint === "function") {
				try {
					const checkpoint = readConversationCheckpoint(geminiDir, convId, fullDigest);
					if (checkpoint) {
						nextPayload = { ...nextPayload, checkpoint };
					}
				} catch {
					if (digestChanged) {
						const { checkpoint: _stale, ...withoutCheckpoint } = nextPayload;
						nextPayload = withoutCheckpoint;
					}
				}
			}

			if (reason !== "toolUse" && nextPayload.checkpoint && geminiDir) {
				let noThinkingCheckpoint = null;
				if (
					noThinkingDigest &&
					noThinkingDigest !== fullDigest &&
					typeof readConversationCheckpoint === "function"
				) {
					try {
						noThinkingCheckpoint = readConversationCheckpoint(geminiDir, convId, noThinkingDigest);
					} catch {
						noThinkingCheckpoint = null;
					}
				}
				const extraCheckpoints = [];
				const seenCkptDigests = new Set([fullDigest, noThinkingDigest]);
				for (const item of canonicalDigests) {
					if (
						!item?.digest ||
						seenCkptDigests.has(item.digest) ||
						typeof readConversationCheckpoint !== "function"
					) {
						continue;
					}
					seenCkptDigests.add(item.digest);
					try {
						const ck = readConversationCheckpoint(geminiDir, convId, item.digest);
						if (ck) {
							extraCheckpoints.push({
								digest: item.digest,
								checkpoint: ck,
								stripThinking: item.stripThinking,
								messages: item.messages,
							});
						}
					} catch {}
				}
				tipRegistry.recordCheckpoint({
					conversationId: convId,
					digest: fullDigest,
					noThinkingDigest,
					checkpoint: nextPayload.checkpoint,
					noThinkingCheckpoint,
					extraCheckpoints,
					messages: fullTranscript,
					extraMessagePaths,
					geminiDir,
					systemHash,
					stableStringifyJson,
				});
			}

			if (fullTranscript && geminiDir) {
				const extraDigests = canonicalDigests.map((item) => item?.digest).filter(Boolean);
				tipRegistry.record({
					conversationId: convId,
					digest: fullDigest,
					noThinkingDigest,
					extraDigests,
					extraMessagePaths,
					geminiDir,
					systemHash,
					messages: fullTranscript,
					transcriptDigest,
					stableStringifyJson,
				});
			}

			if (geminiDir && typeof conversationStorePath === "function") {
				try {
					const dbState = readAgyConversationState(conversationStorePath(geminiDir, convId));
					if (dbState?.maxTokenLimit) {
						const changed = limitTracker.observe(
							this.output?.provider,
							this.output?.model,
							dbState.maxTokenLimit,
						);
						meta?.controller?.noteSessionLimit?.(convId, dbState.maxTokenLimit);
						if (changed) {
							log?.(
								`observed live agy max_token_limit=${dbState.maxTokenLimit} for ${this.output?.provider}/${this.output?.model}`,
							);
						}
					}
					if (typeof dbState?.usedTokens === "number" && dbState.usedTokens > 0 && this.output?.usage) {
						const usage = this.output.usage;
						const currentCtx = typeof usage.contextTokens === "number" ? usage.contextTokens : 0;
						if (dbState.usedTokens > currentCtx) {
							usage.contextTokens = dbState.usedTokens;
						}
						// Lever 3 (gateway / zproxy wire alignment): OpenAI Chat, OpenAI
						// Responses, and Anthropic Messages wire encoders serialize
						// `usage.input + usage.cacheRead + usage.cacheWrite` rather than
						// `usage.contextTokens`. Reflect agy's true `1.9.10.1` meter in
						// `usage.input` so downstream clients compact ahead of agy's wall
						// while preserving `cacheRead <= prompt_tokens` (antigravity cost=0).
						if (ompHooks.xmlProviderBridgeInstalled) {
							const realIn = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
							if (realIn > 0 && dbState.usedTokens > realIn) {
								usage.input = (usage.input || 0) + (dbState.usedTokens - realIn);
								usage.totalTokens =
									usage.input + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
							}
						}
						if (fullTranscript) {
							rememberObservedUsage(
								[fullDigest, noThinkingDigest, ...canonicalDigests.map((item) => item?.digest)],
								dbState.usedTokens,
								fullTranscript.length,
							);
						}
					}
				} catch {}
			}

			// Native MCP parked toolUse steps settle before ACP PromptResponse.usage arrives,
			// leaving usage all-zero (blinding both router token_totals and OMP TUI context meter).
			// Populate intermediate step usage from live contextTokens + output estimate, and
			// reconcile parked output when the final ACP PromptResponse.usage arrives.
			if (this.output?.usage) {
				const usage = this.output.usage;
				const reportedIn = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
				const reportedOut = usage.output || 0;
				const outer = meta?.outerState;
				if (reportedIn === 0 && reportedOut === 0) {
					const ctxTokens = typeof usage.contextTokens === "number" && usage.contextTokens > 0 ? usage.contextTokens : 0;
					let outChars = 0;
					for (const part of Array.isArray(this.output.content) ? this.output.content : []) {
						if (part?.type === "text" && typeof part.text === "string") outChars += part.text.length;
						else if (part?.type === "thinking" && typeof part.thinking === "string") outChars += part.thinking.length;
						else if (part?.type === "toolCall") {
							if (typeof part.name === "string") outChars += part.name.length;
							try {
								outChars += JSON.stringify(part.arguments ?? {}).length;
							} catch {}
						}
					}
					const estOut = outChars > 0 ? Math.max(1, Math.ceil(outChars / 4)) : 0;
					if (ctxTokens > 0 || estOut > 0) {
						const prevCtx = outer?.lastReportedContextTokens || 0;
						if (ctxTokens > 0) {
							if (prevCtx > 0 && ctxTokens > prevCtx) {
								usage.cacheRead = prevCtx;
								usage.input = ctxTokens - prevCtx;
							} else if (prevCtx > 0 && ctxTokens === prevCtx) {
								usage.cacheRead = ctxTokens;
								usage.input = 0;
							} else {
								usage.input = ctxTokens;
							}
						}
						usage.output = estOut;
						usage.totalTokens =
							(usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
						if (outer) {
							outer.parkedEstimatedOutput = (outer.parkedEstimatedOutput || 0) + estOut;
							if (ctxTokens > 0) outer.lastReportedContextTokens = ctxTokens;
						}
					}
				} else if (outer) {
					if (outer.parkedEstimatedOutput > 0 && reportedOut > 0) {
						usage.output = Math.max(1, reportedOut - outer.parkedEstimatedOutput);
						usage.totalTokens =
							(usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
						outer.parkedEstimatedOutput = 0;
					}
					const observedCtx = Math.max(
						typeof usage.contextTokens === "number" ? usage.contextTokens : 0,
						reportedIn,
					);
					if (observedCtx > 0) outer.lastReportedContextTokens = observedCtx;
				}
			}

			if (meta?.outerState && Array.isArray(meta.sentMessages) && this.output) {
				const sentTranscript = [...meta.sentMessages, this.output];
				meta.outerState.lastTranscript = snapshotTranscript(
					sentTranscript,
					transcriptDigest,
					stableStringifyJson,
					budget.maxHostTextBytes,
				);
				meta.outerState.lastFullTranscript = fullTranscript
					? snapshotTranscript(fullTranscript, transcriptDigest, stableStringifyJson, budget.maxHostTextBytes)
					: null;
				meta.outerState.lastPendingToolCallId =
					reason === "toolUse" ? extractPendingToolCallId(this.output) : undefined;
				meta.outerState.lastConversationId = convId;
			}
			diskGc.scheduleSoon();
		}

		return origFinish.call(this, reason, nextPayload);
	};

	// 2. Unified AgyHost.prototype.step (demoter + dense 1A + official fork 1B + zero-garbage chunking 2)
	AgyHost.prototype.step = async function patchedStep(model, context, options, writer) {
		if (this[INNER_HOST]) {
			return origStep.call(this, model, context, options, writer);
		}

		const rawInputMessages = Array.isArray(context?.messages) ? context.messages : [];
		const xmlBridge = context ? xmlBridgeMeta.get(context) ?? null : null;
		const hintConvId = findLastAgyConversationId(rawInputMessages);
		let geminiDir = resolveGeminiDir(options?.credentialVersion, hintConvId);
		if (!geminiDir && typeof agyGeminiDir === "function") {
			try {
				geminiDir = agyGeminiDir();
			} catch {
				geminiDir = null;
			}
		}
		if (!geminiDir) {
			return origStep.call(this, model, context, options, writer);
		}

		const systemText = Array.isArray(context?.systemPrompt)
			? context.systemPrompt.join("\n\n")
			: typeof context?.systemPrompt === "string"
				? context.systemPrompt
				: "";
		const xmlMode = Boolean(xmlBridge) || hasInbandToolPrompt(systemText);
		const activeStoreTools = xmlMode && !xmlBridge ? ompHooks.getActiveTools?.() : null;
		const xmlTools =
			!xmlMode || xmlBridge
				? []
				: Array.isArray(activeStoreTools) && activeStoreTools.length > 0
					? activeStoreTools
					: Array.isArray(context?.tools) && context.tools.length > 0
						? context.tools
						: extractInbandToolsFromSystem(systemText);
		const systemHash = hashSessionScope(context?.systemPrompt, context?.tools, stableStringifyJson);

		const stepProtectedIds = [];
		const protectId = (id) => {
			if (typeof id !== "string" || !id || stepProtectedIds.includes(id)) return;
			retainProtectedId(id);
			stepProtectedIds.push(id);
		};
		protectId(hintConvId);

		let releaseStep = null;
		let state = null;
		let ephemeral = false;
		let stepSucceeded = false;
		try {
			releaseStep = await activeGovernor.acquireStep(options?.signal ?? null);
			const primaryState = ensureOuterState(this, geminiDir);
			if (primaryState.busy) {
				ephemeral = true;
				state = createHostState(geminiDir, { busy: true });
			} else {
				primaryState.busy = true;
				state = primaryState;
			}
			inFlightStates.add(state);
			activeGovernor.markStepStart(state.ownerHandle);
			state.controller.setStepSignal(options?.signal ?? null);
			state.controller.setStepContext?.({
				rawSystem: systemText,
				model,
				turnDirective: xmlBridge?.turnDirective ?? "",
			});

			const fullMessages =
				!ephemeral && xmlMode && state.canonicalToRaw
					? state.canonicalToRaw.rehydrateMessages(rawInputMessages, transcriptDigest)
					: rawInputMessages;

			const runInner = async (sentMessages, { pinSystemPrompt = false } = {}) => {
				writerMeta.set(writer, {
					fullMessages,
					rawInputMessages,
					sentMessages,
					geminiDir,
					systemHash,
					xmlBridge,
					xmlMode,
					xmlTools,
					controller: state.controller,
					outerState: ephemeral ? null : state,
				});
				const effectiveSystemPrompt =
					pinSystemPrompt && state.pinnedInnerSystemPrompt !== null
						? state.pinnedInnerSystemPrompt
						: context?.systemPrompt;
				if (!pinSystemPrompt && !ephemeral) {
					state.pinnedInnerSystemPrompt = context?.systemPrompt ?? null;
				}
				const nextContext =
					sentMessages === context?.messages && effectiveSystemPrompt === context?.systemPrompt
						? context
						: { ...context, messages: sentMessages, systemPrompt: effectiveSystemPrompt };
				// OMP 19.8 reads geminiDir from step options instead of the constructor.
				const innerOptions = options?.geminiDir ? options : { ...(options ?? {}), geminiDir: state.geminiDir };
				const res = await origStep.call(state.innerHost, model, nextContext, innerOptions, writer);
				stepSucceeded = true;
				return res;
			};

			// Fast path: live resumable innerHost (never applies to ephemeral hosts).
			const liveDigests = ephemeral ? undefined : origReplayedDigests.call(state.innerHost);
			if (liveDigests && state.lastTranscript) {
				let mappedMessages = null;
				if (state.anchor === null) {
					mappedMessages = fullMessages;
				} else if (
					prefixMatchesAnchor(state.anchor, fullMessages, {
						transcriptDigest,
						stableStringifyJson,
					})
				) {
					const suffix = fullMessages.slice(state.anchor.anchorLength);
					mappedMessages = state.anchor.leadingMessages
						? [...state.anchor.leadingMessages, ...suffix]
						: state.anchor.sentinelMessage
							? [state.anchor.sentinelMessage, ...suffix]
							: suffix;
				}
				if (
					mappedMessages &&
					canResumeMapped(mappedMessages, state.lastTranscript, state.lastPendingToolCallId, {
						transcriptDigest,
						stableStringifyJson,
					})
				) {
					const guardedResume = state.anchor !== null;
					if (guardedResume) state.controller.armRestore();
					try {
						return await runInner(mappedMessages, { pinSystemPrompt: true });
					} catch (error) {
						if (!isFallbackableReplayError(error) || writer?.done) throw error;
						log?.(`live resume degraded (${error.message}); falling through to 3-tier ladder`);
					} finally {
						if (guardedResume) state.controller.consumeRestoreGuard();
					}
				}
			}

			const resetForFallback = () => {
				state.anchor = null;
				state.lastTranscript = null;
				state.lastFullTranscript = null;
				state.lastPendingToolCallId = undefined;
				state.controller.reset();
				try {
					origClose.call(state.innerHost);
				} catch {}
			};

			if (
				!ephemeral &&
				state.lastFullTranscript &&
				hasMutatedLivePrefix(fullMessages, state.lastFullTranscript, {
					transcriptDigest,
					stableStringifyJson,
				})
			) {
				if (state.lastConversationId) {
					retireConversationId(state.lastConversationId);
					tipRegistry.invalidate(state.lastConversationId);
				}
				if (hintConvId) {
					retireConversationId(hintConvId);
					tipRegistry.invalidate(hintConvId);
				}
			}

			// Not resumable on the live innerHost: run the 3-tier decision ladder.
			state.anchor = null;
			state.lastTranscript = null;
			state.lastFullTranscript = null;
			state.lastPendingToolCallId = undefined;
			state.controller.reset();

			const effectiveSystemText = demoterEnabled ? filterSystem(systemText) : "";
			const leadingSystemBytes = effectiveSystemText ? systemBlockBytes(effectiveSystemText) : 0;

			let tier1A = null;

			const nativeRestore = findValidNativeRestore(fullMessages, {
				geminiDir,
				conversationStorePath,
				transcriptDigest,
				retiredConversationIds,
			});
			if (nativeRestore) {
				protectId(nativeRestore.conversationId);
				const tailPlan = buildReplayChunks(nativeRestore.replay, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
				});
				tier1A = {
					anchorIndex: nativeRestore.anchorIndex,
					run: async () => {
						state.controller.armRestore();
						if (!tailPlan.chunked && !tailPlan.hasReplay) {
							const sanitized = stripStaleCheckpointsAfter(fullMessages, nativeRestore.anchorIndex);
							return await runInner(sanitized);
						}
						const sentinel = makeSentinelMessage(state.controller);
						const prefixToAnchor = fullMessages.slice(0, nativeRestore.anchorIndex + 1);
						const leading = [...prefixToAnchor, sentinel];
						state.anchor = createAnchor(
							fullMessages,
							sentinel,
							transcriptDigest,
							stableStringifyJson,
							leading,
							budget.maxHostTextBytes,
						);
						state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
						return await runInner(leading);
					},
				};
			}

			const statelessCkpt =
				tipRegistry.findRestorableCheckpoint(fullMessages, {
					geminiDir,
					systemHash,
					stableStringifyJson,
				}) ??
				(rawInputMessages !== fullMessages
					? tipRegistry.findRestorableCheckpoint(rawInputMessages, {
							geminiDir,
							systemHash,
							stableStringifyJson,
						})
					: null);
			if (
				statelessCkpt &&
				!retiredConversationIds.has(statelessCkpt.conversationId) &&
				statelessCkpt.anchorIndex < fullMessages.length - 1 &&
				(!tier1A || statelessCkpt.anchorIndex > tier1A.anchorIndex) &&
				hasNativeCheckpoint(
					conversationStorePath,
					geminiDir,
					statelessCkpt.conversationId,
					statelessCkpt.checkpoint,
					statelessCkpt.digest,
				)
			) {
				protectId(statelessCkpt.conversationId);
				const statelessSource =
					rawInputMessages !== fullMessages &&
					transcriptDigest(
						statelessCkpt.stripThinking
							? stripThinkingMessages(rawInputMessages.slice(0, statelessCkpt.anchorIndex + 1))
							: rawInputMessages.slice(0, statelessCkpt.anchorIndex + 1),
					) === statelessCkpt.digest
						? rawInputMessages
						: fullMessages;
				const tail = statelessSource.slice(statelessCkpt.anchorIndex + 1);
				const tailPlan = buildReplayChunks(tail, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
				});
				tier1A = {
					anchorIndex: statelessCkpt.anchorIndex,
					run: async () => {
						const prefixBase = statelessCkpt.stripThinking
							? stripThinkingMessages(statelessSource.slice(0, statelessCkpt.anchorIndex + 1))
							: statelessSource.slice(0, statelessCkpt.anchorIndex + 1);
						prefixBase[statelessCkpt.anchorIndex] = {
							...prefixBase[statelessCkpt.anchorIndex],
							providerPayload: {
								type: "antigravityCli",
								conversationId: statelessCkpt.conversationId,
								digest: statelessCkpt.digest,
								checkpoint: statelessCkpt.checkpoint,
							},
						};
						state.controller.armRestore();
						if (!tailPlan.chunked && !tailPlan.hasReplay) {
							return await runInner([...prefixBase, ...stripStaleCheckpointsAfter(tail, -1)]);
						}
						const sentinel = makeSentinelMessage(state.controller);
						const leading = [...prefixBase, sentinel];
						state.anchor = createAnchor(
							statelessSource,
							sentinel,
							transcriptDigest,
							stableStringifyJson,
							leading,
							budget.maxHostTextBytes,
						);
						state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
						return await runInner(leading);
					},
				};
			}

			const tipMatch =
				tipRegistry.findRestorableTip(fullMessages, {
					geminiDir,
					systemHash,
					transcriptDigest,
					stableStringifyJson,
				}) ??
				(rawInputMessages !== fullMessages
					? tipRegistry.findRestorableTip(rawInputMessages, {
							geminiDir,
							systemHash,
							transcriptDigest,
							stableStringifyJson,
						})
					: null);
			const usableTip =
				tipMatch &&
				!retiredConversationIds.has(tipMatch.conversationId) &&
				tipMatch.anchorIndex < fullMessages.length - 1
					? tipMatch
					: null;
			if (usableTip) protectId(usableTip.conversationId);

			let tier1ATried = false;
			if (tier1A && (!usableTip || tier1A.anchorIndex >= usableTip.anchorIndex)) {
				tier1ATried = true;
				try {
					return await tier1A.run();
				} catch (error) {
					if (!isFallbackableReplayError(error) || writer?.done) throw error;
					log?.(`Tier 1A restore failed (${error.message}); falling back to Tier 1B/Tier 2`);
					resetForFallback();
				}
			}

			// Tier 1B: official public ACP `session/fork` on exact in-RAM tip.
			if (usableTip) {
				const tail = fullMessages.slice(usableTip.anchorIndex + 1);
				const tailPlan = buildReplayChunks(tail, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
				});
				state.controller.armFork(usableTip.conversationId);
				try {
					if (!tailPlan.chunked && !tailPlan.hasReplay) {
						state.anchor = createAnchor(
							fullMessages.slice(0, usableTip.anchorIndex + 1),
							null,
							transcriptDigest,
							stableStringifyJson,
							null,
							budget.maxHostTextBytes,
						);
						return await runInner(tail);
					}
					const sentinel = makeSentinelMessage(state.controller);
					state.anchor = createAnchor(
						fullMessages,
						sentinel,
						transcriptDigest,
						stableStringifyJson,
						null,
						budget.maxHostTextBytes,
					);
					state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
					return await runInner([sentinel]);
				} catch (error) {
					if (!isFallbackableReplayError(error) || writer?.done) throw error;
					log?.(`Tier 1B fork failed (${error.message}); falling back`);
					tipRegistry.invalidate(usableTip.conversationId);
					resetForFallback();
				}
			}

			if (tier1A && !tier1ATried) {
				try {
					return await tier1A.run();
				} catch (error) {
					if (!isFallbackableReplayError(error) || writer?.done) throw error;
					log?.(`Tier 1A fallback failed (${error.message}); falling back to Tier 2`);
					resetForFallback();
				}
			}

			// Tier 2: Universal fallback — fresh session with Pug-like multi-turn replay and chunked ingestion.
			const fullPlan = buildReplayChunks(fullMessages, {
				maxChunkBytes: CHUNK_BUDGET,
				safeSingleLimit: REPLAY_SAFE_LIMIT,
				leadingBytes: leadingSystemBytes,
			});
			if (!fullPlan.chunked && !fullPlan.hasReplay) {
				return await runInner(stripStaleCheckpointsAfter(fullMessages, -1));
			}
			const sentinel = makeSentinelMessage(state.controller);
			state.anchor = createAnchor(
				fullMessages,
				sentinel,
				transcriptDigest,
				stableStringifyJson,
				null,
				budget.maxHostTextBytes,
			);
			state.controller.armChunks(fullPlan.prefixChunks, fullPlan.finalBlocks);
			return await runInner([sentinel]);
		} finally {
			for (const id of stepProtectedIds) releaseProtectedId(id);
			if (state) {
				inFlightStates.delete(state);
				state.controller.setStepSignal(null);
				state.controller.setStepContext?.({ rawSystem: undefined, model: null });
				state.controller.clearArmed?.();
				if (ephemeral) {
					liveStates.delete(state);
					try {
						await activeGovernor.closeAndAwaitExit(state.ownerHandle, async () => {
							if (stepSucceeded) origClose.call(state.innerHost);
							else await origDispose.call(state.innerHost);
						});
					} catch {}
				} else {
					state.busy = false;
					activeGovernor.markStepEnd(state.ownerHandle);
				}
			}
			releaseStep?.();
		}
	};

	AgyHost.prototype.close = function patchedClose() {
		if (this[INNER_HOST]) return origClose.call(this);
		const state = outerStates.get(this);
		if (state) {
			liveStates.delete(state);
			state.anchor = null;
			state.lastTranscript = null;
			state.lastFullTranscript = null;
			state.lastPendingToolCallId = undefined;
			activeGovernor.onOwnerClosed(state.ownerHandle);
			origClose.call(state.innerHost);
		}
		return origClose.call(this);
	};

	AgyHost.prototype.dispose = async function patchedDispose() {
		if (this[INNER_HOST]) return origDispose.call(this);
		const state = outerStates.get(this);
		if (state) {
			liveStates.delete(state);
			state.anchor = null;
			state.lastTranscript = null;
			state.lastFullTranscript = null;
			state.lastPendingToolCallId = undefined;
			state.canonicalToRaw?.clear();
			await activeGovernor.closeAndAwaitExit(state.ownerHandle, () => origDispose.call(state.innerHost));
		}
		return origDispose.call(this);
	};

	AgyHost.prototype.replayedDigests = function patchedReplayedDigests() {
		if (this[INNER_HOST]) return origReplayedDigests.call(this);
		const state = outerStates.get(this);
		if (!state) return origReplayedDigests.call(this);
		const inner = origReplayedDigests.call(state.innerHost);
		if (!inner) return undefined;
		if (!state.anchor) return inner;
		const merged = new Set(state.anchor.prefixDigests);
		for (const item of inner) merged.add(item);
		return merged;
	};

	if (origConvIdDesc?.get) {
		Object.defineProperty(AgyHost.prototype, "conversationId", {
			configurable: true,
			enumerable: origConvIdDesc.enumerable ?? false,
			get() {
				if (this[INNER_HOST]) return origConvIdDesc.get.call(this);
				const state = outerStates.get(this);
				return state ? origConvIdDesc.get.call(state.innerHost) : origConvIdDesc.get.call(this);
			},
		});
	}

	if (origPendingDesc?.get) {
		Object.defineProperty(AgyHost.prototype, "hasPendingTurn", {
			configurable: true,
			enumerable: origPendingDesc.enumerable ?? false,
			get() {
				if (this[INNER_HOST]) return origPendingDesc.get.call(this);
				const state = outerStates.get(this);
				return state ? origPendingDesc.get.call(state.innerHost) : origPendingDesc.get.call(this);
			},
		});
	}

	const handle = {
		tipRegistry,
		systemPromptRegistry,
		limitTracker,
		governor: activeGovernor,
		diskGc,
		xmlProviderBridgeInstalled: ompHooks.xmlProviderBridgeInstalled,
		onOmpCompaction,
		uninstall() {
			if (AgyHost.prototype[PATCH_SLOT] !== handle) return;
			diskGc.stop();
			liveStates.clear();
			inFlightStates.clear();
			inFlightProtectedIds.clear();
			retiredConversationIds.clear();
			observedUsageByDigest.clear();
			if (!governor) activeGovernor.dispose();
			AgyHost.prototype.step = origStep;
			AgyHost.prototype.close = origClose;
			AgyHost.prototype.dispose = origDispose;
			AgyHost.prototype.replayedDigests = origReplayedDigests;
			if (origConvIdDesc) Object.defineProperty(AgyHost.prototype, "conversationId", origConvIdDesc);
			if (origPendingDesc) Object.defineProperty(AgyHost.prototype, "hasPendingTurn", origPendingDesc);
			StepWriter.prototype.finish = origFinish;
			ompHooks.restore();
			delete AgyHost.prototype[PATCH_SLOT];
		},
	};

	Object.defineProperty(AgyHost.prototype, PATCH_SLOT, {
		value: handle,
		configurable: true,
		enumerable: false,
	});
	return handle;
}
