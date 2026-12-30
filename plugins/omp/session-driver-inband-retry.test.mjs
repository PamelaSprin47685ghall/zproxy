// End-to-end regression tests for in-thread upstream retry + prefix-cache translation layer
// on incomplete in-band tool calls (mac-hermes <tool_call> and mac-xml <invoke>).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile as writeFileAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { encodeGeminiRemoteCredential, GEMINI_REMOTE_PROVIDER } from "./gemini-remote-auth.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { createRemoteGateway } from "./remote.mjs";
import { findIncompleteInbandToolCall, formatInbandIncompleteFeedback } from "./features/gemini-common/request.mjs";

const ACCESS = "ya29.test-inband-retry-token";
const REFRESH = "1//0g-test-inband-retry-refresh";
const ROBIN_MODELS = [
  { id: "gemini-4-neon", displayName: "4 Neon", modeVariantId: "797f3d0293f288ad", modeCategory: 3, thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
];
const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "f".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("inband-retry QA").toString("base64url"),
};

const TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a shell command.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
];

function sseResponse({ deltas = [], reasoning = [], session, id = "chatcmpl-test", usage }) {
  const frames = [];
  frames.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`);
  for (const r of reasoning) {
    frames.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "gemini-4-neon", choices: [{ index: 0, delta: { reasoning_content: r }, finish_reason: null }] })}\n\n`);
  }
  for (const d of deltas) {
    frames.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "gemini-4-neon", choices: [{ index: 0, delta: { content: d }, finish_reason: null }] })}\n\n`);
  }
  frames.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  if (usage) {
    frames.push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: "gemini-4-neon", choices: [], usage })}\n\n`);
  }
  if (session) {
    frames.push(`data: ${JSON.stringify({ zproxy_session: session })}\n\n`);
  }
  frames.push("data: [DONE]\n\n");
  return new Response(frames.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function parseOpenAiSse(text) {
  let content = "";
  let reasoning = "";
  let finish = null;
  let error = null;
  const calls = new Map();
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const raw = line.slice(6).trim();
    if (raw === "[DONE]") continue;
    const obj = JSON.parse(raw);
    if (obj.error) { error = obj.error; continue; }
    const choice = obj.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const cur = calls.get(idx) ?? { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(idx, cur);
      }
    }
  }
  return {
    content,
    reasoning,
    finish,
    error,
    calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, v]) => v),
  };
}

describe("in-band incomplete tool call upstream retry + prefix-cache translation layer", () => {
  let folder;
  let gateway;
  const chatCalls = [];
  let queue = [];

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
      const next = queue.shift();
      if (!next) throw new Error("Unexpected worker.chat call #" + chatCalls.length);
      return typeof next === "function" ? next(payload) : next;
    },
    async close() {},
  };

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "zproxy-inband-retry-"));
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

  async function decodeFramedResponse(response, request) {
    expect(response.headers.get("x-zproxy-decode")).toBe("1");
    const reader = response.body.getReader();
    let buf = new Uint8Array(0);
    const append = (chunk) => {
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf, 0);
      next.set(chunk, buf.length);
      buf = next;
    };
    while (buf.length < 4) {
      const { value, done } = await reader.read();
      if (done) throw new Error("EOF before frame header");
      append(value);
    }
    const size = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0);
    while (buf.length < 4 + size) {
      const { value, done } = await reader.read();
      if (done) throw new Error("EOF before metadata");
      append(value);
    }
    const metadata = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + size)));
    const firstRemainder = buf.subarray(4 + size);
    let sentFirst = false;
    const rawBody = new ReadableStream({
      async pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          if (firstRemainder.length > 0) { controller.enqueue(firstRemainder); return; }
        }
        try {
          const { value, done } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (err) {
          controller.error(err);
        }
      },
      cancel(reason) { return reader.cancel(reason); },
    });
    return {
      metadata,
      decoded: await decodeUpstream({
        path: "/v1/chat/completions",
        request,
        metadata,
        recipe: metadata.recipe,
        status: response.status,
        headers: [...response.headers],
        body: rawBody,
      }),
    };
  }

  const invoke = (body) => gateway.handle(new Request("http://private/v1/chat/completions", { method: "POST", headers: HEADERS, body: JSON.stringify(body) }));

  test("findIncompleteInbandToolCall detects truncated Hermes and XML calls including pre-name truncation", () => {
    const h1 = findIncompleteInbandToolCall('<tool_call>\n{"name":"bash","arguments":{"command":"cat', { dialect: "hermes", tools: TOOLS.map(t => t.function) });
    expect(h1?.toolName).toBe("bash");
    expect(h1?.parseError).toContain("Incomplete in-band tool call");

    const h2 = findIncompleteInbandToolCall('<tool_call>\n{"na', { dialect: "hermes", tools: TOOLS.map(t => t.function) });
    expect(h2?.parseError).toContain("Incomplete in-band tool call");

    const hOk = findIncompleteInbandToolCall('<tool_call>\n{"name":"bash","arguments":{"command":"ls"}}\n</tool_call>', { dialect: "hermes", tools: TOOLS.map(t => t.function) });
    expect(hOk).toBeNull();

    const x1 = findIncompleteInbandToolCall('<invoke name="read"><parameter name="path">AGENTS.md', { dialect: "xml", tools: TOOLS.map(t => t.function) });
    expect(x1?.toolName).toBe("read");
    expect(x1?.parseError).toContain("Incomplete in-band tool call");

    const xOk = findIncompleteInbandToolCall('<invoke name="read"><parameter name="path">AGENTS.md</parameter></invoke>', { dialect: "xml", tools: TOOLS.map(t => t.function) });
    expect(xOk).toBeNull();

    const fb = formatInbandIncompleteFeedback(h1, "hermes");
    expect(fb).toContain("Parse Error: Incomplete in-band tool call");
    expect(fb).toContain("</tool_call>");
    expect(fb).not.toMatch(/\bomp\b/i);
  });

  test("streaming mac-hermes retries truncated <tool_call> in-thread (no rollback) and preserves Turn 2 Prefix Trie cache hit", async () => {
    chatCalls.length = 0;
    queue = [
      sseResponse({
        reasoning: ["Checking logs..."],
        deltas: ['<tool_call>\n{"name":"bash","arguments":{"command":"cat'],
        session: { cid: "c_hermes_1", rid: "r_1", rcid: "rc_1", context_tokens: 1000 },
        usage: { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1040 },
      }),
      sseResponse({
        deltas: ['<tool_call>\n{"name":"bash","arguments":{"command":"ls -la"}}\n</tool_call>'],
        session: { cid: "c_hermes_1", rid: "r_2", rcid: "rc_2", context_tokens: 1120 },
        usage: { prompt_tokens: 1100, completion_tokens: 25, total_tokens: 1125 },
      }),
      sseResponse({
        deltas: ["All done."],
        session: { cid: "c_hermes_1", rid: "r_3", rcid: "rc_3", context_tokens: 1200 },
      }),
    ];

    const req1 = {
      model: "mac-hermes/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [{ role: "user", content: "list files unique-1" }],
    };
    const resp1 = await invoke(req1);
    expect(resp1.status).toBe(200);
    const { decoded: dec1 } = await decodeFramedResponse(resp1, req1);
    const parsed1 = parseOpenAiSse(await dec1.text());

    expect(parsed1.error).toBeNull();
    expect(parsed1.finish).toBe("tool_calls");
    expect(parsed1.calls).toHaveLength(1);
    expect(parsed1.calls[0].name).toBe("bash");
    expect(JSON.parse(parsed1.calls[0].arguments)).toEqual({ command: "ls -la" });
    expect(parsed1.calls[0].arguments).not.toContain("__parseError");

    // Attempt 2 continued in-thread on r_1/rc_1 (NO rollback) with explicit error feedback
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls[1].session_anchor).toMatchObject({ cid: "c_hermes_1", rid: "r_1", rcid: "rc_1", branch: false });
    expect(chatCalls[1].prompt).toContain("Parse Error: Incomplete in-band tool call");
    expect(chatCalls[1].prompt).toContain('"bash"');
    expect(chatCalls[1].prompt).not.toMatch(/\bomp\b/i);

    // Turn 2: downstream OMP replays ONLY simplified history -> Prefix Trie maps directly to r_2/rc_2!
    const req2 = {
      model: "mac-hermes/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [
        { role: "user", content: "list files unique-1" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: parsed1.calls[0].id, type: "function", function: { name: "bash", arguments: parsed1.calls[0].arguments } }],
        },
        { role: "tool", tool_call_id: parsed1.calls[0].id, content: "a.txt\nb.txt" },
      ],
    };
    const resp2 = await invoke(req2);
    expect(resp2.status).toBe(200);
    const { decoded: dec2 } = await decodeFramedResponse(resp2, req2);
    expect(parseOpenAiSse(await dec2.text()).content).toContain("All done.");

    expect(chatCalls).toHaveLength(3);
    expect(chatCalls[2].session_anchor).toMatchObject({ cid: "c_hermes_1", rid: "r_2", rcid: "rc_2", branch: false });
    expect(chatCalls[2].prefix_chunks).toBeUndefined();
    expect(chatCalls[2].prompt).toContain("a.txt");
    expect(chatCalls[2].prompt).not.toContain("list files unique-1");
  });

  test("non-streaming mac-hermes retries truncated <tool_call> and returns clean JSON tool_calls", async () => {
    chatCalls.length = 0;
    queue = [
      sseResponse({
        deltas: ['<tool_call>\n{"name":"read","arguments":{"path":"README'],
        session: { cid: "c_ns", rid: "r_1", rcid: "rc_1" },
      }),
      sseResponse({
        deltas: ['<tool_call>\n{"name":"read","arguments":{"path":"README.md"}}\n</tool_call>'],
        session: { cid: "c_ns", rid: "r_2", rcid: "rc_2" },
      }),
    ];
    const req = {
      model: "mac-hermes/gemini-4-neon",
      stream: false,
      tools: TOOLS,
      messages: [{ role: "user", content: "read readme unique-2" }],
    };
    const resp = await invoke(req);
    expect(resp.status).toBe(200);
    const { decoded } = await decodeFramedResponse(resp, req);
    expect(decoded.status).toBe(200);
    const json = await decoded.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({ path: "README.md" });
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls[1].session_anchor).toMatchObject({ cid: "c_ns", rid: "r_1", rcid: "rc_1", branch: false });
  });

  test("streaming mac-xml retries split-chunk truncated <invoke> in-thread and preserves Turn 2 Prefix Trie cache hit", async () => {
    chatCalls.length = 0;
    queue = [
      sseResponse({
        deltas: ["<in", 'voke name="read"><parameter name="path">AGENTS.md'],
        session: { cid: "c_xml_1", rid: "r_1", rcid: "rc_1" },
      }),
      sseResponse({
        deltas: ['<invoke name="read"><parameter name="path">AGENTS.md</parameter></invoke>'],
        session: { cid: "c_xml_1", rid: "r_2", rcid: "rc_2" },
      }),
      sseResponse({
        deltas: ["Read complete."],
        session: { cid: "c_xml_1", rid: "r_3", rcid: "rc_3" },
      }),
    ];
    const req1 = {
      model: "mac-xml/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [{ role: "user", content: "read agents unique-3" }],
    };
    const { decoded: dec1 } = await decodeFramedResponse(await invoke(req1), req1);
    const parsed1 = parseOpenAiSse(await dec1.text());
    expect(parsed1.finish).toBe("tool_calls");
    expect(parsed1.calls).toHaveLength(1);
    expect(parsed1.calls[0].name).toBe("read");
    expect(JSON.parse(parsed1.calls[0].arguments)).toEqual({ path: "AGENTS.md" });
    expect(chatCalls[1].prompt).toContain("</invoke>");

    const req2 = {
      model: "mac-xml/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [
        { role: "user", content: "read agents unique-3" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: parsed1.calls[0].id, type: "function", function: { name: "read", arguments: parsed1.calls[0].arguments } }],
        },
        { role: "tool", tool_call_id: parsed1.calls[0].id, content: "agents body" },
      ],
    };
    const { decoded: dec2 } = await decodeFramedResponse(await invoke(req2), req2);
    expect(parseOpenAiSse(await dec2.text()).content).toContain("Read complete.");
    expect(chatCalls[2].session_anchor).toMatchObject({ cid: "c_xml_1", rid: "r_2", rcid: "rc_2", branch: false });
  });

  test("parallel <tool_call> where second call truncates does NOT duplicate first call on retry", async () => {
    chatCalls.length = 0;
    queue = [
      sseResponse({
        deltas: [
          '<tool_call>\n{"name":"read","arguments":{"path":"a.txt"}}\n</tool_call>\n',
          '<tool_call>\n{"name":"read","arguments":{"path":"b.',
        ],
        session: { cid: "c_par", rid: "r_1", rcid: "rc_1" },
      }),
      sseResponse({
        deltas: [
          '<tool_call>\n{"name":"read","arguments":{"path":"a.txt"}}\n</tool_call>\n',
          '<tool_call>\n{"name":"read","arguments":{"path":"b.txt"}}\n</tool_call>',
        ],
        session: { cid: "c_par", rid: "r_2", rcid: "rc_2" },
      }),
    ];
    const req = {
      model: "mac-hermes/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [{ role: "user", content: "read a and b unique-4" }],
    };
    const { decoded } = await decodeFramedResponse(await invoke(req), req);
    const parsed = parseOpenAiSse(await decoded.text());
    expect(parsed.calls).toHaveLength(2);
    expect(parsed.calls.map(c => JSON.parse(c.arguments).path)).toEqual(["a.txt", "b.txt"]);
  });

  test("exhausted retries after reasoning_content fail cleanly as upstream_error and NEVER emit __parseError tool_calls", async () => {
    chatCalls.length = 0;
    const makeTruncated = (rid) => sseResponse({
      reasoning: ["thinking..."],
      deltas: ['<tool_call>\n{"name":"bash","arguments":{"command":"trun'],
      session: { cid: "c_fail", rid, rcid: "rc_" + rid },
    });
    queue = [makeTruncated("r_1"), makeTruncated("r_2"), makeTruncated("r_3")];
    const req = {
      model: "mac-hermes/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [{ role: "user", content: "run cmd unique-5" }],
    };
    const resp = await invoke(req);
    expect(resp.status).toBe(200);
    const { decoded } = await decodeFramedResponse(resp, req);
    const parsed = parseOpenAiSse(await decoded.text());
    expect(chatCalls).toHaveLength(3);
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.finish).toBeNull();
    expect(parsed.error).not.toBeNull();
    expect(parsed.error.type).toBe("upstream_error");
  });

  test("exhausted retries on non-streaming return HTTP 502 and NEVER HTTP 200 tool_calls", async () => {
    chatCalls.length = 0;
    const makeTruncated = (rid) => sseResponse({
      deltas: ['<tool_call>\n{"name":"bash","arguments":{"command":"trun'],
      session: { cid: "c_fail_ns", rid, rcid: "rc_" + rid },
    });
    queue = [makeTruncated("r_1"), makeTruncated("r_2"), makeTruncated("r_3")];
    const req = {
      model: "mac-hermes/gemini-4-neon",
      stream: false,
      tools: TOOLS,
      messages: [{ role: "user", content: "run cmd unique-6" }],
    };
    const resp = await invoke(req);
    expect(resp.status).toBe(502);
    expect(chatCalls).toHaveLength(3);
  });

  test("findIncompleteInbandToolCall detects silently dropped malformed closed <tool_call> and inner-fenced valid calls", () => {
    const B3 = "```";
    const B4 = "````";
    // Valid inner-fenced call is now repaired by stripToolCallFences -> no retry needed
    const innerFenced = B4 + "\n<tool_call>\n" + B3 + "json\n{\"name\":\"bash\",\"arguments\":{\"command\":\"ls\"}}\n" + B3 + "\n</tool_call>\n" + B4;
    expect(findIncompleteInbandToolCall(innerFenced, { dialect: "hermes", tools: TOOLS.map(t => t.function) })).toBeNull();

    // Closed <tool_call> with unparseable body that HermesInbandScanner silently drops -> must trigger retry
    const malformedClosed = "\n" + B4 + "<tool_call>\nnot valid json at all\n</tool_call>\n" + B4;
    const issue = findIncompleteInbandToolCall(malformedClosed, { dialect: "hermes", tools: TOOLS.map(t => t.function) });
    expect(issue).not.toBeNull();
    expect(issue?.malformed).toBe(true);
    expect(issue?.parseError).toContain("Malformed in-band tool call JSON");

    const fb = formatInbandIncompleteFeedback(issue, "hermes");
    expect(fb).toContain("Malformed in-band tool call JSON");
    expect(fb).not.toMatch(/\bomp\b/i);
  });

  test("streaming mac-hermes retries silently dropped malformed <tool_call> in-thread without leaking stray opening fence", async () => {
    const B4 = "````";
    chatCalls.length = 0;
    queue = [
      sseResponse({
        reasoning: ["Checking your disk usage to free up space\nScouting storage space for your btrfs root partition"],
        deltas: ["\n" + B4 + "\n", "<tool_call>\nnot valid json at all\n</tool_call>\n" + B4],
        session: { cid: "c_malformed_1", rid: "r_1", rcid: "rc_1", context_tokens: 1000 },
      }),
      sseResponse({
        deltas: [B4 + "\n<tool_call>\n{\"name\":\"bash\",\"arguments\":{\"command\":\"btrfs filesystem df /\"}}\n</tool_call>\n" + B4],
        session: { cid: "c_malformed_1", rid: "r_2", rcid: "rc_2", context_tokens: 1120 },
      }),
    ];

    const req = {
      model: "mac-hermes/gemini-4-neon",
      stream: true,
      tools: TOOLS,
      messages: [{ role: "user", content: "check btrfs disk usage unique-7" }],
    };
    const resp = await invoke(req);
    expect(resp.status).toBe(200);
    const { decoded } = await decodeFramedResponse(resp, req);
    const parsed = parseOpenAiSse(await decoded.text());

    expect(parsed.error).toBeNull();
    expect(parsed.finish).toBe("tool_calls");
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("bash");
    expect(JSON.parse(parsed.calls[0].arguments)).toEqual({ command: "btrfs filesystem df /" });
    expect(parsed.content).not.toContain(B4);
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls[1].prompt).toContain("Malformed in-band tool call JSON");
  });
});
