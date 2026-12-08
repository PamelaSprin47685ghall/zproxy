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

export const REPLAY_SAFE_LIMIT = 140_000;
export const CHUNK_BUDGET = 135_000;
const MIN_CHUNK_BUDGET = 8_192;

export const DEFAULT_CHECKPOINT_HEADER = `<conversation-checkpoint>
The following labelled messages replay the earlier conversation, including its images and tool results. They are history, not requests to repeat completed tool calls. Continue from the new input after this checkpoint.
`;

export const CHECKPOINT_CLOSE = "</conversation-checkpoint>";

export function defaultStableStringify(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => defaultStableStringify(item)).join(",")}]`;
	const keys = Object.keys(value).sort();
	const pairs = [];
	for (const key of keys) {
		const entry = value[key];
		if (entry === undefined) continue;
		pairs.push(`${JSON.stringify(key)}:${defaultStableStringify(entry)}`);
	}
	return `{${pairs.join(",")}}`;
}

export function isInputMessage(message) {
	return message?.role === "user" || message?.role === "developer";
}

export function blockTextBytes(block) {
	if (!block || block.type !== "text" || typeof block.text !== "string") return 0;
	return Buffer.byteLength(block.text, "utf8") + 2;
}

export function blocksTotalBytes(blocks) {
	let total = 0;
	if (!Array.isArray(blocks)) return 0;
	for (const block of blocks) total += blockTextBytes(block);
	return total;
}

/**
 * Split a UTF-8 string into pieces each fitting within `maxBytes` (including the
 * +2 framing byte budget used by omp's `replayPrompt`), never splitting inside
 * a UTF-16 surrogate pair and preferring newline boundaries when available.
 */
export function splitOversizedText(text, maxBytes) {
	const limit = Math.max(256, maxBytes);
	if (Buffer.byteLength(text, "utf8") + 2 <= limit) return [text];

	const pieces = [];
	let start = 0;
	const len = text.length;
	while (start < len) {
		if (Buffer.byteLength(text.slice(start), "utf8") + 2 <= limit) {
			pieces.push(text.slice(start));
			break;
		}
		// Binary search the largest UTF-16 index `end` whose UTF-8 byte length + 2 <= limit.
		let low = start + 1;
		let high = Math.min(len, start + limit);
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (Buffer.byteLength(text.slice(start, mid), "utf8") + 2 <= limit) {
				low = mid;
			} else {
				high = mid - 1;
			}
		}
		let end = low;
		// Avoid splitting a UTF-16 surrogate pair.
		if (end > start + 1 && end < len) {
			const prevCode = text.charCodeAt(end - 1);
			if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
				end -= 1;
			}
		}
		// Prefer a newline near the end of the slice (last 20%) for cleaner boundaries.
		const nlFloor = start + Math.floor((end - start) * 0.8);
		const nlPos = text.lastIndexOf("\n", end - 1);
		if (nlPos >= nlFloor) {
			end = nlPos + 1;
		}
		if (end <= start) end = Math.min(len, start + 1);
		pieces.push(text.slice(start, end));
		start = end;
	}
	return pieces;
}

function splitLargeBlocks(blocks, maxBytes) {
	const out = [];
	for (const block of blocks) {
		if (!block || block.type !== "text" || blockTextBytes(block) <= maxBytes) {
			out.push(block);
			continue;
		}
		for (const piece of splitOversizedText(block.text, maxBytes)) {
			out.push({ type: "text", text: piece });
		}
	}
	return out;
}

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

export function renderHistoryMessageBlocks(message, stableStringify = defaultStableStringify) {
	const tag = message.role === "toolResult" ? "tool_result" : message.role;
	const attrs =
		message.role === "toolResult"
			? ` id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)} error=${message.isError}`
			: "";
	const blocks = [{ type: "text", text: `<${tag}${attrs}>` }];
	if (typeof message.content === "string") {
		blocks.push({ type: "text", text: message.content });
	} else if (Array.isArray(message.content)) {
		for (const part of message.content) {
			if (!part || typeof part !== "object") continue;
			switch (part.type) {
				case "text":
					if (typeof part.text === "string") blocks.push({ type: "text", text: part.text });
					break;
				case "image":
					if (isValidImagePart(part)) blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
					break;
				case "thinking":
					if (typeof part.thinking === "string") blocks.push({ type: "text", text: `<thinking>${part.thinking}</thinking>` });
					break;
				case "toolCall":
					blocks.push({
						type: "text",
						text: `<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${stableStringify(part.arguments)}</tool_call>`,
					});
					break;
			}
		}
	}
	blocks.push({ type: "text", text: `</${tag}>` });
	return blocks;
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
		headerText = DEFAULT_CHECKPOINT_HEADER,
		stableStringify = defaultStableStringify,
	} = {},
) {
	const list = Array.isArray(messages) ? messages : [];
	let split = list.length;
	while (split > 0 && isInputMessage(list[split - 1])) split -= 1;

	const history = list.slice(0, split);
	const trailing = list.slice(split);

	const units = [];
	if (history.length > 0) {
		const headerBlock = { type: "text", text: headerText };
		const groups = groupAtomicTurns(history);
		for (let idx = 0; idx < groups.length; idx += 1) {
			const groupBlocks = groups[idx].flatMap((msg) => renderHistoryMessageBlocks(msg, stableStringify));
			units.push(idx === 0 ? [headerBlock, ...groupBlocks] : groupBlocks);
		}
		units.push([{ type: "text", text: CHECKPOINT_CLOSE }]);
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
			prefixChunks: [],
			finalBlocks: chunks[0] ?? [],
			totalBytes: rawBytes,
		};
	}

	return {
		chunked: true,
		prefixChunks: chunks.slice(0, -1),
		finalBlocks: chunks[chunks.length - 1],
		totalBytes: rawBytes,
	};
}

/**
 * Split an arbitrary array of ACP ContentBlocks into chunks <= `maxChunkBytes`
 * (used as a safety net when a non-replay prompt + demoted system prompt
 * exceeds `REPLAY_SAFE_LIMIT`).
 */
export function splitPromptBlocks(blocks, maxChunkBytes = CHUNK_BUDGET) {
	const list = Array.isArray(blocks) ? blocks : [];
	const budget = Math.max(MIN_CHUNK_BUDGET, maxChunkBytes);
	const totalBytes = blocksTotalBytes(list);
	if (totalBytes <= budget) {
		return { chunked: false, prefixChunks: [], finalBlocks: list, totalBytes };
	}

	const chunks = [];
	let current = [];
	let currentBytes = 0;

	const flush = () => {
		if (current.length > 0) {
			chunks.push(current);
			current = [];
			currentBytes = 0;
		}
	};

	for (const block of splitLargeBlocks(list, budget)) {
		const bytes = blockTextBytes(block);
		if (currentBytes + bytes > budget && current.length > 0) {
			flush();
		}
		current.push(block);
		currentBytes += bytes;
	}
	flush();

	if (chunks.length <= 1) {
		return { chunked: false, prefixChunks: [], finalBlocks: chunks[0] ?? [], totalBytes };
	}
	return {
		chunked: true,
		prefixChunks: chunks.slice(0, -1),
		finalBlocks: chunks[chunks.length - 1],
		totalBytes,
	};
}
