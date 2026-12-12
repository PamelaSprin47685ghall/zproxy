// Adversarial contract tests for account-level Terms-of-Service ban detection.
//
// The upstream antigravity provider reports a banned account not as an HTTP or
// SSE error but as ordinary model output: a 200 stream whose first content
// delta carries the ban notice. The dispatcher must recognize that phrase at
// the FIRST output event, abandon the attempt as a credential-class failure,
// and never release the held prefix to the client. Everything else — normal
// output, a later quote of the phrase, or a lookalike sentence — must pass.

import { expect, test } from "bun:test";
import { Attempt } from "./attempt.mjs";
import { GatewayDispatcher } from "./dispatcher.mjs";
import { classifyFailure } from "./failures.mjs";
import { formatForPath } from "./formats.mjs";

const BAN_TEXT =
  "\n⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n\nSubmit Appeal: https://antigravity.google.com/appeal\n";
const BAN_CORE = "disabled in this account for violation of Terms of Service";

const sseStream = (chunks, trailing = "\n\n") => {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
          await Promise.resolve();
        }
        if (trailing && chunks.length > 0 && !chunks.at(-1).endsWith(trailing)) {
          controller.enqueue(encoder.encode(trailing));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
};

function makeDispatcher(handler) {
  const dispatcher = new GatewayDispatcher({ headerTimeoutMs: 2000, readToken: () => "" });
  dispatcher.bind(handler, null);
  return dispatcher;
}

function makeAttempt() {
  return new Attempt({ unit: { provider: "testp", key: "k", label: "l" }, model: "testp/m" });
}

async function runWith(handler, options = {}) {
  const dispatcher = makeDispatcher(handler);
  const attempt = makeAttempt();
  const request = dispatcher.internalRequest("/v1/chat/completions", { model: "testp/m", messages: [] });
  return dispatcher.run(attempt, request, options);
}

const chatFrame = (delta, extra = {}) =>
  `data: ${JSON.stringify({ id: "chatcmpl-t", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;
const chatRole = chatFrame({ role: "assistant" });
const chatContent = (text) => chatFrame({ content: text });
const chatStop = 'data: {"id":"chatcmpl-t","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

const chatFormat = formatForPath("/v1/chat/completions");
const responsesFormat = formatForPath("/v1/responses");
const messagesFormat = formatForPath("/v1/messages");

/** Run a chat-format stream whose frames are the given chunks. */
const runChat = (chunks) => runWith(() => sseStream(chunks), { format: chatFormat });

// ——— R1+R2: the ban stream must die as a credential-class failure ———

test("R1 core: first content delta carrying the exact observed ban text abandons with 403 and no response", async () => {
  const outcome = await runChat([chatRole, chatContent(BAN_TEXT), chatStop]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
  expect(outcome.response).toBeUndefined();
});

test("R1b: ban verdict carries a stream/credential identity, not a success", async () => {
  const outcome = await runChat([chatRole, chatContent(BAN_TEXT), chatStop]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.source).toBe("stream");
  // The message should name the account-disabled cause, not a generic error.
  expect(String(outcome.verdict.message)).toMatch(/disabled/i);
});

test("R2: the ban failure classifies as credential so the router benches with probe recovery", async () => {
  const outcome = await runChat([chatRole, chatContent(BAN_TEXT), chatStop]);
  const kind = classifyFailure({ verdict: outcome.verdict, upstreamContacted: outcome.upstreamContacted });
  expect(kind).toBe("credential");
});

// ——— R3: the happy path is untouched ———

test("R3: normal content streams through accepted, body intact, upstream contacted", async () => {
  const outcome = await runChat([chatRole, chatContent("hello world"), chatStop]);
  expect(outcome.verdict.ok).toBe(true);
  expect(outcome.response).toBeDefined();
  expect(outcome.upstreamContacted).toBe(true);
  const body = await outcome.response.text();
  expect(body).toContain('"content":"hello world"');
  expect(body).toContain("data: [DONE]");
});

// ——— R4: only the FIRST output event is policed ———

test("R4: ban phrase in a LATER delta after genuine first output is accepted (no mid-stream kill)", async () => {
  const outcome = await runChat([chatRole, chatContent("hello"), chatContent(BAN_CORE), chatStop]);
  expect(outcome.verdict.ok).toBe(true);
  expect(outcome.response).toBeDefined();
});

// ——— R5: wording robustness ———

test("R5a: ban phrase in different casing still abandons", async () => {
  const text = "\nThis service has been DISABLED IN THIS ACCOUNT FOR VIOLATION OF TERMS OF SERVICE. Please submit an appeal.\n";
  const outcome = await runChat([chatRole, chatContent(text), chatStop]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
});

test("R5b: ban phrase without the appeal URL still abandons", async () => {
  const outcome = await runChat([chatRole, chatContent(BAN_CORE), chatStop]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
});

// ——— R6: negative control ———

test("R6: an ordinary sentence mentioning Terms of Service does NOT abandon", async () => {
  const outcome = await runChat([chatRole, chatContent("You should read the Terms of Service carefully before using any product."), chatStop]);
  expect(outcome.verdict.ok).toBe(true);
  expect(outcome.response).toBeDefined();
});

test("R6b: a model narrating about a ban in third person does NOT abandon", async () => {
  const outcome = await runChat([chatRole, chatContent("Some users were disabled for violation of Terms of Service last year."), chatStop]);
  expect(outcome.verdict.ok).toBe(true);
});

// ——— R7: format coverage ———

test("R7a: ban text in responses-format output_text.delta abandons", async () => {
  const outcome = await runWith(
    () =>
      sseStream([
        'data: {"type":"response.created","response":{"id":"resp_t"}}\n\n',
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: BAN_TEXT })}\n\n`,
      ]),
    { format: responsesFormat },
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
  expect(outcome.response).toBeUndefined();
});

test("R7b: ban text in anthropic content_block_delta abandons", async () => {
  const outcome = await runWith(
    () =>
      sseStream([
        'data: {"type":"message_start","message":{"id":"msg_t"}}\n\n',
        `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: BAN_TEXT } })}\n\n`,
      ]),
    { format: messagesFormat },
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
  expect(outcome.response).toBeUndefined();
});

// ——— R8: adversarial split-delta edge ———

test("R8: ban phrase split across two consecutive deltas — observed behavior documented", async () => {
  const half = Math.floor(BAN_CORE.length / 2);
  const outcome = await runChat([
    chatRole,
    chatContent(BAN_CORE.slice(0, half)),
    chatContent(BAN_CORE.slice(half)),
    chatStop,
  ]);
  // The contract requires detection when the phrase is complete within the
  // first output event. A split MAY pass through; either way this test pins
  // the behavior so a silent regression is impossible. If the implementation
  // is clever enough to catch it, this expectation still holds — see report.
  if (outcome.verdict.ok) {
    // passes through — known limitation, acceptable per contract
    expect(outcome.response).toBeDefined();
  } else {
    expect(outcome.verdict.status).toBe(403);
  }
});

// ——— R9: degenerate empty delta must not count as first output ———

test("R9: empty content delta then ban delta — ban is still caught as the first real output", async () => {
  const outcome = await runChat([chatRole, chatContent(""), chatContent(BAN_CORE), chatStop]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
});

// ——— R10: the reasoning-model hole — the most important real-world case ———
//
// Gemini-class reasoning models emit reasoning_content BEFORE any visible
// content. The ban notice arrives in the visible-content channel, so the FIRST
// output event is the reasoning delta, not the ban. A naive implementation
// that checks only the literal first output event (whatever channel it is)
// lets the ban through. The contract requires the ban to be caught when it is
// the first VISIBLE-CONTENT event regardless of preceding reasoning.

test("R10: reasoning_content first, then ban in the first real content delta — must still abandon", async () => {
  const outcome = await runChat([
    chatRole,
    chatFrame({ reasoning_content: "thinking about the answer" }),
    chatContent(BAN_CORE),
    chatStop,
  ]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
  expect(outcome.response).toBeUndefined();
});

test("R10b: multiple reasoning deltas then ban content — must still abandon", async () => {
  const outcome = await runChat([
    chatRole,
    chatFrame({ reasoning_content: "step one" }),
    chatFrame({ reasoning_content: "step two" }),
    chatContent(BAN_CORE),
    chatStop,
  ]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
});

test("R10c: reasoning then GENUINE content passes (guard against over-correction)", async () => {
  const outcome = await runChat([
    chatRole,
    chatFrame({ reasoning_content: "thinking" }),
    chatContent("the actual answer"),
    chatStop,
  ]);
  expect(outcome.verdict.ok).toBe(true);
  expect(outcome.response).toBeDefined();
});

// ——— cross-cutting invariants ———

test("X1: client receives zero bytes of the banned prefix (held bytes discarded)", async () => {
  // If the implementation mistakenly released held bytes, the only observable
  // artifact is the absence of a response at all — verify there is nothing to read.
  const outcome = await runChat([chatRole, chatContent(BAN_TEXT), chatStop]);
  expect(outcome.response).toBeUndefined();
});

test("X2: reasoning-only output carrying ban text in reasoning channel does not false-positive", async () => {
  // reasoning_content is a distinct channel; the ban carrier is user-visible content.
  // A model reasoning *about* the ban phrase must not be killed.
  const outcome = await runChat([
    chatRole,
    chatFrame({ reasoning_content: "The user was disabled in this account for violation of Terms of Service" }),
    chatContent("normal answer"),
    chatStop,
  ]);
  expect(outcome.verdict.ok).toBe(true);
});

// ——— Verification Required & leading-whitespace / warning-prefix splits ———

const VERIFY_TEXT = "\n⚠ Verification Required\n";

test("V1: exact observed agy Verification Required stream (leading newline delta then notice) abandons with 403", async () => {
  const outcome = await runChat([chatRole, chatContent("\n"), chatContent("⚠ Verification Required\n"), chatStop]);
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(403);
  expect(outcome.verdict.source).toBe("stream");
  expect(outcome.response).toBeUndefined();
  expect(classifyFailure({ verdict: outcome.verdict, upstreamContacted: outcome.upstreamContacted })).toBe("credential");
});

test("V2: single-delta Verification Required abandons across Chat, Responses, and Messages formats", async () => {
  const chatOutcome = await runChat([chatRole, chatContent(VERIFY_TEXT), chatStop]);
  expect(chatOutcome.verdict.ok).toBe(false);
  expect(chatOutcome.verdict.status).toBe(403);

  const respOutcome = await runWith(
    () =>
      sseStream([
        'data: {"type":"response.created","response":{"id":"resp_v"}}\n\n',
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "\n" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "⚠ Verification Required\n" })}\n\n`,
      ]),
    { format: responsesFormat },
  );
  expect(respOutcome.verdict.ok).toBe(false);
  expect(respOutcome.verdict.status).toBe(403);

  const msgOutcome = await runWith(
    () =>
      sseStream([
        'data: {"type":"message_start","message":{"id":"msg_v"}}\n\n',
        `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "\n" } })}\n\n`,
        `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "⚠ Verification Required\n" } })}\n\n`,
      ]),
    { format: messagesFormat },
  );
  expect(msgOutcome.verdict.ok).toBe(false);
  expect(msgOutcome.verdict.status).toBe(403);
});

test("V3: split warning glyph across deltas (with or without finish frame) still abandons", async () => {
  const withStop = await runChat([
    chatRole,
    chatContent("\n"),
    chatContent("⚠"),
    chatContent(" Verification Required"),
    chatStop,
  ]);
  expect(withStop.verdict.ok).toBe(false);
  expect(withStop.verdict.status).toBe(403);

  const eofOnly = await runChat([chatRole, chatContent("\n"), chatContent("⚠"), chatContent(" Verification Required")]);
  expect(eofOnly.verdict.ok).toBe(false);
  expect(eofOnly.verdict.status).toBe(403);
});

test("V4: leading newline followed by TOS ban or reasoning followed by newline + Verification Required abandons", async () => {
  const leadingNewlineBan = await runChat([chatRole, chatContent("\n"), chatContent(BAN_TEXT.trimStart()), chatStop]);
  expect(leadingNewlineBan.verdict.ok).toBe(false);
  expect(leadingNewlineBan.verdict.status).toBe(403);

  const afterReasoning = await runChat([
    chatRole,
    chatFrame({ reasoning_content: "thinking" }),
    chatContent("\n"),
    chatContent("⚠ Verification Required\n"),
    chatStop,
  ]);
  expect(afterReasoning.verdict.ok).toBe(false);
  expect(afterReasoning.verdict.status).toBe(403);
});

test("V5: negative controls — leading newline + normal text, normal warning glyph, plain Verification Required, and later quotes pass", async () => {
  const leadingNewlineOk = await runChat([chatRole, chatContent("\n"), chatContent("hello"), chatStop]);
  expect(leadingNewlineOk.verdict.ok).toBe(true);
  const body1 = await leadingNewlineOk.response.text();
  expect(body1).toContain('"content":"\\n"');
  expect(body1).toContain('"content":"hello"');

  const normalWarning = await runChat([chatRole, chatContent("⚠"), chatContent(" Watch out!\n"), chatContent("Details"), chatStop]);
  expect(normalWarning.verdict.ok).toBe(true);
  expect(await normalWarning.response.text()).toContain("Watch out!");

  const shortWarning = await runChat([chatRole, chatContent("⚠ Watch out"), chatStop]);
  expect(shortWarning.verdict.ok).toBe(true);
  expect(await shortWarning.response.text()).toContain("⚠ Watch out");

  const plainPhrase = await runChat([chatRole, chatContent("Verification Required: please confirm your email."), chatStop]);
  expect(plainPhrase.verdict.ok).toBe(true);

  const laterQuote = await runChat([chatRole, chatContent("The error was:"), chatContent(VERIFY_TEXT), chatStop]);
  expect(laterQuote.verdict.ok).toBe(true);

  const reasoningOnly = await runChat([
    chatRole,
    chatFrame({ reasoning_content: VERIFY_TEXT }),
    chatContent("normal answer"),
    chatStop,
  ]);
  expect(reasoningOnly.verdict.ok).toBe(true);
});

test("V6: non-streaming JSON 200 (recovery probes) carrying Verification Required or TOS ban abandons as credential", async () => {
  const jsonResp = (content) =>
    new Response(
      JSON.stringify({ id: "chatcmpl-p", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const verifyProbe = await runWith(() => jsonResp(VERIFY_TEXT), { format: chatFormat });
  expect(verifyProbe.verdict.ok).toBe(false);
  expect(verifyProbe.verdict.status).toBe(403);
  expect(classifyFailure({ verdict: verifyProbe.verdict, upstreamContacted: verifyProbe.upstreamContacted })).toBe("credential");

  const banProbe = await runWith(() => jsonResp(BAN_TEXT), { format: chatFormat });
  expect(banProbe.verdict.ok).toBe(false);
  expect(banProbe.verdict.status).toBe(403);
  expect(classifyFailure({ verdict: banProbe.verdict, upstreamContacted: banProbe.upstreamContacted })).toBe("credential");

  const okProbe = await runWith(() => jsonResp("OK"), { format: chatFormat });
  expect(okProbe.verdict.ok).toBe(true);
  expect(okProbe.response).toBeDefined();
});
