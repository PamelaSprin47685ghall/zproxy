import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createConnection } from "node:net";
import { descriptorFor, normalizeOpenAIRequest, parseRecipe, serializeRecipe, shortToolId, supportsRawApi } from "./contract.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { readDecodeRequest, startLocal } from "./local.mjs";

const encoder = new TextEncoder();
const chatRequest = { model: "requested-alias", messages: [{ role: "user", content: "Hello" }] };
const sse = events => events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
const recipe = (api, compat = {}) => serializeRecipe({ api, provider: "fixture", id: "fixture-model", reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 4096, compat });
const raw = (api, wire, request = chatRequest, extra = {}) => decodeUpstream({
  path: "/v1/chat/completions", request, recipe: recipe(api, api === "openai-completions" ? { streamMarkupHealingPattern: null } : {}),
  body: new Response(wire).body, headers: [["content-type", "text/event-stream"]], ...extra,
});

const chatEvents = [
  { choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } },
  "[DONE]",
];
const messageItem = { type: "message", id: "msg_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [] }] };
const responseEvents = [
  { type: "response.created", response: { id: "resp_fixture" } },
  { type: "response.output_item.added", output_index: 0, item: { ...messageItem, status: "in_progress", content: [] } },
  { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hello" },
  { type: "response.output_item.done", output_index: 0, item: messageItem },
  { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [messageItem], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
];
const anthropicEvents = [
  { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: "fixture-model", content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];
const googleChunk = { candidates: [{ content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } };

describe("the credential-free local OMP adapter", () => {
  for (const [api, wire] of [
    ["openai-completions", sse(chatEvents)],
    ["openai-responses", sse(responseEvents)],
    ["anthropic-messages", anthropicEvents.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")],
    ["google-generative-ai", sse([googleChunk])],
    ["google-gemini-cli", sse([{ response: googleChunk }])],
  ]) {
    test(`uses the official ${api} parser for nonstream output`, async () => {
      const response = await raw(api, wire);
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.model).toBe("requested-alias");
      expect(body.choices[0].message.content).toBe("Hello");
      expect(body.usage.prompt_tokens).toBe(5);
      expect(body.usage.completion_tokens).toBe(3);
      expect(response.headers.has("content-length")).toBe(false);
    });
  }

  test("preserves late reasoning, tool arguments, restored IDs, usage, and terminal SSE", async () => {
    const originalId = "call_with_a_long_shared_prefix_".repeat(4);
    const request = { ...chatRequest, stream: true, stream_options: { include_usage: true }, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }], messages: [
      ...chatRequest.messages,
      { role: "assistant", content: null, tool_calls: [{ id: originalId, type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: originalId, content: "ok" },
    ] };
    const wire = sse([
      { choices: [{ index: 0, delta: { content: "Visible" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Late thought" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: shortToolId(originalId), type: "function", function: { name: "lookup", arguments: '{"city":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }, "[DONE]",
    ]);
    const response = await raw("openai-completions", wire, request, { reasoningOrder: true });
    const text = await response.text();
    expect(text.indexOf("Late thought")).toBeLessThan(text.indexOf("Visible"));
    expect(text).toContain(originalId);
    expect(text).not.toContain(shortToolId(originalId));
    const frames = text.split("\n\n").filter(frame => frame.startsWith("data: {")).map(frame => JSON.parse(frame.slice(6)));
    const argumentsText = frames.flatMap(frame => frame.choices ?? []).flatMap(choice => choice.delta?.tool_calls ?? []).map(call => call.function?.arguments ?? "").join("");
    expect(JSON.parse(argumentsText)).toEqual({ city: "Paris" });
    expect(frames.find(frame => frame.usage?.total_tokens === 8)).toBeDefined();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });

  test("retains Google thought signatures on tool calls", async () => {
    const chunk = { candidates: [{ content: { role: "model", parts: [{ text: "Think", thought: true }, { functionCall: { id: "call_1", name: "lookup", args: { city: "Paris" } }, thoughtSignature: "signature-fixture" }] }, finishReason: "STOP" }], usageMetadata: googleChunk.usageMetadata };
    const response = await raw("google-generative-ai", sse([chunk]));
    const body = await response.json();
    expect(body.choices[0].message.reasoning_content).toBe("Think");
    expect(body.choices[0].message.tool_calls[0].extra_content.google.thought_signature).toBe("signature-fixture");
    expect(body.choices[0].finish_reason).toBe("tool_calls");
  });

  test("uses explicit local stream order when reasoning buffering is disabled", async () => {
    const response = await raw("openai-completions", sse([
      { choices: [{ index: 0, delta: { content: "Visible first" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: "Thought second" }, finish_reason: "stop" }] }, "[DONE]",
    ]), { ...chatRequest, stream: true }, { reasoningOrder: false });
    const text = await response.text();
    expect(text.indexOf("Visible first")).toBeLessThan(text.indexOf("Thought second"));
  });

  test("maps legacy completions for both response modes", async () => {
    for (const stream of [false, true]) {
      const response = await raw("openai-completions", sse(chatEvents), { model: "legacy-alias", prompt: "Hello", stream }, { path: "/v1/completions" });
      if (stream) {
        const text = await response.text();
        expect(text).toContain('"object":"text_completion"');
        expect(text).toContain('"text":"Hello"');
        expect(text).not.toContain('"delta"');
      } else {
        const body = await response.json();
        expect(body.object).toBe("text_completion");
        expect(body.choices[0].text).toBe("Hello");
      }
    }
  });

  test("propagates upstream errors and rejects truncated streams", async () => {
    for (const wire of [sse([{ error: { message: "Fixture rejected", type: "invalid_request_error" } }]), sse([{ choices: [{ index: 0, delta: { content: "Truncated" } }] }])]) {
      const response = await raw("openai-completions", wire);
      expect(response.status).toBe(502);
      expect((await response.json()).error.type).toBe("upstream_error");
    }
  });

  test("enforces the source byte limit", async () => {
    const response = await raw("openai-completions", sse(chatEvents), chatRequest, { maxResponseBytes: 16 });
    expect(response.status).toBe(502);
    expect((await response.json()).error.message).toContain("byte limit");
  });

  test("enforces the reasoning buffer limit as a stream error", async () => {
    const response = await raw("openai-completions", sse(chatEvents), { ...chatRequest, stream: true }, { reasoningOrder: true, maxVisibleBytes: 4 });
    expect(await response.text()).toContain("reasoning-order buffer exceeds");
  });

  test("charges every retained copy of one large streamed delta", async () => {
    // A reasoning-order hold keeps a delta in three places at once: the event
    // itself, the parser's growing `partial`, and (for tool arguments) the
    // parsed arguments object. A flat per-event charge counted only the first,
    // so one large frame slipped under a limit its real retention exceeds.
    const text = "t".repeat(100_000);
    const blob = "a".repeat(30_000);
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }];
    const cases = [
      [sse([{ choices: [{ index: 0, delta: { content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"]), 150 * 1024],
      [sse([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_big", type: "function", function: { name: "lookup", arguments: "{\"blob\":\"" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: blob } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"}" } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "[DONE]",
      ]), 70 * 1024],
    ];
    for (const [wire, maxVisibleBytes] of cases) {
      const response = await raw("openai-completions", wire, { ...chatRequest, stream: true, tools }, { reasoningOrder: true, maxVisibleBytes });
      expect(await response.text()).toContain("reasoning-order buffer exceeds");
    }
  });

  test("bounds tool metadata retained while reasoning is ordered", async () => {
    const wire = sse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "x".repeat(80_000), type: "function", function: { name: "lookup", arguments: "{}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "[DONE]",
    ]);
    const request = { ...chatRequest, stream: true, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
    const response = await raw("openai-completions", wire, request, { reasoningOrder: true, maxVisibleBytes: 64 * 1024 });
    expect(await response.text()).toContain("reasoning-order buffer exceeds");
  });

  test("delivers a large tool state intact when the limit allows it", async () => {
    const blob = "b".repeat(40_000);
    const request = { ...chatRequest, stream: true, stream_options: { include_usage: true }, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
    const wire = sse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_large", type: "function", function: { name: "lookup", arguments: "{\"blob\":\"" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: blob } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }, "[DONE]",
    ]);
    const response = await raw("openai-completions", wire, request, { reasoningOrder: true, maxVisibleBytes: 4 * 1024 * 1024 });
    const text = await response.text();
    const frames = text.split("\n\n").filter(frame => frame.startsWith("data: {")).map(frame => JSON.parse(frame.slice(6)));
    const argumentsText = frames.flatMap(frame => frame.choices ?? []).flatMap(choice => choice.delta?.tool_calls ?? []).map(call => call.function?.arguments ?? "").join("");
    expect(JSON.parse(argumentsText).blob.length).toBe(40_000);
    expect(frames.find(frame => frame.usage?.total_tokens === 8)).toBeDefined();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  });
  test("cancels the raw source when the response reader leaves", async () => {
    const cancelled = Promise.withResolvers();
    const source = new ReadableStream({ cancel() { cancelled.resolve(true); } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source });
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"role":"assistant"');
    await reader.cancel("fixture left");
    expect(await cancelled.promise).toBe(true);
  });

  test("an input abort cancels the source and closes the output with an error", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const source = new ReadableStream({ cancel() { cancelled = true; } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source, signal: controller.signal });
    const reader = response.body.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('"role":"assistant"');
      controller.abort(new Error("Fixture input cancelled."));
      let text = "";
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        text += new TextDecoder().decode(next.value);
      }
      expect(text).toContain('"error"');
      expect(cancelled).toBe(true);
    } finally { await reader.cancel(); }
  }, 1000);

  test("a signal aborted before decoding still cancels the raw source", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Fixture input already cancelled."));
    let cancelled = false;
    const source = new ReadableStream({ cancel() { cancelled = true; } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source, signal: controller.signal });
    expect(await response.text()).toContain('"error"');
    expect(cancelled).toBe(true);
  }, 1000);

  test("a provider terminal before source EOF completes rather than aborting the response", async () => {
    let input;
    let cancelled = false;
    const source = new ReadableStream({ start(controller) { input = controller; }, cancel() { cancelled = true; } });
    const response = await raw("openai-completions", "", { ...chatRequest, stream: true }, { body: source });
    const pending = response.text();
    input.enqueue(encoder.encode(sse(chatEvents)));
    const text = await pending;
    expect(text).toContain("Hello");
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"error"');
    expect(cancelled).toBe(true);
  });

  test("an internal parser limit sends an error and closes a live stream", async () => {
    const response = await raw("openai-completions", sse(chatEvents), { ...chatRequest, stream: true }, { maxResponseBytes: 16 });
    const text = await response.text();
    expect(text).toContain('"error"');
    expect(text).toContain("byte limit");
  });

  test("never uses global fetch, including attempted continuation", async () => {
    const before = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; throw new Error("Unexpected network fetch."); };
    try {
      const response = await raw("google-gemini-cli", sse([{ response: { candidates: [{ content: { role: "model", parts: [{ text: "First segment" }] }, finishReason: "CONTINUATION", continuationToken: "fixture-token" }] } }]));
      expect(response.status).toBe(502);
      expect(calls).toBe(0);
    } finally { globalThis.fetch = before; }
  });
});

describe("the narrow parser contract", () => {
  test("drops account data rather than transporting a model object", () => {
    const descriptor = descriptorFor({ api: "openai-codex-responses", provider: "fixture", id: "fixture", reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 1024, apiKey: "secret", baseUrl: "https://private.invalid", headers: { authorization: "secret" }, compat: { extraBody: { token: "secret" }, toolNamePrefix: "safe_" } });
    expect(descriptor.api).toBe("openai-responses");
    expect(JSON.stringify(descriptor)).not.toContain("secret");
    expect(JSON.stringify(descriptor)).not.toContain("private.invalid");
    expect(descriptor.compat.toolNamePrefix).toBe("safe_");
    expect(supportsRawApi("cursor-agent")).toBe(false);
    expect(supportsRawApi("bedrock-converse-stream")).toBe(false);
  });

  test("rejects unknown fields, URLs, controls, and invalid parser settings", () => {
    const good = JSON.parse(recipe("openai-completions"));
    for (const changed of [{ ...good, baseUrl: "https://private.invalid" }, { ...good, provider: "bad\nprovider" }, { ...good, compat: { headers: {} } }, { ...good, compat: { toolNamePrefix: "x".repeat(65) } }, { ...good, input: ["text", "text"] }, { ...good, maxTokens: -1 }]) {
      expect(() => parseRecipe(JSON.stringify(changed))).toThrow();
    }
    expect(() => parseRecipe(JSON.stringify({ ...good, id: "bad\u0085model" }))).toThrow();
    expect(() => parseRecipe(recipe("openai-completions").replace('"compat":{}', '"compat":{"escapeBuiltinToolNames":true,"escapeBuiltinToolNames":false}'))).toThrow("Duplicate");
  });

  test("admits only the AG provider and a known public codec family", () => {
    const base = JSON.parse(recipe("openai-completions"));
    const ag = { ...base, api: "antigravity2api", provider: "google-antigravity", compat: { agProvider: "google" } };
    for (const family of ["google", "anthropic", "openai"]) {
      expect(parseRecipe(serializeRecipe({ ...ag, compat: { agProvider: family } })).compat.agProvider).toBe(family);
    }
    for (const invalid of [
      { ...ag, compat: {} }, { ...ag, compat: { agProvider: "unknown" } },
      { ...ag, provider: "other" }, { ...ag, api: "google-gemini-cli" },
      { ...ag, compat: { agProvider: "google", projectId: "server-only" } },
    ]) expect(() => parseRecipe(JSON.stringify(invalid))).toThrow();
  });

  test("normalizes only optional nulls and tool identifier slots", () => {
    const body = { ...chatRequest, tools: null, metadata: null, _zproxy_ag: { version: 1, messages: [] }, messages: [{ role: "assistant", content: null, tool_calls: [{ id: "long-id", type: "function", function: { name: "f", arguments: '{"tool_call_id":"opaque"}' } }] }, { role: "tool", tool_call_id: "long-id", content: "ok" }] };
    const normalized = normalizeOpenAIRequest("/v1/chat/completions", body);
    expect(normalized.tools).toBeUndefined();
    expect(normalized.metadata).toBeUndefined();
    expect(normalized._zproxy_ag).toBeUndefined();
    expect(body._zproxy_ag).toEqual({ version: 1, messages: [] });
    expect(normalized.messages[0].content).toBeNull();
    expect(normalized.messages[0].tool_calls[0].function.arguments).toBe('{"tool_call_id":"opaque"}');
    expect(normalized.messages[0].tool_calls[0].id).toBe(normalized.messages[1].tool_call_id);
    expect(body.messages[0].tool_calls[0].id).toBe("long-id");
    expect(() => normalizeOpenAIRequest("/v1/completions", { model: "a", prompt: ["a", "b"] })).toThrow();
    expect(() => normalizeOpenAIRequest("/v1/completions", { model: "a", prompt: "a", echo: true })).toThrow();
  });

  test("rejects an oversized IPC envelope before allocating its body", async () => {
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, 65537);
    await expect(readDecodeRequest(new Request("http://localhost/decode", { method: "POST", body: size }))).rejects.toThrow("envelope size");
  });
});

test("private HTTP IPC sends response bytes before request EOF", async () => {
  const directory = await mkdtemp(join(import.meta.dir, "local-test-"));
  const socketPath = join(directory, "local.sock");
  let server;
  try { server = await startLocal(socketPath); }
  catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  const original = encoder.encode(JSON.stringify({ ...chatRequest, stream: true }));
  const envelope = encoder.encode(JSON.stringify({ version: 1, path: "/v1/chat/completions", requestBytes: original.length, metadata: { decoder: "omp-response", version: 1, recipe: recipe("openai-completions", { streamMarkupHealingPattern: null }) }, status: 200, headers: [["content-type", "text/event-stream"]] }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(envelope.length);
  const socket = createConnection({ path: socketPath });
  const arrived = Promise.withResolvers();
  const completed = Promise.withResolvers();
  let response = "";
  let sentTail = false;
  const writeChunk = bytes => { socket.write(bytes.length.toString(16) + "\r\n"); socket.write(bytes); socket.write("\r\n"); };
  const timer = setTimeout(() => { arrived.reject(new Error("No early IPC response.")); completed.reject(new Error("No complete IPC response.")); }, 5000);
  completed.promise.catch(() => {});
  socket.on("error", error => { arrived.reject(error); completed.reject(error); });
  socket.on("data", chunk => {
    response += chunk.toString();
    if (response.includes('"content":"Hello"')) arrived.resolve(true);
    if (sentTail && response.includes("data: [DONE]") && /\r\n0\r\n\r\n$/.test(response)) completed.resolve(true);
  });
  try {
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write("POST /decode HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n");
    writeChunk(Buffer.concat([length, envelope, original, Buffer.from(sse(chatEvents.slice(0, 1)))]));
    expect(await arrived.promise).toBe(true);
    expect(response).toContain("Transfer-Encoding: chunked");
    sentTail = true;
    writeChunk(Buffer.from(sse(chatEvents.slice(1))));
    socket.write("0\r\n\r\n");
    expect(await completed.promise).toBe(true);
    expect(response).toContain("Hello");
  } finally {
    clearTimeout(timer);
    socket.destroy();
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

test("local /request and /decode preserve real status and redacted error bodies", async () => {
  const { extractErrorText, redactErrorText } = await import("./error-redact.mjs");
  expect(redactErrorText("Bearer sk-live-secret123456 user@example.com projects/my-proj project_number=987654"))
    .toBe("Bearer *** *** projects/*** project_number=***");
  // Ordinary identifiers that merely start with a short prefix stay readable.
  expect(redactErrorText("skipValidationError skill_execution_failed ak47_config"))
    .toBe("skipValidationError skill_execution_failed ak47_config");
  // Project ids, Google API keys, and a multi-pair cookie value are all redacted.
  expect(redactErrorText("projectId=abc123 x-goog-api-key=AIzaSyxyz1234567 cookie: sid=one; session=two"))
    .toBe("projectId=*** x-goog-api-key=*** cookie: ***");
  expect(extractErrorText(JSON.stringify({ error: { message: "outer", detail: JSON.stringify({ error: { message: "inner for a@b.com" } }) } })))
    .toBe("inner for ***");

  const directory = await mkdtemp(join(import.meta.dir, "local-err-"));
  const socketPath = join(directory, "local.sock");
  let server;
  const agWorker = {
    started: true,
    async augment() {
      throw Object.assign(new Error("augment failed"), {
        status: 400,
        detail: JSON.stringify({ error: { message: "bad capsule for owner@fixture.invalid in projects/p-1" } }),
      });
    },
    async decode() {
      throw Object.assign(new Error("decode failed"), {
        status: 503,
        detail: "codec unavailable for Bearer ya29.secret_decode_token_99999",
      });
    },
    async close() {},
  };
  try {
    server = await startLocal(socketPath, { agWorker });
    const reqRes = await fetch("http://localhost/request", {
      unix: socketPath, method: "POST", body: "{}", headers: { "content-type": "application/json" },
    });
    expect(reqRes.status).toBe(400);
    const reqBody = await reqRes.json();
    expect(reqBody.error.message).toBe("bad capsule for *** in projects/***");
    expect(reqBody.error.detail).toBe("bad capsule for *** in projects/***");

    const original = encoder.encode(JSON.stringify({ ...chatRequest, stream: false }));
    const agRecipe = JSON.stringify({
      api: "antigravity2api", provider: "google-antigravity", id: "gemini-4-argon-low",
      reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 1024, compat: { agProvider: "google" },
    });
    const envelope = encoder.encode(JSON.stringify({
      version: 1, path: "/v1/chat/completions", requestBytes: original.length,
      metadata: { decoder: "omp-response", version: 1, recipe: agRecipe },
      status: 200, headers: [["content-type", "text/event-stream"]],
    }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(envelope.length);
    const decRes = await fetch("http://localhost/decode", {
      unix: socketPath, method: "POST", body: Buffer.concat([length, envelope, original]),
    });
    expect(decRes.status).toBe(503);
    const decBody = await decRes.json();
    expect(decBody.error.message).toBe("codec unavailable for Bearer ***");
    expect(decBody.error.detail).toBe("codec unavailable for Bearer ***");

    // Errors without an HTTP status default to 502 rather than 400.
    const badRes = await fetch("http://localhost/decode", {
      unix: socketPath, method: "POST", body: new Uint8Array([0, 0, 0, 0]),
    });
    expect(badRes.status).toBe(502);
    const badBody = await badRes.json();
    expect(badBody.error.message).toContain("envelope size");
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

describe("muse-code / openai-responses tool call preservation shims", () => {
  const museRecipe = serializeRecipe({
    api: "openai-responses",
    provider: "muse-code",
    id: "muse-ember-1.0",
    reasoning: true,
    input: ["text"],
    contextWindow: 1048576,
    maxTokens: 65536,
    compat: { toolNamePrefix: "_" },
  });
  const museRequest = (stream = true) => ({
    model: "muse-code/muse-ember-1.0",
    stream,
    messages: [{ role: "user", content: "Inspect the files" }],
    tools: [
      { type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
      { type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
    ],
  });

  const collectChatSse = async (response) => {
    expect(response.status).toBe(200);
    const text = await response.text();
    const calls = new Map();
    let finishReason = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const dataLine = block.split(/\r?\n/).find(l => l.startsWith("data:"));
      if (!dataLine) continue;
      const payload = dataLine.slice(5).trimStart();
      if (payload === "[DONE]") continue;
      const chunk = JSON.parse(payload);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      for (const tc of choice.delta?.tool_calls ?? []) {
        const current = calls.get(tc.index) ?? { index: tc.index, id: "", name: "", arguments: "" };
        if (tc.id) current.id += tc.id;
        if (tc.function?.name) current.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") current.arguments += tc.function.arguments;
        calls.set(tc.index, current);
      }
    }
    return {
      finishReason,
      toolCalls: [...calls.values()].sort((a, b) => a.index - b.index),
    };
  };

  const decodeMuse = (events, stream = true) => decodeUpstream({
    path: "/v1/chat/completions",
    request: museRequest(stream),
    recipe: museRecipe,
    body: new Response(sse(events)).body,
    headers: [["content-type", "text/event-stream"]],
  });

  test("preserves tool call when output_item.added is omitted and only output_item.done arrives", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_1" } },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "_read", arguments: '{"path":"README.md"}' },
      },
      { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("read");
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: "README.md" });
  });

  test("recovers tool calls present only in response.completed.response.output[]", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_2" } },
      {
        type: "response.completed",
        response: {
          id: "resp_2",
          status: "completed",
          output: [
            { type: "function_call", id: "fc_2", call_id: "call_2", name: "_bash", arguments: '{"command":"pwd"}' },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ];
    const streamed = await collectChatSse(await decodeMuse(events, true));
    expect(streamed.finishReason).toBe("tool_calls");
    expect(streamed.toolCalls).toHaveLength(1);
    expect(streamed.toolCalls[0].name).toBe("bash");
    expect(JSON.parse(streamed.toolCalls[0].arguments)).toEqual({ command: "pwd" });

    const nonStream = await (await decodeMuse(events, false)).json();
    expect(nonStream.choices[0].finish_reason).toBe("tool_calls");
    expect(nonStream.choices[0].message.tool_calls).toHaveLength(1);
    expect(nonStream.choices[0].message.tool_calls[0].function.name).toBe("bash");
    expect(JSON.parse(nonStream.choices[0].message.tool_calls[0].function.arguments)).toEqual({ command: "pwd" });
  });

  test("preserves initial item.arguments prefix and drops placeholder '{}' seed before streamed deltas", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_3" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_3a", call_id: "call_3a", name: "_read", arguments: '{"path":' },
      },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_3a", delta: '"a.ts"}' },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_3a", call_id: "call_3a", name: "_read", arguments: '{"path":"a.ts"}' },
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "function_call", id: "fc_3b", call_id: "call_3b", name: "_read", arguments: "{}" },
      },
      { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_3b", delta: '{"path":"b.ts"}' },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { type: "function_call", id: "fc_3b", call_id: "call_3b", name: "_read", arguments: '{"path":"b.ts"}' },
      },
      { type: "response.completed", response: { id: "resp_3", status: "completed" } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(2);
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: "a.ts" });
    expect(JSON.parse(result.toolCalls[1].arguments)).toEqual({ path: "b.ts" });
  });

  test("tops up missing argument suffix after partial or whitespace deltas and ignores empty/placeholder .done", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_4" } },
      // Call 0: partial delta + empty arguments.done + full output_item.done
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_4a", call_id: "call_4a", name: "_read", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_4a", delta: '{"path": "READ' },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_4a", arguments: "" },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_4a", call_id: "call_4a", name: "_read", arguments: '{"path": "README.md"}' },
      },
      // Call 1: whitespace-only delta + full output_item.done
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "function_call", id: "fc_4b", call_id: "call_4b", name: "_bash", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_4b", delta: "  " },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { type: "function_call", id: "fc_4b", call_id: "call_4b", name: "_bash", arguments: '{"command":"ls"}' },
      },
      // Call 2: placeholder "{}" arguments.done before real output_item.done
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { type: "function_call", id: "fc_4c", call_id: "call_4c", name: "_bash", arguments: "" },
      },
      { type: "response.function_call_arguments.done", output_index: 2, item_id: "fc_4c", arguments: "{}" },
      {
        type: "response.output_item.done",
        output_index: 2,
        item: { type: "function_call", id: "fc_4c", call_id: "call_4c", name: "_bash", arguments: '{"command":"whoami"}' },
      },
      { type: "response.completed", response: { id: "resp_4", status: "completed" } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(3);
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: "README.md" });
    expect(JSON.parse(result.toolCalls[1].arguments)).toEqual({ command: "ls" });
    expect(JSON.parse(result.toolCalls[2].arguments)).toEqual({ command: "whoami" });
  });

  test("preserves arguments when output_item.done is omitted before response.completed", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_5" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_5", call_id: "call_5", name: "_read", arguments: "" },
      },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_5", arguments: '{"path":"index.ts"}' },
      { type: "response.completed", response: { id: "resp_5", status: "completed" } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("read");
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: "index.ts" });
  });

  test("handles output_index collision between reasoning and function_call and remapped item.id in output_item.done", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_6" } },
      // Reasoning and function_call both claim output_index 0; reasoning closes before function_call deltas arrive.
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "", call_id: "call_6", name: "_read", arguments: "" },
      },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
      { type: "response.function_call_arguments.delta", output_index: 0, call_id: "call_6", delta: '{"path":"x.ts"}' },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_new_6", call_id: "call_6", name: "_read", arguments: '{"path":"x.ts"}' },
      },
      { type: "response.completed", response: { id: "resp_6", status: "completed" } },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("read");
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: "x.ts" });
  });

  test("does not crash on null tool arguments or missing call_id and avoids leading pipe IDs", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_7" } },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_7", name: "_read", arguments: "null" },
      },
      { type: "response.completed", response: { id: "resp_7", status: "completed" } },
    ];
    const streamed = await collectChatSse(await decodeMuse(events, true));
    expect(streamed.finishReason).toBe("tool_calls");
    expect(streamed.toolCalls).toHaveLength(1);
    expect(streamed.toolCalls[0].id.startsWith("|")).toBe(false);
    expect(JSON.parse(streamed.toolCalls[0].arguments)).toEqual({});

    const nonStream = await (await decodeMuse(events, false)).json();
    expect(nonStream.choices[0].message.tool_calls[0].id.startsWith("|")).toBe(false);
    expect(JSON.parse(nonStream.choices[0].message.tool_calls[0].function.arguments)).toEqual({});
  });

  test("preserves length stopReason when incomplete response has truncated JSON arguments", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_8" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_8", call_id: "call_8", name: "_read", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_8", delta: '{"path":"trunc' },
      {
        type: "response.incomplete",
        response: { id: "resp_8", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
      },
    ];
    const result = await collectChatSse(await decodeMuse(events, true));
    expect(result.finishReason).toBe("length");
  });

  test("deduplicates closed tool calls while recovering omitted siblings from response.completed.response.output[]", async () => {
    const events = [
      { type: "response.created", response: { id: "resp_9" } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_9a", call_id: "call_9a", name: "_read", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_9a", delta: '{"path":"a.ts"}' },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", id: "fc_9a", call_id: "call_9a", name: "_read", arguments: '{"path":"a.ts"}' },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_9",
          status: "completed",
          output: [
            { type: "function_call", id: "fc_9a", call_id: "call_9a", name: "_read", arguments: '{"path":"a.ts"}' },
            { type: "function_call", id: "fc_9b", call_id: "call_9b", name: "_bash", arguments: '{"command":"ls"}' },
          ],
        },
      },
    ];
    const result = await collectChatSse(await decodeUpstream({
      path: "/v1/chat/completions",
      request: museRequest(true),
      recipe: museRecipe,
      body: new Response(sse(events)).body,
      headers: [["content-type", "text/event-stream"]],
      reasoningOrder: true,
    }));
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls.map(c => c.name)).toEqual(["read", "bash"]);
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: "a.ts" });
    expect(JSON.parse(result.toolCalls[1].arguments)).toEqual({ command: "ls" });
  });
});
