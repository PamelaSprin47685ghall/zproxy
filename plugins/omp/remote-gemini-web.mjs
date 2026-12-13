// Remote Gemini Web provider: OMP owns accounts, refresh, model discovery,
// routing, usage, and XML tool-dialect encoding (while the local OMP codec
// decodes XML back into native OpenAI tool_calls so user-side callers use
// standard native OpenAI tools without PI_DIALECT). The slim static Go worker
// owns only the upstream Mag1cFall/Gemini-Web2API protocol layer.
import { createHash, randomUUID } from "node:crypto";
import { seedApiKeyResolver, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { recordGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { oauthAccountKey } from "@oh-my-pi/pi-ai/auth/types";
import { encodeInbandToolHistory, parseInbandToolMessage, renderInbandToolPrompt } from "@oh-my-pi/pi-ai/dialect";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { descriptorFor, normalizeOpenAIRequest, serializeRecipe } from "./contract.mjs";
import { extractErrorText, MAX_ERROR_DETAIL_CHARS } from "./error-redact.mjs";
import {
  GEMINI_WEB_PROVIDER,
  createGeminiWebOAuthProvider,
  decodeGeminiWebCredential,
  encodeGeminiWebCredential,
  geminiWebHandle,
} from "./gemini-web-auth.mjs";
import { createGeminiWebWorker, defaultGeminiWebBinary, hasGeminiWebBinary } from "./gemini-web-worker.mjs";
import { admit, framed, rejectedResponse, timeoutRead, usageTap } from "./remote-handoff.mjs";
import { createUsageTap } from "./router/router.mjs";
import { rebuildResponse, transformSseStream } from "./shim/sse.mjs";
import { createTextDialectGuard } from "./text-dialect.mjs";
import { traceContext } from "./trace.mjs";

const SAFE_HEADERS = ["content-type", "cache-control", "retry-after"];
const SOURCE_ID = "zproxy-gemini-web";
const DEFAULT_MAX_OUTPUT_TOKENS = 65536;
const DEFAULT_CONTEXT_WINDOW = 32768;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
// One Gemini Web turn can think for minutes before its first visible token. The
// generic 2-minute gateway deadline cut those turns off and reported 502 while
// the model was still working, so Web carries its own, wider budget.
const DEFAULT_WEB_TIMEOUT_MS = 600_000;
// 0 means unlimited concurrency: each generation proceeds immediately without slot gating.
const DEFAULT_WEB_CONCURRENCY = 0;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_CAPTURED_REPLY_CHARS = 2 * 1024 * 1024;
const MAX_RESUME_CANDIDATES = 256;
const INLINE_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
const IMAGE_DETAILS = new Set(["auto", "low", "high"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateInlineImages(messages, allowImages) {
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== "image_url") continue;
      const allowRole = message.role === "user" || message.role === "tool";
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const detail = isRecord(part.image_url) ? part.image_url.detail : undefined;
      if (!allowImages || !allowRole || typeof url !== "string"
        || url.length > Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 + 64) {
        throw new Error("Gemini Web accepts only bounded inline data:image/* attachments in user or tool messages.");
      }
      const match = INLINE_IMAGE_RE.exec(url);
      if (!match || match[1].length % 4 !== 0 || Buffer.byteLength(match[1], "base64") > MAX_INLINE_IMAGE_BYTES
        || (detail != null && !IMAGE_DETAILS.has(detail))) {
        throw new Error("Invalid inline image.");
      }
    }
  }
}

function toWorkerUserContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text });
    } else if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      parts.push({ type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } });
    }
  }
  if (parts.length === 0) return "";
  if (parts.every(p => p.type === "text")) return parts.map(p => p.text).join("\n");
  return parts;
}

function toWorkerAssistantContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text)
    .join("\n");
}

function canonicalizeWorkerMessage(msg) {
  const role = msg.role === "developer" ? "system" : msg.role;
  const content = msg.content;
  if (typeof content === "string") {
    return { r: role, t: content.trim() };
  }
  if (Array.isArray(content)) {
    const texts = [];
    const images = [];
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
      else if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
        images.push(createHash("sha256").update(part.image_url.url).digest("hex").slice(0, 32));
      }
    }
    return { r: role, t: texts.join("\n").trim(), ...(images.length ? { i: images } : {}) };
  }
  return { r: role, t: "" };
}

function hashWorkerHistory(messages) {
  return createHash("sha256")
    .update(JSON.stringify({ v: 1, m: messages.map(canonicalizeWorkerMessage) }))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Build descending prefix candidates across every valid assistant boundary
 * (index + 1 < messages.length), bounded to the newest 256 turns so the worker
 * can backtrack to the longest matching prefix and branch cleanly.
 */
function computeResumeCandidates(messages) {
  const out = [];
  // Index 0 cannot be a valid assistant continuation point (no preceding user turn).
  for (let i = messages.length - 2; i > 0 && out.length < MAX_RESUME_CANDIDATES; i--) {
    if (messages[i].role === "assistant") {
      out.push({ index: i, key: hashWorkerHistory(messages.slice(0, i + 1)) });
    }
  }
  return out;
}

function canonicalXmlAssistantReply(rawText, modelId, activeTools, allTools) {
  const seed = {
    role: "assistant",
    content: [{ type: "text", text: rawText }],
    api: "openai-completions",
    provider: GEMINI_WEB_PROVIDER,
    model: modelId,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
  const parsed = parseInbandToolMessage(seed, "xml", activeTools);
  // Mirror OpenAI wire encoding (encodeResponse/encodeStream), which concatenates
  // all text parts with "" into a single content string before replay.
  const mergedText = parsed.content
    .filter(block => block?.type === "text" && typeof block.text === "string")
    .map(block => block.text)
    .join("");
  const toolCalls = parsed.content.filter(block => block?.type === "toolCall");
  const normalized = {
    ...parsed,
    content: [
      ...(mergedText.length > 0 ? [{ type: "text", text: mergedText }] : []),
      ...toolCalls,
    ],
  };
  const reencoded = encodeInbandToolHistory([normalized], "xml", allTools);
  return toWorkerAssistantContent(reencoded[0]?.content ?? []);
}

/**
 * Parse a standard OpenAI chat-completions request (including native `tools`,
 * `tool_choice`, `assistant.tool_calls`, and `role: "tool"` turns) and encode
 * tool definitions and history using OMP's official XML dialect.
 *
 * Per-turn constraints (`tool_choice: "required"` / named tool) are kept out of
 * the stable system prefix and returned as `turnDirective` so multi-turn prefix
 * hashing stays invariant when `tool_choice` changes between turns.
 */
export function prepareGeminiWebRequest(body, model) {
  if (!isRecord(body) || (body.stream !== undefined && typeof body.stream !== "boolean")) {
    throw new Error("Invalid completion stream option.");
  }
  if (body.n != null && body.n !== 1) throw new Error("Gemini Web supports one completion per request.");
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("Messages are required.");
  }
  if (body.response_format != null && body.response_format.type !== "text") {
    throw new Error("Gemini Web requires a text response format.");
  }
  if (Array.isArray(body.functions) && body.functions.length > 0) {
    throw new Error("Legacy functions are not supported; pass standard OpenAI tools.");
  }
  if (body.function_call != null && body.function_call !== "none") {
    throw new Error("Legacy function_call is not supported; pass standard OpenAI tool_choice.");
  }

  const allowImages = Array.isArray(model.input) && model.input.includes("image");
  validateInlineImages(body.messages, allowImages);

  const parsed = parseRequest(normalizeOpenAIRequest("/v1/chat/completions", body));
  const allTools = parsed.context.tools ?? [];
  const toolChoice = parsed.options.toolChoice;
  const activeTools = toolChoice === "none" ? [] : allTools;

  if (typeof toolChoice === "object" && toolChoice?.name) {
    if (!activeTools.some(tool => tool.name === toolChoice.name)) {
      throw new Error(`Requested tool_choice "${toolChoice.name}" is not listed in tools.`);
    }
  }

  const systemParts = [...(parsed.context.systemPrompt ?? [])];
  let turnDirective = "";
  if (activeTools.length > 0) {
    systemParts.push(renderInbandToolPrompt(activeTools, "xml"));
    if (toolChoice === "required") {
      turnDirective = "You MUST call at least one available tool in this turn using the <invoke> syntax above.";
    } else if (typeof toolChoice === "object" && toolChoice?.name) {
      turnDirective = `You MUST call the "${toolChoice.name}" tool in this turn using the <invoke> syntax above.`;
    }
  }

  const encodedMessages = encodeInbandToolHistory(parsed.context.messages, "xml", allTools);
  const workerMessages = [];
  for (const text of systemParts) {
    if (typeof text === "string" && text.length > 0) {
      workerMessages.push({ role: "system", content: text });
    }
  }
  for (const msg of encodedMessages) {
    if (msg.role === "developer") {
      const content = toWorkerUserContent(msg.content);
      if (typeof content === "string") workerMessages.push({ role: "developer", content });
      else workerMessages.push({ role: "developer", content: content.filter(p => p.type === "text").map(p => p.text).join("\n") });
    } else if (msg.role === "user") {
      workerMessages.push({ role: "user", content: toWorkerUserContent(msg.content) });
    } else if (msg.role === "assistant") {
      workerMessages.push({ role: "assistant", content: toWorkerAssistantContent(msg.content) });
    }
  }
  if (workerMessages.length === 0) {
    throw new Error("Messages are required.");
  }

  const reasoningEffort = typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()
    ? body.reasoning_effort.trim()
    : undefined;
  const resumeCandidates = computeResumeCandidates(workerMessages);

  return {
    messages: workerMessages,
    reasoningEffort,
    includeUsage: body.stream !== true || parsed.options.extra?.includeStreamingUsage === true,
    useXmlDecode: activeTools.length > 0,
    activeTools,
    allTools,
    turnDirective,
    resumeCandidates,
    resumeKey: resumeCandidates[0]?.key ?? "",
  };
}

function failureResponse(status, message, { type, retryAfter } = {}) {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (typeof retryAfter === "string" && retryAfter.length <= 128) headers.set("retry-after", retryAfter);
  const errorType = type ?? (status === 401 ? "authentication_error" : status === 429 ? "insufficient_quota" : status < 500 ? "invalid_request_error" : "upstream_error");
  return new Response(JSON.stringify({ error: { type: errorType, message } }), { status, headers });
}

const TIMEOUT_TEXT = /\btimed? ?out\b|\btimeout\b|\bstalled?\b|deadline exceeded/i;
const OVERFLOW_TEXT = /context_length_exceeded|context window|context length|too many tokens|prompt is too long/i;

/**
 * Name what an unclassified throw means for the caller.
 *
 * A gateway deadline and an upstream fault are different facts: the first says
 * "we stopped waiting", the second says "the provider broke". Collapsing both
 * into 502 told the caller nothing and made every slow Neon turn look like a
 * broken model.
 */
function classifyFailure(error, fallback) {
  const detail = error instanceof Error && error.message
    ? extractErrorText(error.message, MAX_ERROR_DETAIL_CHARS)
    : "";
  const text = `${detail} ${error?.code ?? ""}`;
  if (TIMEOUT_TEXT.test(text)) {
    return {
      status: 504,
      type: "upstream_timeout",
      message: detail || "The Gemini Web turn exceeded its deadline.",
    };
  }
  if (OVERFLOW_TEXT.test(text)) {
    return {
      status: 400,
      type: "invalid_request_error",
      message: detail || "The Gemini Web conversation exceeds the model context window.",
    };
  }
  return { ...fallback, message: detail || fallback.message };
}

function guardDialectStream(response, onComplete) {
  const guard = createTextDialectGuard();
  let turnId = "";
  let captured = "";
  let captureOverflow = false;
  let completed = false;
  const complete = () => {
    if (completed || !onComplete || !turnId || captureOverflow) return;
    completed = true;
    onComplete({ turnId, text: captured });
  };
  return rebuildResponse(response, transformSseStream(response.body, {
    onFrame(frame, emit) {
      guard.check(frame);
      if (onComplete && frame.data) {
        if (frame.isDone) {
          complete();
        } else {
          const value = frame.json();
          if (value && typeof value === "object") {
            if (!turnId && typeof value.id === "string") turnId = value.id;
            const delta = value.choices?.[0]?.delta?.content;
            if (typeof delta === "string" && delta.length > 0 && !captureOverflow) {
              if (captured.length + delta.length <= MAX_CAPTURED_REPLY_CHARS) captured += delta;
              else captureOverflow = true;
            }
          }
        }
      }
      emit(frame.raw + "\n\n");
    },
    onFlush() {
      guard.finish();
      complete();
    },
  }));
}

function normalizeGeminiWebConfig(value) {
  const base = {
    proxy: "",
    binary: defaultGeminiWebBinary(),
    continueSession: true,
    sessionTtlMs: DEFAULT_SESSION_TTL_MS,
    saveHistory: false,
    concurrency: DEFAULT_WEB_CONCURRENCY,
    headerTimeoutMs: DEFAULT_WEB_TIMEOUT_MS,
    idleTimeoutMs: DEFAULT_WEB_TIMEOUT_MS,
  };
  if (value === undefined) return { mode: "auto", ...base };
  if (typeof value === "boolean") return { mode: value ? "on" : "off", ...base };
  return {
    mode: value.enabled === false ? "off" : "on",
    proxy: value.proxy ?? "",
    binary: value.binary ?? defaultGeminiWebBinary(),
    continueSession: value.continueSession !== false,
    sessionTtlMs: Number.isInteger(value.sessionTtlMs) && value.sessionTtlMs >= 60_000
      ? value.sessionTtlMs
      : DEFAULT_SESSION_TTL_MS,
    saveHistory: value.saveHistory === true,
    concurrency: Number.isInteger(value.concurrency) && value.concurrency >= 0
      ? value.concurrency
      : DEFAULT_WEB_CONCURRENCY,
    headerTimeoutMs: Number.isInteger(value.headerTimeoutMs) ? value.headerTimeoutMs : DEFAULT_WEB_TIMEOUT_MS,
    idleTimeoutMs: Number.isInteger(value.idleTimeoutMs) ? value.idleTimeoutMs : DEFAULT_WEB_TIMEOUT_MS,
  };
}

/** The account fields every worker call shares, including the concurrency cap (0 = unlimited). */
function accountPayload(settings, handle, decoded) {
  return {
    handle,
    ...decoded,
    proxy: settings.proxy,
    ...(settings.saveHistory ? { saveHistory: true } : {}),
    concurrency: settings.concurrency ?? 0,
  };
}

function toModelSpec(entry, accountAccess) {
  const levels = Array.isArray(entry.thinkingLevels) ? entry.thinkingLevels.filter(Boolean) : [];
  const contextWindow = Number.isInteger(entry.contextWindow) && entry.contextWindow > 0
    ? entry.contextWindow
    : DEFAULT_CONTEXT_WINDOW;
  const spec = {
    id: entry.id,
    name: entry.displayName || entry.id,
    api: "openai-completions",
    baseUrl: "https://gemini.google.com",
    reasoning: levels.length > 0,
    input: ["text", "image"],
    supportsTools: true,
    contextWindow,
    maxTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (levels.length > 0) {
    spec.thinking = {
      efforts: levels,
      defaultEffort: levels.includes("medium") ? "medium" : levels[0],
    };
  }
  if (accountAccess && Object.keys(accountAccess).length > 0) {
    spec.accountAccess = accountAccess;
  }
  return spec;
}

export function createRemoteGeminiWeb({
  config,
  storage,
  registry,
  resolveModel,
  observeTurn = () => ({}),
  worker: injectedWorker,
}) {
  const settings = normalizeGeminiWebConfig(config.geminiWeb);
  let worker = injectedWorker;
  const ownWorker = !injectedWorker;
  const seenCookieVersion = new Map();
  let registered = false;
  let closed = false;

  const activeRows = () => storage.credentials.list(GEMINI_WEB_PROVIDER)
    .filter(row => !row.disabledCause && row.credential?.type === "oauth");

  const isEnabled = () => {
    if (closed || settings.mode === "off") return false;
    if (settings.mode === "on") return true;
    return activeRows().length > 0 && (Boolean(worker) || hasGeminiWebBinary(settings.binary));
  };

  const getWorker = () => {
    if (closed) throw new Error("Gemini Web bridge is closed.");
    if (!worker) {
      worker = createGeminiWebWorker({
        binary: settings.binary,
        onExit: () => {
          if (!closed) {
            process.stderr.write("zproxy-gemini-web worker exited unexpectedly; it will restart on the next request.\n");
            worker = undefined;
            seenCookieVersion.clear();
          }
        },
      });
    }
    return worker;
  };

  const oauthProvider = createGeminiWebOAuthProvider({ getWorker, proxy: settings.proxy });

  const persistRowUpdate = async (row, patch) => {
    if (closed) return;
    const upsertOAuth = storage.credentials.upsertOAuth;
    const upsert = storage.credentials.upsert;
    if (typeof upsertOAuth !== "function" && typeof upsert !== "function") return;
    const current = storage.credentials.list(GEMINI_WEB_PROVIDER).find(item => item.id === row.id && !item.disabledCause);
    if (!current || current.credential?.type !== "oauth") return;
    let decoded;
    try { decoded = decodeGeminiWebCredential(current.credential); } catch { return; }
    const next = {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: patch.cookies?.length ? patch.cookies : decoded.cookies,
        email: patch.email || current.credential.email,
        accountId: current.credential.accountId,
        tier: patch.tier || current.credential.tier,
        authUser: decoded.authUser,
        language: decoded.language,
        chrome: decoded.chrome,
        rotatedAt: patch.rotatedAt ?? (patch.cookies?.length ? Date.now() : decoded.rotatedAt),
        contextWindow: patch.contextWindow ?? current.credential.contextWindow,
        models: patch.models ?? current.credential.models,
        expires: patch.expires ?? current.credential.expires,
      }),
    };
    try {
      if (typeof upsertOAuth === "function") {
        await upsertOAuth.call(storage.credentials, GEMINI_WEB_PROVIDER, next);
      } else {
        await upsert.call(storage.credentials, GEMINI_WEB_PROVIDER, next);
      }
    } catch {}
  };

  const syncRotatedCookies = async (row, handle) => {
    if (closed || !row || !worker) return;
    try {
      const snapshot = await worker.cookies(handle);
      const version = Number(snapshot?.cookieVersion ?? 0);
      if (version > (seenCookieVersion.get(handle) ?? 0) && Array.isArray(snapshot?.cookies) && snapshot.cookies.length) {
        seenCookieVersion.set(handle, version);
        await persistRowUpdate(row, { cookies: snapshot.cookies, rotatedAt: Date.now() });
      }
    } catch {}
  };

  // Follow upstream accounts.Manager: warm up real worker clients asynchronously
  // at gateway startup when online networking is permitted so Init/Rotate/telemetry
  // finish before the first user chat request arrives.
  const warmupAccounts = async rows => {
    if (closed || injectedWorker || config.discovery === "offline") return;
    for (const row of rows) {
      if (closed) return;
      let decoded;
      try { decoded = decodeGeminiWebCredential(row.credential); } catch { continue; }
      try {
        const handle = geminiWebHandle(row.credential, row.id);
        const reply = await getWorker().models({
          account: accountPayload(settings, handle, decoded),
          refresh: false,
        });
        if (!closed && Number(reply?.cookieVersion ?? 0) > (seenCookieVersion.get(handle) ?? 0) && Array.isArray(reply?.cookies) && reply.cookies.length) {
          seenCookieVersion.set(handle, Number(reply.cookieVersion));
          await persistRowUpdate(row, {
            cookies: reply.cookies,
            rotatedAt: Date.now(),
            email: reply.email,
            tier: reply.tier,
            contextWindow: reply.contextWindow,
            models: Array.isArray(reply.models) && reply.models.length ? reply.models : undefined,
          });
        }
      } catch {}
    }
  };

  if (settings.mode === "on" && !worker && !hasGeminiWebBinary(settings.binary)) {
    throw new Error(`Gemini Web is enabled in remote.json, but ${settings.binary} is missing. Run python3 scripts/prepare-gemini-web.py first.`);
  }

  const refresh = async () => {
    if (!isEnabled()) {
      if (registered) {
        registry.unregisterProvider(GEMINI_WEB_PROVIDER);
        unregisterOAuthProvider(GEMINI_WEB_PROVIDER);
        registered = false;
      }
      return;
    }
    registerOAuthProvider({ ...oauthProvider, sourceId: SOURCE_ID });
    registered = true;

    const rows = activeRows();
    if (rows.length === 0) {
      registry.registerProvider(GEMINI_WEB_PROVIDER, {
        api: "openai-completions",
        baseUrl: "https://gemini.google.com",
        models: [],
        oauth: oauthProvider,
      }, SOURCE_ID);
      return;
    }

    const byId = new Map();
    const accessById = new Map();
    const pendingWarmup = [];

    for (const row of rows) {
      let decoded;
      try { decoded = decodeGeminiWebCredential(row.credential); } catch { continue; }
      const cached = Array.isArray(row.credential.models) ? row.credential.models : [];
      const shouldDiscover = config.discovery === "online"
        || (config.discovery === "online-if-uncached" && cached.length === 0);

      let discovered = cached;
      if (shouldDiscover) {
        try {
          const handle = geminiWebHandle(row.credential, row.id);
          const reply = await getWorker().models({
            account: accountPayload(settings, handle, decoded),
            refresh: config.discovery === "online",
          });
          if (Array.isArray(reply?.models) && reply.models.length > 0) {
            discovered = reply.models;
            const changedVersion = Number(reply.cookieVersion ?? 0) > (seenCookieVersion.get(handle) ?? 0);
            if (Number(reply.cookieVersion ?? 0) > 0) seenCookieVersion.set(handle, Number(reply.cookieVersion));
            await persistRowUpdate(row, {
              cookies: reply.cookies,
              rotatedAt: changedVersion ? Date.now() : decoded.rotatedAt,
              email: reply.email,
              tier: reply.tier,
              contextWindow: reply.contextWindow,
              models: reply.models,
            });
          }
        } catch (error) {
          process.stderr.write(`zproxy-gemini-web discovery warning for account ${row.id}: ${extractErrorText(error?.message ?? String(error), 200)}\n`);
        }
      } else {
        pendingWarmup.push(row);
      }

      const accountKey = oauthAccountKey(row.credential);
      for (const entry of discovered) {
        if (!entry?.id) continue;
        const existing = byId.get(entry.id);
        if (!existing || (entry.contextWindow ?? 0) > (existing.contextWindow ?? 0)) {
          byId.set(entry.id, entry);
        }
        if (accountKey) {
          let map = accessById.get(entry.id);
          if (!map) { map = {}; accessById.set(entry.id, map); }
          map[accountKey] = { available: true };
        }
      }
    }

    const models = [...byId.values()].map(entry => toModelSpec(entry, accessById.get(entry.id)));
    registry.registerProvider(GEMINI_WEB_PROVIDER, {
      api: "openai-completions",
      baseUrl: "https://gemini.google.com",
      models,
      oauth: oauthProvider,
    }, SOURCE_ID);

    if (pendingWarmup.length > 0) {
      void warmupAccounts(pendingWarmup);
    }
  };

  const handle = async (request, scope) => {
    if (!isEnabled()) return undefined;
    const body = await request.clone().json();
    const model = resolveModel(body.model);
    if (!model || model.provider !== GEMINI_WEB_PROVIDER) return undefined;
    if (scope.completionPath === "/v1/completions") {
      return failureResponse(400, "Gemini Web requires chat completions (/v1/chat/completions).");
    }
    if (!scope.allows(model)) return failureResponse(403, "The model is not allowed.");

    let prepared;
    try { prepared = prepareGeminiWebRequest(body, model); }
    catch (error) { return failureResponse(400, error.message); }

    const useLocalDecode = prepared.useXmlDecode || body.stream !== true;
    let decodeRecipe;
    if (useLocalDecode) {
      try {
        decodeRecipe = serializeRecipe(descriptorFor({
          ...model,
          compat: {
            streamMarkupHealingPattern: null,
            ...(prepared.useXmlDecode ? { inbandToolDialect: "xml" } : {}),
          },
        }));
      } catch {
        return failureResponse(502, "The Gemini Web model cannot be decoded locally.");
      }
    }

    const keyHash = createHash("sha256").update(JSON.stringify([model.id, body.prompt_cache_key ?? body.messages?.[0]])).digest("hex");
    const session = scope.credentialSessionId(GEMINI_WEB_PROVIDER, keyHash);
    const initial = await registry.getApiKeyWithCredentialForProvider(GEMINI_WEB_PROVIDER, session, {
      modelId: model.id, baseUrl: model.baseUrl, signal: request.signal,
    });
    if (!initial?.apiKey) {
      return failureResponse(401, "No signed-in Gemini Web account is configured. Run gemini-web-login.mjs to sign in with your browser.");
    }

    const metaByKey = new Map();
    const remember = entry => {
      if (entry && typeof entry === "object" && typeof entry.apiKey === "string") {
        metaByKey.set(entry.apiKey, entry);
      }
      return entry;
    };
    remember(initial);
    const resolveKey = registry.resolver(model, session);
    const resolver = seedApiKeyResolver(initial, async context => remember(await resolveKey(context)));

    const controller = new AbortController();
    const onAbort = () => controller.abort(request.signal.reason);
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
    const release = scope.retain();
    let finished = false;
    let activeRow;
    let activeHandle;
    const finish = () => {
      if (finished) return;
      finished = true;
      controller.abort();
      request.signal.removeEventListener("abort", onAbort);
      release();
      if (activeRow && activeHandle) void syncRotatedCookies(activeRow, activeHandle);
    };

    const observer = observeTurn(model);
    const trace = traceContext.getStore();
    trace?.write("resolved_route", {
      model: body.model, provider: model.provider, api: model.api,
      upstreamModel: model.id, rawHandoffEligible: false,
    });

    let failure;
    try {
      const response = await withAuth(resolver, async apiKey => {
        const meta = metaByKey.get(apiKey);
        const row = meta?.credentialId != null
          ? storage.credentials.list(GEMINI_WEB_PROVIDER).find(item => item.id === meta.credentialId)
          : activeRows().find(item => item.credential?.access === apiKey);
        const decoded = decodeGeminiWebCredential(apiKey);
        const handleId = geminiWebHandle(row?.credential ?? meta?.oauthIdentity ?? { accountId: session }, row?.id ?? meta?.credentialId);
        activeRow = row;
        activeHandle = handleId;

        const deadline = setTimeout(
          () => controller.abort(new Error("The Gemini Web turn timed out.")),
          settings.headerTimeoutMs,
        );
        try {
          observer.onContact?.(new URL("https://gemini.google.com/"));
          trace?.write("upstream_request", { url: "unix://zproxy-gemini-web/chat", method: "POST", model: model.id });
          const currentWorker = getWorker();
          let reply = await currentWorker.chat({
            account: accountPayload(settings, handleId, decoded),
            model: model.id,
            messages: prepared.messages,
            ...(prepared.reasoningEffort ? { reasoning_effort: prepared.reasoningEffort } : {}),
            ...(prepared.turnDirective ? { turn_directive: prepared.turnDirective } : {}),
            include_usage: prepared.includeUsage,
            ...(settings.continueSession ? {
              continue_session: true,
              session_ttl_ms: settings.sessionTtlMs,
              session_scope: scope.name,
              ...(prepared.resumeKey ? { resume_key: prepared.resumeKey } : {}),
              ...(prepared.resumeCandidates.length > 0 ? { resume_candidates: prepared.resumeCandidates } : {}),
            } : {}),
            ...(prepared.useXmlDecode ? { client_tools: true } : {}),
          }, { signal: controller.signal });

          if (reply.ok && /text\/event-stream/i.test(reply.headers.get("content-type") ?? "")) {
            const bindAlias = settings.continueSession && prepared.useXmlDecode && typeof currentWorker.bindSession === "function"
              ? ({ turnId, text }) => {
                  try {
                    const canonicalText = canonicalXmlAssistantReply(text, model.id, prepared.activeTools, prepared.allTools);
                    const canonicalKey = hashWorkerHistory([...prepared.messages, { role: "assistant", content: canonicalText }]);
                    void currentWorker.bindSession({
                      turnId,
                      handle: handleId,
                      sessionScope: scope.name,
                      key: canonicalKey,
                      sessionTtlMs: settings.sessionTtlMs,
                    }).catch(() => {});
                  } catch {}
                }
              : undefined;
            if (reply.body) reply = guardDialectStream(reply, bindAlias);
            const checked = await admit(reply, controller.signal, settings.headerTimeoutMs, undefined, observer.classifyError);
            if (checked.error) reply = checked.error;
            else reply = checked.response;
          }
          if (reply.ok) {
            if (!/text\/event-stream/i.test(reply.headers.get("content-type") ?? "")) {
              await reply.body?.cancel();
              throw new Error("The Gemini Web worker did not return an event stream.");
            }
            if (row) void syncRotatedCookies(row, handleId);
            return reply;
          }
          if (row) void syncRotatedCookies(row, handleId);
          const rejected = await rejectedResponse(reply, controller.signal, settings.headerTimeoutMs);
          const detail = extractErrorText(rejected.text, MAX_ERROR_DETAIL_CHARS);
          // A 504 from the worker already means "Google went quiet"; keep that
          // meaning instead of relabelling it as a generic upstream fault.
          const type = reply.status === 401 ? "authentication_error"
            : reply.status === 429 ? "insufficient_quota"
              : reply.status === 504 ? "upstream_timeout"
                : reply.status < 500 ? "invalid_request_error" : "upstream_error";
          failure = { status: reply.status, type, retryAfter: reply.headers.get("retry-after"), ...(detail ? { detail } : {}) };
          throw Object.assign(new Error(detail || rejected.text), { status: reply.status, headers: reply.headers });
        } finally {
          clearTimeout(deadline);
        }
      }, { signal: controller.signal, isAuthError: error => [401, 403, 429].includes(error?.status) });

      const recordUsage = usage => {
        usage.cost = calculateCost(model, usage);
        recordGatewayUsage(storage, model, { installId: scope.name, app: "zproxy" }, usage);
      };

      if (decodeRecipe) {
        const headers = new Headers({ "x-zproxy-decode": "1" });
        for (const name of SAFE_HEADERS) if (response.headers.has(name)) headers.set(name, response.headers.get(name));
        const alias = typeof body.model === "string" && Buffer.byteLength(body.model) <= 128
          && !/[\u0000-\u001f\u007f-\u009f]/u.test(body.model) ? body.model : "";
        const metadata = {
          decoder: "omp-response", version: 2, modelAlias: alias,
          requestId: trace?.requestId ?? randomUUID().replaceAll("-", ""), attempt: 1,
          isStreaming: body.stream === true, recipe: decodeRecipe,
        };
        try {
          const stream = framed(metadata, response.body, finish, controller.signal,
            settings.idleTimeoutMs, usageTap(recordUsage, "openai-completions"));
          return new Response(stream, { status: response.status, headers });
        } catch (error) {
          await response.body?.cancel().catch(() => {});
          throw error;
        }
      }

      const observed = createUsageTap(response, {
        onUsage(value) {
          const usage = {
            input: value.uncachedInput ?? 0, output: value.output ?? 0, cacheRead: value.cachedInput ?? 0,
            cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
          usage.totalTokens = usage.input + usage.output + usage.cacheRead;
          recordUsage(usage);
        },
      });
      const headers = new Headers({ "x-zproxy-passthrough": "1" });
      for (const name of SAFE_HEADERS) if (response.headers.has(name)) headers.set(name, response.headers.get(name));
      if (!observed.body) { finish(); return new Response(null, { status: response.status, headers }); }
      const reader = observed.body.getReader();
      return new Response(new ReadableStream({
        async pull(target) {
          try {
            const item = await timeoutRead(reader, settings.idleTimeoutMs, controller.signal);
            if (item.done) { reader.releaseLock(); finish(); target.close(); }
            else target.enqueue(item.value);
          } catch {
            finish();
            try { await reader.cancel(); } catch {}
            try { reader.releaseLock(); } catch {}
            target.error(new Error("The Gemini Web response stopped."));
          }
        },
        async cancel(reason) {
          finish();
          try { await reader.cancel(reason); } finally { try { reader.releaseLock(); } catch {} }
        },
      }, { highWaterMark: 0 }), { status: response.status, headers });
    } catch (error) {
      finish();
      const fallback = failure?.status >= 400 && failure.status <= 599
        ? { status: failure.status, type: failure.type, message: failure.detail || "The Gemini Web request failed." }
        : error?.status >= 400 && error.status <= 599
          ? { status: error.status, type: undefined, message: "The Gemini Web request failed." }
          : { status: 502, type: "upstream_error", message: "The Gemini Web request failed." };
      const verdict = failure?.status >= 400 && failure.status <= 599
        ? { status: fallback.status, type: failure.type, message: fallback.message }
        : classifyFailure(error, fallback);
      return failureResponse(verdict.status, verdict.message, { type: verdict.type, retryAfter: failure?.retryAfter });
    }
  };

  return {
    refresh,
    handle,
    oauthProvider,
    async close() {
      if (closed) return;
      closed = true;
      if (registered) {
        try { registry.unregisterProvider(GEMINI_WEB_PROVIDER); } catch {}
        try { unregisterOAuthProvider(GEMINI_WEB_PROVIDER); } catch {}
        registered = false;
      }
      seenCookieVersion.clear();
      if (ownWorker && worker) {
        const current = worker;
        worker = undefined;
        await current.close();
      }
    },
  };
}
