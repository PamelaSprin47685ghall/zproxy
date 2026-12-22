// Retain OMP request shaping and auth. Transfer the successful body before its parser can read it.
import { randomUUID } from "node:crypto";
import { encodeResponse, encodeStream } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import {
  extractErrorText,
  inspectJson200Error,
  INVALID_PROMPT_SAFETY_NOTE,
  isInvalidPromptErrorText,
  isInvalidPromptValue,
  MAX_ERROR_DETAIL_CHARS,
  openaiErrorResponse,
  OVERFLOW_TEXT,
  quotaWording,
  TIMEOUT_TEXT,
} from "./lib/errors.mjs";
import { createFramedStream } from "./lib/decode-frame.mjs";
import { pickSafeHeaders, PRIVATE_HEADERS, sanitizeModelAlias } from "./lib/headers.mjs";
import { parseSseFrame } from "./lib/sse.mjs";
import { abortable, replayPrefixedStream, stopAbortError as stopError, timeoutRead } from "./lib/streams.mjs";
import { createByteUsageTap as usageTap } from "./lib/usage.mjs";
import {
  appendContextInvalidPromptSafetyNote,
  appendInvalidPromptSafetyNote,
  isOpenAIPromptRetryModel,
  MAX_INVALID_PROMPT_RETRIES,
  normalizeTurnOptions,
  stripOverflowOutputCap,
} from "./provider-adapters.mjs";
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


const RAW_PATHS = /(?:\/chat\/completions|\/responses|\/messages|:streamGenerateContent|:rawPredict)\/?$/;
const MAX_EVENT_BYTES = 65536;
const MAX_ADMISSION_BYTES = 8 * 1024 * 1024;

export { timeoutRead, usageTap };

function eventObject(block) {
  const frame = parseSseFrame(block);
  if (frame.isDone) return { type: "done" };
  if (!frame.data) return undefined;
  return frame.json();
}

export {
  appendContextInvalidPromptSafetyNote,
  appendInvalidPromptSafetyNote,
  INVALID_PROMPT_SAFETY_NOTE,
  isInvalidPromptErrorText,
  isInvalidPromptValue,
  isOpenAIPromptRetryModel,
};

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
        return { response: new Response(replayPrefixedStream(held, reader, false), { status: response.status, headers: response.headers }) };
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

export function framed(metadata, raw, finish, signal, timeoutMs, tap) {
  return createFramedStream(metadata, raw, {
    signal,
    idleTimeoutMs: timeoutMs,
    onChunk: chunk => tap.push(chunk),
    onFinish: async () => {
      try { tap.finish(); } finally { await finish(); }
    },
  });
}

export function createRawHandoff({ descriptorFor, serializeRecipe, chooseFetch = () => fetch,
  isOAuth = () => false, wrapRaw = response => response,
  wireInfo = () => undefined,
  observeTurn = () => ({}),
  priceUsage = () => {}, headerTimeoutMs = 300000, idleTimeoutMs = 300000 }) {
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
    const promptRetryEligible = isOpenAIPromptRetryModel(turn.model);
    let invalidPromptRetries = 0;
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
    // Raw handoff bypasses streamSimple's response restore wrapper (local-codec decodes
    // the raw upstream stream directly). Leaving markupDefused unset causes streamSimple
    // to defuse outbound markup one-way (and double-defuse local omp callers into
    // <​​think> / <​​/think> inside replayed reasoning_content).
    if (turn.parsed?.context) turn.parsed.context.markupDefused = true;
    normalizeTurnOptions(turn);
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
          const disguised = await inspectJson200Error(response, {
            limit: MAX_EVENT_BYTES,
            classifyError: observer.classifyError,
            checkInvalidPrompt: true,
          });
          if (disguised?.kind === "invalid_prompt") {
            await response.body?.cancel().catch(() => {});
            if (await retryInvalidPrompt()) continue;
            const detail = disguised.detail;
            const promptError = openaiErrorResponse(400, detail || "Invalid prompt.", {
              type: "invalid_request_error",
              detail,
              extraHeaders: { "x-should-retry": "false" },
            });
            lastFailure = { ...publicFailure(promptError), type: "invalid_request_error", ...(detail ? { detail } : {}) };
            return promptError;
          }
          if (disguised?.kind === "quota") {
            await response.body?.cancel().catch(() => {});
            const detail = disguised.detail;
            const quotaError = openaiErrorResponse(429, detail || "The upstream response returned a quota error.", {
              type: "insufficient_quota",
              detail,
              extraHeaders: { "x-should-retry": "false" },
            });
            lastFailure = { ...publicFailure(quotaError), type: "insufficient_quota", ...(detail ? { detail } : {}) };
            return quotaError;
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
        const wireApi = hint?.api ?? (/\/responses\/?$/.test(url.pathname) ? "openai-responses"
          : /\/chat\/completions\/?$/.test(url.pathname) ? "openai-completions" : undefined);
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
      let outcome;
      while (true) {
        events = turn.stream();
        outcome = await Promise.race([
          captured.then(value => ({ raw: value })),
          events.result().then(value => ({ terminal: value })),
          abortable(controller.signal),
        ]);
        if (outcome.raw) break;
        const terminal = outcome.terminal;
        if (
          promptRetryEligible &&
          terminal?.stopReason === "error" &&
          typeof terminal.errorMessage === "string" &&
          isInvalidPromptErrorText(terminal.errorMessage) &&
          invalidPromptRetries < MAX_INVALID_PROMPT_RETRIES &&
          !controller.signal.aborted &&
          appendContextInvalidPromptSafetyNote(turn.parsed?.context)
        ) {
          invalidPromptRetries++;
          lastFailure = undefined;
          clearTimeout(deadline);
          deadline = setTimeout(() => controller.abort(new Error("The upstream response headers timed out.")), headerTimeoutMs);
          continue;
        }
        break;
      }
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
        const terminalInvalidPrompt =
          terminal?.stopReason === "error" &&
          typeof terminal.errorMessage === "string" &&
          isInvalidPromptErrorText(terminal.errorMessage);
        const baseFailure = lastFailure ?? (terminalInvalidPrompt
          ? {
              status: 400,
              type: "invalid_request_error",
              headers: new Headers({ "content-type": "application/json", "x-should-retry": "false" }),
            }
          : { status: 502 });
        const { type = "upstream_error", detail: failureDetail, ...init } = baseFailure;
        if (terminalInvalidPrompt || type === "invalid_request_error") {
          const headers = new Headers(init.headers);
          if (!headers.has("content-type")) headers.set("content-type", "application/json");
          headers.set("x-should-retry", "false");
          init.headers = headers;
          if (!lastFailure) init.status = 400;
        }
        const terminalDetail = typeof terminal?.errorMessage === "string" && terminal.errorMessage
          ? extractErrorText(terminal.errorMessage, MAX_ERROR_DETAIL_CHARS) : "";
        const detail = failureDetail || terminalDetail || undefined;
        const message = detail || "The upstream request failed before a response was transferred.";
        return Response.json({ error: { type, message, ...(detail ? { detail } : {}) } }, init);
      }
      const { response, recipe, upstreamTrace } = outcome.raw;
      const publicAlias = sanitizeModelAlias(turn.parsed.modelId);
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
      const headers = pickSafeHeaders(response.headers, { [PRIVATE_HEADERS.DECODE]: "1" });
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
