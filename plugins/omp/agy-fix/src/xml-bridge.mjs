// Shared XML in-band tool-dialect codec & `antigravity-cli` provider bridge.
//
// Single source of truth shared by:
//   1. `zproxy` `remote-gemini-web.mjs` (downstream standard OpenAI tools -> XML
//      request encoding + OpenAI-wire-faithful canonical assistant reply).
//   2. `agy-fix` `antigravity-cli` provider hook (`setProviderHooks`): downstream
//      standard OpenAI/Anthropic `tools[]` -> `PI_DIALECT=xml` upstream to `agy`
//      -> `wrapInbandToolStream` back to standard `toolCall` events for callers,
//      with Turn N -> Turn N+1 canonicalization so live resume / Tier 1A / 1B
//      and KV cache stay 100% hot across tool calls.

import { isAgyModel } from "./agy-limits.mjs";

const MAX_CANONICAL_ENTRIES = 64;

function messageBytes(message) {
	if (!message) return 0;
	if (typeof message.content === "string") return Buffer.byteLength(message.content, "utf8");
	if (!Array.isArray(message.content)) return 0;
	let total = 0;
	for (const part of message.content) {
		if (!part || typeof part !== "object") continue;
		if (part.type === "text" && typeof part.text === "string") total += Buffer.byteLength(part.text, "utf8");
		else if (part.type === "thinking" && typeof part.thinking === "string")
			total += Buffer.byteLength(part.thinking, "utf8");
	}
	return total;
}

/**
 * Resolve `tools` + `toolChoice` into `{ allTools, activeTools, turnDirective }`.
 * Per-turn constraints (`"required"` / named tool) stay out of the stable system
 * prefix so multi-turn prefix hashing and prompt caches remain invariant across
 * turns with changing `tool_choice`.
 */
export function resolveXmlToolChoice(tools, toolChoice) {
	const allTools = Array.isArray(tools) ? tools : [];
	const activeTools = toolChoice === "none" ? [] : allTools;
	const chosenName =
		typeof toolChoice === "object" && toolChoice !== null
			? toolChoice.name ?? toolChoice.function?.name
			: undefined;

	if (typeof chosenName === "string" && chosenName) {
		if (!activeTools.some((tool) => tool.name === chosenName)) {
			throw new Error(`Requested tool_choice "${chosenName}" is not listed in tools.`);
		}
	}

	let turnDirective = "";
	if (activeTools.length > 0) {
		if (toolChoice === "required") {
			turnDirective = "You MUST call at least one available tool in this turn using the <invoke> syntax above.";
		} else if (typeof chosenName === "string" && chosenName) {
			turnDirective = `You MUST call the "${chosenName}" tool in this turn using the <invoke> syntax above.`;
		}
	}

	return { allTools, activeTools, turnDirective };
}

/**
 * Encode a standard omp `Context` (`{ systemPrompt, messages, tools }`) +
 * optional `toolChoice` into OMP's official XML tool dialect.
 */
export function buildXmlDialectContext(
	context,
	toolChoice,
	{ renderInbandToolPrompt, encodeInbandToolHistory },
) {
	const { allTools, activeTools, turnDirective } = resolveXmlToolChoice(context?.tools, toolChoice);
	const systemPrompt = [...(context?.systemPrompt ?? [])];
	if (activeTools.length > 0) {
		systemPrompt.push(renderInbandToolPrompt(activeTools, "xml"));
	}
	const messages = encodeInbandToolHistory(context?.messages ?? [], "xml", allTools);
	return {
		systemPrompt,
		messages,
		allTools,
		activeTools,
		turnDirective,
		useXmlDecode: activeTools.length > 0,
	};
}

/**
 * Compute the canonical XML-encoded assistant message that `encodeInbandToolHistory`
 * will produce on Turn N+1 after a downstream OpenAI/Anthropic standard-tool
 * client echoes parsed `tool_calls` back.
 *
 * Mirrors OpenAI wire encoding (`encodeResponse`/`encodeStream`), which joins
 * all visible text segments with `""` before replay.
 */
export function canonicalizeXmlAssistantMessage(
	rawAssistantMessage,
	activeTools,
	allTools,
	{ parseInbandToolMessage, encodeInbandToolHistory, requireToolCall = false },
) {
	if (
		!rawAssistantMessage ||
		rawAssistantMessage.role !== "assistant" ||
		typeof parseInbandToolMessage !== "function" ||
		typeof encodeInbandToolHistory !== "function"
	) {
		return null;
	}
	const decodeTools = Array.isArray(activeTools) ? activeTools : [];
	const encodeTools = Array.isArray(allTools) ? allTools : decodeTools;
	try {
		const parsed = parseInbandToolMessage(rawAssistantMessage, "xml", decodeTools);
		const toolCalls = Array.isArray(parsed?.content)
			? parsed.content.filter((block) => block?.type === "toolCall")
			: [];
		if (requireToolCall && toolCalls.length === 0) return null;
		const mergedText = Array.isArray(parsed?.content)
			? parsed.content
					.filter((block) => block?.type === "text" && typeof block.text === "string")
					.map((block) => block.text)
					.join("")
			: "";
		const normalized = {
			...parsed,
			content: [
				...(mergedText.length > 0 ? [{ type: "text", text: mergedText }] : []),
				...toolCalls,
			],
		};
		const encoded = encodeInbandToolHistory([normalized], "xml", encodeTools);
		return encoded?.[0] ?? null;
	} catch {
		return null;
	}
}

/**
 * Bounded per-host LRU cache mapping canonical XML assistant message single-item
 * digests -> exact raw `agy` assistant messages (so Turn N+1 rehydrates back to
 * `agy`'s verbatim text before `planTurn` / live resume).
 */
export function createCanonicalAssistantMap({ maxEntries = MAX_CANONICAL_ENTRIES, maxBytes = 2 * 1024 * 1024 } = {}) {
	const map = new Map();
	let totalBytes = 0;
	const byteCap = Math.max(0, Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 2 * 1024 * 1024);

	function evictOldest() {
		const oldestKey = map.keys().next().value;
		if (oldestKey === undefined) return false;
		const entry = map.get(oldestKey);
		map.delete(oldestKey);
		if (entry) totalBytes = Math.max(0, totalBytes - entry.bytes);
		return true;
	}

	return {
		remember(canonicalDigest, rawMessage) {
			if (typeof canonicalDigest !== "string" || !canonicalDigest || !rawMessage || byteCap === 0) return false;
			const bytes = messageBytes(rawMessage);
			if (bytes > byteCap) return false;
			const existing = map.get(canonicalDigest);
			if (existing) {
				totalBytes = Math.max(0, totalBytes - existing.bytes);
				map.delete(canonicalDigest);
			}
			map.set(canonicalDigest, { raw: rawMessage, bytes });
			totalBytes += bytes;
			while (map.size > maxEntries || totalBytes > byteCap) {
				if (!evictOldest()) break;
			}
			return true;
		},

		rehydrateMessages(messages, transcriptDigest) {
			if (map.size === 0 || !Array.isArray(messages) || messages.length === 0) return messages;
			let changed = false;
			const out = messages.map((msg) => {
				if (msg?.role !== "assistant") return msg;
				const hit = map.get(transcriptDigest([msg]));
				if (!hit) return msg;
				changed = true;
				return hit.raw;
			});
			return changed ? out : messages;
		},

		clear() {
			map.clear();
			totalBytes = 0;
		},

		size() {
			return map.size;
		},
	};
}

/**
 * Build a `ProviderHooks.stream` adapter for `antigravity-cli` that translates
 * standard downstream `tools[]` into `PI_DIALECT=xml` upstream to `agy`, and
 * parses `<invoke>` responses back into standard `toolCall` stream events.
 *
 * If the caller already ran an owned dialect (`context.tools` is empty/absent),
 * delegates untouched to `streamAntigravityCli` with zero double-encoding.
 */
export function createAntigravityXmlProviderStream({
	streamAntigravityCli,
	renderInbandToolPrompt,
	encodeInbandToolHistory,
	wrapInbandToolStream,
	isEnabled,
	xmlBridgeMeta,
}) {
	return function antigravityXmlStream(model, context, options) {
		const tools = context?.tools;
		if (!isAgyModel(model) || !isEnabled() || !Array.isArray(tools) || tools.length === 0) {
			return streamAntigravityCli(model, context, options);
		}

		const built = buildXmlDialectContext(context, options?.toolChoice, {
			renderInbandToolPrompt,
			encodeInbandToolHistory,
		});
		// Keep per-turn `turnDirective` OUT of `xmlContext.messages` so Turn N+1
		// message indices and `#ledger` stay 100% aligned when `toolChoice` changes
		// between turns; `transport.mjs` appends it only to this turn's ACP prompt.
		const xmlContext = {
			...context,
			systemPrompt: built.systemPrompt,
			messages: built.messages,
			tools: undefined,
		};
		xmlBridgeMeta?.set?.(xmlContext, {
			activeTools: built.activeTools,
			allTools: built.allTools,
			turnDirective: built.turnDirective,
		});

		const fabricAbort = new AbortController();
		const wireSignal = options?.signal
			? AbortSignal.any([options.signal, fabricAbort.signal])
			: fabricAbort.signal;
		const wireOptions = {
			...options,
			signal: wireSignal,
			toolChoice: undefined,
		};

		const rawStream = streamAntigravityCli(model, xmlContext, wireOptions);
		if (!built.useXmlDecode) return rawStream;
		return wrapInbandToolStream(rawStream, built.activeTools, "xml", () => fabricAbort.abort(), true);
	};
}
