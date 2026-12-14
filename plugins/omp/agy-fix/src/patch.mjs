// Runtime prototype bridge for omp's Antigravity CLI provider.
//
// Zero changes to omp source, zero direct SQLite writes against agy's internal
// tables, zero coupling to Herdchestra. Wraps StepWriter.prototype.finish and
// AgyHost.prototype.{step, close, dispose, replayedDigests, conversationId,
// hasPendingTurn} cleanly with full fail-open behavior.

import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	CHUNK_BUDGET,
	REPLAY_SAFE_LIMIT,
	buildReplayChunks,
	isInputMessage,
} from "./chunker.mjs";
import {
	createDemoter,
	createSystemPromptRegistry,
	isDemoterEnabled,
	shouldFilterToOmpPluginOnly,
	systemBlockBytes,
} from "./demoter.mjs";
import {
	computeNoThinkingDigest,
	createTipRegistry,
	hashSessionScope,
	stripThinkingMessages,
} from "./tip-registry.mjs";
import { computeProcessBudget, createProcessGovernor } from "./process-governor.mjs";
import { startDiskGcScheduler } from "./disk-gc.mjs";
import {
	ForkFallbackError,
	RestoreFallbackError,
	createEnhancedStartTransport,
	createTransportController,
} from "./transport.mjs";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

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

function isSqliteFile(filePath) {
	let fd;
	try {
		fd = fs.openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(SQLITE_MAGIC.length);
		const read = fs.readSync(fd, buf, 0, SQLITE_MAGIC.length, 0);
		return read === SQLITE_MAGIC.length && buf.equals(SQLITE_MAGIC);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close failure.
			}
		}
	}
}

function readNextIndex(db, table) {
	const row = db.query(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`).get();
	return row?.next ?? 0;
}

function computeSqlitePrefixFingerprint(db, checkpoint) {
	const hash = createHash("sha256");
	const tables = [
		["steps", checkpoint.steps],
		["parent_references", checkpoint.steps],
		["gen_metadata", checkpoint.generations],
		["executor_metadata", checkpoint.executions],
	];
	for (const [table, end] of tables) {
		hash.update(table);
		const columns = table === "gen_metadata" ? "idx" : "*";
		for (const row of db.query(`SELECT ${columns} FROM ${table} WHERE idx < ? ORDER BY idx`).iterate(end)) {
			for (const key of Object.keys(row).sort()) {
				hash.update(JSON.stringify(key));
				const value = row[key];
				if (value instanceof Uint8Array) {
					hash.update(`blob:${value.byteLength}:`);
					hash.update(value);
				} else {
					const text = value === null ? "null" : String(value);
					hash.update(`${typeof value}:${text.length}:${text}`);
				}
			}
			hash.update("\n");
		}
	}
	return FINGERPRINT_PREFIX + hash.digest("hex");
}

function verifySqliteCheckpoint(store, conversationId, checkpoint, recordedFingerprint) {
	let db;
	try {
		db = new Database(store, { readonly: true, create: false });
		const rows = db.query("SELECT cascade_id FROM trajectory_meta").all();
		if (rows.length !== 1 || rows[0]?.cascade_id !== conversationId) return false;
		if (
			checkpoint.steps > readNextIndex(db, "steps") ||
			checkpoint.generations > readNextIndex(db, "gen_metadata") ||
			checkpoint.executions > readNextIndex(db, "executor_metadata")
		) {
			return false;
		}
		return computeSqlitePrefixFingerprint(db, checkpoint) === recordedFingerprint;
	} catch {
		return false;
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close error.
		}
	}
}

/**
 * Check read-only whether omp's native `.checkpoints` sidecar holds a valid
 * record for `(conversationId, checkpoint, digest)` AND, when the store is a
 * real SQLite database, verify that `prefixFingerprint(db, checkpoint)` still
 * matches (rejecting checkpoints invalidated by later in-place `#park` updates).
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
	let matchedFingerprint = null;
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
				matchedFingerprint = rec.fingerprint;
				break;
			}
		} catch {
			// Skip incomplete lines.
		}
	}
	if (!matchedFingerprint) return false;
	if (!isSqliteFile(store)) return true;
	return verifySqliteCheckpoint(store, conversationId, checkpoint, matchedFingerprint);
}

function isFallbackableReplayError(error) {
	if (!error) return false;
	if (
		error instanceof ForkFallbackError ||
		error instanceof RestoreFallbackError ||
		error?.cause instanceof ForkFallbackError ||
		error?.cause instanceof RestoreFallbackError
	) {
		return true;
	}
	const message = typeof error?.message === "string" ? error.message : String(error);
	return (
		/above the \d+-byte limit/i.test(message) ||
		/conversation replay is \d+ bytes/i.test(message) ||
		/Official ACP session\/fork failed/i.test(message) ||
		/Tier 1A restore silently degraded/i.test(message) ||
		/Refused to send unexpanded agy-fix sentinel prompt/i.test(message) ||
		/Antigravity CLI checkpoint/i.test(message)
	);
}

function stripStaleCheckpointsAfter(messages, anchorIndex) {
	let changed = false;
	const out = messages.map((msg, idx) => {
		if (
			idx > anchorIndex &&
			msg?.role === "assistant" &&
			msg.providerPayload?.type === "antigravityCli" &&
			msg.providerPayload.checkpoint
		) {
			changed = true;
			const { checkpoint: _stale, ...restPayload } = msg.providerPayload;
			return { ...msg, providerPayload: restPayload };
		}
		return msg;
	});
	return changed ? out : messages;
}

function findValidNativeRestore(
	fullMessages,
	{ geminiDir, conversationStorePath, transcriptDigest },
) {
	for (let index = fullMessages.length - 1; index >= 0; index -= 1) {
		const message = fullMessages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		if (transcriptDigest(fullMessages.slice(0, index + 1)) !== payload.digest) continue;
		if (
			!hasNativeCheckpoint(
				conversationStorePath,
				geminiDir,
				payload.conversationId,
				payload.checkpoint,
				payload.digest,
			)
		) {
			continue;
		}
		return {
			anchorIndex: index,
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint: payload.checkpoint,
			replay: fullMessages.slice(index + 1),
		};
	}
	return null;
}

function makeSentinelMessage(controller = null) {
	const token = `[agy-fix-prefix:${randomUUID()}]`;
	controller?.registerSentinel?.(token);
	return {
		role: "user",
		content: [{ type: "text", text: token }],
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
		if (!Array.isArray(rec.texts)) return false;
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

function boundedMessageTexts(messages, maxTextBytes) {
	if (!Number.isFinite(maxTextBytes) || maxTextBytes <= 0) return false;
	let total = 0;
	for (const msg of messages) {
		if (typeof msg?.content === "string") {
			total += Buffer.byteLength(msg.content, "utf8");
		} else if (Array.isArray(msg?.content)) {
			for (const part of msg.content) {
				if (part?.type === "text" && typeof part.text === "string") {
					total += Buffer.byteLength(part.text, "utf8");
				}
			}
		}
		if (total > maxTextBytes) return false;
	}
	return true;
}

function createAnchor(
	prefixMessages,
	sentinelMessage,
	transcriptDigest,
	stableStringifyJson,
	leadingMessages = null,
	maxTextBytes = Infinity,
) {
	const keepTexts = boundedMessageTexts(prefixMessages, maxTextBytes);
	const prefixDigests = new Set();
	const entries = prefixMessages.map((msg) => {
		const digest = transcriptDigest([msg]);
		prefixDigests.add(
			msg?.role === "assistant" && msg.providerPayload?.type === "antigravityCli"
				? msg.providerPayload.digest
				: digest,
		);
		const texts = keepTexts
			? typeof msg?.content === "string"
				? [msg.content]
				: Array.isArray(msg?.content)
					? msg.content.filter((p) => p?.type === "text").map((p) => p.text)
					: []
			: null;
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
		leadingMessages,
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
		if (!Array.isArray(prev.texts)) return false;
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

function snapshotTranscript(messages, transcriptDigest, stableStringifyJson, maxTextBytes = Infinity) {
	const keepTexts = boundedMessageTexts(messages, maxTextBytes);
	return messages.map((msg) => ({
		role: msg.role,
		digest: transcriptDigest([msg]),
		noThinkingDigest:
			msg?.role === "assistant" ? computeNoThinkingDigest([msg], stableStringifyJson) : undefined,
		toolCallId: msg.role === "toolResult" ? msg.toolCallId : undefined,
		texts: keepTexts
			? typeof msg?.content === "string"
				? [msg.content]
				: Array.isArray(msg?.content)
					? msg.content.filter((p) => p?.type === "text").map((p) => p.text)
					: []
			: null,
	}));
}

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
	const origEmitBeforeAgentStart =
		typeof ExtensionRunner === "function" &&
		typeof ExtensionRunner.prototype?.emitBeforeAgentStart === "function"
			? ExtensionRunner.prototype.emitBeforeAgentStart
			: null;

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
	const resolveGeminiDir = deps.resolveGeminiDir ?? createGeminiDirResolver({ agyGeminiDir, conversationStorePath });
	const outerStates = new WeakMap();
	const writerMeta = new WeakMap();
	const liveStates = new Set();
	const inFlightStates = new Set();
	const inFlightProtectedIds = new Map();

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
			} catch {
				// Ignore getter errors on closing host.
			}
		}
		for (const state of liveStates) {
			try {
				if (origConvIdDesc?.get?.call(state.innerHost) === id) return true;
			} catch {
				// Ignore getter errors on closing host.
			}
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

	// Track exact plugin modifications relative to omp's raw base systemPrompt
	// whenever running inside an omp ExtensionRunner host.
	if (origEmitBeforeAgentStart) {
		ExtensionRunner.prototype.emitBeforeAgentStart = async function patchedEmitBeforeAgentStart(
			prompt,
			images,
			systemPrompt,
			reason,
		) {
			const baseSnapshot = Array.isArray(systemPrompt)
				? systemPrompt.slice()
				: typeof systemPrompt === "string"
					? [systemPrompt]
					: [];
			const result = await origEmitBeforeAgentStart.call(this, prompt, images, systemPrompt, reason);
			const finalPrompt = result?.systemPrompt !== undefined ? result.systemPrompt : baseSnapshot;
			try {
				systemPromptRegistry.record(baseSnapshot, finalPrompt);
			} catch {
				// Best-effort tracking; never interrupt agent startup.
			}
			return result;
		};
	}

	function createHostState(geminiDir, { busy = false } = {}) {
		const demoter = createDemoter({ enabled: demoterEnabled, filterSystem, onLog: log });
		const controller = createTransportController({ demoter, tipRegistry, log });
		let state = null;
		const ownerHandle = {
			isParked: () => Boolean(state?.innerHost && origPendingDesc?.get?.call(state.innerHost)),
			evict: () => {
				if (!state) return;
				liveStates.delete(state);
				state.anchor = null;
				state.lastTranscript = null;
				state.lastPendingToolCallId = undefined;
				try {
					origClose.call(state.innerHost);
				} catch {
					// Best-effort close during governor eviction.
				}
			},
			onProcessExited: () => {
				if (!state) return;
				liveStates.delete(state);
				if (state.busy) return;
				state.anchor = null;
				state.lastTranscript = null;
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
		const inner = new AgyHost(geminiDir, {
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
			lastPendingToolCallId: undefined,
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
			state.lastPendingToolCallId = undefined;
			activeGovernor.onOwnerClosed(state.ownerHandle);
			try {
				origClose.call(state.innerHost);
			} catch {
				// Ignore close error on account switch.
			}
		}
		state = createHostState(geminiDir);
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

			// Happy Path 1A: ONLY record durable SQLite checkpoints at completed turn
			// boundaries (`reason !== "toolUse"`). Recording at `#park` (`toolUse`)
			// snapshots an in-flight `PENDING` step row that agy mutates in place the
			// instant the MCP tool result returns, invalidating its prefixFingerprint
			// and masking earlier durable `end_turn` checkpoints.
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
					// Expected when executions === 0 (before first end_turn) or DB unavailable.
					if (digestChanged) {
						const { checkpoint: _stale, ...withoutCheckpoint } = nextPayload;
						nextPayload = withoutCheckpoint;
					}
				}
			}

			// Index durable end_turn checkpoint for stateless gateway clients (OpenAI/Anthropic
			// wires with no providerPayload), including thinking-stripped digest when thinking blocks exist.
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
					budget.maxHostTextBytes,
				);
				meta.outerState.lastPendingToolCallId =
					reason === "toolUse" ? extractPendingToolCallId(this.output) : undefined;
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

		const fullMessages = Array.isArray(context?.messages) ? context.messages : [];
		const hintConvId = findLastAgyConversationId(fullMessages);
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

		const systemText = Array.isArray(context?.systemPrompt) ? context.systemPrompt.join("\n\n") : "";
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
			// Concurrency guard for shared gateway sessions (e.g., a client harness firing
			// parallel subagent/title requests with the same x-session-id): run the overlapping
			// call on an isolated ephemeral innerHost instead of throwing "already running".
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
						matchesShakenText,
						stableStringifyJson,
					})
				) {
					// When `state.anchor !== null`, `mappedMessages` carries a synthetic
					// sentinel or post-fork suffix instead of the full transcript. Guard
					// `newSession` so any silent downgrade from `resume` -> `fresh`
					// (e.g. parkedTurnMoves or loadSession failure) aborts with
					// RestoreFallbackError and falls through cleanly to the 3-tier ladder.
					const guardedResume = state.anchor !== null;
					if (guardedResume) state.controller.armRestore();
					try {
						return await runInner(mappedMessages);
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
				state.lastPendingToolCallId = undefined;
				state.controller.reset();
				try {
					origClose.call(state.innerHost);
				} catch {
					// Best-effort inner host reset before next tier.
				}
			};

			// Not resumable on the live innerHost: run the 3-tier decision ladder.
			state.anchor = null;
			state.lastTranscript = null;
			state.lastPendingToolCallId = undefined;
			state.controller.reset();

			const effectiveSystemText = demoterEnabled ? filterSystem(systemText) : "";
			const leadingSystemBytes = effectiveSystemText ? systemBlockBytes(effectiveSystemText) : 0;

			// Resolve both Tier 1A (verified immutable disk checkpoint) and Tier 1B
			// (in-RAM tip for official ACP session/fork), then pick whichever anchors
			// CLOSER to the tail (preferring Tier 1A on ties). Any failure in Tier 1A
			// or Tier 1B before output is emitted falls back cleanly to the next tier
			// and ultimately to Tier 2 zero-garbage chunking — never exposing omp's
			// 150,000-byte single-replay limit.
			let tier1A = null;

			const nativeRestore = findValidNativeRestore(fullMessages, {
				geminiDir,
				conversationStorePath,
				transcriptDigest,
			});
			if (nativeRestore) {
				protectId(nativeRestore.conversationId);
				const tailPlan = buildReplayChunks(nativeRestore.replay, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
					stableStringify: stableStringifyJson,
				});
				tier1A = {
					anchorIndex: nativeRestore.anchorIndex,
					run: async () => {
						state.controller.armRestore();
						if (!tailPlan.chunked) {
							const sanitized = stripStaleCheckpointsAfter(fullMessages, nativeRestore.anchorIndex);
							return await runInner(sanitized);
						}
						const sentinel = makeSentinelMessage(state.controller);
						const prefixToAnchor = fullMessages.slice(0, nativeRestore.anchorIndex + 1);
						const leading = [...prefixToAnchor, sentinel];
						state.anchor = createAnchor(fullMessages, sentinel, transcriptDigest, stableStringifyJson, leading, budget.maxHostTextBytes);
						state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
						return await runInner(leading);
					},
				};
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
				protectId(statelessCkpt.conversationId);
				const tail = fullMessages.slice(statelessCkpt.anchorIndex + 1);
				const tailPlan = buildReplayChunks(tail, {
					maxChunkBytes: CHUNK_BUDGET,
					safeSingleLimit: REPLAY_SAFE_LIMIT,
					leadingBytes: 0,
					stableStringify: stableStringifyJson,
				});
				tier1A = {
					anchorIndex: statelessCkpt.anchorIndex,
					run: async () => {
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
						state.controller.armRestore();
						if (!tailPlan.chunked) {
							return await runInner([...prefixBase, ...stripStaleCheckpointsAfter(tail, -1)]);
						}
						const sentinel = makeSentinelMessage(state.controller);
						const leading = [...prefixBase, sentinel];
						state.anchor = createAnchor(fullMessages, sentinel, transcriptDigest, stableStringifyJson, leading, budget.maxHostTextBytes);
						state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
						return await runInner(leading);
					},
				};
			}

			const tipMatch = tipRegistry.findRestorableTip(fullMessages, {
				geminiDir,
				systemHash,
				transcriptDigest,
				matchesShakenText,
				stableStringifyJson,
			});
			const usableTip = tipMatch && tipMatch.anchorIndex < fullMessages.length - 1 ? tipMatch : null;
			if (usableTip) protectId(usableTip.conversationId);

			let tier1ATried = false;
			// Prefer Tier 1A when it is at least as recent as the in-RAM tip.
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
							null,
							budget.maxHostTextBytes,
						);
						return await runInner(tail);
					}
					const sentinel = makeSentinelMessage(state.controller);
					state.anchor = createAnchor(fullMessages, sentinel, transcriptDigest, stableStringifyJson, null, budget.maxHostTextBytes);
					state.controller.armChunks(tailPlan.prefixChunks, tailPlan.finalBlocks);
					return await runInner([sentinel]);
				} catch (error) {
					if (!isFallbackableReplayError(error) || writer?.done) throw error;
					log?.(`Tier 1B fork failed (${error.message}); falling back`);
					tipRegistry.invalidate(usableTip.conversationId);
					resetForFallback();
				}
			}

			// If a newer Tier 1B fork failed, still try an earlier verified Tier 1A checkpoint!
			if (tier1A && !tier1ATried) {
				try {
					return await tier1A.run();
				} catch (error) {
					if (!isFallbackableReplayError(error) || writer?.done) throw error;
					log?.(`Tier 1A fallback failed (${error.message}); falling back to Tier 2`);
					resetForFallback();
				}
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
				return await runInner(stripStaleCheckpointsAfter(fullMessages, -1));
			}
			const sentinel = makeSentinelMessage(state.controller);
			state.anchor = createAnchor(fullMessages, sentinel, transcriptDigest, stableStringifyJson, null, budget.maxHostTextBytes);
			state.controller.armChunks(fullPlan.prefixChunks, fullPlan.finalBlocks);
			return await runInner([sentinel]);
		} finally {
			for (const id of stepProtectedIds) releaseProtectedId(id);
			if (state) {
				inFlightStates.delete(state);
				state.controller.setStepSignal(null);
				state.controller.clearArmed?.();
				if (ephemeral) {
					liveStates.delete(state);
					// On success, close() terminates the child process immediately while
					// keeping the on-disk conversation intact for stateless Tier 1A/1B
					// follow-ups. On failure, dispose() also cleans up unused DB files.
					// Wait briefly for process exit so Linux reclaims RSS before waking
					// the next queued caller.
					try {
						await activeGovernor.closeAndAwaitExit(state.ownerHandle, async () => {
							if (stepSucceeded) {
								origClose.call(state.innerHost);
							} else {
								await origDispose.call(state.innerHost);
							}
						});
					} catch {
						// Best-effort cleanup of detached ephemeral host.
					}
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
			state.lastPendingToolCallId = undefined;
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
		governor: activeGovernor,
		diskGc,
		uninstall() {
			if (AgyHost.prototype[PATCH_SLOT] !== handle) return;
			diskGc.stop();
			liveStates.clear();
			inFlightStates.clear();
			inFlightProtectedIds.clear();
			if (!governor) activeGovernor.dispose();
			AgyHost.prototype.step = origStep;
			AgyHost.prototype.close = origClose;
			AgyHost.prototype.dispose = origDispose;
			AgyHost.prototype.replayedDigests = origReplayedDigests;
			if (origConvIdDesc) Object.defineProperty(AgyHost.prototype, "conversationId", origConvIdDesc);
			if (origPendingDesc) Object.defineProperty(AgyHost.prototype, "hasPendingTurn", origPendingDesc);
			StepWriter.prototype.finish = origFinish;
			if (origEmitBeforeAgentStart) {
				ExtensionRunner.prototype.emitBeforeAgentStart = origEmitBeforeAgentStart;
			}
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
