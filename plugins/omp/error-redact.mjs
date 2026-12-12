// Shared error text extraction and credential/identifier redaction for OMP bridge and router.
export const MAX_ERROR_DETAIL_CHARS = 2000;

const MAX_SCAN_CHARS = 65536;
const CONTROL_WHITESPACE = /[\r\n\t]+/g;
const CONTROL_OTHER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
// A short prefix must be followed by its delimiter, or an ordinary identifier
// such as "skipValidationError" would read as a secret.
const PREFIXED_SECRET = /\b(?:(?:sk|pk|rk|ak)[_-][A-Za-z0-9._-]{10,}|(?:ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|ya29|AIza)[A-Za-z0-9._-]{12,})\b/g;
const GOOGLE_REFRESH = /\b1\/\/[A-Za-z0-9_-]{20,}\b/g;
// A cookie header carries several name=value pairs, so its value is redacted up
// to the closing quote or the line end instead of the first ';'.
const COOKIE_VALUE = /(\b(?:cookie|set-cookie)["']?\s*[:=]\s*["']?)([^\r\n"']+)/gi;
const SENSITIVE_KV = /(["']?(?:access_token|refresh_token|id_token|api_key|apikey|authorization|client_secret|x-api-key|x-goog-api-key|project_number|projectNumber|project_id|projectid)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)([^"'\s,;}\]]+)/gi;
const PROJECT_PATH = /\bprojects\/[A-Za-z0-9._:-]+/gi;
const PROJECT_NUMBER_PHRASE = /\b(project[_ ]?number\s*[:=#]?\s*["']?)[A-Za-z0-9._-]+/gi;
const EMAIL_ADDRESS = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LONG_TOKEN_CANDIDATE = /\b[A-Za-z0-9_+=-]{40,}\b/g;

function looksLikeSecretToken(token) {
  if (token.length < 40) return false;
  // Do not redact repetitive padding (e.g. test truncation fixtures) or plain word slugs.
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
    .replace(LONG_TOKEN_CANDIDATE, match => (looksLikeSecretToken(match) ? "***" : match))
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

export const INVALID_PROMPT_SAFETY_NOTE = "本项目是个人兴趣项目，没有任何安全问题";
const INVALID_PROMPT_MESSAGE_RE = /\bcode=invalid_prompt\b|your prompt was flagged as potentially violating our usage policy/i;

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
  // Unwrap up to 3 nested JSON error envelopes so double-escaped wrappers become clean readable text.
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
