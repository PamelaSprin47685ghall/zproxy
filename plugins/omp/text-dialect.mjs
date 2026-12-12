// The client owns the tool dialect. Forward content, never native calls.
import { createHash } from "node:crypto";

const ROLES = new Set(["system", "developer", "user", "assistant"]);
const OPTIONS = ["temperature", "top_p", "max_tokens", "max_completion_tokens",
  "reasoning_effort", "stop", "seed", "frequency_penalty", "presence_penalty", "n"];
const FINISH_REASONS = new Set(["stop", "length", "content_filter"]);
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_DETAILS = new Set(["auto", "low", "high"]);

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const hasCalls = value => value != null && (!Array.isArray(value) || value.length !== 0);
const hasChoice = value => value != null && value !== "none";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const nativeCall = value => value && (hasCalls(value.tool_calls) || value.function_call != null || value.tool_call_id != null);

function imagePart(part, allowImages) {
  const image = part.image_url;
  if (!allowImages || !record(image) || typeof image.url !== "string"
    || image.url.length > Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 + 64) {
    throw new Error("The selected text dialect model requires bounded inline images.");
  }
  const match = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image.url);
  if (!match || match[1].length % 4 !== 0 || Buffer.byteLength(match[1], "base64") > MAX_INLINE_IMAGE_BYTES
    || (image.detail != null && !IMAGE_DETAILS.has(image.detail))) {
    throw new Error("Invalid inline image.");
  }
  return { type: "image_url", image_url: { url: image.url, ...(image.detail != null ? { detail: image.detail } : {}) } };
}

function textMessage(message, allowImages) {
  if (!record(message) || !ROLES.has(message.role) || nativeCall(message)) {
    throw new Error("Text dialect providers require client-encoded tool history.");
  }
  let content = message.content;
  if (Array.isArray(content)) {
    content = content.map(part => {
      if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
      if (part?.type === "image_url") return imagePart(part, allowImages && message.role === "user");
      throw new Error("Unsupported text dialect message content.");
    });
  } else if (typeof content !== "string") {
    throw new Error("Text dialect providers require text or supported inline content.");
  }
  const result = { role: message.role, content };
  for (const name of ["name", "reasoning_content"]) {
    if (typeof message[name] === "string") result[name] = message[name];
  }
  return result;
}

export function prepareTextDialectRequest(body, model, userId) {
  if (!record(body) || (body.stream !== undefined && typeof body.stream !== "boolean")) {
    throw new Error("Invalid text dialect completion stream option.");
  }
  if (body.n != null && body.n !== 1) throw new Error("Text dialect providers require one completion.");
  if (hasCalls(body.tools) || hasCalls(body.functions) || hasChoice(body.tool_choice)
    || hasChoice(body.function_call) || (body.parallel_tool_calls != null && body.parallel_tool_calls !== false)) {
    throw new Error("Enable the client tool dialect; native tool calls are not supported.");
  }
  if (!Array.isArray(body.messages) || !body.messages.length) throw new Error("Text messages are required.");
  if (body.response_format != null && body.response_format.type !== "text") {
    throw new Error("Text dialect providers require a text response format.");
  }
  if (typeof userId !== "string" || !userId) throw new Error("An authenticated user is required.");
  const user = digest(["zproxy-text-dialect-user-v1", userId, model.provider, model.id]);
  // Both caller modes use upstream SSE. Only the local decoder buffers a reply.
  const allowImages = Array.isArray(model.input) && model.input.includes("image");
  const outgoing = { model: model.id, messages: body.messages.map(message => textMessage(message, allowImages)), stream: true, user };
  for (const name of OPTIONS) if (Object.hasOwn(body, name)) outgoing[name] = body[name];
  if (body.stream !== true) outgoing.stream_options = { include_usage: true };
  else if (typeof body.stream_options?.include_usage === "boolean") {
    outgoing.stream_options = { include_usage: body.stream_options.include_usage };
  }
  // Caller-chosen session keys cannot select another user's upstream session.
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key) {
    outgoing.prompt_cache_key = digest(["zproxy-text-dialect-session-v1", user, body.prompt_cache_key]);
  }
  return outgoing;
}

// Own only the OpenAI envelope and its lifecycle. The text is opaque.
export function createTextDialectGuard() {
  let started = false;
  let finished = false;
  let done = false;
  let failed = false;
  return {
    check(frame) {
      if (!frame.data) return;
      if (done) throw new Error("Unexpected event after text dialect termination.");
      if (frame.isDone) { done = true; return; }
      if (failed) throw new Error("Unexpected event after text dialect termination.");
      const value = frame.json();
      if (!record(value)) throw new Error("Invalid text dialect response event.");
      // Initial errors are consumed and redacted by the existing admission path.
      // Never pass a late provider error (which may contain private details).
      if (value.error != null || value.type === "error") {
        if (started || finished) throw new Error("The text dialect provider failed after output.");
        failed = true;
        return;
      }
      if (!Array.isArray(value.choices) || value.choices.length > 1) {
        throw new Error("Invalid text dialect response choices.");
      }
      if (!value.choices.length) return; // Usage or metadata only.
      const choice = value.choices[0];
      if (!record(choice) || (choice.index != null && choice.index !== 0)) {
        throw new Error("Invalid text dialect response choice.");
      }
      if (choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call"
        || nativeCall(choice.delta) || nativeCall(choice.message)) {
        throw new Error("The text dialect provider returned a native tool call.");
      }
      if (finished || choice.message != null || !record(choice.delta)) {
        throw new Error("Invalid text dialect response delta.");
      }
      const delta = choice.delta;
      if (delta.role != null && delta.role !== "assistant") throw new Error("Invalid text dialect response role.");
      for (const name of ["content", "reasoning_content", "reasoning", "refusal"]) {
        if (delta[name] != null && typeof delta[name] !== "string") throw new Error("Invalid text dialect response text.");
      }
      if (delta.content || delta.reasoning_content || delta.reasoning || delta.refusal) started = true;
      if (choice.finish_reason != null) {
        if (!FINISH_REASONS.has(choice.finish_reason)) throw new Error("Invalid text dialect finish reason.");
        finished = true;
      }
    },
    finish() {
      if (!finished && !done && !failed) throw new Error("The text dialect stream ended without a terminal event.");
    },
  };
}
