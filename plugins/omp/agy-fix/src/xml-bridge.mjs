// `antigravity-cli` XML in-band tool-dialect provider bridge.
// Neutral XML encoding/canonicalization primitives live in ../../lib/xml-dialect.mjs.

import { isAgyModel } from "./agy-limits.mjs";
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
