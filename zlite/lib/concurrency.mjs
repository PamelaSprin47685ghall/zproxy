export function createConcurrencyLimiter(maxConcurrent = 15) {
  const limit = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 15;
  let active = 0;
  const queue = [];

  function getStats() {
    return { maxConcurrent: limit, activeRequests: active, queuedRequests: queue.length };
  }

  function drain() {
    while (active < limit && queue.length > 0) {
      const next = queue.shift();
      if (next.cancelled) continue;
      next.cleanup();
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        drain();
      };
      next.resolve(release);
    }
  }

  function acquire(signal) {
    if (signal?.aborted) {
      const err = new Error("Request aborted before acquiring concurrency slot");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    if (active < limit && queue.length === 0) {
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        drain();
      };
      return Promise.resolve(release);
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, cancelled: false, cleanup: () => {} };
      if (signal && typeof signal.addEventListener === "function") {
        const onAbort = () => {
          entry.cancelled = true;
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          const err = new Error("Request aborted while queued");
          err.name = "AbortError";
          reject(err);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      queue.push(entry);
    });
  }

  return { limit, acquire, getStats };
}
