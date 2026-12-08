// Runtime prototype bridge for omp's Antigravity CLI provider.
//
// Zero changes to omp source, zero direct SQLite writes against agy's internal
// tables, zero coupling to Herdchestra. Wraps StepWriter.prototype.finish and
// AgyHost.prototype.{step, close, dispose, replayedDigests, conversationId,
// hasPendingTurn} cleanly with full fail-open behavior.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	CHUNK_BUDGET,
	REPLAY_SAFE_LIMIT,
	buildReplayChunks,
	isInputMessage,
} from "./chunker.mjs";
import { createDemoter, isDemoterEnabled, systemBlockBytes } from "./demoter.mjs";
import {
	computeNoThinkingDigest,
	createTipRegistry,
	hashSessionScope,
	stripThinkingMessages,
} from "./tip-registry.mjs";
import {
	ForkFallbackError,
	createEnhancedStartTransport,
	createTransportController,
} from "./transport.mjs";

const PATCH_SLOT = Symbol.for("agy-fix.patch-installed.v1");
const INNER_HOST = Symbol("agy-fix.inner-host");
const REMOTE_REFRESH_SENTINEL = "remote-oauth-refresh";
const TOKEN_REL_PATH = path.join("antigravity-cli", "antigravity-oauth-token");
const FINGERPRINT_PREFIX = "v2:";

function sha256Json(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function findLastAgyConversationId(messages) {
	if (!Array.isArray(messages)) return null;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i];
		if (m?.role === "assistant" && m.providerPayload?.type === "antigravityCli") {
			const id = m.providerPayload.conversationId;
			if (typeof id === "string" && id) return id;
		}
	}
	return null;
}

function createGeminiDirResolver({ agyGeminiDir, conversationStorePath }) {
	const byVersion = new Map();
	const byConversation = new Map();

	function listAccountDirs() {
		let root;
		try {
			root = agyGeminiDir();
		} catch {
			return [];
		}
		try {
			return fs
				.readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => path.join(root, entry.name));
		} catch {
			return [];
		}
	}

	function tokenMatchesVersion(dir, credentialVersion) {
		const file = path.join(dir, TOKEN_REL_PATH);
		let raw;
		try {
			raw = fs.readFileSync(file, "utf8");
		} catch {
			return false;
		}
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return false;
		}
		const token = parsed?.token;
		if (!token || typeof token !== "object") return false;
		if (typeof token.refresh_token === "string" && token.refresh_token.length > 0) {
			if (sha256Json([token.refresh_token]) === credentialVersion) return true;
		}
		if (typeof token.access_token === "string" && typeof token.expiry === "string") {
			const expires = Date.parse(token.expiry);
			if (Number.isFinite(expires)) {
				if (sha256Json([REMOTE_REFRESH_SENTINEL, token.access_token, expires]) === credentialVersion) {
					return true;
				}
			}
		}
		return false;
	}

	return function resolveActiveGeminiDir(credentialVersion, hintConversationId) {
		if (typeof credentialVersion === "string" && credentialVersion) {
			const cached = byVersion.get(credentialVersion);
			if (cached && tokenMatchesVersion(cached, credentialVersion)) return cached;
			const dirs = listAccountDirs();
			for (const dir of dirs) {
				if (tokenMatchesVersion(dir, credentialVersion)) {
					byVersion.set(credentialVersion, dir);
					return dir;
				}
			}
		}

		if (typeof hintConversationId === "string" && hintConversationId) {
			const cached = byConversation.get(hintConversationId);
			if (cached) {
				try {
					if (fs.existsSync(conversationStorePath(cached, hintConversationId))) return cached;
				} catch {
					// Ignore invalid id.
				}
			}
			for (const dir of listAccountDirs()) {
				try {
					if (fs.existsSync(conversationStorePath(dir, hintConversationId))) {
						byConversation.set(hintConversationId, dir);
						return dir;
					}
				} catch {
					// Ignore invalid id.
				}
			}
		}

		const dirs = listAccountDirs();
		if (dirs.length === 1) return dirs[0];
		// Pick the account directory with the most recently staged OAuth token.
		let newestDir = null;
		let newestMtime = -1;
		for (const dir of dirs) {
			try {
				const st = fs.statSync(path.join(dir, TOKEN_REL_PATH));
				if (st.mtimeMs > newestMtime) {
					newestMtime = st.mtimeMs;
					newestDir = dir;
				}
			} catch {
				// Ignore dirs without staged token.
			}
		}
		return newestDir;
	};
}

/**
 * Check read-only whether omp's native `.checkpoints` sidecar holds a valid
 * record for `(conversationId, checkpoint, digest)` and the source DB exists.
 */
export function hasNativeCheckpoint(conversationStorePath, geminiDir, conversationId, checkpoint, digest) {
	if (!geminiDir || !conversationId || !checkpoint || !digest) return false;
	let store;
	try {
		store = conversationStorePath(geminiDir, conversationId);
	} catch {
		return false;
	}
	if (!fs.existsSync(store)) return false;
	let raw;
	try {
		raw = fs.readFileSync(`${store}.checkpoints`, "utf8");
	} catch {
		return false;
	}
	const lines = raw.split("\n");
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i];
		if (!line) continue;
		try {
			const rec = JSON.parse(line);
			if (
				rec?.digest === digest &&
				typeof rec?.fingerprint === "string" &&
				rec.fingerprint.startsWith(FINGERPRINT_PREFIX) &&
				rec?.checkpoint?.steps === checkpoint.steps &&
				rec?.checkpoint?.generations === checkpoint.generations &&
				rec?.checkpoint?.executions === checkpoint.executions &&
				rec.checkpoint.steps > 0 &&
				rec.checkpoint.generations > 0 &&
				rec.checkpoint.executions > 0
			) {
				return true;
			}
		} catch {
			// Skip incomplete lines.
		}
	}
	return false;
}

function makeSentinelMessage() {
	return {
		role: "user",
		content: [{ type: "text", text: "[agy-fix-prefix]" }],
		timestamp: Date.now(),
	};
}

function extractPendingToolCallId(assistantMessage) {
	if (assistantMessage?.role !== "assistant" || !Array.isArray(assistantMessage.content)) return undefined;
	const call = assistantMessage.content.find((part) => part?.type === "toolCall" && typeof part.id === "string");
	return call?.id;
}

function prefixMatchesAnchor(anchor, candidateMessages, { transcriptDigest, matchesShakenText, stableStringifyJson }) {
	if (!anchor || !Array.isArray(candidateMessages) || candidateMessages.length <= anchor.anchorLength) {
		return false;
	}
	const slice = candidateMessages.slice(0, anchor.anchorLength);
	if (transcriptDigest(slice) === anchor.prefixDigest) return true;
	for (let i = 0; i < anchor.entries.length; i += 1) {
		const rec = anchor.entries[i];
		const cand = slice[i];
		if (!cand || cand.role !== rec.role) return false;
		if (cand.role === "toolResult") {
			if (cand.toolCallId !== rec.toolCallId) return false;
			if (cand.prunedAt !== undefined) continue;
		}
		if (transcriptDigest([cand]) === rec.digest) continue;
		if (
			cand.role === "assistant" &&
			!hasThinkingBlock(cand) &&
			rec.noThinkingDigest &&
			computeNoThinkingDigest([cand], stableStringifyJson) === rec.noThinkingDigest
		) {
			continue;
		}
		if (typeof matchesShakenText !== "function") return false;
		const candTexts =
			typeof cand.content === "string"
				? [cand.content]
				: Array.isArray(cand.content)
					? cand.content.filter((p) => p?.type === "text").map((p) => p.text)
					: [];
		if (candTexts.length !== rec.texts.length) return false;
		for (let j = 0; j < rec.texts.length; j += 1) {
			if (!matchesShakenText(rec.texts[j], candTexts[j])) return false;
		}
	}
	return true;
}

function createAnchor(prefixMessages, sentinelMessage, transcriptDigest, stableStringifyJson) {
	const prefixDigests = new Set();
	const entries = prefixMessages.map((msg) => {
		const digest = transcriptDigest([msg]);
		prefixDigests.add(
			msg?.role === "assistant" && msg.providerPayload?.type === "antigravityCli"
				? msg.providerPayload.digest
				: digest,
		);
		const texts =
			typeof msg?.content === "string"
				? [msg.content]
				: Array.isArray(msg?.content)
					? msg.content.filter((p) => p?.type === "text").map((p) => p.text)
					: [];
		return {
			role: msg.role,
			digest,
			noThinkingDigest:
				msg?.role === "assistant" ? computeNoThinkingDigest([msg], stableStringifyJson) : undefined,
			toolCallId: msg.role === "toolResult" ? msg.toolCallId : undefined,
			texts,
		};
	});
	return {
		anchorLength: prefixMessages.length,
		prefixDigest: transcriptDigest(prefixMessages),
		prefixDigests,
		entries,
		sentinelMessage,
	};
}

function hasThinkingBlock(message) {
	return Array.isArray(message?.content) && message.content.some((part) => part?.type === "thinking");
}

function canResumeMapped(
	mappedMessages,
	lastTranscript,
	pendingToolCallId,
	{ transcriptDigest, matchesShakenText, stableStringifyJson },
) {
	if (!Array.isArray(lastTranscript) || mappedMessages.length <= lastTranscript.length) return false;
	for (let i = 0; i < lastTranscript.length; i += 1) {
		const prev = lastTranscript[i];
		const curr = mappedMessages[i];
		if (!curr || curr.role !== prev.role) return false;
		if (curr.role === "toolResult") {
			if (curr.toolCallId !== prev.toolCallId) return false;
			if (curr.prunedAt !== undefined) continue;
		}
		if (transcriptDigest([curr]) === prev.digest) continue;
		// Mirror reconcile.ts#matchesParts: stateless OpenAI clients frequently drop
		// assistant thinking blocks on Turn N+1 while keeping text & toolCalls intact.
		if (
			curr.role === "assistant" &&
			!hasThinkingBlock(curr) &&
			prev.noThinkingDigest &&
			computeNoThinkingDigest([curr], stableStringifyJson) === prev.noThinkingDigest
		) {
			continue;
		}
		if (typeof matchesShakenText !== "function") return false;
		const currTexts =
			typeof curr.content === "string"
				? [curr.content]
				: Array.isArray(curr.content)
					? curr.content.filter((p) => p?.type === "text").map((p) => p.text)
					: [];
		if (currTexts.length !== prev.texts.length) return false;
		for (let j = 0; j < prev.texts.length; j += 1) {
			if (!matchesShakenText(prev.texts[j], currTexts[j])) return false;
		}
	}
	const tail = mappedMessages.slice(lastTranscript.length);
	const first = tail[0];
	const toolResult =
		pendingToolCallId !== undefined && first?.role === "toolResult" && first.toolCallId === pendingToolCallId
			? first
			: undefined;
	const input = toolResult ? tail.slice(1) : tail;
	if (pendingToolCallId !== undefined && !toolResult) return false;
	return input.every(isInputMessage);
}

function snapshotTranscript(messages, transcriptDigest, stableStringifyJson) {
	return messages.map((msg) => ({
		role: msg.role,
		digest: transcriptDigest([msg]),
		noThinkingDigest:
			msg?.role === "assistant" ? computeNoThinkingDigest([msg], stableStringifyJson) : undefined,
		toolCallId: msg.role === "toolResult" ? msg.toolCallId : undefined,
		texts:
			typeof msg?.content === "string"
				? [msg.content]
				: Array.isArray(msg?.content)
					? msg.content.filter((p) => p?.type === "text").map((p) => p.text)
					: [],
	}));
}

/**
 * Install the idempotent agy-fix prototype patch against omp's live AgyHost
 * and StepWriter classes. Accepts injectable dependencies so unit/integration
 * tests run cleanly without spawning real agy binaries.
 */
export function installAgyFixPatch(deps, { env = process.env, log = null, startTransportFactory = null } = {}) {
	const {
		AgyHost,
		StepWriter,
		planTurn,
		transcriptDigest,
		readConversationCheckpoint,
		conversationStorePath,
		agyGeminiDir,
		matchesShakenText,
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

	const demoterEnabled = isDemoterEnabled(env);
	const tipRegistry = createTipRegistry();
	const resolveGeminiDir = deps.resolveGeminiDir ?? createGeminiDirResolver({ agyGeminiDir, conversationStorePath });
	const outerStates = new WeakMap();
	const writerMeta = new WeakMap();

	function makeInnerHost(geminiDir) {
		const demoter = createDemoter({ enabled: demoterEnabled, onLog: log });
		const controller = createTransportController({ demoter, tipRegistry, log });
		const startTransport =
			typeof startTransportFactory === "function"
				? startTransportFactory(controller, geminiDir)
				: createEnhancedStartTransport(deps, controller, env);
		const inner = new AgyHost(geminiDir, { startTransport });
		Object.defineProperty(inner, INNER_HOST, { value: true, enumerable: false });
		return { inner, controller };
	}

	function ensureOuterState(outer, geminiDir) {
		let state = outerStates.get(outer);
		if (state && state.geminiDir === geminiDir) return state;
		if (state) {
			try {
				origClose.call(state.innerHost);
			} catch {
				// Ignore close error on account switch.
			}
		}
		const { inner, controller } = makeInnerHost(geminiDir);
		state = {
			geminiDir,
			innerHost: inner,
			controller,
			anchor: null,
			lastTranscript: null,
			lastPendingToolCallId: undefined,
			busy: false,
		};
		outerStates.set(outer, state);
		return state;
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
			const geminiDir = meta?.geminiDir;
			const systemHash = meta?.systemHash ?? "";
			const fullTranscript = Array.isArray(fullMessages) && this.output ? [...fullMessages, this.output] : null;
			const fullDigest = fullTranscript ? transcriptDigest(fullTranscript) : providerPayload.digest;
			const noThinkingDigest = fullTranscript
				? computeNoThinkingDigest(fullTranscript, stableStringifyJson)
				: null;

			const digestChanged = fullDigest !== providerPayload.digest;
			nextPayload = { ...providerPayload, digest: fullDigest };

			// Happy Path 1A: densely record omp's own read-only checkpoint at #park
			// toolUse boundaries as well as end_turn (when executor_metadata >= 1).
			// Also re-record under fullDigest when anchored/chunked sentMessages differed
			// from fullMessages so omp's .checkpoints sidecar matches nextPayload.digest.
			if ((!nextPayload.checkpoint || digestChanged) && geminiDir && typeof readConversationCheckpoint === "function") {
				try {
					const checkpoint = readConversationCheckpoint(geminiDir, convId, fullDigest);
					if (checkpoint) {
						nextPayload = { ...nextPayload, checkpoint };
					}
				} catch {
					// Expected when executions === 0 (before first end_turn) or DB unavailable.
					if (digestChanged) {
						const { checkpoint: _stale, ...withoutCheckpoint } = nextPayload;
						nextPayload = withoutCheckpoint;
					}
				}
			}

			// Index checkpoint for stateless gateway clients (OpenAI/Anthropic wires with no
			// providerPayload), including thinking-stripped digest when thinking blocks exist.
			if (nextPayload.checkpoint && geminiDir) {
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
				tipRegistry.recordCheckpoint({
					conversationId: convId,
					digest: fullDigest,
					noThinkingDigest,
					checkpoint: nextPayload.checkpoint,
					noThinkingCheckpoint,
					geminiDir,
					systemHash,
				});
			}

			// Happy Path 1B: record in-RAM conversation tip for official ACP session/fork.
			if (fullTranscript && geminiDir) {
				tipRegistry.record({
					conversationId: convId,
					digest: fullDigest,
					noThinkingDigest,
					geminiDir,
					systemHash,
					messages: fullTranscript,
					transcriptDigest,
				});
			}

			// Update outer state's live resume tracker (skipped for detached ephemeral hosts).
			if (meta?.outerState && Array.isArray(meta.sentMessages) && this.output) {
				const sentTranscript = [...meta.sentMessages, this.output];
				meta.outerState.lastTranscript = snapshotTranscript(
					sentTranscript,
					transcriptDigest,
					stableStringifyJson,
				);
				meta.outerState.lastPendingToolCallId =
					reason === "toolUse" ? extractPendingToolCallId(this.output) : undefined;
			}
		}

		return origFinish.call(this, reason, nextPayload);
	};

	// 2. Unified AgyHost.prototype.step (demoter + dense 1A + official fork 1B + zero-garbage chunking 2)
	AgyHost.prototype.step = async function patchedStep(model, context, options, writer) {
		if (this[INNER_HOST]) {
			return origStep.call(this, model, context, options, writer);
		}

		const fullMessages = Array.isArray(context?.messages) ? context.messages : [];
		const hintConvId = findLastAgyConversationId(fullMessages);
		const geminiDir = resolveGeminiDir(options?.credentialVersion, hintConvId);
		if (!geminiDir) {
			return origStep.call(this, model, context, options, writer);
		}

		const systemText = Array.isArray(context?.systemPrompt) ? context.systemPrompt.join("\n\n") : "";
		const systemHash = hashSessionScope(context?.systemPrompt, context?.tools, stableStringifyJson);
		const primaryState = ensureOuterState(this, geminiDir);

		// Concurrency guard for shared gateway sessions (e.g., a client harness firing
		// parallel subagent/title requests with the same x-session-id): run the overlapping
		// call on an isolated ephemeral innerHost instead of throwing "already running".
		let state = primaryState;
		let ephemeral = false;
		let stepSucceeded = false;
		if (primaryState.busy) {
			ephemeral = true;
			const { inner, controller } = makeInnerHost(geminiDir);
			state = {
				geminiDir,
				innerHost: inner,
				controller,
				anchor: null,
				lastTranscript: null,
				lastPendingToolCallId: undefined,
				busy: true,
			};
		} else {
			primaryState.busy = true;
		}
		state.controller.setStepSignal(options?.signal ?? null);

		const runInner = async (sentMessages) => {
			writerMeta.set(writer, {
				fullMessages,
				sentMessages,
				geminiDir,
				systemHash,
				outerState: ephemeral ? null : state,
			});
			const nextContext = sentMessages === fullMessages ? context : { ...context, messages: sentMessages };
			const res = await origStep.call(state.innerHost, model, nextContext, options, writer);
			stepSucceeded = true;
			return res;
		};

		try {
			// Fast path: live resumable innerHost (never applies to ephemeral hosts).
			const liveDigests = ephemeral ? undefined : origReplayedDigests.call(state.innerHost);
			if (liveDigests && state.lastTranscript) {
				let mappedMessages = null;
				if (state.anchor === null) {
					mappedMessages = fullMessages;
				} else if (
					prefixMatchesAnchor(state.anchor, fullMessages, {
						transcriptDigest,
						matchesShakenText,
						stableStringifyJson,
					})
				) {
					const suffix = fullMessages.slice(state.anchor.anchorLength);
					mappedMessages = state.anchor.sentinelMessage
						? [state.anchor.sentinelMessage, ...suffix]
						: suffix;
				}
				if (
					mappedMessages &&
					canResumeMapped(mappedMessages, state.lastTranscript, state.lastPendingToolCallId, {
						transcriptDigest,
						matchesShakenText,
						stableStringifyJson,
					})
				) {
					return await runInner(mappedMessages);
				}
			}

			// Not resumable on the live innerHost: run the 3-tier decision ladder.
			state.anchor = null;
			state.lastTranscript = null;
			state.lastPendingToolCallId = undefined;
			state.controller.reset();

			const leadingSystemBytes = demoterEnabled ? systemBlockBytes(systemText) : 0;

			// Resolve both Tier 1A (native disk checkpoint) and Tier 1B (in-RAM tip for
			// official ACP session/fork), then pick whichever anchors CLOSER to the tail
			// (preferring Tier 1A on ties). If Tier 1B is closer but session/fork fails,
			// gracefully fall back to Tier 1A before resorting to Tier 2.
			let tier1A = null;

			const nativePlan = planTurn(fullMessages, undefined);
			if (
				nativePlan?.kind === "restore" &&
				hasNativeCheckpoint(
					conversationStorePath,
					geminiDir,
					nativePlan.conversationId,
					nativePlan.checkpoint,
					nativePlan.digest,
				)
			) {
				const tailPlan = buildReplayChunks(nativePlan.replay, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
					stableStringify: stableStringifyJson,
				});
				if (!tailPlan.chunked) {
					tier1A = {
						anchorIndex: fullMessages.length - nativePlan.replay.length - 1,
						run: () => runInner(fullMessages),
					};
				}
			}

			const statelessCkpt = tipRegistry.findRestorableCheckpoint(fullMessages, {
				geminiDir,
				systemHash,
				stableStringifyJson,
			});
			if (
				statelessCkpt &&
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
				const tail = fullMessages.slice(statelessCkpt.anchorIndex + 1);
				const tailPlan = buildReplayChunks(tail, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
					stableStringify: stableStringifyJson,
				});
				if (!tailPlan.chunked) {
					tier1A = {
						anchorIndex: statelessCkpt.anchorIndex,
						run: () => {
							const prefixBase = statelessCkpt.stripThinking
								? stripThinkingMessages(fullMessages.slice(0, statelessCkpt.anchorIndex + 1))
								: fullMessages.slice(0, statelessCkpt.anchorIndex + 1);
							prefixBase[statelessCkpt.anchorIndex] = {
								...prefixBase[statelessCkpt.anchorIndex],
								providerPayload: {
									type: "antigravityCli",
									conversationId: statelessCkpt.conversationId,
									digest: statelessCkpt.digest,
									checkpoint: statelessCkpt.checkpoint,
								},
							};
							return runInner([...prefixBase, ...tail]);
						},
					};
				}
			}

			const tipMatch = tipRegistry.findRestorableTip(fullMessages, {
				geminiDir,
				systemHash,
				transcriptDigest,
				matchesShakenText,
				stableStringifyJson,
			});
			const usableTip = tipMatch && tipMatch.anchorIndex < fullMessages.length - 1 ? tipMatch : null;

			// Prefer Tier 1A when it is at least as recent as the in-RAM tip.
			if (tier1A && (!usableTip || tier1A.anchorIndex >= usableTip.anchorIndex)) {
				return await tier1A.run();
			}

			// Tier 1B: official public ACP `session/fork` on exact in-RAM tip
			// (handles Esc abort, executions === 0, post-/shake tips, AND stateless clients).
			if (usableTip) {
				const tail = fullMessages.slice(usableTip.anchorIndex + 1);
				const tailPlan = buildReplayChunks(tail, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
					stableStringify: stableStringifyJson,
				});
				state.controller.armFork(usableTip.conversationId);
				try {
					if (!tailPlan.chunked) {
						state.anchor = createAnchor(
							fullMessages.slice(0, usableTip.anchorIndex + 1),
							null,
							transcriptDigest,
							stableStringifyJson,
						);
						return await runInner(tail);
					}
					const sentinel = makeSentinelMessage();
					state.anchor = createAnchor(fullMessages, sentinel, transcriptDigest, stableStringifyJson);
					state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
					return await runInner([sentinel]);
				} catch (error) {
					const isForkFailure =
						error instanceof ForkFallbackError ||
						error?.cause instanceof ForkFallbackError ||
						(typeof error?.message === "string" && error.message.includes("Official ACP session/fork failed"));
					if (!isForkFailure || writer?.done) throw error;
					tipRegistry.invalidate(usableTip.conversationId);
					state.anchor = null;
					state.lastTranscript = null;
					state.lastPendingToolCallId = undefined;
					state.controller.reset();
				}
			}

			// If a newer Tier 1B fork failed, still fall back to an earlier Tier 1A checkpoint!
			if (tier1A) {
				return await tier1A.run();
			}

			// Tier 2: Universal fallback — fresh session with zero-garbage
			// `prompt + retry-cancel` chunked ingestion (handles DeepSeek/Claude/GPT -> Gemini,
			// mid-session client harness jumps, and arbitrary-length prefixes cleanly).
			const fullPlan = buildReplayChunks(fullMessages, {
				maxChunkBytes: CHUNK_BUDGET,
				safeSingleLimit: REPLAY_SAFE_LIMIT,
				leadingBytes: leadingSystemBytes,
				stableStringify: stableStringifyJson,
			});
			if (!fullPlan.chunked) {
				return await runInner(fullMessages);
			}
			const sentinel = makeSentinelMessage();
			state.anchor = createAnchor(fullMessages, sentinel, transcriptDigest, stableStringifyJson);
			state.controller.armChunks(fullPlan.prefixChunks, fullPlan.finalBlocks);
			return await runInner([sentinel]);
		} finally {
			state.controller.setStepSignal(null);
			if (ephemeral) {
				// On success, close() terminates the child process immediately while
				// keeping the on-disk conversation intact for stateless Tier 1A/1B
				// follow-ups. On failure, dispose() also cleans up unused DB files.
				try {
					if (stepSucceeded) {
						origClose.call(state.innerHost);
					} else {
						await origDispose.call(state.innerHost);
					}
				} catch {
					// Best-effort cleanup of detached ephemeral host.
				}
			} else {
				primaryState.busy = false;
			}
		}
	};

	AgyHost.prototype.close = function patchedClose() {
		if (this[INNER_HOST]) return origClose.call(this);
		const state = outerStates.get(this);
		if (state) {
			state.lastTranscript = null;
			state.lastPendingToolCallId = undefined;
			origClose.call(state.innerHost);
		}
		return origClose.call(this);
	};

	AgyHost.prototype.dispose = async function patchedDispose() {
		if (this[INNER_HOST]) return origDispose.call(this);
		const state = outerStates.get(this);
		if (state) {
			state.anchor = null;
			state.lastTranscript = null;
			state.lastPendingToolCallId = undefined;
			await origDispose.call(state.innerHost);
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
		uninstall() {
			if (AgyHost.prototype[PATCH_SLOT] !== handle) return;
			AgyHost.prototype.step = origStep;
			AgyHost.prototype.close = origClose;
			AgyHost.prototype.dispose = origDispose;
			AgyHost.prototype.replayedDigests = origReplayedDigests;
			if (origConvIdDesc) Object.defineProperty(AgyHost.prototype, "conversationId", origConvIdDesc);
			if (origPendingDesc) Object.defineProperty(AgyHost.prototype, "hasPendingTurn", origPendingDesc);
			StepWriter.prototype.finish = origFinish;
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
