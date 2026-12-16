// Pure verified Antigravity CLI (`agy`) compaction limits, safe advertised
// context windows, token projection, and standard 400 overflow error builder.
// Zero subsystem coupling: shared by `provider-adapters.mjs` and `agy-fix/`.

export const AGY_CHECKPOINT_STEP_TYPE = 23;


/**
 * Safety headroom subtracted from agy's `max_token_limit` when advertising
 * effective context windows and projecting into `omp` compaction bases.
 * Matches agy's own single-turn reserve (`0x9c40` = 40,000 in
 * `ClampCheckpointConfigForModelInfo`).
 */
export const AGY_COMPACTION_SAFETY_MARGIN_TOKENS = 40_000;

/**
 * Tight jitter buffer below agy's hard `max_token_limit` where zproxy's
 * synchronous pre-flight overflow guard refuses the request with HTTP 400
 * `context_length_exceeded` so downstream clients compact instead of hitting
 * agy's low-quality `step_type = 23` compaction.
 */
export const AGY_OVERFLOW_GUARD_BUFFER_TOKENS = 4_096;

/**
 * Empirically measured `agy` built-in overhead (built-in system prompt,
 * workspace skills, native `manage_task` schema, and step framing) plus local
 * UTF-8 bytes-per-token ratio (~3.1 B/tok measured across live `gen_metadata`).
 */
export const AGY_BUILTIN_OVERHEAD_TOKENS = 25_000;
export const AGY_ESTIMATOR_BYTES_PER_TOKEN = 3.1;
export const AGY_IMAGE_ESTIMATE_TOKENS = 1_024;

// Verified exact `max_token_limit` values from `agy 1.5.30` `model_profiles` +
// `models` aliases + `base.checkpoint-variant = "claude-1m_840k"` + live DBs.
// Unverified models are intentionally omitted (never guessed).
export const VERIFIED_ANTIGRAVITY_LIMITS = Object.freeze({
  "gemini-4-neon": 512_000,
  "gemini-4-hydrogen": 512_000,
  "gemini-4-carbon": 512_000,
  "claude-opus-5-5": 840_000,
  "claude-sonnet-5-5": 840_000,
});

export function isAgyModel(model) {
  return Boolean(model && typeof model === "object" && model.api === "antigravity-acp");
}

export function normalizeAgyModelId(modelId) {
  if (typeof modelId !== "string") return "";
  return modelId.trim().toLowerCase().replace(/@default$/u, "");
}

export function isAgyNonGemini(model) {
  if (!isAgyModel(model) || model.provider !== "antigravity-cli") return false;
  const id = normalizeAgyModelId(model.id);
  return Boolean(id) && !/^gemini(?:-|$)/u.test(id);
}

export function isAgyOpus55(model) {
  return isAgyModel(model) && model.provider === "antigravity-cli" &&
    normalizeAgyModelId(model.id).replace(/-(?:low|medium|high|xhigh)$/u, "") === "claude-opus-5-5";
}

export function toOmpCompactionBase(agyLimit) {
  if (!Number.isSafeInteger(agyLimit) || agyLimit <= 0) return undefined;
  return Math.max(64_000, agyLimit - AGY_COMPACTION_SAFETY_MARGIN_TOKENS);
}

/**
 * Return the verified static `agy` `max_token_limit` for `modelId`, or
 * `undefined` when unverified (caller should rely on live `gen_metadata`).
 */
export function getVerifiedAgyCompactionLimit(modelId) {
  const norm = normalizeAgyModelId(modelId);
  if (!norm) return undefined;
  if (Object.hasOwn(VERIFIED_ANTIGRAVITY_LIMITS, norm)) {
    return VERIFIED_ANTIGRAVITY_LIMITS[norm];
  }
  const stripped = norm.replace(/-(?:low|medium|high|xhigh)$/u, "");
  if (stripped !== norm && Object.hasOwn(VERIFIED_ANTIGRAVITY_LIMITS, stripped)) {
    return VERIFIED_ANTIGRAVITY_LIMITS[stripped];
  }
  return undefined;
}

/**
 * Compute byte/image stats of a single OMP message (excluding raw base64 bytes
 * of inline images, which are counted per image to avoid false overflows).
 */
export function measureMessageLoad(message) {
  let bytes = 0;
  let images = 0;
  if (!message || typeof message !== "object") return { bytes, images };
  const content = message.content;
  if (typeof content === "string") {
    bytes += Buffer.byteLength(content, "utf8");
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" && typeof part.text === "string") {
        bytes += Buffer.byteLength(part.text, "utf8");
      } else if (part.type === "thinking" && typeof part.thinking === "string") {
        bytes += Buffer.byteLength(part.thinking, "utf8");
      } else if (part.type === "image") {
        images += 1;
      } else if (part.type === "toolCall") {
        bytes += Buffer.byteLength(String(part.name ?? ""), "utf8") + 32;
        try {
          bytes += Buffer.byteLength(JSON.stringify(part.arguments ?? {}), "utf8");
        } catch {}
      }
    }
  }
  return { bytes, images };
}

/**
 * Estimate how many context tokens `agy`'s internal `1.9.10.1` checkpoint
 * estimator will assign to `context` (already XML-encoded or raw), optionally
 * anchored to a live `observedBaseTokens` measurement for a matching prefix.
 */
export function estimateAgyContextTokens({
  systemText = "",
  messages = [],
  observedBaseTokens = 0,
  observedMessageCount = 0,
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (
    typeof observedBaseTokens === "number" &&
    observedBaseTokens > 0 &&
    Number.isInteger(observedMessageCount) &&
    observedMessageCount > 0 &&
    list.length > observedMessageCount
  ) {
    let deltaBytes = 0;
    let deltaImages = 0;
    for (let i = observedMessageCount; i < list.length; i += 1) {
      const load = measureMessageLoad(list[i]);
      deltaBytes += load.bytes;
      deltaImages += load.images;
    }
    return (
      observedBaseTokens +
      Math.ceil(deltaBytes / AGY_ESTIMATOR_BYTES_PER_TOKEN) +
      deltaImages * AGY_IMAGE_ESTIMATE_TOKENS
    );
  }

  let totalBytes = typeof systemText === "string" ? Buffer.byteLength(systemText, "utf8") : 0;
  let totalImages = 0;
  for (const msg of list) {
    const load = measureMessageLoad(msg);
    totalBytes += load.bytes;
    totalImages += load.images;
  }
  return (
    AGY_BUILTIN_OVERHEAD_TOKENS +
    Math.ceil(totalBytes / AGY_ESTIMATOR_BYTES_PER_TOKEN) +
    totalImages * AGY_IMAGE_ESTIMATE_TOKENS
  );
}

/**
 * Construct a standard HTTP 400 `context_length_exceeded` error whose wording
 * satisfies:
 *  - `auth-gateway` `classifyGatewayError` (`status: 400` -> `invalid_request_error`)
 *  - `lazy-router` `requestContextRequirement` (`maximum context length is N tokens` / `messages resulted in M tokens`)
 *  - `omp` `isContextOverflow`, Claude Code, OpenCode, and OpenAI SDK clients.
 */
export function makeAgyContextOverflowError({
  effectiveLimit,
  projectedTokens,
  agyLimit,
  ProviderHttpError = null,
}) {
  const maxCtx = Number.isSafeInteger(effectiveLimit) && effectiveLimit > 0 ? effectiveLimit : agyLimit;
  const actual = Math.max(Math.ceil(projectedTokens), maxCtx + 1);
  const message =
    `context_length_exceeded: This model's maximum context length is ${maxCtx} tokens. ` +
    `However, your messages resulted in ${actual} tokens. Please compact or reduce the conversation length.`;
  if (typeof ProviderHttpError === "function") {
    return new ProviderHttpError(message, 400, { code: "context_length_exceeded" });
  }
  return Object.assign(new Error(message), {
    name: "ProviderHttpError",
    status: 400,
    code: "context_length_exceeded",
  });
}
