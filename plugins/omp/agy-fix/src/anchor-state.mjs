// Pure transcript snapshot, anchor matching, sentinel generation, and live-resume checks.

import { randomUUID } from "node:crypto";
import { isInputMessage } from "./chunker.mjs";
import { computeNoThinkingDigest } from "./tip-registry.mjs";

export function hasThinkingBlock(message) {
	return Array.isArray(message?.content) && message.content.some((part) => part?.type === "thinking");
}

export function stripStaleCheckpointsAfter(messages, anchorIndex) {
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

export function hasMutatedLivePrefix(fullMessages, lastTranscript, { transcriptDigest, stableStringifyJson }) {
	if (!Array.isArray(lastTranscript) || lastTranscript.length === 0 || !Array.isArray(fullMessages)) return false;
	const checkLen = Math.min(lastTranscript.length, fullMessages.length);
	for (let i = 0; i < checkLen; i += 1) {
		const prev = lastTranscript[i];
		const curr = fullMessages[i];
		if (!curr || curr.role !== prev.role) return true;
		if (curr.role === "toolResult" && (curr.toolCallId !== prev.toolCallId || curr.prunedAt !== undefined)) {
			return true;
		}
		if (transcriptDigest([curr]) === prev.digest) continue;
		if (
			curr.role === "assistant" &&
			!hasThinkingBlock(curr) &&
			prev.noThinkingDigest &&
			computeNoThinkingDigest([curr], stableStringifyJson) === prev.noThinkingDigest
		) {
			continue;
		}
		return true;
	}
	return false;
}

export function makeSentinelMessage(controller = null) {
	const token = `[agy-fix-prefix:${randomUUID()}]`;
	controller?.registerSentinel?.(token);
	return {
		role: "user",
		content: [{ type: "text", text: token }],
		timestamp: Date.now(),
	};
}

export function extractPendingToolCallId(assistantMessage) {
	if (assistantMessage?.role !== "assistant" || !Array.isArray(assistantMessage.content)) return undefined;
	const call = assistantMessage.content.find((part) => part?.type === "toolCall" && typeof part.id === "string");
	return call?.id;
}

export function prefixMatchesAnchor(anchor, candidateMessages, { transcriptDigest, stableStringifyJson }) {
	if (!anchor || !Array.isArray(candidateMessages) || candidateMessages.length <= anchor.anchorLength) {
		return false;
	}
	const slice = candidateMessages.slice(0, anchor.anchorLength);
	if (
		!slice.some((msg) => msg?.role === "toolResult" && msg.prunedAt !== undefined) &&
		transcriptDigest(slice) === anchor.prefixDigest
	) {
		return true;
	}
	for (let i = 0; i < anchor.entries.length; i += 1) {
		const rec = anchor.entries[i];
		const cand = slice[i];
		if (!cand || cand.role !== rec.role) return false;
		if (cand.role === "toolResult") {
			if (cand.toolCallId !== rec.toolCallId) return false;
			if (cand.prunedAt !== undefined) return false;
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
		return false;
	}
	return true;
}

export function boundedMessageTexts(messages, maxTextBytes) {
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

export function createAnchor(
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

export function canResumeMapped(
	mappedMessages,
	lastTranscript,
	pendingToolCallId,
	{ transcriptDigest, stableStringifyJson },
) {
	if (!Array.isArray(lastTranscript) || mappedMessages.length <= lastTranscript.length) return false;
	for (let i = 0; i < lastTranscript.length; i += 1) {
		const prev = lastTranscript[i];
		const curr = mappedMessages[i];
		if (!curr || curr.role !== prev.role) return false;
		if (curr.role === "toolResult") {
			if (curr.toolCallId !== prev.toolCallId) return false;
			if (curr.prunedAt !== undefined) return false;
		}
		if (transcriptDigest([curr]) === prev.digest) continue;
		if (
			curr.role === "assistant" &&
			!hasThinkingBlock(curr) &&
			prev.noThinkingDigest &&
			computeNoThinkingDigest([curr], stableStringifyJson) === prev.noThinkingDigest
		) {
			continue;
		}
		return false;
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

export function snapshotTranscript(messages, transcriptDigest, stableStringifyJson, maxTextBytes = Infinity) {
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
