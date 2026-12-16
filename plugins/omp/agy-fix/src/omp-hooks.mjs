// Reversible runtime hooks into OMP CLI / gateway surfaces for agy-fix:
// 1. AsyncLocalStorage-scoped native/XML tool defaults for AGY models.
// 2. Direct `streamSimple` XML provider bridge for standard OpenAI/Anthropic clients.
// 3. Compaction model threshold coordination with agy's server-resolved `max_token_limit`.
// 4. `ExtensionRunner.emitBeforeAgentStart` system-prompt delta capture.

import { AsyncLocalStorage } from "node:async_hooks";
import { isAgyModel, isAgyNonGemini } from "./agy-limits.mjs";
import { isXmlDialectDefaultEnabled } from "./checkpoint-verifier.mjs";
import { createAntigravityXmlProviderStream, isAgyOverflowGuardEnabled } from "./xml-bridge.mjs";

export function installOmpHooks({
	Agent,
	SessionTools,
	ExtensionRunner,
	cfgToolsFormat,
	cfgCompactionModelThresholds,
	setProviderHooks,
	getProviderHooks,
	streamAntigravityCli,
	renderInbandToolPrompt,
	encodeInbandToolHistory,
	wrapInbandToolStream,
	ProviderHttpError = null,
	filterSystem = null,
	resolveObservedUsage = null,
	env = process.env,
	limitTracker,
	systemPromptRegistry,
	xmlBridgeMeta,
}) {
	const activeDialectModelStorage = new AsyncLocalStorage();
	const restoredCallbacks = [];

	function patchMethod(target, key, wrapperFactory) {
		if (!target || typeof target[key] !== "function") return;
		const hasOwn = Object.prototype.hasOwnProperty.call(target, key);
		const origDesc = hasOwn ? Object.getOwnPropertyDescriptor(target, key) : null;
		const orig = target[key];
		target[key] = wrapperFactory(orig);
		restoredCallbacks.push(() => {
			if (hasOwn && origDesc) {
				Object.defineProperty(target, key, origDesc);
			} else if (!hasOwn) {
				delete target[key];
			} else {
				target[key] = orig;
			}
		});
	}

	// 1. In-process omp CLI: default `tools.format="auto"` by AGY model family
	//    via AsyncLocalStorage (zero cross-agent leak).
	if (typeof Agent === "function" && Agent.prototype && cfgToolsFormat && typeof cfgToolsFormat.get === "function") {
		patchMethod(Agent.prototype, "prompt", (orig) => function patchedAgentPrompt(...args) {
			return activeDialectModelStorage.run(
				{ getModel: () => this.state?.model, getTools: () => this.state?.tools },
				() => orig.apply(this, args),
			);
		});
		patchMethod(Agent.prototype, "continue", (orig) => function patchedAgentContinue(...args) {
			return activeDialectModelStorage.run(
				{ getModel: () => this.state?.model, getTools: () => this.state?.tools },
				() => orig.apply(this, args),
			);
		});
		patchMethod(
			Agent.prototype,
			"buildSideRequestContext",
			(orig) => function patchedBuildSideRequestContext(...args) {
				return activeDialectModelStorage.run(
					{ getModel: () => this.state?.model, getTools: () => this.state?.tools },
					() => orig.apply(this, args),
				);
			},
		);
		patchMethod(
			Agent.prototype,
			"prunesToolDescriptions",
			(orig) => function patchedPrunesToolDescriptions(model) {
				return activeDialectModelStorage.run(
					{ getModel: () => model ?? this.state?.model, getTools: () => this.state?.tools },
					() => orig.call(this, model),
				);
			},
		);
		patchMethod(Agent.prototype, "normalizedTools", (orig) => function patchedNormalizedTools() {
			return activeDialectModelStorage.run(
				{ getModel: () => this.state?.model, getTools: () => this.state?.tools },
				() => orig.call(this),
			);
		});
		if (typeof SessionTools === "function" && SessionTools.prototype) {
			patchMethod(
				SessionTools.prototype,
				"refreshBaseSystemPrompt",
				(orig) => function patchedRefreshBaseSystemPrompt(...args) {
					return activeDialectModelStorage.run(null, () => orig.apply(this, args));
				},
			);
		}
		patchMethod(cfgToolsFormat, "get", (orig) => function patchedToolsFormatGet(scope) {
			const raw = orig.call(this, scope);
			if (raw !== "auto") return raw;
			if (!isXmlDialectDefaultEnabled(env)) return raw;
			const store = activeDialectModelStorage.getStore();
			const activeModel = typeof store?.getModel === "function" ? store.getModel() : null;
			if (isAgyNonGemini(activeModel)) return "native";
			return isAgyModel(activeModel) ? "xml" : raw;
		});
	}

	// 2. zproxy / direct `streamSimple` bridge for standard OpenAI/Anthropic `tools[]`.
	let xmlProviderBridgeInstalled = false;
	if (
		typeof setProviderHooks === "function" &&
		typeof streamAntigravityCli === "function" &&
		typeof renderInbandToolPrompt === "function" &&
		typeof encodeInbandToolHistory === "function" &&
		typeof wrapInbandToolStream === "function"
	) {
		const prevHooks = typeof getProviderHooks === "function" ? getProviderHooks("antigravity-cli") : undefined;
		const baseStream = prevHooks?.stream ?? streamAntigravityCli;
		const xmlStream = createAntigravityXmlProviderStream({
			streamAntigravityCli: baseStream,
			renderInbandToolPrompt,
			encodeInbandToolHistory,
			wrapInbandToolStream,
			// OMP's Agent already owns tool formatting and parsing. In particular,
			// a native non-Gemini AGY CLI turn must not be recoded by the
			// stateless gateway bridge. A direct gateway turn has no Agent scope.
			isEnabled: (model) =>
				isXmlDialectDefaultEnabled(env) &&
				!(isAgyNonGemini(model) && isAgyNonGemini(activeDialectModelStorage.getStore()?.getModel?.())),
			isOverflowGuardEnabled: () => isAgyOverflowGuardEnabled(env),
			resolveAgyLimit: (provider, modelId) => limitTracker?.getLimit?.(provider, modelId),
			resolveObservedUsage,
			filterSystem,
			ProviderHttpError,
			xmlBridgeMeta,
		});
		setProviderHooks("antigravity-cli", { ...prevHooks, stream: xmlStream });
		xmlProviderBridgeInstalled = true;
		restoredCallbacks.push(() => {
			setProviderHooks("antigravity-cli", prevHooks);
		});
	}

	// 3. Coordinate omp compaction thresholds with agy's exact `max_token_limit`.
	if (cfgCompactionModelThresholds && typeof cfgCompactionModelThresholds.get === "function") {
		let suppressedThresholdKey = null;
		patchMethod(cfgCompactionModelThresholds, "get", (orig) => function patchedThresholdsGet(scope) {
			const suppressed = suppressedThresholdKey;
			suppressedThresholdKey = null;
			const configured = orig.call(this, scope);
			return limitTracker.mergeThresholds(configured, suppressed);
		});
		if (typeof cfgCompactionModelThresholds.setEntry === "function") {
			patchMethod(
				cfgCompactionModelThresholds,
				"setEntry",
				(orig) => function patchedThresholdsSetEntry(scope, key, value) {
					const res = orig.call(this, scope, key, value);
					if (value === undefined && typeof key === "string") {
						suppressedThresholdKey = key;
						queueMicrotask(() => {
							if (suppressedThresholdKey === key) suppressedThresholdKey = null;
						});
					}
					return res;
				},
			);
		}
	}

	// 4. Track exact plugin modifications relative to omp's raw base systemPrompt.
	if (
		typeof ExtensionRunner === "function" &&
		typeof ExtensionRunner.prototype?.emitBeforeAgentStart === "function"
	) {
		patchMethod(
			ExtensionRunner.prototype,
			"emitBeforeAgentStart",
			(orig) => async function patchedEmitBeforeAgentStart(prompt, images, systemPrompt, reason) {
				const baseSnapshot = Array.isArray(systemPrompt)
					? systemPrompt.slice()
					: typeof systemPrompt === "string"
						? [systemPrompt]
						: [];
				const result = await orig.call(this, prompt, images, systemPrompt, reason);
				const finalPrompt = result?.systemPrompt !== undefined ? result.systemPrompt : baseSnapshot;
				try {
					systemPromptRegistry.record(baseSnapshot, finalPrompt);
				} catch {
					// Best-effort tracking; never interrupt agent startup.
				}
				return result;
			},
		);
	}

	return {
		xmlProviderBridgeInstalled,
		getActiveTools() {
			const store = activeDialectModelStorage.getStore();
			return typeof store?.getTools === "function" ? store.getTools() : null;
		},
		restore() {
			for (let i = restoredCallbacks.length - 1; i >= 0; i -= 1) {
				try {
					restoredCallbacks[i]();
				} catch {
					// Ignore restore failure.
				}
			}
			restoredCallbacks.length = 0;
		},
	};
}
