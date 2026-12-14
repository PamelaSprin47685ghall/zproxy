// Own the slim static Go Gemini Web library worker over a private 0600 Unix socket.
// The worker wraps Mag1cFall/Gemini-Web2API's protocol/auth/tokencount packages
// without its tool-calling bridge, admin UI, or desktop runtime. It never persists
// credentials on disk; OMP's AuthStorage (agent.db) stays the single source of truth.
import { accessSync, constants as fsConstants } from "node:fs";
import { fileURLToPath } from "node:url";
import { readBoundedBytes } from "./lib/streams.mjs";
import { createPrivateSocketProcess, unixHttpRequest } from "./lib/worker-process.mjs";

export { unixHttpRequest };

const MAX_JSON = 16 * 1024 * 1024;
const DEFAULT_BINARY = fileURLToPath(new URL("./bin/zproxy-gemini-web", import.meta.url));
const GEMINI_WEB_ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "ZPROXY_GEMINI_WEB_LOG_LEVEL",
];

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

async function readWorkerJson(response, limit = MAX_JSON) {
  if (!response.body) throw new Error("The Gemini Web worker returned no response body.");
  const bytes = await readBoundedBytes(response.body, limit, {
    errorMessage: "The Gemini Web worker reply exceeded its byte limit.",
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
  const proc = createPrivateSocketProcess({
    prefix: "zpgw-",
    socketName: "gemini-web.sock",
    name: "Gemini Web worker",
    envAllowlist: GEMINI_WEB_ENV_ALLOWLIST,
    buildCommand: ({ socketPath }) => {
      if (!hasGeminiWebBinary(binary)) {
        throw new Error(`The Gemini Web worker binary is missing (${binary}). Run python3 scripts/prepare-gemini-web.py first.`);
      }
      return [binary, "--socket", socketPath];
    },
    onExit,
  });

  const ensureAddress = async () => {
    const address = await proc.start();
    if (!proc.running) throw new Error("The Gemini Web worker is not running.");
    return address;
  };

  const jsonCall = async (path, payload, { signal, method = "POST" } = {}) => {
    const address = await ensureAddress();
    const response = await unixHttpRequest(address, path, {
      method,
      signal,
      body: payload === undefined ? undefined : JSON.stringify(payload),
      headers: payload === undefined ? {} : { "content-type": "application/json" },
    });
    return readWorkerJson(response);
  };

  return {
    get started() { return proc.started; },
    health(options) { return jsonCall("/health", undefined, { ...options, method: "GET" }); },
    importCookies(payload, options) { return jsonCall("/import", payload, options); },
    models(payload, options) { return jsonCall("/models", payload, options); },
    rotate(payload, options) { return jsonCall("/rotate", payload, options); },
    cookies(handle, options) { return jsonCall("/cookies", { handle }, options); },
    bindSession(payload, options) { return jsonCall("/bind-session", payload, options); },
    async chat(payload, { signal } = {}) {
      const address = await ensureAddress();
      return unixHttpRequest(address, "/chat", {
        method: "POST",
        signal,
        body: JSON.stringify(payload),
        headers: { "content-type": "application/json" },
      });
    },
    close() { return proc.close(); },
  };
}
