// Client-side thinking-tag sanitization and outbound defused-thinking restoration.
// Neutralizes three interacting upstream OMP bugs without modifying vendor/omp:
// 1. Outbound: local OMP's tool-markup-defuse injects \u200b into THINKING_MARKUP
//    inside replayed reasoning_content / content before requests reach zproxy.
// 2. Incoming thinking_delta: upstream wrapLeakedThinkingStream never scans
//    thinking_delta for leaked </think> or <\u200b/think> tags.
// 3. Incoming text_delta: <\u200b/think> in visible text slips past ThinkingInbandScanner
//    and is later resurrected into </think> by local OMP's restoreReplyText().

const ZWSP = "\u200b";
const BACKTICK = "\x60";

// Exact THINKING_MARKUP set from vendor/omp packages/ai/src/dialect/thinking.ts
// plus closing </thinking> / </scratchpad> for completeness.
// Deliberately excludes DeepSeek <｜...｜> encoder tokens and tool-call markup.
const DEFUSED_ANGLE_RE = /<\u200b+(?=(?:\/?(?:think|thinking|scratchpad)>|\|channel>thought\n|\|channel\|>analysis<\|message\|>))/gu;
const DEFUSED_FENCE_RE = /\x60\u200b+(?=\x60\x60thinking\n)/gu;

// Matches leaked thinking tags (raw or \u200b-defused) inside thinking blocks.
const THINKING_TAG_RE = /<\u200b*\/?(?:think|thinking|scratchpad)>/gu;

const THINKING_TAILS = [
  "think>",
  "/think>",
  "thinking>",
  "/thinking>",
  "scratchpad>",
  "/scratchpad>",
];

const DEFUSED_ANGLE_TAILS = [
  ...THINKING_TAILS,
  "|channel>thought\n",
  "|channel|>analysis<|message|>",
];

const DEFUSED_FENCE_TAILS = ["\x60\x60thinking\n"];

function isTagPrefix(tail, opener, tails) {
  if (!tail.startsWith(opener)) return false;
  let i = opener.length;
  while (i < tail.length && tail[i] === ZWSP) i += 1;
  const rest = tail.slice(i);
  if (rest.length === 0) return true;
  for (const target of tails) {
    if (target.length > rest.length && target.startsWith(rest)) return true;
  }
  return false;
}

/**
 * Restore \u200b-defused THINKING_MARKUP tokens back to their literal form.
 * Fast-path O(1) scan when no \u200b is present; never touches DeepSeek <｜...｜>
 * encoder tokens or tool-call markup.
 */
export function restoreDefusedThinkingMarkup(text) {
  if (typeof text !== "string" || !text.includes(ZWSP)) return text;
  let next = text.replace(DEFUSED_ANGLE_RE, "<");
  if (next.includes(ZWSP)) next = next.replace(DEFUSED_FENCE_RE, BACKTICK);
  return next;
}

function sanitizeMessageParts(parts) {
  let changed = false;
  const next = parts.map((part) => {
    if (!part || typeof part !== "object") return part;
    if (part.type === "text" && typeof part.text === "string") {
      const restored = restoreDefusedThinkingMarkup(part.text);
      if (restored !== part.text) {
        changed = true;
        return { ...part, text: restored };
      }
    } else if (part.type === "thinking" && typeof part.thinking === "string") {
      const restored = restoreDefusedThinkingMarkup(part.thinking);
      if (restored !== part.thinking) {
        changed = true;
        return { ...part, thinking: restored };
      }
    }
    return part;
  });
  return changed ? next : parts;
}

function sanitizeReasoningDetails(details) {
  let changed = false;
  const next = details.map((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.text !== "string") return entry;
    const restored = restoreDefusedThinkingMarkup(entry.text);
    if (restored === entry.text) return entry;
    changed = true;
    return { ...entry, text: restored };
  });
  return changed ? next : details;
}

/**
 * Restore \u200b-defused thinking markup in outbound chat-completion message fields
 * (reasoning_content, reasoning, reasoning_details, thinking/text content parts).
 * Never touches tool_calls / function arguments or DeepSeek <｜...｜> tokens.
 * Returns the original object untouched when nothing contains \u200b.
 */
export function sanitizeOutboundRequest(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body;
  let messagesChanged = false;
  const nextMessages = body.messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    let copy = null;
    if (typeof msg.reasoning_content === "string") {
      const restored = restoreDefusedThinkingMarkup(msg.reasoning_content);
      if (restored !== msg.reasoning_content) {
        copy ??= { ...msg };
        copy.reasoning_content = restored;
      }
    }
    if (typeof msg.reasoning === "string") {
      const restored = restoreDefusedThinkingMarkup(msg.reasoning);
      if (restored !== msg.reasoning) {
        copy ??= { ...msg };
        copy.reasoning = restored;
      }
    }
    if (Array.isArray(msg.reasoning_details)) {
      const restored = sanitizeReasoningDetails(msg.reasoning_details);
      if (restored !== msg.reasoning_details) {
        copy ??= { ...msg };
        copy.reasoning_details = restored;
      }
    }
    if (typeof msg.content === "string") {
      const restored = restoreDefusedThinkingMarkup(msg.content);
      if (restored !== msg.content) {
        copy ??= { ...msg };
        copy.content = restored;
      }
    } else if (Array.isArray(msg.content)) {
      const restored = sanitizeMessageParts(msg.content);
      if (restored !== msg.content) {
        copy ??= { ...msg };
        copy.content = restored;
      }
    }
    if (copy) {
      messagesChanged = true;
      return copy;
    }
    return msg;
  });
  return messagesChanged ? { ...body, messages: nextMessages } : body;
}

function findHoldStart(text, matchPrefix) {
  for (let i = text.lastIndexOf("<"); i !== -1; i = i > 0 ? text.lastIndexOf("<", i - 1) : -1) {
    const tail = text.slice(i);
    if (tail.length > 48) break;
    if (matchPrefix(tail)) return i;
  }
  return -1;
}

function findDefusedHoldStart(text) {
  let hold = findHoldStart(text, (tail) => isTagPrefix(tail, "<", DEFUSED_ANGLE_TAILS));
  for (let i = text.lastIndexOf(BACKTICK); i !== -1; i = i > 0 ? text.lastIndexOf(BACKTICK, i - 1) : -1) {
    if (hold !== -1 && i < hold) break;
    const tail = text.slice(i);
    if (tail.length > 16) break;
    if (isTagPrefix(tail, BACKTICK, DEFUSED_FENCE_TAILS)) {
      hold = hold === -1 ? i : Math.min(hold, i);
      break;
    }
  }
  return hold;
}

/**
 * Streaming-safe stripper for leaked <think>/</think> (raw or \u200b-defused)
 * inside thinking_delta streams. Handles arbitrary chunk boundaries and removes
 * the stray newline of standalone tag lines cleanly without disturbing prose.
 */
export function createThinkingTagStripper() {
  let pending = "";
  let atLineStart = true;
  let swallowNextNewline = false;

  const consume = (input, isFinal) => {
    if (input.length === 0) return "";
    let out = "";
    let pos = 0;

    while (pos < input.length) {
      if (swallowNextNewline) {
        if (input[pos] === "\r" && input[pos + 1] === "\n") {
          pos += 2;
          swallowNextNewline = false;
          continue;
        }
        if (input[pos] === "\n") {
          pos += 1;
          swallowNextNewline = false;
          continue;
        }
        if (input[pos] === "\r" && !isFinal && pos === input.length - 1) {
          pending = "\r";
          return out;
        }
        swallowNextNewline = false;
      }

      const lt = input.indexOf("<", pos);
      if (lt === -1) {
        const piece = input.slice(pos);
        out += piece;
        if (piece.length > 0) atLineStart = piece.endsWith("\n");
        return out;
      }

      if (lt > pos) {
        const piece = input.slice(pos, lt);
        out += piece;
        atLineStart = piece.endsWith("\n");
        pos = lt;
      }

      THINKING_TAG_RE.lastIndex = pos;
      const match = THINKING_TAG_RE.exec(input);
      if (match && match.index === pos) {
        pos += match[0].length;
        if (atLineStart) swallowNextNewline = true;
        continue;
      }

      const tail = input.slice(pos);
      if (!isFinal && tail.length <= 24 && isTagPrefix(tail, "<", THINKING_TAILS)) {
        pending = tail;
        return out;
      }

      out += "<";
      atLineStart = false;
      pos += 1;
    }

    return out;
  };

  return {
    feed(chunk) {
      if (typeof chunk !== "string" || chunk.length === 0) return "";
      if (pending.length === 0 && !swallowNextNewline && !chunk.includes("<")) {
        atLineStart = chunk.endsWith("\n");
        return chunk;
      }
      const combined = pending + chunk;
      pending = "";
      return consume(combined, false);
    },
    flush() {
      if (pending.length === 0) {
        swallowNextNewline = false;
        return "";
      }
      const combined = pending;
      pending = "";
      return consume(combined, true);
    },
  };
}

/** Strip leaked thinking tags from a complete thinking string. */
export function stripThinkingTags(text) {
  if (typeof text !== "string" || !text.includes("<")) return text;
  const stripper = createThinkingTagStripper();
  return stripper.feed(text) + stripper.flush();
}

/**
 * Streaming-safe restorer for \u200b-defused THINKING_MARKUP inside text_delta
 * streams. Runs BEFORE wrapLeakedThinkingStream so ThinkingInbandScanner sees
 * literal </think> / <think> instead of letting <\u200b/think> slip through
 * and get resurrected by local OMP's restoreReplyText().
 */
export function createDefusedThinkingRestorer() {
  let pending = "";
  return {
    feed(chunk) {
      if (typeof chunk !== "string" || chunk.length === 0) return "";
      if (pending.length === 0 && !chunk.includes("<") && !chunk.includes(BACKTICK)) {
        return chunk;
      }
      const combined = pending + chunk;
      pending = "";
      const restored = restoreDefusedThinkingMarkup(combined);
      const hold = findDefusedHoldStart(restored);
      if (hold === -1) return restored;
      pending = restored.slice(hold);
      return restored.slice(0, hold);
    },
    flush() {
      if (pending.length === 0) return "";
      const tail = restoreDefusedThinkingMarkup(pending);
      pending = "";
      return tail;
    },
  };
}

function sanitizeMessageContent(message) {
  if (!Array.isArray(message?.content)) return message;
  let changed = false;
  const next = message.content.map((block) => {
    if (!block || typeof block !== "object") return block;
    if (block.type === "thinking" && typeof block.thinking === "string") {
      const clean = stripThinkingTags(block.thinking);
      if (clean !== block.thinking) {
        changed = true;
        return { ...block, thinking: clean };
      }
    } else if (block.type === "text" && typeof block.text === "string") {
      const clean = restoreDefusedThinkingMarkup(block.text);
      if (clean !== block.text) {
        changed = true;
        return { ...block, text: clean };
      }
    }
    return block;
  });
  return changed ? { ...message, content: next } : message;
}

/**
 * Protocol-agnostic IR filter placed right BEFORE wrapLeakedThinkingStream
 * in local-codec.mjs:
 * - Strips leaked raw/\u200b-defused </think> tags from thinking_delta & thinking blocks (Bug 2)
 * - Restores \u200b-defused THINKING_MARKUP in text_delta & text blocks so
 *   wrapLeakedThinkingStream catches and drops/heals them before local OMP's
 *   restoreReplyText() can resurrect them (Bug 3)
 */
export async function* sanitizeThinkingIrEvents(events) {
  const thinkingStrippers = new Map();
  const textRestorers = new Map();

  const getThinkingStripper = (index) => {
    let s = thinkingStrippers.get(index);
    if (!s) {
      s = createThinkingTagStripper();
      thinkingStrippers.set(index, s);
    }
    return s;
  };

  const getTextRestorer = (index) => {
    let r = textRestorers.get(index);
    if (!r) {
      r = createDefusedThinkingRestorer();
      textRestorers.set(index, r);
    }
    return r;
  };

  for await (const event of events) {
    if (event.type === "thinking_delta") {
      const clean = getThinkingStripper(event.contentIndex).feed(event.delta);
      if (clean.length > 0) {
        yield clean === event.delta ? event : { ...event, delta: clean };
      }
      continue;
    }

    if (event.type === "thinking_end") {
      const stripper = thinkingStrippers.get(event.contentIndex);
      if (stripper) {
        const tail = stripper.flush();
        thinkingStrippers.delete(event.contentIndex);
        if (tail.length > 0) {
          yield { type: "thinking_delta", contentIndex: event.contentIndex, delta: tail, partial: event.partial };
        }
      }
      const nextPartial = sanitizeMessageContent(event.partial);
      const nextContent = typeof event.content === "string" ? stripThinkingTags(event.content) : event.content;
      if (nextPartial !== event.partial || nextContent !== event.content) {
        yield { ...event, partial: nextPartial, ...(event.content !== undefined ? { content: nextContent } : {}) };
      } else {
        yield event;
      }
      continue;
    }

    if (event.type === "text_delta") {
      const clean = getTextRestorer(event.contentIndex).feed(event.delta);
      if (clean.length > 0) {
        yield clean === event.delta ? event : { ...event, delta: clean };
      }
      continue;
    }

    if (event.type === "text_end") {
      const restorer = textRestorers.get(event.contentIndex);
      if (restorer) {
        const tail = restorer.flush();
        textRestorers.delete(event.contentIndex);
        if (tail.length > 0) {
          yield { type: "text_delta", contentIndex: event.contentIndex, delta: tail, partial: event.partial };
        }
      }
      const nextPartial = sanitizeMessageContent(event.partial);
      const nextContent = typeof event.content === "string" ? restoreDefusedThinkingMarkup(event.content) : event.content;
      if (nextPartial !== event.partial || nextContent !== event.content) {
        yield { ...event, partial: nextPartial, ...(event.content !== undefined ? { content: nextContent } : {}) };
      } else {
        yield event;
      }
      continue;
    }

    if (event.type === "done" || event.type === "error") {
      const terminal = event.type === "done" ? event.message : event.error;
      const nextTerminal = sanitizeMessageContent(terminal);
      for (const [index, stripper] of thinkingStrippers) {
        const tail = stripper.flush();
        if (tail.length > 0) {
          yield { type: "thinking_delta", contentIndex: index, delta: tail, partial: nextTerminal };
        }
      }
      thinkingStrippers.clear();
      for (const [index, restorer] of textRestorers) {
        const tail = restorer.flush();
        if (tail.length > 0) {
          yield { type: "text_delta", contentIndex: index, delta: tail, partial: nextTerminal };
        }
      }
      textRestorers.clear();
      if (nextTerminal !== terminal) {
        yield event.type === "done" ? { ...event, message: nextTerminal } : { ...event, error: nextTerminal };
      } else {
        yield event;
      }
      continue;
    }

    yield event;
  }
}
