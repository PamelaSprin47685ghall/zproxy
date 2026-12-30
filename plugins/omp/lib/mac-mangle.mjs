// Client-side repair for Gemini Mac markdown post-processing.
//
// Gemini Mac rewrites bare URLs into "[url](url)", "<X>" generics into
// "[https://www.google.com/search?q=X](https://www.google.com/search?q=X)",
// "(X)" groups into "(https://www.google.com/search?q=X)" and some dotted
// identifiers into "[invalid URL]". Fenced code blocks are not rewritten, so
// mac-hermes / mac-xml turns ask the model to wrap tool calls in 4-backtick
// fences. This module strips those wrapper fences before in-band tool parsing
// and best-effort unmangles whatever still got rewritten.

const BT = String.fromCharCode(96);
const FENCE_LINE = /^[ \t]*(`{3,})([^`]*)$/;
const TOOL_OPEN = /^[ \t]*<(?:tool_call[\s>]|invoke[\s>])/;
const TOOL_CLOSE = /<\/tool_call\s*>|<\/invoke\s*>/g;
const TOOL_OPEN_ANY = /<tool_call\s*>|<invoke[\s>]/g;
const SAME_LINE_FENCE_TOOL_OPEN = /^[ \t]*(`{3,})[ \t]*<(?:tool_call[\s>]|invoke[\s>])[^`]*$/;
const HERMES_OPEN_ONLY = /^[ \t]*<tool_call\s*>[ \t]*$/;
const HERMES_CLOSE_START = /^[ \t]*<\/tool_call\s*>/;

export const MAC_TOOL_FENCE_INSTRUCTION =
  "Wrap every tool call in a 4-backtick fenced code block: write a line containing exactly four backticks, then the "
  + "<tool_call>...</tool_call> or <invoke ...>...</invoke> block, then a line containing exactly four backticks. "
  + "Always write those 4-backtick fence lines verbatim in your output, including when you emit several calls.";

export function isMacDialectProvider(provider) {
  return provider === "mac-hermes" || provider === "mac-xml";
}

function fenceInfo(line) {
  const m = FENCE_LINE.exec(line);
  if (!m) return null;
  return { len: m[1].length, info: m[2].trim() };
}

function countMatches(text, re) {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(text)) n++;
  return n;
}


// Gemini Mac sometimes quotes the tool tags themselves with inline backticks
// (``<tool_call>`` ... ``</tool_call>``) instead of fencing the block. The
// hermes scanner then reads those backticks as part of the JSON body, fails to
// parse it and silently drops the call, leaving the quote backticks behind
// (they join into ```` lines). Unwrap a line that is only a backtick-quoted
// tool tag so the call parses normally.
const QUOTED_TOOL_TAG = /(`{1,6})[ \t]*(<\/?(?:tool_call|invoke|parameter)\b[^>\n]*>)[ \t]*(`{1,6})/g;
const QUOTED_TOOL_TAG_OPEN = /(`{1,6})[ \t]*(<(?:tool_call|invoke|parameter)\b[^>\n]*>)/g;
const QUOTED_TOOL_TAG_CLOSE = /(<(?:\/tool_call|\/invoke|\/parameter)\s*>)[ \t]*(`{1,6})/g;

export function unwrapQuotedToolTagLine(line) {
  if (typeof line !== "string" || !line.includes(BT)) return line;
  if (!/<(?:\/?(?:tool_call|invoke|parameter))\b/.test(line)) return line;
  let out = line;
  for (let i = 0; i < 4; i++) {
    const next = out
      .replace(QUOTED_TOOL_TAG, "$2")
      .replace(QUOTED_TOOL_TAG_OPEN, "$2")
      .replace(QUOTED_TOOL_TAG_CLOSE, "$1");
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Line-based streaming stripper. Removes 4-backtick (or slipped 3-backtick)
 * fence lines that wrap <tool_call> / <invoke> blocks. Fence lines inside a
 * tool block (e.g. nested 3-backtick code in write/edit/bash arguments) and
 * ordinary prose code blocks are preserved. Lines are held only while a
 * decision needs the following non-blank line, so fences split across deltas
 * are handled.
 */
export function createToolFenceStripper() {
  let pending = ""; // partial line without newline
  let held = []; // undecided lines starting with a candidate opener fence
  let wrapper = null; // { len }
  let depth = 0; // open tool blocks inside the wrapper
  let proseFence = 0; // length of an open prose code fence (0 outside)
  let expectInnerFence = false; // right after standalone <tool_call>
  let innerFence = null; // { len } for an inner code fence wrapping JSON inside <tool_call>
  let innerHeld = []; // candidate closing fence lines right before </tool_call>

  const trackTools = (line) => {
    depth += countMatches(line, TOOL_OPEN_ANY);
    depth -= countMatches(line, TOOL_CLOSE);
    if (depth < 0) depth = 0;
  };

  const flushInnerHeld = (out) => {
    for (const h of innerHeld) out.push(h.line + h.eol);
    innerHeld = [];
  };

  const emitToolBodyLine = (line, eol, fence, out) => {
    if (expectInnerFence) {
      if (line.trim() === "") {
        out.push(line + eol);
        return;
      }
      expectInnerFence = false;
      if (fence && fence.len >= 3) {
        innerFence = { len: fence.len };
        return; // drop inner opening code fence inside <tool_call>
      }
    }
    if (innerHeld.length > 0) {
      if (line.trim() === "") {
        innerHeld.push({ line, eol });
        return;
      }
      if (HERMES_CLOSE_START.test(line)) {
        // Drop innerHeld[0] (the closing inner code fence) and keep any blank lines after it.
        for (let i = 1; i < innerHeld.length; i++) out.push(innerHeld[i].line + innerHeld[i].eol);
        innerHeld = [];
        innerFence = null;
        out.push(line + eol);
        trackTools(line);
        return;
      }
      flushInnerHeld(out);
    }
    if (innerFence && fence && fence.len >= innerFence.len && fence.info === "") {
      innerHeld = [{ line, eol }];
      return;
    }
    if (HERMES_OPEN_ONLY.test(line)) {
      expectInnerFence = true;
    } else if (HERMES_CLOSE_START.test(line)) {
      expectInnerFence = false;
      innerFence = null;
    }
    out.push(line + eol);
    trackTools(line);
  };

  const decideHeld = (line, out) => {
    if (proseFence === 0 && TOOL_OPEN.test(line)) {
      wrapper = { len: held[0].fence.len };
      depth = 0;
      for (let i = 1; i < held.length; i++) out.push(held[i].line + held[i].eol);
    } else {
      for (const h of held) out.push(h.line + h.eol);
      // The held fence opened (or closed) an ordinary prose code block.
      const f = held[0].fence;
      if (proseFence === 0) proseFence = f.len;
      else if (f.len >= proseFence && f.info === "") proseFence = 0;
    }
    held = [];
  };

  const processLine = (rawLine, eol, out) => {
    const sameLineMatch = (!wrapper && proseFence === 0 && held.length === 0)
      ? SAME_LINE_FENCE_TOOL_OPEN.exec(rawLine)
      : null;
    const line = unwrapQuotedToolTagLine(rawLine);
    const fence = fenceInfo(line);
    if (sameLineMatch) {
      wrapper = { len: sameLineMatch[1].length };
      depth = 0;
      emitToolBodyLine(line, eol, fence, out);
      return;
    }
    if (held.length > 0) {
      if (line.trim() === "") {
        held.push({ line, eol });
        return;
      }
      decideHeld(line, out);
      if (wrapper) {
        emitToolBodyLine(line, eol, fence, out);
        return;
      }
    } else if (wrapper) {
      if (fence && fence.len >= wrapper.len && fence.info === "" && depth === 0) {
        flushInnerHeld(out);
        expectInnerFence = false;
        innerFence = null;
        wrapper = null;
        return; // drop closing wrapper fence
      }
      emitToolBodyLine(line, eol, fence, out);
      return;
    }
    if (expectInnerFence || innerFence || innerHeld.length > 0) {
      emitToolBodyLine(line, eol, fence, out);
      return;
    }
    if (fence && fence.len >= 3) {
      if (proseFence > 0 && fence.len >= proseFence && fence.info === "") {
        proseFence = 0;
        out.push(line + eol);
        return;
      }
      held = [{ line, eol, fence }];
      return;
    }
    if (proseFence === 0 && HERMES_OPEN_ONLY.test(line)) {
      expectInnerFence = true;
    }
    out.push(line + eol);
    if (wrapper) trackTools(line);
  };

  return {
    push(chunk) {
      if (typeof chunk !== "string" || chunk === "") return "";
      const out = [];
      pending += chunk;
      let idx;
      while ((idx = pending.indexOf("\n")) !== -1) {
        let line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        let eol = "\n";
        if (line.endsWith("\r")) { line = line.slice(0, -1); eol = "\r\n"; }
        processLine(line, eol, out);
      }
      return out.join("");
    },
    flush() {
      const out = [];
      if (pending !== "") {
        let line = pending;
        pending = "";
        let cr = "";
        if (line.endsWith("\r")) { line = line.slice(0, -1); cr = "\r"; }
        processLine(line, "", out);
        if (cr) out.push(cr);
      }
      flushInnerHeld(out);
      if (held.length > 0) {
        if (wrapper && depth === 0 && held.length === 1 && held[0].fence.len >= wrapper.len && held[0].fence.info === "") {
          wrapper = null;
        } else {
          for (const h of held) out.push(h.line + h.eol);
        }
        held = [];
      }
      wrapper = null;
      depth = 0;
      proseFence = 0;
      expectInnerFence = false;
      innerFence = null;
      return out.join("");
    },
  };
}

export function stripToolCallFences(text) {
  if (typeof text !== "string" || !text.includes(BT)) return text;
  const s = createToolFenceStripper();
  return s.push(text) + s.flush();
}

const GOOGLE = "https?:\\/\\/(?:www\\.)?google\\.com\\/search\\?q=";
const GOOGLE_LINK = new RegExp("\\[(" + GOOGLE + "([^\\]\\s]*))\\]\\(\\1\\)", "g");
const GOOGLE_PAREN = new RegExp("(?<=\\])\\((" + GOOGLE + "([^)\\s]*))\\)", "g");
const GOOGLE_BARE_PAREN = new RegExp("(?<!\\])\\((" + GOOGLE + "([^)\\s]*))\\)", "g");
const URL_LINK = /\[(https?:\/\/[^\]\s]+)\]\((https?:\/\/[^)\s]+)\)/g;
const DOMAIN_LINK = /\[((?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#][^\]\s]*)?)\]\((https?:\/\/)([^)\s]+)\)/gi;

function decodeQuery(q) {
  try {
    return decodeURIComponent(q);
  } catch {
    return null;
  }
}

function restoreGoogle(source, offset, x) {
  if (/^https?:\/\//i.test(x)) return x;
  if (offset > 0 && source[offset - 1] === "<") return x;
  return "<" + x + ">";
}

/** Conservative prose repair: only google.com/search rewrites. */
export function unmangleProse(text) {
  if (typeof text !== "string" || !text.includes("google.com/search?q=")) return text;
  let out = text.replace(GOOGLE_LINK, (m, _url, q, offset, source) => {
    const x = decodeQuery(q);
    return x == null ? m : restoreGoogle(source, offset, x);
  });
  out = out.replace(GOOGLE_PAREN, (m, _url, q) => {
    const x = decodeQuery(q);
    return x == null ? m : "(" + x + ")";
  });
  return out;
}

/** Best-effort repair inside tool-call arguments. */
export function unmangleToolArgument(text) {
  if (typeof text !== "string") return text;
  let out = unmangleProse(text);
  if (out.includes("google.com/search?q=")) {
    out = out.replace(GOOGLE_BARE_PAREN, (m, _url, q) => {
      const x = decodeQuery(q);
      return x == null ? m : "(" + x + ")";
    });
  }
  if (out.includes("](")) {
    out = out.replace(URL_LINK, (m, label, url) => (label === url && !/google\.com\/search\?/.test(url) ? url : m));
    out = out.replace(DOMAIN_LINK, (m, label, _scheme, rest) => (label === rest ? label : m));
  }
  return out;
}

export function unmangleToolValue(value) {
  if (typeof value === "string") return unmangleToolArgument(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((v) => {
      const u = unmangleToolValue(v);
      if (u !== v) changed = true;
      return u;
    });
    return changed ? next : value;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const u = unmangleToolValue(v);
      if (u !== v) changed = true;
      next[k] = u;
    }
    return changed ? next : value;
  }
  return value;
}

function unmangleToolCallBlock(block) {
  if (!block || block.type !== "toolCall") return block;
  let changed = false;
  const next = { ...block };
  if (block.arguments && typeof block.arguments === "object") {
    const args = unmangleToolValue(block.arguments);
    if (args !== block.arguments) { next.arguments = args; changed = true; }
  } else if (typeof block.arguments === "string") {
    const args = unmangleToolArgument(block.arguments);
    if (args !== block.arguments) { next.arguments = args; changed = true; }
  }
  if (typeof block.partialArgs === "string") {
    const p = unmangleToolArgument(block.partialArgs);
    if (p !== block.partialArgs) { next.partialArgs = p; changed = true; }
  }
  return changed ? next : block;
}

export function unmangleAssistantMessage(message, { toolArguments = true } = {}) {
  if (!message || !Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    if (!block || typeof block !== "object") return block;
    if (block.type === "text" && typeof block.text === "string") {
      const t = unmangleProse(block.text);
      if (t !== block.text) { changed = true; return { ...block, text: t }; }
      return block;
    }
    if (toolArguments && block.type === "toolCall") {
      const b = unmangleToolCallBlock(block);
      if (b !== block) changed = true;
      return b;
    }
    return block;
  });
  return changed ? { ...message, content } : message;
}

/**
 * Streaming IR transform placed BEFORE in-band tool parsing: strips wrapper
 * fence lines from text deltas. Handles fences split across deltas.
 */
export async function* stripToolFenceEvents(events) {
  const strippers = new Map();
  const get = (index) => {
    const key = index ?? 0;
    if (!strippers.has(key)) strippers.set(key, { s: createToolFenceStripper(), out: "" });
    return strippers.get(key);
  };
  const flushAll = function* (partial) {
    for (const [index, st] of strippers) {
      const tail = st.s.flush();
      st.out += tail;
      if (tail) yield { type: "text_delta", contentIndex: index, delta: tail, partial };
    }
    strippers.clear();
  };
  const fixMessage = (message) => {
    if (!message || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (block?.type === "text" && typeof block.text === "string") {
        const t = stripToolCallFences(block.text);
        if (t !== block.text) { changed = true; return { ...block, text: t }; }
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  };
  for await (const event of events) {
    if (!event || typeof event !== "object") { yield event; continue; }
    if (event.type === "text_start") {
      strippers.set(event.contentIndex ?? 0, { s: createToolFenceStripper(), out: "" });
      yield event;
      continue;
    }
    if (event.type === "text_delta") {
      const st = get(event.contentIndex);
      const delta = st.s.push(typeof event.delta === "string" ? event.delta : "");
      st.out += delta;
      if (delta) yield { ...event, delta };
      continue;
    }
    if (event.type === "text_end") {
      const key = event.contentIndex ?? 0;
      const st = strippers.get(key);
      if (st) {
        const tail = st.s.flush();
        st.out += tail;
        strippers.delete(key);
        if (tail) yield { type: "text_delta", contentIndex: event.contentIndex, delta: tail, partial: event.partial };
        yield typeof event.content === "string" ? { ...event, content: st.out } : event;
        continue;
      }
      yield event;
      continue;
    }
    if (event.type === "done" || event.type === "error") {
      yield* flushAll(event.partial ?? event.message ?? event.error);
      let next = event;
      if (event.message) { const m = fixMessage(event.message); if (m !== event.message) next = { ...next, message: m }; }
      if (event.error && typeof event.error === "object") { const m = fixMessage(event.error); if (m !== event.error) next = { ...next, error: m }; }
      if (event.partial) { const m = fixMessage(event.partial); if (m !== event.partial) next = { ...next, partial: m }; }
      yield next;
      continue;
    }
    yield event;
  }
}

/**
 * Streaming IR transform placed AFTER in-band tool parsing (or directly on
 * provider events when no tools are declared). Prose text deltas are buffered
 * per text block so patterns spanning deltas are repaired; tool arguments are
 * repaired on toolcall_end and re-serialized as one canonical delta.
 */
export async function* unmangleIrEvents(events, { toolArguments = true } = {}) {
  const buffers = new Map();
  const serializeArgs = (toolCall) => {
    const args = toolCall?.arguments;
    if (args && typeof args === "object" && typeof args.__raw === "string" && Object.keys(args).every((k) => k === "__raw")) return args.__raw;
    try { return JSON.stringify(args ?? {}); } catch { return "{}"; }
  };
  for await (const event of events) {
    if (!event || typeof event !== "object") { yield event; continue; }
    const key = event.contentIndex ?? 0;
    if (event.type === "text_start") {
      buffers.set(key, { text: "", start: event });
      continue;
    }
    if (event.type === "text_delta") {
      if (buffers.has(key)) {
        buffers.get(key).text += typeof event.delta === "string" ? event.delta : "";
        buffers.get(key).last = event;
        continue;
      }
      const d = typeof event.delta === "string" ? unmangleProse(event.delta) : event.delta;
      yield d === event.delta ? event : { ...event, delta: d };
      continue;
    }
    if (event.type === "text_end") {
      if (buffers.has(key)) {
        const b = buffers.get(key);
        buffers.delete(key);
        if (typeof event.content === "string" && event.content.length >= b.text.length) b.text = event.content;
        const text = unmangleProse(b.text);
        yield b.start;
        if (text) yield { type: "text_delta", contentIndex: event.contentIndex, delta: text, partial: event.partial };
        yield text === event.content ? event : { ...event, content: text };
        continue;
      }
      yield event;
      continue;
    }
    if (event.type === "toolcall_end" && toolArguments && event.toolCall) {
      const tc = unmangleToolCallBlock(event.toolCall);
      if (tc !== event.toolCall) {
        yield { ...event, toolCall: tc };
        continue;
      }
      yield event;
      continue;
    }
    if (event.type === "toolcall_delta" && toolArguments) {
      // Deltas are replaced by the canonical delta emitted by the normalizer
      // at toolcall_end for in-band dialects; pass through otherwise.
      yield event;
      continue;
    }
    if (event.type === "done" || event.type === "error") {
      for (const [index, b] of buffers) {
        const text = unmangleProse(b.text);
        yield b.start;
        if (text) yield { type: "text_delta", contentIndex: index, delta: text, partial: b.last?.partial };
      }
      buffers.clear();
      const msg = event.message ? unmangleAssistantMessage(event.message, { toolArguments }) : event.message;
      const err = event.error && typeof event.error === "object" ? unmangleAssistantMessage(event.error, { toolArguments }) : event.error;
      let next = event;
      if (msg !== event.message) next = { ...next, message: msg };
      if (err !== event.error) next = { ...next, error: err };
      yield next;
      continue;
    }
    yield event;
  }
}

export function canonicalToolDelta(toolCall) {
  const args = toolCall?.arguments;
  if (args && typeof args === "object" && typeof args.__raw === "string" && Object.keys(args).every((k) => k === "__raw")) return args.__raw;
  try { return JSON.stringify(args ?? {}); } catch { return "{}"; }
}

/**
 * Hard safeguard: once a response contains a tool call, nothing may follow the
 * tool calls. Text blocks that come after the first tool call (trailing fences,
 * stray backticks, commentary) are dropped, while text before the first tool
 * call and later tool calls are kept. A message with tool calls finishes as
 * "toolUse" (wire finish_reason "tool_calls") unless it was cut by length or
 * ended in error/abort.
 */
export function truncateAfterToolCalls(message) {
  if (!message || !Array.isArray(message.content)) return message;
  const first = message.content.findIndex((b) => b?.type === "toolCall");
  if (first === -1) return message;
  let changed = false;
  const content = message.content.map((block, i) => {
    // Blank rather than remove: content indexes of later tool calls must stay
    // stable, otherwise the terminal guard re-emits them as duplicates.
    if (i > first && block?.type === "text" && block.text !== "") { changed = true; return { ...block, text: "" }; }
    return block;
  });
  let next = changed ? { ...message, content } : message;
  const reason = next.stopReason;
  if (reason !== "toolUse" && reason !== "length" && reason !== "error" && reason !== "aborted") {
    next = { ...next, stopReason: "toolUse" };
  }
  return next;
}

export async function* truncateAfterToolCallEvents(events) {
  let sawTool = false;
  const openBeforeTool = new Set();
  const suppressed = new Set();
  for await (const event of events) {
    if (!event || typeof event !== "object") { yield event; continue; }
    if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
      sawTool = true;
      yield event;
      continue;
    }
    if (event.type === "text_start") {
      const key = event.contentIndex ?? 0;
      if (sawTool) { suppressed.add(key); continue; }
      openBeforeTool.add(key);
      yield event;
      continue;
    }
    if (event.type === "text_delta" || event.type === "text_end") {
      const key = event.contentIndex ?? 0;
      if (suppressed.has(key) || (sawTool && !openBeforeTool.has(key))) {
        if (event.type === "text_end") suppressed.delete(key);
        continue;
      }
      if (event.type === "text_end") openBeforeTool.delete(key);
      yield event;
      continue;
    }
    if (event.type === "done" || event.type === "error") {
      let next = event;
      if (event.message) {
        const m = truncateAfterToolCalls(event.message);
        if (m !== event.message) next = { ...next, message: m };
        if (m?.stopReason === "toolUse" && next.reason && next.reason !== "toolUse" && next.reason !== "length") {
          next = { ...next, reason: "toolUse" };
        }
      }
      if (event.error && typeof event.error === "object") {
        const m = truncateAfterToolCalls(event.error);
        if (m !== event.error) next = { ...next, error: m };
      }
      yield next;
      continue;
    }
    yield event;
  }
}
