// Metadata-only local decode tracing utilities (strictly passive; never alters payload bytes).

import { parseSseFrame } from "../lib/sse.mjs";
import { RESPONSE_CALL_TYPES } from "./providers.mjs";

const MAX_TRACE_EVENT_BYTES = 1024 * 1024;

export function validJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** Tap an SSE stream strictly for metadata-only trace summaries (never mutates bytes). */
export function tapSse(source, onData) {
  const decoder = new TextDecoder();
  let pending = "";
  let overflow = false;
  const feed = (block) => {
    const frame = parseSseFrame(block);
    if (frame.data) onData(frame.data);
  };
  return source.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const text = decoder.decode(chunk, { stream: true });
      for (const line of text.split(/(?<=\n)/)) {
        if (overflow) {
          if (/^\r?\n$/.test(line)) overflow = false;
          continue;
        }
        pending += line;
        if (pending.length > MAX_TRACE_EVENT_BYTES) {
          pending = "";
          overflow = true;
          continue;
        }
        if (/\r?\n\r?\n$/.test(pending)) {
          feed(pending);
          pending = "";
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      pending += decoder.decode();
      if (!overflow && pending.trim()) feed(pending);
    },
  }));
}

export function createDecodeTrace(meta) {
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
      cur = {
        id: init.id ?? null,
        callId: init.callId ?? null,
        name: init.name ?? null,
        deltaBytes: 0,
        argsLen: 0,
        validJson: false,
      };
      upstreamTools.set(key, cur);
    }
    if (init.id && !cur.id) cur.id = init.id;
    if (init.callId && !cur.callId) cur.callId = init.callId;
    if (init.name && !cur.name) cur.name = init.name;
    return cur;
  };
  const onUpstreamData = (raw) => {
    if (raw === "[DONE]") {
      upstreamCounts["[DONE]"] = (upstreamCounts["[DONE]"] ?? 0) + 1;
      return;
    }
    let obj;
    try { obj = JSON.parse(raw); } catch { return; }
    const type = typeof obj?.type === "string" ? obj.type : "chunk";
    if (obj?.response?.error || obj?.response?.status_details?.error || obj?.error) {
      state.upstreamError = obj.response?.error ?? obj.response?.status_details?.error ?? obj.error;
    }
    upstreamCounts[type] = (upstreamCounts[type] ?? 0) + 1;
    if (obj?.response?.id && !state.upstreamResponseId) state.upstreamResponseId = obj.response.id;
    if (obj?.response?.status) state.upstreamStatus = obj.response.status;
    if (type === "response.output_text.delta" && typeof obj.delta === "string") {
      state.upstreamTextChars += obj.delta.length;
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = obj.item;
      if (item?.phase) upstreamPhases.add(item.phase);
      if (RESPONSE_CALL_TYPES.has(item?.type)) {
        const key = item.id || item.call_id || `idx:${obj.output_index}`;
        const cur = touchUpTool(key, { id: item.id, callId: item.call_id, name: item.name });
        const args = item.type === "custom_tool_call" ? item.input : item.arguments;
        if (typeof args === "string" && args.length) {
          cur.argsLen = args.length;
          cur.validJson = validJsonObject(args);
        }
      }
    } else if (type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") {
      const key = obj.item_id || obj.call_id || `idx:${obj.output_index}`;
      const cur = touchUpTool(key, { id: obj.item_id, callId: obj.call_id, name: obj.name });
      if (typeof obj.delta === "string") cur.deltaBytes += obj.delta.length;
    } else if (type === "response.function_call_arguments.done" || type === "response.custom_tool_call_input.done") {
      const key = obj.item_id || obj.call_id || `idx:${obj.output_index}`;
      const cur = touchUpTool(key, { id: obj.item_id, callId: obj.call_id, name: obj.name });
      const args = type === "response.custom_tool_call_input.done" ? obj.input : obj.arguments;
      if (typeof args === "string") {
        cur.argsLen = args.length;
        cur.validJson = validJsonObject(args);
      }
    } else if (
      (type === "response.completed" || type === "response.incomplete" || type === "response.done") &&
      Array.isArray(obj.response?.output)
    ) {
      for (const item of obj.response.output) {
        if (item?.phase) upstreamPhases.add(item.phase);
        if (RESPONSE_CALL_TYPES.has(item?.type)) {
          const key = item.id || item.call_id || `out:${upstreamTools.size}`;
          const cur = touchUpTool(key, { id: item.id, callId: item.call_id, name: item.name });
          const args = item.type === "custom_tool_call" ? item.input : item.arguments;
          if (typeof args === "string") {
            cur.argsLen = args.length;
            cur.validJson = validJsonObject(args);
          }
        }
      }
    }
  };
  const onDownstreamData = (raw) => {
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
  const onDownstreamJson = (encoded) => {
    if (typeof encoded?.id === "string") state.chatId = encoded.id;
    const choice = encoded?.choices?.[0];
    state.downstreamFinishReason = choice?.finish_reason ?? null;
    state.downstreamTextChars = typeof choice?.message?.content === "string" ? choice.message.content.length : 0;
    for (let i = 0; i < (choice?.message?.tool_calls?.length ?? 0); i++) {
      const tc = choice.message.tool_calls[i];
      downstreamTools.set(i, {
        index: i,
        id: tc.id ?? "",
        name: tc.function?.name ?? "",
        args: tc.function?.arguments ?? "",
      });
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
      downstreamToolCalls: [...downstreamTools.values()]
        .sort((a, b) => a.index - b.index)
        .map((c) => ({
          index: c.index,
          id: c.id,
          name: c.name,
          argsLen: c.args.length,
          validJson: validJsonObject(c.args),
        })),
      sawDone: state.sawDone,
    };
    state.file?.write("summary", summary);
    state.file?.close();
    process.stderr.write(`zproxy-omp trace ${JSON.stringify(summary)}\n`);
  };
  return { onUpstreamData, onDownstreamData, onDownstreamJson, state, flush };
}

export async function* traceIr(events, trace, stage) {
  for await (const event of events) {
    trace.write("ir_event", { stage, event });
    yield event;
  }
}
