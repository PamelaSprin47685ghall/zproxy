// Request body decoding cache and safe Request cloning helpers.

import * as zlib from "node:zlib";

/**
 * Request -> { text?: Promise<string | undefined>, json?: Promise<unknown> }
 * Both fields hold promises so concurrent callers share one read or parse.
 */
const bodyCache = new WeakMap();

function entryFor(request) {
  let entry = bodyCache.get(request);
  if (!entry) {
    entry = {};
    bodyCache.set(request, entry);
  }
  return entry;
}

function zstdDecompress(buffer) {
  return typeof zlib.zstdDecompressSync === "function" ? zlib.zstdDecompressSync(buffer) : buffer;
}

function decompress(buffer, encoding) {
  try {
    if (encoding === "gzip" || encoding === "x-gzip") return zlib.gunzipSync(buffer);
    if (encoding === "deflate") return zlib.inflateSync(buffer);
    if (encoding === "zstd") return zstdDecompress(buffer);
  } catch {
    // Keep raw bytes when a body misdeclares its encoding.
  }
  return buffer;
}

function decodeBody(buffer, encodingHeader) {
  if (!encodingHeader) return buffer;
  const encodings = encodingHeader
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  let result = buffer;
  for (let index = encodings.length - 1; index >= 0; index--) {
    result = decompress(result, encodings[index]);
  }
  return result;
}

async function readRequestBodyText(request) {
  try {
    const raw = Buffer.from(await request.clone().arrayBuffer());
    return decodeBody(raw, request.headers.get("content-encoding")).toString("utf8");
  } catch {
    return undefined;
  }
}

async function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Read a request body as text, decompressing when needed and caching per Request. */
export async function readBody(request) {
  if (!request || request.method === "GET" || request.method === "HEAD") return undefined;
  const entry = entryFor(request);
  entry.text ??= readRequestBodyText(request);
  return entry.text;
}

/** Read the request body as parsed JSON, or undefined. Parsed once per Request. */
export async function readJson(request) {
  const text = await readBody(request);
  if (typeof text !== "string" || text === "") return undefined;
  const entry = entryFor(request);
  entry.json ??= parseJson(text);
  return entry.json;
}

/** Share an already-read body (and its parsed form) with this Request. */
export function setBodyCache(request, { text, json } = {}) {
  const entry = entryFor(request);
  if (text !== undefined) entry.text = Promise.resolve(text);
  if (json !== undefined) entry.json = Promise.resolve(json);
  return request;
}

/** Hand a derived Request the same body cache. */
export function copyBodyCache(from, to) {
  const entry = bodyCache.get(from);
  if (entry && from !== to) bodyCache.set(to, { ...entry });
  return to;
}

/** Build a Request with a new plain-text body and pre-populated body cache. */
export function withBody(request, bodyText, parsedJson) {
  const hasBody = bodyText !== undefined && request.method !== "GET" && request.method !== "HEAD";
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const init = { method: request.method, headers, signal: request.signal };
  if (hasBody) init.body = bodyText;
  const next = new Request(request.url, init);
  if (!hasBody) return next;
  return setBodyCache(next, parsedJson === undefined ? { text: bodyText } : { text: bodyText, json: parsedJson });
}
