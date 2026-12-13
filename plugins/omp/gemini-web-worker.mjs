// Own the slim static Go Gemini Web library worker over a private 0600 Unix socket.
// The worker wraps Mag1cFall/Gemini-Web2API's protocol/auth/tokencount packages
// without its tool-calling bridge, admin UI, or desktop runtime. It never persists
// credentials on disk; OMP's AuthStorage (agent.db) stays the single source of truth.
import { request as httpRequest } from "node:http";
import { accessSync, constants as fsConstants } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_JSON = 16 * 1024 * 1024;
const DEFAULT_BINARY = fileURLToPath(new URL("./bin/zproxy-gemini-web", import.meta.url));
const ALLOWED_RESPONSE_HEADERS = ["content-type", "cache-control", "retry-after"];

export function defaultGeminiWebBinary() {
  return DEFAULT_BINARY;
}

export function hasGeminiWebBinary(binary = DEFAULT_BINARY) {
  try {
    accessSync(binary, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Stream one HTTP/1.1 request/response over a private Unix socket with backpressure. */
export function unixHttpRequest(socketPath, path, { method = "POST", body, headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const source = body?.getReader ? body.getReader() : undefined;
    const rawBody = source ? undefined : body;
    let incoming;
    let output;
    let settled = false;
    let closed = false;
    let inputReleased = false;
    let pendingWrite;

    const releaseInput = () => {
      if (inputReleased) return;
      inputReleased = true;
      void source?.cancel().catch(() => {});
      try { source?.releaseLock(); } catch {}
    };

    const reqHeaders = { connection: "close", ...headers };
    if (rawBody !== undefined && reqHeaders["content-length"] === undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(rawBody));
    }

    const request = httpRequest({ socketPath, path, method, agent: false, headers: reqHeaders });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      pendingWrite?.();
      releaseInput();
      incoming?.destroy();
      request.destroy();
    };

    const onAbort = () => {
      request.destroy(signal.reason instanceof Error ? signal.reason : new Error("The Gemini Web call was cancelled."));
    };

    const fail = error => {
      if (closed) return;
      if (!settled) {
        settled = true;
        reject(error);
      } else {
        output?.error(error);
      }
      cleanup();
    };

    request.once("error", fail);
    request.once("response", response => {
      if (closed) {
        response.destroy();
        return;
      }
      incoming = response;
      response.once("error", fail);
      const iterator = response[Symbol.asyncIterator]();
      const responseHeaders = new Headers();
      for (const key of ALLOWED_RESPONSE_HEADERS) {
        const value = response.headers[key];
        if (typeof value === "string") responseHeaders.set(key, value);
      }
      settled = true;
      resolve(new Response(new ReadableStream({
        start(target) { output = target; },
        async pull(target) {
          try {
            const item = await iterator.next();
            if (closed) return;
            if (item.done) {
              target.close();
              cleanup();
            } else {
              target.enqueue(new Uint8Array(item.value));
            }
          } catch (error) {
            if (!closed) {
              target.error(error);
              cleanup();
            }
          }
        },
        cancel() { cleanup(); },
      }, { highWaterMark: 0 }), { status: response.statusCode, headers: responseHeaders }));
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }

    request.flushHeaders();
    if (rawBody !== undefined) {
      request.end(rawBody);
      return;
    }
    if (!source) {
      request.end();
      return;
    }
    void (async () => {
      try {
        while (!closed) {
          const next = await source.read();
          if (next.done || closed) break;
          if (!request.write(next.value)) {
            await new Promise(done => {
              const finish = () => { request.off("drain", finish); pendingWrite = undefined; done(); };
              pendingWrite = finish;
              request.once("drain", finish);
              if (closed) finish();
            });
          }
        }
        if (!closed) request.end();
      } catch (error) {
        request.destroy(error);
      } finally {
        releaseInput();
      }
    })();
  });
}

async function readBoundedJson(response, limit = MAX_JSON) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The Gemini Web worker returned no response body.");
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw new Error("The Gemini Web worker reply exceeded its byte limit.");
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  let parsed;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  if (!response.ok) {
    const errObj = parsed?.error;
    const message = typeof errObj?.message === "string" && errObj.message
      ? errObj.message
      : `Gemini Web worker request failed (HTTP ${response.status}).`;
    throw Object.assign(new Error(message), {
      status: response.status,
      code: errObj?.code,
      errorType: errObj?.type,
      retryAfter: response.headers.get("retry-after") ?? undefined,
    });
  }
  if (parsed === undefined) throw new Error("The Gemini Web worker returned invalid JSON.");
  return parsed;
}

export function createGeminiWebWorker({ binary = DEFAULT_BINARY, onExit } = {}) {
  let starting;
  let folder;
  let child;
  let socket;
  let stopping = false;
  let closing;
  let stoppedChild;
  const drains = [];

  const drain = async stream => { try { for await (const _ of stream) {} } catch {} };
  const relay = async stream => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        const text = decoder.decode(chunk, { stream: true });
        if (text) process.stderr.write(text);
      }
    } catch {}
  };

  const stopChild = () => {
    if (!child) return Promise.resolve();
    return stoppedChild ??= (async () => {
      if (child.exitCode !== null) return;
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 3000);
      try {
        try { child.kill("SIGTERM"); } catch {}
        await child.exited;
      } finally {
        clearTimeout(timer);
      }
    })();
  };

  const start = () => starting ??= (async () => {
    try {
      if (stopping) throw new Error("The Gemini Web worker is closed.");
      if (!hasGeminiWebBinary(binary)) {
        throw new Error(`The Gemini Web worker binary is missing (${binary}). Run python3 scripts/prepare-gemini-web.py first.`);
      }
      folder = await mkdtemp(join(tmpdir(), "zpgw-"));
      await chmod(folder, 0o700);
      if (stopping) throw new Error("The Gemini Web worker is closed.");
      socket = join(folder, "gemini-web.sock");
      const env = Object.fromEntries(
        ["PATH", "LANG", "LC_ALL", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
          "http_proxy", "https_proxy", "all_proxy", "no_proxy", "ZPROXY_GEMINI_WEB_LOG_LEVEL"]
          .filter(key => process.env[key] !== undefined)
          .map(key => [key, process.env[key]]),
      );
      env.TMPDIR = folder;
      child = Bun.spawn([binary, "--socket", socket], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
      drains.push(relay(child.stderr));
      void child.exited.then(() => { if (!stopping) onExit?.(); });

      const reader = child.stdout.getReader();
      const deadline = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 30000);
      let line = "";
      try {
        while (!line.includes("\n")) {
          const item = await reader.read();
          if (item.done) throw new Error("The Gemini Web worker exited before becoming ready.");
          line += new TextDecoder().decode(item.value);
          if (line.length > 1024) throw new Error("Invalid Gemini Web worker startup handshake.");
        }
        if (line.trim() !== "READY") throw new Error("The Gemini Web worker did not become ready.");
      } finally {
        clearTimeout(deadline);
        reader.releaseLock();
      }
      drains.push(drain(child.stdout));
      return socket;
    } catch (error) {
      stopping = true;
      await stopChild();
      await Promise.allSettled(drains);
      if (folder) await rm(folder, { recursive: true, force: true });
      throw error;
    }
  })();

  const jsonCall = async (path, payload, { signal, method = "POST" } = {}) => {
    const address = await start();
    if (stopping || child?.exitCode !== null) throw new Error("The Gemini Web worker is not running.");
    const response = await unixHttpRequest(address, path, {
      method,
      signal,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      headers: payload === undefined ? {} : { "content-type": "application/json" },
    });
    return readBoundedJson(response);
  };

  return {
    get started() { return starting !== undefined; },
    health(options) { return jsonCall("/health", undefined, { ...options, method: "GET" }); },
    importCookies(payload, options) { return jsonCall("/import", payload, options); },
    models(payload, options) { return jsonCall("/models", payload, options); },
    rotate(payload, options) { return jsonCall("/rotate", payload, options); },
    cookies(handle, options) { return jsonCall("/cookies", { handle }, options); },
    bindSession(payload, options) { return jsonCall("/bind-session", payload, options); },
    async chat(payload, { signal } = {}) {
      const address = await start();
      if (stopping || child?.exitCode !== null) throw new Error("The Gemini Web worker is not running.");
      return unixHttpRequest(address, "/chat", {
        method: "POST",
        signal,
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      return closing = (async () => {
        try {
          await stopChild();
          if (starting) await starting.catch(() => {});
          await Promise.allSettled(drains);
        } finally {
          if (folder) await rm(folder, { recursive: true, force: true });
        }
      })();
    },
  };
}
