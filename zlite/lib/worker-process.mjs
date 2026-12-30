// Shared lifecycle host for private 0700/0600 Unix-socket worker subprocesses
// and backpressure-aware streaming HTTP/1.1 calls over Unix domain sockets.

import { request as httpRequest } from "node:http";
import { spawn as nodeSpawn } from "node:child_process";
import { Readable } from "node:stream";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAFE_RESPONSE_HEADERS } from "./headers.mjs";
import { readBoundedBytes } from "./streams.mjs";

const MAX_HANDSHAKE_BYTES = 1024;
const DEFAULT_MAX_WORKER_JSON = 16 * 1024 * 1024;

function spawnWorkerProcess(command, env) {
  if (typeof process !== "undefined" && process.versions && typeof process.versions.bun === "string" && typeof Bun !== "undefined" && typeof Bun.spawn === "function") {
    return Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
  }
  const child = nodeSpawn(command[0], command.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(-1));
  });
  return {
    stdout: Readable.toWeb(child.stdout),
    stderr: Readable.toWeb(child.stderr),
    exited,
    get exitCode() { return child.exitCode; },
    kill(signal) {
      try { child.kill(signal); } catch {}
    },
  };
}

/** Read a bounded JSON response from a private worker socket and map non-2xx errors. */
export async function readWorkerJson(response, { label = "worker", limit = DEFAULT_MAX_WORKER_JSON } = {}) {
  if (!response.body) throw new Error(`The ${label} returned no response body.`);
  const bytes = await readBoundedBytes(response.body, limit, {
    errorMessage: `The ${label} reply exceeded its byte limit.`,
  });
  const text = new TextDecoder("utf-8").decode(bytes);
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const errObj = parsed?.error;
    const message = typeof errObj?.message === "string" && errObj.message
      ? errObj.message
      : `${label} request failed (HTTP ${response.status}).`;
    throw Object.assign(new Error(message), {
      status: response.status,
      code: errObj?.code,
      errorType: errObj?.type,
      retryAfter: response.headers.get("retry-after") ?? undefined,
    });
  }
  if (parsed === undefined) throw new Error(`The ${label} returned invalid JSON.`);
  return parsed;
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
      request.destroy(signal.reason instanceof Error ? signal.reason : new Error("The worker request was cancelled."));
    };

    const fail = (error) => {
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
    request.once("response", (response) => {
      if (closed) {
        response.destroy();
        return;
      }
      incoming = response;
      response.once("error", fail);
      const iterator = response[Symbol.asyncIterator]();
      const responseHeaders = new Headers();
      for (const key of SAFE_RESPONSE_HEADERS) {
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
            await new Promise((done) => {
              const finish = () => {
                request.off("drain", finish);
                pendingWrite = undefined;
                done();
              };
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

/**
 * Own one lazily started subprocess communicating over a private 0700/0600 Unix socket.
 * Registers no global exit handler until `start()` is invoked.
 */
export function createPrivateSocketProcess({
  prefix = "zp-",
  socketName = "worker.sock",
  buildCommand,
  envAllowlist = [],
  startupTimeoutMs = 30000,
  shutdownTimeoutMs = 3000,
  onStderr,
  onExit,
  name = "worker",
} = {}) {
  let starting;
  let closing;
  let child;
  let folder;
  let socket;
  let stopping = false;
  let stoppedChild;
  let exitHookRegistered = false;
  const drains = [];

  const onProcessExit = () => {
    try { child?.kill("SIGKILL"); } catch {}
    if (folder) {
      try { rmSync(folder, { recursive: true, force: true }); } catch {}
    }
  };

  const attachExitHook = () => {
    if (exitHookRegistered) return;
    exitHookRegistered = true;
    process.once("exit", onProcessExit);
  };

  const detachExitHook = () => {
    if (!exitHookRegistered) return;
    exitHookRegistered = false;
    process.removeListener("exit", onProcessExit);
  };

  const drainStream = async (stream) => {
    try {
      for await (const _ of stream) {}
    } catch {}
  };

  const relayStderr = async (stream) => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        if (typeof onStderr === "function") {
          onStderr(chunk);
        } else {
          const text = decoder.decode(chunk, { stream: true });
          if (text) process.stderr.write(text);
        }
      }
    } catch {}
  };

  const stopChild = () => {
    if (!child) return Promise.resolve();
    return stoppedChild ??= (async () => {
      if (child.exitCode !== null) return;
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, shutdownTimeoutMs);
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
      if (stopping) throw new Error(`The ${name} process is closed.`);
      folder = await mkdtemp(join(tmpdir(), prefix));
      await chmod(folder, 0o700);
      if (stopping) throw new Error(`The ${name} process is closed.`);
      socket = join(folder, socketName);
      const env = Object.fromEntries(
        envAllowlist
          .filter((key) => process.env[key] !== undefined)
          .map((key) => [key, process.env[key]]),
      );
      env.TMPDIR = folder;
      const command = buildCommand({ socketPath: socket, folder, env });
      attachExitHook();
      child = spawnWorkerProcess(command, env);
      drains.push(relayStderr(child.stderr));
      void child.exited.then(() => {
        if (!stopping) onExit?.();
      });

      const reader = child.stdout.getReader();
      const deadline = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, startupTimeoutMs);
      const decoder = new TextDecoder();
      let line = "";
      try {
        while (!line.includes("\n")) {
          const item = await reader.read();
          if (item.done) throw new Error(`The ${name} process exited before becoming ready.`);
          line += decoder.decode(item.value, { stream: true });
          if (line.length > MAX_HANDSHAKE_BYTES) {
            throw new Error(`Invalid ${name} startup handshake.`);
          }
        }
        const firstLine = line.slice(0, line.indexOf("\n")).trim();
        if (firstLine !== "READY") {
          throw new Error(`The ${name} process did not become ready.`);
        }
      } finally {
        clearTimeout(deadline);
        try { reader.releaseLock(); } catch {}
      }
      if (stopping) throw new Error(`The ${name} process is closed.`);
      drains.push(drainStream(child.stdout));
      return socket;
    } catch (error) {
      stopping = true;
      detachExitHook();
      await stopChild();
      await Promise.allSettled(drains);
      if (folder) await rm(folder, { recursive: true, force: true });
      throw error;
    }
  })();

  return {
    get started() { return starting !== undefined; },
    get running() { return !stopping && Boolean(child) && child.exitCode === null; },
    get socketPath() { return socket; },
    start,
    close() {
      if (closing) return closing;
      stopping = true;
      return closing = (async () => {
        try {
          detachExitHook();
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
