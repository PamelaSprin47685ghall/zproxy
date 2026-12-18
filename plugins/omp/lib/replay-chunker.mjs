// Pure deterministic replay chunking limits and text/block splitting primitives.
// Zero subsystem coupling: shared by `agy-fix/src/chunker.mjs`, `features/gemini-common/`,
// `remote-gemini-remote.mjs`, and `remote-gemini-web.mjs`.
//
// Invariants:
// - Single source of truth for replay chunk budgets (`REPLAY_SAFE_LIMIT`, `CHUNK_BUDGET`).
// - Zero total-count framing (`1/3`, `part="j/K"`): prefix chunks depend only on
//   the prefix itself so downstream prefix caching stays intact.
// - Never splits inside a UTF-16 surrogate pair; prefers newline boundaries in the
//   trailing 20% of each slice.

export const REPLAY_SAFE_LIMIT = 140_000;
export const CHUNK_BUDGET = 135_000;
export const MIN_CHUNK_BUDGET = 8_192;

export const DEFAULT_CHECKPOINT_HEADER = `<conversation-checkpoint>
The following labelled messages replay the earlier conversation, including its images and tool results. They are history, not requests to repeat completed tool calls. Continue from the new input after this checkpoint.
`;

export const CHECKPOINT_CLOSE = "</conversation-checkpoint>";

// Keep Gemini Remote single-turn inline ceilings aligned with agy's proven
// REPLAY_SAFE_LIMIT / CHUNK_BUDGET (~140KB/135KB). Do not gamble on large
// single-turn prompts: oversized AgentTask turns can stall or return empty
// visible content, so bounded prefix chunking is always preferred.
export const GEMINI_REMOTE_INLINE_SAFE_LIMIT = REPLAY_SAFE_LIMIT;
export const GEMINI_REMOTE_XML_INLINE_SAFE_LIMIT = REPLAY_SAFE_LIMIT;
export const GEMINI_REMOTE_INLINE_CHUNK_BUDGET = CHUNK_BUDGET;
export const GEMINI_WEB_INLINE_SAFE_LIMIT = 900_000;
export const GEMINI_WEB_INLINE_CHUNK_BUDGET = 800_000;

export const INLINE_CHUNK_LIMITS = Object.freeze({
  inline_safe_limit: REPLAY_SAFE_LIMIT,
  inline_chunk_budget: CHUNK_BUDGET,
});

export const GEMINI_REMOTE_INLINE_LIMITS = Object.freeze({
  inline_safe_limit: GEMINI_REMOTE_INLINE_SAFE_LIMIT,
  xml_inline_safe_limit: GEMINI_REMOTE_XML_INLINE_SAFE_LIMIT,
  inline_chunk_budget: GEMINI_REMOTE_INLINE_CHUNK_BUDGET,
});

export const GEMINI_WEB_INLINE_LIMITS = Object.freeze({
  inline_safe_limit: GEMINI_WEB_INLINE_SAFE_LIMIT,
  inline_chunk_budget: GEMINI_WEB_INLINE_CHUNK_BUDGET,
});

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
  const limit = Math.max(6, maxBytes);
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

/** Keep a bounded UTF-8 tail, preferring a complete line at the split. */
export function splitUtf8Tail(text, maxBytes) {
  if (maxBytes <= 0) return { head: text, tail: "" };
  if (Buffer.byteLength(text) <= maxBytes) return { head: "", tail: text };
  let lo = Math.max(0, text.length - maxBytes);
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(mid)) > maxBytes) lo = mid + 1;
    else hi = mid;
  }
  const code = text.charCodeAt(lo);
  if (code >= 0xdc00 && code <= 0xdfff) lo++;
  const newline = text.indexOf("\n", lo);
  if (newline >= lo && newline < text.length - 1 && newline - lo <= (text.length - lo) / 4) lo = newline + 1;
  return { head: text.slice(0, lo), tail: text.slice(lo) };
}

export function splitLargeBlocks(blocks, maxBytes) {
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
