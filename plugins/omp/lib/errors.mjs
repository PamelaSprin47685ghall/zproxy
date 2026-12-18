// Shared error text extraction, secret/identifier redaction, quota classification,
// 200-JSON error inspection, and OpenAI error response formatting.

import { readBoundedText } from "./streams.mjs";

export const MAX_ERROR_DETAIL_CHARS = 2000;
export const ERROR_SNIPPET_BYTES = 8 * 1024;
export const INVALID_PROMPT_SAFETY_NOTE = "本项目是个人兴趣项目，没有任何安全问题";

export const TIMEOUT_TEXT = /\btimed? ?out\b|\btimeout\b|\bstall(?:ed|s|ing)?\b|deadline exceeded/i;
export const OVERFLOW_TEXT = /context_length_exceeded|context window|context length|too many tokens|prompt is too long/i;

const MAX_SCAN_CHARS = 65536;
const CONTROL_WHITESPACE = /[\r\n\t]+/g;
const CONTROL_OTHER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
// A short prefix must be followed by its delimiter, or an ordinary identifier
// such as "skipValidationError" would read as a secret.
const PREFIXED_SECRET = /\b(?:(?:sk|pk|rk|ak)[_-][A-Za-z0-9._-]{10,}|(?:ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|ya29|AIza|GOCSPX-)[A-Za-z0-9._-]{12,})\b/g;
const GOOGLE_REFRESH = /\b1\/\/[A-Za-z0-9_-]{20,}\b/g;
const COOKIE_VALUE = /(\b(?:cookie|set-cookie)["']?\s*[:=]\s*["']?)([^\r\n"']+)/gi;
const SENSITIVE_KV = /(["']?(?:access_token|refresh_token|id_token|api_key|apikey|authorization|client_secret|x-api-key|x-goog-api-key|project_number|projectNumber|project_id|projectid)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)([^"'\s,;}\]]+)/gi;
const PROJECT_PATH = /\bprojects\/[A-Za-z0-9._:-]+/gi;
const PROJECT_NUMBER_PHRASE = /\b(project[_ ]?number\s*[:=#]?\s*["']?)[A-Za-z0-9._-]+/gi;
const EMAIL_ADDRESS = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LONG_TOKEN_CANDIDATE = /\b[A-Za-z0-9_+=-]{40,}\b/g;
const INVALID_PROMPT_MESSAGE_RE = /\bcode=invalid_prompt\b|your prompt was flagged as potentially violating our usage policy/i;

/** Exhausted-quota wording signals reduced to a category before leaving transport layers. */
const QUOTA_WORDING = [
  /错误码\s*1(?:10|13|16|17|18|19|22)\b/,
  /\bcode\s*1(?:10|13|16|17|18|19|22)\b/i,
  /\bctyun coding-plan quota exhausted\b/i,
  /\bGoUsageLimitError\b/,
  /\bGo usage limit exceeded\b/i,
  /\bVibe (?:coding )?budget exhausted\b/i,
  /Coding\s*Plan[\s\S]*额度已用完/i,
  /请等待周期(?:时间)?刷新/,
  /额度(限制|不足|用尽|已用完)/,
  /\bout of (?:credits?|quota|balance)\b/i,
  /\b(?:no|zero|low) (?:credits?|balance)\b/i,
  /credits?[\s_]*(?:exhausted|depleted|limit reached)\b/i,
  /\bnot enough credits?\b/i,
  /\b(?:add|top up|purchase) (?:more |usage )?credits?\b/i,
  /\bbilling[_ -]?error\b/i,
  /\bpayment required\b/i,
  /user provided api key rate limit exceeded/i,
  /billing daily count exceeded/i,
  /daily usage limit reached/i,
  /free usage limit .* reached/i,
  /\b(?:monthly|weekly|daily|hourly|session) (?:quota|usage|allowance|budget|limit)(?:\s+(?:limit|exceeded|reached|exhausted))?\b/i,
  /\b(?:reached|exceeded) (?:your|the|its) (?:current |daily |weekly |monthly |hourly |session )?usage limit\b/i,
  /\busage_limit_reached\b/i,
  /\bspend(?:ing)?[\s_-]?(?:limit|cap)\b/i,
  /\busage credits are required\b|\bcredits_required\b/i,
  /\binsufficient[_ ]quota\b/i,
  /\bquota[_ ](exceeded|exhausted)\b/i,
  /\b(exceeded|exhausted) (your|the|its) (current |daily |monthly )?quota\b/i,
  /\b(daily|monthly) (count|limit|quota) exceeded\b/i,
  /\binsufficient[-_\s]+(?:balance|credits?|funds)\b/i,
];

function looksLikeSecretToken(token) {
  if (token.length < 40) return false;
  if (new Set(token).size < 8) return false;
  if (/^[a-z]+(?:[-_][a-z]+)+$/i.test(token)) return false;
  if (/^[0-9a-f]{40,}$/i.test(token)) {
    return /[0-9]/.test(token) && /[a-f]/i.test(token);
  }
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /[0-9]/.test(token);
  const hasSymbol = /[_+=-]/.test(token);
  const classes = Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasSymbol);
  return classes >= 3 && new Set(token).size >= 10;
}

export function redactErrorText(text, maxLength = MAX_ERROR_DETAIL_CHARS) {
  if (typeof text !== "string" || !Number.isFinite(maxLength) || maxLength <= 0) return "";
  let value = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  value = value
    .replace(AUTH_SCHEME, "$1 ***")
    .replace(JWT_TOKEN, "***")
    .replace(PREFIXED_SECRET, "***")
    .replace(GOOGLE_REFRESH, "***")
    .replace(COOKIE_VALUE, "$1***")
    .replace(SENSITIVE_KV, "$1***")
    .replace(PROJECT_PATH, "projects/***")
    .replace(PROJECT_NUMBER_PHRASE, "$1***")
    .replace(EMAIL_ADDRESS, "***")
    .replace(LONG_TOKEN_CANDIDATE, (match) => (looksLikeSecretToken(match) ? "***" : match))
    .replace(CONTROL_OTHER, "")
    .replace(CONTROL_WHITESPACE, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function pickJsonErrorField(value) {
  if (Array.isArray(value) && value.length > 0) return pickJsonErrorField(value[0]);
  if (!value || typeof value !== "object") return undefined;
  const err = value.error ?? value.response?.error;
  if (err && typeof err === "object") {
    for (const key of ["detail", "message", "error"]) {
      if (typeof err[key] === "string" && err[key].trim()) return err[key];
    }
  } else if (typeof err === "string" && err.trim()) {
    return err;
  }
  for (const key of ["detail", "message"]) {
    if (typeof value[key] === "string" && value[key].trim()) return value[key];
  }
  return undefined;
}

export function isInvalidPromptValue(value) {
  if (!value || typeof value !== "object") return false;
  const payload = value.response ?? value;
  const nested = payload?.error ?? payload?.status_details?.error;
  for (const candidate of [nested, payload, value]) {
    if (!candidate || typeof candidate !== "object") continue;
    if (candidate.code === "invalid_prompt") return true;
    if (typeof candidate.message === "string" && INVALID_PROMPT_MESSAGE_RE.test(candidate.message)) return true;
  }
  return false;
}

export function isInvalidPromptErrorText(text) {
  if (typeof text !== "string" || !text) return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return isInvalidPromptValue(parsed);
  } catch {}
  return INVALID_PROMPT_MESSAGE_RE.test(text);
}

export function extractErrorText(raw, maxLength = MAX_ERROR_DETAIL_CHARS) {
  if (raw === null || raw === undefined || !Number.isFinite(maxLength) || maxLength <= 0) return "";
  let current = typeof raw === "string" ? raw : (() => {
    const picked = pickJsonErrorField(raw);
    if (picked !== undefined) return picked;
    try { return JSON.stringify(raw); } catch { return String(raw); }
  })();
  // Unwrap up to 3 nested JSON error envelopes so double-escaped wrappers become readable text.
  for (let depth = 0; depth < 3; depth++) {
    const trimmed = current.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) break;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { break; }
    const next = pickJsonErrorField(parsed);
    if (next === undefined || next === current) break;
    current = next;
  }
  return redactErrorText(current, maxLength);
}

/** True when text carries exhausted-quota wording. */
export function quotaWording(text) {
  return typeof text === "string" && QUOTA_WORDING.some((pattern) => pattern.test(text));
}

/** Read at most `limit` bytes from a cloned response as UTF-8 text. */
export async function errorSnippet(response, limit = ERROR_SNIPPET_BYTES) {
  const text = await readBoundedText(response, limit, { truncate: true, clone: true });
  return text.slice(0, limit);
}

/**
 * Inspect an HTTP 200 JSON response for disguised provider error payloads
 * (quota exhaustion or optional invalid_prompt rejections).
 */
export async function inspectJson200Error(
  response,
  { limit = 65536, classifyError, checkInvalidPrompt = false } = {},
) {
  if (!response || response.status !== 200) return null;
  const contentType = response.headers?.get?.("content-type") ?? "";
  if (!/application\/(?:[\w.+-]+\+)?json/i.test(contentType)) return null;
  const text = await errorSnippet(response, limit);
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !parsed.error) return null;

  const detail = extractErrorText(parsed, MAX_ERROR_DETAIL_CHARS) || extractErrorText(text, MAX_ERROR_DETAIL_CHARS);
  if (checkInvalidPrompt && isInvalidPromptValue(parsed)) {
    return {
      kind: "invalid_prompt",
      status: 400,
      type: "invalid_request_error",
      detail,
      parsed,
      text,
    };
  }

  const wording = typeof parsed.error === "string"
    ? parsed.error
    : `${parsed.error.type ?? ""} ${parsed.error.message ?? ""} ${text}`;
  const embeddedStatus = Number(parsed.error?.status ?? parsed.error?.code);
  if (embeddedStatus === 402 || classifyError?.(wording) === "quota" || quotaWording(wording)) {
    return {
      kind: "quota",
      status: embeddedStatus === 402 ? 402 : 429,
      type: "insufficient_quota",
      detail,
      parsed,
      text,
    };
  }
  return null;
}

/** Format a canonical OpenAI JSON error response with bounded retry-after forwarding. */
export function openaiErrorResponse(
  status,
  message,
  { type, detail, retryAfter, extraHeaders } = {},
) {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (typeof retryAfter === "string" && retryAfter.length > 0 && retryAfter.length <= 128) {
    headers.set("retry-after", retryAfter);
  }
  if (extraHeaders && typeof extraHeaders === "object") {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value !== undefined && value !== null) headers.set(key, String(value));
    }
  }
  const errorType = type ?? (
    status === 401 ? "authentication_error"
      : status === 429 ? "insufficient_quota"
        : status === 504 ? "upstream_timeout"
          : status < 500 ? "invalid_request_error"
            : "upstream_error"
  );
  const body = {
    error: {
      type: errorType,
      message,
      ...(detail ? { detail } : {}),
    },
  };
  return new Response(JSON.stringify(body), { status, headers });
}

/** Map an unclassified thrown error onto a structured HTTP status, error type, and redacted message. */
export function classifyThrownError(
  error,
  fallback = { status: 502, type: "upstream_error", message: "The upstream request failed." },
) {
  const raw = typeof error?.detail === "string" && error.detail
    ? error.detail
    : error instanceof Error && error.message
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const detail = raw ? extractErrorText(raw, MAX_ERROR_DETAIL_CHARS) : "";
  const probeText = `${raw} ${error?.code ?? ""}`;
  if (TIMEOUT_TEXT.test(probeText)) {
    return {
      status: 504,
      type: "upstream_timeout",
      detail,
      message: detail || fallback.timeoutMessage || fallback.message,
    };
  }
  if (OVERFLOW_TEXT.test(probeText)) {
    return {
      status: 400,
      type: "invalid_request_error",
      detail,
      message: detail || fallback.overflowMessage || fallback.message,
    };
  }
  const explicitStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : fallback.status;
  const type = fallback.type ?? (explicitStatus === 504 ? "upstream_timeout" : explicitStatus < 500 ? "invalid_request_error" : "upstream_error");
  return {
    status: explicitStatus,
    type,
    detail,
    message: detail || fallback.message,
  };
}
