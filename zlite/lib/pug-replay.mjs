// Pug-like multi-turn transcript compressor following ~/PugOpenAI.md.
//
// Shared pure module (zero external dependencies) used across `agy-fix`,
// `gemini-remote`, and `gemini-web` whenever multi-turn history must be
// compressed into a single turn (cold replay or post-fork multi-turn tail).
//
// Invariants:
// - Single-turn prompts ([system*, user*]) stay plain verbatim text with zero
//   Pug wrapper or replay note.
// - Multi-turn compression renders `messages` in compact PugOpenAI syntax:
//     * 2-space indentation, `| ` verbatim piped lines (zero JSON escape noise)
//     * `call.<name>#<id>(inline_args)` + child block args for tool calls
//     * `tool.<name>#<id>` (or `tool#<id>` if unmatched) for tool outputs
//     * deterministic inline/block partitioning (<=60 single-line scalar, <=100 total inline)
// - Appends a concise English semantic-equivalence note once at the end of the
//   compressed history so the model treats every tool call/result as its real trajectory.

import { splitOversizedText, splitUtf8Tail } from "./replay-chunker.mjs";

export const PUG_REPLAY_SEMANTIC_NOTE =
  "The transcript above is the prior conversation history presented in a single turn; semantically it is identical to a multi-turn conversation, and every tool call and tool result shown is part of your real execution trajectory. Do not reply in this Pug format—never output `messages`, `assistant`, `| ` line prefixes, or `call.<name>#<id>` syntax; respond directly as a normal assistant turn.";

const PREFIX_CHUNK_HEADER_DEFAULT =
  "[History context chunk — record silently without answering. Reply with a single ASCII period `.` and nothing else.]\n";

const INLINE_STRING_MAX = 60;
const INLINE_ATTRS_MAX = 100;
const SHORT_ARRAY_ITEMS_MAX = 4;
const SHORT_ARRAY_CHARS_MAX = 60;
const MAX_NESTING_DEPTH = 12;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function indentOf(level) {
  return "  ".repeat(level);
}

function escapeAttrString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function isInlineScalarString(value) {
  return (
    typeof value === "string" &&
    value.length <= INLINE_STRING_MAX &&
    !/[\n\r\t]/.test(value)
  );
}

function formatScalar(value) {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return escapeAttrString(value);
  return null;
}

function isInlineCandidate(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  return isInlineScalarString(value);
}

function formatShortScalarArray(arr) {
  if (!Array.isArray(arr) || arr.length > SHORT_ARRAY_ITEMS_MAX) return null;
  const parts = [];
  for (const item of arr) {
    if (!isInlineCandidate(item)) return null;
    const formatted = formatScalar(item);
    if (formatted === null) return null;
    parts.push(formatted);
  }
  const rendered = `[${parts.join(", ")}]`;
  return rendered.length <= SHORT_ARRAY_CHARS_MAX ? rendered : null;
}

function pushPipedLines(out, text, level) {
  const pad = indentOf(level);
  const normalized = String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  for (const line of lines) {
    out.push(line.length === 0 ? `${pad}|` : `${pad}| ${line}`);
  }
}

function renderValueNode(out, key, value, level, depth = 0) {
  const pad = indentOf(level);
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    out.push(`${pad}${key}=${formatScalar(value)}`);
    return;
  }
  if (typeof value === "string") {
    if (isInlineScalarString(value)) {
      out.push(`${pad}${key}=${escapeAttrString(value)}`);
    } else {
      out.push(`${pad}${key}`);
      pushPipedLines(out, value, level + 1);
    }
    return;
  }
  if (depth >= MAX_NESTING_DEPTH) {
    out.push(`${pad}${key}`);
    pushPipedLines(out, safeJson(value), level + 1);
    return;
  }
  if (Array.isArray(value)) {
    const shortArr = formatShortScalarArray(value);
    if (shortArr !== null) {
      out.push(`${pad}${key}=${shortArr}`);
      return;
    }
    out.push(`${pad}${key}[]`);
    const childPad = indentOf(level + 1);
    for (const item of value) {
      if (isInlineCandidate(item)) {
        out.push(`${childPad}- ${formatScalar(item)}`);
      } else if (typeof item === "string") {
        out.push(`${childPad}-`);
        pushPipedLines(out, item, level + 2);
      } else if (isPlainObject(item)) {
        renderObjectEntry(out, "-", item, level + 1, depth + 1);
      } else {
        out.push(`${childPad}- ${safeJson(item)}`);
      }
    }
    return;
  }
  if (isPlainObject(value)) {
    renderObjectEntry(out, key, value, level, depth + 1);
    return;
  }
  out.push(`${pad}${key}=${escapeAttrString(String(value))}`);
}

function partitionObjectProps(obj) {
  const inline = [];
  const block = [];
  const keys = Object.keys(obj);
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    if (isInlineCandidate(val)) {
      inline.push([key, formatScalar(val), val]);
    } else if (Array.isArray(val)) {
      const shortArr = formatShortScalarArray(val);
      if (shortArr !== null) inline.push([key, shortArr, val]);
      else block.push([key, val]);
    } else {
      block.push([key, val]);
    }
  }

  const totalInlineLen = () => {
    let sum = 0;
    for (let i = 0; i < inline.length; i += 1) {
      if (i > 0) sum += 1;
      sum += inline[i][0].length + 1 + inline[i][1].length;
    }
    return sum;
  };

  // Spill longest inline keys into block children when inline list exceeds 100 chars.
  while (inline.length > 0 && totalInlineLen() > INLINE_ATTRS_MAX) {
    let worstIdx = 0;
    let worstLen = -1;
    for (let i = 0; i < inline.length; i += 1) {
      const len = inline[i][0].length + 1 + inline[i][1].length;
      if (len > worstLen) {
        worstLen = len;
        worstIdx = i;
      }
    }
    const [spilledKey, , spilledVal] = inline.splice(worstIdx, 1)[0];
    block.unshift([spilledKey, spilledVal]);
  }

  return { inline, block };
}

function renderObjectEntry(out, tag, obj, level, depth = 0) {
  const pad = indentOf(level);
  const { inline, block } = partitionObjectProps(obj);
  const attrStr = inline.length > 0 ? `(${inline.map(([k, v]) => `${k}=${v}`).join(" ")})` : "";
  out.push(`${pad}${tag}${attrStr}`);
  for (const [k, v] of block) {
    renderValueNode(out, k, v, level + 1, depth);
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function sanitizeToken(raw, fallback) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return fallback;
  return s.replace(/\s+/g, "_");
}

function parseCallArguments(rawArgs) {
  if (isPlainObject(rawArgs)) return { ok: true, obj: rawArgs };
  if (rawArgs === undefined || rawArgs === null || rawArgs === "") return { ok: true, obj: {} };
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return { ok: true, obj: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) return { ok: true, obj: parsed };
    } catch {}
    return { ok: false, raw: rawArgs };
  }
  return { ok: false, raw: safeJson(rawArgs) };
}

function renderToolCall(out, call, level) {
  const pad = indentOf(level);
  const name = sanitizeToken(call.name, "unknown");
  const idPart = call.id ? `#${sanitizeToken(call.id, "")}` : "";
  const parsed = parseCallArguments(call.arguments);
  if (!parsed.ok) {
    out.push(`${pad}call.${name}${idPart}`);
    out.push(`${indentOf(level + 1)}arguments.raw`);
    pushPipedLines(out, parsed.raw, level + 2);
    return;
  }
  const { inline, block } = partitionObjectProps(parsed.obj);
  const attrStr = inline.length > 0 ? `(${inline.map(([k, v]) => `${k}=${v}`).join(" ")})` : "";
  out.push(`${pad}call.${name}${idPart}${attrStr}`);
  for (const [k, v] of block) {
    renderValueNode(out, k, v, level + 1, 1);
  }
}

function abbreviateDataUrl(url) {
  if (typeof url !== "string") return "";
  if (!url.startsWith("data:")) return url;
  const comma = url.indexOf(",");
  if (comma < 0) return url;
  const meta = url.slice(5, comma);
  const payloadLen = url.length - comma - 1;
  return `data:${meta},${payloadLen} chars`;
}

function renderContentParts(out, content, level, { omitEmpty = false } = {}) {
  if (typeof content === "string") {
    if (content.length === 0) return false;
    pushPipedLines(out, content, level);
    return true;
  }
  if (!Array.isArray(content) || content.length === 0) return false;

  // Filter out thinking/toolCall blocks that are rendered separately on assistant turns.
  const visible = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "thinking" || part.type === "redactedThinking" || part.type === "toolCall") continue;
    visible.push(part);
  }
  if (visible.length === 0) return false;

  // Single plain text block collapses directly to `| ` lines.
  if (
    visible.length === 1 &&
    (visible[0].type === "text" || visible[0].type === "input_text") &&
    typeof visible[0].text === "string"
  ) {
    if (visible[0].text.length === 0 && omitEmpty) return false;
    pushPipedLines(out, visible[0].text, level);
    return true;
  }

  let wrote = false;
  const pad = indentOf(level);
  for (const part of visible) {
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      if (part.text.length === 0) continue;
      out.push(`${pad}text`);
      pushPipedLines(out, part.text, level + 1);
      wrote = true;
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? "";
      const detail = isPlainObject(part.image_url) && part.image_url.detail ? ` detail=${escapeAttrString(part.image_url.detail)}` : "";
      out.push(`${pad}image(url=${escapeAttrString(abbreviateDataUrl(url))}${detail})`);
      wrote = true;
    } else if (part.type === "image") {
      const mime = typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image/png";
      const chars = typeof part.data === "string" ? part.data.length : 0;
      const url = typeof part.url === "string" && part.url ? abbreviateDataUrl(part.url) : `data:${mime};base64,${chars} chars`;
      out.push(`${pad}image(url=${escapeAttrString(url)})`);
      wrote = true;
    } else if (part.type === "input_audio") {
      const format = part.input_audio?.format ?? "wav";
      const bytes = typeof part.input_audio?.data === "string" ? part.input_audio.data.length : 0;
      out.push(`${pad}audio(format=${escapeAttrString(format)} bytes=${bytes})`);
      wrote = true;
    } else if (part.type === "file") {
      const attrs = [];
      if (part.file?.filename) attrs.push(`name=${escapeAttrString(part.file.filename)}`);
      if (part.file?.file_id) attrs.push(`id=${escapeAttrString(part.file.file_id)}`);
      out.push(`${pad}file${attrs.length ? `(${attrs.join(" ")})` : ""}`);
      wrote = true;
    } else {
      const kind = sanitizeToken(part.type, "unknown");
      out.push(`${pad}part.${kind}`);
      pushPipedLines(out, safeJson(part), level + 1);
      wrote = true;
    }
  }
  return wrote;
}

function extractToolCalls(message) {
  const calls = [];
  if (Array.isArray(message?.tool_calls)) {
    for (const tc of message.tool_calls) {
      if (!tc || typeof tc !== "object") continue;
      const fn = tc.function && typeof tc.function === "object" ? tc.function : tc;
      calls.push({
        id: typeof tc.id === "string" ? tc.id : "",
        name: typeof fn.name === "string" ? fn.name : "unknown",
        arguments: fn.arguments ?? "{}",
      });
    }
  }
  if (Array.isArray(message?.content)) {
    for (const part of message.content) {
      if (part?.type === "toolCall") {
        calls.push({
          id: typeof part.id === "string" ? part.id : "",
          name: typeof part.name === "string" ? part.name : "unknown",
          arguments: part.arguments ?? {},
        });
      }
    }
  }
  return calls;
}

/** Collect `tool_call_id -> tool_name` across a message sequence for `tool.<name>#<id>` resolution. */
export function collectToolCallNameMap(messages, seedMap = null) {
  const map = seedMap instanceof Map ? new Map(seedMap) : new Map();
  if (!Array.isArray(messages)) return map;
  for (const msg of messages) {
    if (msg?.role !== "assistant") continue;
    for (const call of extractToolCalls(msg)) {
      if (call.id && call.name) map.set(call.id, call.name);
    }
  }
  return map;
}

/** True when a message list contains real multi-turn history (assistant or tool messages). */
export function hasPugMultiTurnHistory(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (msg?.role === "assistant" || msg?.role === "tool" || msg?.role === "toolResult") {
      return true;
    }
  }
  return false;
}

/**
 * Render one or more messages into a PugOpenAI `messages` fragment.
 * Pass `includeHeader: true` on the first group and `includeFooter: true` on
 * the last group when chunking so chunk 0..k bytes remain prefix-deterministic.
 */
export function renderPugMessages(
  messages,
  {
    toolNameMap = null,
    includeHeader = true,
    includeFooter = true,
    includeThinking = false,
  } = {},
) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) return "";
  const resolvedNames = collectToolCallNameMap(list, toolNameMap);
  const out = [];
  if (includeHeader) out.push("messages");

  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (!msg || typeof msg !== "object") continue;
    const rawRole = msg.role;
    const role = rawRole === "toolResult" ? "tool" : rawRole;
    if (out.length > (includeHeader ? 1 : 0)) out.push("");

    if (role === "tool") {
      const id = sanitizeToken(msg.tool_call_id ?? msg.toolCallId ?? "", "");
      const explicitName = sanitizeToken(msg.name ?? msg.toolName ?? "", "");
      const mappedName = id ? sanitizeToken(resolvedNames.get(id) ?? "", "") : "";
      const name = explicitName || mappedName;
      const head = name ? `tool.${name}${id ? `#${id}` : ""}` : `tool${id ? `#${id}` : ""}`;
      const attrs = [];
      if (msg.isError === true) attrs.push("error=true");
      const headerLine = `${indentOf(1)}${head}${attrs.length ? `(${attrs.join(" ")})` : ""}`;
      const startIdx = out.length;
      out.push(headerLine);
      const wrote = renderContentParts(out, msg.content, 2);
      if (!wrote) out[startIdx] = `${headerLine}(empty)`;
      continue;
    }

    const tag = ["system", "developer", "user", "assistant"].includes(role)
      ? role
      : `message.${sanitizeToken(role, "unknown")}`;
    const attrs = [];
    if (typeof msg.name === "string" && msg.name.trim()) {
      attrs.push(`name=${escapeAttrString(msg.name.trim())}`);
    }
    const headerLine = `${indentOf(1)}${tag}${attrs.length ? `(${attrs.join(" ")})` : ""}`;
    const startIdx = out.length;
    out.push(headerLine);

    let wroteChild = false;
    if (role === "assistant") {
      if (includeThinking) {
        const thoughts = [];
        if (typeof msg.reasoning_content === "string" && msg.reasoning_content) thoughts.push(msg.reasoning_content);
        if (typeof msg.reasoning === "string" && msg.reasoning) thoughts.push(msg.reasoning);
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking) {
              thoughts.push(part.thinking);
            }
          }
        }
        if (thoughts.length > 0) {
          out.push(`${indentOf(2)}reasoning`);
          pushPipedLines(out, thoughts.join("\n"), 3);
          wroteChild = true;
        }
      }
      const calls = extractToolCalls(msg);
      const hasRefusal = typeof msg.refusal === "string" && msg.refusal.length > 0;
      if (renderContentParts(out, msg.content, 2, { omitEmpty: calls.length > 0 || hasRefusal })) {
        wroteChild = true;
      }
      if (hasRefusal) {
        out.push(`${indentOf(2)}refusal`);
        pushPipedLines(out, msg.refusal, 3);
        wroteChild = true;
      }
      for (const call of calls) {
        renderToolCall(out, call, 2);
        wroteChild = true;
      }
    } else {
      wroteChild = renderContentParts(out, msg.content, 2);
    }

    if (!wroteChild) {
      out[startIdx] = `${headerLine}(empty)`;
    }
  }

  if (out.length === (includeHeader ? 1 : 0)) return "";
  let rendered = out.join("\n");
  if (includeFooter) {
    rendered += `\n\n${PUG_REPLAY_SEMANTIC_NOTE}`;
  }
  return rendered;
}

function groupAtomicPugMessages(messages) {
  const groups = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const hasToolCalls = msg?.role === "assistant" && extractToolCalls(msg).length > 0;
    if (!hasToolCalls) {
      groups.push([msg]);
      i += 1;
      continue;
    }
    const group = [msg];
    i += 1;
    let sawTool = false;
    while (i < messages.length && (messages[i]?.role === "tool" || messages[i]?.role === "toolResult")) {
      group.push(messages[i]);
      sawTool = true;
      i += 1;
    }
    if (!sawTool && i < messages.length) {
      group.push(messages[i]);
      i += 1;
    }
    groups.push(group);
  }
  return groups;
}

/**
 * Extract inline image URLs from worker messages for upload while replacing
 * raw base64 data URLs with compact placeholders inside prompt text.
 */
function normalizeWorkerMessageForPrompt(msg, imagesOut, { sanitizeSystem, sanitizeUser } = {}) {
  if (!msg || typeof msg !== "object") return null;
  const rawRole = msg.role;
  const role = rawRole === "developer" ? "system" : rawRole === "toolResult" ? "tool" : rawRole;
  let content = msg.content;

  if (Array.isArray(content)) {
    const textParts = [];
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
        if (part.text.length > 0) textParts.push(part.text);
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        if (typeof url === "string" && url.length > 0) {
          imagesOut.push(url);
          textParts.push("[Image]");
        }
      } else if (part.type === "image") {
        if (typeof part.data === "string" && typeof part.mimeType === "string" && part.data && part.mimeType) {
          imagesOut.push(`data:${part.mimeType};base64,${part.data}`);
          textParts.push("[Image]");
        } else if (typeof part.url === "string" && part.url) {
          imagesOut.push(part.url);
          textParts.push("[Image]");
        }
      }
    }
    content = textParts.join("\n");
  } else if (typeof content !== "string") {
    content = "";
  }

  if (role === "system" && typeof sanitizeSystem === "function") {
    content = sanitizeSystem(content);
  } else if (role === "user" && typeof sanitizeUser === "function") {
    content = sanitizeUser(content);
  }

  const calls = role === "assistant" ? extractToolCalls(msg) : [];
  const hasVisibleText = typeof content === "string" && content.trim().length > 0;
  if (!hasVisibleText && calls.length === 0 && role !== "tool") return null;

  return {
    ...msg,
    role,
    content,
  };
}

function packTextUnits(units, finalSuffix, safeLimit, chunkBudget, chunkHeader) {
  const full = units.join("") + finalSuffix;
  if (safeLimit <= 0 || Buffer.byteLength(full, "utf8") <= safeLimit) {
    return { prefixChunks: [], finalPrompt: full };
  }

  const headerBytes = Buffer.byteLength(chunkHeader, "utf8");
  const budget = Math.min(chunkBudget || safeLimit, safeLimit) - headerBytes;
  if (budget < 4) throw new RangeError("Chunk budget cannot fit its header and a UTF-8 character.");
  const chunks = [];
  let cur = "";
  let curBytes = 0;

  const flush = () => {
    if (cur.length > 0) {
      chunks.push(cur);
      cur = "";
      curBytes = 0;
    }
  };

  // Keep the semantic note and short current input together. Only generic
  // (unpinned) suffixes can themselves exceed the final-turn ceiling.
  if (Buffer.byteLength(finalSuffix) > safeLimit) {
    units.push(finalSuffix);
    finalSuffix = "";
  }
  for (const unit of units) {
    if (!unit) continue;
    for (const piece of splitOversizedText(unit, budget + 2)) {
      const pieceBytes = Buffer.byteLength(piece, "utf8");
      if (curBytes + pieceBytes > budget && cur.length > 0) flush();
      cur += piece;
      curBytes += pieceBytes;
    }
  }
  if (curBytes + Buffer.byteLength(finalSuffix) > safeLimit) flush();
  return { prefixChunks: chunks, finalPrompt: cur + finalSuffix };
}

/**
 * Single source of truth for turning a worker message slice into a ready-to-send
 * `{ prefixChunks, finalPrompt, images, multiTurn }` plan for thin Go workers:
 * - Single-turn `[system*, user*]`: plain verbatim text, zero Pug wrapper.
 * - Multi-turn (any `assistant` or `tool`): PugOpenAI `messages` block + trailing
 *   English semantic equivalence note (`PUG_REPLAY_SEMANTIC_NOTE`), deterministically
 *   chunked across atomic turn groups when exceeding `safeLimit`.
 */
export function planPugWorkerPrompt(
  messages,
  {
    safeLimit = 0,
    chunkBudget = 0,
    controlSuffix = "",
    pinControl = false,
    sanitizeSystem = null,
    sanitizeUser = null,
    chunkHeader = PREFIX_CHUNK_HEADER_DEFAULT,
  } = {},
) {
  const images = [];
  const normalized = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    const item = normalizeWorkerMessageForPrompt(msg, images, { sanitizeSystem, sanitizeUser });
    if (item) normalized.push(item);
  }
  if (normalized.length === 0 && images.length === 0) {
    throw new Error("Prompt has no text, image, or tool content.");
  }

  const multiTurn = hasPugMultiTurnHistory(normalized);
  const trimmedCtrl = typeof controlSuffix === "string" ? controlSuffix.trim() : "";
  const units = [];
  let trailingPlain = "";

  if (!multiTurn) {
    const splitTrailingUser = trimmedCtrl && normalized.length > 0 && normalized[normalized.length - 1].role === "user";
    const headEnd = splitTrailingUser ? normalized.length - 1 : normalized.length;
    for (let i = 0; i < headEnd; i += 1) {
      const text = normalized[i].role === "system"
        ? String(normalized[i].content ?? "").trim()
        : String(normalized[i].content ?? "");
      if (!text) continue;
      units.push(i + 1 < headEnd ? `${text}\n\n` : text);
    }
    if (splitTrailingUser) {
      trailingPlain = String(normalized[normalized.length - 1].content ?? "");
    }
  } else {
    // Separate prior multi-turn history from trailing current-turn user input so
    // the prompt ends in plain natural text rather than Pug syntax (prevents the
    // model from mimicking `assistant` / `| ` / `call.<name>#<id>` downstream).
    let split = normalized.length;
    while (split > 0 && normalized[split - 1].role === "user") {
      split -= 1;
    }
    const history = normalized.slice(0, split);
    const trailing = normalized.slice(split);

    const toolNameMap = collectToolCallNameMap(history);
    const groups = groupAtomicPugMessages(history);
    for (let i = 0; i < groups.length; i += 1) {
      const rendered = renderPugMessages(groups[i], {
        toolNameMap,
        includeHeader: i === 0,
        includeFooter: false,
      });
      if (!rendered) continue;
      units.push(i > 0 ? `\n\n${rendered}` : rendered);
    }
    const trailingParts = [];
    for (const msg of trailing) {
      const t = String(msg.content ?? "");
      if (t) trailingParts.push(t);
    }
    trailingPlain = trailingParts.join("\n\n");
  }

  const note = multiTurn && units.length ? PUG_REPLAY_SEMANTIC_NOTE : "";
  const control = [note, trimmedCtrl].filter(Boolean).join("\n\n");
  if (pinControl && trimmedCtrl && safeLimit > 0) {
    // Reserve room for the whole tool prompt before the most recent user
    // input. Spill only the head of a large input into history, never a
    // fraction of a JSON schema or of the invocation grammar.
    const room = safeLimit - Buffer.byteLength(control) - 4;
    if (room < 4) {
      throw Object.assign(new Error("Tool definitions exceed the final prompt budget."), { status: 400 });
    }
    if (Buffer.byteLength(trailingPlain) > room) {
      const { head, tail } = splitUtf8Tail(trailingPlain, room);
      if (units.length) units.push("\n\n");
      units.push(head);
      trailingPlain = tail;
    }
  }
  const suffix = [control, trailingPlain].filter(Boolean).join("\n\n");
  const finalSuffix = suffix && units.length ? `\n\n${suffix}` : suffix;

  const { prefixChunks, finalPrompt } = packTextUnits(units, finalSuffix, safeLimit, chunkBudget, chunkHeader);
  return {
    prefixChunks,
    finalPrompt,
    images,
    multiTurn,
  };
}
