// ACP transport fallback error types, real-agy binary resolution,
// bridge agent definition, and zero-garbage chunked prompt ingestion.

import * as fs from "node:fs";
import * as path from "node:path";
import { CHUNK_BUDGET, blocksTotalBytes, splitPromptBlocks } from "./chunker.mjs";
import { injectSystemPrompt, isDemoterEnabled, systemBlockBytes, wrapSystemPrompt } from "./demoter.mjs";

export const AGENT_NAME = "bridge";
export const BRIDGE_AGENT_MD = `---
name: bridge
description: Host-provided system prompt and tools.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: true
---
`;

export const INITIAL_CANCEL_DELAY_MS = 25;
export const CANCEL_RETRY_MS = 50;
export const POST_INGEST_DRAIN_MS = 30;
export const INGEST_CHUNK_TIMEOUT_MS = 30_000;
export const ACCOUNT_DISABLED_NOTICE =
	/^\s*⚠\uFE0F?\s*This service has been disabled in this account for violation of Terms of Service\b/i;

export function makeAccountDisabledError(detail, ProviderHttpError) {
	const clean = String(detail ?? "This service has been disabled in this account").trim();
	const msg = `Antigravity CLI account disabled (403): ${clean}`;
	if (typeof ProviderHttpError === "function") {
		return new ProviderHttpError(msg, 403, { code: "ACCOUNT_DISABLED" });
	}
	return Object.assign(new Error(msg), { name: "ProviderHttpError", status: 403, code: "ACCOUNT_DISABLED" });
}

export class ForkFallbackError extends Error {
	constructor(message, cause) {
		super(message, cause ? { cause } : undefined);
		this.name = "ForkFallbackError";
	}
}

export class RestoreFallbackError extends Error {
	constructor(message, cause) {
		super(message, cause ? { cause } : undefined);
		this.name = "RestoreFallbackError";
	}
}

export class ChunkIngestError extends Error {
	constructor(message, cause) {
		super(message, cause ? { cause } : undefined);
		this.name = "ChunkIngestError";
	}
}

/**
 * Resolve the real agy executable, bypassing any external `agy-shim` binary
 * when in-process demotion is active.
 */
export async function resolveRealAgyBinary(
	{ resolveAgyBinary, ensureAgyInstalled, agyGeminiDir },
	env = process.env,
) {
	const override = env?.PI_AGY_PATH;
	const isExternalShim =
		typeof override === "string" &&
		override.trim() !== "" &&
		/^agy-shim(?:\.exe)?$/i.test(path.basename(override.trim()));

	if (isExternalShim && isDemoterEnabled(env)) {
		if (typeof env.AGY_SHIM_REAL === "string" && env.AGY_SHIM_REAL.trim() !== "") {
			return env.AGY_SHIM_REAL.trim();
		}
		if (typeof ensureAgyInstalled === "function" && typeof agyGeminiDir === "function") {
			const binDir = path.join(path.dirname(agyGeminiDir()), "bin");
			return ensureAgyInstalled(binDir);
		}
	}
	return resolveAgyBinary();
}

export async function ensureBridgeAgentDefinition(geminiDir) {
	const target = path.join(geminiDir, "config", "agents", `${AGENT_NAME}.md`);
	try {
		if (fs.existsSync(target) && fs.readFileSync(target, "utf8") === BRIDGE_AGENT_MD) return;
	} catch {
		// Re-write below.
	}
	await fs.promises.mkdir(path.dirname(target), { recursive: true });
	await fs.promises.writeFile(target, BRIDGE_AGENT_MD, "utf8");
}

export function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Push one pre-chunk into `sessionId` via `prompt` + controlled `cancel`
 * retries until `prompt` settles with `stopReason: "cancelled"` and zero
 * assistant/thought output bytes.
 */
export async function sendIngestChunk(
	rawConnection,
	sessionId,
	blocks,
	controller,
	{
		initialDelayMs = INITIAL_CANCEL_DELAY_MS,
		retryMs = CANCEL_RETRY_MS,
		timeoutMs = INGEST_CHUNK_TIMEOUT_MS,
		signal = null,
		transportId = null,
		ProviderHttpError = null,
	} = {},
) {
	if (signal?.aborted) {
		throw new ChunkIngestError("Chunk ingestion aborted before send");
	}
	let settled = false;
	const cancelOnce = async () => {
		try {
			await rawConnection.cancel({ sessionId });
		} catch {
			// Best-effort cancel.
		}
	};
	const cancelNow = () => {
		void cancelOnce();
	};

	controller.beginIngest(cancelNow, transportId);
	let timer = null;
	let onAbort = null;
	try {
		const promptPromise = Promise.resolve(rawConnection.prompt({ sessionId, prompt: blocks })).finally(() => {
			settled = true;
		});
		// Prevent unhandled rejection if timeout/abort wins the race before prompt settles.
		promptPromise.catch(() => undefined);

		const guardPromise = new Promise((_, reject) => {
			timer = setTimeout(() => {
				settled = true;
				cancelNow();
				reject(new ChunkIngestError(`Chunk ingestion timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			if (signal) {
				onAbort = () => {
					settled = true;
					cancelNow();
					reject(new ChunkIngestError("Chunk ingestion aborted"));
				};
				if (signal.aborted) {
					onAbort();
				} else {
					signal.addEventListener("abort", onAbort, { once: true });
				}
			}
		});

		const deadline = Date.now() + timeoutMs;
		const nudger = (async () => {
			await sleep(initialDelayMs);
			while (!settled) {
				if (signal?.aborted || Date.now() > deadline) {
					await cancelOnce();
					break;
				}
				await cancelOnce();
				if (settled) break;
				await sleep(retryMs);
			}
		})();

		const response = await Promise.race([promptPromise, guardPromise]);
		settled = true;
		await nudger;

		if (signal?.aborted) {
			throw new ChunkIngestError("Chunk ingestion aborted");
		}
		const disabled = controller.consumeDisabledAccountNotice?.();
		if (disabled) {
			throw makeAccountDisabledError(disabled, ProviderHttpError);
		}
		if (response?.stopReason !== "cancelled") {
			throw new ChunkIngestError(
				`Expected cancelled stopReason during prefix ingestion, got ${String(response?.stopReason)}`,
			);
		}
		if (controller.sawIngestOutput()) {
			throw new ChunkIngestError("Unexpected assistant output emitted during prefix ingestion");
		}
		return response;
	} finally {
		settled = true;
		clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		controller.endIngest(transportId);
	}
}

/** Prepend demoted `<developer>` system text into chunked prefix ingestion within budget. */
export function mergeSystemIntoChunks(prefixChunks, systemText, maxChunkBytes = CHUNK_BUDGET) {
	if (!systemText) return prefixChunks;
	const sysBytes = systemBlockBytes(systemText);
	if (Array.isArray(prefixChunks) && prefixChunks.length > 0) {
		const firstBytes = blocksTotalBytes(prefixChunks[0]);
		if (sysBytes + firstBytes <= maxChunkBytes) {
			return [injectSystemPrompt(prefixChunks[0], systemText), ...prefixChunks.slice(1)];
		}
	}
	const sysBlock = { type: "text", text: wrapSystemPrompt(systemText) };
	const sysSplit = splitPromptBlocks([sysBlock], maxChunkBytes);
	const sysChunks = sysSplit.chunked ? [...sysSplit.prefixChunks, sysSplit.finalBlocks] : [sysSplit.finalBlocks];
	return Array.isArray(prefixChunks) && prefixChunks.length > 0 ? [...sysChunks, ...prefixChunks] : sysChunks;
}
