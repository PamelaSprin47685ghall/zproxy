// Per-API request rewriting.
//
// The gateway speaks three inbound dialects. Each adapter knows where its
// dialect keeps the model, the reasoning effort, and the output-token limit, how
// it spells an error, and how its conversation reads as a canonical transcript.
// The router itself never touches a field name.

import { chatTranscript, messagesTranscript, responsesTranscript } from "./canonical.mjs";

/** Content-part types that carry an image across the three dialects. */
const IMAGE_PART_TYPES = new Set(["image_url", "input_image", "image"]);

/** Effort levels Anthropic output_config accepts. */
const ANTHROPIC_OUTPUT_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** How a streamed event bears on an attempt that is still being judged. */
export const STREAM_EVENT = Object.freeze({
  ERROR: "error",
  PROGRESS: "progress",
  PREAMBLE: "preamble",
});

/** Responses event types that only the provider's answer can produce. */
const RESPONSES_PROGRESS = /^response\.(output|reasoning|content_part|function_call|completed|incomplete)/;

/** Anthropic event types that only the provider's answer can produce. */
const MESSAGES_PROGRESS = new Set(["content_block_start", "content_block_delta", "message_delta", "message_stop"]);

/** True when any message part anywhere in `value` is an image. */
export function containsImage(value) {
  const stack = [{ node: value, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== "object") continue;
    visited += 1;
    if (visited > 200_000) return false;
    if (Array.isArray(node)) {
      if (depth >= 64) continue;
      for (const entry of node) stack.push({ node: entry, depth: depth + 1 });
      continue;
    }
    if (IMAGE_PART_TYPES.has(node.type)) return true;
    if (depth >= 64) continue;
    for (const child of Object.values(node)) {
      if (child && typeof child === "object") stack.push({ node: child, depth: depth + 1 });
    }
  }
  return false;
}

/** OpenAI Chat Completions: `reasoning_effort`, `max_completion_tokens`. */
const chat = {
  name: "openai-chat",
  conversation: (body) => body.messages,
  transcript: chatTranscript,
  readEffort: (body) => body.reasoning_effort,
  writeEffort(body, level) {
    if (level === undefined) delete body.reasoning_effort;
    else body.reasoning_effort = level;
  },
  writeMaxTokens(body, limit) {
    delete body.max_tokens;
    body.max_completion_tokens = limit;
  },
  requestUsage(body) {
    if (body.stream !== true) return;
    body.stream_options = { ...(body.stream_options ?? {}), include_usage: true };
  },
  isOutputEvent({ data }) {
    return (data?.choices ?? []).some((choice) =>
      Boolean(
        choice.delta?.content ||
          choice.delta?.reasoning_content ||
          choice.delta?.reasoning ||
          choice.delta?.tool_calls?.length,
      ),
    );
  },
  errorBody: (message, type) => ({ error: { message, type } }),
  classifyEvent({ name, data }) {
    if (name === "error" || data?.type === "error" || data?.error) return STREAM_EVENT.ERROR;
    const answered = (data?.choices ?? []).some(
      (choice) =>
        choice.finish_reason ||
        choice.delta?.content ||
        choice.delta?.reasoning_content ||
        choice.delta?.reasoning ||
        choice.delta?.tool_calls?.length,
    );
    return answered || data?.usage ? STREAM_EVENT.PROGRESS : STREAM_EVENT.PREAMBLE;
  },
};

/** OpenAI Responses: `reasoning.effort`, `max_output_tokens`. */
const responses = {
  name: "openai-responses",
  conversation: (body) => body.input,
  transcript: responsesTranscript,
  readEffort: (body) => body.reasoning?.effort,
  writeEffort(body, level) {
    if (body.reasoning) {
      const reasoning = { ...body.reasoning };
      delete reasoning.effort;
      body.reasoning = reasoning;
    }
    if (level !== undefined) body.reasoning = { ...(body.reasoning ?? {}), effort: level };
  },
  writeMaxTokens(body, limit) {
    body.max_output_tokens = limit;
  },
  errorBody: (message, type) => ({ error: { message, type } }),
  isOutputEvent({ name, data }) {
    const type = data?.type ?? name ?? "";
    return /^response\.(output_text|reasoning_summary_text|reasoning_text|function_call_arguments)\.delta$/.test(type);
  },
  classifyEvent({ name, data }) {
    const type = data?.type ?? name;
    if (type === "error" || type === "response.failed" || data?.error) return STREAM_EVENT.ERROR;
    return RESPONSES_PROGRESS.test(type ?? "") ? STREAM_EVENT.PROGRESS : STREAM_EVENT.PREAMBLE;
  },
};

/**
 * Anthropic Messages: `output_config.effort` or `thinking`.
 * "none" disables thinking; "minimal" has no spelling, so it rides as "low".
 */
const messages = {
  name: "anthropic-messages",
  conversation: (body) => body.messages,
  transcript: messagesTranscript,
  readEffort(body) {
    if (body.output_config?.effort) return body.output_config.effort;
    if (body.thinking?.type === "disabled") return "none";
    if (body.thinking?.type === "enabled") return "high";
    return undefined;
  },
  writeEffort(body, level) {
    const outputConfig = { ...(body.output_config ?? {}) };
    delete outputConfig.effort;
    delete body.thinking;
    if (level === "none") {
      body.thinking = { type: "disabled" };
    } else if (level !== undefined) {
      outputConfig.effort = ANTHROPIC_OUTPUT_EFFORTS.has(level) ? level : "low";
    }
    if (Object.keys(outputConfig).length > 0) body.output_config = outputConfig;
    else delete body.output_config;
  },
  writeMaxTokens(body, limit) {
    body.max_tokens = limit;
  },
  errorBody: (message, type) => ({ type: "error", error: { type, message } }),
  isOutputEvent({ name, data }) {
    const type = data?.type ?? name;
    if (type === "content_block_delta") return true;
    if (type !== "content_block_start") return false;
    const block = data?.content_block;
    return block?.type === "tool_use" || Boolean(block?.text);
  },
  classifyEvent({ name, data }) {
    const type = data?.type ?? name;
    if (type === "error" || data?.error) return STREAM_EVENT.ERROR;
    return MESSAGES_PROGRESS.has(type) ? STREAM_EVENT.PROGRESS : STREAM_EVENT.PREAMBLE;
  },
};

/** Inbound path to dialect adapter. */
export const FORMATS = Object.freeze({
  "/v1/chat/completions": chat,
  "/v1/responses": responses,
  "/v1/messages": messages,
});

/** The adapter for a request path, or undefined for a path the router does not serve. */
export function formatForPath(pathname) {
  return FORMATS[pathname];
}

/** The provider part of a provider-qualified model id. */
export function providerOf(model) {
  const slash = typeof model === "string" ? model.indexOf("/") : -1;
  return slash > 0 ? model.slice(0, slash) : undefined;
}

/**
 * A copy of the client body aimed at one candidate.
 * @param {object} format adapter
 * @param {object} body parsed client body, left untouched at the top level
 * @param {{model: string, effort: string|undefined, maxTokens: number}} target
 */
export function rewriteBody(format, body, { model, effort, maxTokens, preserveEffort = false }) {
  const next = { ...body };
  next.model = model;
  // A passthrough route keeps the client's own thinking fields. Writing them
  // back is not the same thing: some writers delete a field when the level is
  // absent, and the Anthropic writer rewrites `thinking` from `output_config`.
  if (!preserveEffort) format.writeEffort(next, effort);
  format.writeMaxTokens(next, maxTokens);
  format.requestUsage?.(next);
  return next;
}

/**
 * The liveness probe: a minimal, non-streaming chat completion.
 * @param {{model: string, effort: string|undefined, maxTokens: number, prompt: string}} spec
 */
export function probeBody({ model, effort, maxTokens, prompt }) {
  const body = { model, stream: false, messages: [{ role: "user", content: prompt }] };
  chat.writeEffort(body, effort);
  chat.writeMaxTokens(body, maxTokens);
  return body;
}
