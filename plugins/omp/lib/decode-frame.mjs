// Single codec for 4-byte big-endian length-prefixed JSON envelopes over byte streams.

import { isDecodeResponse, PRIVATE_HEADERS, sanitizeModelAlias } from "./headers.mjs";
import { timeoutRead } from "./streams.mjs";

export const MAX_DECODE_METADATA_BYTES = 16384;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Encode `value` as a 4-byte big-endian length prefix followed by UTF-8 JSON bytes. */
export function encodeLengthPrefixedJson(value, limit = MAX_DECODE_METADATA_BYTES) {
  const encoded = utf8Encoder.encode(JSON.stringify(value));
  if (encoded.byteLength === 0 || encoded.byteLength > limit) {
    throw new Error("The decode metadata exceeds its limit.");
  }
  const frame = new Uint8Array(4 + encoded.byteLength);
  new DataView(frame.buffer).setUint32(0, encoded.byteLength);
  frame.set(encoded, 4);
  return frame;
}

/**
 * Create an exact byte-prefix reader over a ReadableStream, returning the unread
 * tail as a backpressure-respecting ReadableStream via `remainder()`.
 */
export function createPrefixReader(body) {
  if (!body) throw new Error("The framed request has no body.");
  const reader = body.getReader();
  let pending = new Uint8Array(0);
  let closed = false;

  const release = () => {
    try { reader.releaseLock(); } catch {}
  };

  return {
    async take(size) {
      const result = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        if (pending.byteLength === 0) {
          const next = await reader.read();
          if (next.done) throw new Error("The framed stream ended before its prefix completed.");
          pending = next.value;
        }
        const count = Math.min(size - offset, pending.byteLength);
        result.set(pending.subarray(0, count), offset);
        offset += count;
        pending = pending.subarray(count);
      }
      return result;
    },

    remainder() {
      return new ReadableStream({
        async pull(controller) {
          if (closed) return;
          if (pending.byteLength > 0) {
            const chunk = pending;
            pending = new Uint8Array(0);
            controller.enqueue(chunk);
            return;
          }
          try {
            const next = await reader.read();
            if (closed) return;
            if (next.done) {
              closed = true;
              release();
              controller.close();
            } else {
              controller.enqueue(next.value);
            }
          } catch (error) {
            closed = true;
            release();
            controller.error(error);
          }
        },
        async cancel(reason) {
          if (closed) return;
          closed = true;
          pending = new Uint8Array(0);
          try { await reader.cancel(reason); } finally { release(); }
        },
      }, { highWaterMark: 0 });
    },

    async cancel(reason) {
      if (closed) return;
      closed = true;
      pending = new Uint8Array(0);
      try { await reader.cancel(reason); } finally { release(); }
    },
  };
}

/** Read and parse a 4-byte length-prefixed UTF-8 JSON object from a prefix reader. */
export async function readLengthPrefixedJson(
  prefixReader,
  limit = MAX_DECODE_METADATA_BYTES,
  { limitMessage = "The raw metadata prefix exceeds its limit." } = {},
) {
  const lengthBytes = await prefixReader.take(4);
  const length = new DataView(lengthBytes.buffer, lengthBytes.byteOffset, 4).getUint32(0);
  if (length === 0 || length > limit) {
    throw new Error(limitMessage);
  }
  const text = utf8Decoder.decode(await prefixReader.take(length));
  return JSON.parse(text);
}

/**
 * Emit a 4-byte length-prefixed metadata header followed by `rawBody`, enforcing
 * optional idle timeouts, abort cancellation, chunk observation, and once-only `onFinish`.
 */
export function createFramedStream(
  metadata,
  rawBody,
  {
    onFinish,
    signal,
    idleTimeoutMs = 0,
    onChunk,
    limit = MAX_DECODE_METADATA_BYTES,
    errorMessage = "The upstream response ended unexpectedly.",
  } = {},
) {
  const prefix = encodeLengthPrefixedJson(metadata, limit);
  const reader = rawBody.getReader();
  const useTimedRead = Boolean(signal) || idleTimeoutMs > 0;
  let initial = true;
  let ended = false;

  const close = async () => {
    if (ended) return;
    ended = true;
    await onFinish?.();
  };

  return new ReadableStream({
    async pull(controller) {
      try {
        if (initial) {
          initial = false;
          controller.enqueue(prefix);
          return;
        }
        const item = useTimedRead
          ? await timeoutRead(reader, idleTimeoutMs, signal)
          : await reader.read();
        if (item.done) {
          try { reader.releaseLock(); } catch {}
          await close();
          controller.close();
        } else {
          onChunk?.(item.value);
          controller.enqueue(item.value);
        }
      } catch (error) {
        const closing = close();
        try { await reader.cancel(error); } catch {}
        try { reader.releaseLock(); } catch {}
        await closing;
        controller.error(new Error(errorMessage));
      }
    },
    async cancel(reason) {
      const closing = close();
      try { await reader.cancel(reason); } finally {
        try { reader.releaseLock(); } catch {}
        await closing;
      }
    },
  }, { highWaterMark: 0 });
}

/**
 * Strip the binary decode metadata prefix so internal routing/usage layers see pure raw bytes,
 * carrying the serialized metadata temporarily in PRIVATE_HEADERS.PRIVATE_METADATA.
 */
export async function unpackDecodeResponse(response) {
  if (!isDecodeResponse(response)) return response;
  const input = createPrefixReader(response.body);
  try {
    const lengthBytes = await input.take(4);
    const length = new DataView(lengthBytes.buffer, lengthBytes.byteOffset, 4).getUint32(0);
    if (length === 0 || length > MAX_DECODE_METADATA_BYTES) {
      throw new Error("The raw metadata prefix exceeds its limit.");
    }
    const text = utf8Decoder.decode(await input.take(length));
    const metadata = JSON.parse(text);
    if (metadata.decoder !== "omp-response" || metadata.version !== 2) {
      throw new Error("Unknown raw decoder.");
    }
    const headers = new Headers(response.headers);
    headers.set(PRIVATE_HEADERS.PRIVATE_METADATA, Buffer.from(text, "utf8").toString("base64url"));
    return new Response(input.remainder(), { status: response.status, headers });
  } catch (error) {
    await input.cancel(error);
    throw error;
  }
}

/**
 * Re-attach the binary decode metadata prefix with an updated sanitized `publicModel` alias.
 */
export async function packDecodeResponse(response, publicModel) {
  const encoded = response?.headers?.get?.(PRIVATE_HEADERS.PRIVATE_METADATA);
  if (!encoded) return response;
  let prefix;
  try {
    const metadata = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    metadata.modelAlias = sanitizeModelAlias(publicModel);
    prefix = encodeLengthPrefixedJson(metadata, MAX_DECODE_METADATA_BYTES);
  } catch (error) {
    await response.body?.cancel(error).catch(() => {});
    throw error;
  }
  const headers = new Headers(response.headers);
  headers.delete(PRIVATE_HEADERS.PRIVATE_METADATA);
  headers.delete("content-length");
  const reader = response.body.getReader();
  let initial = true;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (initial) {
        initial = false;
        controller.enqueue(prefix);
        return;
      }
      try {
        const item = await reader.read();
        if (item.done) {
          try { reader.releaseLock(); } catch {}
          controller.close();
        } else {
          controller.enqueue(item.value);
        }
      } catch (error) {
        try { reader.releaseLock(); } catch {}
        controller.error(error);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally {
        try { reader.releaseLock(); } catch {}
      }
    },
  }, { highWaterMark: 0 }), { status: response.status, headers });
}
