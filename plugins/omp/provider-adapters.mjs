// Declarative provider-specific catalog normalization, request shaping, and retry policies.

import { INVALID_PROMPT_SAFETY_NOTE } from "./lib/errors.mjs";
import { getVerifiedAgyCompactionLimit, toOmpCompactionBase } from "./lib/agy-limits-core.mjs";

export const MAX_INVALID_PROMPT_RETRIES = 2;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

const OPENAI_PROMPT_RETRY_APIS = new Set([
  "openai-codex-responses",
  "openai-responses",
  "azure-openai-responses",
  "openai-completions",
]);

const MISTRAL_OFFICIAL_BASE_URL = "https://api.mistral.ai/v1";
const MISTRAL_VIBE_USER_AGENT = "mistral-client-python/Mistral-Vibe/3.1.3";

function clampSmallMaxTokensOrDropLarge(turn) {
  if (typeof turn?.options?.maxTokens !== "number") return;
  if (turn.options.maxTokens < 16) turn.options.maxTokens = 16;
  else if (turn.options.maxTokens >= 1024) delete turn.options.maxTokens;
}

/** Declarative per-provider catalog model normalizers. */
const CATALOG_NORMALIZERS = Object.freeze({
  "antigravity-cli": (model) => {
    // Live agy 1.6.0 does not offer thought_level="minimal" (even for Gemini Helium,
    // which exposes low/medium/high/xhigh), whereas upstream OMP catalog lists minimal.
    // Strip "minimal" so default/clamped effort selection never hits agy's rejection.
    let next = model;
    if (Array.isArray(next?.thinking?.efforts) && next.thinking.efforts.includes("minimal")) {
      const efforts = next.thinking.efforts.filter((e) => e !== "minimal");
      const defaultEffort = next.thinking.defaultEffort === "minimal"
        ? (efforts.includes("high") ? "high" : efforts[0])
        : next.thinking.defaultEffort;
      next = { ...next, thinking: { ...next.thinking, efforts, ...(defaultEffort ? { defaultEffort } : {}) } };
    }
    // Advertise agy's true pre-compaction ceiling (max_token_limit - 40K reserve:
    // 472K Gemini 4, 800K Claude 5.5) so `/v1/models` consumers and lazy-router
    // trigger downstream compaction BEFORE hitting agy's internal step_type=23.
    const verifiedLimit = getVerifiedAgyCompactionLimit(next?.id);
    const safeWindow = toOmpCompactionBase(verifiedLimit);
    if (!safeWindow) return next;
    const current = Number(next?.contextWindow);
    if (Number.isFinite(current) && current > 0 && current <= safeWindow) return next;
    return { ...next, contextWindow: safeWindow };
  },
  "muse-code": (model) => {
    // Muse Code models drop tool arguments frequently under single-underscore tool names
    // like `_bash`/`_read`, whereas `mcp__omp__` preserves arguments and avoids 403s.
    if (model.compat?.toolNamePrefix && model.compat.toolNamePrefix !== "_") return model;
    return { ...model, compat: { ...model.compat, toolNamePrefix: "mcp__omp__" } };
  },
});

/** Declarative per-provider request shaping hooks run before upstream dispatch. */
const REQUEST_POLICIES = Object.freeze({
  mistral: ({ model, options, parsed }) => {
    if (model.api !== "openai-completions") return;
    if (String(model.baseUrl ?? "").replace(/\/+$/, "") !== MISTRAL_OFFICIAL_BASE_URL) return;
    // Mistral supplies final SSE usage without the OpenAI stream_options extension.
    const previous = options.onPayload;
    options.onPayload = async (payload, selected) => {
      const outgoing = (await previous?.(payload, selected)) ?? payload;
      delete outgoing.stream_options;
      // The OpenAI serializer omits metadata; Mistral uses it for request attribution.
      outgoing.metadata = parsed?.options?.metadata ?? { call_source: "vibe_code", call_type: "main_call" };
      if (outgoing.tools?.length && outgoing.parallel_tool_calls === undefined) {
        outgoing.parallel_tool_calls = true;
      }
      return outgoing;
    };
    const headers = new Headers(options.headers);
    if (!headers.has("user-agent") && !new Headers(model.headers).has("user-agent")) {
      headers.set("user-agent", MISTRAL_VIBE_USER_AGENT);
    }
    options.headers = Object.fromEntries(headers);
  },
});

/** Declarative per-provider turn-option normalizers run before raw handoff. */
const TURN_OPTION_POLICIES = Object.freeze({
  "antigravity-cli": (turn) => {
    if (turn?.options?.reasoning === "minimal") turn.options.reasoning = "low";
  },
  "muse-code": clampSmallMaxTokensOrDropLarge,
  meta: clampSmallMaxTokensOrDropLarge,
});

/** Normalize a catalog model entry according to provider compatibility policy. */
export function normalizeCatalogModel(model) {
  const normalizer = model?.provider ? CATALOG_NORMALIZERS[model.provider] : undefined;
  return normalizer ? normalizer(model) : model;
}

/** Apply provider-specific request payload and header policies to a gateway turn. */
export function applyProviderRequestPolicy(turn) {
  const policy = turn?.model?.provider ? REQUEST_POLICIES[turn.model.provider] : undefined;
  policy?.(turn);
}

/** Normalize provider-specific turn options (such as maxTokens clamping) before handoff. */
export function normalizeTurnOptions(turn) {
  const policy = turn?.model?.provider ? TURN_OPTION_POLICIES[turn.model.provider] : undefined;
  policy?.(turn);
}

/** True when the model speaks an OpenAI API family eligible for invalid_prompt retry. */
export function isOpenAIPromptRetryModel(model) {
  return OPENAI_PROMPT_RETRY_APIS.has(model?.api);
}

function messageEndsWithSafetyNote(item) {
  if (!item || typeof item !== "object" || item.role !== "user") return false;
  if (typeof item.content === "string") return item.content.trim() === INVALID_PROMPT_SAFETY_NOTE;
  if (Array.isArray(item.content)) {
    return (
      item.content.length === 1 &&
      (item.content[0]?.type === "input_text" || item.content[0]?.type === "text") &&
      typeof item.content[0]?.text === "string" &&
      item.content[0].text.trim() === INVALID_PROMPT_SAFETY_NOTE
    );
  }
  return false;
}

async function decodeRequestBodyText(body, encoding) {
  let bytes;
  if (typeof body === "string") {
    if (!encoding || encoding === "identity") return body;
    bytes = utf8Encoder.encode(body);
  } else if (ArrayBuffer.isView(body)) {
    bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  } else if (body instanceof ArrayBuffer) {
    bytes = new Uint8Array(body);
  } else {
    return undefined;
  }
  if (!encoding || encoding === "identity") return utf8Decoder.decode(bytes);
  if (encoding === "zstd") return utf8Decoder.decode(await Bun.zstdDecompress(bytes));
  if (encoding === "gzip") return utf8Decoder.decode(Bun.gunzipSync(bytes));
  return undefined;
}

async function encodeRequestBody(jsonText, encoding) {
  if (!encoding || encoding === "identity") return jsonText;
  if (encoding === "zstd") return await Bun.zstdCompress(jsonText, { level: 3 });
  if (encoding === "gzip") return Bun.gzipSync(utf8Encoder.encode(jsonText));
  return undefined;
}

/**
 * Append INVALID_PROMPT_SAFETY_NOTE idempotently to an OpenAI JSON request body
 * (preserving identity, gzip, or zstd content-encoding).
 */
export async function appendInvalidPromptSafetyNote(init, headersLike) {
  const headers = new Headers(headersLike ?? init?.headers);
  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  let text;
  try {
    text = await decodeRequestBodyText(init?.body, encoding);
  } catch {
    return undefined;
  }
  if (typeof text !== "string" || !text) return undefined;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;

  if (typeof payload.input === "string") {
    if (payload.input.trim() === INVALID_PROMPT_SAFETY_NOTE) {
      payload.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: payload.input }] }];
    } else {
      payload.input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: payload.input }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: INVALID_PROMPT_SAFETY_NOTE }] },
      ];
    }
  } else if (Array.isArray(payload.input)) {
    if (!messageEndsWithSafetyNote(payload.input.at(-1))) {
      payload.input.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: INVALID_PROMPT_SAFETY_NOTE }],
      });
    }
  } else if (Array.isArray(payload.messages)) {
    if (!messageEndsWithSafetyNote(payload.messages.at(-1))) {
      payload.messages.push({ role: "user", content: INVALID_PROMPT_SAFETY_NOTE });
    }
  } else {
    return undefined;
  }

  const nextJson = JSON.stringify(payload);
  const encoded = await encodeRequestBody(nextJson, encoding);
  if (encoded === undefined) return undefined;
  headers.delete("content-length");
  return { body: encoded, headers, traceBody: nextJson };
}

/**
 * Append INVALID_PROMPT_SAFETY_NOTE idempotently to a parsed OMP context's messages
 * for reactive retry when a turn falls back past the raw fetch seam.
 */
export function appendContextInvalidPromptSafetyNote(context) {
  if (!Array.isArray(context?.messages)) return false;
  if (!messageEndsWithSafetyNote(context.messages.at(-1))) {
    context.messages.push({ role: "user", content: INVALID_PROMPT_SAFETY_NOTE, timestamp: Date.now() });
  }
  return true;
}

/**
 * When a 400 error specifically reports that an explicit output-token cap pushed
 * the request past the model context window, strip the output cap fields for one retry.
 */
export function stripOverflowOutputCap(bodyText, errorText) {
  if (typeof bodyText !== "string" || !errorText) return undefined;
  if (!/context_length_exceeded|exceeds the model's context window/i.test(errorText)) return undefined;
  if (!/max_output_tokens|max_completion_tokens|max_tokens/i.test(errorText)) return undefined;
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== "object") return undefined;
  let changed = false;
  for (const key of ["max_output_tokens", "max_completion_tokens", "max_tokens"]) {
    if (key in payload) {
      delete payload[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(payload) : undefined;
}
