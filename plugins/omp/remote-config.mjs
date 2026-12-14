// Validation and normalization for the server-side remote OMP configuration.

import { dirname, resolve } from "node:path";

const utf8 = new TextEncoder();

export const CONFIG_KEYS = new Set([
  "version",
  "authDatabase",
  "modelsFile",
  "modelCache",
  "aliases",
  "providerOrder",
  "disabledProviders",
  "discovery",
  "refreshMs",
  "headerTimeoutMs",
  "idleTimeoutMs",
  "maxRequestBytes",
  "accountPolicies",
  "defaultReservePct",
  "shimsConfig",
  "passthroughProviders",
  "textDialectProviders",
  "geminiWeb",
]);

const GEMINI_WEB_KEYS = new Set([
  "enabled",
  "proxy",
  "binary",
  "continueSession",
  "sessionTtlMs",
  "saveHistory",
  "concurrency",
  "headerTimeoutMs",
  "idleTimeoutMs",
]);

/** Assert a bounded, non-empty, control-character-free UTF-8 string. */
export function plain(value, max, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    utf8.encode(value).length > max ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

/** Validate a v1 remote OMP configuration object and resolve all relative paths against `base`. */
export function validateConfig(value, base = process.cwd()) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1) {
    throw new Error("Invalid OMP server configuration version.");
  }
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown OMP configuration field: ${key}`);
  }
  const config = { ...value };
  for (const key of ["authDatabase", "modelsFile", "modelCache", "shimsConfig"]) {
    if (config[key] !== undefined) config[key] = resolve(base, plain(config[key], 4096, key));
  }
  if (!config.authDatabase) throw new Error("authDatabase is required on the server.");
  config.modelsFile ??= resolve(dirname(config.authDatabase), "models.yml");
  config.modelCache ??= resolve(dirname(config.authDatabase), "models.db");
  config.aliases ??= {};
  if (
    !config.aliases ||
    typeof config.aliases !== "object" ||
    Array.isArray(config.aliases) ||
    Object.keys(config.aliases).length > 4096
  ) {
    throw new Error("Invalid model aliases.");
  }
  for (const [alias, model] of Object.entries(config.aliases)) {
    plain(alias, 128, "model alias");
    plain(model, 512, "model target");
  }
  for (const key of ["providerOrder", "disabledProviders", "passthroughProviders", "textDialectProviders"]) {
    config[key] ??= [];
    if (!Array.isArray(config[key]) || config[key].length > 512) throw new Error(`Invalid ${key}.`);
    for (const provider of config[key]) plain(provider, 128, key);
  }
  config.discovery ??= "online-if-uncached";
  if (!["offline", "online", "online-if-uncached"].includes(config.discovery)) {
    throw new Error("Invalid discovery mode.");
  }
  for (const [key, fallback, min, max] of [
    ["refreshMs", 300000, 1000, 3600000],
    ["headerTimeoutMs", 120000, 100, 1800000],
    ["idleTimeoutMs", 120000, 100, 1800000],
    ["maxRequestBytes", 16777216, 1024, 67108864],
  ]) {
    config[key] ??= fallback;
    if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) {
      throw new Error(`Invalid ${key}.`);
    }
  }
  if (
    config.defaultReservePct !== undefined &&
    (!Number.isFinite(config.defaultReservePct) || config.defaultReservePct < 0 || config.defaultReservePct > 100)
  ) {
    throw new Error("Invalid defaultReservePct.");
  }
  if (config.geminiWeb !== undefined && typeof config.geminiWeb !== "boolean") {
    if (!config.geminiWeb || typeof config.geminiWeb !== "object" || Array.isArray(config.geminiWeb)) {
      throw new Error("Invalid geminiWeb configuration.");
    }
    const gw = { ...config.geminiWeb };
    for (const key of Object.keys(gw)) {
      if (!GEMINI_WEB_KEYS.has(key)) throw new Error(`Unknown geminiWeb configuration field: ${key}`);
    }
    if (gw.enabled !== undefined && typeof gw.enabled !== "boolean") throw new Error("Invalid geminiWeb.enabled.");
    if (gw.continueSession !== undefined && typeof gw.continueSession !== "boolean") {
      throw new Error("Invalid geminiWeb.continueSession.");
    }
    if (gw.saveHistory !== undefined && typeof gw.saveHistory !== "boolean") {
      throw new Error("Invalid geminiWeb.saveHistory.");
    }
    if (
      gw.sessionTtlMs !== undefined &&
      (!Number.isInteger(gw.sessionTtlMs) || gw.sessionTtlMs < 60000 || gw.sessionTtlMs > 86400000)
    ) {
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
