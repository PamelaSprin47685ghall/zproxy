// Pure deterministic replay chunker for Antigravity CLI.
//
// Invariants:
// - Zero total-count framing (`1/3`, `part="j/K"`): Chunk 0..m bytes are a pure
//   function of the prefix alone, independent of how much history follows.
// - Zero synthetic `ACK` / `more-follows` assistant turns: intermediate chunks
//   are pushed via `prompt + retry-cancel` so all chunks land as consecutive
//   user blocks with zero garbage bytes between them.
// - No half-open toolCall at intermediate chunk boundaries: every assistant
//   message with toolCall blocks stays grouped with its following toolResult(s)
//   unless that single group exceeds `maxChunkBytes`.

import {
	PUG_REPLAY_SEMANTIC_NOTE,
	collectToolCallNameMap,
	renderPugMessages,
} from "../../lib/pug-replay.mjs";
import {
	CHECKPOINT_CLOSE,
	CHUNK_BUDGET,
	DEFAULT_CHECKPOINT_HEADER,
	MIN_CHUNK_BUDGET,
	REPLAY_SAFE_LIMIT,
	blockTextBytes,
	blocksTotalBytes,
	defaultStableStringify,
	isInputMessage,
	splitLargeBlocks,
	splitOversizedText,
	splitPromptBlocks,
} from "../../lib/replay-chunker.mjs";

export {
	CHECKPOINT_CLOSE,
	CHUNK_BUDGET,
	DEFAULT_CHECKPOINT_HEADER,
	PUG_REPLAY_SEMANTIC_NOTE,
	REPLAY_SAFE_LIMIT,
	blockTextBytes,
	blocksTotalBytes,
	defaultStableStringify,
	isInputMessage,
	splitOversizedText,
	splitPromptBlocks,
};

const BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;

function isValidImagePart(part) {
	return (
		part?.type === "image" &&
		typeof part.data === "string" &&
		part.data.length > 0 &&
		typeof part.mimeType === "string" &&
		part.mimeType.length > 0 &&
		BASE64_RE.test(part.data)
	);
}

function renderContentBlocks(content) {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	const out = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		if (part.type === "text" && typeof part.text === "string") {
			out.push({ type: "text", text: part.text });
		} else if (isValidImagePart(part)) {
			out.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
	return out;
}

function extractImageBlocks(messages) {
	const images = [];
	for (const message of messages) {
		if (!Array.isArray(message?.content)) continue;
		for (const part of message.content) {
			if (isValidImagePart(part)) {
				images.push({ type: "image", data: part.data, mimeType: part.mimeType });
			}
		}
	}
	return images;
}

export function renderDialectGroupBlocks(
	group,
	{ toolNameMap = null, isFirst = false, isLast = false } = {},
) {
	const list = Array.isArray(group) ? group : [];
	if (list.length === 0) return [];
	const rendered = renderPugMessages(list, {
		toolNameMap,
		includeHeader: isFirst,
		includeFooter: isLast,
	});
	const text = rendered.length > 0 && !isFirst ? `\n\n${rendered}` : rendered;
	const blocks = [];
	if (text.length > 0) blocks.push({ type: "text", text });
	blocks.push(...extractImageBlocks(list));
	return blocks;
}

export function renderHistoryMessageBlocks(message, _stableStringify = defaultStableStringify, options = {}) {
	return renderDialectGroupBlocks([message], {
		toolNameMap: options?.toolNameMap ?? null,
		isFirst: Boolean(options?.isFirst),
		isLast: Boolean(options?.isLast),
	});
}

/**
 * Group history messages into atomic units so an assistant message containing
 * toolCall blocks is never separated from its following toolResult messages.
 * If an uncontrolled client harness supplies a dangling toolCall with zero
 * following toolResult, keep it paired with the next message so intermediate
 * chunks never terminate right after a half-open tool call.
 */
export function groupAtomicTurns(messages) {
	const groups = [];
	let i = 0;
	while (i < messages.length) {
		const message = messages[i];
		const hasToolCall =
			message?.role === "assistant" &&
			Array.isArray(message.content) &&
			message.content.some((part) => part?.type === "toolCall");
		if (hasToolCall) {
			const group = [message];
			i += 1;
			let sawToolResult = false;
			while (i < messages.length && messages[i]?.role === "toolResult") {
				group.push(messages[i]);
				sawToolResult = true;
				i += 1;
			}
			if (!sawToolResult && i < messages.length) {
				group.push(messages[i]);
				i += 1;
			}
			groups.push(group);
		} else {
			groups.push([message]);
			i += 1;
		}
	}
	return groups;
}

/**
 * Render an array of messages matching omp's `replayPrompt` semantics (without
 * throwing on >150 KB) and pack it into deterministic chunks <= `maxChunkBytes`.
 */
export function buildReplayChunks(
	messages,
	{
		maxChunkBytes = CHUNK_BUDGET,
		safeSingleLimit = REPLAY_SAFE_LIMIT,
		leadingBytes = 0,
	} = {},
) {
	const list = Array.isArray(messages) ? messages : [];
	let split = list.length;
	while (split > 0 && isInputMessage(list[split - 1])) split -= 1;

	const history = list.slice(0, split);
	const trailing = list.slice(split);
	const hasReplay = history.length > 0;

	const units = [];
	if (hasReplay) {
		const toolNameMap = collectToolCallNameMap(history);
		const groups = groupAtomicTurns(history);
		for (let idx = 0; idx < groups.length; idx += 1) {
			const groupBlocks = renderDialectGroupBlocks(groups[idx], {
				toolNameMap,
				isFirst: idx === 0,
				isLast: false,
			});
			if (groupBlocks.length > 0) units.push(groupBlocks);
		}
		// Keep semantic note in its own trailing unit so prefix chunks remain
		// byte-identical regardless of how many turns follow.
		units.push([{ type: "text", text: `\n\n${PUG_REPLAY_SEMANTIC_NOTE}` }]);
	}
	for (const message of trailing) {
		const blocks = renderContentBlocks(message.content);
		if (blocks.length > 0) units.push(blocks);
	}

	const allBlocks = units.flat();
	const rawBytes = blocksTotalBytes(allBlocks);
	if (leadingBytes + rawBytes <= safeSingleLimit) {
		return {
			chunked: false,
			hasReplay,
			prefixChunks: [],
			finalBlocks: allBlocks,
			totalBytes: rawBytes,
		};
	}

	const chunkBudget = Math.max(MIN_CHUNK_BUDGET, maxChunkBytes);
	const firstBudget = Math.max(MIN_CHUNK_BUDGET, chunkBudget - leadingBytes);
	const chunks = [];
	let current = [];
	let currentBytes = 0;

	const budgetForCurrent = () => (chunks.length === 0 ? firstBudget : chunkBudget);
	const flush = () => {
		if (current.length > 0) {
			chunks.push(current);
			current = [];
			currentBytes = 0;
		}
	};

	for (const unit of units) {
		const budget = budgetForCurrent();
		const unitBytes = blocksTotalBytes(unit);
		if (unitBytes <= budget) {
			if (currentBytes + unitBytes > budget && current.length > 0) {
				flush();
			}
			// Re-check against new chunk's budget in case chunk 0 had tighter firstBudget.
			const activeBudget = budgetForCurrent();
			if (unitBytes <= activeBudget) {
				current.push(...unit);
				currentBytes += unitBytes;
				continue;
			}
		}

		// Single unit exceeds active chunk budget: split only its oversized text blocks.
		const safePieces = splitLargeBlocks(unit, Math.max(MIN_CHUNK_BUDGET, chunkBudget - 1024));
		for (const block of safePieces) {
			const activeBudget = budgetForCurrent();
			const bytes = blockTextBytes(block);
			if (bytes > activeBudget && block.type === "text") {
				for (const piece of splitOversizedText(block.text, activeBudget)) {
					const pieceBlock = { type: "text", text: piece };
					const pieceBytes = blockTextBytes(pieceBlock);
					if (currentBytes + pieceBytes > budgetForCurrent() && current.length > 0) flush();
					current.push(pieceBlock);
					currentBytes += pieceBytes;
				}
				continue;
			}
			if (currentBytes + bytes > activeBudget && current.length > 0) {
				flush();
			}
			current.push(block);
			currentBytes += bytes;
		}
	}
	flush();

	if (chunks.length <= 1) {
		return {
			chunked: false,
			hasReplay,
			prefixChunks: [],
			finalBlocks: chunks[0] ?? [],
			totalBytes: rawBytes,
		};
	}

	return {
		chunked: true,
		hasReplay,
		prefixChunks: chunks.slice(0, -1),
		finalBlocks: chunks[chunks.length - 1],
		totalBytes: rawBytes,
	};
}

// `splitPromptBlocks` is re-exported from `../../lib/replay-chunker.mjs`.
