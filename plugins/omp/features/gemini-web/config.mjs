// Configuration normalization and model catalog spec mapping for Gemini Web.

import { defaultGeminiWebBinary } from "../../gemini-web-worker.mjs";

export const SOURCE_ID = "zproxy-gemini-web";
export const DEFAULT_MAX_OUTPUT_TOKENS = 65536;
export const DEFAULT_CONTEXT_WINDOW = 32768;
export const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
export const DEFAULT_WEB_TIMEOUT_MS = 600_000;
export const DEFAULT_WEB_CONCURRENCY = 0;

/** Normalize raw `config.geminiWeb` settings into explicit mode and bounded defaults. */
export function normalizeGeminiWebConfig(value) {
  const base = {
    proxy: "",
    binary: defaultGeminiWebBinary(),
    continueSession: true,
    sessionTtlMs: DEFAULT_SESSION_TTL_MS,
    saveHistory: false,
    concurrency: DEFAULT_WEB_CONCURRENCY,
    headerTimeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    idleTimeoutMs: DEFAULT_WEB_TIMEOUT_MS,
  };
  if (value === undefined) return { mode: "auto", ...base };
  if (typeof value === "boolean") return { mode: value ? "on" : "off", ...base };
  return {
    mode: value.enabled === false ? "off" : "on",
    proxy: value.proxy ?? "",
    binary: value.binary ?? defaultGeminiWebBinary(),
    continueSession: value.continueSession !== false,
    sessionTtlMs: Number.isInteger(value.sessionTtlMs) && value.sessionTtlMs >= 60_000
      ? value.sessionTtlMs
      : DEFAULT_SESSION_TTL_MS,
    saveHistory: value.saveHistory === true,
    concurrency: Number.isInteger(value.concurrency) && value.concurrency >= 0
      ? value.concurrency
      : DEFAULT_WEB_CONCURRENCY,
    headerTimeoutMs: Number.isInteger(value.headerTimeoutMs) ? value.headerTimeoutMs : DEFAULT_WEB_TIMEOUT_MS,
    idleTimeoutMs: Number.isInteger(value.idleTimeoutMs) ? value.idleTimeoutMs : DEFAULT_WEB_TIMEOUT_MS,
  };
}

/** Account fields shared across every Gemini Web worker IPC call. */
export function accountPayload(settings, handle, decoded) {
  return {
    handle,
    ...decoded,
    proxy: settings.proxy,
    ...(settings.saveHistory ? { saveHistory: true } : {}),
    concurrency: settings.concurrency ?? 0,
  };
}

/** Convert a worker-discovered model descriptor into an OMP catalog model spec. */
export function toModelSpec(entry, accountAccess) {
  const levels = Array.isArray(entry.thinkingLevels) ? entry.thinkingLevels.filter(Boolean) : [];
  const contextWindow = Number.isInteger(entry.contextWindow) && entry.contextWindow > 0
    ? entry.contextWindow
    : DEFAULT_CONTEXT_WINDOW;
  const spec = {
    id: entry.id,
    name: entry.displayName || entry.id,
    api: "openai-completions",
    baseUrl: "https://gemini.google.com",
    reasoning: levels.length > 0,
    input: ["text", "image"],
    supportsTools: true,
    contextWindow,
    maxTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (levels.length > 0) {
    spec.thinking = {
      efforts: levels,
      // Align with upstream Gemini-Web2API default ThinkingLow so reasoning models
      // stay fast unless the caller explicitly requests medium/high effort.
      defaultEffort: levels.includes("low") ? "low" : levels[0],
    };
  }
  if (accountAccess && Object.keys(accountAccess).length > 0) {
    spec.accountAccess = accountAccess;
  }
  return spec;
}
