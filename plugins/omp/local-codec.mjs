// Run the official OMP response adapters against one supplied response.
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { reachesOfficialEndpoint } from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { parseRequest, encodeResponse, encodeStream } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { buildToolIdMap, normalizeOpenAIRequest, parseRecipe } from "./contract.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./error-redact.mjs";

const utf8 = new TextEncoder();
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const MAX_VISIBLE_BYTES = 16 * 1024 * 1024;
const PARSER_VALUE = "zproxy-local-response-parser";
function unwrapGoogleCliSse(stream) {
  const decoder = new TextDecoder();
  let pending = "";
  const transformFrame = block => {
    const lines = block.split(/\r?\n/);
    const dataLines = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart());
    if (!dataLines.length) return block;
    const raw = dataLines.join("\n");
    if (raw === "[DONE]") return block;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && "response" in parsed) {
        return "data: " + JSON.stringify(parsed.response);
      }
    } catch {}
    return block;
  };
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop() ?? "";
      for (const b of blocks) {
        if (b.trim()) controller.enqueue(utf8.encode(transformFrame(b) + "\n\n"));
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.trim()) controller.enqueue(utf8.encode(transformFrame(pending) + "\n\n"));
    },
  }));
}

function wrapGoogleCliStream(streamGoogle) {
  return (model, context, options) => {
    const cliFetch = async (input, init) => {
      const resp = await options.fetch(input, init);
      if (!resp.body) return resp;
      return new Response(unwrapGoogleCliSse(resp.body), {
        status: resp.status, statusText: resp.statusText, headers: resp.headers,
      });
    };
    return streamGoogle({ ...model, api: "google-generative-ai" }, context, { ...options, fetch: cliFetch });
  };
}

const PROVIDERS = Object.freeze({
  "openai-completions": () => import("@oh-my-pi/pi-ai/providers/openai-completions").then(module => module.streamOpenAICompletions),
  "openai-responses": () => import("@oh-my-pi/pi-ai/providers/openai-responses").then(module => module.streamOpenAIResponses),
  "anthropic-messages": () => import("@oh-my-pi/pi-ai/providers/anthropic").then(module => module.streamAnthropic),
  "google-generative-ai": () => import("@oh-my-pi/pi-ai/providers/google").then(module => module.streamGoogle),
  // OMP 19.3.0 removed google-gemini-cli; fall back to streamGoogle and unwrap { response } SSE frames.
  "google-gemini-cli": async () => {
    try {
      const m = await import("@oh-my-pi/pi-ai/providers/google-gemini-cli");
      return m.streamGoogleGeminiCli;
    } catch {
      const m = await import("@oh-my-pi/pi-ai/providers/google");
      return wrapGoogleCliStream(m.streamGoogle);
    }
  },
});

export function streamBytes(bytes) {
  return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
}

export function jsonResponse(value, status = 200) {
  return new Response(streamBytes(utf8.encode(JSON.stringify(value))), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function errorResponse(message, status = 502, detail) {
  const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
  const cleanDetail = typeof detail === "string" && detail ? extractErrorText(detail, MAX_ERROR_DETAIL_CHARS) : undefined;
  const cleanMessage = (typeof message === "string" && message ? extractErrorText(message, MAX_ERROR_DETAIL_CHARS) : "")
    || cleanDetail
    || "The local OMP parser failed.";
  return jsonResponse({ error: {
    message: cleanMessage,
    type: safeStatus < 500 ? "invalid_request_error" : "upstream_error",
    ...(cleanDetail ? { detail: cleanDetail } : {}),
  } }, safeStatus);
}

function localModel(recipe) {
  const spec = {
    ...recipe, name: recipe.id,
    baseUrl: "http://zproxy.invalid/v1", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const policy = resolveModelPolicy(spec);
  return { ...spec, identity: policy.identity, thinking: policy.thinking, compat: { ...policy.compat, ...recipe.compat } };
}

function sanitizeToolBlock(block) {
  if (!block || block.type !== "toolCall") return block;
  if (block.arguments !== null && block.arguments !== undefined && typeof block.arguments === "object") return block;
  return { ...block, arguments: {} };
}

function sanitizeMessageTools(message) {
  if (!Array.isArray(message?.content)) return message;
  let changed = false;
  const next = message.content.map(block => {
    const clean = sanitizeToolBlock(block);
    if (clean !== block) changed = true;
    return clean;
  });
  return changed ? { ...message, content: next } : message;
}

function sanitizeEventTools(event) {
  let copy = null;
  if (event.toolCall?.type === "toolCall") {
    const clean = sanitizeToolBlock(event.toolCall);
    if (clean !== event.toolCall) copy = { ...event, toolCall: clean };
  }
  for (const key of ["partial", "message", "error"]) {
    const current = event[key];
    if (!current?.content) continue;
    const clean = sanitizeMessageTools(current);
    if (clean !== current) {
      copy ??= { ...event };
      copy[key] = clean;
    }
  }
  return copy ?? event;
}

/**
 * Protocol-agnostic IR guard over OMP's AssistantMessageEventStream:
 * - prevents `stringifyArgs(null)` crashes on null tool arguments
 * - ensures paired `toolcall_start`/`toolcall_end` before non-truncated `done`
 * - emits metadata-only diagnostics when `ZPROXY_OMP_TRACE=1`
 */
async function* guardIrEvents(events, traceContext) {
  const started = new Set();
  const ended = new Set();
  const trace = process.env.ZPROXY_OMP_TRACE === "1";
  let terminalMessage;
  for await (const rawEvent of events) {
    const event = sanitizeEventTools(rawEvent);
    if (event.type === "toolcall_start") {
      started.add(event.contentIndex);
      yield event;
      continue;
    }
    if (event.type === "toolcall_delta") {
      if (!started.has(event.contentIndex)) {
        started.add(event.contentIndex);
        yield { type: "toolcall_start", contentIndex: event.contentIndex, partial: event.partial };
      }
      yield event;
      continue;
    }
    if (event.type === "toolcall_end") {
      if (!started.has(event.contentIndex)) {
        started.add(event.contentIndex);
        yield { type: "toolcall_start", contentIndex: event.contentIndex, partial: event.partial };
      }
      ended.add(event.contentIndex);
      yield event;
      continue;
    }
    if (event.type === "done" && Array.isArray(event.message?.content)) {
      terminalMessage = event.message;
      const truncated = event.reason === "length" || event.message.stopReason === "length";
      if (!truncated) {
        for (let i = 0; i < event.message.content.length; i++) {
          const block = event.message.content[i];
          if (block?.type !== "toolCall") continue;
          if (!started.has(i)) {
            started.add(i);
            yield { type: "toolcall_start", contentIndex: i, partial: event.message };
          }
          if (!ended.has(i)) {
            ended.add(i);
            yield { type: "toolcall_end", contentIndex: i, toolCall: block, partial: event.message };
          }
        }
      }
    } else if (event.type === "error") {
      terminalMessage = event.error;
    }
    yield event;
  }
  if (trace && traceContext) {
    const content = Array.isArray(terminalMessage?.content) ? terminalMessage.content : [];
    const toolCalls = content
      .filter(b => b?.type === "toolCall")
      .map(b => {
        const serialized = JSON.stringify(b.arguments ?? {});
        return { id: b.id, name: b.name, argsLen: serialized.length, emptyArgs: serialized === "{}" };
      });
    const textChars = content.filter(b => b?.type === "text").reduce((n, b) => n + (b.text?.length ?? 0), 0);
    process.stderr.write(`zproxy-omp trace ${JSON.stringify({
      ...traceContext,
      stopReason: terminalMessage?.stopReason ?? null,
      textChars,
      toolCalls,
    })}\n`);
  }
}

/** Bound total source bytes and cancel the source when the client leaves. */
function responseBody(source, controller, limit) {
  if (!source) throw new Error("The upstream response has no body.");
  const reader = source.getReader();
  let total = 0;
  let closed = false;
  let released = false;
  const stop = () => { void reader.cancel(controller.signal.reason).catch(() => {}); };
  controller.signal.addEventListener("abort", stop, { once: true });
  if (controller.signal.aborted) stop();
  const cleanup = () => {
    if (released) return;
    released = true;
    controller.signal.removeEventListener("abort", stop);
    reader.releaseLock();
  };
  return new ReadableStream({
    async pull(output) {
      try {
        if (closed) return;
        if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Cancelled.");
        const next = await reader.read();
        if (closed) return;
        if (next.done) { closed = true; cleanup(); output.close(); return; }
        total += next.value.byteLength;
        if (total > limit) throw new Error("The upstream response exceeds the local parser byte limit.");
        output.enqueue(next.value);
      } catch (error) {
        if (closed) return;
        closed = true;
        controller.abort(error);
        cleanup();
        output.error(error);
      }
    },
    async cancel(reason) {
      if (closed) return;
      closed = true;
      // Official parsers cancel their source after a terminal event. That is
      // normal completion, not cancellation of the caller's response.
      await reader.cancel(reason).catch(() => {});
      cleanup();
    },
  });
}

function restoreToolId(id, mapping) {
  if (typeof id !== "string" || mapping.size === 0) return id;
  if (mapping.has(id)) return mapping.get(id);
  const sep = id.indexOf("|");
  if (sep > 0) {
    const prefix = id.slice(0, sep);
    if (mapping.has(prefix)) return `${mapping.get(prefix)}${id.slice(sep)}`;
  }
  return id;
}

function restoreIds(message, mapping) {
  if (!message?.content || mapping.size === 0) return;
  for (const block of message.content) {
    if (block.type === "toolCall") block.id = restoreToolId(block.id, mapping);
  }
}

function restoredEvent(event, mapping) {
  if (mapping.size === 0) return event;
  const copy = { ...event };
  if (event.toolCall?.type === "toolCall") {
    const restored = restoreToolId(event.toolCall.id, mapping);
    if (restored !== event.toolCall.id) copy.toolCall = { ...event.toolCall, id: restored };
  }
  for (const key of ["partial", "message", "error"]) {
    if (!event[key]?.content) continue;
    copy[key] = { ...event[key], content: event[key].content.map(block => {
      if (block.type !== "toolCall") return block;
      const restored = restoreToolId(block.id, mapping);
      return restored !== block.id ? { ...block, id: restored } : block;
    }) };
  }
  return copy;
}

const EVENT_RECORD_BYTES = 512;
const TEXT_DELTA_COPIES = 2;
const TOOL_DELTA_COPIES = 3;

/**
 * Retained bytes of one held event.
 *
 * Every held event points at the parser's single live `partial` message, so
 * that snapshot is shared: charging it once per event would multiply one
 * object by the pending count, and copying it would create the duplication
 * this limit exists to bound. The snapshot itself therefore stays free, and
 * only the bytes the event owns are charged.
 *
 * A streamed delta is still retained more than once. The parser keeps the
 * delta string on the event and appends the same bytes into `partial`; tool
 * arguments gain a third form, the parsed arguments object beside the raw
 * JSON. A one-copy charge hid most of a large tool state, so each delta pays
 * its real multiplicity instead of a flat record.
 */
function heldEventBytes(event, metadata) {
  let bytes = EVENT_RECORD_BYTES;
  if (typeof event.delta === "string") {
    const copies = event.type === "toolcall_delta" ? TOOL_DELTA_COPIES : TEXT_DELTA_COPIES;
    bytes += Buffer.byteLength(event.delta) * copies;
  }
  const part = event.toolCall ?? event.partial?.content?.[event.contentIndex];
  if (part?.type === "toolCall") {
    const size = [part.id, part.name, part.thoughtSignature]
      .reduce((total, value) => total + (typeof value === "string" ? Buffer.byteLength(value) : 0), 0);
    const previous = metadata.get(event.contentIndex) ?? 0;
    bytes += Math.max(0, size - previous);
    metadata.set(event.contentIndex, Math.max(previous, size));
  }
  return bytes;
}
/** The only retained output shim: keep late reasoning before visible output. */
async function* orderedEvents(events, mapping, enabled, limit) {
  const pending = [];
  const metadata = new Map();
  let bytes = 0;
  for await (const event of events) {
    const bodyEvent = event.type === "text_delta" || event.type.startsWith("toolcall_");
    if (enabled && bodyEvent) {
      bytes += heldEventBytes(event, metadata);
      if (bytes > limit) throw new Error("The reasoning-order buffer exceeds its byte limit.");
      pending.push(event);
      continue;
    }
    if (event.type === "done" || event.type === "error") {
      for (const held of pending) yield restoredEvent(held, mapping);
      pending.length = 0;
      metadata.clear();
      bytes = 0;
    }
    yield restoredEvent(event, mapping);
  }
  for (const held of pending) yield restoredEvent(held, mapping);
}

export function legacyResponse(chat) {
  return {
    id: chat.id.replace(/^chatcmpl-/, "cmpl-"), object: "text_completion", created: chat.created, model: chat.model,
    choices: chat.choices.map(choice => ({ index: choice.index, text: choice.message.content ?? "", finish_reason: choice.finish_reason, logprobs: null,
      ...(choice.message.reasoning_content ? { reasoning_content: choice.message.reasoning_content } : {}) })),
    usage: chat.usage,
  };
}

/** Convert only the official encoder's bounded SSE frames for the legacy route. */
export function legacyStream(source) {
  let pending = "";
  const decoder = new TextDecoder();
  const convert = frame => frame.split("\n").map(line => {
    if (!line.startsWith("data: ") || line === "data: [DONE]") return line;
    const value = JSON.parse(line.slice(6));
    if (!Array.isArray(value.choices)) return line;
    return `data: ${JSON.stringify({ ...value, id: value.id.replace(/^chatcmpl-/, "cmpl-"), object: "text_completion",
      choices: value.choices.map(choice => ({ index: choice.index, text: choice.delta?.content ?? "", finish_reason: choice.finish_reason, logprobs: null,
        ...(choice.delta?.reasoning_content ? { reasoning_content: choice.delta.reasoning_content } : {}) })) })}`;
  }).join("\n");
  return source.pipeThrough(new TransformStream({
    transform(chunk, output) {
      pending += decoder.decode(chunk, { stream: true });
      if (utf8.encode(pending).byteLength > MAX_VISIBLE_BYTES) throw new Error("The completion frame exceeds its byte limit.");
      let end;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        output.enqueue(utf8.encode(`${convert(pending.slice(0, end))}\n\n`));
        pending = pending.slice(end + 2);
      }
    },
    flush(output) {
      pending += decoder.decode();
      if (pending) output.enqueue(utf8.encode(convert(pending)));
    },
  }));
}

/** Attach completion to the actual body lifetime, including early cancellation. */
export function finishBody(source, finish) {
  const reader = source.getReader();
  let finished = false;
  let closed = false;
  const done = () => { if (!finished) { finished = true; finish(); } };
  return new ReadableStream({
    async pull(output) {
      try {
        if (closed) return;
        const next = await reader.read();
        if (closed) return;
        if (next.done) { closed = true; done(); output.close(); }
        else output.enqueue(next.value);
      } catch (error) { if (!closed) { closed = true; done(); output.error(error); } }
    },
    async cancel(reason) { closed = true; try { await reader.cancel(reason); } finally { done(); } },
  });
}

export async function decodeUpstream({ path, request, recipe: recipeText, metadata, body, status = 200, headers = [], signal, reasoningOrder = false, maxResponseBytes = MAX_RESPONSE_BYTES, maxVisibleBytes = MAX_VISIBLE_BYTES }) {
  let recipe;
  let parsed;
  let mapping;
  try {
    recipe = parseRecipe(recipeText);
    parsed = parseRequest(normalizeOpenAIRequest(path, request));
    mapping = buildToolIdMap(request);
  } catch (error) {
    await body?.cancel(error).catch(() => {});
    throw error;
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? new Error("The client disconnected."));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const finish = () => {
    signal?.removeEventListener("abort", abort);
    controller.abort(new Error("The local response is complete."));
  };

  try {
    if (status < 200 || status >= 300) throw new Error("A raw OMP response must be successful.");
    const streamProvider = await PROVIDERS[recipe.api]();
    const source = new Response(responseBody(body, controller, maxResponseBytes), { status, headers });
    let used = false;
    const fetchOnce = async () => {
      if (used || controller.signal.aborted) {
        const error = new Error("The local OMP parser cannot retry or contact an upstream.");
        controller.abort(error);
        throw error;
      }
      used = true;
      return source;
    };
    // The request builder receives public tool definitions and fixed local data.
    // Its fetch hook consumes the supplied body; no request leaves this process.
    const context = { messages: [{ role: "user", content: "Decode the supplied response.", timestamp: 0 }], tools: parsed.context.tools };
    const model = localModel(recipe);
    const rawEvents = streamProvider(model, context, {
      apiKey: recipe.api === "google-gemini-cli" ? JSON.stringify({ token: PARSER_VALUE, projectId: PARSER_VALUE }) : PARSER_VALUE,
      fetch: fetchOnce, signal: controller.signal, maxHttpAttempts: 1, codexSseMaxAttempts: 1,
      acceptEmptyResponse: true, transport: "sse", statefulResponses: false, cacheRetention: "none",
      streamFirstEventTimeoutMs: 0, streamIdleTimeoutMs: 0,
      providerRetryWait: async () => { throw new Error("The local OMP parser cannot retry an upstream."); },
    });
    const traceContext = {
      requestId: metadata?.requestId ?? null,
      model: `${recipe.provider}/${recipe.id}`,
      api: recipe.api,
      stream: parsed.stream,
      toolsCount: parsed.context.tools?.length ?? 0,
      hasGoalTool: parsed.context.tools?.some(t => t.name === "goal") ?? false,
    };
    const guardedEvents = guardIrEvents(rawEvents, traceContext);
    const events = reachesOfficialEndpoint(model)
      ? guardedEvents
      : wrapLeakedThinkingStream(guardedEvents);
    if (!parsed.stream) {
      let message;
      for await (const event of events) {
        if (event.type === "done") message = event.message;
        if (event.type === "error") message = event.error;
      }
      if (!message) throw new Error("The OMP parser did not produce a final result.");
      restoreIds(message, mapping);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        finish();
        return errorResponse(message.errorMessage ?? "The upstream response could not be decoded.");
      }
      const encoded = encodeResponse(message, parsed.modelId);
      finish();
      return jsonResponse(path === "/v1/completions" ? legacyResponse(encoded) : encoded);
    }
    let encoded = encodeStream(orderedEvents(events, mapping, reasoningOrder, maxVisibleBytes), parsed.modelId, parsed.options, {
      // Input cancellation must still let the parser's terminal error close
      // the output. Only output cancellation stops the encoder itself.
      onCancel: reason => controller.abort(reason),
    });
    if (path === "/v1/completions") encoded = legacyStream(encoded);
    return new Response(finishBody(encoded, finish), { headers: {
      "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no",
    } });
  } catch (error) {
    finish();
    throw error;
  }
}
