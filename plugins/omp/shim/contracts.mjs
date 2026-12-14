// Shared runtime contracts for zproxy OMP modules.

import { AsyncLocalStorage } from "node:async_hooks";

export { preserveResponseUrl } from "../lib/headers.mjs";

/**
 * The credential marker for a keyless provider.
 * OMP defines the same value in packages/ai/src/auth-retry.ts.
 * A transport must not send this value in an authentication header.
 */
export const NO_AUTH_SENTINEL = "N/A";

/** The four phases of feature organization. */
export const PHASES = Object.freeze({
  EDGE: "edge",
  OUTBOUND: "outbound",
  PROCESS: "process",
  BACKGROUND: "background",
});

/** The result of one service probe. */
export const PROBE_STATE = Object.freeze({
  ALIVE: "alive",
  DEAD: "dead",
  BUSY: "busy",
});

function parseUrl(value) {
  try {
    if (value instanceof URL) return value;
    if (typeof value === "string") return new URL(value);
    if (value && typeof value === "object" && typeof value.url === "string") return new URL(value.url);
  } catch {
    // A relative or malformed URL is not a match.
  }
  return null;
}

function hostList(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object" && Symbol.iterator in value) return [...value];
  return [];
}

function normalizeHostEntry(entry) {
  const text = entry.trim().toLowerCase();
  if (text === "") return null;

  if (text.includes("://")) {
    try {
      const parsed = new URL(text);
      return { host: parsed.hostname, allowHttp: parsed.protocol === "http:" };
    } catch {
      return null;
    }
  }

  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end !== -1) return { host: text.slice(0, end + 1), allowHttp: false };
  }

  const colon = text.lastIndexOf(":");
  if (colon !== -1 && /^\d+$/.test(text.slice(colon + 1))) {
    return { host: text.slice(0, colon), allowHttp: false };
  }
  return { host: text, allowHttp: false };
}

function allowedHostMap(allowedHosts) {
  const hosts = new Map();
  for (const entry of hostList(allowedHosts)) {
    if (typeof entry !== "string") continue;
    const normalized = normalizeHostEntry(entry);
    if (!normalized?.host) continue;
    hosts.set(normalized.host, hosts.get(normalized.host) === true || normalized.allowHttp);
  }
  return hosts;
}

/**
 * Match an HTTPS URL against an exact set of hostnames.
 *
 * An http URL matches only when `{ allowHttp: true }` is passed or when the
 * entry for the same hostname includes an explicit "http://" scheme.
 */
export function matchHttpsHost(urlInput, allowedHosts, { allowHttp = false } = {}) {
  const url = parseUrl(urlInput);
  if (!url) return { matched: false, url: null };

  const hosts = allowedHostMap(allowedHosts);
  const hostname = url.hostname.toLowerCase();
  const schemeAllowed =
    url.protocol === "https:" || (url.protocol === "http:" && (allowHttp || hosts.get(hostname) === true));
  if (!schemeAllowed || !hosts.has(hostname)) return { matched: false, url: null };
  return { matched: true, url };
}

/** Request-scoped storage for the credential pin. */
const pinStorage = new AsyncLocalStorage();

/** Run `fn` with `pin` visible to every async call it starts. */
export function withCredentialPin(pin, fn) {
  return pinStorage.run(pin, fn);
}

/** Return the active pin, optionally constrained to one provider. */
export function activePin(provider) {
  const pin = pinStorage.getStore();
  if (!pin) return undefined;
  return !provider || pin.provider === provider ? pin : undefined;
}

function detailSuffix(detail) {
  if (!detail) return "";
  try {
    return ` ${JSON.stringify(detail)}`;
  } catch {
    return ` ${String(detail)}`;
  }
}

/** Write one diagnostic line to stderr. Never write to stdout. */
export function report(message, detail) {
  console.error(`[zproxy-omp] ${message}${detailSuffix(detail)}`);
}

/** Write one diagnostic line to stderr only when OMP_SHIMS_VERBOSE is "1". */
export function verboseLog(message, detail) {
  if (process.env.OMP_SHIMS_VERBOSE === "1") report(message, detail);
}
