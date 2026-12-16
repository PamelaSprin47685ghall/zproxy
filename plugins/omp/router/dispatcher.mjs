// Runs one attempt through the gateway's own request handler and decides, as
// soon as the provider has answered with headers, whether it succeeded.
//
// The router never streams a byte to the client before that decision. Until
// then, the gateway's answer (which may already be a 200 event stream) is held.
// Once the attempt is good, the response is handed over untouched, so the
// success path streams exactly as the gateway produced it.
//
// Every timer is cleared in a finally block. A late stream is held under a hard
// deadline and a byte cap; a stream that exceeds either is abandoned, never
// buffered without limit.

import { readFileSync } from "node:fs";
import { errorSnippet, extractErrorText, OVERFLOW_TEXT, quotaWording, redactErrorText } from "../lib/errors.mjs";
import { isDecodeResponse } from "../lib/headers.mjs";
import { createSseScanner, isEventStream, parseSseFrame, rebuildResponse } from "../lib/sse.mjs";
import { withCredentialPin } from "../shim/contracts.mjs";
import { copyBodyCache } from "../shim/inbound.mjs";
import { isGatewayRequestRejected, readErrorVerdict, runAttempt, VERDICT_SOURCE } from "./attempt.mjs";
import { classifyThrownFailure, FAILURE } from "./failures.mjs";
import { STREAM_EVENT } from "./formats.mjs";

/** Status to assign when an SSE error event aborts an attempt before output. */
function streamErrorStatus(data, quota, raw = "") {
  if (quota) return 429;
  const code = Number(data?.error?.status ?? data?.error?.code ?? data?.status ?? data?.code);
  if (code === 400 || code === 401 || code === 402 || code === 403 || code === 429) return code;
  if (data?.error?.type === "invalid_request_error" || OVERFLOW_TEXT.test(raw)) return 400;
  return undefined;
}

/**
 * Infrastructure wording an upstream emits when the account itself is banned or
 * blocked pending verification. It is delivered as ordinary model output, so
 * without this check the router would accept it as a successful answer and
 * never fail over. Each phrase is account plumbing, not creative text, so a
 * real completion cannot open with it.
 */
const ACCOUNT_BAN_WORDING = /disabled in this account for violation of Terms of Service/i;
const ACCOUNT_VERIFICATION_WORDING = /^\s*⚠\s*Verification Required(?:\b|$)/i;
/** Bound how much text is buffered when a visible reply opens with a warning glyph. */
const WARNING_PREFIX_CAP = 256;

function accountRefusalMessage(text) {
  if (!text) return undefined;
  if (ACCOUNT_BAN_WORDING.test(text)) return "upstream account disabled";
  if (ACCOUNT_VERIFICATION_WORDING.test(text)) return "upstream account verification required";
  return undefined;
}

/** Visible assistant text of a non-streaming JSON completion response. */
function nonStreamOutputText(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  let text = "";
  for (const choice of parsed.choices ?? []) {
    if (typeof choice?.message?.content === "string") text += choice.message.content;
    else if (typeof choice?.text === "string") text += choice.text;
  }
  for (const block of parsed.content ?? []) {
    if (typeof block?.text === "string") text += block.text;
  }
  if (typeof parsed.output_text === "string") text += parsed.output_text;
  for (const item of parsed.output ?? []) {
    for (const part of item?.content ?? []) {
      if (typeof part?.text === "string") text += part.text;
    }
  }
  return text;
}

/**
 * Candidate account-refusal text of one SSE output event across the three
 * served formats. Only the visible-text carrier matters: the notice leads the
 * stream as ordinary content, never as reasoning or tool-call arguments.
 */
function outputText(event) {
  const data = event?.data;
  if (!data) return "";
  let text = "";
  for (const choice of data.choices ?? []) {
    if (typeof choice.delta?.content === "string") text += choice.delta.content;
  }
  const type = data.type ?? event?.name ?? "";
  if (type === "response.output_text.delta" && typeof data.delta === "string") text += data.delta;
  if (type === "content_block_delta" && typeof data.delta?.text === "string") text += data.delta.text;
  if (type === "content_block_start" && typeof data.content_block?.text === "string") text += data.content_block.text;
  return text;
}

/**
 * Whether one SSE event commits the visible stream without waiting for more
 * text — a tool call or a terminal finish frame.
 */
function hasNonTextVisibleAnswer(event) {
  const data = event?.data;
  if (!data) return false;
  for (const choice of data.choices ?? []) {
    if (choice.delta?.tool_calls?.length) return true;
    if (choice.finish_reason) return true;
  }
  const type = data.type ?? event?.name ?? "";
  if (type === "response.completed" || type === "response.output_item.done") return true;
  if (type === "content_block_start" && data.content_block?.type === "tool_use") return true;
  if (type === "message_delta" || type === "message_stop") return true;
  return false;
}

/** Origin used for requests the router makes on its own (probes). */
const INTERNAL_ORIGIN = "http://127.0.0.1";

const TIMEOUT_STATUS = 504;
const NETWORK_STATUS = 502;
const MAX_HELD_BYTES = 8 * 1024 * 1024;

/** The verdict for an attempt whose provider never answered within the deadline. */
const timedOut = (detail) => {
  const message = "no upstream headers within the header timeout";
  return {
    ok: false,
    status: TIMEOUT_STATUS,
    source: VERDICT_SOURCE.TIMEOUT,
    message,
    detail: redactErrorText(String(detail || message), 1000) || message,
  };
};

/** Map a thrown provider failure to the verdict the router benches on. */
function thrownFailure(kind, error) {
  const detail = extractErrorText(error?.detail ?? error?.message ?? String(error ?? "thrown failure"), 1000);
  if (kind === FAILURE.QUOTA) {
    return {
      ok: false,
      status: 429,
      source: VERDICT_SOURCE.UPSTREAM,
      message: "upstream 429 Too Many Requests",
      category: "quota",
      detail,
    };
  }
  if (kind === FAILURE.CREDENTIAL) {
    return {
      ok: false,
      status: 401,
      source: VERDICT_SOURCE.CREDENTIAL,
      message: "upstream 401 Unauthorized",
      detail,
    };
  }
  return {
    ok: false,
    status: NETWORK_STATUS,
    source: VERDICT_SOURCE.NETWORK,
    message: "upstream connection failed",
    category: "network",
    detail,
  };
}

/** A promise that resolves with `value` after `ms`. The caller clears `timer`. */
function after(ms, value) {
  let timer;
  const promise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(value), ms);
  });
  return { promise, timer };
}

/**
 * Continue a partly read body: replay the chunks already held back, then the
 * read that is still in flight (if any), then the rest of the stream.
 */
export function resumeStream(reader, held, inFlight) {
  let pending = inFlight;
  return new ReadableStream({
    start(controller) {
      for (const chunk of held) controller.enqueue(chunk);
    },
    async pull(controller) {
      const read = pending ?? reader.read();
      pending = null;
      const { done, value } = await read;
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Read the gateway token from disk, or an empty string. */
export function readTrimmed(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export class GatewayDispatcher {
  /**
   * @param {{tokenPath: string, headerTimeoutMs: number,
   *   maxHeldBytes?: number, readToken?: () => string}} options
   */
  constructor({ tokenPath, headerTimeoutMs, maxHeldBytes = MAX_HELD_BYTES, readToken }) {
    this.tokenPath = tokenPath;
    this.headerTimeoutMs = headerTimeoutMs;
    this.maxHeldBytes = maxHeldBytes;
    this.readToken =
      typeof readToken === "function" ? readToken : () => (this.tokenPath ? readTrimmed(this.tokenPath) : "");
    this.handler = null;
    this.server = null;
  }

  /** Attach the gateway's request handler from the inbound middleware. */
  bind(handler, server) {
    this.handler = handler;
    this.server = server;
  }

  /** True when the dispatcher can reach the gateway. */
  get ready() {
    return typeof this.handler === "function";
  }

  /** A request the router sends on its own behalf, authenticated with the gateway token. */
  internalRequest(path, body) {
    const token = this.readToken();
    const url = new URL(`${INTERNAL_ORIGIN}${path}`);
    if (url.origin !== INTERNAL_ORIGIN) {
      throw new Error("lazy-router: internal request escaped the loopback origin");
    }
    return new Request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Pass a request straight to the gateway, with no attempt scope. */
  forward(request) {
    return this.handler(request, this.server);
  }

  /**
   * Serve `request` as `attempt` and decide its fate.
   * @param {object} attempt
   * @param {Request} request a fresh request; its body is consumed
   * @param {{format?: object, headerTimeoutMs?: number,
   *   onOutput?: () => void}} [options]
   * @returns {Promise<{verdict: object, response?: Response, upstreamContacted: boolean}>}
   */
  async run(attempt, request, { format, headerTimeoutMs = this.headerTimeoutMs, onOutput } = {}) {
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const scoped = copyBodyCache(request, new Request(request, { signal }));
    const pending = Promise.resolve(
      runAttempt(attempt, () => {
        const call = () => this.handler(scoped, this.server);
        // A pinned attempt is also the request-scoped credential pin that other
        // outbound layers read through contracts.activePin().
        return attempt.credentialId === undefined ? call() : withCredentialPin(attempt, call);
      }),
    );
    const settled = pending.then(
      (response) => ({ kind: "response", response }),
      (error) => ({ kind: "error", error }),
    );

    const deadline = after(headerTimeoutMs, { kind: "timeout" });
    try {
      const verdict = attempt.verdict.then((value) => ({ kind: "verdict", verdict: value }));
      const first = await Promise.race([verdict, settled, deadline.promise]);

      if (first.kind === "timeout") {
        return this.#abandon(
          attempt,
          controller,
          pending,
          timedOut(`no upstream headers within ${headerTimeoutMs}ms header timeout`),
        );
      }
      if (first.kind === "error") {
        return this.#abandon(attempt, controller, pending, thrownFailure(classifyThrownFailure(first.error), first.error));
      }
      if (first.kind === "verdict") {
        if (!first.verdict.ok) return this.#abandon(attempt, controller, pending, first.verdict);
        const next = await settled;
        if (next.kind === "error") {
          return this.#abandon(attempt, controller, pending, thrownFailure(classifyThrownFailure(next.error), next.error));
        }
        return await this.#judgeResponse(attempt, next.response, controller, pending, {
          format,
          deadline: deadline.promise,
          headerTimeoutMs,
          onOutput,
        });
      }

      // The gateway answered before the provider did.
      return await this.#judgeResponse(attempt, first.response, controller, pending, {
        verdict,
        deadline: deadline.promise,
        headerTimeoutMs,
        format,
        onOutput,
      });
    } finally {
      clearTimeout(deadline.timer);
    }
  }

  /** Stop the attempt and return its failing verdict. */
  #abandon(attempt, controller, pending, failure) {
    const final = attempt.fail(failure);
    controller.abort();
    pending.then((response) => response?.body?.cancel()).catch(() => {});
    return { verdict: final, upstreamContacted: attempt.contacted };
  }

  async #judgeResponse(attempt, response, controller, pending, waiting) {
    if (response.status !== 200) {
      const error = await readErrorVerdict(response);
      response.body?.cancel().catch(() => {});
      return this.#abandon(attempt, controller, pending, {
        ok: false,
        status: response.status,
        source: VERDICT_SOURCE.GATEWAY,
        message: error.message,
        category: error.category,
        detail: error.detail,
        gatewayRequestRejected: response.status === 400 && !attempt.contacted && isGatewayRequestRejected(attempt),
      });
    }

    // zproxy has already checked the raw provider response before handoff.
    if (isDecodeResponse(response)) {
      waiting.onOutput?.();
      return { verdict: { ok: true, status: 200, source: VERDICT_SOURCE.UPSTREAM },
        response, upstreamContacted: attempt.contacted };
    }
    const streaming = isEventStream(response);
    if (!response.body || !streaming || typeof waiting.format?.classifyEvent !== "function") {
      // A 200 that is not an event stream can still be a provider error body.
      // Some OpenAI-compatible resellers answer 200 with a JSON error object
      // instead of an error status. Read a bounded clone before accepting the
      // answer: a quota error must fail the attempt so the router can bench
      // the account, not reach the client as a successful response.
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!streaming && contentType.includes("application/json")) {
        const text = await errorSnippet(response);
        if (text) {
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          const providerError = parsed?.error;
          if (providerError) {
            const wording =
              typeof providerError === "string"
                ? providerError
                : `${providerError.type ?? ""} ${providerError.message ?? ""} ${text}`;
            const statusCode = Number(providerError?.status ?? providerError?.code);
            if (statusCode === 402 || quotaWording(wording)) {
              response.body?.cancel().catch(() => {});
              return this.#abandon(attempt, controller, pending, {
                ok: false,
                status: statusCode === 402 ? 402 : 429,
                source: VERDICT_SOURCE.UPSTREAM,
                message: "upstream quota exhausted",
                category: "quota",
                detail: extractErrorText(text, 1000),
              });
            }
          }
          const refusalText = nonStreamOutputText(parsed);
          const refusalMessage = accountRefusalMessage(refusalText.slice(0, WARNING_PREFIX_CAP));
          if (refusalMessage) {
            response.body?.cancel().catch(() => {});
            return this.#abandon(attempt, controller, pending, {
              ok: false,
              status: 403,
              source: VERDICT_SOURCE.UPSTREAM,
              message: refusalMessage,
              category: "credential",
              detail: extractErrorText(refusalText, 1000),
            });
          }
        }
      }
      const verdict = attempt.result ?? { ok: true, status: 200, source: VERDICT_SOURCE.GATEWAY };
      return { verdict, response, upstreamContacted: attempt.contacted };
    }

    // Hold a 200 event stream until genuine model output or an error. A
    // provider can answer 200 and only then fail inside SSE; the client must
    // not receive a prefix that then has to be retried elsewhere.
    const reader = response.body.getReader();
    const scanner = createSseScanner();
    const held = [];
    let heldBytes = 0;
    let inFlight = reader.read();
    let gate = waiting.deadline ? { verdict: waiting.verdict, deadline: waiting.deadline } : null;
    let answered = false;
    let sawOutput = false;
    let leadingText = "";

    const abandonAccountRefusal = (text) => {
      const message = accountRefusalMessage(text);
      if (!message) return undefined;
      reader.cancel().catch(() => {});
      return this.#abandon(attempt, controller, pending, {
        ok: false,
        status: 403,
        source: VERDICT_SOURCE.STREAM,
        message,
        category: "credential",
        detail: extractErrorText(text, 1000),
      });
    };

    const inspectBlocks = (blocks) => {
      for (const block of blocks) {
        const frame = parseSseFrame(block);
        if (frame.commentOnly || frame.isDone) continue;
        const payload = frame.json();
        const event = { name: frame.event, data: payload };
        const kind =
          payload === undefined
            ? frame.event === "error" || quotaWording(frame.data)
              ? STREAM_EVENT.ERROR
              : STREAM_EVENT.PREAMBLE
            : waiting.format.classifyEvent(event);
        if (kind === STREAM_EVENT.ERROR) {
          reader.cancel().catch(() => {});
          const raw = payload !== undefined ? JSON.stringify(payload?.error ?? payload) : frame.data;
          const quota = quotaWording(raw);
          const detail = extractErrorText(payload !== undefined ? (payload?.error ?? payload) : frame.data, 1000);
          const status = streamErrorStatus(payload, quota, raw);
          return this.#abandon(attempt, controller, pending, {
            ok: false,
            status,
            source: VERDICT_SOURCE.STREAM,
            message: "upstream stream reported an error",
            category: quota ? "quota" : status === 400 ? "request" : "stream",
            detail,
          });
        }
        const output =
          payload === undefined
            ? false
            : typeof waiting.format.isOutputEvent === "function"
              ? waiting.format.isOutputEvent(event)
              : kind === STREAM_EVENT.PROGRESS;
        if (output) {
          if (!sawOutput) {
            // Genuine model output is proof the upstream served this request,
            // whatever the transport. A provider without an HTTP seam (the
            // Antigravity ACP subprocess) never trips the fetch interception
            // that sets `contacted`, so its stream would never warm a prefix or
            // count as a real sample. Mark contact here, at the same evidence.
            attempt.contacted = true;
            sawOutput = true;
            waiting.onOutput?.();
          }
          // Reasoning counts as output evidence above, but the gate cannot open
          // on reasoning alone or on a leading newline delta: account notices
          // ride the visible channel behind them (often as "\n" followed by
          // "⚠ ..."). Hold until the first non-whitespace visible answer (and
          // the first warning line when it begins with "⚠"), inspect it, and
          // only then release the held prefix. Once the gate opens, later
          // deltas quoting the notice are never killed.
          if (!answered) {
            const text = outputText(event);
            if (text) leadingText += text;
            const nonText = hasNonTextVisibleAnswer(event);
            const trimmed = leadingText.trimStart();
            if (trimmed || nonText) {
              const refusal = abandonAccountRefusal(leadingText);
              if (refusal) return refusal;
              const pendingWarning =
                !nonText && trimmed.startsWith("⚠") && !trimmed.includes("\n") && trimmed.length < WARNING_PREFIX_CAP;
              if (!pendingWarning) answered = true;
            }
          }
        } else if (!answered && leadingText && hasNonTextVisibleAnswer(event)) {
          const refusal = abandonAccountRefusal(leadingText);
          if (refusal) return refusal;
          answered = true;
        }
      }
      return undefined;
    };

    while (!answered) {
      const chunk = inFlight.then(
        (read) => ({ kind: "chunk", read }),
        (error) => ({ kind: "read-error", error }),
      );
      const races = gate ? [gate.deadline, chunk] : [chunk];
      if (gate?.verdict) races.push(gate.verdict);
      const next = await Promise.race(races);

      if (next.kind === "timeout") {
        reader.cancel().catch(() => {});
        return this.#abandon(
          attempt,
          controller,
          pending,
          timedOut(`no upstream stream output within ${waiting.headerTimeoutMs ?? this.headerTimeoutMs}ms header timeout`),
        );
      }
      if (next.kind === "verdict") {
        if (!next.verdict.ok) {
          reader.cancel().catch(() => {});
          return this.#abandon(attempt, controller, pending, next.verdict);
        }
        // Provider headers succeeded, but a stream error can still arrive
        // before model output. Keep guarding that gap.
        gate = { deadline: waiting.deadline };
        continue;
      }
      if (next.kind === "read-error") {
        reader.cancel().catch(() => {});
        return this.#abandon(attempt, controller, pending, {
          ok: false,
          status: NETWORK_STATUS,
          source: VERDICT_SOURCE.STREAM,
          message: "upstream stream failed",
          category: "network",
          detail: extractErrorText(next.error?.detail ?? next.error?.message ?? String(next.error), 1000),
        });
      }
      if (next.read.done) {
        inFlight = null;
        let tail;
        try {
          tail = scanner.flush();
        } catch (error) {
          reader.cancel().catch(() => {});
          const detail = redactErrorText(String(error?.message ?? error), 1000);
          return this.#abandon(attempt, controller, pending, {
            ok: false,
            status: NETWORK_STATUS,
            source: VERDICT_SOURCE.STREAM,
            message: detail || "upstream stream flush failed",
            detail: detail || "upstream stream flush failed",
          });
        }
        const failure = inspectBlocks(tail);
        if (failure) return failure;
        if (!answered && leadingText) {
          const refusal = abandonAccountRefusal(leadingText);
          if (refusal) return refusal;
        }
        break;
      }

      held.push(next.read.value);
      heldBytes += next.read.value?.byteLength ?? 0;
      if (heldBytes > this.maxHeldBytes) {
        reader.cancel().catch(() => {});
        return this.#abandon(attempt, controller, pending, {
          ok: false,
          status: NETWORK_STATUS,
          source: VERDICT_SOURCE.STREAM,
          message: `upstream stream exceeded the ${this.maxHeldBytes}-byte hold limit`,
          detail: `upstream stream exceeded the ${this.maxHeldBytes}-byte hold limit`,
        });
      }

      let blocks;
      try {
        blocks = scanner.push(next.read.value);
      } catch (error) {
        reader.cancel().catch(() => {});
        const detail = redactErrorText(String(error?.message ?? error), 1000);
        return this.#abandon(attempt, controller, pending, {
          ok: false,
          status: NETWORK_STATUS,
          source: VERDICT_SOURCE.STREAM,
          message: detail || "upstream stream parse failed",
          detail: detail || "upstream stream parse failed",
        });
      }
      const failure = inspectBlocks(blocks);
      if (failure) return failure;
      inFlight = reader.read();
    }

    const body = resumeStream(reader, held, inFlight);
    const verdict = attempt.result ?? { ok: true, status: 200, source: VERDICT_SOURCE.STREAM };
    return {
      verdict,
      response: rebuildResponse(response, body),
      upstreamContacted: attempt.contacted,
    };
  }
}
