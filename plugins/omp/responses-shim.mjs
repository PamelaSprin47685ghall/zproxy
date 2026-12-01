// Thin streaming normalization shims around OMP's official Responses parser and
// OpenAI Chat Completions encoder. Keep upstream OMP untouched while closing
// edge-case tool call / argument loss in non-standard Responses SSE streams.

const utf8 = new TextEncoder();
const MAX_TRACKED_ITEMS = 256;
const TOOL_ITEM_TYPES = new Set(["function_call", "custom_tool_call", "computer_call"]);

function isToolItemType(type) {
  return TOOL_ITEM_TYPES.has(type);
}

function argsFieldOf(type) {
  return type === "custom_tool_call" ? "input" : "arguments";
}

function deltaEventTypeOf(type) {
  return type === "custom_tool_call"
    ? "response.custom_tool_call_input.delta"
    : "response.function_call_arguments.delta";
}

function extractSseData(block) {
  const lines = block.split(/\r?\n/);
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return null;
  return dataLines.join("\n");
}

function emitSse(controller, payload) {
  const prefix = typeof payload?.type === "string" ? `event: ${payload.type}\n` : "";
  controller.enqueue(utf8.encode(`${prefix}data: ${JSON.stringify(payload)}\n\n`));
}

function emitRawBlock(controller, block) {
  controller.enqueue(utf8.encode(`${block}\n\n`));
}

function isCompleteJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Normalize an upstream OpenAI Responses SSE byte stream into canonical
 * Responses SSE events that OMP's `streamOpenAIResponses` handles cleanly.
 *
 * Streams frame-by-frame with bounded per-call metadata (never buffers full body).
 */
export function normalizeResponsesSse(stream) {
  if (!stream) return stream;
  const decoder = new TextDecoder();
  let pending = "";

  // Active non-tool items keyed by upstream raw output_index.
  const openNonToolByRawIndex = new Map();
  // Active tool items keyed by upstream raw output_index / item.id / call_id.
  const openToolByRawIndex = new Map();
  const openToolByItemId = new Map();
  const openToolByCallId = new Map();
  const openTools = new Set();
  // Currently occupied canonical output_index values across all open items.
  const activeCanonicalIndices = new Set();
  // Closed tool identifiers to avoid duplicating items when reconciling response.output[].
  const closedToolKeys = new Set();
  let nextCanonicalIndex = 0;
  let syntheticSeq = 0;
  let trackedCount = 0;

  const allocCanonicalIndex = (rawIndex) => {
    if (typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0) {
      if (rawIndex >= nextCanonicalIndex) nextCanonicalIndex = rawIndex + 1;
      if (!activeCanonicalIndices.has(rawIndex)) {
        activeCanonicalIndices.add(rawIndex);
        return rawIndex;
      }
    }
    while (activeCanonicalIndices.has(nextCanonicalIndex)) nextCanonicalIndex++;
    const allocated = nextCanonicalIndex++;
    activeCanonicalIndices.add(allocated);
    return allocated;
  };

  const markClosed = (entry, item) => {
    if (entry?.rawItemId) closedToolKeys.add(`id:${entry.rawItemId}`);
    if (entry?.canonicalItemId) closedToolKeys.add(`id:${entry.canonicalItemId}`);
    if (entry?.callId) closedToolKeys.add(`call:${entry.callId}`);
    if (item?.id) closedToolKeys.add(`id:${item.id}`);
    if (item?.call_id) closedToolKeys.add(`call:${item.call_id}`);
  };

  const isClosedTool = (item) => {
    if (!item || typeof item !== "object") return false;
    if (item.call_id && closedToolKeys.has(`call:${item.call_id}`)) return true;
    if (item.id && closedToolKeys.has(`id:${item.id}`)) return true;
    return false;
  };

  const removeOpen = (entry) => {
    if (!entry) return;
    if (typeof entry.rawOutputIndex === "number" && openToolByRawIndex.get(entry.rawOutputIndex) === entry) {
      openToolByRawIndex.delete(entry.rawOutputIndex);
    }
    if (entry.rawItemId && openToolByItemId.get(entry.rawItemId) === entry) {
      openToolByItemId.delete(entry.rawItemId);
    }
    if (entry.canonicalItemId && openToolByItemId.get(entry.canonicalItemId) === entry) {
      openToolByItemId.delete(entry.canonicalItemId);
    }
    if (entry.callId && openToolByCallId.get(entry.callId) === entry) {
      openToolByCallId.delete(entry.callId);
    }
    activeCanonicalIndices.delete(entry.canonicalOutputIndex);
    openTools.delete(entry);
  };

  const registerToolEntry = (item, rawOutputIndex) => {
    if (trackedCount >= MAX_TRACKED_ITEMS) return null;
    trackedCount++;
    const type = item?.type || "function_call";
    const canonicalOutputIndex = allocCanonicalIndex(rawOutputIndex);
    const rawItemId = typeof item?.id === "string" && item.id ? item.id : "";
    const rawCallId = typeof item?.call_id === "string" && item.call_id ? item.call_id : "";
    const syntheticId = `fc_zproxy_${++syntheticSeq}`;
    const canonicalItemId = rawItemId || rawCallId || syntheticId;
    const callId = rawCallId || rawItemId || syntheticId;
    const argsField = argsFieldOf(type);
    const initialArgs = typeof item?.[argsField] === "string" ? item[argsField] : "";
    const entry = {
      type,
      argsField,
      rawOutputIndex,
      canonicalOutputIndex,
      rawItemId,
      canonicalItemId,
      callId,
      name: typeof item?.name === "string" ? item.name : "",
      initialArgs,
      emittedArgs: "",
      doneArgs: "",
      addedForwarded: false,
      doneForwarded: false,
    };
    if (typeof rawOutputIndex === "number") openToolByRawIndex.set(rawOutputIndex, entry);
    if (rawItemId) openToolByItemId.set(rawItemId, entry);
    openToolByItemId.set(canonicalItemId, entry);
    openToolByCallId.set(callId, entry);
    openTools.add(entry);
    return entry;
  };

  const findOpenTool = ({ itemId, callId, outputIndex, type }) => {
    if (typeof callId === "string" && callId) {
      const hit = openToolByCallId.get(callId);
      if (hit && (!type || hit.type === type)) return hit;
    }
    if (typeof itemId === "string" && itemId) {
      const hit = openToolByItemId.get(itemId);
      if (hit && (!type || hit.type === type)) return hit;
    }
    if (typeof outputIndex === "number") {
      const hit = openToolByRawIndex.get(outputIndex);
      if (hit && (!type || hit.type === type)) {
        if (!itemId || !hit.rawItemId || hit.rawItemId === itemId || hit.canonicalItemId === itemId) {
          return hit;
        }
      }
    }
    return null;
  };

  const ensureAddedForwarded = (controller, entry, baseItem) => {
    if (!entry || entry.addedForwarded) return;
    entry.addedForwarded = true;
    const item = {
      ...(baseItem && typeof baseItem === "object" ? baseItem : {}),
      type: entry.type,
      id: entry.canonicalItemId,
      ...(entry.type !== "computer_call" ? { call_id: entry.callId } : {}),
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.type === "function_call" || entry.type === "custom_tool_call" ? { [entry.argsField]: "" } : {}),
    };
    emitSse(controller, {
      type: "response.output_item.added",
      output_index: entry.canonicalOutputIndex,
      item,
    });
  };

  const flushSeedBeforeDelta = (controller, entry, incomingDelta) => {
    if (!entry || !entry.initialArgs) return;
    const seed = entry.initialArgs;
    entry.initialArgs = "";
    // Drop placeholder "{}" when real streamed JSON starts right after.
    if (seed.trim() === "{}" && incomingDelta.trimStart().startsWith("{")) return;
    // Avoid duplicating when upstream sends a cumulative chunk starting with seed.
    if (incomingDelta.startsWith(seed)) return;
    entry.emittedArgs += seed;
    emitSse(controller, {
      type: deltaEventTypeOf(entry.type),
      output_index: entry.canonicalOutputIndex,
      item_id: entry.canonicalItemId,
      delta: seed,
    });
  };

  const topUpAuthoritativeArgs = (controller, entry, authoritative) => {
    if (!entry || typeof authoritative !== "string" || !authoritative) return;
    if (entry.emittedArgs.length === 0) return;
    if (authoritative === entry.emittedArgs) return;
    if (authoritative.startsWith(entry.emittedArgs) && authoritative.length > entry.emittedArgs.length) {
      const suffix = authoritative.slice(entry.emittedArgs.length);
      entry.emittedArgs = authoritative;
      emitSse(controller, {
        type: deltaEventTypeOf(entry.type),
        output_index: entry.canonicalOutputIndex,
        item_id: entry.canonicalItemId,
        delta: suffix,
      });
      return;
    }
    // Leading whitespace before JSON is valid JSON; send the full authoritative payload.
    if (entry.emittedArgs.trim().length === 0 && authoritative.trim().length > 0) {
      entry.emittedArgs += authoritative;
      emitSse(controller, {
        type: deltaEventTypeOf(entry.type),
        output_index: entry.canonicalOutputIndex,
        item_id: entry.canonicalItemId,
        delta: authoritative,
      });
    }
  };

  const emitToolDone = (controller, entry, rawItem) => {
    if (!entry || entry.doneForwarded) return;
    if (rawItem?.name && !entry.name) entry.name = rawItem.name;
    if (rawItem?.call_id && !entry.callId) entry.callId = rawItem.call_id;
    ensureAddedForwarded(controller, entry, rawItem);

    const argsField = entry.argsField;
    const rawArgs = typeof rawItem?.[argsField] === "string" ? rawItem[argsField] : "";
    const effectiveArgs = rawArgs.trim().length > 0
      ? rawArgs
      : entry.doneArgs.trim().length > 0
        ? entry.doneArgs
        : entry.emittedArgs.trim().length > 0
          ? entry.emittedArgs
          : entry.initialArgs.trim().length > 0
            ? entry.initialArgs
            : rawArgs || entry.initialArgs || "";

    topUpAuthoritativeArgs(controller, entry, effectiveArgs);

    const normalizedItem = {
      ...(rawItem && typeof rawItem === "object" ? rawItem : {}),
      type: entry.type,
      id: entry.canonicalItemId,
      ...(entry.type !== "computer_call" ? { call_id: entry.callId } : {}),
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.type === "function_call" || entry.type === "custom_tool_call" ? { [argsField]: effectiveArgs } : {}),
    };
    entry.doneForwarded = true;
    markClosed(entry, rawItem);
    removeOpen(entry);
    emitSse(controller, {
      type: "response.output_item.done",
      output_index: entry.canonicalOutputIndex,
      item: normalizedItem,
    });
  };

  const processBlock = (controller, block) => {
    const raw = extractSseData(block);
    if (!raw || raw === "[DONE]") {
      emitRawBlock(controller, block);
      return;
    }
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      emitRawBlock(controller, block);
      return;
    }
    if (!event || typeof event !== "object" || typeof event.type !== "string") {
      emitRawBlock(controller, block);
      return;
    }

    const type = event.type;

    if (type === "response.output_item.added") {
      const item = event.item;
      const rawIndex = event.output_index;
      if (isToolItemType(item?.type)) {
        const entry = registerToolEntry(item, rawIndex);
        if (!entry) {
          emitRawBlock(controller, block);
          return;
        }
        const needsRewrite =
          entry.canonicalOutputIndex !== rawIndex ||
          entry.canonicalItemId !== item.id ||
          (entry.type !== "computer_call" && entry.callId !== item.call_id) ||
          entry.initialArgs.length > 0;
        entry.addedForwarded = true;
        if (!needsRewrite) {
          emitRawBlock(controller, block);
        } else {
          emitSse(controller, {
            ...event,
            output_index: entry.canonicalOutputIndex,
            item: {
              ...item,
              id: entry.canonicalItemId,
              ...(entry.type !== "computer_call" ? { call_id: entry.callId } : {}),
              ...(entry.type === "function_call" || entry.type === "custom_tool_call" ? { [entry.argsField]: "" } : {}),
            },
          });
        }
        return;
      }

      // Non-tool item (reasoning, message, etc.): track output_index to detect collisions.
      const canonicalOutputIndex = allocCanonicalIndex(rawIndex);
      if (trackedCount < MAX_TRACKED_ITEMS && typeof rawIndex === "number") {
        trackedCount++;
        openNonToolByRawIndex.set(rawIndex, {
          type: item?.type || "other",
          rawOutputIndex: rawIndex,
          canonicalOutputIndex,
          rawItemId: typeof item?.id === "string" ? item.id : "",
        });
      }
      if (canonicalOutputIndex !== rawIndex) {
        emitSse(controller, { ...event, output_index: canonicalOutputIndex });
      } else {
        emitRawBlock(controller, block);
      }
      return;
    }

    if (type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") {
      const expectedType = type === "response.custom_tool_call_input.delta" ? "custom_tool_call" : "function_call";
      let entry = findOpenTool({
        itemId: event.item_id,
        callId: event.call_id,
        outputIndex: event.output_index,
        type: expectedType,
      });
      if (!entry) {
        entry = registerToolEntry(
          { type: expectedType, id: event.item_id, call_id: event.call_id, name: event.name ?? "" },
          event.output_index,
        );
        if (entry) ensureAddedForwarded(controller, entry);
      }
      if (!entry) {
        emitRawBlock(controller, block);
        return;
      }
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (delta.length > 0) {
        flushSeedBeforeDelta(controller, entry, delta);
        entry.emittedArgs += delta;
      }
      if (entry.canonicalOutputIndex !== event.output_index || (event.item_id && entry.canonicalItemId !== event.item_id)) {
        emitSse(controller, {
          ...event,
          output_index: entry.canonicalOutputIndex,
          item_id: entry.canonicalItemId,
        });
      } else {
        emitRawBlock(controller, block);
      }
      return;
    }

    if (type === "response.function_call_arguments.done" || type === "response.custom_tool_call_input.done") {
      const expectedType = type === "response.custom_tool_call_input.done" ? "custom_tool_call" : "function_call";
      const auth = expectedType === "custom_tool_call" ? event.input : event.arguments;
      // Drop empty arguments.done so OMP does not prematurely lock kStreamingArgumentsDone.
      if (typeof auth !== "string" || auth.trim().length === 0) return;

      let entry = findOpenTool({
        itemId: event.item_id,
        callId: event.call_id,
        outputIndex: event.output_index,
        type: expectedType,
      });
      if (!entry) {
        entry = registerToolEntry(
          { type: expectedType, id: event.item_id, call_id: event.call_id, name: event.name ?? "" },
          event.output_index,
        );
        if (entry) ensureAddedForwarded(controller, entry);
      }
      if (!entry) {
        emitRawBlock(controller, block);
        return;
      }
      entry.doneArgs = auth;
      // Defer placeholder "{}" arguments.done when no deltas were streamed yet, so a
      // subsequent output_item.done with real arguments is not shadowed by OMP's done lock.
      if (auth.trim() === "{}" && entry.emittedArgs.trim().length === 0) return;
      topUpAuthoritativeArgs(controller, entry, auth);
      if (entry.canonicalOutputIndex !== event.output_index || (event.item_id && entry.canonicalItemId !== event.item_id)) {
        emitSse(controller, {
          ...event,
          output_index: entry.canonicalOutputIndex,
          item_id: entry.canonicalItemId,
        });
      } else {
        emitRawBlock(controller, block);
      }
      return;
    }

    if (type === "response.output_item.done") {
      const item = event.item;
      if (isToolItemType(item?.type)) {
        let entry = findOpenTool({
          itemId: item.id,
          callId: item.call_id,
          outputIndex: event.output_index,
          type: item.type,
        });
        if (!entry) {
          entry = registerToolEntry(item, event.output_index);
        }
        if (!entry) {
          emitRawBlock(controller, block);
          return;
        }
        emitToolDone(controller, entry, item);
        return;
      }

      const rawIndex = event.output_index;
      const open = typeof rawIndex === "number" ? openNonToolByRawIndex.get(rawIndex) : null;
      if (open) {
        openNonToolByRawIndex.delete(rawIndex);
        activeCanonicalIndices.delete(open.canonicalOutputIndex);
        if (open.canonicalOutputIndex !== rawIndex) {
          emitSse(controller, { ...event, output_index: open.canonicalOutputIndex });
          return;
        }
      }
      emitRawBlock(controller, block);
      return;
    }

    if (type === "response.completed" || type === "response.incomplete" || type === "response.done") {
      const isIncomplete = type === "response.incomplete" || event.response?.status === "incomplete";
      const outputItems = Array.isArray(event.response?.output) ? event.response.output : [];
      for (let i = 0; i < outputItems.length; i++) {
        const item = outputItems[i];
        if (!isToolItemType(item?.type)) continue;
        if (isClosedTool(item)) continue;
        let entry = findOpenTool({
          itemId: item.id,
          callId: item.call_id,
          outputIndex: i,
          type: item.type,
        });
        const argsField = argsFieldOf(item.type);
        const itemArgs = typeof item[argsField] === "string" ? item[argsField] : "";
        // Do not force-finalize a truncated incomplete tool call; let OMP preserve stopReason: "length".
        if (isIncomplete && item.status === "incomplete" && !isCompleteJsonObject(itemArgs)) continue;
        if (!entry) {
          if (isIncomplete && !isCompleteJsonObject(itemArgs)) continue;
          entry = registerToolEntry(item, i);
        }
        if (entry) emitToolDone(controller, entry, item);
      }

      // Finalize open tool items whose output_item.done was omitted by upstream.
      for (const entry of [...openTools]) {
        if (entry.doneForwarded) continue;
        const candidateArgs = entry.doneArgs || entry.emittedArgs || entry.initialArgs;
        if (isIncomplete && !entry.doneArgs && !isCompleteJsonObject(candidateArgs)) continue;
        emitToolDone(controller, entry, {
          type: entry.type,
          id: entry.canonicalItemId,
          ...(entry.type !== "computer_call" ? { call_id: entry.callId } : {}),
          name: entry.name,
          ...(entry.type === "function_call" || entry.type === "custom_tool_call"
            ? { [entry.argsField]: candidateArgs || "{}" }
            : {}),
        });
      }

      emitRawBlock(controller, block);
      return;
    }

    // Any other event (text/reasoning deltas, content parts): rewrite output_index only if remapped.
    if (typeof event.output_index === "number") {
      const open = openNonToolByRawIndex.get(event.output_index);
      if (open && open.canonicalOutputIndex !== event.output_index) {
        emitSse(controller, { ...event, output_index: open.canonicalOutputIndex });
        return;
      }
    }
    emitRawBlock(controller, block);
  };

  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop() ?? "";
      for (const block of blocks) {
        if (block.trim()) processBlock(controller, block);
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.trim()) processBlock(controller, pending);
    },
  }));
}

function sanitizeToolBlock(block) {
  if (!block || block.type !== "toolCall") return block;
  if (block.arguments !== null && block.arguments !== undefined && typeof block.arguments === "object") {
    return block;
  }
  return { ...block, arguments: {} };
}

export function sanitizeToolCallMessage(message) {
  if (!message?.content || !Array.isArray(message.content)) return message;
  let changed = false;
  const next = message.content.map(block => {
    const clean = sanitizeToolBlock(block);
    if (clean !== block) changed = true;
    return clean;
  });
  return changed ? { ...message, content: next } : message;
}

function sanitizeEventToolArgs(event) {
  let copy = null;
  if (event.toolCall?.type === "toolCall") {
    const clean = sanitizeToolBlock(event.toolCall);
    if (clean !== event.toolCall) {
      copy = { ...event, toolCall: clean };
    }
  }
  for (const key of ["partial", "message", "error"]) {
    const current = event[key];
    if (!current?.content) continue;
    const clean = sanitizeToolCallMessage(current);
    if (clean !== current) {
      copy ??= { ...event };
      copy[key] = clean;
    }
  }
  return copy ?? event;
}

/**
 * Guardrail shim between OMP's AssistantMessageEventStream and `encodeStream`:
 * - prevents `stringifyArgs(null)` TypeError crashes in upstream encoder
 * - ensures every `toolcall_end` has a prior `toolcall_start`
 * - ensures every toolCall in `done.message.content` has been opened and closed
 */
export async function* normalizeToolEvents(events) {
  const started = new Set();
  const ended = new Set();
  for await (const rawEvent of events) {
    const event = sanitizeEventToolArgs(rawEvent);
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
    }
    yield event;
  }
}
