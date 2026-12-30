#!/usr/bin/env bun
import { randomInt, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { GEMINI_REMOTE_PROVIDER } from "./gemini-remote-auth.mjs";
import { runGeminiRemoteLogin } from "./gemini-remote-login.mjs";
import { hasGeminiRemoteBinary } from "./gemini-remote-worker.mjs";
import { createBillingLedger, isValidUuid, parseCnyToNano } from "./lib/billing.mjs";
import { renderBillingHtml } from "./lib/billing-ui.mjs";
import { createConcurrencyLimiter } from "./lib/concurrency.mjs";
import { isDecodeResponse, PRIVATE_HEADERS } from "./lib/headers.mjs";
import { unpackDecodeResponse } from "./lib/decode-frame.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { runLoginCli } from "./login.mjs";
import { canOpenOmpBrowser, closeOmpBrowser, openWithOmpBrowser } from "./omp-browser.mjs";
import { createRemoteGeminiRemote } from "./remote-gemini-remote.mjs";
import { createHndRuntime } from "./lib/hnd.mjs";
import { serveFetch } from "./lib/serve.mjs";
import { maybeRelaunchInTerminal } from "./terminal-launch.mjs";
import { resolveWorkerBinary } from "./worker-path.mjs";

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 47832;
const DEFAULT_MODEL = "gemini-helium";
const AUTH_DB_PATH = process.env.ZPROXY_AUTH_DB || join(homedir(), ".omp", "agent", "agent.db");
const ROBIN_BASE = "https://robinfrontend-pa.googleapis.com";
const HTTP_SCHEME = "http://";
const HND_MODE = process.env.ZLITE_HND_MODE === "1" || process.env.ZLITE_MODE === "hnd";

function ts() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
const logInfo = (m) => console.log("[" + ts() + "] [zlite] " + m);
const logWarn = (m) => console.warn("[" + ts() + "] [zlite] WARN: " + m);
const logError = (m) => console.error("[" + ts() + "] [zlite] ERROR: " + m);

function printHelp() {
  console.log([
    "zlite - Minimal local Gemini Mac Hermes Auto proxy",
    "",
    "Usage:",
    "  zlite [serve] [options]    Start local OpenAI-compatible HTTP server (default)",
    "  zlite login [options]      Run interactive Google OAuth PKCE browser login",
    "  zlite --help               Show this help",
    "",
    "Server options:",
    "  -H, --host <host>          Bind address (default: 0.0.0.0, env: ZLITE_HOST)",
    "  -p, --port <port>          Listen port (default: 47832, env: ZLITE_PORT)",
    "      --api-key <key>        API key (default: random 8-digit key, env: ZLITE_API_KEY)",
    "      --no-auth              Disable API key authentication",
    "      --no-browser           Do not auto-open browser login when unauthenticated",
    "      --no-terminal          Do not auto-open a system terminal when launched without a TTY",
    "",
    "Env vars:",
    "  ZPROXY_GEMINI_REMOTE_BIN   Override zproxy-gemini-remote worker binary path",
    "  ZPROXY_AUTH_DB             Override auth SQLite DB path",
    "  ZLITE_AUTO_LOGIN=0         Disable automatic browser login on startup",
    "  ZLITE_NO_TERMINAL=1        Disable automatic terminal relaunch",
    "  HTTPS_PROXY / HTTP_PROXY   Optional outbound proxy for Google APIs",
  ].join("\n"));
}

const generateApiKey = () => String(randomInt(10_000_000, 100_000_000));
function safeKeyEqual(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  const a = Buffer.from(expected, "utf8"), b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
function extractRequestApiKey(req) {
  const auth = req.headers.get("authorization") || "";
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return (req.headers.get("x-api-key") || "").trim();
}

function parseServerArgs(argv, { hndMode = false } = {}) {
  let host = process.env.ZLITE_HOST || DEFAULT_HOST;
  let port = Number(process.env.ZLITE_PORT || String(DEFAULT_PORT));
  let apiKey = process.env.ZLITE_API_KEY ? String(process.env.ZLITE_API_KEY).trim() : "";
  let noAuth = false, noBrowser = process.env.ZLITE_AUTO_LOGIN === "0";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--host" || arg === "-H") && argv[i + 1]) host = argv[++i];
    else if ((arg === "--port" || arg === "-p") && argv[i + 1]) port = Number(argv[++i]);
    else if (arg.startsWith("--host=")) host = arg.slice(7);
    else if (arg.startsWith("--port=")) port = Number(arg.slice(7));
    else if (arg === "--api-key" && argv[i + 1]) apiKey = String(argv[++i]).trim();
    else if (arg.startsWith("--api-key=")) apiKey = arg.slice(10).trim();
    else if (arg === "--no-auth") noAuth = true;
    else if (arg === "--no-browser") noBrowser = true;
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port: " + port);
  if (hndMode) return { host, port, apiKey: null, noAuth: false, noBrowser };
  if (!noAuth && !apiKey) apiKey = generateApiKey();
  return { host, port, apiKey: noAuth ? null : apiKey, noAuth, noBrowser };
}

function getLanIpv4Addresses() {
  const out = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const info of (Array.isArray(entries) ? entries : [])) {
      if (info && !info.internal && info.family === "IPv4" && !out.includes(info.address)) out.push(info.address);
    }
  }
  return out;
}
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function resolveAutoModel(ref) {
  const id = typeof ref === "string" ? ref.trim() : "";
  if (!id || id === DEFAULT_MODEL) {
    return { id: "gemini-helium", name: "Gemini Helium", provider: "mac-hermes", api: "openai-completions", baseUrl: ROBIN_BASE, reasoning: true, input: ["text", "image"], supportsTools: true, contextWindow: 472000, maxTokens: 64000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  }
  return null;
}
function getModelsPayload() {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: "list",
    data: [
      {
        id: DEFAULT_MODEL,
        object: "model",
        created,
        owned_by: "google-gemini-mac-hermes",
        context_length: 472000,
        context_window: 472000,
        contextWindow: 472000,
        max_output_tokens: 64000,
        max_completion_tokens: 64000,
        maxTokens: 64000,
        reasoning: true,
        supports_reasoning: true,
        supports_reasoning_effort: false,
        top_provider: { context_length: 472000, max_completion_tokens: 64000 },
      },
    ],
  };
}

const rawArgs = process.argv.slice(2), subcmd = rawArgs[0];
if (subcmd === "--help" || subcmd === "-h" || subcmd === "help") { printHelp(); process.exit(0); }
if (subcmd === "login") { await runLoginCli(rawArgs.slice(1)); process.exit(0); }
const serverArgs = subcmd === "serve" ? rawArgs.slice(1) : rawArgs;
if (serverArgs.includes("--help") || serverArgs.includes("-h")) { printHelp(); process.exit(0); }
if (maybeRelaunchInTerminal(rawArgs)) process.exit(0);

const { host, port, apiKey, noAuth, noBrowser } = parseServerArgs(serverArgs, { hndMode: HND_MODE });
const workerBin = await resolveWorkerBinary();
const workerExists = hasGeminiRemoteBinary(workerBin);
let storage = null;
let bridge = null;
let isConfigured = () => false;
if (!HND_MODE) {
  await mkdir(dirname(AUTH_DB_PATH), { recursive: true, mode: 0o700 });
  storage = await AuthStorage.create(AUTH_DB_PATH, {});
  if (existsSync(AUTH_DB_PATH)) await chmod(AUTH_DB_PATH, 0o600).catch(() => {});
  await storage.credentials.reload();

  const registeredModels = [];
  const registry = {
    getAll: () => registeredModels,
    registerProvider: (_id, def) => { if (Array.isArray(def?.models)) registeredModels.push(...def.models); },
    unregisterProvider: () => {},
    getApiKeyWithCredentialForProvider: (provider, sessionId, options) => storage.keys.getWithCredential(provider, sessionId, options),
    resolver: (credentialModel, sessionId) => async ({ lastChance, error, signal, previousKey, serviceTier } = {}) => {
      const baseOpts = { modelId: credentialModel.id, baseUrl: credentialModel.baseUrl, serviceTier, signal };
      if (error !== undefined && lastChance && typeof storage.limits?.rotate === "function") {
        const rotation = await storage.limits.rotate(credentialModel.provider, sessionId, { ...baseOpts, error, apiKey: previousKey });
        if (!rotation?.rotated) return undefined;
        return storage.keys.getWithCredential(credentialModel.provider, sessionId, baseOpts);
      }
      return storage.keys.getWithCredential(credentialModel.provider, sessionId, error !== undefined ? { ...baseOpts, forceRefresh: true } : baseOpts);
    },
  };
  bridge = createRemoteGeminiRemote({ config: { discovery: "offline", geminiRemote: { enabled: workerExists, binary: workerBin, proxy: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "", clientId: process.env.GEMINI_REMOTE_CLIENT_ID || "", clientSecret: process.env.GEMINI_REMOTE_CLIENT_SECRET || "" } }, storage, registry, resolveModel: resolveAutoModel });
  await bridge.refresh();
  isConfigured = () => storage.credentials.list(GEMINI_REMOTE_PROVIDER).some((r) => !r.disabledCause && r.credential?.type === "oauth");
}
const BILLING_LOG_PATH = process.env.ZLITE_BILLING_LOG || join(dirname(AUTH_DB_PATH), "billing-events.jsonl");
const PRICING_TIER = process.env.ZLITE_PRICING_TIER || "deepseek-flash";
const MAX_CONCURRENT = Math.max(1, Number(process.env.ZLITE_MAX_CONCURRENCY || 15) || 15);
const extraRootKeys = HND_MODE || noAuth
  ? []
  : String(process.env.ZLITE_EXTRA_ROOT_KEYS || "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s && !safeKeyEqual(apiKey, s));
const rootKeys = HND_MODE || noAuth ? [] : [apiKey, ...extraRootKeys];
function isRootKey(presented) {
  if (HND_MODE || !presented) return false;
  return rootKeys.some((k) => safeKeyEqual(k, presented));
}
const billing = createBillingLedger({ logPath: BILLING_LOG_PATH, rootUuid: HND_MODE ? null : apiKey, pricingTier: PRICING_TIER });
const limiter = createConcurrencyLimiter(MAX_CONCURRENT);
const hnd = HND_MODE ? await createHndRuntime({ dataDir: process.env.ZLITE_HND_DATA_DIR || dirname(BILLING_LOG_PATH), publicUrl: process.env.ZLITE_PUBLIC_URL || "https://ai.kw92.edu.kg", browserOrigin: process.env.ZLITE_BROWSER_ORIGIN || "https://browser.ai.kw92.edu.kg", workerBin, workerExists, billing, limiter, resolveModel: resolveAutoModel, logInfo, logWarn, logError }) : null;
function checkAdminAuth(req) {
  if (HND_MODE) return jsonResponse({ error: { message: "Use Feishu OAuth admin login on HND0.", type: "authentication_error", code: "hnd_feishu_admin_required" } }, 401);
  if (noAuth) return null;
  const presented = extractRequestApiKey(req);
  if (!isRootKey(presented)) return jsonResponse({ error: { message: "Invalid or missing admin Root UUID.", type: "authentication_error", code: "invalid_api_key" } }, 401);
  return null;
}
function checkApiKeyAuth(req) {
  if (HND_MODE) return { ok: false, response: jsonResponse({ error: { message: "Use HND0 user API key or Feishu OAuth session.", type: "authentication_error", code: "invalid_api_key" } }, 401) };
  if (noAuth) return { ok: true, key: null, isRoot: true };
  const presented = extractRequestApiKey(req);
  if (!presented) return { ok: false, response: jsonResponse({ error: { message: "Invalid or missing API key. Pass Authorization: Bearer <key> or x-api-key header.", type: "authentication_error", code: "invalid_api_key" } }, 401) };
  const isRoot = isRootKey(presented);
  if (isRoot || billing.hasKey(presented)) return { ok: true, key: presented, isRoot };
  return { ok: false, response: jsonResponse({ error: { message: "Invalid or missing API key. Pass Authorization: Bearer <key> or x-api-key header.", type: "authentication_error", code: "invalid_api_key" } }, 401) };
}
function wrapResponseWithLifecycle(res, key, modelName, releaseSlot, startedAt = Date.now()) {
  let released = false;
  const done = () => { if (!released) { released = true; if (releaseSlot) releaseSlot(); } };
  if (!res) { done(); return res; }
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("text/event-stream") && res.body) {
    const decoder = new TextDecoder();
    let buf = "";
    let lastUsage = null;
    let recorded = false;
    const recordOnce = () => {
      if (recorded || !key || res.status !== 200 || !lastUsage) return;
      recorded = true;
      void billing.recordUsage({ uuid: key, model: modelName, usage: lastUsage }).catch((err) => logError("Usage record error: " + (err?.message ?? err)));
    };
    const utf8 = new TextEncoder();
    let textBytes = 0;
    let reasoningBytes = 0;
    let finishReason = "";
    let doneSeen = false;
    let streamLogged = false;
    const byteLen = (value) => (typeof value === "string" && value.length > 0 ? utf8.encode(value).byteLength : 0);
    const logStreamEnd = (aborted, err) => {
      if (streamLogged) return;
      streamLogged = true;
      let errText = "";
      if (err != null) {
        errText = String(err && err.message ? err.message : err).replace(/\s+/g, " ").slice(0, 160);
      }
      logInfo(
        "stream end model=" + modelName +
        " textBytes=" + textBytes +
        " reasoningBytes=" + reasoningBytes +
        " finishReason=" + (finishReason || "-") +
        " doneSeen=" + doneSeen +
        " aborted=" + Boolean(aborted) +
        (errText ? " err=" + JSON.stringify(errText) : "") +
        " durationMs=" + (Date.now() - startedAt)
      );
    };
    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload) return;
      if (payload === "[DONE]") { doneSeen = true; return; }
      try {
        const parsed = JSON.parse(payload);
        if (parsed?.usage && typeof parsed.usage === "object") lastUsage = parsed.usage;
        const choice = parsed?.choices?.[0];
        const delta = choice?.delta;
        if (delta && typeof delta === "object") {
          textBytes += byteLen(delta.content);
          reasoningBytes += byteLen(delta.reasoning_content);
        }
        if (typeof choice?.finish_reason === "string" && choice.finish_reason) finishReason = choice.finish_reason;
      } catch {}
    };
    const ts = new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split(new RegExp(String.fromCharCode(92) + "r?" + String.fromCharCode(92) + "n"));
        buf = lines.pop() || "";
        for (const line of lines) processLine(line);
      },
      flush() {
        buf += decoder.decode();
        if (buf.trim()) processLine(buf);
        recordOnce();
        done();
        logStreamEnd(false, null);
      },
    });
    const stream = res.body.pipeThrough(ts);
    const origCancel = stream.cancel.bind(stream);
    stream.cancel = async (reason) => { recordOnce(); done(); logStreamEnd(true, reason ?? "client canceled"); return origCancel(reason); };
    const reader = stream.getReader();
    const observed = new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            logStreamEnd(false, null);
            controller.close();
            return;
          }
          controller.enqueue(next.value);
        } catch (err) {
          logStreamEnd(false, err);
          controller.error(err);
        }
      },
      async cancel(reason) {
        recordOnce();
        done();
        logStreamEnd(true, reason ?? "client canceled");
        await reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(observed, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  if (key && res.status === 200 && ct.includes("application/json")) {
    const cloned = res.clone();
    void cloned.json().then((data) => { if (data?.usage && typeof data.usage === "object") return billing.recordUsage({ uuid: key, model: modelName, usage: data.usage }); }).catch((err) => logError("Usage record error: " + (err?.message ?? err)));
  }
  done();
  return res;
}

let loginInFlight = false;
const shutdownController = new AbortController();
async function runLoginFlow({ noBrowserOverride = false, acceptTos = false, clientId, clientSecret, importToken } = {}) {
  if (loginInFlight) throw new Error("A login flow is already in progress.");
  loginInFlight = true;
  const controller = new AbortController();
  const onShutdown = () => controller.abort();
  shutdownController.signal.addEventListener("abort", onShutdown, { once: true });
  let authUrl = null;
  try {
    const argv = ["--auth-db", AUTH_DB_PATH, "--binary", workerBin];
    if (noBrowserOverride) argv.push("--no-browser");
    if (acceptTos) argv.push("--accept-tos");
    if (clientId) argv.push("--client-id", String(clientId));
    if (clientSecret) argv.push("--client-secret", String(clientSecret));
    if (importToken) argv.push("--import-token", String(importToken));
    logInfo("Starting Google OAuth login (browser: " + (noBrowserOverride ? "disabled" : "auto") + ")");
    await runGeminiRemoteLogin(argv, { openBrowser: noBrowserOverride ? async (u) => ({ mode: "none", url: u }) : (u) => { authUrl = u; return openWithOmpBrowser(u, { signal: controller.signal }); } });
    await storage.credentials.reload();
    const configured = isConfigured();
    logInfo("Login finished (configured=" + configured + ")");
    return { ok: true, authUrl, configured };
  } finally { shutdownController.signal.removeEventListener("abort", onShutdown); controller.abort(); await closeOmpBrowser(); loginInFlight = false; }
}

const server = await serveFetch({
  hostname: host, port,
  idleTimeout: 0,
  async fetch(req) {
    const started = Date.now(), url = new URL(req.url), method = req.method.toUpperCase();
    const finishLog = (res, extra = "") => { logInfo(method + " " + url.pathname + " -> " + res.status + " (" + (Date.now() - started) + "ms)" + (extra ? " " + extra : "")); return res; };
    if (hnd && (url.pathname.startsWith("/auth/feishu/") || url.pathname === "/auth/logout")) {
      const res = await hnd.handleAuthRoute(req, url, method);
      if (res) return finishLog(res);
    }
    if (hnd && url.pathname.startsWith("/api/hnd/")) {
      const res = await hnd.handleApi(req, url, method);
      if (res) return finishLog(res);
    }
    if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      if (hnd) return finishLog(hnd.renderPage());
      return finishLog(new Response(renderBillingHtml(), { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    }
    if (method === "GET" && url.pathname === "/api/pricing") return finishLog(jsonResponse(billing.getPricingInfo()));
    if (method === "GET" && url.pathname === "/api/balance") {
      if (hnd) {
        const auth = await hnd.authenticateRequest(req);
        if (!auth.ok) return finishLog(auth.response, "auth=denied");
        const uuidParam = url.searchParams.get("uuid") || auth.user.uuid;
        if (!isValidUuid(uuidParam)) return finishLog(jsonResponse({ error: { message: "请输入有效的 UUID 格式", type: "invalid_request_error", code: "invalid_uuid" } }, 400));
        if (uuidParam.toLowerCase() !== auth.user.uuid) {
          const adm = await hnd.requireAdmin(req);
          if (!adm.ok) return finishLog(adm.response, "admin=denied");
        }
        return finishLog(jsonResponse(billing.getPublicBalance(uuidParam)));
      }
      const uuidParam = url.searchParams.get("uuid") || "";
      if (!isValidUuid(uuidParam)) return finishLog(jsonResponse({ error: { message: "请输入有效的 UUID 格式", type: "invalid_request_error", code: "invalid_uuid" } }, 400));
      return finishLog(jsonResponse(billing.getPublicBalance(uuidParam)));
    }
    if ((method === "GET" || method === "POST") && url.pathname === "/api/admin/overview") {
      if (hnd) {
        const adm = await hnd.requireAdmin(req);
        if (!adm.ok) return finishLog(adm.response, "admin=denied");
        return finishLog(jsonResponse(hnd.adminOverviewPayload()));
      }
      const d = checkAdminAuth(req); if (d) return finishLog(d, "admin=denied");
      return finishLog(jsonResponse({ ...billing.getAdminOverview(), concurrency: limiter.getStats() }));
    }
    if (method === "POST" && url.pathname === "/api/admin/recharge") {
      if (hnd) {
        const adm = await hnd.requireAdmin(req);
        if (!adm.ok) return finishLog(adm.response, "admin=denied");
        let body; try { body = await req.json(); } catch { return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400)); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400));
        return finishLog(await hnd.handleAdminRecharge(adm.user, body));
      }
      const d = checkAdminAuth(req); if (d) return finishLog(d, "admin=denied");
      let body; try { body = await req.json(); } catch { return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400)); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400));
      const amountNano = parseCnyToNano(body.amountCny, { allowNegative: true });
      if (!amountNano) return finishLog(jsonResponse({ error: { message: "记账额度必须是非 0 的有效数字" } }, 400));
      const targetUuid = typeof body.targetUuid === "string" ? body.targetUuid.trim() : "";
      if (targetUuid && !isValidUuid(targetUuid)) return finishLog(jsonResponse({ error: { message: "目标 UUID 格式无效" } }, 400));
      const note = typeof body.note === "string" ? body.note : "";
      try { const result = await billing.recharge({ targetUuid, amountNano, note, by: "admin" }); return finishLog(jsonResponse(result), "recharge=" + result.uuid + " amount=" + result.amountCny); }
      catch (err) { return finishLog(jsonResponse({ error: { message: String(err?.message ?? err) } }, 400)); }
    }
    if (method === "GET" && url.pathname === "/health") {
      const pricing = billing.getPricingInfo();
      const hndStatus = hnd ? hnd.statusPayload() : null;
      return finishLog(jsonResponse({ ok: true, service: "zlite", model: DEFAULT_MODEL, ...(hndStatus || {}), configured: hnd ? hnd.isConfigured() : isConfigured(), authRequired: !noAuth, workerBin, workerExists, concurrency: limiter.getStats(), billing: { mode: "jsonl-event-sourced", tier: billing.pricingTier, eventCount: billing.getEventCount(), isPeak: pricing.isPeak } }));
    }
    if (method === "GET" && url.pathname === "/v1/models") {
      if (hnd) {
        const auth = await hnd.authenticateRequest(req);
        if (!auth.ok) return finishLog(auth.response, "auth=denied");
        return finishLog(jsonResponse(getModelsPayload()));
      }
      const a = checkApiKeyAuth(req); if (!a.ok) return finishLog(a.response, "auth=denied");
      return finishLog(jsonResponse(getModelsPayload()));
    }
    if (method === "POST" && url.pathname === "/login") {
      if (hnd) return finishLog(jsonResponse({ error: { message: "HND0 模式请在个人中心通过飞书登录并绑定 Google 账号。", code: "hnd_use_portal" } }, 403));
      const d = checkAdminAuth(req); if (d) return finishLog(d, "admin=denied");
      let body = {};
      try { const t = await req.text(); if (t.trim()) body = JSON.parse(t); } catch { return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400)); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400));
      try { return finishLog(jsonResponse(await runLoginFlow({ noBrowserOverride: Boolean(body.noBrowser), acceptTos: Boolean(body.acceptTos), clientId: body.clientId, clientSecret: body.clientSecret, importToken: body.importToken }))); }
      catch (err) { logError("Login failed: " + (err?.message ?? err)); return finishLog(jsonResponse({ ok: false, error: { message: String(err?.message ?? err) } }, 500)); }
    }
    if (method === "POST" && url.pathname === "/v1/chat/completions") {
      let a;
      if (hnd) {
        const auth = await hnd.authenticateRequest(req);
        if (!auth.ok) return finishLog(auth.response, "auth=denied");
        a = { ok: true, key: auth.user.uuid, user: auth.user, isRoot: false };
        if (!hnd.userCanCallModel(auth.user)) {
          return finishLog(jsonResponse({ error: { message: "请先在个人中心绑定 Google 账号后再调用模型。", type: "google_binding_required", code: "google_binding_required" } }, 403), "google=unbound");
        }
      } else {
        a = checkApiKeyAuth(req); if (!a.ok) return finishLog(a.response, "auth=denied");
      }
      if (!noAuth && billing.getBalanceNano(a.key) <= 0) return finishLog(jsonResponse({ error: { message: hnd ? "公益额度不足，请联系管理员记账。" : "余额不足，请先充值", type: "insufficient_quota", code: "insufficient_balance" } }, 402), "balance=insufficient");
      let body; try { body = await req.json(); } catch { return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400)); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return finishLog(jsonResponse({ error: { message: "Invalid JSON body" } }, 400));
      if (!body.model) body.model = DEFAULT_MODEL;
      const modelTag = "model=" + body.model + " stream=" + Boolean(body.stream);
      if (!hnd && !isConfigured()) return finishLog(jsonResponse({ error: { message: "Not authenticated with Google OAuth for gemini-helium. Run zlite login or POST /login first.", type: "authentication_error", code: "missing_credentials" } }, 401), modelTag + " auth=missing_oauth");
      if (!workerExists) return finishLog(jsonResponse({ error: { message: "Missing worker binary at " + workerBin, type: "server_error" } }, 503), modelTag);
      let releaseSlot = null;
      try { releaseSlot = await limiter.acquire(req.signal); }
      catch (err) { return finishLog(jsonResponse({ error: { message: "Request aborted while waiting in queue", type: "cancelled" } }, 499), modelTag + " queue=aborted"); }
      if (hnd && billing.getBalanceNano(a.key) <= 0) {
        if (releaseSlot) releaseSlot();
        return finishLog(jsonResponse({ error: { message: "公益额度不足，请联系管理员记账。", type: "insufficient_quota", code: "insufficient_balance" } }, 402), modelTag + " balance=insufficient");
      }
      let handedOff = false;
      const forwardReq = new Request(req.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: req.signal });
      let activeBridge = bridge;
      let upstreamTag = "";
      if (hnd) {
        try {
          activeBridge = await hnd.getUserBridge(a.user);
          upstreamTag = " upstream=" + hnd.resolveUpstream(a.user).kind;
        }
        catch (err) {
          if (releaseSlot) releaseSlot();
          if (err && Number.isInteger(err.status)) {
            return finishLog(jsonResponse({ error: { message: String(err.message || "Google 绑定不可用"), type: err.status === 403 ? "permission_error" : "server_error", code: err.code || "hnd_bridge_error" } }, err.status), modelTag + " bridge=denied" + upstreamTag);
          }
          logError("HND bridge setup error: " + (err?.message ?? err));
          return finishLog(jsonResponse({ error: { message: "Google 授权桥接初始化失败，请稍后重试。", type: "server_error", code: "hnd_bridge_error" } }, 503), modelTag + upstreamTag);
        }
      }
      const scope = hnd
        ? { name: "zlite-hnd-" + a.user.uuid, completionPath: "/v1/chat/completions", allows: () => true, credentialSessionId: (_p, keyHash) => a.user.uuid + ":" + keyHash, retain: () => () => {} }
        : { name: "zlite-local", completionPath: "/v1/chat/completions", allows: () => true, credentialSessionId: (_p, keyHash) => keyHash, retain: () => () => {} };
      try {
        const response = await activeBridge.handle(forwardReq, scope);
        if (!response) return finishLog(jsonResponse({ error: { message: "Unsupported model: " + body.model } }, 404), modelTag + upstreamTag);
        let finalRes = response;
        if (isDecodeResponse(response) && response.body) {
          const unpacked = await unpackDecodeResponse(response);
          const rawMeta = unpacked.headers.get(PRIVATE_HEADERS.PRIVATE_METADATA);
          const metadata = rawMeta ? JSON.parse(Buffer.from(rawMeta, "base64url").toString("utf8")) : null;
          if (!metadata?.recipe) throw new Error("Missing decode recipe metadata.");
          finalRes = await decodeUpstream({ path: "/v1/chat/completions", request: body, recipe: metadata.recipe, metadata, body: unpacked.body, status: unpacked.status, headers: [...unpacked.headers.entries()], signal: req.signal });
        }
        handedOff = true;
        return finishLog(wrapResponseWithLifecycle(finalRes, a.key, body.model, releaseSlot, started), modelTag + upstreamTag);
      } catch (err) { logError("Chat request error: " + (err?.message ?? err)); return finishLog(jsonResponse({ error: { message: String(err?.message ?? err), type: "upstream_error" } }, 500), modelTag + upstreamTag); }
      finally { if (!handedOff && releaseSlot) releaseSlot(); }
    }
    return finishLog(jsonResponse({ error: { message: "Not found: " + method + " " + url.pathname } }, 404));
  },
});

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return; shuttingDown = true;
  logInfo("Received " + sig + "; shutting down cleanly...");
  shutdownController.abort();
  try { server.stop(true); } catch {}
  try { await closeOmpBrowser(); } catch {}
  try { if (bridge) await bridge.close(); } catch {}
  try { if (hnd) await hnd.close(); } catch {}
  logInfo("Shutdown complete.");
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { void shutdown(sig); });

const bindAll = host === "0.0.0.0" || host === "::";
const localBase = HTTP_SCHEME + (bindAll ? "127.0.0.1" : host) + ":" + server.port + "/v1";
const lanEndpoints = bindAll ? getLanIpv4Addresses().map((ip) => HTTP_SCHEME + ip + ":" + server.port + "/v1") : [];
const configured = hnd ? hnd.isConfigured() : isConfigured();
console.log("============================================================");
console.log("[" + ts() + "] zlite - Gemini Mac Hermes Auto Local Endpoint");
console.log("  Bind Address  : " + host + ":" + server.port);
console.log("  Local Endpoint: " + localBase);
for (const ep of lanEndpoints) console.log("  LAN Endpoint  : " + ep);
console.log("  API Key       : " + (hnd ? "HND mode: Feishu OAuth login + per-user Google bindings" : (noAuth ? "disabled (--no-auth)" : apiKey)));
if (hnd) {
  const hs = hnd.statusPayload();
  console.log("  HND Mode      : enabled (Feishu=" + (hs.feishuConfigured ? "yes" : "no") + ", Google=" + (hs.googleConfigured ? "yes" : "no") + ", worker=" + (hs.workerExists ? "ready" : "MISSING") + ")");
}
console.log("  Model         : " + DEFAULT_MODEL);
console.log("  Billing Log   : " + BILLING_LOG_PATH + " (" + billing.pricingTier + ", events=" + billing.getEventCount() + ")");
console.log("  Concurrency   : max=" + MAX_CONCURRENT + " (FIFO queue)");
console.log("  Google OAuth  : " + (configured ? "configured" : "not logged in"));
console.log("  Worker Binary : " + workerBin + " (" + (workerExists ? "ready" : "MISSING") + ")");
console.log("  Close console window or press Ctrl+C to exit.");
console.log("============================================================");
if (!hnd && !configured && !noBrowser) {
  if (!workerExists) logWarn("Skipping auto-login because worker binary is missing.");
  else if (!canOpenOmpBrowser()) logWarn("Not logged in and no desktop display detected (headless). Run zlite login or POST /login with API key.");
  else { logInfo("Not logged in; opening browser for Google OAuth PKCE login..."); void runLoginFlow({ noBrowserOverride: false }).catch((err) => logWarn("Auto-login did not complete: " + (err?.message ?? err))); }
}
