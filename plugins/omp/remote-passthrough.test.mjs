import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkedResponse, createRemoteGateway } from "./remote.mjs";
import { createPassthrough } from "./remote-passthrough.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { createInbandScanner, encodeInbandToolHistory, renderInbandToolPrompt, wrapInbandToolStream } from "@oh-my-pi/pi-ai/dialect";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

let folder;
let server;
let gateway;
let seen;
let refreshKey;
let refreshHeader;
const refreshed = [];
const dialectRequests = [];
const dialectDeltas = ["<inv", 'oke name="read"><parameter name="path">', "中文.txt", "</parameter></invoke>"];
const dialectEvent = dialectDeltas.map(content => "data: " + JSON.stringify({
  id: "chatcmpl-dialect", object: "chat.completion.chunk", model: "dialect",
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
}) + "\n\n").join("") + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const headers = { "content-type": "application/json", "x-zproxy-user-id": "a".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("Fast path user").toString("base64url") };
const event = 'data: {"id":"chatcmpl-fast","object":"chat.completion.chunk","model":"demo","choices":[{"index":0,"delta":{"content":"fast"},"finish_reason":null}]}\n\n'
  + 'data: {"id":"chatcmpl-fast","object":"chat.completion.chunk","model":"demo","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n'
  + "data: [DONE]\n\n";
const answer = { id: "chatcmpl-fast", object: "chat.completion", created: 1, model: "demo",
  choices: [{ index: 0, message: { role: "assistant", content: "fast" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } };

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "zproxy-pass-"));
  refreshKey = join(folder, "refresh-key");
  refreshHeader = join(folder, "refresh-header");
  await writeFile(refreshKey, "old-key");
  await writeFile(refreshHeader, "old-header");
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    seen = { body: await request.json(), auth: request.headers.get("authorization"),
      serverToken: request.headers.get("x-server-token"), url: request.url };
    if (["dialect", "dialect-denial", "dialect-native", "dialect-roundtrip", "dialect-truncated"].includes(seen.body.model)) {
      dialectRequests.push(seen);
      if (seen.body.model === "dialect-denial") {
        return Response.json({ error: { message: "Fixture refusal." } }, {
          status: Number(seen.body.messages.at(-1).content), headers: { "retry-after": "5" },
        });
      }
      if (seen.body.model === "dialect-native") {
        return new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_fixture","type":"function","function":{"name":"read","arguments":"{}"}}]}}]}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const resultSeen = seen.body.model === "dialect-roundtrip" &&
        JSON.stringify(seen.body.messages.at(-1)).includes("roundtrip fixture result");
      const wire = resultSeen ? event : seen.body.model === "dialect-truncated"
        ? dialectEvent.split("\n\n")[0] + "\n\n" : dialectEvent;
      const bytes = new TextEncoder().encode(wire);
      return new Response(new ReadableStream({
        start(target) {
          for (let offset = 0; offset < bytes.length; offset += 7) target.enqueue(bytes.subarray(offset, offset + 7));
          target.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    if (seen.body.model === "refresh") {
      refreshed.push(seen);
      if (refreshed.length === 1) {
        await writeFile(refreshKey, "new-key");
        await writeFile(refreshHeader, "new-header");
        return Response.json({ error: { message: "expired fixture credentials" } }, { status: 401 });
      }
    }
    return seen.body.stream ? new Response(event, { headers: { "content-type": "text/event-stream" } }) : Response.json(answer);
  } });
  const modelsFile = join(folder, "models.yml");
  const model = { id: "demo", name: "Demo",
      reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const provider = { api: "openai-completions", baseUrl: `http://127.0.0.1:${server.port}/v1`, models: [model] };
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(modelsFile, JSON.stringify({ providers: {
    fixture: { ...provider, apiKey: "server-fast-key" },
    "fixture-dialect": { ...provider, apiKey: "server-dialect-key", models: ["dialect", "dialect-denial", "dialect-native", "dialect-roundtrip", "dialect-truncated"]
      .map(id => ({ ...model, id, supportsTools: false })) },
    "fixture-keyless": { ...provider, auth: "none" },
    "fixture-refresh": { ...provider, apiKey: `!cat ${quote(refreshKey)}`,
      headers: { "x-server-token": `!cat ${quote(refreshHeader)}` }, models: [{ ...model, id: "refresh" }] },
  } }));
  gateway = await createRemoteGateway({ version: 1, authDatabase: join(folder, "auth.db"), modelsFile, discovery: "offline",
    aliases: { friendly: "fixture/demo" }, passthroughProviders: ["fixture", "fixture-keyless", "fixture-refresh"],
    textDialectProviders: ["fixture-dialect"] }, { fetch });
}, 30000);
afterAll(async () => { await gateway?.close(); server?.stop(true); if (folder) await rm(folder, { recursive: true, force: true }); });

const invoke = (body, path = "/v1/chat/completions") => gateway.handle(new Request(`http://private${path}`, { method: "POST", headers, body: JSON.stringify(body) }));

test("explicit same-wire providers bypass both semantic parsers and keep tool IDs", async () => {
  const id = "a-tool-call-id-that-the-original-upstream-already-accepts";
  const response = await invoke({ model: "friendly", stream: true, messages: [
    { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "lookup", arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content: "result" },
  ] });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-zproxy-passthrough")).toBe("1");
  expect(response.headers.has("x-zproxy-decode")).toBe(false);
  expect(await response.text()).toBe(event);
  expect(seen.auth).toBe("Bearer server-fast-key");
  expect(seen.body.model).toBe("demo");
  expect(seen.body.messages[0].tool_calls[0].id).toBe(id);
  expect(seen.body.messages[1].tool_call_id).toBe(id);
});

test("JSON responses remain byte-for-byte OpenAI responses with the upstream model name", async () => {
  const response = await invoke({ model: "friendly", stream: false, messages: [{ role: "user", content: "hello" }] });
  expect(response.headers.get("x-zproxy-passthrough")).toBe("1");
  expect(await response.json()).toEqual(answer);
  expect(seen.body.stream).toBe(false);
});

test("an explicitly keyless model uses the official no-auth sentinel without sending a bearer", async () => {
  expect(await gateway.registry.getApiKeyWithCredentialForProvider("fixture-keyless", "keyless-test"))
    .toEqual({ apiKey: "N/A" });
  const response = await invoke({ model: "fixture-keyless/demo", messages: [{ role: "user", content: "hello" }] });
  expect(response.headers.get("x-zproxy-passthrough")).toBe("1");
  expect(await response.json()).toEqual(answer);
  expect(seen.auth).toBeNull();
});

test("an auth retry resolves command-backed headers again after the official cache invalidation", async () => {
  const response = await invoke({ model: "fixture-refresh/refresh", messages: [{ role: "user", content: "hello" }] });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(answer);
  expect(refreshed.map(item => [item.auth, item.serverToken]))
    .toEqual([["Bearer old-key", "old-header"], ["Bearer new-key", "new-header"]]);
});

test("built-in providers, OAuth pools, custom transports, and unlisted providers keep the official path", async () => {
  for (const guard of [
    { provider: "openai" },
    { provider: "fixture", oauth: true },
    { provider: "fixture", transport: true },
    { provider: "unlisted" },
  ]) {
    let touched = false;
    const forbidden = () => { touched = true; throw new Error("A refused shortcut must not resolve credentials or fetch."); };
    const shortcut = createPassthrough({
      config: { passthroughProviders: ["fixture", "openai"] },
      storage: { credentials: { hasOAuth: () => guard.oauth === true } },
      registry: { getApiKeyWithCredentialForProvider: forbidden },
      resolveModel: () => ({ provider: guard.provider, api: "openai-completions" }),
      usesCustomTransport: () => guard.transport === true,
      fetch: forbidden,
    });
    const response = await shortcut(new Request("http://private/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "fixture/demo", messages: [] }),
    }), { completionPath: "/v1/chat/completions", allows: () => true });
    expect(response).toBeUndefined();
    expect(touched).toBe(false);
  }
});

test("a pending shortcut body releases its account hold on cancellation, error, and clean end", async () => {
  const first = new TextEncoder().encode(event.slice(0, event.indexOf("\n\n") + 2));
  for (const end of ["cancel", "error", "eof"]) {
    let upstream;
    let canceled = false;
    let holds = 0;
    let transportSignal;
    const source = new ReadableStream({
      start(controller) { upstream = controller; controller.enqueue(first); },
      cancel() { canceled = true; },
    });
    const shortcut = createPassthrough({
      config: { passthroughProviders: ["fixture"], headerTimeoutMs: 1000, idleTimeoutMs: 1000 },
      storage: gateway.storage, registry: gateway.registry,
      resolveModel: () => gateway.registry.find("fixture", "demo"),
      fetch: async (_input, init) => {
        transportSignal = init.signal;
        return new Response(source, { headers: { "content-type": "text/event-stream", "authorization": "private-server-key" } });
      },
    });
    const response = await shortcut(new Request("http://private/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "fixture/demo", stream: true, messages: [] }),
    }), {
      name: "fixture-user", completionPath: "/v1/chat/completions", allows: () => true,
      credentialSessionId: () => `lifetime-${end}`,
      retain() { holds++; return () => { holds--; }; },
    });
    expect(holds).toBe(1);
    expect(response.headers.has("authorization")).toBe(false);
    const reader = response.body.getReader();
    expect((await reader.read()).value).toEqual(first);
    const pending = reader.read();
    if (end === "cancel") {
      await reader.cancel();
      expect(await pending).toEqual({ value: undefined, done: true });
      expect(canceled).toBe(true);
    } else if (end === "error") {
      upstream.error(new Error("private fixture error"));
      await expect(pending).rejects.toThrow("The OpenAI shortcut response stopped.");
    } else {
      upstream.close();
      expect(await pending).toEqual({ value: undefined, done: true });
    }
    reader.releaseLock();
    expect(holds).toBe(0);
    expect(transportSignal.aborted).toBe(true);
  }
});

test("legacy prompts retain the official gateway and local decoder path", async () => {
  const response = await invoke({ model: "friendly", prompt: "hello", stream: false }, "/v1/completions");
  expect(response.headers.get("x-zproxy-decode")).toBe("1");
  expect(response.headers.has("x-zproxy-passthrough")).toBe(false);
  await response.arrayBuffer();
  expect(seen.body.stream).toBe(true);
});

test("the private passthrough marker never enters the core HTTP bridge", async () => {
  const response = await invoke({ model: "friendly", stream: true, messages: [{ role: "user", content: "hello" }] });
  const publicResponse = chunkedResponse(response);
  expect(publicResponse.headers.has("x-zproxy-passthrough")).toBe(false);
  expect(await publicResponse.text()).toBe(event);
});

test("passthrough failures and 200 JSON quota errors return redacted real bodies", async () => {
  const makeScope = name => ({
    name, completionPath: "/v1/chat/completions", allows: () => true,
    credentialSessionId: () => `err-${name}`,
    retain() { return () => {}; },
  });
  const httpFail = createPassthrough({
    config: { passthroughProviders: ["fixture"], headerTimeoutMs: 1000, idleTimeoutMs: 1000 },
    storage: gateway.storage, registry: gateway.registry,
    resolveModel: () => gateway.registry.find("fixture", "demo"),
    fetch: async () => Response.json(
      { error: { message: "Backend overloaded in projects/proj-9 for ops@fixture.invalid Bearer sk-pass-secret123456" } },
      { status: 503, headers: { "retry-after": "7" } },
    ),
  });
  const res1 = await httpFail(new Request("http://private/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "fixture/demo", messages: [] }),
  }), makeScope("u1"));
  expect(res1.status).toBe(503);
  expect(res1.headers.get("retry-after")).toBe("7");
  const body1 = await res1.json();
  expect(body1.error.type).toBe("upstream_error");
  expect(body1.error.message).toBe("Backend overloaded in projects/*** for *** Bearer ***");
  expect(body1.error.detail).toBe("Backend overloaded in projects/*** for *** Bearer ***");

  const quota200 = createPassthrough({
    config: { passthroughProviders: ["fixture"], headerTimeoutMs: 1000, idleTimeoutMs: 1000 },
    storage: gateway.storage, registry: gateway.registry,
    resolveModel: () => gateway.registry.find("fixture", "demo"),
    fetch: async () => Response.json(
      { error: { type: "billing_error", message: "Insufficient credits for alice@fixture.invalid. Purchase more credits." } },
      { status: 200 },
    ),
  });
  const res2 = await quota200(new Request("http://private/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "fixture/demo", messages: [] }),
  }), makeScope("u2"));
  expect(res2.status).toBe(429);
  const body2 = await res2.json();
  expect(body2.error.type).toBe("insufficient_quota");
  expect(body2.error.message).toContain("Purchase more credits.");
  expect(body2.error.detail).toContain("Purchase more credits.");
  expect(JSON.stringify(body2)).not.toContain("alice@fixture.invalid");
});


test("text dialect history and split XML deltas reach the actual OMP scanner", async () => {
  const messages = [
    { role: "system", content: "<tools>fixture catalog</tools>" },
    { role: "assistant", content: '<invoke name="read"><parameter name="path">old.txt</parameter></invoke>' },
    { role: "user", content: "<tool_response>中文 & < >\n</tool_response>" },
  ];
  const response = await invoke({ model: "fixture-dialect/dialect", stream: true, messages, tools: [],
    tool_choice: "none", prompt_cache_key: "same-session", user: "caller-selected-user" });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-zproxy-passthrough")).toBe("1");
  const wire = await response.text();
  expect(wire).toBe(dialectEvent);
  expect(seen.auth).toBe("Bearer server-dialect-key");
  expect(seen.body.messages).toEqual(messages);
  expect(seen.body).not.toHaveProperty("tools");
  expect(seen.body).not.toHaveProperty("tool_choice");
  expect(seen.body.user).not.toBe("caller-selected-user");
  const scanner = createInbandScanner("xml", { stringArgs: () => new Set(["path"]) });
  const events = [];
  for (const block of wire.split("\n\n")) {
    if (!block.startsWith("data: {")) continue;
    const content = JSON.parse(block.slice(6)).choices?.[0]?.delta?.content;
    if (content) events.push(...scanner.feed(content));
  }
  events.push(...scanner.flush());
  const calls = events.filter(event => event.type === "toolEnd");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ name: "read", arguments: { path: "中文.txt" } });
});

test("text dialect requests cannot activate native tools or fall back to another adapter", async () => {
  const count = dialectRequests.length;
  for (const patch of [
    { tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }] },
    { messages: [{ role: "tool", content: "result", tool_call_id: "call_fixture" }] },
    { stream: "false" },
  ]) {
    const response = await invoke({ model: "fixture-dialect/dialect", stream: true,
      messages: [{ role: "user", content: "fixture" }], ...patch });
    expect(response.status).toBe(400);
    await response.arrayBuffer();
  }
  expect(dialectRequests).toHaveLength(count);
});

test("text dialect refusals are returned once and structured upstream calls fail closed", async () => {
  for (const status of [401, 402, 403, 429]) {
    const count = dialectRequests.length;
    const response = await invoke({ model: "fixture-dialect/dialect-denial", stream: true,
      messages: [{ role: "user", content: String(status) }] });
    expect(response.status).toBe(status);
    await response.arrayBuffer();
    expect(dialectRequests).toHaveLength(count + 1);
  }
  const response = await invoke({ model: "fixture-dialect/dialect-native", stream: true,
    messages: [{ role: "user", content: "fixture" }] });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("call_fixture");
});


test("real OMP OpenAI serializer and XML projector complete two fixture turns", async () => {
  const tools = [{ name: "read", description: "Return an inert fixture value.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
  const model = buildModel({ api: "openai-completions", provider: "zproxy-fixture",
    id: "fixture-dialect/dialect-roundtrip", name: "Text fixture",
    baseUrl: "http://private/v1", reasoning: false, input: ["text"],
    contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const history = [{ role: "user", content: "Return the fixture value.", timestamp: Date.now() }];
  const run = async () => {
    const context = { systemPrompt: [renderInbandToolPrompt(tools, "xml")],
      messages: encodeInbandToolHistory(history, "xml", tools) };
    const source = streamOpenAICompletions(model, context, {
      apiKey: "local-placeholder", maxHttpAttempts: 1,
      async fetch(input, init) {
        const request = new Request(input, init);
        const privateHeaders = new Headers(request.headers);
        for (const [name, value] of Object.entries(headers)) privateHeaders.set(name, value);
        return gateway.handle(new Request(request, { headers: privateHeaders }));
      },
    });
    return wrapInbandToolStream(source, tools, "xml").result();
  };
  const first = await run();
  expect(first.stopReason).toBe("toolUse");
  const calls = first.content.filter(part => part.type === "toolCall");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ name: "read", arguments: { path: "中文.txt" } });
  expect(seen.auth).toBe("Bearer server-dialect-key");
  expect(seen.body).not.toHaveProperty("tools");
  expect(seen.body).not.toHaveProperty("tool_choice");
  expect(JSON.stringify(seen.body.messages)).toContain("<tools>");
  // Supply an inert result; no shell, file access or third-party model is used.
  history.push(first, { role: "toolResult", toolCallId: calls[0].id, toolName: "read",
    content: [{ type: "text", text: "roundtrip fixture result" }], isError: false, timestamp: Date.now() });
  const second = await run();
  expect(second.stopReason).toBe("stop");
  expect(second.content.some(part => part.type === "text" && part.text === "fast")).toBe(true);
  expect(seen.body).not.toHaveProperty("tools");
  expect(seen.body.messages.every(message => message.role !== "tool")).toBe(true);
  expect(JSON.stringify(seen.body.messages)).toContain("<tool_response>");
  expect(JSON.stringify(seen.body.messages)).toContain("roundtrip fixture result");
});

test("a truncated text stream cannot finish as a successful completion", async () => {
  const response = await invoke({ model: "fixture-dialect/dialect-truncated", stream: true,
    messages: [{ role: "user", content: "fixture" }] });
  if (response.ok) await expect(response.text()).rejects.toThrow();
  else {
    expect(response.status).toBe(502);
    await response.arrayBuffer();
  }
});


test("buffered dialect chat uses the existing local decoder and preserves XML as text", async () => {
  const request = { model: "fixture-dialect/dialect", stream: false,
    messages: [{ role: "user", content: "fixture" }] };
  const response = await invoke(request);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-zproxy-decode")).toBe("1");
  expect(response.headers.has("x-zproxy-passthrough")).toBe(false);
  expect(seen.body.stream).toBe(true);
  expect(seen.body.stream_options).toEqual({ include_usage: true });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const size = new DataView(bytes.buffer).getUint32(0);
  const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(4, size + 4)));
  expect(metadata).toMatchObject({ decoder: "omp-response", version: 2, isStreaming: false });
  expect(metadata.recipe).not.toContain("server-dialect-key");
  const decoded = await decodeUpstream({ path: "/v1/chat/completions", request, metadata,
    recipe: metadata.recipe, status: response.status, headers: [...response.headers],
    body: new Response(bytes.subarray(size + 4)).body });
  expect(decoded.status).toBe(200);
  const answer = await decoded.json();
  expect(answer.choices[0].message.content).toBe(dialectDeltas.join(""));
  expect(answer.choices[0].message).not.toHaveProperty("tool_calls");
  expect(answer.choices[0].finish_reason).toBe("stop");
});
