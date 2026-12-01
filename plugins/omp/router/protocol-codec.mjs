// Rewrite only the public model identity on non-handoff lazy-router responses.
// All protocol translation belongs to OMP's official adapters and encoders.

import { rebuildResponse, serializeSseFrame, transformSseStream } from "../shim/sse.mjs";

const MAX_JSON_BYTES = 16 * 1024 * 1024;

function rewriteModelIdentity(format, value, publicModel) {
  if (!value || typeof value !== "object") return false;
  let changed = false;
  if (typeof value.model === "string") {
    value.model = publicModel;
    changed = true;
  }
  if (format?.name === "openai-responses" && value.response && typeof value.response.model === "string") {
    value.response.model = publicModel;
    changed = true;
  }
  if (format?.name === "anthropic-messages" && value.message && typeof value.message.model === "string") {
    value.message.model = publicModel;
    changed = true;
  }
  return changed;
}

/** Read JSON from a response with a byte cap. Return undefined above the cap. */
export async function boundedJson(response, limit = MAX_JSON_BYTES) {
  if (!response.body) {
    try {
      return await response.clone().json();
    } catch {
      return undefined;
    }
  }
  const reader = response.clone().body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"));
  } catch {
    return undefined;
  }
}

function rewrittenSseFrame(format, frame, publicModel) {
  const value = frame.json();
  if (!value || !rewriteModelIdentity(format, value, publicModel)) {
    return serializeSseFrame({ lines: frame.lines });
  }
  return serializeSseFrame({ event: frame.event, id: frame.id, data: value });
}

function boundedJsonText(response, format, publicModel) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      const value = await boundedJson(response);
      try {
        await response.body?.cancel();
      } catch {
        // The source is already closed.
      }
      if (value === undefined) {
        controller.enqueue(
          encoder.encode(
            JSON.stringify({
              error: {
                type: "adapter_unsupported",
                message: "provider answer exceeds the conversion limit",
              },
            }),
          ),
        );
        controller.close();
        return;
      }
      rewriteModelIdentity(format, value, publicModel);
      controller.enqueue(encoder.encode(JSON.stringify(value)));
      controller.close();
    },
  });
}

/**
 * Keep a lazy request's public model identity stable even though the provider
 * attempt used a concrete model. The concrete model remains in the
 * x-lazy-router-model header and internal logs.
 */
export function rewriteResponseModel(format, response, publicModel) {
  if (response?.headers.get("x-zproxy-decode") === "1" || response?.headers.get("x-zproxy-passthrough") === "1") return response;
  if (!response?.body || typeof publicModel !== "string" || publicModel.length === 0) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const body = transformSseStream(response.body, {
      onFrame(frame, emitBytes) {
        emitBytes(rewrittenSseFrame(format, frame, publicModel));
      },
    });
    return rebuildResponse(response, body);
  }
  if (contentType.includes("application/json")) {
    return rebuildResponse(response, boundedJsonText(response, format, publicModel));
  }
  return response;
}
