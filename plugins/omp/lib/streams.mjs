// Shared bounded stream readers, timeout guards, prefix replay, and lifecycle wrappers.

const utf8Decoder = new TextDecoder("utf-8");

/** Construct the standard AbortError raised when a raw stream is closed. */
export function stopAbortError() {
  return new DOMException("The raw response is closed.", "AbortError");
}

/** Reject when `signal` aborts. */
export function abortable(signal) {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.reject(signal.reason ?? stopAbortError());
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason ?? stopAbortError()), { once: true });
  });
}

/** Read one chunk from `reader` with optional idle timeout and abort signal. */
export function timeoutRead(reader, timeoutMs, signal) {
  let timer;
  let onAbort;
  const interrupted = new Promise((_, reject) => {
    if (signal) {
      onAbort = () => reject(signal.reason ?? stopAbortError());
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => reject(new Error("The upstream body stalled.")), timeoutMs);
    }
  });
  return Promise.race([reader.read(), interrupted]).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  });
}

/** Read all bytes from a ReadableStream up to `limit`, cancelling immediately on overflow. */
export async function readBoundedBytes(
  body,
  limit,
  { signal, timeoutMs = 0, errorMessage = "The response body exceeded its byte limit." } = {},
) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const next = signal || timeoutMs > 0
        ? await timeoutRead(reader, timeoutMs, signal)
        : await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) {
        const overflow = new Error(errorMessage);
        await reader.cancel(overflow).catch(() => {});
        throw overflow;
      }
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Read UTF-8 text from a Response within `limit` bytes.
 * When `truncate` is true, stops after `limit` bytes and cancels the reader instead of throwing.
 */
export async function readBoundedText(
  response,
  limit,
  { signal, timeoutMs = 0, truncate = false, clone = false, errorMessage } = {},
) {
  const target = clone ? response?.clone?.() : response;
  if (!target?.body) return "";
  if (!truncate) {
    const bytes = await readBoundedBytes(target.body, limit, { signal, timeoutMs, errorMessage });
    return utf8Decoder.decode(bytes);
  }
  const reader = target.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < limit) {
      const next = signal || timeoutMs > 0
        ? await timeoutRead(reader, timeoutMs, signal)
        : await reader.read();
      if (next.done) break;
      const part = next.value.subarray(0, limit - size);
      chunks.push(part);
      size += part.byteLength;
      if (part.byteLength < next.value.byteLength) break;
    }
  } catch {
    // A truncated snippet keeps whatever bytes arrived before failure.
  } finally {
    await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(bytes);
}

/** Read and parse a JSON body within `limit` bytes. */
export async function readBoundedJson(
  response,
  limit,
  { signal, timeoutMs = 0, clone = false, errorMessage = "The response body exceeded its byte limit." } = {},
) {
  const target = clone ? response?.clone?.() : response;
  if (!target?.body) throw new Error("The response has no body.");
  const bytes = await readBoundedBytes(target.body, limit, { signal, timeoutMs, errorMessage });
  return JSON.parse(utf8Decoder.decode(bytes));
}

/** Replay already-read chunks, then continue reading from `reader` with backpressure. */
export function replayPrefixedStream(prefixChunks, reader, done = false) {
  const queue = Array.isArray(prefixChunks) ? [...prefixChunks] : [];
  let finished = Boolean(done);
  const release = () => {
    try { reader.releaseLock(); } catch {}
  };
  return new ReadableStream({
    async pull(controller) {
      if (queue.length > 0) {
        controller.enqueue(queue.shift());
        return;
      }
      if (finished) {
        release();
        controller.close();
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          finished = true;
          release();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        finished = true;
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finished = true;
      queue.length = 0;
      try { await reader.cancel(reason); } finally { release(); }
    },
  }, { highWaterMark: 0 });
}

/**
 * Wrap a ReadableStream so `onFinish` runs at most once on EOF, error, or cancel.
 */
export function wrapManagedStream(
  source,
  {
    onFinish,
    signal,
    idleTimeoutMs = 0,
    onChunk,
    errorMessage = "The upstream response ended unexpectedly.",
    preserveErrorMessage = false,
  } = {},
) {
  let finished = false;
  const finishOnce = async () => {
    if (finished) return;
    finished = true;
    await onFinish?.();
  };
  if (!source) {
    void finishOnce();
    return new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
  }
  const reader = source.getReader();
  const useTimedRead = Boolean(signal) || idleTimeoutMs > 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        const item = useTimedRead
          ? await timeoutRead(reader, idleTimeoutMs, signal)
          : await reader.read();
        if (item.done) {
          try { reader.releaseLock(); } catch {}
          await finishOnce();
          controller.close();
        } else {
          onChunk?.(item.value);
          controller.enqueue(item.value);
        }
      } catch (error) {
        const closing = finishOnce();
        try { await reader.cancel(error); } catch {}
        try { reader.releaseLock(); } catch {}
        await closing;
        const msg = preserveErrorMessage && error?.message ? String(error.message) : errorMessage;
        controller.error(new Error(msg));
      }
    },
    async cancel(reason) {
      const closing = finishOnce();
      try { await reader.cancel(reason); } finally {
        try { reader.releaseLock(); } catch {}
        await closing;
      }
    },
  }, { highWaterMark: 0 });
}

/** Wrap one byte buffer in a single-chunk ReadableStream. */
export function streamBytes(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}
