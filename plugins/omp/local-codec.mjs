// Run the official OMP response adapters against one supplied response.
import { wrapInbandToolStream } from "@oh-my-pi/pi-ai/dialect";
import { isMacDialectProvider, stripToolFenceEvents, truncateAfterToolCallEvents, unmangleIrEvents } from "./lib/mac-mangle.mjs";
import { TOOL_SCHEMA_EVICTED_OVERFLOW_MESSAGE } from "./features/gemini-common/session-driver.mjs";
import { pickSafeHeaders } from "./lib/headers.mjs";
import { sanitizeThinkingIrEvents } from "./lib/thinking-sanitize.mjs";
import { encodeResponse, encodeStream, parseRequest } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { buildToolIdMap, normalizeOpenAIRequest, parseRecipe } from "./contract.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./lib/errors.mjs";
import { streamBytes } from "./lib/streams.mjs";
import { createDecodeTrace, tapSse, traceIr } from "./local/decode-trace.mjs";
import {
  guardIrEvents,
  orderedEvents,
  preserveStreamingUsagePresence,
  preserveUsagePresence,
  restoreIds,
} from "./local/ir-pipeline.mjs";
import { legacyResponse, legacyStream } from "./local/legacy-completions.mjs";
import {
  dropNonJsonInbandToolDeltas,
  localModel,
  PROVIDERS,
  recoverResponsesCalls,
} from "./local/providers.mjs";
import { createTrace, traceHeaders, traceStream } from "./trace.mjs";

export { legacyResponse, legacyStream, streamBytes };

const utf8 = new TextEncoder();
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const MAX_VISIBLE_BYTES = 16 * 1024 * 1024;
const PARSER_VALUE = "zproxy-local-response-parser";

export function jsonResponse(value, status = 200, extraHeaders) {
  const headers = pickSafeHeaders(extraHeaders, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  return new Response(streamBytes(utf8.encode(JSON.stringify(value))), {
    status,
    headers,
  });
}

export function errorResponse(message, status = 502, detail) {
  const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
  const cleanDetail = typeof detail === "string" && detail ? extractErrorText(detail, MAX_ERROR_DETAIL_CHARS) : undefined;
  const cleanMessage =
    (typeof message === "string" && message ? extractErrorText(message, MAX_ERROR_DETAIL_CHARS) : "") ||
    cleanDetail ||
    "The local OMP parser failed.";
  return jsonResponse({
    error: {
      message: cleanMessage,
      type: safeStatus < 500 ? "invalid_request_error" : "upstream_error",
      ...(cleanDetail ? { detail: cleanDetail } : {}),
    },
  }, safeStatus);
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
      await reader.cancel(reason).catch(() => {});
      cleanup();
    },
  });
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
      } catch (error) {
        if (!closed) { closed = true; done(); output.error(error); }
      }
    },
    async cancel(reason) {
      closed = true;
      try { await reader.cancel(reason); } finally { done(); }
    },
  });
}

// A context-overflow error (for example the evicted tool-schema signal turned
// into context_length_exceeded) must reach the caller as HTTP 400
// invalid_request_error with code context_length_exceeded.
const OVERFLOW_ERROR_TEXT = /context_length_exceeded|maximum context length is \d+ tokens|reduce the length of the messages/i;
function isOverflowErrorText(text) {
  return typeof text === "string" && OVERFLOW_ERROR_TEXT.test(text);
}
function overflowErrorResponse(message) {
  return jsonResponse({
    error: {
      message,
      type: "invalid_request_error",
      code: "context_length_exceeded",
    },
  }, 400);
}

async function* normalizeOverflowErrorEvents(events) {
  for await (const event of events) {
    if (event?.type === "error" && event.error && typeof event.error === "object") {
      const msg = event.error.errorMessage;
      if (isOverflowErrorText(msg) && !msg.includes("context_length_exceeded") && !/maximum context length is \d+ tokens/i.test(msg)) {
        yield { ...event, error: { ...event.error, errorMessage: TOOL_SCHEMA_EVICTED_OVERFLOW_MESSAGE } };
        continue;
      }
    }
    yield event;
  }
}

export async function decodeUpstream({
  path,
  request,
  parsedRequest,
  recipe: recipeText,
  metadata,
  body,
  status = 200,
  headers = [],
  signal,
  onUsage,
  reasoningOrder = false,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  maxVisibleBytes = MAX_VISIBLE_BYTES,
}) {
  let recipe;
  let parsed;
  let mapping;
  try {
    recipe = parseRecipe(recipeText);
    parsed = parsedRequest ?? parseRequest(normalizeOpenAIRequest(path, request));
    mapping = request ? buildToolIdMap(request) : new Map();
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

  let trace;
  try {
    if (status < 200 || status >= 300) throw new Error("A raw OMP response must be successful.");
    const streamProvider = await PROVIDERS[recipe.api]();
    trace = process.env.ZPROXY_OMP_TRACE === "1"
      ? createDecodeTrace({
          file: createTrace("local", metadata?.requestId),
          requestId: metadata?.requestId ?? null,
          model: `${recipe.provider}/${recipe.id}`,
          api: recipe.api,
          stream: parsed.stream,
          toolsCount: parsed.context.tools?.length ?? 0,
          hasGoalTool: parsed.context.tools?.some((t) => t.name === "goal") ?? false,
        })
      : null;
    trace?.state.file?.write("local_request", {
      requestId: metadata?.requestId,
      path,
      body: request,
      recipe: recipeText,
      upstreamStatus: status,
      headers: traceHeaders(headers),
    });
    const boundedBody = traceStream(responseBody(body, controller, maxResponseBytes), trace?.state.file, "upstream_raw_chunk");
    let upstream = trace ? tapSse(boundedBody, trace.onUpstreamData) : boundedBody;
    let upstreamUsage;
    const responsesSse =
      recipe.api === "openai-responses" &&
      /text\/event-stream/i.test(new Headers(headers).get("content-type") ?? "");
    if (responsesSse) {
      upstream = recoverResponsesCalls(upstream, trace?.state.file, (usage) => { upstreamUsage = usage; });
    }
    const source = new Response(upstream, { status, headers });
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
    const context = { messages: [{ role: "user", content: "Decode the supplied response.", timestamp: 0 }], tools: parsed.context.tools };
    const model = localModel(recipe);
    const rawEvents = streamProvider(model, context, {
      apiKey: recipe.api === "google-gemini-cli" ? JSON.stringify({ token: PARSER_VALUE, projectId: PARSER_VALUE }) : PARSER_VALUE,
      fetch: fetchOnce,
      signal: controller.signal,
      maxHttpAttempts: 1,
      codexSseMaxAttempts: 1,
      acceptEmptyResponse: true,
      transport: "sse",
      statefulResponses: false,
      cacheRetention: "none",
      streamFirstEventTimeoutMs: 0,
      streamIdleTimeoutMs: 0,
      providerRetryWait: async () => { throw new Error("The local OMP parser cannot retry an upstream."); },
    });
    const inbandDialect = recipe.compat.inbandToolDialect && parsed.context.tools?.length
      ? recipe.compat.inbandToolDialect
      : null;
    // Gemini Mac rewrites URLs / "<X>" / dotted identifiers outside fenced
    // code blocks. Tool calls arrive wrapped in 4-backtick fences: strip those
    // wrapper fences before in-band parsing, then best-effort unmangle.
    const macRepair = isMacDialectProvider(recipe.provider);
    const sourceEvents = macRepair && inbandDialect ? stripToolFenceEvents(rawEvents) : rawEvents;
    const decodedEvents = inbandDialect
      ? dropNonJsonInbandToolDeltas(wrapInbandToolStream(
          sourceEvents,
          parsed.context.tools,
          inbandDialect,
          () => controller.abort(new Error("Stopped after fabricated tool response.")),
          true,
        ))
      : rawEvents;
    const unmangledEvents = macRepair
      ? unmangleIrEvents(decodedEvents, { toolArguments: Boolean(inbandDialect) })
      : decodedEvents;
    // Once a tool call was emitted, end the turn with the tool calls: drop any
    // text that follows them and finish with tool_calls.
    const repairedEvents = macRepair && inbandDialect
      ? truncateAfterToolCallEvents(unmangledEvents)
      : unmangledEvents;
    const providerEvents = trace ? traceIr(repairedEvents, trace.state.file, "provider") : repairedEvents;
    const guardedEvents = guardIrEvents(providerEvents, trace, onUsage);
    const sanitizedEvents = sanitizeThinkingIrEvents(guardedEvents);
    const wrappedEvents = recipe.compat.officialEndpoint === true || inbandDialect
      ? sanitizedEvents
      : wrapLeakedThinkingStream(sanitizedEvents, { context: parsed.context });
    const overflowEvents = normalizeOverflowErrorEvents(wrappedEvents);
    const events = trace ? traceIr(overflowEvents, trace.state.file, "output") : overflowEvents;
    if (!parsed.stream) {
      let message;
      for await (const event of events) {
        if (event.type === "done") message = event.message;
        if (event.type === "error") message = event.error;
      }
      if (!message) throw new Error("The OMP parser did not produce a final result.");
      restoreIds(message, mapping);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        if (message.stopReason === "error" && isOverflowErrorText(message.errorMessage)) {
          const response = overflowErrorResponse(message.errorMessage);
          trace?.state.file?.write("downstream_chunk", { chunk: await response.clone().text() });
          trace?.flush();
          finish();
          return response;
        }
        const response = errorResponse(message.errorMessage ?? "The upstream response could not be decoded.");
        trace?.state.file?.write("downstream_chunk", { chunk: await response.clone().text() });
        trace?.flush();
        finish();
        return response;
      }
      const encoded = encodeResponse(message, parsed.modelId);
      if (responsesSse) preserveUsagePresence(encoded, upstreamUsage);
      trace?.onDownstreamJson(encoded);
      const output = path === "/v1/completions" ? legacyResponse(encoded) : encoded;
      trace?.state.file?.write("downstream_chunk", { chunk: JSON.stringify(output) });
      trace?.flush();
      finish();
      return jsonResponse(output, 200, headers);
    }
    const streamOptions = {
      ...parsed.options,
      extra: { ...(parsed.options?.extra ?? {}), includeStreamingUsage: true },
    };
    let encoded = encodeStream(orderedEvents(events, mapping, reasoningOrder, maxVisibleBytes), parsed.modelId, streamOptions, {
      onCancel: (reason) => controller.abort(reason),
    });
    if (responsesSse) {
      encoded = preserveStreamingUsagePresence(encoded, () => upstreamUsage);
    }
    if (trace) encoded = tapSse(encoded, trace.onDownstreamData);
    if (path === "/v1/completions") encoded = legacyStream(encoded);
    encoded = traceStream(encoded, trace?.state.file, "downstream_chunk");
    return new Response(finishBody(encoded, () => { trace?.flush(); finish(); }), {
      headers: pickSafeHeaders(headers, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      }),
    });
  } catch (error) {
    if (trace) {
      trace.state.upstreamError ??= { name: error.name, message: error.message, stack: error.stack };
      trace.flush();
    }
    finish();
    throw error;
  }
}
