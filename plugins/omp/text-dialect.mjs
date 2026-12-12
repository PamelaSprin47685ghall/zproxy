// The client owns the tool dialect. Forward only text history, never native calls.
import { createHash } from "node:crypto";

const ROLES = new Set(["system", "developer", "user", "assistant"]);
const OPTIONS = ["temperature", "top_p", "max_tokens", "max_completion_tokens",
  "reasoning_effort", "stop", "seed", "frequency_penalty", "presence_penalty", "n"];

const hasCalls = value => value != null && (!Array.isArray(value) || value.length !== 0);
const hasChoice = value => value != null && value !== "none";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function textMessage(message) {
  if (!message || !ROLES.has(message.role) || hasCalls(message.tool_calls)
    || message.tool_call_id != null || message.function_call != null) {
    throw new Error("Text dialect providers require client-encoded tool history.");
  }
  let content = message.content;
  if (Array.isArray(content) && content.every(part => part?.type === "text" && typeof part.text === "string")) {
    content = content.map(part => ({ type: "text", text: part.text }));
  } else if (typeof content !== "string") {
    throw new Error("Text dialect providers accept text content only.");
  }
  const result = { role: message.role, content };
  for (const name of ["name", "reasoning_content"]) {
    if (typeof message[name] === "string") result[name] = message[name];
  }
  return result;
}

export function prepareTextDialectRequest(body, model, userId) {
  if (body.stream !== true) throw new Error("Text dialect providers require streaming chat completions.");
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
  const outgoing = { model: model.id, messages: body.messages.map(textMessage), stream: true, user };
  for (const name of OPTIONS) if (Object.hasOwn(body, name)) outgoing[name] = body[name];
  if (typeof body.stream_options?.include_usage === "boolean") {
    outgoing.stream_options = { include_usage: body.stream_options.include_usage };
  }
  // Caller-chosen session keys cannot select another user's upstream session.
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key) {
    outgoing.prompt_cache_key = digest(["zproxy-text-dialect-session-v1", user, body.prompt_cache_key]);
  }
  return outgoing;
}

// Inspect only the OpenAI envelope. XML and all other text stay opaque.
export function checkTextDialectFrame(frame) {
  if (!frame.data || frame.isDone) return;
  const value = frame.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid text dialect response event.");
  }
  if (!Array.isArray(value.choices)) return;
  for (const choice of value.choices) {
    if (choice?.finish_reason === "tool_calls" || choice?.finish_reason === "function_call"
      || [choice?.delta, choice?.message].some(message => message && (hasCalls(message.tool_calls)
        || message.function_call != null || message.tool_call_id != null))) {
      throw new Error("The text dialect provider returned a native tool call.");
    }
  }
}
