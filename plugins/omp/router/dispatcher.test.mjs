import { expect, test } from "bun:test";
import { Attempt, createAttemptLayer, readErrorVerdict } from "./attempt.mjs";
import { GatewayDispatcher } from "./dispatcher.mjs";
import { formatForPath } from "./formats.mjs";

const QUOTA_TEXT =
  "You have insufficient credits to make this request. Please purchase more credits to continue using the service.";
const OLLAMA_MONTHLY_TEXT =
  "HTTP 429 from https://ollama.com/api/chat\nyou (user) have reached your monthly usage limit, upgrade for higher limits: https://ollama.com/upgrade or add usage credits: https://ollama.com/settings (ref: 54613b65-8459-4712-9a87-79f76381ee40)";

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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

test("a 200 JSON quota error body fails the attempt as quota", async () => {
  const outcome = await runWith(() =>
    jsonResponse(200, { error: { type: "insufficient_quota", message: QUOTA_TEXT } }),
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.category).toBe("quota");
  expect(outcome.verdict.status).toBe(429);
  expect(outcome.response).toBeUndefined();
});

test("a normal 200 chat.completion JSON is accepted untouched", async () => {
  const completion = {
    id: "chatcmpl-1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  };
  const outcome = await runWith(() => jsonResponse(200, completion));
  expect(outcome.verdict.ok).toBe(true);
  expect(outcome.response).toBeDefined();
  expect(await outcome.response.json()).toEqual(completion);
});

test("a 200 JSON error body without quota wording is not benched as quota", async () => {
  const outcome = await runWith(() =>
    jsonResponse(200, { error: { type: "invalid_api_key", message: "the api key is invalid" } }),
  );
  // A non-quota error body is not classified as quota. It must not trigger a
  // quota bench; the wording check stays specific to exhausted-account text.
  expect(outcome.verdict.category).not.toBe("quota");
});

test("a 200 SSE stream with role preamble then insufficient-credits error fails as quota", async () => {
  const format = formatForPath("/v1/chat/completions");
  const outcome = await runWith(
    () =>
      sseStream([
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
        `data: ${JSON.stringify({ error: { message: QUOTA_TEXT, type: "upstream_error" } })}\n\n`,
      ]),
    { format },
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.category).toBe("quota");
  expect(outcome.verdict.status).toBe(429);
  expect(outcome.response).toBeUndefined();
});

test("a 200 SSE stream with role preamble then Ollama monthly usage limit 429 fails as quota", async () => {
  const format = formatForPath("/v1/chat/completions");
  const outcome = await runWith(
    () =>
      sseStream([
        'data: {"id":"chatcmpl-2","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
        `data: ${JSON.stringify({ error: { message: OLLAMA_MONTHLY_TEXT, type: "upstream_error" } })}\n\n`,
      ]),
    { format },
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.category).toBe("quota");
  expect(outcome.verdict.status).toBe(429);
  expect(outcome.response).toBeUndefined();
});

test("a 200 SSE stream error at EOF without trailing blank line still fails as quota", async () => {
  const format = formatForPath("/v1/chat/completions");
  const outcome = await runWith(
    () => sseStream([`data: ${JSON.stringify({ error: { message: QUOTA_TEXT, type: "upstream_error" } })}`], ""),
    { format },
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.category).toBe("quota");
  expect(outcome.verdict.status).toBe(429);
});

test("a healthy 200 SSE stream releases on the first content delta without buffering to EOF", async () => {
  const format = formatForPath("/v1/chat/completions");
  const encoder = new TextEncoder();
  let closeStream;
  let outputs = 0;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"id":"chatcmpl-3","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n' +
            'data: {"id":"chatcmpl-3","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
        ),
      );
      closeStream = () => {
        controller.enqueue(
          encoder.encode(
            'data: {"id":"chatcmpl-3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          ),
        );
        controller.close();
      };
    },
  });
  const outcome = await runWith(
    () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    { format, onOutput: () => { outputs += 1; } },
  );
  // Output arrived while the upstream stream is still open.
  expect(outcome.verdict.ok).toBe(true);
  expect(outputs).toBe(1);
  closeStream();
  const body = await outcome.response.text();
  expect(body).toContain('"content":"hello"');
  expect(body).toContain("data: [DONE]");
});

test("readErrorVerdict unwraps nested JSON error envelopes, redacts secrets, and keeps quota classification", async () => {
  const nested = JSON.stringify({
    error: {
      message: JSON.stringify({
        error: {
          detail: "insufficient_quota for user@example.com on projects/secret-proj-42 Bearer sk-secret1234567890",
        },
      }),
    },
  });
  const verdict = await readErrorVerdict(
    new Response(nested, { status: 429, headers: { "content-type": "application/json" } }),
  );
  expect(verdict.category).toBe("quota");
  expect(verdict.detail).toContain("insufficient_quota");
  expect(verdict.detail).not.toContain('\\"');
  expect(verdict.detail).not.toContain("user@example.com");
  expect(verdict.detail).not.toContain("secret-proj-42");
  expect(verdict.detail).not.toContain("sk-secret1234567890");
});

test("dispatcher populates timeout detail and scanner.push error detail", async () => {
  const format = formatForPath("/v1/chat/completions");
  const timedOutOutcome = await runWith(
    () => new Promise(() => {}),
    { format, headerTimeoutMs: 40 },
  );
  expect(timedOutOutcome.verdict.ok).toBe(false);
  expect(timedOutOutcome.verdict.status).toBe(504);
  expect(timedOutOutcome.verdict.detail).toContain("40ms");

  // Single SSE event larger than 1 MiB triggers scanner.push catch.
  const hugeLine = `data: ${"a".repeat(1_100_000)}`;
  const scanOutcome = await runWith(
    () => sseStream([hugeLine], ""),
    { format },
  );
  expect(scanOutcome.verdict.ok).toBe(false);
  expect(scanOutcome.verdict.status).toBe(502);
  expect(scanOutcome.verdict.detail).toBeTruthy();
  expect(scanOutcome.verdict.detail).toContain("exceeds");
});

test("createAttemptLayer defers premature failure on 400 invalid_prompt so inner retry succeeds", async () => {
  let calls = 0;
  const layer = createAttemptLayer({ credentials: { resolve: async () => ({ secret: "tok" }) } });
  const attempt = new Attempt({
    unit: { provider: "openai-api", key: "k", label: "l" },
    model: "openai-api/gpt-6.1-terra",
    upstreamHosts: ["api.openai.com"],
    upstreamPaths: ["/v1/responses"],
  });
  const dispatcher = makeDispatcher(async () => {
    const fetchWithAttempt = (url, init) =>
      layer(url, init, async () => {
        calls++;
        if (calls === 1) {
          return jsonResponse(400, {
            error: {
              code: "invalid_prompt",
              message: "Invalid prompt: your prompt was flagged as potentially violating our usage policy.",
            },
          });
        }
        return jsonResponse(200, { id: "resp_ok" });
      });
    const first = await fetchWithAttempt("https://api.openai.com/v1/responses", { method: "POST", body: "{}" });
    expect(first.status).toBe(400);
    return await fetchWithAttempt("https://api.openai.com/v1/responses", { method: "POST", body: "{}" });
  });
  const req = dispatcher.internalRequest("/v1/chat/completions", { model: "openai-api/gpt-6.1-terra", messages: [] });
  const outcome = await dispatcher.run(attempt, req, {});
  expect(calls).toBe(2);
  expect(outcome.verdict.ok).toBe(true);
  expect(outcome.response.status).toBe(200);
});

test("classifies SSE context_length_exceeded error frame as HTTP 400 FAILURE.REQUEST (never dead 'stream undefined')", async () => {
  const { classifyFailure, FAILURE } = await import("./failures.mjs");
  const format = formatForPath("/v1/chat/completions");
  const outcome = await runWith(
    () =>
      sseStream([
        'data: {"id":"chatcmpl-ctx","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
        `data: ${JSON.stringify({
          error: {
            message:
              "context_length_exceeded: This model's maximum context length is 472000 tokens. However, your messages resulted in 541130 tokens.",
          },
        })}\n\n`,
      ]),
    { format },
  );
  expect(outcome.verdict.ok).toBe(false);
  expect(outcome.verdict.status).toBe(400);
  expect(outcome.verdict.category).toBe("request");
  expect(outcome.response).toBeUndefined();
  expect(classifyFailure(outcome)).toBe(FAILURE.REQUEST);
});
