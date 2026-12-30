// Gemini Remote request translation, stable session prefix hashing, and stream guarding.

import { createHash } from "node:crypto";
import { MAC_HERMES_PROVIDER, MAC_XML_PROVIDER } from "../../lib/gemini-variants.mjs";
import { validateInlineImageUrl } from "../../lib/media.mjs";
import {
  createSseScanner,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_EVENT_BYTES,
  parseSseFrame,
  rebuildResponse,
} from "../../lib/sse.mjs";
import {
  canonicalXmlAssistantReplies as sharedCanonicalReplies,
  canonicalXmlAssistantReply as sharedCanonicalReply,
  guardDialectStream,
  hashWorkerHistory,
  prepareXmlWorkerRequest,
} from "../gemini-common/request.mjs";

export { guardDialectStream, hashWorkerHistory };

const MAX_CAPTURED_REPLY_CHARS = 2 * 1024 * 1024;
const MAX_CAPTURED_TOOL_CHARS = 8 * 1024 * 1024;
const MAX_RESUME_CANDIDATES = 256;
const BIND_SESSION_TIMEOUT_MS = 2_000;
const NATIVE_FINISH_REASONS = new Set(["stop", "length", "content_filter", "tool_calls"]);
const utf8 = new TextEncoder();

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item));
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJsonValue(value[key]);
    return out;
  }
  return value === undefined ? null : value;
}

function canonicalArgumentsString(args) {
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (trimmed === "") return "{}";
    try {
      return JSON.stringify(canonicalJsonValue(JSON.parse(trimmed)));
    } catch {
      return trimmed;
    }
  }
  if (args == null) return "{}";
  try {
    return JSON.stringify(canonicalJsonValue(args)) ?? "{}";
  } catch {
    return String(args);
  }
}

function hashImagePart(part) {
  if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
    const url = part.image_url.url;
    const m = /^data:[^;,]*(;base64)?,(.*)$/s.exec(url);
    if (m && m[1] === ";base64") {
      try {
        return createHash("sha256").update(Buffer.from(m[2], "base64")).digest("hex").slice(0, 32);
      } catch {}
    }
    return createHash("sha256").update(url).digest("hex").slice(0, 32);
  }
  if (part?.type === "image") {
    if (typeof part.data === "string") {
      try {
        return createHash("sha256").update(Buffer.from(part.data, "base64")).digest("hex").slice(0, 32);
      } catch {}
    }
    if (typeof part.url === "string") return createHash("sha256").update(part.url).digest("hex").slice(0, 32);
  }
  return "";
}

function canonicalNativeMessage(msg) {
  const rawRole = isRecord(msg) ? msg.role : "";
  const role = rawRole === "toolResult" ? "tool" : rawRole === "developer" ? "system" : rawRole;
  const texts = [];
  const images = [];
  const toolCalls = [];
  const collectContent = (content) => {
    if (typeof content === "string") {
      texts.push(content);
      return;
    }
    if (!Array.isArray(content)) {
      if (isRecord(content) && typeof content.text === "string") texts.push(content.text);
      return;
    }
    for (const part of content) {
      if (!isRecord(part)) continue;
      if (part.type === "text" || part.type === "input_text") {
        if (typeof part.text === "string") texts.push(part.text);
      } else if (part.type === "image_url" || part.type === "image") {
        const hash = hashImagePart(part);
        if (hash) images.push(hash);
      } else if (part.type === "toolCall") {
        toolCalls.push({
          id: typeof part.id === "string" ? part.id : "",
          n: typeof part.name === "string" ? part.name : "",
          a: canonicalArgumentsString(part.arguments ?? "{}"),
        });
      }
    }
  };
  if (isRecord(msg)) {
    collectContent(msg.content);
    if (Array.isArray(msg.tool_calls)) {
      for (const raw of msg.tool_calls) {
        if (!isRecord(raw)) continue;
        toolCalls.push({
          id: typeof raw.id === "string" ? raw.id : "",
          n: typeof raw.function?.name === "string" ? raw.function.name : typeof raw.name === "string" ? raw.name : "",
          a: canonicalArgumentsString(raw.function?.arguments ?? raw.arguments ?? "{}"),
        });
      }
    }
  }
  const result = { r: role, t: texts.join("\n").trim() };
  if (images.length > 0) result.i = images;
  if (toolCalls.length > 0) result.tc = toolCalls;
  if (role === "tool" && isRecord(msg)) {
    result.tcId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : typeof msg.toolCallId === "string" ? msg.toolCallId : "";
    const name = typeof msg.name === "string" ? msg.name : typeof msg.toolName === "string" ? msg.toolName : "";
    if (name) result.n = name;
  }
  return result;
}

/**
 * Native-mode stable prefix hash. Unlike the XML v2 hash, tool-call-only
 * assistant turns and role:"tool" results remain visible to resume matching.
 */
export function hashNativeWorkerHistory(messages) {
  const canon = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    const c = canonicalNativeMessage(msg);
    if (c.r === "assistant" && !c.t && !c.i?.length && !c.tc?.length) continue;
    canon.push(c);
  }
  return createHash("sha256")
    .update(JSON.stringify({ v: 3, m: canon }))
    .digest("hex")
    .slice(0, 32);
}

function computeNativeResumeCandidates(messages) {
  const out = [];
  for (let i = messages.length - 2; i > 0 && out.length < MAX_RESUME_CANDIDATES; i--) {
    if (messages[i].role === "assistant") {
      out.push({ index: i, key: hashNativeWorkerHistory(messages.slice(0, i + 1)) });
    }
  }
  return out;
}

function validateNativeInlineImages(messages, allowImages) {
  const boundMessage = "Gemini Remote accepts only bounded inline data:image/* attachments in user or tool messages.";
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "image_url") continue;
      const allowRole = message.role === "user" || message.role === "tool" || message.role === "toolResult";
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const detail = isRecord(part.image_url) ? part.image_url.detail : undefined;
      if (!allowImages || !allowRole) throw new Error(boundMessage);
      validateInlineImageUrl(url, detail, { boundMessage, invalidMessage: boundMessage });
    }
  }
}

function resolveRestoreToolId(options) {
  if (typeof options?.restoreToolId === "function") return options.restoreToolId;
  const map = options?.toolIds ?? options?.scope?.toolIds;
  if (map instanceof Map) return (id) => map.get(id) ?? id;
  if (isRecord(map)) return (id) => (typeof map[id] === "string" ? map[id] : id);
  return (id) => id;
}

function normalizeToolDeclarations(rawTools) {
  if (rawTools == null) return { wire: [], omp: [] };
  if (!Array.isArray(rawTools)) throw new Error("Invalid tools.");
  const wire = [];
  const omp = [];
  for (const raw of rawTools) {
    if (!isRecord(raw)) throw new Error("Invalid tool declaration.");
    const fn = isRecord(raw.function) ? raw.function : raw;
    const name = fn.name;
    if (typeof name !== "string" || !name.trim()) throw new Error("Invalid tool declaration: name is required.");
    const description = typeof fn.description === "string" ? fn.description : "";
    const parameters = isRecord(fn.parameters)
      ? structuredClone(fn.parameters)
      : isRecord(fn.inputSchema)
        ? structuredClone(fn.inputSchema)
        : { type: "object", properties: {} };
    omp.push({ name, description, parameters });
    wire.push({ type: "function", function: { name, description, parameters: structuredClone(parameters) } });
  }
  return { wire, omp };
}

function convertImagePart(part) {
  if (part.type === "image_url") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    if (typeof url !== "string" || url === "") throw new Error("Invalid inline image URL.");
    return { type: "image_url", image_url: { url } };
  }
  if (part.type === "image") {
    if (typeof part.url === "string" && part.url !== "") return { type: "image_url", image_url: { url: part.url } };
    if (typeof part.data === "string" && typeof part.mimeType === "string" && part.mimeType !== "") {
      return { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } };
    }
  }
  throw new Error("Invalid inline image part.");
}

function stringifyArguments(args) {
  if (args == null) return "{}";
  if (typeof args === "string") return args === "" ? "{}" : args;
  return JSON.stringify(args);
}

function normalizeWireToolCall(raw, restoreId) {
  if (!isRecord(raw)) throw new Error("Invalid tool call.");
  if (raw.type != null && raw.type !== "function") throw new Error(`Unsupported tool call type "${raw.type}".`);
  const fn = isRecord(raw.function) ? raw.function : null;
  const name = fn?.name ?? raw.name;
  if (typeof name !== "string" || !name) throw new Error("Tool calls require function.name.");
  const args = stringifyArguments(fn && "arguments" in fn ? fn.arguments : raw.arguments);
  const out = {};
  if (typeof raw.id === "string") out.id = restoreId(raw.id);
  else if (raw.id != null) throw new Error("Tool call id must be a string.");
  out.type = "function";
  out.function = { name, arguments: args };
  return out;
}

function normalizeOmpToolCall(part, restoreId) {
  if (typeof part.name !== "string" || !part.name) throw new Error("Tool calls require function.name.");
  const out = {};
  if (typeof part.id === "string") out.id = restoreId(part.id);
  else if (part.id != null) throw new Error("Tool call id must be a string.");
  out.type = "function";
  out.function = { name: part.name, arguments: stringifyArguments(part.arguments) };
  return out;
}

function convertNativeContent(content, restoreId, { allowToolCallBlocks = false, stripThinking = false, allowImageParts = true } = {}) {
  if (typeof content === "string") return { content, toolCalls: [] };
  if (content == null) return { content: "", toolCalls: [] };
  if (!Array.isArray(content)) throw new Error("Message content must be a string or content part array.");
  const parts = [];
  const toolCalls = [];
  let hasNonText = false;
  for (const part of content) {
    if (!isRecord(part)) throw new Error("Invalid message content part.");
    if (part.type === "text" || part.type === "input_text") {
      parts.push({ type: "text", text: typeof part.text === "string" ? part.text : "" });
    } else if (part.type === "toolCall" && allowToolCallBlocks) {
      toolCalls.push(normalizeOmpToolCall(part, restoreId));
      hasNonText = true;
    } else if ((part.type === "thinking" || part.type === "redactedThinking") && stripThinking) {
      continue;
    } else if (part.type === "image_url" || part.type === "image") {
      if (!allowImageParts) throw new Error("Images are only allowed in user or tool messages.");
      hasNonText = true;
      parts.push(convertImagePart(part));
    } else {
      throw new Error(`Unsupported content part type "${part.type}".`);
    }
  }
  return {
    content: hasNonText ? parts : parts.map((part) => part.text).join("\n"),
    toolCalls,
  };
}

function convertNativeMessage(msg, index, restoreId) {
  if (!isRecord(msg)) throw new Error(`Invalid message at index ${index}.`);
  const role = msg.role === "toolResult" ? "tool" : msg.role;
  if (!["system", "developer", "user", "assistant", "tool"].includes(role)) {
    throw new Error(`Unsupported message role "${msg.role}".`);
  }
  if (role === "assistant") {
    const toolCalls = [];
    if (msg.tool_calls != null) {
      if (!Array.isArray(msg.tool_calls)) throw new Error("Assistant tool_calls must be an array.");
      for (const raw of msg.tool_calls) toolCalls.push(normalizeWireToolCall(raw, restoreId));
    }
    const converted = convertNativeContent(msg.content, restoreId, {
      allowToolCallBlocks: true,
      stripThinking: true,
      allowImageParts: false,
    });
    toolCalls.push(...converted.toolCalls);
    const out = { role, content: converted.content };
    if (typeof msg.name === "string") out.name = msg.name;
    if (toolCalls.length > 0) out.tool_calls = toolCalls;
    return out;
  }
  if (role === "tool") {
    const rawId = msg.tool_call_id ?? msg.toolCallId;
    if (typeof rawId !== "string" || rawId === "") throw new Error("Tool messages require tool_call_id.");
    const converted = convertNativeContent(msg.content, restoreId, { allowImageParts: true });
    const out = { role: "tool", tool_call_id: restoreId(rawId), content: converted.content };
    const name = typeof msg.name === "string" ? msg.name : typeof msg.toolName === "string" ? msg.toolName : "";
    if (name) out.name = name;
    return out;
  }
  const converted = convertNativeContent(msg.content, restoreId, { allowImageParts: role === "user" });
  const out = { role, content: converted.content };
  if (typeof msg.name === "string") out.name = msg.name;
  return out;
}

function prepareNativeGeminiRemoteRequest(body, model, options = {}) {
  const label = "Gemini Remote";
  if (!isRecord(body) || (body.stream !== undefined && typeof body.stream !== "boolean")) {
    throw new Error("Invalid completion stream option.");
  }
  if (body.n != null && body.n !== 1) throw new Error(`${label} supports one completion per request.`);
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Error("Messages are required.");
  if (body.response_format != null && body.response_format.type !== "text") {
    throw new Error(`${label} requires a text response format.`);
  }
  if (Array.isArray(body.functions) && body.functions.length > 0) {
    throw new Error("Legacy functions are not supported; pass standard OpenAI tools.");
  }
  if (body.function_call != null && body.function_call !== "none") {
    throw new Error("Legacy function_call is not supported; pass standard OpenAI tool_choice.");
  }

  const allowImages = Array.isArray(model?.input) && model.input.includes("image");
  validateNativeInlineImages(body.messages, allowImages);

  const restoreId = resolveRestoreToolId(options);
  const messages = body.messages.map((msg, index) => convertNativeMessage(msg, index, restoreId));
  if (messages.length === 0) throw new Error("Messages are required.");

  const { wire: allWire, omp: allTools } = normalizeToolDeclarations(body.tools);
  let activeWire = allWire;
  let activeTools = allTools;
  let toolChoice;
  let turnDirective = "";
  const rawChoice = body.tool_choice;
  if (rawChoice === "none" || (rawChoice == null && body.function_call === "none")) {
    toolChoice = "none";
    activeWire = [];
    activeTools = [];
  } else if (rawChoice === "required") {
    toolChoice = "required";
    if (activeTools.length > 0) turnDirective = "You MUST call at least one available tool in this turn.";
  } else if (isRecord(rawChoice)) {
    if (rawChoice.type != null && rawChoice.type !== "function") {
      throw new Error(`Unsupported tool_choice type "${rawChoice.type}".`);
    }
    const chosenName = rawChoice.function?.name ?? rawChoice.name;
    if (typeof chosenName !== "string" || !chosenName) throw new Error("Invalid tool_choice.");
    if (!allTools.some((tool) => tool.name === chosenName)) {
      throw new Error(`Requested tool_choice "${chosenName}" is not listed in tools.`);
    }
    toolChoice = { type: "function", function: { name: chosenName } };
    activeTools = allTools.filter((tool) => tool.name === chosenName);
    activeWire = allWire.filter((tool) => tool.function.name === chosenName);
    turnDirective = `You MUST call the "${chosenName}" tool in this turn.`;
  } else if (rawChoice === "auto" || rawChoice == null) {
    toolChoice = "auto";
  } else {
    throw new Error("Invalid tool_choice.");
  }

  const reasoningEffort = typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()
    ? body.reasoning_effort.trim()
    : undefined;
  const resumeCandidates = computeNativeResumeCandidates(messages);

  return {
    mode: "native",
    messages,
    tools: activeWire,
    toolChoice,
    nativeTools: activeTools.length > 0,
    reasoningEffort,
    includeUsage: true,
    useXmlDecode: false,
    activeTools,
    allTools,
    turnDirective,
    resumeCandidates,
    resumeKey: resumeCandidates[0]?.key ?? "",
  };
}

/**
 * Compute all canonical XML-encoded assistant text variants that next-turn history
 * encoding may produce (both OMP native `join("\n")` and OpenAI-wire `join("")`).
 */
export function canonicalXmlAssistantReplies(rawText, modelId, activeTools, allTools, dialect = "xml") {
  const provider = dialect === "hermes" ? MAC_HERMES_PROVIDER : MAC_XML_PROVIDER;
  return sharedCanonicalReplies(rawText, modelId, activeTools, allTools, provider, dialect);
}

/** Compute the primary canonical XML-encoded assistant text. */
export function canonicalXmlAssistantReply(rawText, modelId, activeTools, allTools, dialect = "xml") {
  const provider = dialect === "hermes" ? MAC_HERMES_PROVIDER : MAC_XML_PROVIDER;
  return sharedCanonicalReply(rawText, modelId, activeTools, allTools, provider, dialect);
}

/**
 * Parse a standard OpenAI chat-completions request without XML encoding when
 * `toolMode: "native"`, preserving native `tool_calls` / `role: "tool"` history
 * and keeping per-turn `tool_choice` directives outside the stable prefix hash.
 * The default `"xml"` mode preserves the shared XML dialect behavior exactly.
 */
export function prepareGeminiRemoteRequest(body, model, { toolMode = "xml", restoreToolId, toolIds, scope } = {}) {
  if (toolMode === "native") {
    return prepareNativeGeminiRemoteRequest(body, model, { restoreToolId, toolIds, scope });
  }
  if (toolMode === "hermes") {
    return prepareXmlWorkerRequest(body, model, { label: "Gemini Remote", dialect: "hermes" });
  }
  if (toolMode !== "xml") throw new Error("Invalid Gemini Remote toolMode.");
  return prepareXmlWorkerRequest(body, model, { provider: model?.provider || MAC_XML_PROVIDER, label: "Gemini Remote" });
}

/**
 * Validate a native OpenAI SSE stream, capture text + tool calls for session
 * binding, and settle `onComplete` (bounded) before releasing `data: [DONE]`.
 */
export function guardNativeStream(response, onComplete, { bindTimeoutMs = BIND_SESSION_TIMEOUT_MS } = {}) {
  const scanner = createSseScanner({ maxEventBytes: DEFAULT_MAX_EVENT_BYTES });
  let turnId = "";
  let text = "";
  let captureOverflow = false;
  let completed = false;
  let started = false;
  let finished = false;
  let done = false;
  let failed = false;
  const toolByIndex = new Map();

  const settleBounded = async (promise) => {
    let timer;
    try {
      await Promise.race([
        Promise.resolve(promise).catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, bindTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const complete = async () => {
    if (completed || !onComplete || !turnId || captureOverflow) return;
    completed = true;
    try {
      const toolCalls = [...toolByIndex.values()]
        .sort((a, b) => a.index - b.index)
        .map(({ index: _index, ...call }) => call);
      const pending = onComplete({ turnId, text, toolCalls });
      if (pending && typeof pending.then === "function") await settleBounded(pending);
    } catch {}
  };

  const capture = (value) => {
    if (!onComplete) return;
    if (!turnId && typeof value.id === "string") turnId = value.id;
    const delta = value.choices?.[0]?.delta;
    if (!isRecord(delta)) return;
    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (text.length + delta.content.length <= MAX_CAPTURED_REPLY_CHARS) text += delta.content;
      else captureOverflow = true;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isRecord(tc)) continue;
        const idx = Number.isSafeInteger(tc.index) && tc.index >= 0
          ? tc.index
          : (toolByIndex.size > 0 ? Math.max(...toolByIndex.keys()) + 1 : 0);
        let entry = toolByIndex.get(idx);
        if (!entry) {
          entry = { index: idx, id: "", type: "function", function: { name: "", arguments: "" } };
          toolByIndex.set(idx, entry);
        }
        if (typeof tc.id === "string" && tc.id && !entry.id) entry.id = tc.id;
        const fn = isRecord(tc.function) ? tc.function : {};
        if (typeof fn.name === "string") entry.function.name += fn.name;
        if (typeof fn.arguments === "string") entry.function.arguments += fn.arguments;
        if (entry.function.name.length + entry.function.arguments.length > MAX_CAPTURED_TOOL_CHARS) {
          captureOverflow = true;
        }
      }
    }
  };

  const check = (frame) => {
    if (!frame.data) return;
    if (done) throw new Error("Unexpected event after native stream termination.");
    if (frame.isDone) {
      done = true;
      return;
    }
    if (failed) throw new Error("Unexpected event after native stream termination.");
    const value = frame.json();
    if (!isRecord(value)) throw new Error("Invalid native response event.");
    if (value.error != null || value.type === "error") {
      if (started || finished) throw new Error("The native provider failed after output.");
      failed = true;
      return;
    }
    if (!Array.isArray(value.choices) || value.choices.length > 1) {
      throw new Error("Invalid native response choices.");
    }
    if (value.choices.length === 0) return;
    const choice = value.choices[0];
    if (!isRecord(choice) || (choice.index != null && choice.index !== 0)) {
      throw new Error("Invalid native response choice.");
    }
    if (choice.message != null || !isRecord(choice.delta)) {
      throw new Error("Invalid native response delta.");
    }
    if (finished) throw new Error("Unexpected event after native finish.");
    const delta = choice.delta;
    if (delta.role != null && delta.role !== "assistant") throw new Error("Invalid native response role.");
    for (const name of ["content", "reasoning_content", "reasoning", "refusal"]) {
      if (delta[name] != null && typeof delta[name] !== "string") throw new Error("Invalid native response text.");
    }
    if (delta.tool_calls != null) {
      if (!Array.isArray(delta.tool_calls)) throw new Error("Invalid native tool_calls delta.");
      for (const tc of delta.tool_calls) {
        if (!isRecord(tc)) throw new Error("Invalid native tool_calls delta.");
        if (tc.index != null && (!Number.isSafeInteger(tc.index) || tc.index < 0)) throw new Error("Invalid native tool_calls delta.");
        if (tc.id != null && typeof tc.id !== "string") throw new Error("Invalid native tool_calls delta.");
        if (tc.type != null && tc.type !== "function") throw new Error("Invalid native tool_calls delta.");
        if (tc.function != null) {
          if (!isRecord(tc.function)) throw new Error("Invalid native tool_calls delta.");
          if (tc.function.name != null && typeof tc.function.name !== "string") throw new Error("Invalid native tool_calls delta.");
          if (tc.function.arguments != null && typeof tc.function.arguments !== "string") throw new Error("Invalid native tool_calls delta.");
        }
      }
    }
    if (delta.content || delta.reasoning_content || delta.reasoning || delta.refusal || delta.tool_calls?.length) {
      started = true;
    }
    if (choice.finish_reason != null) {
      if (!NATIVE_FINISH_REASONS.has(choice.finish_reason)) throw new Error("Invalid native finish reason.");
      finished = true;
    }
    capture(value);
  };

  const handleBlock = async (block, controller) => {
    const frame = parseSseFrame(block);
    check(frame);
    if (frame.isDone && !failed) await complete();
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
      if (!finished && !done && !failed) throw new Error("The native stream ended without a terminal event.");
      if (!failed) await complete();
    },
  });

  return rebuildResponse(response, response.body.pipeThrough(transform));
}
