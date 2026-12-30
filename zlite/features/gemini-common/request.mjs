// Shared XML-dialect request translation, stable session prefix hashing, and
// SSE stream guarding for Gemini Go workers (Gemini Web and Gemini Remote).

import { createHash } from "node:crypto";
import { encodeInbandToolHistory, parseInbandToolMessage, renderInbandToolPrompt } from "@oh-my-pi/pi-ai/dialect";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { normalizeOpenAIRequest } from "../../contract.mjs";
import { validateInlineImageUrl } from "../../lib/media.mjs";
import {
  createSseScanner,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_EVENT_BYTES,
  parseSseFrame,
  rebuildResponse,
} from "../../lib/sse.mjs";
import { buildXmlDialectContext, canonicalizeXmlAssistantMessage, canonicalizeXmlAssistantVariants } from "../../lib/xml-dialect.mjs";
import { createTextDialectGuard } from "../../text-dialect.mjs";
import { isMacDialectProvider, stripToolCallFences, truncateAfterToolCalls, unmangleAssistantMessage } from "../../lib/mac-mangle.mjs";

const MAX_CAPTURED_REPLY_CHARS = 2 * 1024 * 1024;
const MAX_RESUME_CANDIDATES = 256;
const BIND_SESSION_TIMEOUT_MS = 2_000;
const utf8 = new TextEncoder();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateInlineImages(messages, allowImages, label) {
  const boundMessage = `${label} accepts only bounded inline data:image/* attachments in user or tool messages.`;
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "image_url") continue;
      const allowRole = message.role === "user" || message.role === "tool";
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const detail = isRecord(part.image_url) ? part.image_url.detail : undefined;
      if (!allowImages || !allowRole) {
        throw new Error(boundMessage);
      }
      validateInlineImageUrl(url, detail, {
        boundMessage,
        invalidMessage: "Invalid inline image.",
      });
    }
  }
}

function toWorkerUserContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text });
    } else if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      parts.push({ type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } });
    }
  }
  if (parts.length === 0) return "";
  if (parts.every((p) => p.type === "text")) return parts.map((p) => p.text).join("\n");
  return parts;
}

function toWorkerAssistantContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function canonicalizeWorkerMessage(msg) {
  const role = msg.role === "developer" ? "system" : msg.role;
  const content = msg.content;
  if (typeof content === "string") {
    return { r: role, t: content.trim() };
  }
  if (Array.isArray(content)) {
    const texts = [];
    const images = [];
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text !== "") texts.push(part.text);
      else if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
        // Hash decoded bytes to match the Go worker (which hashes file data,
        // not the data-URL string). Falls back to the URL string on bad input.
        const m = /^data:[^;,]*(;base64)?,(.*)$/s.exec(part.image_url.url);
        if (m && m[1] === ";base64") {
          try {
            images.push(createHash("sha256").update(Buffer.from(m[2], "base64")).digest("hex").slice(0, 32));
            continue;
          } catch {}
        }
        images.push(createHash("sha256").update(part.image_url.url).digest("hex").slice(0, 32));
      }
    }
    return { r: role, t: texts.join("\n").trim(), ...(images.length ? { i: images } : {}) };
  }
  return { r: role, t: "" };
}

/** Deterministic 128-bit prefix hash over canonicalized worker messages.
 * v2 aligns JS/Go: thoughts/thinking/toolCall signatures never enter the
 * hash (they are dropped by toWorkerAssistantContent / decodeChatContent),
 * empty assistant turns (thinking-only or blank replies) are filtered, and
 * image hashes use decoded bytes in both implementations. */
export function hashWorkerHistory(messages) {
  const canon = [];
  for (const msg of messages) {
    const c = canonicalizeWorkerMessage(msg);
    if (c.r === "assistant" && !c.t && !c.i?.length) continue;
    canon.push(c);
  }
  return createHash("sha256")
    .update(JSON.stringify({ v: 2, m: canon }))
    .digest("hex")
    .slice(0, 32);
}

function computeResumeCandidates(messages) {
  const out = [];
  for (let i = messages.length - 2; i > 0 && out.length < MAX_RESUME_CANDIDATES; i--) {
    if (messages[i].role === "assistant") {
      out.push({ index: i, key: hashWorkerHistory(messages.slice(0, i + 1)) });
    }
  }
  return out;
}

/**
 * Compute all canonical XML-encoded assistant text variants that next-turn history
 * encoding may produce (both OMP native `join("\n")` and OpenAI-wire `join("")`).
 */
export function canonicalXmlAssistantReplies(rawText, modelId, activeTools, allTools, provider, dialect = "xml") {
  const seed = {
    role: "assistant",
    content: [{ type: "text", text: rawText }],
    api: "openai-completions",
    provider,
    model: modelId,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
  const primary = canonicalizeXmlAssistantMessage(seed, activeTools, allTools, {
    parseInbandToolMessage,
    encodeInbandToolHistory,
    requireToolCall: false,
    dialect,
  });
  const variants = canonicalizeXmlAssistantVariants(seed, activeTools, allTools, {
    parseInbandToolMessage,
    encodeInbandToolHistory,
    requireToolCall: false,
    dialect,
  });
  const out = [];
  const seen = new Set();
  for (const variant of [primary, ...variants]) {
    if (!variant) continue;
    const text = toWorkerAssistantContent(variant?.content ?? []);
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  if (isMacDialectProvider(provider) && typeof rawText === "string") {
    // The client strips 4-backtick wrapper fences and unmangles Gemini Mac
    // rewrites before the reply reaches the caller, so the next turn's history
    // carries the repaired form. Register it as an alias of the raw reply.
    try {
      const stripped = stripToolCallFences(rawText);
      const repairedSeed = { ...seed, content: [{ type: "text", text: stripped }] };
      const parsed = parseInbandToolMessage(repairedSeed, dialect, Array.isArray(activeTools) ? activeTools : []);
      const repaired = unmangleAssistantMessage(parsed, { toolArguments: true });
      // The client ends a turn at its tool calls: text after the first tool
      // call is dropped before the reply reaches the caller, so the next
      // turn's history carries that truncated form too.
      const truncated = truncateAfterToolCalls(repaired);
      const encodeTools = Array.isArray(allTools) ? allTools : (Array.isArray(activeTools) ? activeTools : []);
      for (const candidate of [repaired, parsed, truncated]) {
        const encoded = encodeInbandToolHistory([candidate], dialect, encodeTools)?.[0];
        const text = encoded ? toWorkerAssistantContent(encoded.content ?? []) : "";
        if (text && !seen.has(text)) {
          seen.add(text);
          out.push(text);
        }
      }
      const strippedProse = unmangleAssistantMessage({ content: [{ type: "text", text: stripped }] }).content[0].text;
      for (const text of [stripped, strippedProse]) {
        if (text && !seen.has(text)) {
          seen.add(text);
          out.push(text);
        }
      }
    } catch {
      // Alias registration is best effort; the raw reply is still indexed.
    }
  }
  if (out.length === 0) out.push(rawText);
  return out;
}

/** Compute the primary canonical XML-encoded assistant text. */
export function canonicalXmlAssistantReply(rawText, modelId, activeTools, allTools, provider, dialect = "xml") {
  return canonicalXmlAssistantReplies(rawText, modelId, activeTools, allTools, provider, dialect)[0] ?? "";
}

function sliceBeforeFabricatedResponse(text, dialect) {
  const tokens = dialect === "hermes"
    ? ["<tool_response>", "<|im_start|>tool"]
    : ["<tool_response>", "<function_results>"];
  let end = text.length;
  for (const token of tokens) {
    const idx = text.indexOf(token);
    if (idx !== -1 && idx < end) end = idx;
  }
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Detect whether an in-band dialect assistant reply ended with an incomplete/truncated
 * tool call envelope (e.g. unclosed <tool_call> in Hermes or unclosed <invoke> in XML).
 * Uses OMP's official parseInbandToolMessage for exact parity with wrapInbandToolStream,
 * plus a fallback check for envelopes truncated before the tool name finished.
 */
export function findIncompleteInbandToolCall(rawText, { dialect = "xml", tools = [] } = {}) {
  if (typeof rawText !== "string" || rawText.length === 0) return null;
  const isHermes = dialect === "hermes";
  const effectiveText = stripToolCallFences(rawText);
  if (isHermes) {
    if (!effectiveText.includes("<tool_call")) return null;
  } else if (!effectiveText.includes("<invoke") && !effectiveText.includes("<antml:invoke")) {
    return null;
  }

  const seed = {
    role: "assistant",
    content: [{ type: "text", text: effectiveText }],
    api: "openai-completions",
    provider: isHermes ? "mac-hermes" : "mac-xml",
    model: "inband-check",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
  let parsedBlocks = null;
  try {
    const parsed = parseInbandToolMessage(seed, dialect, Array.isArray(tools) ? tools : []);
    const blocks = Array.isArray(parsed?.content) ? parsed.content : [];
    parsedBlocks = blocks;
    for (const block of blocks) {
      if (
        block?.type === "toolCall" &&
        typeof block.arguments?.__parseError === "string" &&
        block.arguments.__parseError.includes("Incomplete in-band tool call")
      ) {
        return {
          toolName: typeof block.name === "string" ? block.name : "",
          parseError: block.arguments.__parseError,
          rawTail: typeof block.arguments.__rawJson === "string" ? block.arguments.__rawJson : "",
        };
      }
    }
  } catch {
    // Fall through to unclosed-tag check below.
  }

  const slice = sliceBeforeFabricatedResponse(effectiveText, dialect);
  if (isHermes) {
    const lastOpen = slice.lastIndexOf("<tool_call>");
    const lastClose = slice.lastIndexOf("</tool_call>");
    if (lastOpen !== -1 && lastOpen > lastClose) {
      return {
        toolName: "",
        parseError: "Incomplete in-band tool call",
        rawTail: slice.slice(lastOpen),
      };
    }
    if (lastOpen !== -1 && lastClose > lastOpen && Array.isArray(parsedBlocks)) {
      const parsedToolCalls = parsedBlocks.filter((b) => b?.type === "toolCall").length;
      const remainingText = parsedBlocks
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("");
      if (parsedToolCalls === 0 && !remainingText.includes("<tool_call>")) {
        return {
          toolName: "",
          parseError: "Malformed in-band tool call JSON",
          rawTail: slice.slice(lastOpen, lastClose + "</tool_call>".length),
          malformed: true,
        };
      }
    }
    return null;
  }

  const lastInvoke = Math.max(slice.lastIndexOf("<invoke"), slice.lastIndexOf("<antml:invoke"));
  const lastClose = Math.max(slice.lastIndexOf("</invoke>"), slice.lastIndexOf("</antml:invoke>"));
  if (lastInvoke !== -1 && lastInvoke > lastClose) {
    const tail = slice.slice(lastInvoke);
    if (!/^<(?:antml:)?invoke\b[^>]*\/>/.test(tail)) {
      return {
        toolName: "",
        parseError: "Incomplete in-band tool call",
        rawTail: tail,
      };
    }
  }
  return null;
}

/**
 * Format an upstream repair prompt so the model sees its own incomplete tool call
 * error in-thread and emits a complete, valid tool call on the next turn.
 */
export function formatInbandIncompleteFeedback(issue, dialect = "xml") {
  const closeTag = dialect === "hermes" ? "</tool_call>" : "</invoke>";
  if (issue?.malformed) {
    return [
      "Validation failed: Tool call JSON could not be parsed.",
      `Parse Error: ${issue.parseError || "Malformed in-band tool call JSON"}`,
      `Your previous <tool_call>...</tool_call> block contained invalid or non-JSON content and could not be parsed. Output a single valid JSON object {"name": "...", "arguments": {...}} inside <tool_call>...</tool_call> wrapped in 4-backtick fences now.`,
    ].join("\n");
  }
  const header = issue?.toolName
    ? `Validation failed for tool "${issue.toolName}": Tool call arguments are not valid JSON.`
    : "Validation failed: Tool call was incomplete.";
  return [
    header,
    `Parse Error: ${issue?.parseError || "Incomplete in-band tool call"}`,
    `Your previous tool call was truncated before the closing ${closeTag} tag. Output the complete, valid tool call now.`,
  ].join("\n");
}

/**
 * Parse a standard OpenAI chat-completions request and encode tools/history via OMP's XML dialect
 * while keeping per-turn `turnDirective` outside the stable prefix hash.
 */
export function prepareXmlWorkerRequest(body, model, { label = "Gemini worker", dialect = "xml" } = {}) {
  if (!isRecord(body) || (body.stream !== undefined && typeof body.stream !== "boolean")) {
    throw new Error("Invalid completion stream option.");
  }
  if (body.n != null && body.n !== 1) throw new Error(`${label} supports one completion per request.`);
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("Messages are required.");
  }
  if (body.response_format != null && body.response_format.type !== "text") {
    throw new Error(`${label} requires a text response format.`);
  }
  if (Array.isArray(body.functions) && body.functions.length > 0) {
    throw new Error("Legacy functions are not supported; pass standard OpenAI tools.");
  }
  if (body.function_call != null && body.function_call !== "none") {
    throw new Error("Legacy function_call is not supported; pass standard OpenAI tool_choice.");
  }

  const allowImages = Array.isArray(model.input) && model.input.includes("image");
  validateInlineImages(body.messages, allowImages, label);

  const parsed = parseRequest(normalizeOpenAIRequest("/v1/chat/completions", body));
  const {
    systemPrompt: systemParts,
    messages: encodedMessages,
    allTools,
    activeTools,
    turnDirective,
    useXmlDecode,
  } = buildXmlDialectContext(parsed.context, parsed.options.toolChoice, {
    renderInbandToolPrompt,
    encodeInbandToolHistory,
  }, dialect);
  // The dialect renderer appends one complete tool prompt. Keep it out of
  // replay history: the final turn needs both the schemas and the XML syntax.
  const xmlToolPrompt = useXmlDecode ? systemParts.pop() : "";
  const workerMessages = [];
  for (const text of systemParts) {
    if (typeof text === "string" && text.length > 0) {
      workerMessages.push({ role: "system", content: text });
    }
  }
  for (const msg of encodedMessages) {
    if (msg.role === "developer") {
      const content = toWorkerUserContent(msg.content);
      if (typeof content === "string") workerMessages.push({ role: "developer", content });
      else workerMessages.push({ role: "developer", content: content.filter((p) => p.type === "text").map((p) => p.text).join("\n") });
    } else if (msg.role === "user") {
      workerMessages.push({ role: "user", content: toWorkerUserContent(msg.content) });
    } else if (msg.role === "assistant") {
      workerMessages.push({ role: "assistant", content: toWorkerAssistantContent(msg.content) });
    }
  }
  if (workerMessages.length === 0) {
    throw new Error("Messages are required.");
  }

  const reasoningEffort = typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()
    ? body.reasoning_effort.trim()
    : undefined;
  const resumeCandidates = computeResumeCandidates(workerMessages);

  return {
    messages: workerMessages,
    reasoningEffort,
    includeUsage: body.stream !== true || parsed.options.extra?.includeStreamingUsage === true,
    useXmlDecode,
    activeTools,
    allTools,
    xmlToolPrompt,
    dialect,
    turnDirective,
    resumeCandidates,
    resumeKey: resumeCandidates[0]?.key ?? "",
  };
}

async function settleBounded(promise, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve(promise).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Guard a worker SSE response envelope and optionally capture the completed
 * reply for session binding. Awaits `onComplete` (bounded) before emitting
 * `data: [DONE]` so fast follow-up turns never race ahead of `/bind-session`.
 */
export function guardDialectStream(response, onComplete, { bindTimeoutMs = BIND_SESSION_TIMEOUT_MS } = {}) {
  const guard = createTextDialectGuard();
  const scanner = createSseScanner({ maxEventBytes: DEFAULT_MAX_EVENT_BYTES });
  let turnId = "";
  let captured = "";
  let captureOverflow = false;
  let completed = false;
  const complete = async () => {
    if (completed || !onComplete || !turnId || captureOverflow) return;
    completed = true;
    try {
      const pending = onComplete({ turnId, text: captured });
      if (pending && typeof pending.then === "function") {
        await settleBounded(pending, bindTimeoutMs);
      }
    } catch {}
  };

  const handleBlock = async (block, controller) => {
    const frame = parseSseFrame(block);
    guard.check(frame);
    if (onComplete && frame.data) {
      if (frame.isDone) {
        await complete();
      } else {
        const value = frame.json();
        if (value && typeof value === "object") {
          if (!turnId && typeof value.id === "string") turnId = value.id;
          const delta = value.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta.length > 0 && !captureOverflow) {
            if (captured.length + delta.length <= MAX_CAPTURED_REPLY_CHARS) captured += delta;
            else captureOverflow = true;
          }
        }
      }
    }
    const bytes = utf8.encode(`${frame.raw}\n\n`);
    if (bytes.byteLength > 0) controller.enqueue(bytes);
  };

  const transform = new TransformStream({
    async transform(chunk, controller) {
      for (const block of scanner.push(chunk)) {
        await handleBlock(block, controller);
      }
      if (scanner.pendingBytes > DEFAULT_MAX_BUFFER_BYTES) {
        throw new RangeError(`SSE buffer exceeds ${DEFAULT_MAX_BUFFER_BYTES} bytes`);
      }
    },
    async flush(controller) {
      for (const block of scanner.flush()) {
        await handleBlock(block, controller);
      }
      guard.finish();
      await complete();
    },
  });

  return rebuildResponse(response, response.body.pipeThrough(transform));
}
