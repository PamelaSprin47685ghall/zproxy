// Protocol-agnostic IR event guard, tool-id restoration, bounded reasoning/tool ordering,
// and missing-usage preservation at the local decode boundary.

const utf8 = new TextEncoder();
const EVENT_RECORD_BYTES = 512;
const TEXT_DELTA_COPIES = 2;
const TOOL_DELTA_COPIES = 3;

function sanitizeToolBlock(block) {
  if (!block || block.type !== "toolCall") return block;
  if (block.arguments !== null && block.arguments !== undefined && typeof block.arguments === "object") return block;
  return { ...block, arguments: {} };
}

function sanitizeMessageTools(message) {
  if (!Array.isArray(message?.content)) return message;
  let changed = false;
  const next = message.content.map((block) => {
    const clean = sanitizeToolBlock(block);
    if (clean !== block) changed = true;
    return clean;
  });
  return changed ? { ...message, content: next } : message;
}

export function sanitizeEventTools(event) {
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
 */
export async function* guardIrEvents(events, trace, onUsage) {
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
        trace.state.irToolCount = terminal?.content?.filter((b) => b?.type === "toolCall").length ?? 0;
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
    trace.state.irToolCount = content.filter((b) => b?.type === "toolCall").length;
  }
}

/** Restore missing usage-field semantics at the API boundary. */
export function preserveUsagePresence(output, upstreamUsage) {
  if (!upstreamUsage || typeof upstreamUsage !== "object") {
    delete output.usage;
    return;
  }
  const cached = upstreamUsage.input_tokens_details?.cached_tokens ?? upstreamUsage.prompt_cache_hit_tokens;
  if (!Number.isSafeInteger(cached) || cached < 0) delete output.usage.prompt_tokens_details;
}

/** Filter synthetic terminal usage frames emitted by `encodeStream` when upstream omitted usage. */
export function preserveStreamingUsagePresence(stream, readUsage) {
  const decoder = new TextDecoder();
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

export function restoreIds(message, mapping) {
  if (!message?.content || mapping.size === 0) return;
  for (const block of message.content) {
    if (block.type === "toolCall") block.id = restoreToolId(block.id, mapping);
  }
}

export function restoredEvent(event, mapping) {
  if (mapping.size === 0) return event;
  const copy = { ...event };
  if (event.toolCall?.type === "toolCall") {
    const restored = restoreToolId(event.toolCall.id, mapping);
    if (restored !== event.toolCall.id) copy.toolCall = { ...event.toolCall, id: restored };
  }
  for (const key of ["partial", "message", "error"]) {
    if (!event[key]?.content) continue;
    copy[key] = {
      ...event[key],
      content: event[key].content.map((block) => {
        if (block.type !== "toolCall") return block;
        const restored = restoreToolId(block.id, mapping);
        return restored !== block.id ? { ...block, id: restored } : block;
      }),
    };
  }
  return copy;
}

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
    if (
      event.type === "toolcall_end" &&
      !entry.hasDeltas &&
      !entry.argsCharged &&
      part.arguments &&
      typeof part.arguments === "object"
    ) {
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
export async function* orderedEvents(events, mapping, enabled, limit) {
  const pendingText = [];
  const pendingTools = new Map();
  const metadata = new Map();
  let bytes = 0;

  const charge = (event) => {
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
