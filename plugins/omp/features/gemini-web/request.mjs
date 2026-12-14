// Gemini Web request translation, stable session prefix hashing, and stream guarding.

import { createHash } from "node:crypto";
import { encodeInbandToolHistory, parseInbandToolMessage, renderInbandToolPrompt } from "@oh-my-pi/pi-ai/dialect";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { normalizeOpenAIRequest } from "../../contract.mjs";
import { GEMINI_WEB_PROVIDER } from "../../gemini-web-auth.mjs";
import { validateInlineImageUrl } from "../../lib/media.mjs";
import { rebuildResponse, transformSseStream } from "../../lib/sse.mjs";
import { buildXmlDialectContext, canonicalizeXmlAssistantMessage } from "../../lib/xml-dialect.mjs";
import { createTextDialectGuard } from "../../text-dialect.mjs";

const MAX_CAPTURED_REPLY_CHARS = 2 * 1024 * 1024;
const MAX_RESUME_CANDIDATES = 256;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateInlineImages(messages, allowImages) {
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "image_url") continue;
      const allowRole = message.role === "user" || message.role === "tool";
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const detail = isRecord(part.image_url) ? part.image_url.detail : undefined;
      if (!allowImages || !allowRole) {
        throw new Error("Gemini Web accepts only bounded inline data:image/* attachments in user or tool messages.");
      }
      validateInlineImageUrl(url, detail, {
        boundMessage: "Gemini Web accepts only bounded inline data:image/* attachments in user or tool messages.",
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
      if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
      else if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
        images.push(createHash("sha256").update(part.image_url.url).digest("hex").slice(0, 32));
      }
    }
    return { r: role, t: texts.join("\n").trim(), ...(images.length ? { i: images } : {}) };
  }
  return { r: role, t: "" };
}

/** Deterministic 128-bit prefix hash over canonicalized Gemini Web worker messages. */
export function hashWorkerHistory(messages) {
  return createHash("sha256")
    .update(JSON.stringify({ v: 1, m: messages.map(canonicalizeWorkerMessage) }))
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

/** Compute the canonical XML-encoded assistant text that next-turn history encoding will produce. */
export function canonicalXmlAssistantReply(rawText, modelId, activeTools, allTools) {
  const seed = {
    role: "assistant",
    content: [{ type: "text", text: rawText }],
    api: "openai-completions",
    provider: GEMINI_WEB_PROVIDER,
    model: modelId,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
  const canonical = canonicalizeXmlAssistantMessage(seed, activeTools, allTools, {
    parseInbandToolMessage,
    encodeInbandToolHistory,
  });
  return toWorkerAssistantContent(canonical?.content ?? []);
}

/**
 * Parse a standard OpenAI chat-completions request and encode tools/history via OMP's XML dialect
 * while keeping per-turn `turnDirective` outside the stable prefix hash.
 */
export function prepareGeminiWebRequest(body, model) {
  if (!isRecord(body) || (body.stream !== undefined && typeof body.stream !== "boolean")) {
    throw new Error("Invalid completion stream option.");
  }
  if (body.n != null && body.n !== 1) throw new Error("Gemini Web supports one completion per request.");
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("Messages are required.");
  }
  if (body.response_format != null && body.response_format.type !== "text") {
    throw new Error("Gemini Web requires a text response format.");
  }
  if (Array.isArray(body.functions) && body.functions.length > 0) {
    throw new Error("Legacy functions are not supported; pass standard OpenAI tools.");
  }
  if (body.function_call != null && body.function_call !== "none") {
    throw new Error("Legacy function_call is not supported; pass standard OpenAI tool_choice.");
  }

  const allowImages = Array.isArray(model.input) && model.input.includes("image");
  validateInlineImages(body.messages, allowImages);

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
  });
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
    turnDirective,
    resumeCandidates,
    resumeKey: resumeCandidates[0]?.key ?? "",
  };
}

/** Guard a Gemini Web SSE response envelope and optionally capture the completed reply for session binding. */
export function guardDialectStream(response, onComplete) {
  const guard = createTextDialectGuard();
  let turnId = "";
  let captured = "";
  let captureOverflow = false;
  let completed = false;
  const complete = () => {
    if (completed || !onComplete || !turnId || captureOverflow) return;
    completed = true;
    onComplete({ turnId, text: captured });
  };
  return rebuildResponse(response, transformSseStream(response.body, {
    onFrame(frame, emit) {
      guard.check(frame);
      if (onComplete && frame.data) {
        if (frame.isDone) {
          complete();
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
      emit(frame.raw + "\n\n");
    },
    onFlush() {
      guard.finish();
      complete();
    },
  }));
}
