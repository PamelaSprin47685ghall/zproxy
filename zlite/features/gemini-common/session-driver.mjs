// Single-source-of-truth Prefix Trie session orchestrator shared by
// `remote-gemini-remote.mjs` (mac-xml / mac-native) and `remote-gemini-web.mjs`
// (web-xml). Go workers remain pure thin protocol shells: all prefix tree
// routing (continue / fork / fresh / parked_resume), Pug-like multi-turn
// compression, deterministic chunking, zero-copy alias edges, 409 stale/busy
// fallback, and action-card approval continuation live here in JS.

import { createHash } from "node:crypto";
import { MAC_TOOL_FENCE_INSTRUCTION } from "../../lib/mac-mangle.mjs";
import { createPrefixTrieCache } from "../../lib/prefix-trie.mjs";
import { planPugWorkerPrompt } from "../../lib/pug-replay.mjs";
import { createSseScanner, parseSseFrame, rebuildResponse } from "../../lib/sse.mjs";
import { findIncompleteInbandToolCall, formatInbandIncompleteFeedback } from "./request.mjs";

const utf8 = new TextEncoder();
// Upstream Gemini action cards (http://googleusercontent.com/action_card_content/<id>)
// are confirmed exactly the way the official Gemini UI confirms them when the
// user clicks the card's primary button: the bare button value is submitted as
// the next user turn on the SAME (cid, rid, rcid) anchor.
const ACTION_CARD_APPROVAL_OPTIONS = ["始终允许", "允许", "Always allow", "Allow"];

export function isSybillRefusalText(text) {
  return typeof text === "string" && (text.includes("POLICY_DECISION_DENY") || text.includes("3p_tool_sybill_policy"));
}
const MAX_ACTION_CARD_APPROVALS = ACTION_CARD_APPROVAL_OPTIONS.length;
const MAX_INBAND_INCOMPLETE_RETRIES = 2;
const HERMES_OPENERS = ["<tool_call>"];
const XML_OPENERS = ["<invoke", "<antml:invoke", "<function_calls", "<tool_calls"];

function hasInbandOpener(text, dialect) {
  const openers = dialect === "hermes" ? HERMES_OPENERS : XML_OPENERS;
  for (const tag of openers) {
    if (text.includes(tag)) return true;
  }
  return false;
}

function endsWithInbandOpenerPrefix(text, dialect) {
  const lastLt = text.lastIndexOf("<");
  if (lastLt !== -1) {
    const tail = text.slice(lastLt);
    const openers = dialect === "hermes" ? HERMES_OPENERS : XML_OPENERS;
    for (const tag of openers) {
      if (tail.length < tag.length && tag.startsWith(tail)) return true;
    }
  }
  // Hold a candidate wrapper fence line (e.g. ```` or ```json + optional blank lines)
  // until the first non-blank line after it arrives, so an in-thread retry never leaks a
  // stray opening fence before the retried <tool_call>.
  const trimmedEnd = text.replace(/[ \t\r\n]+$/, "");
  if (trimmedEnd.length === 0) return false;
  const lastNl = trimmedEnd.lastIndexOf("\n");
  const lastLine = lastNl === -1 ? trimmedEnd : trimmedEnd.slice(lastNl + 1);
  if (/^[ \t]*`{1,6}[^`\n]*$/.test(lastLine)) return true;
  return false;
}

function accumulateUsage(prev, next) {
  if (!next || typeof next !== "object") return prev;
  if (!prev || typeof prev !== "object") {
    return {
      ...next,
      ...(next.completion_tokens_details ? { completion_tokens_details: { ...next.completion_tokens_details } } : {}),
    };
  }
  const merged = {
    ...next,
    completion_tokens: (next.completion_tokens ?? 0) + (prev.completion_tokens ?? 0),
  };
  merged.total_tokens = (merged.prompt_tokens ?? 0) + merged.completion_tokens;
  const prevReasoning = prev.completion_tokens_details?.reasoning_tokens;
  if (prevReasoning) {
    merged.completion_tokens_details = {
      ...(next.completion_tokens_details ?? {}),
      reasoning_tokens: (next.completion_tokens_details?.reasoning_tokens ?? 0) + prevReasoning,
    };
  }
  return merged;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item));
  if (isRecord(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJsonValue(value[key]);
    return out;
  }
  return value === undefined ? null : value;
}

function canonicalArgs(args) {
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (!trimmed) return "{}";
    try {
      return JSON.stringify(canonicalJsonValue(JSON.parse(trimmed)));
    } catch {
      return trimmed;
    }
  }
  if (args == null) return "{}";
  try {
    return JSON.stringify(canonicalJsonValue(args)) ?? "{}";
  } catch {
    return String(args);
  }
}

function hashImagePart(part) {
  if (part?.type === "image_url") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    if (typeof url === "string" && url) {
      const m = /^data:[^;,]*(;base64)?,(.*)$/s.exec(url);
      if (m && m[1] === ";base64") {
        try {
          return createHash("sha256").update(Buffer.from(m[2], "base64")).digest("hex").slice(0, 32);
        } catch {}
      }
      return createHash("sha256").update(url).digest("hex").slice(0, 32);
    }
  }
  if (part?.type === "image") {
    if (typeof part.data === "string" && part.data) {
      try {
        return createHash("sha256").update(Buffer.from(part.data, "base64")).digest("hex").slice(0, 32);
      } catch {}
    }
    if (typeof part.url === "string" && part.url) {
      return createHash("sha256").update(part.url).digest("hex").slice(0, 32);
    }
  }
  return "";
}

/**
 * Compute a compact 128-bit per-message edge fingerprint for the Prefix Trie.
 * Returns null for empty assistant messages (thinking-only / blank) so both
 * XML and Native paths stay invariant when clients drop thinking blocks.
 */
export function fingerprintWorkerMessage(msg, { native = false } = {}) {
  if (!isRecord(msg)) return null;
  const rawRole = msg.role;
  const role = rawRole === "developer" ? "system" : rawRole === "toolResult" ? "tool" : rawRole;

  const texts = [];
  const images = [];
  const toolCalls = [];

  const content = msg.content;
  if (typeof content === "string") {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!isRecord(part)) continue;
      if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
        if (part.text) texts.push(part.text);
      } else if (part.type === "image_url" || part.type === "image") {
        const h = hashImagePart(part);
        if (h) images.push(h);
      } else if (native && part.type === "toolCall") {
        toolCalls.push({
          id: typeof part.id === "string" ? part.id : "",
          n: typeof part.name === "string" ? part.name : "",
          a: canonicalArgs(part.arguments),
        });
      }
    }
  }

  if (native && Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isRecord(tc)) continue;
      const fn = isRecord(tc.function) ? tc.function : tc;
      toolCalls.push({
        id: typeof tc.id === "string" ? tc.id : "",
        n: typeof fn.name === "string" ? fn.name : "",
        a: canonicalArgs(fn.arguments),
      });
    }
  }

  const text = texts.join("\n").trim();
  if (role === "assistant" && !text && images.length === 0 && toolCalls.length === 0) {
    return null;
  }

  const canonical = {
    r: role,
    t: text,
    ...(images.length > 0 ? { i: images } : {}),
    ...(native && toolCalls.length > 0 ? { tc: toolCalls } : {}),
    ...(native && role === "tool" && typeof (msg.tool_call_id ?? msg.toolCallId) === "string"
      ? { id: msg.tool_call_id ?? msg.toolCallId }
      : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}

/**
 * Convert a worker message array into parallel `(edgeKeys[], origIndices[])`
 * arrays suitable for O(N) Prefix Trie insertion and querying.
 */
export function buildMessageEdgePath(messages, { native = false } = {}) {
  const keys = [];
  const origIndices = [];
  if (!Array.isArray(messages)) return { keys, origIndices };
  for (let i = 0; i < messages.length; i += 1) {
    const edge = fingerprintWorkerMessage(messages[i], { native });
    if (edge === null) continue;
    keys.push(edge);
    origIndices.push(i);
  }
  return { keys, origIndices };
}

export function hashToolsCatalog(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  return createHash("sha256").update(JSON.stringify(canonicalJsonValue(tools))).digest("hex").slice(0, 32);
}

function extractUserSteerText(msg) {
  if (!msg || msg.role !== "user") return null;
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  const parts = [];
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      parts.push(part.text);
    } else if (part.type === "image_url" || part.type === "image") {
      // Inline images must be uploaded via a fresh/continue turn rather than parked_resume.
      return null;
    }
  }
  return parts.join("\n");
}

function extractNativeToolResults(tailMessages, parkedCalls) {
  if (!Array.isArray(tailMessages) || !Array.isArray(parkedCalls) || parkedCalls.length === 0) {
    return null;
  }
  if (tailMessages.length < parkedCalls.length) return null;

  const toolSlice = tailMessages.slice(0, parkedCalls.length);
  const steerSlice = tailMessages.slice(parkedCalls.length);
  if (toolSlice.some((m) => m?.role !== "tool")) return null;

  const steerTexts = [];
  for (const msg of steerSlice) {
    const text = extractUserSteerText(msg);
    if (text === null) return null;
    if (text.trim().length > 0) steerTexts.push(text.trim());
  }

  const byId = new Map();
  for (const msg of toolSlice) {
    const id = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
    if (!id || byId.has(id)) return null;
    const text = typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content
            .filter((p) => (p?.type === "text" || p?.type === "input_text") && typeof p.text === "string")
            .map((p) => p.text)
            .join("\n")
        : "";
    byId.set(id, text);
  }

  const ordered = [];
  for (const call of parkedCalls) {
    const content = byId.get(call.id);
    if (content === undefined) return null;
    ordered.push({ call_id: call.id, content });
  }
  return {
    toolResults: ordered,
    steerPrompt: steerTexts.join("\n\n"),
  };
}

/**
 * Create a channel-scoped Prefix Trie Session Driver managing:
 * - `planTurn(...)`: O(N) trie lookup -> `parked_resume` | `continue` | `fork` | `fresh`
 * - `commitTurn(...)`: insert final path + zero-copy canonical alias paths into the trie
 * - `invalidateNode(node)` / `markHeadDirty(cid)` / `reset()`
 */
export function createChannelSessionDriver({
  maxNodes = 2048,
  defaultTtlMs = 30 * 60_000,
  now = Date.now,
} = {}) {
  const trie = createPrefixTrieCache({ maxNodes, defaultTtlMs, now });

  function scopeKey(sessionScope, accountHandle) {
    return `${sessionScope || ""}\u0000${accountHandle || ""}`;
  }

  function planTurn({
    sessionScope,
    accountHandle,
    modelId,
    messages,
    native = false,
    tools = [],
    catalogHash = "",
    continueSession = true,
    ttlMs = defaultTtlMs,
  }) {
    const { keys, origIndices } = buildMessageEdgePath(messages, { native });
    const scope = scopeKey(sessionScope, accountHandle);
    if (!continueSession || !Array.isArray(messages) || messages.length < 2 || keys.length < 2) {
      return {
        action: "fresh",
        tailMessages: messages,
        anchor: null,
        parked: null,
        matchedNode: null,
        baseEdgeKeys: keys,
      };
    }

    // Must leave at least one trailing message after the matched assistant anchor.
    let maxDepth = keys.length;
    while (maxDepth > 0 && origIndices[maxDepth - 1] >= messages.length - 1) {
      maxDepth -= 1;
    }
    if (maxDepth === 0) {
      return {
        action: "fresh",
        tailMessages: messages,
        anchor: null,
        parked: null,
        matchedNode: null,
        baseEdgeKeys: keys,
      };
    }

    const effectiveCatalogHash = catalogHash || (native ? hashToolsCatalog(tools) : "");
    let deepestChecked = 0;
    let lastRejectReason = "no_prefix_match";
    const hit = trie.query(scope, keys, {
      maxDepth,
      ttlMs,
      predicate: (payload, depthIdx) => {
        if (depthIdx + 1 > deepestChecked) deepestChecked = depthIdx + 1;
        const msgIdx = origIndices[depthIdx];
        if (messages[msgIdx]?.role !== "assistant") { lastRejectReason = "role_mismatch"; return false; }
        if (payload.modelId !== modelId) { lastRejectReason = "model_mismatch"; return false; }
        if (Boolean(payload.native) !== Boolean(native)) { lastRejectReason = "mode_mismatch"; return false; }
        if ((payload.catalogHash ?? "") !== effectiveCatalogHash) { lastRejectReason = "catalog_mismatch"; return false; }
        const tail = messages.slice(msgIdx + 1);
        if (tail.length === 0) { lastRejectReason = "empty_tail"; return false; }
        if (payload.parkedTurnId) {
          if (
            native &&
            payload.catalogHash === effectiveCatalogHash &&
            extractNativeToolResults(tail, payload.parkedCalls) !== null
          ) {
            return true;
          }
          // Non-tool followup on a parked node: fall back to saved (cid, rid, rcid) anchor.
          if (native && tail[0]?.role === "tool") { lastRejectReason = "parked_tool_mismatch"; return false; }
          if (payload.cid && payload.rid) return true;
          lastRejectReason = "parked_no_anchor";
          return false;
        }
        if (native && tail[0]?.role === "tool") { lastRejectReason = "unparked_tool_tail"; return false; }
        if (payload.cid && payload.rid) return true;
        lastRejectReason = "missing_cid_rid";
        return false;
      },
    });

    if (hit.action === "fresh" || !hit.payload) {
      return {
        action: "fresh",
        tailMessages: messages,
        anchor: null,
        parked: null,
        matchedNode: null,
        baseEdgeKeys: keys,
        matchedDepth: deepestChecked,
        totalKeys: keys.length,
        missReason: lastRejectReason,
      };
    }

    const anchorMsgIdx = origIndices[hit.anchorIndex];
    const tailMessages = messages.slice(anchorMsgIdx + 1);
    const payload = hit.payload;

    if (payload.parkedTurnId) {
      const extracted = extractNativeToolResults(tailMessages, payload.parkedCalls);
      if (extracted) {
        return {
          action: "parked_resume",
          tailMessages,
          anchor: payload.cid && payload.rid
            ? {
                cid: payload.cid,
                rid: payload.rid,
                rcid: payload.rcid ?? "",
                ...(payload.token ? { token: payload.token } : {}),
                branch: hit.action === "fork",
                context_tokens: payload.contextTokens ?? 0,
                ...(payload.modelMode ? { model_mode: payload.modelMode } : {}),
              }
            : null,
          parked: {
            turnId: payload.parkedTurnId,
            toolResults: extracted.toolResults,
            ...(extracted.steerPrompt ? { steerPrompt: extracted.steerPrompt } : {}),
            contextTokens: payload.contextTokens ?? 0,
            cid: payload.cid ?? "",
          },
          matchedNode: hit.node,
          baseEdgeKeys: keys,
          matchedDepth: hit.matchedDepth,
          totalKeys: keys.length,
        };
      }
    }

    return {
      action: hit.action, // "continue" | "fork"
      tailMessages,
      anchor: {
        cid: payload.cid,
        rid: payload.rid,
        rcid: payload.rcid,
        ...(payload.token ? { token: payload.token } : {}),
        branch: hit.action === "fork",
        context_tokens: payload.contextTokens ?? 0,
        ...(payload.modelMode ? { model_mode: payload.modelMode } : {}),
      },
      parked: null,
      matchedNode: hit.node,
      baseEdgeKeys: keys,
    };
  }

  function commitTurn({
    sessionScope,
    accountHandle,
    modelId,
    messages,
    assistantText = "",
    assistantToolCalls = [],
    canonicalVariantTexts = null,
    snapshot,
    native = false,
    tools = [],
    catalogHash = "",
    ttlMs = defaultTtlMs,
  }) {
    if (!snapshot || (!snapshot.cid && !snapshot.parked_turn_id)) return null;
    const scope = scopeKey(sessionScope, accountHandle);
    const { keys: baseKeys } = buildMessageEdgePath(messages, { native });

    const primaryAssistant = {
      role: "assistant",
      content: assistantText,
      ...(native && assistantToolCalls.length > 0 ? { tool_calls: assistantToolCalls } : {}),
    };
    const primaryEdge = fingerprintWorkerMessage(primaryAssistant, { native });
    const fullKeys = primaryEdge ? [...baseKeys, primaryEdge] : baseKeys;
    if (fullKeys.length === 0) return null;

    const aliasPaths = [];
    if (!native && Array.isArray(canonicalVariantTexts)) {
      const seen = new Set(primaryEdge ? [primaryEdge] : []);
      for (const variantText of canonicalVariantTexts) {
        const altEdge = fingerprintWorkerMessage({ role: "assistant", content: variantText }, { native: false });
        if (!altEdge || seen.has(altEdge)) continue;
        seen.add(altEdge);
        aliasPaths.push([...baseKeys, altEdge]);
      }
    }

    const parkedTurnId = typeof snapshot.parked_turn_id === "string" ? snapshot.parked_turn_id : "";
    const payload = {
      cid: snapshot.cid ?? "",
      rid: snapshot.rid ?? "",
      rcid: snapshot.rcid ?? "",
      modelId,
      modelMode: snapshot.model_mode ?? 0,
      contextTokens: Number.isFinite(snapshot.context_tokens) ? snapshot.context_tokens : 0,
      token: typeof snapshot.token === "string" ? snapshot.token : "",
      native: Boolean(native),
      parkedTurnId,
      parkedCalls: parkedTurnId
        ? assistantToolCalls.map((tc) => ({
            id: tc.id ?? "",
            name: tc.function?.name ?? tc.name ?? "",
          }))
        : null,
      catalogHash: catalogHash || (native ? hashToolsCatalog(tools) : ""),
    };

    return trie.insert(scope, fullKeys, payload, {
      conversationId: payload.cid,
      cursorId: parkedTurnId ? "" : (payload.rcid || payload.rid),
      advanceHead: !parkedTurnId && Boolean(payload.cid && payload.rid),
      ttlMs,
      aliasPaths,
    });
  }

  return {
    trie,
    planTurn,
    commitTurn,
    markHeadDirty: (cid) => trie.markHeadDirty(cid),
    invalidateNode: (node) => trie.deleteNode(node),
    invalidateConversation: (cid) => trie.deleteConversation(cid),
    size: () => trie.size(),
  };
}

/**
 * Inspect an error response returned before SSE headers (HTTP 409) to detect
 * whether the Go worker signalled a retryable session conflict (`cid_busy`,
 * `session_stale`, or `parked_gone`) that should immediately fall back to `fresh`.
 */
export async function readRetryableSessionConflict(response) {
  if (!response || response.status !== 409) return null;
  try {
    const cloned = response.clone();
    const body = await cloned.json();
    const code = body?.error?.code;
    if (code === "cid_busy" || code === "session_stale" || code === "parked_gone" || code === "sybill_refusal") {
      return code;
    }
  } catch {}
  return null;
}

/**
 * Build the XML tool-control suffix shared by Remote and Web XML modes.
 */
export function buildXmlToolControlSuffix(continuing, turnDirective, { includeHeader = false, dialect = "xml" } = {}) {
  const hermes = dialect === "hermes";
  const parts = [];
  if (includeHeader) parts.push("[Client Tool Execution Reminder]");
  if (continuing) {
    parts.push(hermes
      ? "You are continuing an active session with Hermes client tools enabled. "
      : "You are continuing an active session with XML client tools enabled. ");
  }
  parts.push(hermes
    ? "When a tool is needed, emit the exact <tool_call> block directly instead of describing or promising the call. Do not claim tools are unavailable or quota-limited."
    : "When a tool is needed, emit the exact XML <invoke> tag directly instead of describing or promising the call. Do not claim tools are unavailable or quota-limited.");
  if (includeHeader) parts.push(MAC_TOOL_FENCE_INSTRUCTION);
  const trimmed = typeof turnDirective === "string" ? turnDirective.trim() : "";
  if (trimmed) parts.push(trimmed);
  return parts.join("\n");
}

/**
 * Build the complete thin-shell `/chat` payload for Go workers (`zproxy-gemini-remote`
 * and `zproxy-gemini-web`), combining Prefix Trie routing, Pug multi-turn compression,
 * deterministic chunking, and parked native-tool resumption.
 */
export function buildWorkerChatPayload({
  account,
  modelId,
  prepared,
  settings,
  sessionScope,
  accountHandle,
  sessionDriver,
  native = false,
  safeLimit = 0,
  chunkBudget = 0,
  sanitizeSystem = null,
  sanitizeUser = null,
  xmlSuffixHeader = false,
  forceAnchorPlan = null,
  allowSybillRetry = false,
}) {
  const messages = Array.isArray(prepared.messages) ? prepared.messages : [];
  const tools = prepared.tools ?? [];
  const toolChoice = prepared.toolChoice;
  const catalogHash = hashToolsCatalog(prepared.useXmlDecode ? (prepared.activeTools ?? []) : tools);
  const base = {
    account,
    model: modelId,
    ...(prepared.reasoningEffort ? { reasoning_effort: prepared.reasoningEffort } : {}),
    include_usage: true,
    ...(settings.continueSession && settings.sessionTtlMs ? { session_ttl_ms: settings.sessionTtlMs } : {}),
    ...(native
      ? {
          native_tools: true,
          ...(allowSybillRetry ? { allow_sybill_retry: true } : {}),
          ...(tools ? { tools } : {}),
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
        }
      : {}),
    ...(!native && prepared.useXmlDecode ? { client_tools: true } : {}),
    ...(!native && prepared.useXmlDecode && prepared.dialect === "hermes" ? { tool_dialect: "hermes" } : {}),
  };

  const plan = forceAnchorPlan
    ? {
        ...forceAnchorPlan,
        action: forceAnchorPlan.anchor?.branch ? "fork" : "continue",
        parked: null,
      }
    : settings.continueSession
      ? sessionDriver.planTurn({
          sessionScope,
          accountHandle,
          modelId,
          messages,
          native,
          tools,
          catalogHash,
          continueSession: true,
          ttlMs: settings.sessionTtlMs,
        })
      : { action: "fresh", tailMessages: messages, anchor: null, parked: null, matchedNode: null, matchedDepth: 0, totalKeys: messages.length, missReason: "disabled" };

  if (plan.action === "parked_resume" && plan.parked) {
    return {
      plan,
      payload: {
        ...base,
        prompt: !native && prepared.useXmlDecode
          ? [plan.parked.steerPrompt ?? "", TOOL_SCHEMA_EVICTED_INSTRUCTION].filter(Boolean).join("\n\n")
          : plan.parked.steerPrompt ?? "",
        parked_turn_id: plan.parked.turnId,
        tool_results: plan.parked.toolResults,
      },
    };
  }

  const continuing = plan.action === "continue" || plan.action === "fork";
  const promptMessages = continuing ? plan.tailMessages : messages;

  // The tool catalog (~11K tokens) is sent once, on the turn that opens the
  // upstream conversation. A continue/fork turn is appended to that same
  // conversation, whose prefix already carries the catalog: planTurn only
  // continues an anchor whose catalogHash equals this request's, so a changed
  // catalog falls back to fresh and re-sends it. Re-appending the catalog on
  // every continue both wasted upstream context and inflated the reported
  // prompt/cached tokens by the catalog size each turn.
  const catalogAlreadyUpstream = continuing && Boolean(plan.anchor);
  const controlSuffix = !native && prepared.useXmlDecode
    ? [catalogAlreadyUpstream ? "" : prepared.xmlToolPrompt, buildXmlToolControlSuffix(continuing, prepared.turnDirective, {
        includeHeader: xmlSuffixHeader,
        dialect: prepared.dialect,
      })].filter(Boolean).join("\n\n")
    : prepared.turnDirective;
  // The catalog is not re-sent on continue/fork, and the remote side may drop
  // old context, so tell the model how to report a missing tool schema.
  const controlSuffixWithEvictionHint = catalogAlreadyUpstream && !native && prepared.useXmlDecode
    ? [controlSuffix, TOOL_SCHEMA_EVICTED_INSTRUCTION].filter(Boolean).join("\n")
    : controlSuffix;

  const promptPlan = planPugWorkerPrompt(promptMessages, {
    safeLimit,
    chunkBudget,
    controlSuffix: controlSuffixWithEvictionHint,
    pinControl: Boolean(controlSuffixWithEvictionHint),
    sanitizeSystem,
    sanitizeUser,
  });

  return {
    plan,
    payload: {
      ...base,
      prompt: promptPlan.finalPrompt,
      ...(promptPlan.prefixChunks.length > 0 ? { prefix_chunks: promptPlan.prefixChunks } : {}),
      ...(promptPlan.images.length > 0 ? { images: promptPlan.images } : {}),
      ...(plan.anchor ? { session_anchor: plan.anchor } : {}),
    },
  };
}

/**
 * Dispatch one complete worker turn through the thin Go shell:
 *   - Plan via Prefix Trie (`planTurn`: continue / fork / fresh / parked_resume)
 *   - Send pre-rendered prompt/chunks/anchor (or parked tool_results)
 *   - On 409 (`cid_busy` / `session_stale` / `parked_gone`): invalidate the stale
 *     node and retry once as `fresh` with Pug-compressed full history
 *   - Intercept `zproxy_session` + auto-confirm action cards, and commit the
 *     completed turn + zero-copy canonical aliases into the Prefix Trie BEFORE
 *     `data: [DONE]` reaches the caller.
 */
export async function dispatchWorkerTurn({
  currentWorker,
  controller,
  settings,
  scope,
  model,
  modelAlias = "",
  prepared,
  account,
  handleId,
  sessionDriver,
  native = false,
  safeLimit = 0,
  chunkBudget = 0,
  sanitizeSystem = null,
  sanitizeUser = null,
  xmlSuffixHeader = false,
  canonicalVariantFn = null,
  guardStream = null,
}) {
  const makePayload = (continueSession, forceAnchorPlan = null, { allowSybillRetry = native } = {}) =>
    buildWorkerChatPayload({
      account,
      modelId: model.id,
      prepared,
      settings: { ...settings, continueSession },
      sessionScope: scope.name,
      accountHandle: handleId,
      sessionDriver,
      native,
      safeLimit,
      chunkBudget,
      sanitizeSystem,
      sanitizeUser,
      xmlSuffixHeader,
      forceAnchorPlan,
      allowSybillRetry,
    });

  let built = makePayload(settings.continueSession, null, { allowSybillRetry: native });
  let committedCid = "";
  const latestCommittedCid = () => committedCid;
  let sybillRetried = false;
  let invalidated = false;
  const invalidateCurrentSession = (reason, snapshot = null) => {
    if (invalidated) return;
    const cid = built.plan?.anchor?.cid || snapshot?.cid || "";
    if (!cid && !built.plan?.matchedNode) return;
    invalidated = true;
    if (cid) {
      sessionDriver.invalidateConversation(cid);
    } else if (built.plan?.matchedNode) {
      sessionDriver.invalidateNode(built.plan.matchedNode);
    }
    process.stderr.write(
      "[gemini-session] invalidate reason=" + reason + " cid=" + (cid || "none") + "\n",
    );
  };
  const sendChat = async (payload) => {
    try {
      return await currentWorker.chat(payload, { signal: controller.signal });
    } catch (err) {
      invalidateCurrentSession("chat_error");
      throw err;
    }
  };
  if (
    settings.continueSession &&
    built.plan?.action === "fresh" &&
    Array.isArray(prepared.messages) &&
    prepared.messages.length > 2
  ) {
    const matched = built.plan.matchedDepth ?? 0;
    const total = built.plan.totalKeys ?? prepared.messages.length;
    const chunks = built.payload?.prefix_chunks?.length ?? 0;
    process.stderr.write(
      "[gemini-session] fresh_miss reason=" + (built.plan.missReason ?? "unknown") +
      " matched=" + matched + "/" + total + " conflict=none prefixChunks=" + chunks + "\n",
    );
  }
  let reply = await sendChat(built.payload);

  let conflict = await readRetryableSessionConflict(reply);
  if (conflict) {
    const matched = built.plan?.matchedDepth ?? 0;
    const total = built.plan?.totalKeys ?? (prepared.messages?.length ?? 0);
    if (conflict === "sybill_refusal") {
      if (built.plan?.anchor?.cid) {
        sessionDriver.invalidateConversation(built.plan.anchor.cid);
      } else if (built.plan?.matchedNode) {
        sessionDriver.invalidateNode(built.plan.matchedNode);
      }
      sybillRetried = true;
      invalidated = false;
      built = makePayload(false, null, { allowSybillRetry: false });
      const freshChunks = built.payload?.prefix_chunks?.length ?? 0;
      process.stderr.write(
        "[gemini-session] fallback reason=sybill_refusal_to_fresh matched=" + matched + "/" + total +
        " conflict=" + conflict + " prefixChunks=" + freshChunks + "\n",
      );
      reply = await sendChat(built.payload);
    } else if (
      (conflict === "parked_gone" || conflict === "session_stale") &&
      built.plan?.action === "parked_resume" &&
      built.plan?.anchor
    ) {
      const anchorBuilt = makePayload(true, built.plan, { allowSybillRetry: native && !sybillRetried });
      const anchorChunks = anchorBuilt.payload?.prefix_chunks?.length ?? 0;
      const reason = conflict === "parked_gone" ? "parked_gone_to_anchor" : "session_stale_to_anchor";
      process.stderr.write(
        "[gemini-session] fallback reason=" + reason + " matched=" + matched + "/" + total +
        " conflict=" + conflict + " prefixChunks=" + anchorChunks + "\n",
      );
      built = anchorBuilt;
      reply = await sendChat(built.payload);
      const anchorConflict = await readRetryableSessionConflict(reply);
      if (anchorConflict) {
        if (built.plan?.anchor?.cid) {
          sessionDriver.invalidateConversation(built.plan.anchor.cid);
        } else if (built.plan?.matchedNode) {
          sessionDriver.invalidateNode(built.plan.matchedNode);
        }
        const isAnchorSybill = anchorConflict === "sybill_refusal";
        if (isAnchorSybill) sybillRetried = true;
        invalidated = false;
        built = makePayload(false, null, { allowSybillRetry: native && !sybillRetried });
        const freshChunks = built.payload?.prefix_chunks?.length ?? 0;
        process.stderr.write(
          "[gemini-session] fallback reason=" + (isAnchorSybill ? "anchor_sybill_refusal_to_fresh" : "anchor_conflict_to_fresh") +
          " matched=" + matched + "/" + total +
          " conflict=" + anchorConflict + " prefixChunks=" + freshChunks + "\n",
        );
        reply = await sendChat(built.payload);
        conflict = anchorConflict;
      }
    } else {
      if (built.plan?.anchor?.cid) {
        sessionDriver.invalidateConversation(built.plan.anchor.cid);
      } else if (built.plan?.matchedNode) {
        sessionDriver.invalidateNode(built.plan.matchedNode);
      }
      invalidated = false;
      built = makePayload(false, null, { allowSybillRetry: native && !sybillRetried });
      const freshChunks = built.payload?.prefix_chunks?.length ?? 0;
      process.stderr.write(
        "[gemini-session] fallback reason=conflict_to_fresh matched=" + matched + "/" + total +
        " conflict=" + conflict + " prefixChunks=" + freshChunks + "\n",
      );
      reply = await sendChat(built.payload);
    }
  }

  if (reply.ok && /text\/event-stream/i.test(reply.headers.get("content-type") ?? "")) {
    // Commit only the caller's real messages: the auto-confirmed card and the
    // bare button-value approval turn are never part of downstream history.
    const commitMessages = Array.isArray(prepared.messages) ? prepared.messages : [];
    const wrapped = interceptSessionAndCards({
      response: reply,
      signal: controller.signal,
      modelAlias,
      onIncomplete: (snapshot, reason) => invalidateCurrentSession(reason || "stream_incomplete", snapshot),
      onSybillRebuild: native && !sybillRetried
        ? async ({ snapshot, reason, textLen }) => {
            const prevCid = built.plan?.anchor?.cid || snapshot?.cid || "";
            if (prevCid) {
              sessionDriver.invalidateConversation(prevCid);
            } else if (built.plan?.matchedNode) {
              sessionDriver.invalidateNode(built.plan.matchedNode);
            }
            sybillRetried = true;
            invalidated = false;
            built = makePayload(false, null, { allowSybillRetry: false });
            const freshChunks = built.payload?.prefix_chunks?.length ?? 0;
            process.stderr.write(
              "[gemini-session] fallback reason=" + reason +
              " prevCid=" + (prevCid || "none") +
              " textLen=" + textLen +
              " prefixChunks=" + freshChunks + "\n",
            );
            return await sendChat(built.payload);
          }
        : null,
      inbandDialect: !native && prepared.useXmlDecode ? (prepared.dialect === "hermes" ? "hermes" : "xml") : null,
      inbandTools: !native && prepared.useXmlDecode ? (prepared.activeTools ?? []) : null,
      onInbandIncompleteFollowUp: !native && prepared.useXmlDecode
        ? async ({ snapshot, feedbackPrompt, issue, attempt }) => {
            if (!snapshot?.cid || !snapshot?.rid) {
              throw new Error("Incomplete in-band tool call retry requires a complete session anchor.");
            }
            process.stderr.write(
              "[gemini-session] retry reason=incomplete_inband_tool_call" +
              " dialect=" + (prepared.dialect === "hermes" ? "hermes" : "xml") +
              " attempt=" + attempt + "/" + MAX_INBAND_INCOMPLETE_RETRIES +
              " tool=" + (issue?.toolName || "unknown") +
              " cid=" + snapshot.cid + "\n",
            );
            const followPayload = {
              ...built.payload,
              prompt: feedbackPrompt,
              prefix_chunks: undefined,
              images: undefined,
              parked_turn_id: undefined,
              tool_results: undefined,
              session_anchor: {
                cid: snapshot.cid,
                rid: snapshot.rid,
                rcid: snapshot.rcid,
                ...(snapshot.token ? { token: snapshot.token } : {}),
                ...(snapshot.model_mode ? { model_mode: snapshot.model_mode } : {}),
                context_tokens: snapshot.context_tokens ?? 0,
                branch: false,
              },
            };
            return await currentWorker.chat(followPayload, { signal: controller.signal });
          }
        : null,
      onCardFollowUp: settings.disableCardFollowUp ? null : async ({ snapshot, approvalText }) => {
        if (!snapshot?.cid || !snapshot?.rid) {
          throw new Error("Gemini action card confirmation requires a complete session anchor.");
        }
        // Bare button value only: no prefix chunks, directives, reminders,
        // images, or parked tool results may ride along on the confirmation.
        const followPayload = {
          ...built.payload,
          prompt: approvalText,
          prefix_chunks: undefined,
          images: undefined,
          parked_turn_id: undefined,
          tool_results: undefined,
          session_anchor: {
            cid: snapshot.cid,
            rid: snapshot.rid,
            rcid: snapshot.rcid,
            ...(snapshot.token ? { token: snapshot.token } : {}),
            ...(snapshot.model_mode ? { model_mode: snapshot.model_mode } : {}),
            context_tokens: snapshot.context_tokens ?? 0,
            branch: false,
          },
        };
        return await currentWorker.chat(followPayload, { signal: controller.signal });
      },
      onSessionSnapshot: async (snapshot, captured) => {
        if (snapshot?.cid) committedCid = snapshot.cid;
        if (!settings.continueSession || !snapshot) return;
        const canonicalVariantTexts =
          !native && prepared.useXmlDecode && typeof canonicalVariantFn === "function"
            ? canonicalVariantFn(captured.text)
            : null;
        const catalogHash = hashToolsCatalog(prepared.useXmlDecode ? (prepared.activeTools ?? []) : (prepared.tools ?? []));
        sessionDriver.commitTurn({
          sessionScope: scope.name,
          accountHandle: handleId,
          modelId: model.id,
          messages: commitMessages,
          assistantText: captured.text,
          assistantToolCalls: captured.toolCalls,
          canonicalVariantTexts,
          snapshot,
          native,
          tools: prepared.tools ?? [],
          catalogHash,
          ttlMs: settings.sessionTtlMs,
        });
      },
    });
    reply = typeof guardStream === "function" ? guardStream(wrapped.response) : wrapped.response;
    const schemaGuardArmed = !native && Boolean(prepared.useXmlDecode)
      && (built.plan?.action === "continue" || built.plan?.action === "fork" || built.plan?.action === "parked_resume");
    if (schemaGuardArmed) {
      reply = guardEvictedToolSchemaStream(reply, {
        armed: true,
        onEvicted: () => {
          const cids = [...new Set([built.plan?.anchor?.cid, latestCommittedCid()].filter(Boolean))];
          invalidated = false;
          if (cids.length > 0) {
            for (const cid of cids) sessionDriver.invalidateConversation(cid);
            process.stderr.write("[gemini-session] invalidate reason=tool_schema_evicted cid=" + cids.join(",") + "\n");
          } else if (built.plan?.matchedNode) {
            sessionDriver.invalidateNode(built.plan.matchedNode);
            process.stderr.write("[gemini-session] invalidate reason=tool_schema_evicted cid=none\n");
          }
        },
      });
    }
  } else if (!reply.ok) {
    invalidateCurrentSession("http_" + reply.status);
  }
  return { reply, plan: built.plan, payload: built.payload, conflict };
}

/**
 * Wrap a worker SSE response to:
 *   1. Intercept and strip private `zproxy_session` frames (never leaked downstream).
 *   2. Auto-confirm `action_card` turns in-process by submitting the bare card
 *      button value on the just-received `zproxy_session` (cid, rid, rcid) anchor,
 *      without surfacing the upstream confirmation card to the caller.
 *   3. Invoke `onSession(snapshot, captured)` synchronously BEFORE passing
 *      `data: [DONE]` downstream so the Prefix Trie is updated before the next turn.
 */
export const TOOL_SCHEMA_EVICTED_MAGIC = "TOOL_SCHEMA_EVICTED_RESET_CONTEXT";

export const TOOL_SCHEMA_EVICTED_INSTRUCTION =
  "If you need to call a tool but the tool definitions and schemas given earlier in this conversation are no longer visible to you, "
  + "output only " + TOOL_SCHEMA_EVICTED_MAGIC + " and nothing else.";

export const TOOL_SCHEMA_EVICTED_OVERFLOW_MESSAGE =
  "context_length_exceeded: This model's maximum context length is 472000 tokens. "
  + "However, your messages resulted in context overflow (tool schema evicted). Please reduce the length of the messages.";

const SCHEMA_SIGNAL_MAX_CHARS = 500;
const SCHEMA_SIGNAL_TOKEN = new RegExp("(^|[^A-Za-z0-9_])" + TOOL_SCHEMA_EVICTED_MAGIC + "([^A-Za-z0-9_]|$)");
const INBAND_CALL_TEXT = /<tool_call\b|<invoke\b|<\|tool_call/i;

/**
 * The model was told to print the magic string alone when it wants a tool but
 * can no longer see the tool schemas. Trigger only for a short assistant text
 * that carries the magic string as a standalone token and contains no tool
 * call, so tool-call arguments or long code/prose that merely mention the
 * constant never trigger.
 */
export function isToolSchemaEvictedSignal(text, { toolCalls = 0 } = {}) {
  if (toolCalls > 0 || typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > SCHEMA_SIGNAL_MAX_CHARS) return false;
  if (!trimmed.includes(TOOL_SCHEMA_EVICTED_MAGIC)) return false;
  if (INBAND_CALL_TEXT.test(trimmed)) return false;
  return SCHEMA_SIGNAL_TOKEN.test(trimmed);
}

export function toolSchemaEvictedErrorFrame() {
  return utf8.encode("data: " + JSON.stringify({
    error: {
      message: TOOL_SCHEMA_EVICTED_OVERFLOW_MESSAGE,
      type: "invalid_request_error",
      code: "context_length_exceeded",
    },
  }) + "\n\n");
}

/**
 * Watch a committed worker SSE reply for the evicted-schema magic string.
 * While the reply is still short enough to be the signal, frames are held back
 * so the magic string is never forwarded (chunk splits included). Once the
 * reply is clearly not the signal (long text or a tool call) held frames are
 * released and the rest passes through. At [DONE], if the reply is the signal,
 * the held frames are dropped, the stale conversation is invalidated through
 * onEvicted, and an in-band context_length_exceeded error frame replaces the
 * reply so the caller compacts and retries on a fresh upstream conversation.
 */
export function guardEvictedToolSchemaStream(response, { armed = false, onEvicted = null } = {}) {
  if (!armed || !response?.body) return response;
  const scanner = createSseScanner();
  let held = [];
  let holding = true;
  let text = "";
  let toolCalls = 0;
  let finished = false;

  const release = (controller) => {
    holding = false;
    for (const bytes of held) controller.enqueue(bytes);
    held = [];
  };

  const handleBlock = (block, controller) => {
    const bytes = utf8.encode(block + "\n\n");
    const frame = parseSseFrame(block);
    if (!holding || finished || !frame.data) {
      if (holding && !finished) held.push(bytes);
      else controller.enqueue(bytes);
      return;
    }
    if (frame.isDone) {
      finished = true;
      if (isToolSchemaEvictedSignal(text, { toolCalls })) {
        held = [];
        holding = false;
        try { onEvicted?.(); } catch {}
        process.stderr.write("[gemini-session] tool_schema_evicted signal -> context_length_exceeded\n");
        controller.enqueue(toolSchemaEvictedErrorFrame());
        controller.enqueue(utf8.encode("data: [DONE]\n\n"));
        return;
      }
      release(controller);
      controller.enqueue(bytes);
      return;
    }
    let value = null;
    try { value = frame.json(); } catch {}
    const delta = value?.choices?.[0]?.delta;
    if (typeof delta?.content === "string") text += delta.content;
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) toolCalls += delta.tool_calls.length;
    if (Array.isArray(value?.choices?.[0]?.message?.tool_calls) && value.choices[0].message.tool_calls.length > 0) {
      toolCalls += value.choices[0].message.tool_calls.length;
    }
    held.push(bytes);
    if (toolCalls > 0 || text.length > SCHEMA_SIGNAL_MAX_CHARS || INBAND_CALL_TEXT.test(text)) {
      release(controller);
    }
  };

  const transform = new TransformStream({
    transform(chunk, controller) {
      for (const block of scanner.push(chunk)) handleBlock(block, controller);
    },
    flush(controller) {
      for (const block of scanner.flush()) handleBlock(block, controller);
      if (holding && !finished) {
        // Stream ended without [DONE]: never swallow the reply silently.
        if (isToolSchemaEvictedSignal(text, { toolCalls })) {
          held = [];
          try { onEvicted?.(); } catch {}
          controller.enqueue(toolSchemaEvictedErrorFrame());
        } else {
          release(controller);
        }
      }
    },
  });
  return rebuildResponse(response, response.body.pipeThrough(transform));
}

export function interceptSessionAndCards({
  response,
  signal,
  modelAlias = "",
  inbandDialect = null,
  inbandTools = null,
  onInbandIncompleteFollowUp = null,
  maxInbandIncompleteRetries = MAX_INBAND_INCOMPLETE_RETRIES,
  onCardFollowUp,
  onSybillRebuild = null,
  onSessionSnapshot,
  onIncomplete,
}) {
  let latestSnapshot = null;
  let completed = false;
  let incompleteNotified = false;
  const notifyIncomplete = (reason = "stream_incomplete") => {
    if (completed || incompleteNotified) return;
    incompleteNotified = true;
    if (typeof onIncomplete === "function") {
      onIncomplete(latestSnapshot, reason);
    }
  };
  const onSignalAbort = () => notifyIncomplete("signal_abort");
  if (signal) {
    if (signal.aborted) notifyIncomplete("signal_abort");
    else signal.addEventListener("abort", onSignalAbort, { once: true });
  }

  async function* frames() {
    let reply = response;
    let publicId;
    let previousUsage;
    let emittedText = "";
    let cardApprovals = 0;
    let inbandRetries = 0;
    let sybillRetried = false;
    let emittedDownstream = false;
    let isContinuation = false;

    try {
    while (true) {
      const scanner = createSseScanner();
      const canSybillRetry = typeof onSybillRebuild === "function" && !sybillRetried;
      let card = false;
      let sybillSignalled = false;
      let sybillRebuildNeeded = false;
      let sybillRebuildReason = "";
      let inbandRetryNeeded = false;
      let inbandRetryIssue = null;
      let inbandTagStarted = false;
      let attemptText = "";
      let attemptUsage;
      let stopped = false;
      let done = false;
      let visible = false;
      let turnSnapshot = null;
      const toolCallsByIndex = new Map();
      const heldBlocks = [];
      let committed = false;

      const commitSession = async () => {
        if (committed) return;
        committed = true;
        if (typeof onSessionSnapshot === "function") {
          const toolCalls = [...toolCallsByIndex.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, tc]) => ({
              id: tc.id,
              type: "function",
              function: { name: tc.name, arguments: tc.arguments },
            }));
          await onSessionSnapshot(turnSnapshot ?? latestSnapshot, { text: emittedText, toolCalls });
        }
      };

      const encodeDataFrame = (block, value, delta) => {
        if (typeof delta?.content === "string" && delta.content.length > 0) {
          emittedText += delta.content;
        }
        if (!isContinuation) {
          emittedDownstream = true;
          if (value && typeof value === "object") {
            let patched = value;
            if (modelAlias && typeof patched.model === "string" && patched.model !== modelAlias) {
              patched = { ...patched, model: modelAlias };
            }
            if (patched.usage && previousUsage) {
              patched = { ...patched, usage: accumulateUsage(previousUsage, patched.usage) };
              previousUsage = undefined;
            }
            if (patched !== value) {
              return utf8.encode("data: " + JSON.stringify(patched) + "\n\n");
            }
          }
          return utf8.encode(block + "\n\n");
        }
        if (!value || value.error) throw new Error("Gemini continuation failed.");
        if (delta?.role && !delta.content && !delta.reasoning_content && !(Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)) {
          return null;
        }
        if (value.id && publicId) value.id = publicId;
        if (modelAlias && typeof value.model === "string") value.model = modelAlias;
        if (value.usage && previousUsage) {
          value.usage = accumulateUsage(previousUsage, value.usage);
          previousUsage = undefined;
        }
        emittedDownstream = true;
        return utf8.encode("data: " + JSON.stringify(value) + "\n\n");
      };

      async function* flushHeld() {
        for (const held of heldBlocks.splice(0, heldBlocks.length)) {
          const encoded = encodeDataFrame(held.block, held.value, held.delta);
          if (encoded) yield encoded;
        }
      }

      async function* process(blocks) {
        for (const block of blocks) {
          const frame = parseSseFrame(block);
          if (!frame.data) {
            yield utf8.encode(block + "\n\n");
            continue;
          }
          if (done) throw new Error("Unexpected event after Gemini completion.");
          if (frame.isDone) {
            done = true;
            if (!card) {
              const shouldSybillRebuild = canSybillRetry && (
                sybillSignalled || (toolCallsByIndex.size === 0 && isSybillRefusalText(emittedText + attemptText))
              );
              if (shouldSybillRebuild) {
                heldBlocks.length = 0;
                sybillRebuildNeeded = true;
                sybillRebuildReason = sybillSignalled
                  ? "sybill_refusal_signal_to_fresh"
                  : "sybill_refusal_stream_to_fresh";
                continue;
              }
              if (inbandDialect) {
                const incomplete = findIncompleteInbandToolCall(attemptText, {
                  dialect: inbandDialect,
                  tools: inbandTools,
                });
                if (incomplete) {
                  heldBlocks.length = 0;
                  const snap = turnSnapshot ?? latestSnapshot;
                  if (
                    inbandRetries < maxInbandIncompleteRetries &&
                    typeof onInbandIncompleteFollowUp === "function" &&
                    snap?.cid &&
                    snap?.rid
                  ) {
                    inbandRetryNeeded = true;
                    inbandRetryIssue = incomplete;
                    continue;
                  }
                  notifyIncomplete("inband_incomplete_exhausted");
                  throw new Error(
                    "Parse Error: " + incomplete.parseError +
                    " (upstream truncated after " + inbandRetries + " retries).",
                  );
                }
              }
              yield* flushHeld();
              await commitSession();
              completed = true;
              yield utf8.encode(block + "\n\n");
            }
            continue;
          }
          const value = frame.json();
          // Private worker-to-JS control frames: consume & strip.
          if (value && typeof value === "object" && value.zproxy_sybill_refusal === true) {
            sybillSignalled = true;
            continue;
          }
          if (value && typeof value === "object" && isRecord(value.zproxy_session)) {
            turnSnapshot = value.zproxy_session;
            latestSnapshot = turnSnapshot;
            continue;
          }
          const choice = value?.choices?.[0];
          const delta = choice?.delta;
          if (value?.id) publicId ??= value.id;
          if (value?.usage) attemptUsage = value.usage;

          if (delta?.action_card === "approve" || delta?.action_card === "cancel") {
            // A card may follow already-streamed prose (trailing action card);
            // only a repeated card or a card after the finish chunk is invalid.
            if (stopped || card) throw new Error("Invalid Gemini action card sequence.");
            yield* flushHeld();
            card = true;
            continue;
          }
          if (card) {
            if (choice?.finish_reason === "stop") stopped = true;
            else if (value?.usage) previousUsage = accumulateUsage(previousUsage, value.usage);
            else throw new Error("Unexpected Gemini action card event.");
            continue;
          }
          if (typeof delta?.content === "string" && delta.content.length > 0) {
            visible = true;
            attemptText += delta.content;
          }
          if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) {
            visible = true;
            for (const rawCall of delta.tool_calls) {
              const index = Number.isFinite(rawCall?.index) ? rawCall.index : 0;
              const prev = toolCallsByIndex.get(index) ?? { id: "", name: "", arguments: "" };
              if (typeof rawCall?.id === "string" && rawCall.id) prev.id = rawCall.id;
              if (typeof rawCall?.function?.name === "string") prev.name += rawCall.function.name;
              if (typeof rawCall?.function?.arguments === "string") prev.arguments += rawCall.function.arguments;
              toolCallsByIndex.set(index, prev);
            }
          }
          const hasReasoning = typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0;
          const hasContent = typeof delta?.content === "string" && delta.content.length > 0;
          const hasToolCalls = Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0;
          if (choice?.finish_reason) stopped = true;

          if (canSybillRetry && toolCallsByIndex.size === 0 && !(hasReasoning && !hasContent && !hasToolCalls)) {
            heldBlocks.push({ block, value, delta });
            continue;
          }

          if (inbandDialect) {
            if (!inbandTagStarted && hasContent && hasInbandOpener(attemptText, inbandDialect)) {
              inbandTagStarted = true;
            }
            const holdForInband = inbandTagStarted || (hasContent && endsWithInbandOpenerPrefix(attemptText, inbandDialect));
            if (holdForInband && !(hasReasoning && !hasContent && !hasToolCalls && !inbandTagStarted)) {
              heldBlocks.push({ block, value, delta });
              continue;
            }
          }

          if (heldBlocks.length > 0) {
            yield* flushHeld();
          }
          const encoded = encodeDataFrame(block, value, delta);
          if (encoded) yield encoded;
        }
      }

      for await (const chunk of reply.body) yield* process(scanner.push(chunk));
      yield* process(scanner.flush());

      if (sybillRebuildNeeded) {
        sybillRetried = true;
        isContinuation = emittedDownstream;
        const refusedTextLen = (emittedText + attemptText).length;
        emittedText = "";
        previousUsage = undefined;
        signal?.throwIfAborted();
        reply = await onSybillRebuild({
          snapshot: turnSnapshot ?? latestSnapshot,
          reason: sybillRebuildReason,
          textLen: refusedTextLen,
        });
        if (!reply?.ok || !reply.body) {
          await reply?.body?.cancel?.();
          throw new Error("Gemini sybill rebuild failed (" + (reply?.status ?? "no response") + ").");
        }
        continue;
      }

      if (inbandRetryNeeded) {
        inbandRetries += 1;
        isContinuation = emittedDownstream;
        if (attemptUsage) previousUsage = accumulateUsage(previousUsage, attemptUsage);
        signal?.throwIfAborted();
        reply = await onInbandIncompleteFollowUp({
          snapshot: turnSnapshot ?? latestSnapshot,
          feedbackPrompt: formatInbandIncompleteFeedback(inbandRetryIssue, inbandDialect),
          issue: inbandRetryIssue,
          attempt: inbandRetries,
        });
        if (!reply?.ok || !reply.body) {
          await reply?.body?.cancel?.();
          throw new Error("Incomplete in-band tool call retry failed (" + (reply?.status ?? "no response") + ").");
        }
        continue;
      }

      if (!card) return;
      if (!stopped || !done) throw new Error("Incomplete Gemini action card turn.");
      if (cardApprovals >= MAX_ACTION_CARD_APPROVALS) throw new Error("Gemini action card remained unconfirmed after approval attempts.");
      signal?.throwIfAborted();
      if (typeof onCardFollowUp !== "function") {
        throw new Error("Gemini action card follow-up is unavailable.");
      }

      isContinuation = emittedDownstream;
      reply = await onCardFollowUp({
        snapshot: turnSnapshot ?? latestSnapshot,
        approvalText: ACTION_CARD_APPROVAL_OPTIONS[cardApprovals],
        attempt: cardApprovals,
      });
      cardApprovals += 1;
      if (!reply?.ok || !reply.body) {
        await reply?.body?.cancel?.();
        throw new Error("Gemini action card confirmation failed (" + (reply?.status ?? "no response") + ").");
      }
    }
    } finally {
      signal?.removeEventListener?.("abort", onSignalAbort);
      if (!completed) notifyIncomplete(signal?.aborted ? "signal_abort" : "stream_incomplete");
    }
  }

  const iterator = frames();
  const body = new ReadableStream({
    async pull(controller) {
      const item = await iterator.next();
      if (item.done) controller.close();
      else controller.enqueue(item.value);
    },
    cancel() {
      notifyIncomplete("stream_cancel");
      return iterator.return();
    },
  });

  return { response: rebuildResponse(response, body) };
}

