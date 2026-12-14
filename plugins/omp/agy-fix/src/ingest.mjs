// ACP transport fallback error types, real-agy binary resolution,
// bridge agent definition, and zero-garbage chunked prompt ingestion.

import * as fs from "node:fs";
import * as path from "node:path";
import { CHUNK_BUDGET, REPLAY_SAFE_LIMIT, blocksTotalBytes, splitPromptBlocks } from "./chunker.mjs";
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

function sliceUtf8Tail(text, maxTailBytes) {
	if (typeof text !== "string" || maxTailBytes <= 0) return { head: text ?? "", tail: "" };
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= maxTailBytes) return { head: "", tail: text };
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		const tailBytes = Buffer.byteLength(text.slice(mid), "utf8");
		if (tailBytes > maxTailBytes) lo = mid + 1;
		else hi = mid;
	}
	let splitIdx = lo;
	if (splitIdx > 0 && splitIdx < text.length) {
		const code = text.charCodeAt(splitIdx);
		if (code >= 0xdc00 && code <= 0xdfff) splitIdx += 1;
	}
	const nlIdx = text.indexOf("\n", splitIdx);
	if (nlIdx !== -1 && nlIdx < text.length - 1 && nlIdx - splitIdx <= Math.floor((text.length - splitIdx) * 0.25)) {
		splitIdx = nlIdx + 1;
	}
	return { head: text.slice(0, splitIdx), tail: text.slice(splitIdx) };
}

/**
 * Attach the demoted `<developer>` payload (`[pluginDelta, <tools>]`) onto the
 * FINAL active prompt (`finalBlocks`) rather than burying it in `prefixChunks[0]`.
 *
 * Guarantees recency attention against agy's native `manage_task` schema AND
 * Turn-1 survival through `step_type=23` (`include_last_user_message: true`),
 * while keeping every chunk strictly <= `REPLAY_SAFE_LIMIT` with zero duplication.
 */
export function attachSystemToFinalBlocks(
	prefixChunks,
	finalBlocks,
	systemText,
	maxChunkBytes = CHUNK_BUDGET,
	safeSingleLimit = REPLAY_SAFE_LIMIT,
) {
	const basePrefix = Array.isArray(prefixChunks) ? prefixChunks.slice() : [];
	const baseFinal = Array.isArray(finalBlocks) ? finalBlocks.slice() : [];
	if (!systemText) {
		return { prefixChunks: basePrefix, finalBlocks: baseFinal };
	}

	const sysBytes = systemBlockBytes(systemText);
	const finalBytes = blocksTotalBytes(baseFinal);
	if (sysBytes + finalBytes <= safeSingleLimit) {
		return {
			prefixChunks: basePrefix,
			finalBlocks: injectSystemPrompt(baseFinal, systemText),
		};
	}

	const roomForFinal = safeSingleLimit - sysBytes;
	if (roomForFinal >= 1024 && baseFinal.length > 0) {
		const keptFinal = [];
		let keptBytes = 0;
		let splitAt = baseFinal.length;
		for (let i = baseFinal.length - 1; i >= 0; i -= 1) {
			const block = baseFinal[i];
			const bBytes = blocksTotalBytes([block]);
			if (keptBytes + bBytes <= roomForFinal) {
				keptFinal.unshift(block);
				keptBytes += bBytes;
				splitAt = i;
			} else if (keptFinal.length === 0 && block?.type === "text" && typeof block.text === "string") {
				const { head, tail } = sliceUtf8Tail(block.text, roomForFinal);
				if (tail) {
					keptFinal.unshift({ type: "text", text: tail });
					if (head) {
						const overflow = [...baseFinal.slice(0, i), { type: "text", text: head }];
						const ovSplit = splitPromptBlocks(overflow, maxChunkBytes);
						if (ovSplit.chunked) {
							basePrefix.push(...ovSplit.prefixChunks, ovSplit.finalBlocks);
						} else if (ovSplit.finalBlocks.length > 0) {
							basePrefix.push(ovSplit.finalBlocks);
						}
						return {
							prefixChunks: basePrefix,
							finalBlocks: injectSystemPrompt(keptFinal, systemText),
						};
					}
				}
				splitAt = i;
				break;
			} else {
				break;
			}
		}

		if (keptFinal.length > 0) {
			const overflow = baseFinal.slice(0, splitAt);
			if (overflow.length > 0) {
				const ovSplit = splitPromptBlocks(overflow, maxChunkBytes);
				if (ovSplit.chunked) {
					basePrefix.push(...ovSplit.prefixChunks, ovSplit.finalBlocks);
				} else if (ovSplit.finalBlocks.length > 0) {
					basePrefix.push(ovSplit.finalBlocks);
				}
			}
			return {
				prefixChunks: basePrefix,
				finalBlocks: injectSystemPrompt(keptFinal, systemText),
			};
		}
	}

	const sysSplit = splitPromptBlocks([{ type: "text", text: wrapSystemPrompt(systemText) }], maxChunkBytes);
	const sysChunks = sysSplit.chunked ? [...sysSplit.prefixChunks, sysSplit.finalBlocks] : [sysSplit.finalBlocks];
	const finSplit = splitPromptBlocks(baseFinal, maxChunkBytes);
	const finChunks = finSplit.chunked
		? [...finSplit.prefixChunks, finSplit.finalBlocks]
		: finSplit.finalBlocks.length > 0
			? [finSplit.finalBlocks]
			: [];
	const all = [...basePrefix, ...finChunks, ...sysChunks];
	return {
		prefixChunks: all.slice(0, -1),
		finalBlocks: all[all.length - 1] ?? [],
	};
}
