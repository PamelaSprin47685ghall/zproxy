// Shared token-usage accounting for both router telemetry and OMP byte-stream billing.

import { createSseScanner, isEventStream, parseSseFrame, rebuildResponse } from "./sse.mjs";

const USAGE_JSON_TAIL_CHARS = 64 * 1024;
const MAX_USAGE_EVENT_BYTES = 65536;

function tokenValue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function natural(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function pickToken(object, names) {
  for (const name of names) {
    const value = tokenValue(object?.[name]);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Normalize provider-reported usage into `{ uncachedInput, cachedInput, output }`.
 * Missing fields stay absent; the function never estimates a token count.
 */
export function tokenAccounting(value) {
  if (!value || typeof value !== "object") return undefined;
  const sources = [];
  const visit = (node, depth = 0) => {
    if (depth > 7 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, depth + 1);
      return;
    }
    for (const name of ["usage", "usageMetadata", "token_usage"]) {
      if (node[name] && typeof node[name] === "object") sources.push(node[name]);
    }
    for (const [key, child] of Object.entries(node)) {
      if (["usage", "usageMetadata", "token_usage", "messages", "choices", "content", "parts"].includes(key)) continue;
      if (child && typeof child === "object") visit(child, depth + 1);
    }
  };
  visit(value);
  if (sources.length === 0 && ("prompt_tokens" in value || "input_tokens" in value || "promptTokenCount" in value)) {
    sources.push(value);
  }

  const result = {};
  for (const source of sources) {
    const output = pickToken(source, [
      "output_tokens",
      "completion_tokens",
      "outputTokens",
      "completionTokens",
      "candidatesTokenCount",
      "candidates_token_count",
    ]);
    const input = pickToken(source, [
      "input_tokens",
      "prompt_tokens",
      "inputTokens",
      "promptTokens",
      "promptTokenCount",
      "prompt_token_count",
    ]);
    const details =
      source.input_tokens_details ??
      source.prompt_tokens_details ??
      source.promptTokensDetails ??
      source.inputTokensDetails ??
      {};
    const cached =
      pickToken(details, ["cached_tokens", "cachedTokens"]) ??
      pickToken(source, ["cachedContentTokenCount", "cache_read_input_tokens", "cacheReadInputTokens"]);
    const anthropic = "cache_read_input_tokens" in source || "cache_creation_input_tokens" in source;
    const creation = pickToken(source, ["cache_creation_input_tokens", "cacheCreationInputTokens"]) ?? 0;
    const uncached = input === null ? null : anthropic ? input + creation : Math.max(0, input - (cached ?? 0));
    for (const [key, number] of Object.entries({ output, uncachedInput: uncached, cachedInput: cached })) {
      if (number !== null) result[key] = Math.max(result[key] ?? 0, number);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Merge usage objects by field, keeping the largest value. */
export function mergeUsage(target, next) {
  for (const [key, value] of Object.entries(next)) {
    if (!Number.isFinite(value)) continue;
    target[key] = Math.max(Number(target[key]) || 0, value);
  }
  return target;
}

/** Extract usage from a bounded JSON tail, without ever parsing a partial prefix. */
export function usageFromJsonTail(tail) {
  const text = tail.trim();
  if (text === "") return undefined;
  try {
    return tokenAccounting(JSON.parse(text));
  } catch {
    // A tail may start mid-document while the usage object itself is complete.
  }
  const index = text.lastIndexOf('"usage"');
  if (index < 0) return undefined;
  try {
    return tokenAccounting(JSON.parse(`{${text.slice(index)}`));
  } catch {
    return undefined;
  }
}

/**
 * Forward every chunk unchanged while collecting provider usage exactly once.
 *
 * SSE: the last (largest) usage frame wins; per-frame calls never happen.
 * JSON: a 64 KiB tail is parsed at clean end; the body is never buffered.
 * Aborted or errored bodies do not report.
 */
export function createUsageTap(response, { onUsage, maxEventBytes, mode, requestId } = {}) {
  if (typeof onUsage !== "function" || !response?.body) return response;
  const streaming = mode === "sse" || (mode === undefined && isEventStream(response));
  const json =
    mode === "json" ||
    (mode === undefined && !streaming && /application\/json/i.test(response.headers.get("content-type") ?? ""));
  if (!streaming && !json) return response;

  let merged;
  let reported = false;
  const reportOnce = () => {
    if (reported || !merged) return;
    reported = true;
    try {
      onUsage(merged, requestId);
    } catch {
      // Usage accounting must never fail the response.
    }
  };

  let body;
  if (streaming) {
    const decoder = new TextDecoder();
    const scanner = createSseScanner(maxEventBytes ? { maxEventBytes } : undefined);
    let broken = false;
    const inspect = (block) => {
      if (!block.includes("usage")) return;
      try {
        const usage = tokenAccounting(parseSseFrame(block).json());
        if (usage) merged = mergeUsage(merged ?? {}, usage);
      } catch {
        // A malformed frame is ignored; the stream itself is untouched.
      }
    };
    body = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          if (!broken) {
            try {
              for (const block of scanner.push(decoder.decode(chunk, { stream: true }))) inspect(block);
            } catch {
              broken = true;
            }
          }
          controller.enqueue(chunk);
        },
        flush() {
          if (!broken) {
            try {
              for (const block of scanner.flush()) inspect(block);
            } catch {
              broken = true;
            }
          }
          reportOnce();
        },
      }),
    );
  } else {
    const decoder = new TextDecoder();
    let tail = "";
    body = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          tail = (tail + decoder.decode(chunk, { stream: true })).slice(-USAGE_JSON_TAIL_CHARS);
          controller.enqueue(chunk);
        },
        flush() {
          tail += decoder.decode();
          const usage = usageFromJsonTail(tail);
          if (usage) merged = mergeUsage(merged ?? {}, usage);
          reportOnce();
        },
      }),
    );
  }
  return rebuildResponse(response, body);
}

function emptyByteUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Incremental byte-stream usage tap for raw handoff billing.
 * Preserves provider-specific token semantics (Anthropic non-overlapping input_tokens,
 * Google thoughtsTokenCount added to output) while keeping text deltas untouched.
 */
export function createByteUsageTap(onUsage, api) {
  const decoder = new TextDecoder();
  const usage = emptyByteUsage();
  let pending = "";
  let overflow = false;

  const inspect = (block) => {
    if (!/"(?:usage|usageMetadata)"\s*:/.test(block)) return;
    const frame = parseSseFrame(block);
    if (frame.isDone || !frame.data) return;
    const value = frame.json();
    const row = value?.usage ?? value?.response?.usage ?? value?.message?.usage
      ?? value?.usageMetadata ?? value?.response?.usageMetadata;
    if (!row || typeof row !== "object") return;
    let read = natural(
      row.cache_read_input_tokens
      ?? row.prompt_tokens_details?.cached_tokens
      ?? row.input_tokens_details?.cached_tokens
      ?? row.cachedContentTokenCount,
    );
    const write = natural(row.cache_creation_input_tokens);
    const prompt = natural(
      row.prompt_tokens
      ?? row.promptTokenCount
      ?? row.input_tokens
      ?? (row.totalTokenCount !== undefined
        ? row.totalTokenCount - natural(row.candidatesTokenCount) - natural(row.thoughtsTokenCount)
        : 0),
    );
    if (api !== "anthropic-messages") read = Math.min(read, prompt);
    const input = api === "anthropic-messages" ? natural(row.input_tokens) : Math.max(0, prompt - read);
    usage.input = Math.max(usage.input, input);
    usage.output = Math.max(
      usage.output,
      natural(row.output_tokens ?? row.completion_tokens ?? row.candidatesTokenCount) + natural(row.thoughtsTokenCount),
    );
    usage.cacheRead = Math.max(usage.cacheRead, read);
    usage.cacheWrite = Math.max(usage.cacheWrite, write);
  };

  return {
    push(bytes) {
      const text = decoder.decode(bytes, { stream: true });
      for (const line of text.split(/(?<=\n)/)) {
        if (overflow) {
          if (/^\r?\n$/.test(line)) overflow = false;
          continue;
        }
        pending += line;
        if (pending.length > MAX_USAGE_EVENT_BYTES) {
          pending = "";
          overflow = true;
          continue;
        }
        if (/\r?\n\r?\n$/.test(pending)) {
          inspect(pending);
          pending = "";
        }
      }
    },
    finish() {
      const tail = decoder.decode();
      if (!overflow && tail) pending += tail;
      if (!overflow && pending.trim()) {
        inspect(pending);
        pending = "";
      }
      usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      if (usage.totalTokens) onUsage(usage);
    },
  };
}
