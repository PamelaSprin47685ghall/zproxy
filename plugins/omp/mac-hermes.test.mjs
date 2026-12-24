// mac-hermes: Gemini Mac channel variant that speaks OMP's official Hermes in-band
// tool dialect, modeled on mac-xml. Exactly like mac-xml, the server returns the
// raw upstream stream framed with an omp-response decode recipe, and the client's
// local codec decodes Hermes <tool_call> blocks into OpenAI tool_calls.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile as writeFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
  canonicalXmlAssistantReplies,
  prepareGeminiRemoteRequest,
} from "./features/gemini-remote/request.mjs";
import {
  GEMINI_REMOTE_PROVIDER,
  encodeGeminiRemoteCredential,
} from "./gemini-remote-auth.mjs";
import {
  GEMINI_VARIANT_PROVIDERS,
  MAC_HERMES_PROVIDER,
  MAC_VARIANT_PROVIDERS,
  getGeminiVariant,
} from "./lib/gemini-variants.mjs";
import { createRemoteGateway } from "./remote.mjs";
import { parseRecipe } from "./contract.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { buildWorkerChatPayload, createChannelSessionDriver } from "./features/gemini-common/session-driver.mjs";

const ACCESS = "ya29.secret-hermes-access-0123456789abcdef";
const REFRESH = "1//0g-secret-hermes-refresh-fedcba9876543210";
const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "e".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("mac-hermes QA").toString("base64url"),
};
const ROBIN_MODELS = [
  { id: "gemini-4-neon", displayName: "4 Neon", modeVariantId: "797f3d0293f288ad", modeCategory: 3, thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
  { id: "gemini-4-hydrogen", displayName: "4 Hydrogen", modeVariantId: "56fdd199312815e2", modeCategory: 1, thinkingLevels: ["low"], contextWindow: 1048576 },
];
const TOOLS = [
  { type: "function", function: { name: "read", description: "Read a fixture file.", parameters: { type: "object", properties: { path: { type: "string" }, limit: { type: "number" } }, required: ["path"] } } },
  { type: "function", function: { name: "grep", description: "Search.", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } } },
];

function sse(deltas, { thought, finish = "stop", session = null } = {}) {
  const out = [];
  const chunk = (delta, finish_reason = null, extra = {}) => out.push(`data: ${JSON.stringify({ id: "chatcmpl-hermes", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
  chunk({ role: "assistant", content: "" });
  if (thought) chunk({ reasoning_content: thought });
  for (const d of deltas) chunk({ content: d });
  out.push(`data: ${JSON.stringify({ id: "chatcmpl-hermes", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37 }, ...(session ? { zproxy_session: session } : {}) })}\n\n`);
  out.push("data: [DONE]\n\n");
  return out.join("");
}

const HERMES_SINGLE = [
  "Reading target.\n<tool_",
  'call>\n{"name":"read","arguments":{"path":"中文-测试.txt","limit":42}}\n</tool_call>',
];
const HERMES_PARALLEL = [
  '<tool_call>\n{"name":"read","arguments":{"path":"a.txt"}}\n</tool_call>\n',
  '<tool_call>\n{"name":"grep","arguments":{"pattern":"x & y"}}\n</tool_call>',
];

describe("mac-hermes dialect", () => {
  let folder;
  let gateway;
  const chatCalls = [];
  let reply = { deltas: HERMES_SINGLE };

  const fakeWorker = {
    async models({ account }) {
      return { email: "alice@example.test", tier: "Ultra", contextWindow: 1048576, models: ROBIN_MODELS, accessToken: account.accessToken, refreshToken: account.refreshToken, expiryMs: account.expiryMs, tokenVersion: 0 };
    },
    async refresh({ account }) {
      return { accessToken: account.accessToken, refreshToken: account.refreshToken, expiryMs: account.expiryMs, tokenVersion: 1 };
    },
    async tokens(handle) {
      return { handle, accessToken: ACCESS, refreshToken: REFRESH, expiryMs: Date.now() + 3_600_000, tokenVersion: 0 };
    },
    async bindSession() { return { bound: true }; },
    async chat(payload) {
      chatCalls.push(payload);
      return new Response(sse(reply.deltas, { thought: "planning", session: { cid: "c_h_1", rid: "r_h_1", rcid: "rc_h_1", context_tokens: 20 } }), {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    },
    async close() {},
  };

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "zproxy-mac-hermes-"));
    const dbPath = join(folder, "agent.db");
    const modelsFile = join(folder, "models.yml");
    await writeFileAsync(modelsFile, JSON.stringify({ providers: {} }));
    const seed = await AuthStorage.create(dbPath, {});
    await seed.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, {
      type: "oauth",
      ...encodeGeminiRemoteCredential({
        accessToken: ACCESS, refreshToken: REFRESH, expiryMs: Date.now() + 3_600_000,
        clientId: "123456789012-abcdef.apps.googleusercontent.com", clientSecret: "GOCSPX-secret",
        deviceId: "AAAAAAAA-1111-2222-3333-444444444444", email: "alice@example.test", accountId: "alice",
        tier: "Ultra", contextWindow: 1048576, models: ROBIN_MODELS,
      }),
    });
    seed.close();
    gateway = await createRemoteGateway(
      { version: 1, authDatabase: dbPath, modelsFile, discovery: "offline", geminiRemote: { enabled: true, continueSession: true } },
      { geminiRemoteWorker: fakeWorker },
    );
  }, 30000);

  afterAll(async () => {
    await gateway?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  // Mirrors the client: read the framed decode metadata, then run the official local codec.
  async function decodeFramedResponse(response, request) {
    expect(response.headers.get("x-zproxy-decode")).toBe("1");
    expect(response.headers.get("x-zproxy-passthrough")).toBeNull();
    const bytes = new Uint8Array(await response.arrayBuffer());
    const size = new DataView(bytes.buffer).getUint32(0);
    const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(4, size + 4)));
    return {
      metadata,
      decoded: await decodeUpstream({
        path: "/v1/chat/completions",
        request,
        metadata,
        recipe: metadata.recipe,
        status: response.status,
        headers: [...response.headers],
        body: new Response(bytes.subarray(size + 4)).body,
      }),
    };
  }

  const invoke = (body) => gateway.handle(new Request("http://private/v1/chat/completions", { method: "POST", headers: HEADERS, body: JSON.stringify(body) }));

  function parseSse(text) {
    const calls = new Map();
    let content = "";
    let finish = null;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const obj = JSON.parse(line.slice(6));
      const choice = obj.choices?.[0];
      if (!choice) continue;
      if (typeof choice.delta?.content === "string") content += choice.delta.content;
      for (const tc of choice.delta?.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { id: tc.id, name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(tc.index, cur);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    return { content, finish, calls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v) };
  }

  test("registers mac-hermes as a mac-channel Hermes text dialect beside mac-xml and mac-native", () => {
    expect(MAC_HERMES_PROVIDER).toBe("mac-hermes");
    expect(getGeminiVariant("mac-hermes")).toMatchObject({ channel: "mac", toolMode: "hermes", authProvider: GEMINI_REMOTE_PROVIDER, textDialect: true });
    expect(MAC_VARIANT_PROVIDERS).toEqual(["mac-xml", "mac-native", "mac-hermes"]);
    expect(GEMINI_VARIANT_PROVIDERS).toContain("mac-hermes");
  });

  test("encodes tool catalog, tool_choice directive, and tool history with Hermes syntax", () => {
    const prepared = prepareGeminiRemoteRequest({
      model: "mac-hermes/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      tool_choice: "required",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "read a.txt" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a.txt\"}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "file body" },
      ],
    }, { provider: "mac-hermes" }, { toolMode: "hermes" });
    expect(prepared.dialect).toBe("hermes");
    expect(prepared.useXmlDecode).toBe(true);
    expect(prepared.xmlToolPrompt).toContain("<tool_call>");
    expect(prepared.xmlToolPrompt).toContain("<tool_response>");
    expect(prepared.xmlToolPrompt).toContain('"name":"read"');
    expect(prepared.xmlToolPrompt).not.toContain("<invoke");
    expect(prepared.turnDirective).toContain("<tool_call>");
    const history = JSON.stringify(prepared.messages);
    expect(history).toContain("<tool_call>");
    expect(history).toContain("<tool_response>");
    expect(history).toContain("file body");
    expect(history).not.toContain("<invoke");
  });

  test("worker payload marks client_tools and tool_dialect=hermes with Hermes continuation reminder", () => {
    const prepared = prepareGeminiRemoteRequest({
      model: "mac-hermes/gemini-4-neon", stream: true, tools: TOOLS,
      messages: [{ role: "user", content: "read a.txt" }],
    }, { provider: "mac-hermes" }, { toolMode: "hermes" });
    const sessionDriver = createChannelSessionDriver({ channel: "mac" });
    const { payload } = buildWorkerChatPayload({
      account: { handle: "h" }, modelId: "gemini-4-neon", prepared,
      settings: { continueSession: false }, sessionScope: "s", accountHandle: "h", sessionDriver,
      xmlSuffixHeader: true,
    });
    expect(payload.client_tools).toBe(true);
    expect(payload.tool_dialect).toBe("hermes");
    expect(payload.native_tools).toBeUndefined();
    expect(payload.prompt).toContain("<tool_call>");
    expect(payload.prompt).toContain("exact <tool_call> block");
    expect(payload.prompt).not.toContain("<invoke>");
  });

  test("mac-xml payloads stay unchanged (no tool_dialect field)", () => {
    const prepared = prepareGeminiRemoteRequest({
      model: "mac-xml/gemini-4-neon", stream: true, tools: TOOLS,
      messages: [{ role: "user", content: "read a.txt" }],
    }, { provider: "mac-xml" }, { toolMode: "xml" });
    expect(prepared.dialect).toBe("xml");
    const sessionDriver = createChannelSessionDriver({ channel: "mac" });
    const { payload } = buildWorkerChatPayload({
      account: { handle: "h" }, modelId: "gemini-4-neon", prepared,
      settings: { continueSession: false }, sessionScope: "s", accountHandle: "h", sessionDriver,
      xmlSuffixHeader: true,
    });
    expect(payload.tool_dialect).toBeUndefined();
    expect(payload.prompt).toContain("<invoke");
  });

  test("canonical assistant replies re-encode Hermes tool calls for prefix matching", () => {
    const active = TOOLS.map((t) => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters }));
    const replies = canonicalXmlAssistantReplies(HERMES_SINGLE.join(""), "gemini-4-neon", active, active, "hermes");
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.some((r) => r.includes("<tool_call>") && r.includes('"name":"read"'))).toBe(true);
  });

  test("streaming mac-hermes emits the Hermes client decode recipe and the client decodes tool_calls", async () => {
    reply = { deltas: HERMES_SINGLE };
    chatCalls.length = 0;
    const req = { model: "mac-hermes/gemini-4-neon", stream: true, tools: TOOLS, messages: [{ role: "user", content: "read target" }] };
    const resp = await invoke(req);
    expect(resp.status).toBe(200);
    const { metadata, decoded } = await decodeFramedResponse(resp, req);
    expect(metadata).toMatchObject({ decoder: "omp-response", version: 2, isStreaming: true });
    expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBe("hermes");
    const parsed = parseSse(await decoded.text());
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("read");
    expect(JSON.parse(parsed.calls[0].arguments)).toEqual({ path: "中文-测试.txt", limit: 42 });
    expect(parsed.finish).toBe("tool_calls");
    expect(parsed.content).not.toContain("<tool_call>");
    expect(parsed.content).toContain("Reading target.");
    const call = chatCalls.at(-1);
    expect(call.client_tools).toBe(true);
    expect(call.tool_dialect).toBe("hermes");
    expect(call.model).toBe("gemini-4-neon");
    expect(call.prompt).toContain("<tool_call>");
  });

  test("parallel Hermes tool calls decode into two OpenAI tool_calls on the client", async () => {
    reply = { deltas: HERMES_PARALLEL };
    const req = { model: "mac-hermes/gemini-4-neon", stream: true, tools: TOOLS, messages: [{ role: "user", content: "read and grep" }] };
    const { metadata, decoded } = await decodeFramedResponse(await invoke(req), req);
    expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBe("hermes");
    const parsed = parseSse(await decoded.text());
    expect(parsed.calls.map((c) => c.name)).toEqual(["read", "grep"]);
    expect(JSON.parse(parsed.calls[0].arguments)).toEqual({ path: "a.txt" });
    expect(JSON.parse(parsed.calls[1].arguments)).toEqual({ pattern: "x & y" });
    expect(parsed.finish).toBe("tool_calls");
  });

  test("non-streaming mac-hermes emits the Hermes recipe and the client returns JSON tool_calls", async () => {
    reply = { deltas: HERMES_SINGLE };
    const req = { model: "mac-hermes/gemini-4-neon", stream: false, tools: TOOLS, messages: [{ role: "user", content: "read target" }] };
    const resp = await invoke(req);
    expect(resp.status).toBe(200);
    const { metadata, decoded } = await decodeFramedResponse(resp, req);
    expect(metadata).toMatchObject({ decoder: "omp-response", version: 2, isStreaming: false });
    expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBe("hermes");
    const json = await decoded.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({ path: "中文-测试.txt", limit: 42 });
  });

  test("multi-turn tool results are replayed to the worker as <tool_response> blocks", async () => {
    reply = { deltas: ["Done."] };
    chatCalls.length = 0;
    const resp = await invoke({
      model: "mac-hermes/gemini-4-neon", stream: true, tools: TOOLS,
      messages: [
        { role: "user", content: "read target" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a.txt\"}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "roundtrip-file-body" },
      ],
    });
    const { decoded } = await decodeFramedResponse(resp, {
      model: "mac-hermes/gemini-4-neon", stream: true, tools: TOOLS, messages: [{ role: "user", content: "read target" }],
    });
    const parsed = parseSse(await decoded.text());
    expect(parsed.content).toContain("Done.");
    expect(parsed.finish).toBe("stop");
    const prompt = chatCalls.map((c) => c.prompt).join("\n");
    expect(prompt).toContain("<tool_response>");
    expect(prompt).toContain("roundtrip-file-body");
  });

  test("mac-hermes without tools returns plain text passthrough", async () => {
    reply = { deltas: ["hello"] };
    chatCalls.length = 0;
    const resp = await invoke({ model: "mac-hermes/gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(resp.headers.get("x-zproxy-decode")).toBeNull();
    const parsed = parseSse(await resp.text());
    expect(parsed.content).toContain("hello");
    expect(chatCalls.at(-1).tool_dialect).toBeUndefined();
  });

  test("mac-xml streaming still uses the client decode recipe", async () => {
    reply = { deltas: ['<invoke name="read"><parameter name="path">a</parameter></invoke>'] };
    const resp = await invoke({ model: "mac-xml/gemini-4-neon", stream: true, tools: TOOLS, messages: [{ role: "user", content: "read" }] });
    expect(resp.headers.get("x-zproxy-decode")).toBe("1");
    await resp.arrayBuffer();
  });
});
