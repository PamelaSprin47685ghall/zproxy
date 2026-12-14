#!/usr/bin/env bun
// Keep credentials, model routing, and shared OMP account state on the server.
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway/server";
import { coworkFetch } from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { isAnthropicOAuthToken } from "@oh-my-pi/pi-catalog/utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { indexModelsByRequestId, resolveGatewayModel } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";
import { setTransports } from "@oh-my-pi/pi-utils/logger";
import { buildToolIdMap, descriptorFor, normalizeOpenAIRequest, serializeRecipe } from "./contract.mjs";
import { createRawHandoff } from "./remote-handoff.mjs";
import { continueGoogle } from "./remote-google.mjs";
import { legacyResponse, legacyStream } from "./local-codec.mjs";
import { createRemoteFeatures, getWireInfo } from "./remote-features.mjs";
import { createPassthrough } from "./remote-passthrough.mjs";
import { createRemoteGeminiWeb } from "./remote-gemini-web.mjs";
import { ipcResponse } from "./ipc-response.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./error-redact.mjs";
import { sanitizeDirectResponse } from "./router/direct-guard.mjs";
import { buildPublicSummary, encodePublicSummary } from "./router/status-page/public-summary.mjs";
import { createTrace, traceContext, traceHeaders, traceStream, traceUrl } from "./trace.mjs";
import activateAgyFix from "./agy-fix/src/main.mjs";

const PATHS = new Set(["/v1/chat/completions", "/v1/completions"]);
const HEADER_NAMES = ["content-type", "cache-control", "retry-after", "x-zproxy-decode"];
const CONFIG_KEYS = new Set(["version", "authDatabase", "modelsFile", "modelCache", "aliases", "providerOrder",
  "disabledProviders", "discovery", "refreshMs", "headerTimeoutMs", "idleTimeoutMs", "maxRequestBytes",
  "accountPolicies", "defaultReservePct", "shimsConfig", "passthroughProviders", "textDialectProviders",
  "geminiWeb"]);
const utf8 = new TextEncoder();

function remoteErrorResponse(error, fallbackMessage, fallbackStatus = 502) {
  const text = `${error?.message ?? ""} ${error?.code ?? ""}`;
  const timedOut = /\btimed? ?out\b|\btimeout\b|\bstalled?\b|deadline exceeded/i.test(text);
  const overflow = /context_length_exceeded|context window|context length|too many tokens/i.test(text);
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : timedOut ? 504
      : overflow ? 400
        : fallbackStatus;
  const raw = typeof error?.detail === "string" && error.detail ? error.detail
    : error instanceof Error && error.message ? error.message
    : typeof error === "string" ? error : "";
  const detail = raw ? extractErrorText(raw, MAX_ERROR_DETAIL_CHARS) : "";
  const message = detail || fallbackMessage;
  const type = status === 504 ? "upstream_timeout" : status < 500 ? "invalid_request_error" : "upstream_error";
  process.stderr.write(`zproxy-omp remote error status=${status}: ${JSON.stringify(message)}\n`);
  return Response.json({ error: { type, message, ...(detail ? { detail } : {}) } }, { status });
}

function applyMistralRequestOptions({ model, options, parsed }) {
  if (model.provider !== "mistral" || model.api !== "openai-completions") return;
  if (model.baseUrl.replace(/\/+$/, "") !== "https://api.mistral.ai/v1") return;
  // Mistral supplies final SSE usage without the OpenAI stream_options extension.
  const previous = options.onPayload;
  options.onPayload = async (payload, selected) => {
    const outgoing = await previous?.(payload, selected) ?? payload;
    delete outgoing.stream_options;
    // The OpenAI serializer omits metadata; Mistral uses it for request attribution.
    outgoing.metadata = parsed.options.metadata ?? { call_source: "vibe_code", call_type: "main_call" };
    if (outgoing.tools?.length && outgoing.parallel_tool_calls === undefined) outgoing.parallel_tool_calls = true;
    return outgoing;
  };
  const headers = new Headers(options.headers);
  // Vibe v3.1.3 sets this header explicitly instead of using the SDK default.
  if (!headers.has("user-agent") && !new Headers(model.headers).has("user-agent")) {
    headers.set("user-agent", "mistral-client-python/Mistral-Vibe/3.1.3");
  }
  options.headers = Object.fromEntries(headers);
}

function normalizeMuseCodeModel(model) {
  // Muse Code models drop tool arguments frequently (~75%) under single-underscore
  // tool names like `_bash`/`_read`, while Muse Code's native `mcp__<server>__<tool>`
  // prefix avoids client attestation 403s and keeps tool arguments intact.
  if (model?.provider !== "muse-code" || (model.compat?.toolNamePrefix && model.compat.toolNamePrefix !== "_")) return model;
  return { ...model, compat: { ...model.compat, toolNamePrefix: "mcp__omp__" } };
}

function plain(value, max, label) {
  if (typeof value !== "string" || value.length === 0 || utf8.encode(value).length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

export function validateConfig(value, base = process.cwd()) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1) throw new Error("Invalid OMP server configuration version.");
  for (const key of Object.keys(value)) if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown OMP configuration field: ${key}`);
  const config = { ...value };
  for (const key of ["authDatabase", "modelsFile", "modelCache", "shimsConfig"]) {
    if (config[key] !== undefined) config[key] = resolve(base, plain(config[key], 4096, key));
  }
  if (!config.authDatabase) throw new Error("authDatabase is required on the server.");
  config.modelsFile ??= resolve(dirname(config.authDatabase), "models.yml");
  config.modelCache ??= resolve(dirname(config.authDatabase), "models.db");
  config.aliases ??= {};
  if (!config.aliases || typeof config.aliases !== "object" || Array.isArray(config.aliases) || Object.keys(config.aliases).length > 4096) throw new Error("Invalid model aliases.");
  for (const [alias, model] of Object.entries(config.aliases)) { plain(alias, 128, "model alias"); plain(model, 512, "model target"); }
  for (const key of ["providerOrder", "disabledProviders", "passthroughProviders", "textDialectProviders"]) {
    config[key] ??= [];
    if (!Array.isArray(config[key]) || config[key].length > 512) throw new Error(`Invalid ${key}.`);
    for (const provider of config[key]) plain(provider, 128, key);
  }
  config.discovery ??= "online-if-uncached";
  if (!["offline", "online", "online-if-uncached"].includes(config.discovery)) throw new Error("Invalid discovery mode.");
  for (const [key, fallback, min, max] of [
    ["refreshMs", 300000, 1000, 3600000], ["headerTimeoutMs", 120000, 100, 1800000],
    ["idleTimeoutMs", 120000, 100, 1800000], ["maxRequestBytes", 16777216, 1024, 67108864],
  ]) {
    config[key] ??= fallback;
    if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error(`Invalid ${key}.`);
  }
  if (config.defaultReservePct !== undefined && (!Number.isFinite(config.defaultReservePct) || config.defaultReservePct < 0 || config.defaultReservePct > 100)) throw new Error("Invalid defaultReservePct.");
  if (config.geminiWeb !== undefined && typeof config.geminiWeb !== "boolean") {
    if (!config.geminiWeb || typeof config.geminiWeb !== "object" || Array.isArray(config.geminiWeb)) {
      throw new Error("Invalid geminiWeb configuration.");
    }
    const gw = { ...config.geminiWeb };
    for (const key of Object.keys(gw)) {
      if (!["enabled", "proxy", "binary", "continueSession", "sessionTtlMs", "saveHistory",
        "concurrency", "headerTimeoutMs", "idleTimeoutMs"].includes(key)) {
        throw new Error(`Unknown geminiWeb configuration field: ${key}`);
      }
    }
    if (gw.enabled !== undefined && typeof gw.enabled !== "boolean") throw new Error("Invalid geminiWeb.enabled.");
    if (gw.continueSession !== undefined && typeof gw.continueSession !== "boolean") throw new Error("Invalid geminiWeb.continueSession.");
    if (gw.saveHistory !== undefined && typeof gw.saveHistory !== "boolean") throw new Error("Invalid geminiWeb.saveHistory.");
    if (gw.sessionTtlMs !== undefined && (!Number.isInteger(gw.sessionTtlMs) || gw.sessionTtlMs < 60000 || gw.sessionTtlMs > 86400000)) {
      throw new Error("Invalid geminiWeb.sessionTtlMs.");
    }
    // Concurrency is per account: 0 means unlimited concurrency (no slot gating).
    if (gw.concurrency !== undefined && (!Number.isInteger(gw.concurrency) || gw.concurrency < 0)) {
      throw new Error("Invalid geminiWeb.concurrency.");
    }
    for (const key of ["headerTimeoutMs", "idleTimeoutMs"]) {
      if (gw[key] !== undefined && (!Number.isInteger(gw[key]) || gw[key] < 1000 || gw[key] > 1800000)) {
        throw new Error(`Invalid geminiWeb.${key}.`);
      }
    }
    if (gw.proxy !== undefined && gw.proxy !== "") plain(gw.proxy, 1024, "geminiWeb.proxy");
    if (gw.binary !== undefined) gw.binary = resolve(base, plain(gw.binary, 4096, "geminiWeb.binary"));
    config.geminiWeb = gw;
  }
  return config;
}

async function readBody(request, limit) {
  if (!request.body) throw new Error("A JSON request body is required.");
  const reader = request.body.getReader();
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw new Error("The request body exceeds its limit.");
      parts.push(next.value);
    }
  } catch (error) { await reader.cancel(error); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

// Only the private F# bridge can supply this identity. No caller UUID or account token is accepted here.
export function userScope(headers) {
  const id = headers.get("x-zproxy-user-id");
  if (!id || !/^[a-f0-9]{32,64}$/.test(id)) throw new Error("An authenticated user identity is required.");
  const encoded = headers.get("x-zproxy-user-nickname") ?? "";
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(encoded)) throw new Error("Invalid authenticated user nickname.");
  const nickname = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64url"));
  plain(nickname, 256, "authenticated user nickname");
  return {
    name: id, nickname, limitsModels: false,
    allows: () => true,
    credentialSessionId(provider, sessionId) {
      return createHash("sha256").update(JSON.stringify(["zproxy-omp-session-v1", id, provider, sessionId])).digest("hex");
    },
    retain: () => () => {},
  };
}

// Keep the private response header allowlist while forcing chunked IPC output.
export function chunkedResponse(response) {
  return ipcResponse(response, HEADER_NAMES);
}

export async function createRemoteGateway(input, { fetch: testFetch, routingFactory, geminiWebWorker, enableAgyDiskGc = false } = {}) {
  const config = validateConfig(input);
  await activateAgyFix(undefined, enableAgyDiskGc ? { conversationMaxAgeMs: 24 * 3600_000 } : undefined);
  let storage;
  let timer;
  let gateway;
  let routing;
  let features;
  let geminiWeb;
  let closing;
  const active = new Set();
  try {
    await mkdir(dirname(config.authDatabase), { recursive: true, mode: 0o700 });
    storage = await AuthStorage.create(config.authDatabase, {
      accountPolicies: config.accountPolicies, defaultReservePct: config.defaultReservePct,
    });
    await chmod(config.authDatabase, 0o600);
    await storage.credentials.reload();
    const registry = new ModelRegistry(storage, config.modelsFile, { cacheDbPath: config.modelCache, fetch: testFetch });
    if (registry.getError()) throw new Error("The server models file is invalid.");
    features = await createRemoteFeatures({ config, storage, registry, fetch: testFetch });
    let index;
    const resolveModel = (id, options) => resolveGatewayModel(Object.hasOwn(config.aliases, id) ? config.aliases[id] : id, index, options);
    geminiWeb = createRemoteGeminiWeb({
      config, storage, registry, resolveModel,
      observeTurn: model => routing?.observeTurn?.(model) ?? {},
      worker: geminiWebWorker,
    });
    const disabled = new Set(config.disabledProviders);
    let refreshing;
    const refresh = () => refreshing ??= (async () => {
      await storage.credentials.poll();
      await features.refresh();
      await geminiWeb.refresh();
      await registry.refresh(config.discovery);
      if (registry.getError()) throw new Error("The server models file is invalid.");
      const models = registry.getAll("chat").filter(model => !disabled.has(model.provider)).map(normalizeMuseCodeModel);
      index = indexModelsByRequestId(models, new Set(models.map(model => model.provider)), config.providerOrder);
    })().finally(() => { refreshing = undefined; });
    await refresh();
    const chooseFetch = model => model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : fetch;
    const handoff = createRawHandoff({
      descriptorFor, serializeRecipe, chooseFetch,
      isOAuth: (model, headers) => model.api === "anthropic-messages"
        && isAnthropicOAuthToken((headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")),
      wrapRaw: continueGoogle, wireInfo: getWireInfo,
      observeTurn: model => routing?.observeTurn?.(model) ?? {},
      priceUsage: (model, usage) => { usage.cost = calculateCost(model, usage); },
      headerTimeoutMs: config.headerTimeoutMs, idleTimeoutMs: config.idleTimeoutMs,
    });
    gateway = createAuthGatewayRouter({
      storage, resolveModel,
      listModels: () => index.models,
      excludeProviders: disabled,
      fetch: testFetch,
      rawResponseHandoff(turn) {
        applyMistralRequestOptions(turn);
        const base = turn.options.fetch ?? chooseFetch(turn.model);
        const custom = features.usesCustomTransport(turn.model);
        turn.options.fetch = async (input, init) => {
          const trace = custom ? traceContext.getStore() : null;
          if (trace) trace.write("upstream_request", { url: traceUrl(input), method: init?.method ?? "GET", headers: traceHeaders(init?.headers), body: init?.body });
          const response = await features.fetch(input, init, base);
          if (!trace) return response;
          trace.write("upstream_response_head", { status: response.status, statusText: response.statusText, headers: traceHeaders(response.headers) });
          return response.body ? new Response(traceStream(response.body, trace, "upstream_raw_chunk"), { status: response.status, statusText: response.statusText, headers: response.headers }) : response;
        };
        if (custom) {
          const trace = traceContext.getStore();
          trace?.write("resolved_route", { model: turn.parsed.modelId, provider: turn.model.provider, api: turn.model.api, upstreamModel: turn.model.id, rawHandoffEligible: false });
          return undefined;
        }
        return handoff(turn);
      },
    });
    const passthrough = createPassthrough({ config, storage, registry, resolveModel, fetch: testFetch,
      observeTurn: model => routing?.observeTurn?.(model) ?? {}, usesCustomTransport: model => features.usesCustomTransport(model) });
    const dispatch = (request, peer, scope) => features.dispatch(request, peer, scope,
      async (request, peer, scope) => await geminiWeb.handle(request, scope) ?? await passthrough(request, scope) ?? gateway.route(request, peer, scope));
    if (routingFactory) routing = await routingFactory({ config, storage, registry, dispatch, resolveModel });
    else if (config.shimsConfig) {
      const { createRemoteRouting } = await import("./remote-routing.mjs");
      routing = await createRemoteRouting({ config, storage, registry, dispatch, resolveModel });
    }
    timer = setInterval(() => { refresh().catch(() => process.stderr.write("OMP catalog refresh failed; the prior catalog remains active.\n")); }, config.refreshMs);
    timer.unref();
    return {
      registry, storage,
      /// The public routing summary: one bounded, whitelisted document. It
      /// never contains an account id, unitRef, provider, model name, or the
      /// worker host. A disabled router or a read failure is reported as such,
      /// never as zeros.
      statusSummary(limit = 65536) {
        try {
          return encodePublicSummary(buildPublicSummary(routing?.router?.statusView?.() ?? null), limit)
        } catch {
          return encodePublicSummary(buildPublicSummary(null, { reason: "路由统计读取失败" }), limit)
        }
      },
      /// The full snapshot for the admin panel: per-route strategy graphs,
      /// per-model channels, and per-account units. It lives here because
      /// only this closure holds `routing`; the public `/status` projection
      /// above stays the only document that can reach a shared report.
      statusSnapshot() {
        try {
          const view = routing?.router?.statusView?.();
          if (!view) return JSON.stringify({ available: false, reason: "路由统计未启用" });
          // The bridge reads `available` as the "this is a snapshot, not an
          // error page" marker. The snapshot itself has no such field, so it
          // is added here instead of teaching the bridge a second shape.
          return JSON.stringify({ ...view, available: true });
        } catch {
          return JSON.stringify({ available: false, reason: "路由统计读取失败" });
        }
      },
      async handle(request) {
        const url = new URL(request.url);
        if (request.method !== "POST" || url.search || !PATHS.has(url.pathname)) return Response.json({ error: "Unknown completion route." }, { status: 404 });
        let scope;
        let body;
        let original;
        let trace;
        try { scope = userScope(request.headers); }
        catch { return Response.json({ error: "Authenticated IPC identity required." }, { status: 401 }); }
        trace = createTrace("remote");
        try {
          original = await readBody(request, config.maxRequestBytes);
          trace?.write("incoming_request", { requestId: trace.requestId, path: url.pathname, headers: traceHeaders(request.headers), body: original });
          scope.completionPath = url.pathname;
          scope.toolIds = buildToolIdMap(original);
          body = normalizeOpenAIRequest(url.pathname, original);
        }
        catch (error) { trace?.write("summary", { error: error.message, traceFile: trace.path }); trace?.close(); return Response.json({ error: { message: error.message } }, { status: 400 }); }
        const controller = new AbortController();
        active.add(controller);
        const onAbort = () => controller.abort(request.signal.reason);
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
        const headers = new Headers({ "content-type": "application/json", "x-omp-install-id": scope.name, "x-omp-app": "zproxy" });
        for (const name of ["x-prompt-cache-key", "x-session-id", "session_id", "conversation_id"]) {
          if (request.headers.has(name)) headers.set(name, request.headers.get(name));
        }
        const normalized = new Request("http://zproxy-omp/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
        let result;
        try {
          result = await (trace ? traceContext.run(trace, () => (routing?.dispatch ?? dispatch)(normalized, "private-unix", scope)) : (routing?.dispatch ?? dispatch)(normalized, "private-unix", scope));
          // Without the routing layer this is the first boundary a provider
          // answer crosses. Never let an account-status reply reach the caller.
          if (!routing) result = await sanitizeDirectResponse(result);
        }
        catch (error) { if (trace) { trace.upstreamError ??= { name: error.name, message: error.message, stack: error.stack }; trace.write("upstream_error", { error: trace.upstreamError }); } result = remoteErrorResponse(error, "OMP request failed.", 502); }
        const release = () => { const summary = { requestId: trace?.requestId, traceFile: trace?.path, durationMs: trace ? Date.now() - trace.startedAt : 0, droppedCount: trace?.droppedCount ?? 0, status: result.status, upstreamError: trace?.upstreamError ?? null }; trace?.write("summary", summary); if (trace) process.stderr.write(`zproxy-omp remote-trace ${JSON.stringify(summary)}\n`); trace?.close(); active.delete(controller); request.signal.removeEventListener("abort", onAbort); };
        if (url.pathname === "/v1/completions" && result.ok && result.headers.get("x-zproxy-decode") !== "1") {
          try {
            const converted = /text\/event-stream/i.test(result.headers.get("content-type") ?? "")
              ? legacyStream(result.body)
              : JSON.stringify(legacyResponse(await readBody(result, 134217728)));
            result = new Response(converted, { status: result.status, headers: result.headers });
          } catch (error) {
            release();
            return remoteErrorResponse(error, "The remote fallback could not encode this completion.", 502);
          }
        }
        if (!result.body) { release(); return result; }
        const reader = traceStream(result.body, result.headers.get("x-zproxy-decode") === "1" ? null : trace, "remote_fallback_chunk").getReader();
        return new Response(new ReadableStream({
          async pull(target) {
            try {
              const item = await reader.read();
              if (item.done) { reader.releaseLock(); release(); target.close(); }
              else target.enqueue(item.value);
            } catch (error) { try { reader.releaseLock(); } catch {} release(); target.error(error); }
          },
          async cancel(reason) {
            controller.abort(reason);
            try { await reader.cancel(reason); } finally { reader.releaseLock(); release(); }
          },
        }), { status: result.status, headers: result.headers });
      },
      close() {
        return closing ??= (async () => {
          clearInterval(timer);
          for (const controller of active) controller.abort(new DOMException("The gateway stopped.", "AbortError"));
          active.clear();
          await routing?.close?.();
          await geminiWeb?.close?.();
          gateway.close();
          await features.close();
          storage.close();
        })();
      },
    };
  } catch (error) {
    clearInterval(timer);
    await routing?.close?.();
    await geminiWeb?.close?.();
    gateway?.close();
    await features?.close();
    storage?.close();
    throw error;
  }
}

async function main() {
  if (process.env.OMP_LOG_FILE !== "1") {
    setTransports({ console: false, file: false });
  }
  // Antigravity CLI (agy) system-prompt demotion, >150 KB zero-garbage chunked
  // ingestion, stateless Tier 1A/1B recovery, and session concurrency isolation
  // are installed in-process by `activateAgyFix()` inside `createRemoteGateway`
  // — replacing the legacy external `bin/agy-shim` subprocess (which caused
  // orphaned `agy` grandchildren on SIGKILL). An explicit PI_AGY_PATH pointing
  // at a custom real binary is still respected; legacy `agy-shim` paths are
  // bypassed automatically.
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--socket" || args[2] !== "--config" || !isAbsolute(args[1])) throw new Error("Usage: bun remote.mjs --socket ABSOLUTE_PATH --config CONFIG_PATH");
  const socket = args[1];
  const configPath = resolve(args[3]);
  const text = await readFile(configPath, "utf8");
  if (utf8.encode(text).length > 1048576) throw new Error("The OMP server configuration exceeds its limit.");
  const config = validateConfig(JSON.parse(text), dirname(configPath));
  const app = await createRemoteGateway(config, { enableAgyDiskGc: true });
  let stopping = false;
  let server;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.stop(true);
    await app.close();
    try { await unlink(socket); } catch {}
    process.exit(0);
  };
  try {
    server = Bun.serve({
      unix: socket, idleTimeout: 0, maxRequestBodySize: config.maxRequestBytes,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/health" && request.method === "GET") return chunkedResponse(Response.json({ ready: !stopping }));
        // Read-only aggregate routing statistics for the private F# bridge.
        // A completion caller cannot reach it: the head method must be a
        // bodyless read, the exact path is required, and any query is refused.
        // Both GET and POST are accepted because the bridge owns the framing
        // and the reply is identical: a bodyless read has no method-dependent
        // behaviour, so a method change on either side cannot strand the panel.
        if (url.pathname === "/status" && (request.method === "GET" || request.method === "POST")) {
          if (url.search) return chunkedResponse(Response.json({ error: "Unknown status route." }, { status: 404 }));
          if (Number(request.headers.get("content-length") ?? "0") > 0) {
            return chunkedResponse(Response.json({ error: "Unknown status route." }, { status: 404 }));
          }
          return chunkedResponse(new Response(app.statusSummary(), {
            status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }));
        }
        // The full operational snapshot, for the admin panel only. The public
        // `/status` above is a whitelisted aggregate; this route keeps every
        // per-route, per-model, and per-account row. It is safe on this path
        // because the socket is 0600 and owned by the server account, and the
        // F# side serves the reply only behind an authenticated admin session.
        if (url.pathname === "/admin-status" && (request.method === "GET" || request.method === "POST")) {
          if (url.search) return chunkedResponse(Response.json({ error: "Unknown status route." }, { status: 404 }));
          if (Number(request.headers.get("content-length") ?? "0") > 0) {
            return chunkedResponse(Response.json({ error: "Unknown status route." }, { status: 404 }));
          }
          // `routing` is bound inside createRemoteGateway, not here, so the
          // snapshot has to come from the app object that closes over it.
          const text = app.statusSnapshot();
          return chunkedResponse(new Response(text, {
            status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }));
        }
        if (url.pathname === "/shutdown" && request.method === "POST") {
          setTimeout(() => { void stop(); }, 25);
          return chunkedResponse(Response.json({ stopping: true }));
        }
        return chunkedResponse(await app.handle(request));
      },
      error(err) { return chunkedResponse(remoteErrorResponse(err, "OMP request failed.", 502)); },
    });
    await chmod(socket, 0o600);
    process.on("SIGTERM", () => { void stop(); });
    process.on("SIGINT", () => { void stop(); });
    process.stdout.write("READY\n");
  } catch (error) { await app.close(); throw error; }
}

if (import.meta.main) {
  main().catch(error => {
    const detail = extractErrorText(error instanceof Error ? error.message : String(error ?? ""), 256);
    process.stderr.write(`The OMP server could not start. Check its private configuration and pinned bundle.${detail ? ` (${detail})` : ""}\n`);
    process.exit(1);
  });
}
