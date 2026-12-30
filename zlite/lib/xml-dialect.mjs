// Neutral XML in-band tool-dialect codec, JSON toolcall_delta normalizer,
// and bounded canonical assistant LRU map.
// Shared across remote-gemini-web, local-codec, and agy-fix with zero subsystem coupling.

const MAX_CANONICAL_ENTRIES = 64;

/**
 * Parse `omp`'s rendered `<tools>\n{...}\n</tools>` JSONL catalog directly from
 * `systemText` so XML canonicalization always has exact `{ name, parameters }`
 * schemas even when `AgyHost.step` runs outside an `Agent` context.
 */
export function extractInbandToolsFromSystem(systemText) {
  if (typeof systemText !== "string" || !systemText) return [];
  const openIdx = systemText.lastIndexOf("<tools>");
  if (openIdx === -1) return [];
  const bodyStart = openIdx + "<tools>".length;
  const closeIdx = systemText.indexOf("</tools>", bodyStart);
  if (closeIdx === -1) return [];
  const tools = [];
  for (const line of systemText.slice(bodyStart, closeIdx).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    try {
      const parsed = JSON.parse(trimmed);
      const fn = parsed?.function ?? parsed;
      if (typeof fn?.name === "string" && fn.name) {
        tools.push({
          name: fn.name,
          description: typeof fn.description === "string" ? fn.description : "",
          parameters:
            fn.parameters && typeof fn.parameters === "object"
              ? fn.parameters
              : { type: "object", properties: {} },
        });
      }
    } catch {
      // Skip malformed lines.
    }
  }
  return tools;
}

function isOnlyRawArgs(args) {
  for (const key in args) {
    if (key !== "__raw") return false;
  }
  return true;
}

function serializeToolCallArguments(args) {
  if (args === null || args === undefined || typeof args !== "object") return "{}";
  if (typeof args.__raw === "string" && isOnlyRawArgs(args)) return args.__raw;
  try {
    return JSON.stringify(args);
  } catch {
    return "{}";
  }
}

function toolCallDeltaPayload(toolCall) {
  if (
    typeof toolCall?.customWireName === "string" &&
    toolCall.customWireName.length > 0 &&
    typeof toolCall.arguments?.input === "string"
  ) {
    return toolCall.arguments.input;
  }
  return serializeToolCallArguments(toolCall?.arguments);
}

/**
 * Normalize `wrapInbandToolStream` events so every `toolcall_delta` carries
 * wire-valid JSON (or custom-tool raw input) instead of raw XML parameter text.
 *
 * OMP's XML scanner emits raw parameter substrings on `toolcall_delta` (for
 * example `"AGENTS.md:raw"` instead of `'{"path":"AGENTS.md:raw"}'`). Wire
 * encoders (`openai-chat-server`, `anthropic-messages-server`,
 * `openai-responses-server`, `pi-native-server`) treat `toolcall_delta.delta`
 * as JSON argument fragments: forwarding raw parameter text breaks OpenAI
 * Chat/Responses JSON parsing, while merely dropping `toolcall_delta` leaves
 * Anthropic `tool_use` blocks with empty `{}` input. Replacing non-JSON deltas
 * with one canonical serialized delta right before `toolcall_end` satisfies
 * every wire encoder and in-process consumer.
 */
export async function* normalizeInbandToolEvents(events) {
  const started = new Set();
  for await (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "toolcall_delta") continue;
    if (event.type === "toolcall_start") {
      started.add(event.contentIndex);
      yield event;
      continue;
    }
    if (event.type === "toolcall_end") {
      if (!started.has(event.contentIndex)) {
        started.add(event.contentIndex);
        yield { type: "toolcall_start", contentIndex: event.contentIndex, partial: event.partial };
      }
      yield {
        type: "toolcall_delta",
        contentIndex: event.contentIndex,
        delta: toolCallDeltaPayload(event.toolCall),
        partial: event.partial,
      };
      yield event;
      continue;
    }
    yield event;
  }
}

/**
 * Wrap an `AssistantMessageEventStream` returned by `wrapInbandToolStream`
 * so both async iteration and `.result()` preserve the stream contract while
 * emitting canonical JSON `toolcall_delta` events.
 */
export function normalizeInbandToolStream(stream) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return stream;

  const Ctor = stream.constructor;
  if (
    typeof Ctor === "function" &&
    Ctor !== Object &&
    typeof Ctor.prototype?.push === "function" &&
    typeof Ctor.prototype?.end === "function" &&
    typeof Ctor.prototype?.fail === "function"
  ) {
    const out = new Ctor();
    if (typeof out.forwardLocalWorkFrom === "function") {
      out.forwardLocalWorkFrom(stream);
    }
    void (async () => {
      let sawTerminal = false;
      try {
        for await (const event of normalizeInbandToolEvents(stream)) {
          if (event.type === "done" || event.type === "error") sawTerminal = true;
          out.push(event);
          if (sawTerminal) return;
        }
        if (!out.done) {
          try {
            out.end(typeof stream.result === "function" ? await stream.result() : undefined);
          } catch {
            out.end();
          }
        }
      } catch (err) {
        out.fail(err);
      } finally {
        if (typeof out.forwardLocalWorkFrom === "function") {
          out.forwardLocalWorkFrom(undefined);
        }
      }
    })();
    return out;
  }

  const normalized = {
    [Symbol.asyncIterator]() {
      return normalizeInbandToolEvents(stream);
    },
  };
  if (typeof stream.result === "function") {
    normalized.result = () => stream.result();
  }
  return normalized;
}

function messageBytes(message) {
  if (!message) return 0;
  if (typeof message.content === "string") return Buffer.byteLength(message.content, "utf8");
  if (!Array.isArray(message.content)) return 0;
  let total = 0;
  for (const part of message.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") total += Buffer.byteLength(part.text, "utf8");
    else if (part.type === "thinking" && typeof part.thinking === "string") {
      total += Buffer.byteLength(part.thinking, "utf8");
    }
  }
  return total;
}

function dialectCallTag(dialect) {
  return dialect === "hermes" ? "<tool_call>" : "<invoke>";
}

/**
 * Resolve `tools` + `toolChoice` into `{ allTools, activeTools, turnDirective }`.
 * Per-turn constraints stay out of the stable system prefix so prompt caches remain invariant.
 */
export function resolveXmlToolChoice(tools, toolChoice, dialect = "xml") {
  const allTools = Array.isArray(tools) ? tools : [];
  const activeTools = toolChoice === "none" ? [] : allTools;
  const chosenName =
    typeof toolChoice === "object" && toolChoice !== null
      ? toolChoice.name ?? toolChoice.function?.name
      : undefined;

  if (typeof chosenName === "string" && chosenName) {
    if (!activeTools.some((tool) => tool.name === chosenName)) {
      throw new Error(`Requested tool_choice "${chosenName}" is not listed in tools.`);
    }
  }

  let turnDirective = "";
  if (activeTools.length > 0) {
    if (toolChoice === "required") {
      turnDirective = `You MUST call at least one available tool in this turn using the ${dialectCallTag(dialect)} syntax above.`;
    } else if (typeof chosenName === "string" && chosenName) {
      turnDirective = `You MUST call the "${chosenName}" tool in this turn using the ${dialectCallTag(dialect)} syntax above.`;
    }
  }

  return { allTools, activeTools, turnDirective };
}

/**
 * Encode a standard omp `Context` (`{ systemPrompt, messages, tools }`) +
 * optional `toolChoice` into OMP's official XML tool dialect.
 */
export function buildXmlDialectContext(
  context,
  toolChoice,
  { renderInbandToolPrompt, encodeInbandToolHistory },
  dialect = "xml",
) {
  const { allTools, activeTools, turnDirective } = resolveXmlToolChoice(context?.tools, toolChoice, dialect);
  const systemPrompt = [...(context?.systemPrompt ?? [])];
  if (activeTools.length > 0) {
    systemPrompt.push(renderInbandToolPrompt(activeTools, dialect));
  }
  const messages = encodeInbandToolHistory(context?.messages ?? [], dialect, allTools);
  return {
    systemPrompt,
    messages,
    allTools,
    activeTools,
    turnDirective,
    useXmlDecode: activeTools.length > 0,
  };
}

/**
 * Compute the canonical XML-encoded assistant message that `encodeInbandToolHistory`
 * will produce on Turn N+1 after a downstream standard-tool client echoes parsed `tool_calls`.
 */
export function canonicalizeXmlAssistantMessage(
  rawAssistantMessage,
  activeTools,
  allTools,
  { parseInbandToolMessage, encodeInbandToolHistory, requireToolCall = false, dialect = "xml" },
) {
  if (
    !rawAssistantMessage ||
    rawAssistantMessage.role !== "assistant" ||
    typeof parseInbandToolMessage !== "function" ||
    typeof encodeInbandToolHistory !== "function"
  ) {
    return null;
  }
  const decodeTools = Array.isArray(activeTools) ? activeTools : [];
  const encodeTools = Array.isArray(allTools) ? allTools : decodeTools;
  try {
    const parsed = parseInbandToolMessage(rawAssistantMessage, dialect, decodeTools);
    const toolCalls = Array.isArray(parsed?.content)
      ? parsed.content.filter((block) => block?.type === "toolCall")
      : [];
    if (requireToolCall && toolCalls.length === 0) return null;
    const mergedText = Array.isArray(parsed?.content)
      ? parsed.content
          .filter((block) => block?.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("")
      : "";
    const normalized = {
      ...parsed,
      content: [
        ...(mergedText.length > 0 ? [{ type: "text", text: mergedText }] : []),
        ...toolCalls,
      ],
    };
    const encoded = encodeInbandToolHistory([normalized], dialect, encodeTools);
    return encoded?.[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Compute all canonical XML-reencoded assistant message forms that Turn N+1
 * may replay (both `omp` native `join("\n")` and OpenAI-wire `join("")`).
 */
export function canonicalizeXmlAssistantVariants(
  rawAssistantMessage,
  activeTools,
  allTools,
  { parseInbandToolMessage, encodeInbandToolHistory, requireToolCall = true, dialect = "xml" } = {},
) {
  if (
    !rawAssistantMessage ||
    rawAssistantMessage.role !== "assistant" ||
    typeof parseInbandToolMessage !== "function" ||
    typeof encodeInbandToolHistory !== "function"
  ) {
    return [];
  }
  const decodeTools = Array.isArray(activeTools) ? activeTools : [];
  const encodeTools = Array.isArray(allTools) ? allTools : decodeTools;
  try {
    const parsed = parseInbandToolMessage(rawAssistantMessage, dialect, decodeTools);
    const toolCalls = Array.isArray(parsed?.content)
      ? parsed.content.filter((block) => block?.type === "toolCall")
      : [];
    if (requireToolCall && toolCalls.length === 0) return [];

    const variants = [];
    const seen = new Set();
    const push = (encoded) => {
      if (!encoded) return;
      const key = JSON.stringify(encoded.content);
      if (seen.has(key)) return;
      seen.add(key);
      variants.push(encoded);
    };

    push(encodeInbandToolHistory([parsed], dialect, encodeTools)?.[0]);
    push(
      canonicalizeXmlAssistantMessage(rawAssistantMessage, decodeTools, encodeTools, {
        parseInbandToolMessage,
        encodeInbandToolHistory,
        requireToolCall,
        dialect,
      }),
    );
    return variants;
  } catch {
    return [];
  }
}

/**
 * Bounded per-host LRU cache mapping canonical XML assistant message single-item
 * digests to exact raw assistant messages.
 */
export function createCanonicalAssistantMap({ maxEntries = MAX_CANONICAL_ENTRIES, maxBytes = 2 * 1024 * 1024 } = {}) {
  const map = new Map();
  let totalBytes = 0;
  const byteCap = Math.max(0, Number.isFinite(maxBytes) ? Math.floor(maxBytes) : 2 * 1024 * 1024);

  function evictOldest() {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) return false;
    const entry = map.get(oldestKey);
    map.delete(oldestKey);
    if (entry) totalBytes = Math.max(0, totalBytes - entry.bytes);
    return true;
  }

  return {
    remember(canonicalDigest, rawMessage) {
      if (typeof canonicalDigest !== "string" || !canonicalDigest || !rawMessage || byteCap === 0) return false;
      const bytes = messageBytes(rawMessage);
      if (bytes > byteCap) return false;
      const existing = map.get(canonicalDigest);
      if (existing) {
        totalBytes = Math.max(0, totalBytes - existing.bytes);
        map.delete(canonicalDigest);
      }
      map.set(canonicalDigest, { raw: rawMessage, bytes });
      totalBytes += bytes;
      while (map.size > maxEntries || totalBytes > byteCap) {
        if (!evictOldest()) break;
      }
      return true;
    },

    rehydrateMessages(messages, transcriptDigest) {
      if (map.size === 0 || !Array.isArray(messages) || messages.length === 0) return messages;
      let changed = false;
      const out = messages.map((msg) => {
        if (msg?.role !== "assistant") return msg;
        const hit = map.get(transcriptDigest([msg]));
        if (!hit) return msg;
        changed = true;
        return hit.raw;
      });
      return changed ? out : messages;
    },

    clear() {
      map.clear();
      totalBytes = 0;
    },

    size() {
      return map.size;
    },
  };
}
