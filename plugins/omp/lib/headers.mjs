// Shared response header allowlists, private bridge headers, and model alias sanitization.

/** Public headers safe to copy from upstream or internal worker responses. */
export const SAFE_RESPONSE_HEADERS = Object.freeze(["content-type", "cache-control", "retry-after"]);

/** Internal bridge headers exchanged between zproxy components. */
export const PRIVATE_HEADERS = Object.freeze({
  DECODE: "x-zproxy-decode",
  PASSTHROUGH: "x-zproxy-passthrough",
  REFUSAL: "x-zproxy-refusal",
  PRIVATE_METADATA: "x-zproxy-private-metadata",
  PRIVATE_PROBE: "x-zproxy-private-probe",
  USER_ID: "x-zproxy-user-id",
  USER_NICKNAME: "x-zproxy-user-nickname",
  FORGE_SOCKET: "x-zproxy-forge-socket",
  FORGE_ID: "x-zproxy-forge-id",
});

/** Private response headers that must never cross the external boundary. */
export const PRIVATE_RESPONSE_HEADERS = Object.freeze([PRIVATE_HEADERS.REFUSAL]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_MODEL_ALIAS_BYTES = 128;

/** Restore the URL of a response that was rebuilt. Return the same response. */
export function preserveResponseUrl(response, url) {
  if (!response || typeof url !== "string" || url === "") return response;
  try {
    Object.defineProperty(response, "url", { value: url, configurable: true, enumerable: true });
  } catch {
    // A frozen response keeps its original URL.
  }
  return response;
}

/** Read one header value from a Headers instance, a Response, or a plain header map. */
function readHeaderValue(source, name) {
  if (!source) return undefined;
  const bag = source.headers && typeof source.headers.get === "function" ? source.headers : source;
  if (typeof bag.get === "function") {
    const value = bag.get(name);
    return value === null ? undefined : value;
  }
  const value = bag[name] ?? bag[name.toLowerCase()];
  return typeof value === "string" ? value : undefined;
}

/**
 * Copy only SAFE_RESPONSE_HEADERS from `source` and apply any explicit `extra` entries.
 */
export function pickSafeHeaders(source, extra) {
  const headers = new Headers();
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = readHeaderValue(source, name);
    if (value !== undefined) headers.set(name, value);
  }
  if (extra instanceof Headers) {
    for (const [name, value] of extra.entries()) headers.set(name, value);
  } else if (Array.isArray(extra)) {
    for (const [name, value] of extra) {
      if (value !== undefined && value !== null) headers.set(name, String(value));
    }
  } else if (extra && typeof extra === "object") {
    for (const [name, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null) headers.set(name, String(value));
    }
  }
  return headers;
}

/** True when a response carries the local binary decode-frame marker. */
export function isDecodeResponse(response) {
  return response?.headers?.get?.(PRIVATE_HEADERS.DECODE) === "1";
}

/** True when a response carries the remote passthrough marker. */
export function isPassthroughResponse(response) {
  return response?.headers?.get?.(PRIVATE_HEADERS.PASSTHROUGH) === "1";
}

/**
 * Strip PRIVATE_RESPONSE_HEADERS from a response before it leaves the routing boundary.
 * Returns the original response untouched when none are present.
 */
export function dropPrivateHeaders(response) {
  if (!response?.headers) return response;
  if (!PRIVATE_RESPONSE_HEADERS.some((name) => response.headers.has(name))) return response;
  const headers = new Headers(response.headers);
  for (const name of PRIVATE_RESPONSE_HEADERS) headers.delete(name);
  const next = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  return preserveResponseUrl(next, response.url);
}

/**
 * Return `model` if it is a bounded, control-character-free public alias; otherwise `""`.
 */
export function sanitizeModelAlias(model) {
  if (typeof model !== "string") return "";
  if (Buffer.byteLength(model, "utf8") > MAX_MODEL_ALIAS_BYTES) return "";
  if (CONTROL_CHARS.test(model)) return "";
  return model;
}
