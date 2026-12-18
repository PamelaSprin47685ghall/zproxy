// `antigravity-cli` XML in-band tool-dialect provider bridge.
// Neutral XML encoding/canonicalization primitives live in ../../lib/xml-dialect.mjs.

import { AsyncLocalStorage } from "node:async_hooks";
import {
	AGY_OVERFLOW_GUARD_BUFFER_TOKENS,
	estimateAgyContextTokens,
	isAgyModel,
	isAgyNonGemini,
	isAgyOpus55,
	makeAgyContextOverflowError,
	toOmpCompactionBase,
} from "./agy-limits.mjs";
import { hasInbandToolPrompt } from "./demoter.mjs";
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

const gatewayToolPolicy = new AsyncLocalStorage();

/** OMP rebuilds ACP options; keep the gateway-only policy outside those options. */
export function withAgyGatewayToolPolicy(toolChoice, run, env = process.env, { formatOverride } = {}) {
	if (env.AGY_FIX_OFF && String(env.AGY_FIX_OFF).trim()) return gatewayToolPolicy.run(null, run);
	const configured = env.AGY_FIX_NON_GEMINI_TOOL_FORMAT?.trim().toLowerCase();
	const format = configured === "xml" || configured === "native" ? configured : undefined;
	const opusFormat = env.AGY_FIX_OPUS_55_TOOL_FORMAT?.trim().toLowerCase() === "xml" ? "xml" : "native";
	const override = formatOverride === "xml" || formatOverride === "native" ? formatOverride : undefined;
	return gatewayToolPolicy.run({ format, opusFormat, formatOverride: override, toolChoice }, run);
}

export function validateAgyGatewayToolPolicy(model, context, xmlEnabled, ProviderHttpError) {
	const policy = gatewayToolPolicy.getStore();
	const hasExplicitOverride = Boolean(policy?.formatOverride && isAgyModel(model));
	const nonGemini = isAgyNonGemini(model);
	if (!policy || (!nonGemini && !hasExplicitOverride)) return null;
	const opus55 = isAgyOpus55(model);
	const label = hasExplicitOverride
		? `AGY ${policy.formatOverride}`
		: opus55
			? "AGY Opus 5.5"
			: "AGY non-Gemini";
	const requested = hasExplicitOverride
		? policy.formatOverride
		: policy.format ?? (opus55 ? policy.opusFormat : "native");
	const format = requested === "xml" && !xmlEnabled && !hasExplicitOverride ? "native" : requested;
	const tools = context?.tools;
	if (Array.isArray(tools) && tools.length > 0) {
		const invalidRequest = (message) => {
			if (typeof ProviderHttpError === "function") return new ProviderHttpError(message, 400);
			return Object.assign(new Error(message), { status: 400 });
		};
		const system = Array.isArray(context.systemPrompt) ? context.systemPrompt.join("\n\n") : "";
		if (hasInbandToolPrompt(system)) {
			throw invalidRequest(`${label} requires either XML tool prompts or a native tools list, not both.`);
		}
		const choice = policy.toolChoice;
		// ACP does not implement tool_choice. Do not silently downgrade an
		// explicit requirement or switch formats mid-conversation.
		if (format === "native" && choice != null && choice !== "auto" && choice !== "none") {
			const hint = hasExplicitOverride
				? "use agy-xml/<model> for required or named tool_choice."
				: "use AGY_FIX_NON_GEMINI_TOOL_FORMAT=xml for the entire conversation.";
			throw invalidRequest(`${label} native tools do not support required or named tool_choice; ${hint}`);
		}
	}
	return { format, explicit: hasExplicitOverride, toolChoice: policy.toolChoice };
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
		const enabled = isEnabled(model);
		const policy = validateAgyGatewayToolPolicy(model, context, enabled, ProviderHttpError);
		if (policy?.format === "native" && Array.isArray(tools) && tools.length > 0) {
			const choice = policy.toolChoice ?? options?.toolChoice;
			const nativeContext = choice === "none" ? { ...context, tools: undefined } : context;
			checkOverflowBeforeSend(model, nativeContext.systemPrompt, nativeContext.messages, options);
			return streamAntigravityCli(model, nativeContext, options);
		}

		// Already-encoded XML (no standard tools) is owned by the caller.
		const useXmlBridge = policy?.explicit ? policy.format === "xml" : enabled;
		if (!useXmlBridge || !Array.isArray(tools) || tools.length === 0) {
			checkOverflowBeforeSend(model, context?.systemPrompt, context?.messages, options);
			return streamAntigravityCli(model, context, options);
		}

		const built = buildXmlDialectContext(context, policy?.toolChoice ?? options?.toolChoice, {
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
