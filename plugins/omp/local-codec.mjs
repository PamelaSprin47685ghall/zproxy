// Run the official OMP response adapters against one supplied response.
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { wrapInbandToolStream } from "@oh-my-pi/pi-ai/dialect";
import { reachesOfficialEndpoint } from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { parseRequest, encodeResponse, encodeStream } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import { buildToolIdMap, normalizeOpenAIRequest, parseRecipe } from "./contract.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./error-redact.mjs";
import { createTrace, traceHeaders, traceStream } from "./trace.mjs";

const utf8 = new TextEncoder();
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const MAX_VISIBLE_BYTES = 16 * 1024 * 1024;
const PARSER_VALUE = "zproxy-local-response-parser";
const RESPONSE_CALL_TYPES = new Set(["function_call", "custom_tool_call", "computer_call"]);

/**
 * Inband XML scanners emit raw parameter text on `toolcall_delta` rather than
 * incremental JSON fragments. Dropping those deltas lets `encodeStream` emit
 * one complete, schema-coerced JSON argument object on `toolcall_end`.
 */
async function* dropNonJsonInbandToolDeltas(events) {
  for await (const event of events) {
    if (event.type === "toolcall_delta") continue;
    yield event;
  }
}

// The bundled Responses decoder does not inspect terminal response.output.
// Complete only calls that did not already receive output_item.done.
function recoverResponsesCalls(stream, trace, onTerminalUsage) {
  const decoder = new TextDecoder();
  const byId = new Map(), byCall = new Map(), byIndex = new Map();
  let pending = "", anonymous;
  const track = (id, callId, index, terminal = false) => {
    const indexed = Number.isInteger(index) ? byIndex.get(index) : undefined;
    // Array positions on terminal output are not reliable stream indices.
    // An index can connect missing identifiers only when they do not conflict.
    const matches = entry => entry && (!id || !entry.id || id === entry.id)
      && (!callId || !entry.callId || callId === entry.callId);
    let entry = (id && byId.get(id)) || (callId && byCall.get(callId));
    if (!matches(entry)) entry = undefined;
    if (!entry && matches(indexed)) entry = indexed;
    if (!entry && !id && !callId && !Number.isInteger(index)) entry = anonymous;
    if (!entry && terminal && !id && !callId && anonymous) entry = anonymous;
    if (!entry) entry = {};
    if (id) { entry.id = id; byId.set(id, entry); }
    if (callId) { entry.callId = callId; byCall.set(callId, entry); }
    if (!terminal && Number.isInteger(index)) { entry.index = index; byIndex.set(index, entry); }
    if (!id && !callId && !Number.isInteger(index)) anonymous = entry;
    return entry;
  };
  const frame = block => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    let event;
    try { event = JSON.parse(data); } catch { return block; }
    const item = event.item;
    if ((event.type === "response.output_item.added" || event.type === "response.output_item.done") && RESPONSE_CALL_TYPES.has(item?.type)) {
      if (event.type === "response.output_item.added" && !item.id && !item.call_id && !Number.isInteger(event.output_index) && anonymous?.done) anonymous = undefined;
      const entry = track(item.id, item.call_id, event.output_index);
      if (event.type === "response.output_item.done") entry.done = true;
    } else if (event.type === "response.function_call_arguments.delta" || event.type === "response.function_call_arguments.done") {
      const entry = track(event.item_id, event.call_id, event.output_index);
      if (event.type.endsWith(".delta") && typeof event.delta === "string") entry.deltas = (entry.deltas ?? "") + event.delta;
    } else if (event.type === "response.custom_tool_call_input.delta" && typeof event.delta === "string") {
      const entry = track(event.item_id, event.call_id, event.output_index);
      entry.input = (entry.input ?? "") + event.delta;
      // OMP emits raw custom input deltas, but the chat encoder expects JSON
      // argument deltas. Keep the final input in the decoder and let its done
      // event serialize the complete {input: ...} argument object instead.
      const synthetic = { type: "response.custom_tool_call_input.done", output_index: event.output_index, item_id: event.item_id, input: entry.input };
      trace?.write("normalized_sse_event", { event: synthetic });
      return `data: ${JSON.stringify(synthetic)}`;
    }
    if (!["response.completed", "response.incomplete", "response.done"].includes(event.type)) return block;
    onTerminalUsage(event.response?.usage);
    if (!Array.isArray(event.response?.output)) return block;
    let before = "";
    for (const [index, call] of event.response.output.entries()) {
      if (!RESPONSE_CALL_TYPES.has(call?.type)) continue;
      const entry = track(call.id, call.call_id, index, true);
      if (entry.done) continue;
      entry.done = true;
      const outputIndex = entry.index ?? -index - 1;
      const complete = { ...call, id: call.id ?? entry.id, call_id: call.call_id ?? entry.callId };
      if (entry.deltas && typeof call.arguments === "string" && call.arguments.startsWith(entry.deltas) && call.arguments.length > entry.deltas.length) {
        const synthetic = { type: "response.function_call_arguments.delta", output_index: outputIndex, item_id: complete.id, delta: call.arguments.slice(entry.deltas.length) };
        trace?.write("normalized_sse_event", { event: synthetic });
        before += `data: ${JSON.stringify(synthetic)}\n\n`;
      }
      const synthetic = { type: "response.output_item.done", output_index: outputIndex, item: complete };
      trace?.write("normalized_sse_event", { event: synthetic });
      before += `data: ${JSON.stringify(synthetic)}\n\n`;
    }
    return before + block;
  };
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop() ?? "";
      for (const block of blocks) if (block.trim()) controller.enqueue(utf8.encode(frame(block) + "\n\n"));
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.trim()) controller.enqueue(utf8.encode(frame(pending) + "\n\n"));
    },
  }));
}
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
    contextWindow: null, maxTokens: null,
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

function validJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** Tap an SSE stream strictly for metadata-only trace summaries (never mutates bytes). */
function tapSse(source, onData) {
  const decoder = new TextDecoder();
  let pending = "", overflow = false;
  const feed = block => {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length) onData(dataLines.join("\n"));
  };
  return source.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      for (const line of text.split(/(?<=\n)/)) {
        if (overflow) { if (/^\r?\n$/.test(line)) overflow = false; continue; }
        pending += line;
        if (pending.length > 1024 * 1024) { pending = ""; overflow = true; continue; }
        if (/\r?\n\r?\n$/.test(pending)) { feed(pending); pending = ""; }
      }
      controller.enqueue(chunk);
    },
    flush() {
      pending += decoder.decode();
      if (pending.trim()) feed(pending);
    },
  }));
}

function createDecodeTrace(meta) {
  const upstreamCounts = Object.create(null);
  const upstreamTools = new Map();
  const upstreamPhases = new Set();
  const downstreamTools = new Map();
  const state = {
    ...meta,
    chatId: null,
    upstreamResponseId: null,
    upstreamStatus: null,
    upstreamTextChars: 0,
    downstreamTextChars: 0,
    downstreamFinishReason: null,
    sawDone: false,
    irStopReason: null,
    irToolCount: 0,
    flushed: false,
  };
  const touchUpTool = (key, init) => {
    let cur = upstreamTools.get(key);
    if (!cur) {
      cur = { id: init.id ?? null, callId: init.callId ?? null, name: init.name ?? null, deltaBytes: 0, argsLen: 0, validJson: false };
      upstreamTools.set(key, cur);
    }
    if (init.id && !cur.id) cur.id = init.id;
    if (init.callId && !cur.callId) cur.callId = init.callId;
    if (init.name && !cur.name) cur.name = init.name;
    return cur;
  };
  const onUpstreamData = raw => {
    if (raw === "[DONE]") { upstreamCounts["[DONE]"] = (upstreamCounts["[DONE]"] ?? 0) + 1; return; }
    let obj;
    try { obj = JSON.parse(raw); } catch { return; }
    const type = typeof obj?.type === "string" ? obj.type : "chunk";
    if (obj?.response?.error || obj?.response?.status_details?.error || obj?.error) state.upstreamError = obj.response?.error ?? obj.response?.status_details?.error ?? obj.error;
    upstreamCounts[type] = (upstreamCounts[type] ?? 0) + 1;
    if (obj?.response?.id && !state.upstreamResponseId) state.upstreamResponseId = obj.response.id;
    if (obj?.response?.status) state.upstreamStatus = obj.response.status;
    if (type === "response.output_text.delta" && typeof obj.delta === "string") state.upstreamTextChars += obj.delta.length;
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = obj.item;
      if (item?.phase) upstreamPhases.add(item.phase);
      if (RESPONSE_CALL_TYPES.has(item?.type)) {
        const key = item.id || item.call_id || `idx:${obj.output_index}`;
        const cur = touchUpTool(key, { id: item.id, callId: item.call_id, name: item.name });
        const args = item.type === "custom_tool_call" ? item.input : item.arguments;
        if (typeof args === "string" && args.length) { cur.argsLen = args.length; cur.validJson = validJsonObject(args); }
      }
    } else if (type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") {
      const key = obj.item_id || obj.call_id || `idx:${obj.output_index}`;
      const cur = touchUpTool(key, { id: obj.item_id, callId: obj.call_id, name: obj.name });
      if (typeof obj.delta === "string") cur.deltaBytes += obj.delta.length;
    } else if (type === "response.function_call_arguments.done" || type === "response.custom_tool_call_input.done") {
      const key = obj.item_id || obj.call_id || `idx:${obj.output_index}`;
      const cur = touchUpTool(key, { id: obj.item_id, callId: obj.call_id, name: obj.name });
      const args = type === "response.custom_tool_call_input.done" ? obj.input : obj.arguments;
      if (typeof args === "string") { cur.argsLen = args.length; cur.validJson = validJsonObject(args); }
    } else if ((type === "response.completed" || type === "response.incomplete" || type === "response.done") && Array.isArray(obj.response?.output)) {
      for (const item of obj.response.output) {
        if (item?.phase) upstreamPhases.add(item.phase);
        if (RESPONSE_CALL_TYPES.has(item?.type)) {
          const key = item.id || item.call_id || `out:${upstreamTools.size}`;
          const cur = touchUpTool(key, { id: item.id, callId: item.call_id, name: item.name });
          const args = item.type === "custom_tool_call" ? item.input : item.arguments;
          if (typeof args === "string") { cur.argsLen = args.length; cur.validJson = validJsonObject(args); }
        }
      }
    }
  };
  const onDownstreamData = raw => {
    if (raw === "[DONE]") { state.sawDone = true; return; }
    let chunk;
    try { chunk = JSON.parse(raw); } catch { return; }
    if (typeof chunk?.id === "string" && !state.chatId) state.chatId = chunk.id;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) state.downstreamFinishReason = choice.finish_reason;
    if (typeof choice.delta?.content === "string") state.downstreamTextChars += choice.delta.content.length;
    for (const tc of choice.delta?.tool_calls ?? []) {
      const cur = downstreamTools.get(tc.index) ?? { index: tc.index, id: "", name: "", args: "" };
      if (typeof tc.id === "string") cur.id += tc.id;
      if (typeof tc.function?.name === "string") cur.name += tc.function.name;
      if (typeof tc.function?.arguments === "string") cur.args += tc.function.arguments;
      downstreamTools.set(tc.index, cur);
    }
  };
  const onDownstreamJson = encoded => {
    if (typeof encoded?.id === "string") state.chatId = encoded.id;
    const choice = encoded?.choices?.[0];
    state.downstreamFinishReason = choice?.finish_reason ?? null;
    state.downstreamTextChars = typeof choice?.message?.content === "string" ? choice.message.content.length : 0;
    for (let i = 0; i < (choice?.message?.tool_calls?.length ?? 0); i++) {
      const tc = choice.message.tool_calls[i];
      downstreamTools.set(i, { index: i, id: tc.id ?? "", name: tc.function?.name ?? "", args: tc.function?.arguments ?? "" });
    }
  };
  const flush = () => {
    if (state.flushed) return;
    state.flushed = true;
    const summary = {
      upstreamError: state.upstreamError ?? null,
      droppedCount: state.file?.droppedCount ?? 0,
      durationMs: Date.now() - state.file.startedAt,
      traceFile: state.file?.path ?? null,
      requestId: state.requestId,
      chatId: state.chatId,
      model: state.model,
      api: state.api,
      stream: state.stream,
      toolsCount: state.toolsCount,
      hasGoalTool: state.hasGoalTool,
      upstreamResponseId: state.upstreamResponseId,
      upstreamStatus: state.upstreamStatus,
      upstreamPhases: [...upstreamPhases],
      upstreamTextChars: state.upstreamTextChars,
      upstreamEventCounts: upstreamCounts,
      upstreamToolCalls: [...upstreamTools.values()],
      irStopReason: state.irStopReason,
      irToolCount: state.irToolCount,
      downstreamFinishReason: state.downstreamFinishReason,
      downstreamTextChars: state.downstreamTextChars,
      downstreamToolCalls: [...downstreamTools.values()].sort((a, b) => a.index - b.index).map(c => ({
        index: c.index, id: c.id, name: c.name, argsLen: c.args.length, validJson: validJsonObject(c.args),
      })),
      sawDone: state.sawDone,
    };
    state.file?.write("summary", summary);
    state.file?.close();
    process.stderr.write(`zproxy-omp trace ${JSON.stringify(summary)}\n`);
  };
  return { onUpstreamData, onDownstreamData, onDownstreamJson, state, flush };
}

async function* traceIr(events, trace, stage) {
  for await (const event of events) {
    trace.write("ir_event", { stage, event });
    yield event;
  }
}

/**
 * Protocol-agnostic IR guard over OMP's AssistantMessageEventStream:
 * - prevents `stringifyArgs(null)` crashes on null tool arguments
 * - ensures paired `toolcall_start`/`toolcall_end` before non-truncated `done`
 */
async function* guardIrEvents(events, trace, onUsage) {
  const started = new Set();
  const ended = new Set();
  let terminalMessage;
  for await (const rawEvent of events) {
    const event = sanitizeEventTools(rawEvent);
    if (trace) {
      trace.state.file?.write("ir_event", { event });
      if (event.type === "done" || event.type === "error") {
        const terminal = event.message ?? event.error;
        trace.state.irStopReason = terminal?.stopReason ?? event.reason ?? null;
        trace.state.irToolCount = terminal?.content?.filter(b => b?.type === "toolCall").length ?? 0;
      }
    }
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
      if (event.message.usage) onUsage?.(event.message.usage);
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
  if (trace && terminalMessage) {
    const content = Array.isArray(terminalMessage.content) ? terminalMessage.content : [];
    trace.state.irStopReason = terminalMessage.stopReason ?? trace.state.irStopReason;
    trace.state.irToolCount = content.filter(b => b?.type === "toolCall").length;
  }
}

// OMP initializes numeric usage counters before reading the wire. Restore
// missing-field semantics at the API boundary, not in the parser's accounting.
function preserveUsagePresence(output, upstreamUsage) {
  if (!upstreamUsage || typeof upstreamUsage !== "object") {
    delete output.usage;
    return;
  }
  const cached = upstreamUsage.input_tokens_details?.cached_tokens ?? upstreamUsage.prompt_cache_hit_tokens;
  if (!Number.isSafeInteger(cached) || cached < 0) delete output.usage.prompt_tokens_details;
}

function preserveStreamingUsagePresence(stream, readUsage) {
  const decoder = new TextDecoder();
  // The official encoder emits exactly one complete frame per chunk. Only
  // its terminal usage frame has empty choices and a non-null usage object.
  return stream.pipeThrough(new TransformStream({
    transform(chunk, output) {
      const frame = decoder.decode(chunk);
      if (frame.startsWith("data: {") && frame.includes('"usage":{')) {
        const payload = JSON.parse(frame.slice(6));
        if (payload.choices?.length === 0 && payload.usage) {
          preserveUsagePresence(payload, readUsage());
          if (payload.usage) output.enqueue(utf8.encode(`data: ${JSON.stringify(payload)}\n\n`));
          return;
        }
      }
      output.enqueue(chunk);
    },
  }));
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
    const entry = metadata.get(event.contentIndex) ?? { meta: 0, hasDeltas: false, argsCharged: false };
    if (event.type === "toolcall_delta" && typeof event.delta === "string" && event.delta.length > 0) {
      entry.hasDeltas = true;
    }
    const size = [part.id, part.name, part.thoughtSignature]
      .reduce((total, value) => total + (typeof value === "string" ? Buffer.byteLength(value) : 0), 0);
    bytes += Math.max(0, size - entry.meta);
    entry.meta = Math.max(entry.meta, size);
    if (event.type === "toolcall_end" && !entry.hasDeltas && !entry.argsCharged && part.arguments && typeof part.arguments === "object") {
      entry.argsCharged = true;
      try { bytes += Buffer.byteLength(JSON.stringify(part.arguments)); } catch {}
    }
    metadata.set(event.contentIndex, entry);
  }
  return bytes;
}
/**
 * Keep tool calls contiguous after non-tool output (grouped per call in
 * first-seen order), and when `enabled` is true also hold visible text until
 * all reasoning has finished.
 */
async function* orderedEvents(events, mapping, enabled, limit) {
  const pendingText = [];
  const pendingTools = new Map();
  const metadata = new Map();
  let bytes = 0;

  const charge = event => {
    bytes += heldEventBytes(event, metadata);
    if (bytes > limit) {
      throw new Error(
        enabled
          ? "The reasoning-order buffer exceeds its byte limit."
          : "The tool-order buffer exceeds its byte limit.",
      );
    }
  };

  function* flushPending() {
    for (const held of pendingText) yield restoredEvent(held, mapping);
    pendingText.length = 0;
    for (const bucket of pendingTools.values()) {
      for (const held of bucket) yield restoredEvent(held, mapping);
    }
    pendingTools.clear();
    metadata.clear();
    bytes = 0;
  }

  for await (const event of events) {
    if (event.type.startsWith("toolcall_")) {
      charge(event);
      let bucket = pendingTools.get(event.contentIndex);
      if (!bucket) {
        bucket = [];
        pendingTools.set(event.contentIndex, bucket);
      }
      bucket.push(event);
      continue;
    }
    if (enabled && event.type === "text_delta") {
      charge(event);
      pendingText.push(event);
      continue;
    }
    if (event.type === "done" || event.type === "error") {
      yield* flushPending();
    }
    yield restoredEvent(event, mapping);
  }
  yield* flushPending();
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

export async function decodeUpstream({ path, request, parsedRequest, recipe: recipeText, metadata, body, status = 200, headers = [], signal, onUsage, reasoningOrder = false, maxResponseBytes = MAX_RESPONSE_BYTES, maxVisibleBytes = MAX_VISIBLE_BYTES }) {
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
          hasGoalTool: parsed.context.tools?.some(t => t.name === "goal") ?? false,
        })
      : null;
    trace?.state.file?.write("local_request", { requestId: metadata?.requestId, path, body: request, recipe: recipeText, upstreamStatus: status, headers: traceHeaders(headers) });
    const boundedBody = traceStream(responseBody(body, controller, maxResponseBytes), trace?.state.file, "upstream_raw_chunk");
    let upstream = trace ? tapSse(boundedBody, trace.onUpstreamData) : boundedBody;
    let upstreamUsage;
    const responsesSse = recipe.api === "openai-responses"
      && /text\/event-stream/i.test(new Headers(headers).get("content-type") ?? "");
    if (responsesSse) {
      upstream = recoverResponsesCalls(upstream, trace?.state.file, usage => { upstreamUsage = usage; });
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
    const inbandDialect = recipe.compat.inbandToolDialect && parsed.context.tools?.length
      ? recipe.compat.inbandToolDialect
      : null;
    const decodedEvents = inbandDialect
      ? dropNonJsonInbandToolDeltas(wrapInbandToolStream(
          rawEvents,
          parsed.context.tools,
          inbandDialect,
          () => controller.abort(new Error("Stopped after fabricated tool response.")),
          true,
        ))
      : rawEvents;
    const providerEvents = trace ? traceIr(decodedEvents, trace.state.file, "provider") : decodedEvents;
    const guardedEvents = guardIrEvents(providerEvents, trace, onUsage);
    const wrappedEvents = reachesOfficialEndpoint(model) || inbandDialect
      ? guardedEvents
      : wrapLeakedThinkingStream(guardedEvents);
    const events = trace ? traceIr(wrappedEvents, trace.state.file, "output") : wrappedEvents;
    if (!parsed.stream) {
      let message;
      for await (const event of events) {
        if (event.type === "done") message = event.message;
        if (event.type === "error") message = event.error;
      }
      if (!message) throw new Error("The OMP parser did not produce a final result.");
      restoreIds(message, mapping);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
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
      return jsonResponse(output);
    }
    let encoded = encodeStream(orderedEvents(events, mapping, reasoningOrder, maxVisibleBytes), parsed.modelId, parsed.options, {
      // Input cancellation must still let the parser's terminal error close
      // the output. Only output cancellation stops the encoder itself.
      onCancel: reason => controller.abort(reason),
    });
    if (responsesSse && parsed.options?.extra?.includeStreamingUsage === true) {
      encoded = preserveStreamingUsagePresence(encoded, () => upstreamUsage);
    }
    if (trace) encoded = tapSse(encoded, trace.onDownstreamData);
    if (path === "/v1/completions") encoded = legacyStream(encoded);
    encoded = traceStream(encoded, trace?.state.file, "downstream_chunk");
    return new Response(finishBody(encoded, () => { trace?.flush(); finish(); }), { headers: {
      "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no",
    } });
  } catch (error) {
    if (trace) { trace.state.upstreamError ??= { name: error.name, message: error.message, stack: error.stack }; trace.flush(); }
    finish();
    throw error;
  }
}
