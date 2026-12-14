// Client-facing guard for a direct (non-route) model call.
//
// A direct model id bypasses the Lazy Router candidate pool, so the compiled
// gateway owns the provider call. Error responses preserve the real upstream
// status and error text while redacting credentials, tokens, emails, and
// project identifiers so sensitive account secrets never leave the process.

import { extractErrorText, inspectJson200Error, OVERFLOW_TEXT, quotaWording, redactErrorText } from "../lib/errors.mjs";
import { isDecodeResponse } from "../lib/headers.mjs";
import { createSseScanner, parseSseFrame, rebuildResponse, streamingHeaders } from "../lib/sse.mjs";
import { readBoundedText, replayPrefixedStream } from "../lib/streams.mjs";

/** Statuses that can carry an account or quota error body requiring redaction. */
const QUOTA_STATUS = new Set([401, 402, 403, 429]);

/** The largest prefix inspected for error wording and redaction, in bytes. */
const MAX_SNIPPET_BYTES = 16 * 1024;

/** A thrown provider failure that names an exhausted account. */
const QUOTA_ERROR = /quota|insufficient[_\s-]?credit|credits?\b|balance|resource[_\s-]?exhausted|billing|payment required|retry[_\s-]?delay|maxdelayms|exhausted/i;
const CREDENTIAL_ERROR = /unauthorized|forbidden|invalid_grant|credential|api key/i;

/** Read at most MAX_SNIPPET_BYTES from a cloned body. */
function readSnippet(response) {
  return readBoundedText(response, MAX_SNIPPET_BYTES, { truncate: true });
}

/** The provider status carried by a thrown error, or 0. */
function statusOf(error) {
  for (const value of [error?.status, error?.statusCode, error?.code]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 400) return status;
  }
  const match = /\b(401|402|403|429)\b/.exec(String(error?.message ?? error));
  return match ? Number(match[1]) : 0;
}

/** Preserve an upstream error payload shape while redacting secrets and identifiers. */
function redactErrorPayload(rawText, fallbackType, fallbackMessage) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.error !== undefined) {
    if (typeof parsed.error === "string") {
      return { error: { type: fallbackType, message: extractErrorText(parsed.error, 2000) || fallbackMessage } };
    }
    if (parsed.error && typeof parsed.error === "object") {
      const nextError = {};
      if (typeof parsed.error.type === "string" && parsed.error.type) {
        nextError.type = redactErrorText(parsed.error.type, 120);
      }
      if (parsed.error.code !== undefined && typeof parsed.error.code !== "object") {
        nextError.code = typeof parsed.error.code === "string"
          ? redactErrorText(parsed.error.code, 120)
          : parsed.error.code;
      }
      nextError.message = extractErrorText(parsed, 2000) || fallbackMessage;
      return { error: nextError };
    }
  }
  return { error: { type: fallbackType, message: extractErrorText(rawText, 2000) || fallbackMessage } };
}

/** Forward safe retry headers alongside a redacted JSON error response. */
function redactedErrorHeaders(source) {
  const headers = { "cache-control": "no-store" };
  const retryAfter = source?.headers?.get?.("retry-after");
  if (retryAfter) headers["retry-after"] = retryAfter;
  return headers;
}

/**
 * Convert a thrown provider quota or credential error into a redacted JSON
 * error response preserving the real HTTP status and error message.
 * A failure that is not an account-status reply returns undefined so the caller
 * can keep its normal error path.
 *
 * @param {unknown} error
 * @param {{report?: (event: string, detail: object) => void}} [options]
 * @returns {Response | undefined}
 */
export function sanitizeDirectError(error, { report = () => {} } = {}) {
  const status = statusOf(error);
  const text = String(error?.detail ?? error?.message ?? error);
  const errType = typeof error?.type === "string" ? error.type : "";
  // A 402 is a real account status. A streaming 200 may only reveal it after
  // the response has started, so keep it rather than invent another status.
  if (
    status === 402 ||
    /billing_api_budget_exhausted/i.test(text) ||
    /billing_api_budget_exhausted/i.test(errType)
  ) {
    return undefined;
  }
  // Only a payment or rate-limit status proves an exhausted account; a bare
  // 401/403 is a credential refusal even when it reaches this branch.
  const quota = status === 402 || status === 429 || QUOTA_ERROR.test(text) || quotaWording(text);
  const credential = status === 401 || status === 403 || CREDENTIAL_ERROR.test(text);
  if (!quota && !credential) return undefined;
  const httpStatus = status >= 400 && status <= 599 ? status : (quota ? 429 : 401);
  const rawType = errType.trim() ? redactErrorText(errType, 120) : "";
  const type = rawType || (quota ? "insufficient_quota" : "authentication_error");
  const message = extractErrorText(text, 2000) || (quota ? "upstream quota error" : "upstream authentication error");
  report("direct upstream error redacted", { status: httpStatus });
  return Response.json(
    { error: { type, message } },
    { status: httpStatus, headers: { "cache-control": "no-store" } },
  );
}

/**
 * Redact credentials/identifiers from direct provider error responses while
 * preserving real HTTP status codes and upstream error messages.
 * Any other response passes through untouched.
 *
 * @param {Response} response the downstream gateway answer
 * @param {{report?: (event: string, detail: object) => void}} [options]
 * @returns {Promise<Response>}
 */
export async function sanitizeDirectResponse(response, { report = () => {} } = {}) {
  if (!(response instanceof Response)) return response;
  // The local decoder owns this private envelope. Its bytes are not OpenAI SSE.
  if (isDecodeResponse(response)) return response;
  if (response.status === 200 && (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    return sanitizeDirectStream(response, { report });
  }
  // A 200 that is not an event stream can still carry a provider error body.
  const disguised = await inspectJson200Error(response, { limit: MAX_SNIPPET_BYTES });
  if (disguised?.kind === "quota") {
    response.body?.cancel().catch(() => {});
    report("direct upstream quota response redacted", { status: disguised.status });
    return Response.json(
      redactErrorPayload(disguised.text, "insufficient_quota", "upstream quota error"),
      { status: disguised.status, headers: redactedErrorHeaders(response) },
    );
  }
  if (!QUOTA_STATUS.has(response.status)) return response;

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!response.body || contentType.includes("text/event-stream")) return response;
  const text = await readSnippet(response.clone());
  if (!text) return response;

  const fallbackType =
    response.status === 402 || response.status === 429 || quotaWording(text)
      ? "insufficient_quota"
      : "authentication_error";
  response.body?.cancel().catch(() => {});
  report("direct upstream error response redacted", { status: response.status });
  return Response.json(
    redactErrorPayload(text, fallbackType, `upstream ${response.status} error`),
    { status: response.status, headers: redactedErrorHeaders(response) },
  );
}

async function sanitizeDirectStream(response, { report }) {
  const reader = response.body.getReader();
  const prefix = [];
  const scanner = createSseScanner({ maxEventBytes: MAX_SNIPPET_BYTES });
  let done = false;
  const checkBlocks = async (blocks) => {
    for (const block of blocks) {
      const frame = parseSseFrame(block);
      if (frame.commentOnly || frame.isDone || !frame.data) continue;
      const parsed = frame.json();
      if (!parsed || typeof parsed !== "object") continue;
      if (parsed.error) {
        const msg =
          typeof parsed.error === "string"
            ? parsed.error
            : (parsed.error.message || parsed.error.detail || parsed.error.type || JSON.stringify(parsed.error));
        const error = Object.assign(new Error(msg), {
          status: parsed.error?.code ?? parsed.error?.status,
          type: typeof parsed.error === "object" ? parsed.error.type : undefined,
        });
        const safe = sanitizeDirectError(error, { report });
        if (safe) {
          await reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch {}
          return safe;
        }
        if (
          Number(error.status) === 400 ||
          error.type === "invalid_request_error" ||
          OVERFLOW_TEXT.test(msg)
        ) {
          await reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch {}
          return Response.json(
            { error: { type: "invalid_request_error", message: extractErrorText(msg, 2000) || "context_length_exceeded" } },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        continue;
      }
      const choice = parsed?.choices?.[0];
      const delta = choice?.delta;
      if (delta?.content || delta?.tool_calls?.length || delta?.reasoning_content || delta?.reasoning) {
        return rebuildResponse(response, replayPrefixedStream(prefix, reader, false), {
          headers: streamingHeaders(response.headers),
        });
      }
    }
    return undefined;
  };
  try {
    let size = 0;
    while (size < MAX_SNIPPET_BYTES) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      prefix.push(next.value);
      size += next.value.byteLength;
      const blocks = scanner.push(next.value);
      if (blocks.length > 0) {
        const decided = await checkBlocks(blocks);
        if (decided) return decided;
      }
    }
    if (done) {
      const trailing = scanner.flush();
      if (trailing.length > 0) {
        const decided = await checkBlocks(trailing);
        if (decided) return decided;
      }
    }
  } catch {
    // A failed inspection keeps the response readable through the prefix.
  }
  return rebuildResponse(response, replayPrefixedStream(prefix, reader, done), {
    headers: streamingHeaders(response.headers),
  });
}
