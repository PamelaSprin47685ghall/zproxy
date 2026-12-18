// In-RAM conversation tip & content-addressed checkpoint registry.
//
// Zero SQLite access, zero disk sidecars. Serves BOTH:
//   1. In-process omp sessions (whose messages carry `providerPayload.conversationId`),
//      supporting exact digest, `/shake` placeholders (`matchesShakenText`),
//      `prunedAt`, and paired parked tool stripping.
//   2. Stateless gateway servers such as zproxy (OpenAI / Anthropic wires whose
//      incoming messages carry NO `providerPayload` and often strip `thinking`),
//      using O(N) incremental prefix SHA-256 lookup scoped by `(geminiDir, systemHash)`
//      so tenants with different system prompts can never cross-match.

import { createHash } from "node:crypto";
import * as os from "node:os";
import { createPrefixTrieCache } from "../../lib/prefix-trie.mjs";
import { defaultStableStringify } from "./chunker.mjs";

const MAX_TIPS = 256;
const MAX_CHECKPOINTS = 1024;
const MIB = 1024 * 1024;
const DEFAULT_MAX_TEXT_BYTES = os.totalmem() <= 4096 * MIB ? 4 * MIB : 16 * MIB;

export function hashSystemPrompt(systemPrompt) {
	const text = Array.isArray(systemPrompt)
		? systemPrompt.join("\n\n")
		: typeof systemPrompt === "string"
			? systemPrompt
			: "";
	return createHash("sha256").update(text).digest("hex");
}

/**
 * Scope key for stateless content-addressed lookup: hashes both systemPrompt
 * and tools definition so tenants with different prompts or toolsets/paths can
 * never cross-match on a shared gateway account.
 */
export function hashSessionScope(systemPrompt, tools, stableStringify = defaultStableStringify) {
	const sysText = Array.isArray(systemPrompt)
		? systemPrompt.join("\n\n")
		: typeof systemPrompt === "string"
			? systemPrompt
			: "";
	const toolsJson = Array.isArray(tools) && tools.length > 0 ? stableStringify(tools) : "";
	const h = createHash("sha256");
	h.update(sysText);
	h.update("\u0000");
	h.update(toolsJson);
	return h.digest("hex");
}

function serializeMessageContent(message, { stripThinking = false } = {}) {
	const content =
		typeof message?.content === "string"
			? [{ type: "text", text: message.content }]
			: Array.isArray(message?.content)
				? message.content.flatMap((part) => {
						if (!part || typeof part !== "object") return [];
						switch (part.type) {
							case "text":
								return [{ type: part.type, text: part.text }];
							case "image":
								return [{ type: part.type, data: part.data, mimeType: part.mimeType }];
							case "thinking":
								return stripThinking ? [] : [{ type: part.type, thinking: part.thinking }];
							case "toolCall":
								return [{ type: part.type, id: part.id, name: part.name, arguments: part.arguments }];
							default:
								return [];
						}
					})
				: [];
	return message?.role === "toolResult"
		? {
				role: message.role,
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				isError: message.isError,
				content,
			}
		: { role: message?.role, content };
}

export function stripThinkingMessages(messages) {
	if (!Array.isArray(messages)) return [];
	return messages.map((message) => {
		if (!Array.isArray(message?.content)) return message;
		const filtered = message.content.filter((part) => part?.type !== "thinking");
		return filtered.length === message.content.length ? message : { ...message, content: filtered };
	});
}

/**
 * Compute running prefix digests for every assistant index in a single O(N) pass,
 * byte-identical to omp's `transcriptDigest` (both full and thinking-stripped).
 */
export function computeRunningPrefixDigests(messages, stableStringify = defaultStableStringify) {
	const list = Array.isArray(messages) ? messages : [];
	const fullHash = createHash("sha256");
	const noThinkHash = createHash("sha256");
	const fullDigests = new Array(list.length);
	const noThinkingDigests = new Array(list.length);

	for (let i = 0; i < list.length; i += 1) {
		const msg = list[i];
		fullHash.update(stableStringify(serializeMessageContent(msg, { stripThinking: false })));
		fullHash.update("\n");
		noThinkHash.update(stableStringify(serializeMessageContent(msg, { stripThinking: true })));
		noThinkHash.update("\n");
		if (msg?.role === "assistant") {
			fullDigests[i] = fullHash.copy().digest("hex");
			noThinkingDigests[i] = noThinkHash.copy().digest("hex");
		}
	}

	return { fullDigests, noThinkingDigests };
}

export function computeNoThinkingDigest(messages, stableStringify = defaultStableStringify) {
	const hash = createHash("sha256");
	for (const msg of messages) {
		hash.update(stableStringify(serializeMessageContent(msg, { stripThinking: true })));
		hash.update("\n");
	}
	return hash.digest("hex");
}

function extractTexts(message) {
	if (typeof message?.content === "string") return [message.content];
	if (!Array.isArray(message?.content)) return [];
	const texts = [];
	for (const part of message.content) {
		if (part?.type === "text" && typeof part.text === "string") {
			texts.push(part.text);
		}
	}
	return texts;
}

function textListBytes(texts) {
	if (!Array.isArray(texts)) return 0;
	let bytes = 0;
	for (const text of texts) {
		bytes += Buffer.byteLength(text, "utf8");
	}
	return bytes;
}

function fingerprintEntry(message, digestFn, retainTexts = true) {
	const texts = retainTexts ? extractTexts(message) : null;
	return {
		role: message.role,
		digest: digestFn([message]),
		toolCallId: message.role === "toolResult" ? message.toolCallId : undefined,
		toolName: message.role === "toolResult" ? message.toolName : undefined,
		isError: message.role === "toolResult" ? message.isError : undefined,
		texts,
	};
}

function entryMatches(recorded, candidate, digestFn) {
	if (!recorded || !candidate || recorded.role !== candidate.role) return false;
	if (candidate.role === "toolResult") {
		if (candidate.toolCallId !== recorded.toolCallId) return false;
		if (candidate.prunedAt !== undefined) return false;
		if (candidate.toolName !== recorded.toolName || candidate.isError !== recorded.isError) return false;
	}
	return digestFn([candidate]) === recorded.digest;
}

/**
 * Verify that `candidatePrefix` matches `tip.entries` exactly (or with paired
 * parked tool calls stripped, e.g. `withoutParkedGoal`), while rejecting shaken,
 * pruned, compacted, or tampered prefixes so omp compaction/shake always opens
 * a fresh agy session rather than patching an already-bloated agy conversation.
 */
export function prefixMatchesTip(tip, candidatePrefix, { transcriptDigest }) {
	if (!tip || !Array.isArray(candidatePrefix) || candidatePrefix.length === 0) return false;

	// Fast cryptographic path: exact unshaken transcript digest.
	if (transcriptDigest(candidatePrefix) === tip.digest) return true;

	// Same-length path: reject any modified/shaken/pruned message so omp
	// compaction or /shake always starts a fresh agy session.
	if (candidatePrefix.length === tip.entries.length) {
		for (let i = 0; i < tip.entries.length; i += 1) {
			if (!entryMatches(tip.entries[i], candidatePrefix[i], transcriptDigest)) {
				return false;
			}
		}
		return true;
	}

	// Subsequence path: allow only skipped assistant/toolResult pairs (never skipped user/developer edits).
	if (candidatePrefix.length < tip.entries.length) {
		let recIdx = 0;
		for (let candIdx = 0; candIdx < candidatePrefix.length; candIdx += 1) {
			const cand = candidatePrefix[candIdx];
			let matched = false;
			while (recIdx < tip.entries.length) {
				const rec = tip.entries[recIdx];
				recIdx += 1;
				if (entryMatches(rec, cand, transcriptDigest)) {
					matched = true;
					break;
				}
				if (rec.role !== "assistant" && rec.role !== "toolResult") {
					return false;
				}
			}
			if (!matched) return false;
		}
		while (recIdx < tip.entries.length) {
			const rec = tip.entries[recIdx];
			recIdx += 1;
			if (rec.role !== "assistant" && rec.role !== "toolResult") return false;
		}
		return true;
	}

	return false;
}

function scopeKey(geminiDir, systemHash) {
	return `${geminiDir}\u0000${systemHash ?? ""}`;
}

function messageEdgeKey(message, { stripThinking = false, stableStringify = defaultStableStringify } = {}) {
	const serialized = stableStringify(serializeMessageContent(message, { stripThinking }));
	return `${stripThinking ? "nt:" : "fl:"}${createHash("sha256").update(serialized).digest("hex").slice(0, 32)}`;
}

function messageEdgePath(messages, options) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	const keys = new Array(messages.length);
	for (let i = 0; i < messages.length; i += 1) {
		keys[i] = messageEdgeKey(messages[i], options);
	}
	return keys;
}

function digestKey(geminiDir, systemHash, digest) {
	return `${geminiDir}\u0000${systemHash ?? ""}\u0000${digest}`;
}

function putLru(map, key, value, maxSize) {
	map.delete(key);
	map.set(key, value);
	while (map.size > maxSize) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

export function createTipRegistry({
	maxTips = MAX_TIPS,
	maxCheckpoints = MAX_CHECKPOINTS,
	maxTextBytes = DEFAULT_MAX_TEXT_BYTES,
} = {}) {
	const tips = new Map();
	const tipsByDigest = new Map();
	const checkpointsByDigest = new Map();
	const tipTrie = createPrefixTrieCache({ maxNodes: Math.max(maxTips * 2, 256), defaultTtlMs: 24 * 3600_000 });
	const checkpointTrie = createPrefixTrieCache({
		maxNodes: Math.max(maxCheckpoints, 512),
		defaultTtlMs: 24 * 3600_000,
	});
	const textBudget = Math.max(0, Number.isFinite(maxTextBytes) ? Math.floor(maxTextBytes) : DEFAULT_MAX_TEXT_BYTES);
	let totalTextBytes = 0;

	function shedTipTexts(tip) {
		if (!tip || !tip.textBytes) return;
		for (const entry of tip.entries) {
			entry.texts = null;
		}
		totalTextBytes = Math.max(0, totalTextBytes - tip.textBytes);
		tip.textBytes = 0;
	}

	function enforceTextBudget() {
		if (totalTextBytes <= textBudget) return;
		for (const tip of tips.values()) {
			if (totalTextBytes <= textBudget) break;
			if (tip.textBytes > 0) shedTipTexts(tip);
		}
	}

	function removeTipDigestKeys(tip) {
		if (!tip) return;
		shedTipTexts(tip);
		if (tip.conversationId) tipTrie.deleteConversation(tip.conversationId);
		if (!tip.digestKeys) return;
		for (const key of tip.digestKeys) {
			if (tipsByDigest.get(key)?.conversationId === tip.conversationId) {
				tipsByDigest.delete(key);
			}
		}
	}

	return {
		record({
			conversationId,
			digest,
			noThinkingDigest = null,
			extraDigests = null,
			extraMessagePaths = null,
			geminiDir,
			systemHash = "",
			messages,
			transcriptDigest,
			stableStringifyJson = defaultStableStringify,
		}) {
			if (
				typeof conversationId !== "string" ||
				!conversationId ||
				typeof digest !== "string" ||
				!digest ||
				typeof geminiDir !== "string" ||
				!geminiDir ||
				!Array.isArray(messages) ||
				messages.length === 0
			) {
				return false;
			}
			const existing = tips.get(conversationId);
			if (existing) removeTipDigestKeys(existing);

			const keySet = new Set();
			keySet.add(digestKey(geminiDir, systemHash, digest));
			if (typeof noThinkingDigest === "string" && noThinkingDigest && noThinkingDigest !== digest) {
				keySet.add(digestKey(geminiDir, systemHash, noThinkingDigest));
			}
			if (Array.isArray(extraDigests)) {
				for (const d of extraDigests) {
					if (typeof d === "string" && d) keySet.add(digestKey(geminiDir, systemHash, d));
				}
			}
			const keys = [...keySet];

			// Measure raw text size first so one huge transcript never spikes heap
			// past `textBudget` (its SHA-256 digests are still indexed in full).
			let candidateTextBytes = 0;
			let retainTexts = textBudget > 0;
			if (retainTexts) {
				for (const m of messages) {
					candidateTextBytes += textListBytes(extractTexts(m));
					if (candidateTextBytes > textBudget) {
						retainTexts = false;
						candidateTextBytes = 0;
						break;
					}
				}
			}

			const entries = messages.map((m) => fingerprintEntry(m, transcriptDigest, retainTexts));
			const record = {
				conversationId,
				digest,
				noThinkingDigest: noThinkingDigest ?? digest,
				geminiDir,
				systemHash,
				turnCount: messages.length,
				entries,
				textBytes: candidateTextBytes,
				digestKeys: keys,
				recordedAt: Date.now(),
			};

			tips.delete(conversationId);
			tips.set(conversationId, record);
			totalTextBytes += candidateTextBytes;
			for (const k of keys) {
				putLru(tipsByDigest, k, record, maxTips * 2);
			}
			// Index into the compact Prefix Trie with zero-copy alias edges for
			// thinking-stripped and canonical XML transcript variants.
			const scope = scopeKey(geminiDir, systemHash);
			const fullPath = messageEdgePath(messages, { stripThinking: false, stableStringify: stableStringifyJson });
			const aliasPaths = [
				messageEdgePath(messages, { stripThinking: true, stableStringify: stableStringifyJson }),
			];
			if (Array.isArray(extraMessagePaths)) {
				for (const altMessages of extraMessagePaths) {
					if (!Array.isArray(altMessages) || altMessages.length === 0) continue;
					aliasPaths.push(
						messageEdgePath(altMessages, { stripThinking: false, stableStringify: stableStringifyJson }),
						messageEdgePath(altMessages, { stripThinking: true, stableStringify: stableStringifyJson }),
					);
				}
			}
			tipTrie.insert(scope, fullPath, record, {
				conversationId,
				cursorId: digest,
				aliasPaths,
			});

			while (tips.size > maxTips) {
				const oldestKey = tips.keys().next().value;
				if (oldestKey === undefined) break;
				const oldest = tips.get(oldestKey);
				removeTipDigestKeys(oldest);
				tips.delete(oldestKey);
			}
			enforceTextBudget();
			return true;
		},

		recordCheckpoint({
			conversationId,
			digest,
			noThinkingDigest = null,
			checkpoint,
			noThinkingCheckpoint = null,
			extraCheckpoints = null,
			messages = null,
			extraMessagePaths = null,
			geminiDir,
			systemHash = "",
			stableStringifyJson = defaultStableStringify,
		}) {
			if (
				typeof conversationId !== "string" ||
				!conversationId ||
				typeof digest !== "string" ||
				!digest ||
				!checkpoint ||
				typeof geminiDir !== "string" ||
				!geminiDir
			) {
				return false;
			}
			const fullRec = { conversationId, digest, checkpoint, geminiDir, stripThinking: false };
			putLru(
				checkpointsByDigest,
				digestKey(geminiDir, systemHash, digest),
				fullRec,
				maxCheckpoints,
			);
			const scope = scopeKey(geminiDir, systemHash);
			if (Array.isArray(messages) && messages.length > 0) {
				checkpointTrie.insert(
					scope,
					messageEdgePath(messages, { stripThinking: false, stableStringify: stableStringifyJson }),
					fullRec,
					{ conversationId, cursorId: digest, advanceHead: false },
				);
			}
			if (
				typeof noThinkingDigest === "string" &&
				noThinkingDigest &&
				noThinkingDigest !== digest &&
				noThinkingCheckpoint
			) {
				const ntRec = {
					conversationId,
					digest: noThinkingDigest,
					checkpoint: noThinkingCheckpoint,
					geminiDir,
					stripThinking: true,
				};
				putLru(
					checkpointsByDigest,
					digestKey(geminiDir, systemHash, noThinkingDigest),
					ntRec,
					maxCheckpoints,
				);
				if (Array.isArray(messages) && messages.length > 0) {
					checkpointTrie.insert(
						scope,
						messageEdgePath(messages, { stripThinking: true, stableStringify: stableStringifyJson }),
						ntRec,
						{ conversationId, cursorId: noThinkingDigest, advanceHead: false },
					);
				}
			}
			if (Array.isArray(extraCheckpoints)) {
				for (const item of extraCheckpoints) {
					if (typeof item?.digest !== "string" || !item.digest || !item.checkpoint) continue;
					const extraRec = {
						conversationId,
						digest: item.digest,
						checkpoint: item.checkpoint,
						geminiDir,
						stripThinking: Boolean(item.stripThinking),
					};
					putLru(
						checkpointsByDigest,
						digestKey(geminiDir, systemHash, item.digest),
						extraRec,
						maxCheckpoints,
					);
					if (Array.isArray(item.messages) && item.messages.length > 0) {
						checkpointTrie.insert(
							scope,
							messageEdgePath(item.messages, {
								stripThinking: Boolean(item.stripThinking),
								stableStringify: stableStringifyJson,
							}),
							extraRec,
							{ conversationId, cursorId: item.digest, advanceHead: false },
						);
					}
				}
			}
			if (Array.isArray(extraMessagePaths) && extraMessagePaths.length > 0 && Array.isArray(messages)) {
				const primaryNode = checkpointTrie.query(
					scope,
					messageEdgePath(messages, { stripThinking: false, stableStringify: stableStringifyJson }),
					{ touch: false },
				).node;
				if (primaryNode) {
					for (const altMessages of extraMessagePaths) {
						if (!Array.isArray(altMessages) || altMessages.length === 0) continue;
						checkpointTrie.bindAliasPath(
							scope,
							messageEdgePath(altMessages, { stripThinking: false, stableStringify: stableStringifyJson }),
							primaryNode,
						);
					}
				}
			}
			return true;
		},

		invalidate(conversationId) {
			if (typeof conversationId === "string" && conversationId) {
				const existing = tips.get(conversationId);
				if (existing) removeTipDigestKeys(existing);
				tips.delete(conversationId);
				tipTrie.deleteConversation(conversationId);
			}
		},

		evictConversation(conversationId) {
			if (typeof conversationId !== "string" || !conversationId) return;
			const existing = tips.get(conversationId);
			if (existing) removeTipDigestKeys(existing);
			tips.delete(conversationId);
			tipTrie.deleteConversation(conversationId);
			checkpointTrie.deleteConversation(conversationId);
			for (const [key, rec] of checkpointsByDigest.entries()) {
				if (rec.conversationId === conversationId) {
					checkpointsByDigest.delete(key);
				}
			}
		},

		get(conversationId) {
			return typeof conversationId === "string" ? tips.get(conversationId) ?? null : null;
		},

		findRestorableCheckpoint(messages, { geminiDir, systemHash = "", stableStringifyJson = defaultStableStringify }) {
			if (!Array.isArray(messages) || messages.length === 0 || !geminiDir) {
				return null;
			}
			// 1. O(N) Prefix Trie walk (primary fast path for recorded transcripts).
			if (checkpointTrie.size() > 0) {
				const scope = scopeKey(geminiDir, systemHash);
				const fullHit = checkpointTrie.query(
					scope,
					messageEdgePath(messages, { stripThinking: false, stableStringify: stableStringifyJson }),
					{ predicate: (_p, idx) => messages[idx]?.role === "assistant" },
				);
				const ntHit = checkpointTrie.query(
					scope,
					messageEdgePath(messages, { stripThinking: true, stableStringify: stableStringifyJson }),
					{ predicate: (_p, idx) => messages[idx]?.role === "assistant" },
				);
				const best =
					fullHit.action !== "fresh" && (!ntHit.payload || fullHit.anchorIndex >= ntHit.anchorIndex)
						? fullHit
						: ntHit.action !== "fresh"
							? ntHit
							: null;
				if (best?.payload) {
					return { anchorIndex: best.anchorIndex, ...best.payload };
				}
			}
			if (checkpointsByDigest.size === 0) return null;
			// 2. Fallback digest scan for checkpoints registered without message arrays.
			const { fullDigests, noThinkingDigests } = computeRunningPrefixDigests(messages, stableStringifyJson);
			for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
				if (messages[idx]?.role !== "assistant") continue;
				const fullHit = checkpointsByDigest.get(digestKey(geminiDir, systemHash, fullDigests[idx]));
				if (fullHit) {
					return { anchorIndex: idx, ...fullHit };
				}
				const noThinkHit = checkpointsByDigest.get(digestKey(geminiDir, systemHash, noThinkingDigests[idx]));
				if (noThinkHit) {
					return { anchorIndex: idx, ...noThinkHit };
				}
			}
			return null;
		},

		findRestorableTip(
			messages,
			{
				geminiDir,
				systemHash = "",
				transcriptDigest,
				matchesShakenText,
				stableStringifyJson = defaultStableStringify,
			},
		) {
			if (!Array.isArray(messages) || messages.length === 0) return null;

			// 1. Explicit `providerPayload` lookup (in-process omp sessions).
			for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
				const message = messages[idx];
				if (message?.role !== "assistant") continue;
				const payload = message.providerPayload;
				if (payload?.type !== "antigravityCli" || typeof payload.conversationId !== "string") continue;
				const tip = tips.get(payload.conversationId);
				if (!tip) continue;
				if (geminiDir && tip.geminiDir !== geminiDir) continue;
				if (tip.digest !== payload.digest) continue;
				const prefix = messages.slice(0, idx + 1);
				if (!prefixMatchesTip(tip, prefix, { transcriptDigest })) continue;
				return {
					anchorIndex: idx,
					conversationId: tip.conversationId,
					digest: tip.digest,
					geminiDir: tip.geminiDir,
				};
			}

			// 2. O(N) Prefix Trie walk scoped by (geminiDir, systemHash) — resolves
			//    deepest live ancestor across full, thinking-stripped, and XML alias paths.
			if (!geminiDir) return null;
			if (tipTrie.size() > 0) {
				const scope = scopeKey(geminiDir, systemHash);
				const fullHit = tipTrie.query(
					scope,
					messageEdgePath(messages, { stripThinking: false, stableStringify: stableStringifyJson }),
					{ predicate: (_p, idx) => messages[idx]?.role === "assistant" },
				);
				const ntHit = tipTrie.query(
					scope,
					messageEdgePath(messages, { stripThinking: true, stableStringify: stableStringifyJson }),
					{ predicate: (_p, idx) => messages[idx]?.role === "assistant" },
				);
				const best =
					fullHit.action !== "fresh" && (!ntHit.payload || fullHit.anchorIndex >= ntHit.anchorIndex)
						? fullHit
						: ntHit.action !== "fresh"
							? ntHit
							: null;
				if (best?.payload) {
					return {
						anchorIndex: best.anchorIndex,
						conversationId: best.payload.conversationId,
						digest: best.payload.digest,
						geminiDir: best.payload.geminiDir,
					};
				}
			}

			if (tipsByDigest.size === 0) return null;
			const { fullDigests, noThinkingDigests } = computeRunningPrefixDigests(messages, stableStringifyJson);
			for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
				if (messages[idx]?.role !== "assistant") continue;
				const hit =
					tipsByDigest.get(digestKey(geminiDir, systemHash, fullDigests[idx])) ??
					tipsByDigest.get(digestKey(geminiDir, systemHash, noThinkingDigests[idx]));
				if (!hit) continue;
				return {
					anchorIndex: idx,
					conversationId: hit.conversationId,
					digest: hit.digest,
					geminiDir: hit.geminiDir,
				};
			}
			return null;
		},

		has(conversationId) {
			return typeof conversationId === "string" && tips.has(conversationId);
		},

		hasCheckpointFor(conversationId) {
			if (typeof conversationId !== "string" || !conversationId) return false;
			for (const rec of checkpointsByDigest.values()) {
				if (rec.conversationId === conversationId) return true;
			}
			return false;
		},

		retainedTextBytes() {
			return totalTextBytes;
		},

		clear() {
			tips.clear();
			tipsByDigest.clear();
			checkpointsByDigest.clear();
			totalTextBytes = 0;
		},

		size() {
			return tips.size;
		},

		checkpointCount() {
			return checkpointsByDigest.size;
		},
	};
}
