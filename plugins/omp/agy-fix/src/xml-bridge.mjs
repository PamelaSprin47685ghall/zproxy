// `antigravity-cli` XML in-band tool-dialect provider bridge.
// Neutral XML encoding/canonicalization primitives live in ../../lib/xml-dialect.mjs.

import {
	AGY_OVERFLOW_GUARD_BUFFER_TOKENS,
	estimateAgyContextTokens,
	isAgyModel,
	makeAgyContextOverflowError,
	toOmpCompactionBase,
} from "./agy-limits.mjs";
import {
	buildXmlDialectContext,
	canonicalizeXmlAssistantMessage,
	canonicalizeXmlAssistantVariants,
	createCanonicalAssistantMap,
	extractInbandToolsFromSystem,
	normalizeInbandToolStream,
	resolveXmlToolChoice,
} from "../../lib/xml-dialect.mjs";

export {
	buildXmlDialectContext,
	canonicalizeXmlAssistantMessage,
	canonicalizeXmlAssistantVariants,
	createCanonicalAssistantMap,
	extractInbandToolsFromSystem,
	normalizeInbandToolStream,
	resolveXmlToolChoice,
};

export function isAgyOverflowGuardEnabled(env = process.env) {
	const raw = env?.AGY_FIX_OVERFLOW_GUARD;
	if (typeof raw !== "string") return true;
	const norm = raw.trim().toLowerCase();
	return norm !== "0" && norm !== "false" && norm !== "off";
}

/**
 * Build a `ProviderHooks.stream` adapter for `antigravity-cli` that:
 *   1. Synchronously rejects requests projected to cross `agy`'s internal
 *      `max_token_limit` compaction wall with HTTP 400 `context_length_exceeded`
 *      (BEFORE `auth-gateway` emits SSE 200 headers), so downstream clients
 *      trigger overflow compaction — or `lazy-router` fails over to a larger
 *      channel (e.g. 1M `kuaipao` on `lazy/sonnet`) — instead of letting `agy`
 *      run its low-quality `step_type = 23` compaction.
 *   2. Translates standard downstream `tools[]` into `PI_DIALECT=xml` upstream
 *      to `agy` and parses `<invoke>` responses back into standard `toolCall`
 *      stream events with wire-valid JSON `toolcall_delta`s.
 */
export function createAntigravityXmlProviderStream({
	streamAntigravityCli,
	renderInbandToolPrompt,
	encodeInbandToolHistory,
	wrapInbandToolStream,
	isEnabled,
	isOverflowGuardEnabled = () => true,
	resolveAgyLimit = null,
	resolveObservedUsage = null,
	filterSystem = null,
	ProviderHttpError = null,
	xmlBridgeMeta,
}) {
	function checkOverflowBeforeSend(model, wireSystemPrompt, wireMessages, options) {
		if (!isOverflowGuardEnabled() || typeof resolveAgyLimit !== "function") return;
		const agyLimit = resolveAgyLimit(model.provider, model.id);
		if (typeof agyLimit !== "number" || !Number.isSafeInteger(agyLimit) || agyLimit <= 0) return;

		const rawSystem = Array.isArray(wireSystemPrompt) ? wireSystemPrompt.join("\n\n") : "";
		const effectiveSystem = typeof filterSystem === "function" ? filterSystem(rawSystem) ?? "" : rawSystem;
		const observed =
			typeof resolveObservedUsage === "function" ? resolveObservedUsage(options?.sessionId, wireMessages) : null;
		const projectedTokens = estimateAgyContextTokens({
			systemText: effectiveSystem,
			messages: wireMessages,
			observedBaseTokens: observed?.usedTokens ?? 0,
			observedMessageCount: observed?.messageCount ?? 0,
		});
		const hardCeiling = agyLimit - AGY_OVERFLOW_GUARD_BUFFER_TOKENS;
		if (projectedTokens >= hardCeiling) {
			throw makeAgyContextOverflowError({
				effectiveLimit: toOmpCompactionBase(agyLimit) ?? agyLimit,
				projectedTokens,
				agyLimit,
				ProviderHttpError,
			});
		}
	}

	return function antigravityXmlStream(model, context, options) {
		if (!isAgyModel(model)) {
			return streamAntigravityCli(model, context, options);
		}

		const tools = context?.tools;
		if (!isEnabled() || !Array.isArray(tools) || tools.length === 0) {
			checkOverflowBeforeSend(model, context?.systemPrompt, context?.messages, options);
			return streamAntigravityCli(model, context, options);
		}

		const built = buildXmlDialectContext(context, options?.toolChoice, {
			renderInbandToolPrompt,
			encodeInbandToolHistory,
		});
		checkOverflowBeforeSend(model, built.systemPrompt, built.messages, options);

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
		return normalizeInbandToolStream(
			wrapInbandToolStream(rawStream, built.activeTools, "xml", () => fabricAbort.abort(), true),
		);
	};
}
