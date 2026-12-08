#!/usr/bin/env bun
// The local worker has no account store, upstream URL, or network fetch path.
import { chmod, lstat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { decodeUpstream, errorResponse, finishBody, jsonResponse } from "./local-codec.mjs";
import { parseRecipe } from "./contract.mjs";
import { createAgWorker } from "./ag-worker.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./error-redact.mjs";
import { ipcResponse } from "./ipc-response.mjs";
import { createForgeWorker } from "./forge-worker.mjs";
import { request as unixRequest } from "node:http";
import { createTrace } from "./trace.mjs";

const MAX_ENVELOPE = 65536;
const MAX_REQUEST = 64 * 1024 * 1024;
const MAX_ACTIVE = 4;
const MAX_WAITING = 256;
const utf8 = new TextDecoder("utf-8", { fatal: true });

class InputReader {
  constructor(body) {
    if (!body) throw new Error("The decoder request has no body.");
    this.reader = body.getReader();
    this.pending = new Uint8Array();
  }

  async take(size) {
    const result = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      if (this.pending.length === 0) {
        const next = await this.reader.read();
        if (next.done) throw new Error("The decoder request ended before its envelope.");
        this.pending = next.value;
      }
      const count = Math.min(size - offset, this.pending.length);
      result.set(this.pending.subarray(0, count), offset);
      offset += count;
      this.pending = this.pending.subarray(count);
    }
    return result;
  }

  remainder() {
    let closed = false;
    return new ReadableStream({
      pull: async output => {
        if (closed) return;
        if (this.pending.length !== 0) {
          output.enqueue(this.pending);
          this.pending = new Uint8Array();
          return;
        }
        const next = await this.reader.read();
        if (closed) return;
        if (next.done) { closed = true; this.reader.releaseLock(); output.close(); }
        else output.enqueue(next.value);
      },
      cancel: async reason => {
        if (closed) return;
        closed = true;
        try { await this.reader.cancel(reason); } finally { this.reader.releaseLock(); }
      },
    });
  }

  cancel(reason) { return this.reader.cancel(reason).catch(() => {}); }
}

export async function readDecodeRequest(request) {
  const input = new InputReader(request.body);
  try {
    const lengthBytes = await input.take(4);
    const length = new DataView(lengthBytes.buffer, lengthBytes.byteOffset, 4).getUint32(0);
    if (length === 0 || length > MAX_ENVELOPE) throw new Error("Invalid decoder envelope size.");
    const envelope = JSON.parse(utf8.decode(await input.take(length)));
    if (envelope.version !== 1 || !Number.isInteger(envelope.requestBytes) || envelope.requestBytes <= 0 || envelope.requestBytes > MAX_REQUEST) {
      throw new Error("Invalid decoder request length or version.");
    }
    if (envelope.path !== "/v1/chat/completions" && envelope.path !== "/v1/completions") throw new Error("Invalid decoder route.");
    if (envelope.metadata?.decoder !== "omp-response" || envelope.metadata?.version !== 1 || typeof envelope.metadata.recipe !== "string") throw new Error("Invalid decoder metadata.");
    if (!Number.isInteger(envelope.status) || envelope.status < 200 || envelope.status >= 300) throw new Error("Invalid upstream status.");
    if (!Array.isArray(envelope.headers) || envelope.headers.length > 32 || envelope.headers.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(value => typeof value !== "string" || /[\r\n\0]/u.test(value)))) throw new Error("Invalid upstream headers.");
    const original = JSON.parse(utf8.decode(await input.take(envelope.requestBytes)));
    return { path: envelope.path, request: original, recipe: envelope.metadata.recipe, metadata: envelope.metadata,
      status: envelope.status, headers: envelope.headers, body: input.remainder(), signal: request.signal };
  } catch (error) {
    await input.cancel(error);
    throw error;
  }
}

export async function startLocal(socket, { reasoningOrder = false, onShutdown, agWorker, maxActive = MAX_ACTIVE, maxWaiting = MAX_WAITING } = {}) {
  socket = resolve(socket);
  try {
    const existing = await lstat(socket);
    if (!existing.isSocket()) throw new Error("The local socket path is not a socket.");
    await unlink(socket);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  let active = 0;
  const waiters = [];
  const wake = () => {
    while (active < maxActive && waiters.length > 0) waiters.shift()();
  };
  const acquire = signal => {
    if (active < maxActive && waiters.length === 0) {
      active++;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        active--;
        wake();
      });
    }
    if (waiters.length >= maxWaiting) {
      return Promise.reject(Object.assign(new Error("The local OMP parser is busy."), { status: 503 }));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active--;
        wake();
      };
      const ready = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        active++;
        resolve(release);
      };
      const cancel = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", cancel);
        const index = waiters.indexOf(ready);
        if (index >= 0) waiters.splice(index, 1);
        reject(signal.reason ?? new Error("The local OMP parser wait was cancelled."));
      };
      waiters.push(ready);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
  };
  let stopping = false;
  const ag = agWorker ?? createAgWorker({ onExit: () => { void stop(true); } });
  const forge = createForgeWorker();
  const stop = async failed => {
    if (stopping) return;
    stopping = true;
    server.stop(true);
    await Promise.all([ag.close(), forge.close()]);
    onShutdown?.(failed === true);
  };
  const handle = async request => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return jsonResponse({ ok: true, decoder: "omp-response", version: 1 });
    if (request.method === "POST" && path === "/shutdown") {
      setTimeout(() => { void stop(false); }, 10).unref();
      return jsonResponse({ ok: true });
    }
    if (request.method === "POST" && path === "/forge") {
      if (stopping) return errorResponse("The local codec is stopping.", 503);
      let trace;
      try {
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > 16 * 1024 * 1024) return errorResponse("Forge request exceeds limit.", 413);
        let body;
        try { body = JSON.parse(utf8.decode(bytes)); }
        catch { return errorResponse("Invalid Forge JSON.", 400); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return errorResponse("Invalid Forge request body.", 400);
        const callback = request.headers.get("x-zproxy-forge-socket");
        const correlation = request.headers.get("x-zproxy-forge-id");
        if (!callback || !correlation) return errorResponse("Missing Forge callback.", 400);
        trace = createTrace("local-forge");
        let failure;
        const infer = (attempt, { signal }) => new Promise((resolve, reject) => {
          const outbound = unixRequest({ socketPath: callback, path: "/" + correlation, method: "POST", headers: { "content-type": "application/json" }, signal }, response => {
            const chunks = []; let length = 0;
            response.on("data", chunk => { length += chunk.length; if (length > 16 * 1024 * 1024) outbound.destroy(new Error("Forge response exceeds limit.")); else chunks.push(chunk); });
            response.on("error", reject);
            response.on("end", () => {
              const data = Buffer.concat(chunks);
              if (response.statusCode < 200 || response.statusCode >= 300) {
                failure = { status: response.statusCode, body: data, contentType: response.headers["content-type"] || "application/json" };
                reject(new Error("Upstream request failed."));
              } else {
                try { resolve(JSON.parse(data.toString("utf8"))); } catch (error) { reject(error); }
              }
            });
          });
          outbound.on("error", reject);
          outbound.end(JSON.stringify(attempt));
        });
        let result;
        try {
          result = await forge.runForge({ request: body, infer, signal: request.signal,
            options: { maxRetries: 3, maxToolErrors: 2, reasoningReplay: "full", injectRespondTool: true, reasoningOutput: "reasoning_content" } });
        } catch (error) {
          if (failure) return new Response(failure.body, { status: failure.status, headers: { "content-type": failure.contentType } });
          throw error;
        }
        trace?.write("summary", { ...result.meta, traceFile: trace.path });
        if (body.stream) return new Response(result.response.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
        return jsonResponse(result.response);
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : "Forge failed.", 502);
      } finally { trace?.close(); }
    }
    if (request.method === "POST" && path === "/request") {
      if (stopping) return errorResponse("The local codec is stopping.", 503);
      if (!ag.started) return new Response(request.body, { headers: { "content-type": "application/json" } });
      try { return await ag.augment(request.body, request.signal); }
      catch (error) {
        const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
        const raw = typeof error?.detail === "string" && error.detail ? error.detail
          : error instanceof Error && error.message ? error.message : "";
        const detail = raw ? extractErrorText(raw, MAX_ERROR_DETAIL_CHARS) : undefined;
        const message = detail || "The Antigravity request context could not be restored.";
        process.stderr.write(`zproxy-omp local /request error status=${status}: ${JSON.stringify(message)}\n`);
        return errorResponse(message, status, detail);
      }
    }
    if (request.method !== "POST" || path !== "/decode") return errorResponse("Unknown local decoder route.", 404);
    if (stopping) return errorResponse("The local OMP parser is stopping.", 503);
    let release = () => {};
    let decode;
    try {
      decode = await readDecodeRequest(request);
      const isAg = parseRecipe(decode.recipe).api === "antigravity2api";
      if (!isAg) release = await acquire(decode.signal);
      const response = isAg ? await ag.decode(decode, reasoningOrder) : await decodeUpstream({ ...decode, reasoningOrder });
      return new Response(finishBody(response.body, release), { status: response.status, headers: response.headers });
    } catch (error) {
      release();
      await decode?.body.cancel(error).catch(() => {});
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
      const raw = typeof error?.detail === "string" && error.detail ? error.detail
        : error instanceof Error && error.message ? error.message : "";
      const detail = raw ? extractErrorText(raw, MAX_ERROR_DETAIL_CHARS) : undefined;
      const message = detail || "The response could not be decoded.";
      return errorResponse(message, status, detail);
    }
  };
  const server = Bun.serve({
    unix: socket, idleTimeout: 0, maxRequestBodySize: MAX_REQUEST + MAX_ENVELOPE + 128 * 1024 * 1024 + 4,
    fetch: async request => ipcResponse(await handle(request)),
  });
  await chmod(socket, 0o600);
  return { stop() { void stop(false); }, close: () => stop(false) };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length < 2 || args[0] !== "--socket" || args.some((value, index) => index > 1 && value !== "--reasoning-order")) {
    throw new Error("Usage: bun local.mjs --socket PATH [--reasoning-order]");
  }
  // Fail closed if a future OMP adapter bypasses the explicit one-response hook.
  globalThis.fetch = async () => { throw new Error("Network fetch is disabled in the local OMP worker."); };
  const server = await startLocal(args[1], { reasoningOrder: args.includes("--reasoning-order"), onShutdown: failed => process.exit(failed ? 1 : 0) });
  process.stdout.write("READY\n");
  for (const name of ["SIGTERM", "SIGINT"]) process.on(name, () => { void server.close(); });
}
