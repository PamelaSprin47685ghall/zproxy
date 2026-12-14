// Pure helpers for inspecting and safely rewriting fetch (input, init) pairs.

import * as zlib from "node:zlib";

function zstdDecompress(buffer) {
  return typeof zlib.zstdDecompressSync === "function" ? zlib.zstdDecompressSync(buffer) : buffer;
}

function decompress(buffer, encoding) {
  if (encoding === "gzip") return zlib.gunzipSync(buffer);
  if (encoding === "deflate") return zlib.inflateSync(buffer);
  if (encoding === "zstd") return zstdDecompress(buffer);
  return buffer;
}

function sniffEncoding(buffer) {
  if (buffer.length >= 4 && buffer[0] === 0x28 && buffer[1] === 0xb5 && buffer[2] === 0x2f && buffer[3] === 0xfd) {
    return "zstd";
  }
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return "gzip";
  if (buffer.length >= 2 && buffer[0] === 0x78) {
    if (buffer[1] === 0x9c || buffer[1] === 0x01 || buffer[1] === 0xda) return "deflate";
  }
  return undefined;
}

function headerEncoding(headers) {
  if (!headers) return undefined;
  let value;
  try {
    value =
      typeof headers.get === "function"
        ? headers.get("content-encoding")
        : new Headers(headers).get("content-encoding");
  } catch {
    return undefined;
  }
  if (!value) return undefined;
  const encodings = value
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const last = encodings.at(-1);
  if (last === "gzip" || last === "x-gzip") return "gzip";
  if (last === "deflate") return "deflate";
  if (last === "zstd") return "zstd";
  return undefined;
}

function decodeBytes(buffer, encodingHeader) {
  const encoding = sniffEncoding(buffer) ?? headerEncoding(encodingHeader);
  if (!encoding) return buffer.toString("utf8");
  try {
    return decompress(buffer, encoding).toString("utf8");
  } catch {
    return buffer.toString("utf8");
  }
}

function toBuffer(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

/** Extract the request URL for the (input, init) or (Request) calling shape. */
export function requestUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input === "object" && typeof input.url === "string") return input.url;
  return "";
}

/** Extract the request body when it is already an in-memory string. */
export function requestBody(input, init) {
  if (init && typeof init.body === "string") return init.body;
  if (input && typeof input === "object" && typeof input.body === "string") return input.body;
  return undefined;
}

/** Read an outbound body as UTF-8 text, decompressing gzip/deflate/zstd payloads when needed. */
export async function readOutboundBodyText(input, init) {
  const body = init?.body;
  if (typeof body === "string") return body;

  const bytes = toBuffer(body);
  if (bytes) return decodeBytes(bytes, headerEncoding(init?.headers));

  if (body !== undefined && body !== null) {
    try {
      const buffer = Buffer.from(await new Response(body).arrayBuffer());
      return decodeBytes(buffer, headerEncoding(init?.headers));
    } catch {
      return undefined;
    }
  }

  if (typeof input === "string" || input instanceof URL) return undefined;
  if (!input || typeof input !== "object") return undefined;
  if (typeof input.clone === "function") {
    try {
      const buffer = Buffer.from(await input.clone().arrayBuffer());
      return decodeBytes(buffer, input.headers);
    } catch {
      return undefined;
    }
  }
  if (typeof input.body === "string") return input.body;
  return undefined;
}

function stripBodyHeaders(headers) {
  const next = new Headers(headers ?? {});
  next.delete("content-length");
  next.delete("content-encoding");
  return next;
}

/** Join an init with a new body without spreading over a Request instance. */
export function withRequestBody(input, init, body) {
  if (typeof input === "string" || input instanceof URL) {
    return { target: input, init: { ...init, headers: stripBodyHeaders(init?.headers), body } };
  }
  return {
    target: requestUrl(input),
    init: {
      ...init,
      method: init?.method ?? input.method,
      headers: stripBodyHeaders(init?.headers ?? input.headers),
      signal: init?.signal ?? input.signal,
      redirect: init?.redirect ?? input.redirect,
      duplex: init?.duplex ?? input.duplex,
      body,
    },
  };
}
