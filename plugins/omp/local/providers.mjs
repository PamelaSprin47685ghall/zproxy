// Local provider stream adapter registry, Responses call recovery, and Google CLI SSE unwrapping.

import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { createSseScanner, parseSseFrame } from "../lib/sse.mjs";
import { normalizeInbandToolEvents } from "../lib/xml-dialect.mjs";

const utf8 = new TextEncoder();
const MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;

export const RESPONSE_CALL_TYPES = new Set(["function_call", "custom_tool_call", "computer_call"]);

/**
 * Replace raw XML parameter `toolcall_delta` events with one canonical JSON
 * delta before `toolcall_end` (shared single source of truth in `lib/xml-dialect.mjs`).
 */
export const dropNonJsonInbandToolDeltas = normalizeInbandToolEvents;

/**
 * Recover terminal `response.output` tool calls that never received `output_item.done`,
 * and fold raw `custom_tool_call_input.delta` into synthetic `.done` events.
 */
export function recoverResponsesCalls(stream, trace, onTerminalUsage) {
  const scanner = createSseScanner({ maxEventBytes: MAX_SSE_EVENT_BYTES });
  const byId = new Map();
  const byCall = new Map();
  const byIndex = new Map();
  let anonymous;

  const track = (id, callId, index, terminal = false) => {
    const indexed = Number.isInteger(index) ? byIndex.get(index) : undefined;
    const matches = (entry) =>
      entry &&
      (!id || !entry.id || id === entry.id) &&
      (!callId || !entry.callId || callId === entry.callId);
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

  const frame = (block) => {
    const parsedFrame = parseSseFrame(block);
    const event = parsedFrame.json();
    if (!event || typeof event !== "object") return block;
    const item = event.item;
    if (
      (event.type === "response.output_item.added" || event.type === "response.output_item.done") &&
      RESPONSE_CALL_TYPES.has(item?.type)
    ) {
      if (
        event.type === "response.output_item.added" &&
        !item.id &&
        !item.call_id &&
        !Number.isInteger(event.output_index) &&
        anonymous?.done
      ) {
        anonymous = undefined;
      }
      const entry = track(item.id, item.call_id, event.output_index);
      if (event.type === "response.output_item.done") entry.done = true;
    } else if (
      event.type === "response.function_call_arguments.delta" ||
      event.type === "response.function_call_arguments.done"
    ) {
      const entry = track(event.item_id, event.call_id, event.output_index);
      if (event.type.endsWith(".delta") && typeof event.delta === "string") {
        entry.deltas = (entry.deltas ?? "") + event.delta;
      }
    } else if (event.type === "response.custom_tool_call_input.delta" && typeof event.delta === "string") {
      const entry = track(event.item_id, event.call_id, event.output_index);
      entry.input = (entry.input ?? "") + event.delta;
      const synthetic = {
        type: "response.custom_tool_call_input.done",
        output_index: event.output_index,
        item_id: event.item_id,
        input: entry.input,
      };
      trace?.write("normalized_sse_event", { event: synthetic });
      return `data: ${JSON.stringify(synthetic)}`;
    }
    if (!["response.completed", "response.incomplete", "response.done"].includes(event.type)) return block;
    onTerminalUsage?.(event.response?.usage);
    if (!Array.isArray(event.response?.output)) return block;
    let before = "";
    for (const [index, call] of event.response.output.entries()) {
      if (!RESPONSE_CALL_TYPES.has(call?.type)) continue;
      const entry = track(call.id, call.call_id, index, true);
      if (entry.done) continue;
      entry.done = true;
      const outputIndex = entry.index ?? -index - 1;
      const complete = { ...call, id: call.id ?? entry.id, call_id: call.call_id ?? entry.callId };
      if (
        entry.deltas &&
        typeof call.arguments === "string" &&
        call.arguments.startsWith(entry.deltas) &&
        call.arguments.length > entry.deltas.length
      ) {
        const synthetic = {
          type: "response.function_call_arguments.delta",
          output_index: outputIndex,
          item_id: complete.id,
          delta: call.arguments.slice(entry.deltas.length),
        };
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
      for (const block of scanner.push(chunk)) {
        if (block.trim()) controller.enqueue(utf8.encode(`${frame(block)}\n\n`));
      }
    },
    flush(controller) {
      for (const block of scanner.flush()) {
        if (block.trim()) controller.enqueue(utf8.encode(`${frame(block)}\n\n`));
      }
    },
  }));
}

/** Unwrap `{ response: ... }` SSE payloads emitted by google-gemini-cli into plain google-generative-ai events. */
export function unwrapGoogleCliSse(stream) {
  const scanner = createSseScanner({ maxEventBytes: MAX_SSE_EVENT_BYTES });
  const transformFrame = (block) => {
    const parsedFrame = parseSseFrame(block);
    if (!parsedFrame.data || parsedFrame.isDone) return block;
    const parsed = parsedFrame.json();
    if (parsed && typeof parsed === "object" && "response" in parsed) {
      return `data: ${JSON.stringify(parsed.response)}`;
    }
    return block;
  };
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      for (const block of scanner.push(chunk)) {
        if (block.trim()) controller.enqueue(utf8.encode(`${transformFrame(block)}\n\n`));
      }
    },
    flush(controller) {
      for (const block of scanner.flush()) {
        if (block.trim()) controller.enqueue(utf8.encode(`${transformFrame(block)}\n\n`));
      }
    },
  }));
}

export function wrapGoogleCliStream(streamGoogle) {
  return (model, context, options) => {
    const cliFetch = async (input, init) => {
      const resp = await options.fetch(input, init);
      if (!resp.body) return resp;
      return new Response(unwrapGoogleCliSse(resp.body), {
        status: resp.status,
        statusText: resp.statusText,
        headers: resp.headers,
      });
    };
    return streamGoogle({ ...model, api: "google-generative-ai" }, context, { ...options, fetch: cliFetch });
  };
}

export const PROVIDERS = Object.freeze({
  "openai-completions": () => import("@oh-my-pi/pi-ai/providers/openai-completions").then((m) => m.streamOpenAICompletions),
  "openai-responses": () => import("@oh-my-pi/pi-ai/providers/openai-responses").then((m) => m.streamOpenAIResponses),
  "anthropic-messages": () => import("@oh-my-pi/pi-ai/providers/anthropic").then((m) => m.streamAnthropic),
  "google-generative-ai": () => import("@oh-my-pi/pi-ai/providers/google").then((m) => m.streamGoogle),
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

/** Construct an offline model specification from a validated local decode recipe. */
export function localModel(recipe) {
  const spec = {
    ...recipe,
    name: recipe.id,
    contextWindow: null,
    maxTokens: null,
    baseUrl: "http://zproxy.invalid/v1",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const policy = resolveModelPolicy(spec);
  return { ...spec, identity: policy.identity, thinking: policy.thinking, compat: { ...policy.compat, ...recipe.compat } };
}
