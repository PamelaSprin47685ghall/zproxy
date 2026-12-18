// Standalone omp extension entry point for `agy-fix`.
//
// Eagerly activates at omp startup (never deferred until first user turn) and
// installs the fail-open Antigravity CLI fix patch in-process:
//   - System-prompt demotion (replaces external agy-shim)
//   - Dense #park + end_turn checkpoints (read-only via omp's conversation-store)
//   - Official public ACP `session/fork` for current-tip recovery (Esc / QA / shake)
//   - Zero-garbage `prompt + tight retry-cancel` chunked ingestion for >150 KB prefixes

import * as fs from "node:fs";
import { installAgyFixPatch } from "./patch.mjs";
import { isXmlDialectDefaultEnabled } from "./checkpoint-verifier.mjs";
import { validateAgyGatewayToolPolicy } from "./xml-bridge.mjs";

export { withAgyGatewayToolPolicy } from "./xml-bridge.mjs";

export function validateAgyGatewayToolTurn(model, context) {
	return validateAgyGatewayToolPolicy(model, context, isXmlDialectDefaultEnabled());
}

const ACTIVATION_SLOT = Symbol.for("agy-fix.extension-activated.v1");

function createLogger(env = process.env) {
	const logPath = env?.AGY_FIX_LOG || env?.AGY_SHIM_LOG;
	if (!logPath) return null;
	return (line) => {
		try {
			fs.appendFileSync(logPath, `${new Date().toISOString()} [agy-fix] ${line}\n`);
		} catch {
			// Best-effort diagnostics.
		}
	};
}

export default async function activate(pi, options = {}) {
	// Register a no-op message renderer so omp's startup-deferral treats this
	// extension as eager and loads it before any Antigravity CLI request runs.
	try {
		pi?.registerMessageRenderer?.("agy-fix/noop", () => undefined);
	} catch {
		// Ignore if host API omits registerMessageRenderer.
	}

	if (process.env.AGY_FIX_OFF && String(process.env.AGY_FIX_OFF).trim() !== "") {
		return;
	}
	if (globalThis[ACTIVATION_SLOT]) {
		return;
	}

	const log = createLogger(process.env);
	try {
		const [
			hostMod,
			stepWriterMod,
			storeMod,
			reconcileMod,
			binaryMod,
			credsMod,
			mcpMod,
			acpMod,
			utilsMod,
			errorClassesMod,
			extensionRunnerMod,
			agentCoreMod,
			contextSettingsMod,
			sessionToolsMod,
			providerHooksMod,
			registerBuiltinsMod,
			dialectMod,
		] = await Promise.all([
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/host"),
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer"),
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store"),
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile"),
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/binary"),
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/credentials"),
			import("@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge"),
			import("@oh-my-pi/pi-utils/acp"),
			import("@oh-my-pi/pi-utils"),
			import("@oh-my-pi/pi-ai/error/classes").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/extensibility/extensions/runner").catch(() => ({})),
			import("@oh-my-pi/pi-agent-core").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/session/context-settings").catch(() => ({})),
			import("@oh-my-pi/pi-coding-agent/session/session-tools").catch(() => ({})),
			import("@oh-my-pi/pi-ai/provider-hooks").catch(() => ({})),
			import("@oh-my-pi/pi-ai/providers/register-builtins").catch(() => ({})),
			import("@oh-my-pi/pi-ai/dialect").catch(() => ({})),
		]);

		const handle = installAgyFixPatch(
			{
				AgyHost: hostMod.AgyHost,
				StepWriter: stepWriterMod.StepWriter,
				ExtensionRunner: extensionRunnerMod.ExtensionRunner,
				Agent: agentCoreMod.Agent,
				SessionTools: sessionToolsMod.SessionTools,
				cfgToolsFormat: contextSettingsMod.cfgToolsFormat,
				cfgCompactionModelThresholds: contextSettingsMod.cfgCompactionModelThresholds,
				setProviderHooks: providerHooksMod.setProviderHooks,
				getProviderHooks: providerHooksMod.getProviderHooks,
				streamAntigravityCli: registerBuiltinsMod.streamAntigravityCli,
				getDialectDefinition: dialectMod.getDialectDefinition,
				renderInbandToolPrompt: dialectMod.renderInbandToolPrompt,
				encodeInbandToolHistory: dialectMod.encodeInbandToolHistory,
				parseInbandToolMessage: dialectMod.parseInbandToolMessage,
				wrapInbandToolStream: dialectMod.wrapInbandToolStream,
				readConversationCheckpoint: storeMod.readConversationCheckpoint,
				conversationStorePath: storeMod.conversationStorePath,
				planTurn: reconcileMod.planTurn,
				transcriptDigest: reconcileMod.transcriptDigest,
				agyGeminiDir: binaryMod.agyGeminiDir,
				resolveAgyBinary: binaryMod.resolveAgyBinary,
				ensureAgyInstalled: binaryMod.ensureAgyInstalled,
				agyCredentialEnv: credsMod.agyCredentialEnv,
				McpBridge: mcpMod.McpBridge,
				ClientSideConnection: acpMod.ClientSideConnection,
				ndJsonStream: acpMod.ndJsonStream,
				which: utilsMod.$which,
				stableStringifyJson: utilsMod.stableStringifyJson,
				ProviderHttpError: errorClassesMod.ProviderHttpError,
			},
			{
				env: process.env,
				log,
				conversationMaxAgeMs: options?.conversationMaxAgeMs,
				maxDiskBytes: options?.maxDiskBytes,
				minFreeBytes: options?.minFreeBytes,
			},
		);

		try {
			pi?.on?.("session_compact", () => {
				handle.onOmpCompaction();
			});
			pi?.on?.("auto_compaction_end", (event) => {
				if (!event?.aborted && event?.result) {
					handle.onOmpCompaction();
				}
			});
		} catch {
			// Ignore if host API omits event subscription (e.g. zproxy).
		}

		globalThis[ACTIVATION_SLOT] = handle;
		log?.(
			`installed agy-fix runtime patch (maxActive=${handle.governor.maxActive}, maxLive=${handle.governor.maxLive}, idleStopMs=${handle.governor.idleStopMs}, parkedStopMs=${handle.governor.parkedStopMs}, xmlBridge=${handle.xmlProviderBridgeInstalled})`,
		);
	} catch (error) {
		// Fail-open: never block omp startup if a future omp version changes internal module paths.
		const message = error instanceof Error ? error.message : String(error);
		log?.(`fail-open skipped installation: ${message}`);
		try {
			console.warn(`[agy-fix] skipped installation (fail-open): ${message}`);
		} catch {
			// Ignore stderr failure.
		}
	}
}
