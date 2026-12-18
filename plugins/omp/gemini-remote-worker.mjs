// Own the slim static Go Gemini Remote library worker over a private 0600 Unix socket.
// The worker wraps gemini-desktop-linux's protobuf/scotty packages without its
// daemon, local tool executor, CUA, MCP bridge, or desktop UI. It never persists
// credentials on disk; OMP's AuthStorage (agent.db) stays the single source of truth.
import { accessSync, constants as fsConstants } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPrivateSocketProcess, readWorkerJson, unixHttpRequest } from "./lib/worker-process.mjs";

export { unixHttpRequest };

const MAX_JSON = 16 * 1024 * 1024;
const DEFAULT_BINARY = fileURLToPath(new URL("./bin/zproxy-gemini-remote", import.meta.url));
const GEMINI_REMOTE_ENV_ALLOWLIST = [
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
  "ZPROXY_GEMINI_REMOTE_LOG_LEVEL",
];

export function defaultGeminiRemoteBinary() {
  return DEFAULT_BINARY;
}

export function hasGeminiRemoteBinary(binary = DEFAULT_BINARY) {
  try {
    accessSync(binary, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createGeminiRemoteWorker({ binary = DEFAULT_BINARY, onExit } = {}) {
  const proc = createPrivateSocketProcess({
    prefix: "zpgr-",
    socketName: "gemini-remote.sock",
    name: "Gemini Remote worker",
    envAllowlist: GEMINI_REMOTE_ENV_ALLOWLIST,
    buildCommand: ({ socketPath }) => {
      if (!hasGeminiRemoteBinary(binary)) {
        throw new Error(
          `The Gemini Remote worker binary is missing (${binary}). Run python3 scripts/prepare-gemini-remote.py first.`,
        );
      }
      return [binary, "--socket", socketPath];
    },
    onExit,
  });

  const ensureAddress = async () => {
    const address = await proc.start();
    if (!proc.running) throw new Error("The Gemini Remote worker is not running.");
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
    return readWorkerJson(response, { label: "Gemini Remote worker", limit: MAX_JSON });
  };

  return {
    get started() { return proc.started; },
    health(options) { return jsonCall("/health", undefined, { ...options, method: "GET" }); },
    exchange(payload, options) { return jsonCall("/exchange", payload, options); },
    importToken(payload, options) { return jsonCall("/import", payload, options); },
    models(payload, options) { return jsonCall("/models", payload, options); },
    refresh(payload, options) { return jsonCall("/refresh", payload, options); },
    tokens(handle, options) { return jsonCall("/tokens", { handle }, options); },
    acceptTos(payload, options) { return jsonCall("/accept-tos", payload, options); },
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
