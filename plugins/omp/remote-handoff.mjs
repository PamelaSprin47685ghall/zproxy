// Retain OMP request shaping and auth. Transfer the successful body before its parser can read it.
import { randomUUID } from "node:crypto";
import { encodeResponse, encodeStream } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import {
  extractErrorText,
  INVALID_PROMPT_SAFETY_NOTE,
  isInvalidPromptErrorText,
  isInvalidPromptValue,
  MAX_ERROR_DETAIL_CHARS,
} from "./error-redact.mjs";
import { errorSnippet, quotaWording } from "./router/attempt.mjs";
import { traceContext, traceHeaders, traceStream, traceUrl } from "./trace.mjs";

async function* terminalEvents(message) {
  for (const part of message.content) {
    if (part.type === "thinking") yield { type: "thinking_delta", delta: part.thinking };
    else if (part.type === "redactedThinking") yield { type: "thinking_delta", delta: part.data };
  }
  for (const part of message.content) {
    if (part.type === "text") yield { type: "text_delta", delta: part.text };
  }
  for (let index = 0; index < message.content.length; index++) {
    const part = message.content[index];
    if (part.type === "toolCall") {
      yield { type: "toolcall_start", contentIndex: index, partial: message };
      yield { type: "toolcall_end", contentIndex: index, toolCall: part };
    }
  }
  yield { type: "done", reason: message.stopReason, message };
}


const SAFE_HEADERS = ["content-type", "cache-control", "retry-after"];
const RAW_PATHS = /(?:\/chat\/completions|\/responses|\/messages|:streamGenerateContent|:rawPredict)$/;
const MAX_EVENT_BYTES = 65536;
const MAX_ADMISSION_BYTES = 8 * 1024 * 1024;

function stopError() {
  return new DOMException("The raw response is closed.", "AbortError");
}

function abortable(signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? stopError());
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason ?? stopError()), { once: true });
  });
}

export function timeoutRead(reader, timeoutMs, signal) {
  let timer;
  let onAbort;
  const interrupted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? stopError());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs > 0) timer = setTimeout(() => reject(new Error("The upstream body stalled.")), timeoutMs);
  });
  return Promise.race([reader.read(), interrupted]).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  });
}

function eventObject(block) {
  const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
  if (data === "[DONE]") return { type: "done" };
  if (!data) return undefined;
  try { return JSON.parse(data); } catch { return undefined; }
}

const MAX_INVALID_PROMPT_RETRIES = 2;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

export { INVALID_PROMPT_SAFETY_NOTE, isInvalidPromptErrorText, isInvalidPromptValue };

export function isOpenAIPromptRetryModel(model) {
  return model?.api === "openai-codex-responses"
    || model?.api === "openai-responses"
    || model?.api === "azure-openai-responses"
    || model?.api === "openai-completions";
}

function messageEndsWithSafetyNote(item) {
  if (!item || typeof item !== "object" || item.role !== "user") return false;
  if (typeof item.content === "string") return item.content.trim() === INVALID_PROMPT_SAFETY_NOTE;
  if (Array.isArray(item.content)) {
    return item.content.length === 1
      && (item.content[0]?.type === "input_text" || item.content[0]?.type === "text")
      && typeof item.content[0]?.text === "string"
      && item.content[0].text.trim() === INVALID_PROMPT_SAFETY_NOTE;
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

export async function appendInvalidPromptSafetyNote(init, headersLike) {
  const headers = new Headers(headersLike ?? init?.headers);
  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  let text;
  try { text = await decodeRequestBodyText(init?.body, encoding); }
  catch { return undefined; }
  if (typeof text !== "string" || !text) return undefined;
  let payload;
  try { payload = JSON.parse(text); }
  catch { return undefined; }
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

const TIMEOUT_TEXT = /\btimed? ?out\b|\btimeout\b|\bstall(?:ed|s|ing)?\b|deadline exceeded/i;
const OVERFLOW_TEXT = /context_length_exceeded|context window|context length|too many tokens|prompt is too long/i;

function streamError(value, classifyError) {
  const payload = value?.response ?? value;
  const nestedError = payload?.error ?? payload?.status_details?.error;
  if (!nestedError && payload?.type !== "error") return undefined;
  const error = nestedError ?? payload;
  const invalidPrompt = isInvalidPromptValue(value);
  const type = String(error.type ?? error.status ?? error.code ?? "").toLowerCase();
  const code = Number(error.code);
  const raw = JSON.stringify(payload);
  const quota = !invalidPrompt && (classifyError?.(raw) === "quota" || quotaWording(raw) || /quota|billing/i.test(type));
  const overflow = !quota && !invalidPrompt && OVERFLOW_TEXT.test(raw);
  const timedOut = !quota && !invalidPrompt && !overflow && TIMEOUT_TEXT.test(raw);
  const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code
    : invalidPrompt ? 400
    : quota || /rate|resource_exhausted|429/.test(type) ? 429
    : /permission|forbidden|403/.test(type) ? 403
    : /auth|401/.test(type) ? 401
    : timedOut ? 504
    : overflow ? 400 : 502;
  const detail = extractErrorText(payload, MAX_ERROR_DETAIL_CHARS);
  const message = detail || "The upstream stream returned an error.";
  return {
    quota,
    invalidPrompt,
    detail,
    response: new Response(JSON.stringify({ error: {
      type: quota ? "insufficient_quota"
        : invalidPrompt || overflow ? "invalid_request_error"
          : timedOut ? "upstream_timeout" : "upstream_error",
      message,
      ...(detail ? { detail } : {}),
    } }),
      { status, headers: { "Content-Type": "application/json", ...(quota || invalidPrompt || overflow ? { "x-should-retry": "false" } : {}) } }),
  };
}

function stripOverflowOutputCap(bodyText, errorText) {
  if (typeof bodyText !== "string" || !errorText) return undefined;
  if (!/context_length_exceeded|exceeds the model's context window/i.test(errorText)) return undefined;
  if (!/max_output_tokens|max_completion_tokens|max_tokens/i.test(errorText)) return undefined;
  let payload;
  try { payload = JSON.parse(bodyText); } catch { return undefined; }
  if (!payload || typeof payload !== "object") return undefined;
  let changed = false;
  for (const key of ["max_output_tokens", "max_completion_tokens", "max_tokens"]) {
    if (key in payload) { delete payload[key]; changed = true; }
  }
  return changed ? JSON.stringify(payload) : undefined;
}

function publicFailure(response) {
  const headers = new Headers({ "content-type": "application/json" });
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter && retryAfter.length <= 128) headers.set("retry-after", retryAfter);
  return { status: response.status >= 400 && response.status <= 599 ? response.status : 502, headers };
}

// SDK error readers receive a bounded body; the route policy gets only a category.
export async function rejectedResponse(response, signal, timeoutMs) {
  if (!response.body) return { response, text: "" };
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    while (size < MAX_EVENT_BYTES) {
      const item = await timeoutRead(reader, timeoutMs, signal);
      if (item.done) break;
      const part = item.value.subarray(0, MAX_EVENT_BYTES - size);
      parts.push(part);
      size += part.byteLength;
    }
  } finally {
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
  const bytes = Buffer.concat(parts, size);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return { response: new Response(bytes, { status: response.status, statusText: response.statusText, headers }),
    text: bytes.toString("utf8") };
}

const RESPONSE_TOOL_ITEM_TYPES = new Set(["function_call", "custom_tool_call", "computer_call"]);

function useful(value) {
  const data = value?.response ?? value;
  if (!data || typeof data !== "object") return false;
  if (value.type === "done" || value.type === "response.done" || value.type === "response.incomplete"
      || /(?:completed|message_stop)$/.test(value.type ?? "")) return true;
  if (typeof value.delta === "string" && value.delta.length) return true;
  if (value.delta?.text || value.delta?.thinking || value.delta?.partial_json) return true;
  if (value.type === "content_block_start" && value.content_block?.type === "tool_use") return true;
  if (value.type === "response.function_call_arguments.done"
      || value.type === "response.custom_tool_call_input.done") return true;
  if (value.type === "response.output_item.added" && RESPONSE_TOOL_ITEM_TYPES.has(value.item?.type)) return true;
  if (value.type === "response.output_item.done" && value.item && typeof value.item === "object"
      && (RESPONSE_TOOL_ITEM_TYPES.has(value.item.type) || value.item.type === "message")) return true;
  if (data.choices?.some(choice => choice.finish_reason || choice.delta?.content || choice.delta?.reasoning_content
      || choice.delta?.reasoning || choice.delta?.tool_calls?.length)) return true;
  return data.candidates?.some(candidate => candidate.finishReason || candidate.content?.parts?.some(part =>
    part.text || part.functionCall || part.inlineData)) === true;
}

// Inspect only the beginning. A provider's 200 error must remain eligible for OMP's retry policy.
export async function admit(response, signal, timeoutMs, acceptEvent = () => false, classifyError = undefined) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const held = [];
  let bytes = 0;
  let pending = "";
  const checkBlocks = async (blocks) => {
    for (const block of blocks) {
      const value = eventObject(block);
      const found = streamError(value, classifyError);
      if (found) {
        await reader.cancel();
        reader.releaseLock();
        for (const name of ["retry-after", "x-ratelimit-reset", "x-ratelimit-reset-after"]) {
          if (response.headers.has(name)) found.response.headers.set(name, response.headers.get(name));
        }
        return { error: found.response, quota: found.quota, invalidPrompt: found.invalidPrompt, detail: found.detail };
      }
      if (useful(value) || acceptEvent(value)) {
        return { response: new Response(new ReadableStream({
          async pull(controller) {
            if (held.length) controller.enqueue(held.shift());
            else {
              const item = await reader.read();
              if (item.done) { reader.releaseLock(); controller.close(); }
              else controller.enqueue(item.value);
            }
          },
          async cancel(reason) { try { await reader.cancel(reason); } finally { reader.releaseLock(); } },
        }), { status: response.status, headers: response.headers }) };
      }
    }
    return undefined;
  };
  try {
    while (true) {
      const next = await timeoutRead(reader, timeoutMs, signal);
      if (next.done) break;
      held.push(next.value);
      pending += decoder.decode(next.value.subarray(0, MAX_ADMISSION_BYTES - bytes), { stream: true });
      bytes += next.value.byteLength;
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop();
      const decided = await checkBlocks(blocks);
      if (decided) return decided;
      if (bytes >= MAX_ADMISSION_BYTES) throw new Error("The upstream sent no usable event within the admission limit.");
    }
    pending += decoder.decode();
    if (pending.trim()) {
      const decided = await checkBlocks([pending]);
      if (decided) return decided;
    }
    reader.releaseLock();
    const emptyMessage = "The upstream stream ended before a result.";
    return { error: new Response(JSON.stringify({ error: { message: emptyMessage } }),
      { status: 502, headers: { "Content-Type": "application/json" } }), detail: emptyMessage };
  } catch (error) {
    try { await reader.cancel(error); } finally { reader.releaseLock(); }
    throw error;
  }
}

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function natural(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Parse only bounded usage records. Text deltas remain bytes and never become OMP messages here.
export function usageTap(onUsage, api) {
  const decoder = new TextDecoder();
  const usage = emptyUsage();
  let pending = "";
  let overflow = false;
  const inspect = block => {
    if (!/"(?:usage|usageMetadata)"\s*:/.test(block)) return;
    const value = eventObject(block);
    const row = value?.usage ?? value?.response?.usage ?? value?.message?.usage
      ?? value?.usageMetadata ?? value?.response?.usageMetadata;
    if (!row || typeof row !== "object") return;
    let read = natural(row.cache_read_input_tokens ?? row.prompt_tokens_details?.cached_tokens
      ?? row.input_tokens_details?.cached_tokens ?? row.cachedContentTokenCount);
    const write = natural(row.cache_creation_input_tokens);
    const prompt = natural(row.prompt_tokens ?? row.promptTokenCount ?? row.input_tokens
      ?? (row.totalTokenCount !== undefined ? row.totalTokenCount - natural(row.candidatesTokenCount) - natural(row.thoughtsTokenCount) : 0));
    if (api !== "anthropic-messages") read = Math.min(read, prompt);
    const input = api === "anthropic-messages" ? natural(row.input_tokens) : Math.max(0, prompt - read);
    usage.input = Math.max(usage.input, input);
    usage.output = Math.max(usage.output, natural(row.output_tokens ?? row.completion_tokens ?? row.candidatesTokenCount)
      + natural(row.thoughtsTokenCount));
    usage.cacheRead = Math.max(usage.cacheRead, read);
    usage.cacheWrite = Math.max(usage.cacheWrite, write);
  };
  return {
    push(bytes) {
      const text = decoder.decode(bytes, { stream: true });
      for (const line of text.split(/(?<=\n)/)) {
        if (overflow) {
          if (/^\r?\n$/.test(line)) overflow = false;
          continue;
        }
        pending += line;
        if (pending.length > MAX_EVENT_BYTES) { pending = ""; overflow = true; continue; }
        if (/\r?\n\r?\n$/.test(pending)) { inspect(pending); pending = ""; }
      }
    },
    finish() {
      usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      if (usage.totalTokens) onUsage(usage);
    },
  };
}

export function framed(metadata, raw, finish, signal, timeoutMs, tap) {
  const encoded = new TextEncoder().encode(JSON.stringify(metadata));
  if (encoded.byteLength > 16384) throw new Error("The decode metadata exceeds its limit.");
  const prefix = new Uint8Array(4 + encoded.byteLength);
  new DataView(prefix.buffer).setUint32(0, encoded.byteLength);
  prefix.set(encoded, 4);
  const reader = raw.getReader();
  let initial = true;
  let ended = false;
  const close = async () => {
    if (ended) return;
    ended = true;
    try { tap.finish(); } finally { await finish(); }
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        if (initial) { initial = false; controller.enqueue(prefix); return; }
        const item = await timeoutRead(reader, timeoutMs, signal);
        if (item.done) {
          reader.releaseLock();
          await close();
          controller.close();
        } else { tap.push(item.value); controller.enqueue(item.value); }
      } catch (error) {
        const closing = close();
        try { await reader.cancel(error); } catch {}
        try { reader.releaseLock(); } catch {}
        await closing;
        controller.error(new Error("The upstream response ended unexpectedly."));
      }
    },
    async cancel(reason) {
      const closing = close();
      try { await reader.cancel(reason); }
      finally { try { reader.releaseLock(); } catch {} await closing; }
    },
  });
}

export function createRawHandoff({ descriptorFor, serializeRecipe, chooseFetch = () => fetch,
  isOAuth = () => false, wrapRaw = response => response,
  wireInfo = () => undefined,
  observeTurn = () => ({}),
  priceUsage = () => {}, headerTimeoutMs = 120000, idleTimeoutMs = 120000 }) {
  return async turn => {
    try { if (!descriptorFor(turn.model, turn.options)) return undefined; }
    catch { return undefined; }
    const trace = traceContext.getStore();
    const { promise: captured, resolve: capture } = Promise.withResolvers();
    const controller = turn.controller;
    const observer = observeTurn(turn.model);
    const base = turn.options.fetch ?? chooseFetch(turn.model);
    let transferred = false;
    let attempts = 0;
    let lastFailure;
    let events;
    let finalized = false;
    const finish = async () => {
      if (finalized) return;
      finalized = true;
      if (!controller.signal.aborted) controller.abort(stopError());
      try { await events?.result(); } catch {}
      finally { turn.settle(); }
    };
    let deadline = setTimeout(() => controller.abort(new Error("The upstream response headers timed out.")), headerTimeoutMs);
    turn.options.preferWebsockets = false;
    // The ordinary watchdog cannot see progress while fetch deliberately awaits raw body ownership.
    turn.options.streamFirstEventTimeoutMs = 0;
    turn.options.streamIdleTimeoutMs = 0;
    if (turn.model?.provider === "muse-code" || turn.model?.provider === "meta") {
      if (typeof turn.options.maxTokens === "number") {
        if (turn.options.maxTokens < 16) turn.options.maxTokens = 16;
        else if (turn.options.maxTokens >= 1024) delete turn.options.maxTokens;
      }
    }
    turn.options.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const inference = method === "POST" && RAW_PATHS.test(url.pathname);
      let currentInit = init;
      let currentHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      currentHeaders.set("Accept-Encoding", "identity");
      let currentTraceBody = typeof init?.body === "string" ? init.body : undefined;
      if (!inference) {
        return await base(input, { ...currentInit, headers: currentHeaders });
      }
      const promptRetryEligible = isOpenAIPromptRetryModel(turn.model);
      let invalidPromptRetries = 0;
      let overflowStripped = false;
      const retryInvalidPrompt = async () => {
        if (!promptRetryEligible || invalidPromptRetries >= MAX_INVALID_PROMPT_RETRIES || controller.signal.aborted) return false;
        const rewritten = await appendInvalidPromptSafetyNote(currentInit, currentHeaders);
        if (!rewritten) return false;
        invalidPromptRetries++;
        currentInit = { ...currentInit, body: rewritten.body, headers: rewritten.headers };
        currentHeaders = rewritten.headers;
        currentTraceBody = rewritten.traceBody;
        return true;
      };
      while (true) {
        attempts++;
        observer.onContact?.(url);
        trace?.write("upstream_request", {
          url: traceUrl(url),
          method,
          headers: traceHeaders(currentHeaders),
          body: currentTraceBody ?? currentInit?.body,
          attempt: attempts,
        });
        const target = attempts === 1 ? input : (input instanceof Request ? input.url : input);
        let response = await base(target, { ...currentInit, headers: currentHeaders });
        if (trace) {
          trace.write("upstream_response_head", {
            status: response.status,
            statusText: response.statusText,
            headers: traceHeaders(response.headers),
            attempt: attempts,
          });
          if (response.body) {
            response = new Response(traceStream(response.body, trace, "upstream_raw_chunk"), {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          }
        }
        if (!response.ok) {
          const rejected = await rejectedResponse(response, controller.signal, headerTimeoutMs);
          if (response.status === 400 && !overflowStripped) {
            const stripped = stripOverflowOutputCap(currentTraceBody ?? currentInit?.body, rejected.text);
            if (stripped !== undefined) {
              overflowStripped = true;
              currentHeaders = new Headers(currentHeaders);
              currentHeaders.delete("content-length");
              currentInit = { ...currentInit, body: stripped, headers: currentHeaders };
              currentTraceBody = stripped;
              continue;
            }
          }
          if (isInvalidPromptErrorText(rejected.text) && await retryInvalidPrompt()) {
            continue;
          }
          const quota = observer.classifyError
            ? observer.classifyError(rejected.text) === "quota"
            : quotaWording(rejected.text);
          const invalidPrompt = isInvalidPromptErrorText(rejected.text);
          const detail = extractErrorText(rejected.text, MAX_ERROR_DETAIL_CHARS);
          lastFailure = {
            ...publicFailure(response),
            type: quota ? "insufficient_quota" : invalidPrompt ? "invalid_request_error" : "upstream_error",
            ...(detail ? { detail } : {}),
          };
          if (!quota && !invalidPrompt) return rejected.response;
          const retryHeaders = new Headers(rejected.response.headers);
          retryHeaders.set("x-should-retry", "false");
          return new Response(rejected.text, {
            status: rejected.response.status,
            statusText: rejected.response.statusText,
            headers: retryHeaders,
          });
        }
        if (!response.body || !/text\/event-stream/i.test(response.headers.get("content-type") ?? "")) {
          if (response.status === 200 && /application\/(?:[\w.+-]+\+)?json/i.test(response.headers.get("content-type") ?? "")) {
            const text = await errorSnippet(response, MAX_EVENT_BYTES);
            let parsed;
            try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
            if (parsed?.error) {
              if (isInvalidPromptValue(parsed)) {
                await response.body?.cancel().catch(() => {});
                if (await retryInvalidPrompt()) continue;
                const detail = extractErrorText(parsed, MAX_ERROR_DETAIL_CHARS) || extractErrorText(text, MAX_ERROR_DETAIL_CHARS);
                const message = detail || "Invalid prompt.";
                const promptError = Response.json(
                  { error: { type: "invalid_request_error", message, ...(detail ? { detail } : {}) } },
                  { status: 400, headers: { "Content-Type": "application/json", "x-should-retry": "false" } },
                );
                lastFailure = { ...publicFailure(promptError), type: "invalid_request_error", ...(detail ? { detail } : {}) };
                return promptError;
              }
              const raw = typeof parsed.error === "string"
                ? parsed.error
                : `${parsed.error.type ?? ""} ${parsed.error.message ?? ""} ${text}`;
              if (observer.classifyError?.(raw) === "quota" || quotaWording(raw)) {
                await response.body?.cancel().catch(() => {});
                const detail = extractErrorText(parsed, MAX_ERROR_DETAIL_CHARS) || extractErrorText(text, MAX_ERROR_DETAIL_CHARS);
                const message = detail || "The upstream response returned a quota error.";
                const quotaError = Response.json(
                  { error: { type: "insufficient_quota", message, ...(detail ? { detail } : {}) } },
                  { status: 429, headers: { "Content-Type": "application/json", "x-should-retry": "false" } },
                );
                lastFailure = { ...publicFailure(quotaError), type: "insufficient_quota", ...(detail ? { detail } : {}) };
                return quotaError;
              }
            }
          }
          return response;
        }
        const hint = wireInfo(response);
        const admitted = await admit(response, controller.signal, headerTimeoutMs, undefined, observer.classifyError);
        if (admitted.error) {
          if (admitted.invalidPrompt && await retryInvalidPrompt()) {
            continue;
          }
          lastFailure = {
            ...publicFailure(admitted.error),
            type: admitted.quota ? "insufficient_quota" : admitted.invalidPrompt ? "invalid_request_error" : "upstream_error",
            ...(admitted.detail ? { detail: admitted.detail } : {}),
          };
          return admitted.error;
        }
        if (transferred) { await admitted.response.body.cancel(); throw new Error("A raw turn cannot transfer a second response."); }
        const wireApi = hint?.api ?? (/\/responses$/.test(url.pathname) ? "openai-responses"
          : /\/chat\/completions$/.test(url.pathname) ? "openai-completions" : undefined);
        const recipe = hint?.recipe ?? descriptorFor(hint?.id ? { ...turn.model, id: hint.id } : turn.model,
          { ...turn.options, isOAuth: isOAuth(turn.model, currentHeaders) }, wireApi);
        if (!recipe) { await admitted.response.body.cancel(); throw new Error("The upstream wire has no local decoder."); }
        trace?.write("resolved_route", { model: turn.parsed.modelId, provider: turn.model.provider, api: recipe.api, upstreamModel: turn.model.id, toolNamePrefix: recipe.compat?.toolNamePrefix ?? null, rawHandoffEligible: true, recipe });
        transferred = true;
        clearTimeout(deadline);
        deadline = undefined;
        let upstreamTrace;
        if (process.env.ZPROXY_OMP_TRACE === "1") {
          let reqMeta;
          try {
            const rawTraceText = currentTraceBody ?? (typeof currentInit?.body === "string" ? currentInit.body : undefined);
            const sent = typeof rawTraceText === "string" ? JSON.parse(rawTraceText) : undefined;
            const tools = Array.isArray(sent?.tools) ? sent.tools : [];
            const toolNames = tools.map(t => t?.name ?? t?.function?.name).filter(Boolean);
            reqMeta = {
              upstreamModel: sent?.model ?? null,
              toolsCount: tools.length,
              hasGoalWireTool: toolNames.some(n => n === "goal" || n.endsWith("__goal") || n === "_goal"),
              toolChoice: typeof sent?.tool_choice === "string" ? sent.tool_choice : sent?.tool_choice && {
                type: sent.tool_choice.type, name: sent.tool_choice.name,
                ...(sent.tool_choice.function ? { function: { name: sent.tool_choice.function.name } } : {}),
              },
              reasoning: sent?.reasoning && { effort: sent.reasoning.effort, summary: sent.reasoning.summary },
              maxOutputTokens: sent?.max_output_tokens ?? sent?.max_tokens ?? null,
            };
          } catch { reqMeta = {}; }
          upstreamTrace = { host: url.host, path: url.pathname, status: response.status, ...reqMeta };
        }
        capture({ response: await wrapRaw(admitted.response, {
          model: turn.model, input, init: { ...currentInit, headers: currentHeaders }, fetch: base,
          signal: controller.signal, headerTimeoutMs, idleTimeoutMs,
        }), recipe, upstreamTrace });
        // Success never resolves to the server-side provider parser.
        return await abortable(controller.signal);
      }
    };
    try {
      events = turn.stream();
      const outcome = await Promise.race([
        captured.then(value => ({ raw: value })),
        events.result().then(value => ({ terminal: value })),
        abortable(controller.signal),
      ]);
      if (!outcome.raw) {
        await finish();
        const terminal = outcome.terminal;
        if (terminal && !terminal.error && terminal.stopReason !== "error" && terminal.stopReason !== "aborted" && Array.isArray(terminal.content)) {
          const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...terminal.usage };
          const message = { ...terminal, usage };
          priceUsage(turn.model, usage);
          turn.observeUsage(usage);
          observer.onUsage?.(usage);
          if (turn.parsed.stream) {
            return new Response(encodeStream(terminalEvents(message), turn.parsed.modelId, turn.parsed.options),
              { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
          }
          return Response.json(encodeResponse(message, turn.parsed.modelId));
        }
        const { type = "upstream_error", detail: failureDetail, ...init } = lastFailure ?? { status: 502 };
        const terminalDetail = typeof terminal?.errorMessage === "string" && terminal.errorMessage
          ? extractErrorText(terminal.errorMessage, MAX_ERROR_DETAIL_CHARS) : "";
        const detail = failureDetail || terminalDetail || undefined;
        const message = detail || "The upstream request failed before a response was transferred.";
        return Response.json({ error: { type, message, ...(detail ? { detail } : {}) } }, init);
      }
      const { response, recipe, upstreamTrace } = outcome.raw;
      const publicAlias = new TextEncoder().encode(turn.parsed.modelId).byteLength <= 128 ? turn.parsed.modelId : "";
      const metadata = {
        decoder: "omp-response", version: 2, modelAlias: publicAlias,
        requestId: trace?.requestId ?? randomUUID().replaceAll("-", ""), attempt: Math.min(attempts, 65535),
        isStreaming: turn.parsed.stream, recipe: serializeRecipe(recipe),
      };
      if (upstreamTrace) {
        process.stderr.write(`zproxy-omp remote-trace ${JSON.stringify({
          requestId: metadata.requestId,
          model: `${turn.model.provider}/${turn.model.id}`,
          api: recipe.api,
          traceFile: trace?.path ?? null,
          toolNamePrefix: recipe.compat?.toolNamePrefix ?? null,
          stream: turn.parsed.stream,
          attempt: metadata.attempt,
          ...upstreamTrace,
        })}\n`);
      }
      const headers = new Headers();
      for (const name of SAFE_HEADERS) if (response.headers.has(name)) headers.set(name, response.headers.get(name));
      headers.set("X-Zproxy-Decode", "1");
      const tap = usageTap(usage => {
        priceUsage(turn.model, usage);
        turn.observeUsage(usage);
        observer.onUsage?.(usage);
      }, recipe.api);
      return new Response(framed(metadata, response.body, finish, controller.signal, idleTimeoutMs, tap),
        { status: response.status, headers });
    } catch (error) {
      await finish();
      throw error;
    } finally { clearTimeout(deadline); }
  };
}
