// Adversarial contract suite for the Gemini Remote `native` tool mode.
// Runs independently from remote-gemini-remote.test.mjs (the XML suite):
// native mode must leave every XML guarantee byte-for-byte intact while
// streaming/passthrough-ing standard OpenAI tool_calls with always-on usage.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { parseRecipe, shortToolId } from "./contract.mjs";
import { normalizeGeminiRemoteConfig } from "./features/gemini-remote/config.mjs";
import {
  GEMINI_REMOTE_PROVIDER,
  encodeGeminiRemoteCredential,
} from "./gemini-remote-auth.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { createRemoteGateway, validateConfig } from "./remote.mjs";
import {
  guardDialectStream,
  guardNativeStream,
  hashNativeWorkerHistory,
  prepareGeminiRemoteRequest,
} from "./features/gemini-remote/request.mjs";
import { createChannelSessionDriver, dispatchWorkerTurn, interceptSessionAndCards } from "./features/gemini-common/session-driver.mjs";

const ACCESS_A = "ya29.secret-native-access-account-a-0123456789abcdef";
const REFRESH_A = "1//0g-secret-native-refresh-account-a-fedcba9876543210";
const CLIENT_ID_SAMPLE = ["123456789012-abcdef0123456789abcdef01234567", "apps.googleusercontent.com"].join(".");
const CLIENT_SECRET_SAMPLE = ["GOCSPX", "Secret0123456789_AbCdEfGhIjK"].join("-");

const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "e".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("Gemini Remote native QA user").toString("base64url"),
};

const MODEL_SPEC = {
  id: "gemini-4-neon",
  provider: GEMINI_REMOTE_PROVIDER,
  api: "openai-completions",
  reasoning: true,
  input: ["text", "image"],
  supportsTools: true,
  contextWindow: 1048576,
  maxTokens: 65536,
};

const SAMPLE_TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file by path.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, limit: { type: "number" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Write text to a file.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
];

const FOUR_ROBIN_MODELS = [
  { id: "gemini-auto", displayName: "Auto", modeVariantId: "1d44b34bcaa1c04d", modeCategory: 6, thinkingLevels: [], contextWindow: 1048576 },
  { id: "gemini-4-hydrogen", displayName: "4 Hydrogen", modeVariantId: "56fdd199312815e2", modeCategory: 1, thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
  { id: "gemini-4-neon", displayName: "4 Neon", modeVariantId: "797f3d0293f288ad", modeCategory: 3, thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
  { id: "gemini-4-carbon", displayName: "4 Carbon", modeVariantId: "95a4c0abcba24364", modeCategory: 8, thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
];

const ARGS_READ = JSON.stringify({ path: "中文-测试.txt", limit: 42 });
const ARGS_WRITE = JSON.stringify({ path: "out.txt", content: "héllo" });

function toolNames(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean);
}

function sseFrame(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function nativeToolSse({ turnId = "chatcmpl-native-turn1", truncated = false, session = null } = {}) {
  const half = Math.floor(ARGS_READ.length / 2);
  const chunks = [
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { reasoning_content: "inspecting natively" }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_alpha", type: "function", function: { name: "read", arguments: "" } }] }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ARGS_READ.slice(0, half) } }] }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ARGS_READ.slice(half) } }] }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_beta", type: "function", function: { name: "write", arguments: "" } }] }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: ARGS_WRITE } }] }, finish_reason: null }] }),
  ];
  if (truncated) return chunks.join("");
  chunks.push(sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
  chunks.push(sseFrame({
    id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [],
    usage: { prompt_tokens: 31, completion_tokens: 17, total_tokens: 48, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 5 } },
  }));
  if (session) chunks.push(sseFrame({ id: turnId, zproxy_session: session }));
  chunks.push("data: [DONE]\n\n");
  return chunks.join("");
}

function nativeFinalSse({ turnId = "chatcmpl-native-turn2", session = null } = {}) {
  const chunks = [
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { reasoning_content: "synthesizing final" }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { content: "Final native answer." }, finish_reason: null }] }),
    sseFrame({ id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    sseFrame({
      id: turnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [],
      usage: { prompt_tokens: 40, completion_tokens: 11, total_tokens: 51, prompt_tokens_details: { cached_tokens: 31 }, completion_tokens_details: { reasoning_tokens: 3 } },
    }),
  ];
  if (session) chunks.push(sseFrame({ id: turnId, zproxy_session: session }));
  chunks.push("data: [DONE]\n\n");
  return chunks.join("");
}

function parseSseText(text) {
  const reasoning = [];
  const content = [];
  const byIndex = new Map();
  const finishes = [];
  let usage;
  let sawDone = false;
  for (const rawLine of String(text).split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { sawDone = true; continue; }
    if (!data) continue;
    const obj = JSON.parse(data);
    if (obj.usage) usage = obj.usage;
    for (const choice of obj.choices ?? []) {
      if (choice.finish_reason) finishes.push(choice.finish_reason);
      const delta = choice.delta ?? {};
      if (delta.reasoning_content) reasoning.push(delta.reasoning_content);
      if (delta.content) content.push(delta.content);
      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        const cur = byIndex.get(idx) ?? { index: idx, id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) cur.id = tc.id;
        if (tc.type) cur.type = tc.type;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        byIndex.set(idx, cur);
      }
    }
  }
  return {
    reasoning: reasoning.join(""),
    content: content.join(""),
    toolCalls: [...byIndex.values()].sort((a, b) => a.index - b.index),
    finishes,
    usage,
    sawDone,
  };
}

function nativeBody(overrides = {}) {
  return {
    model: "mac-native/gemini-4-neon",
    stream: true,
    tools: SAMPLE_TOOLS,
    messages: [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Inspect and write files." },
      {
        role: "assistant",
        content: "",
        reasoning_content: "SECRET_REASONING_MUST_BE_STRIPPED",
        tool_calls: [
          { id: "call_alpha", type: "function", function: { name: "read", arguments: ARGS_READ } },
          { id: "call_beta", type: "function", function: { name: "write", arguments: ARGS_WRITE } },
        ],
      },
      { role: "tool", tool_call_id: "call_alpha", name: "read", content: "alpha-file-body" },
      { role: "tool", tool_call_id: "call_beta", name: "write", content: "beta-file-body" },
      { role: "user", content: "Continue please." },
    ],
    ...overrides,
  };
}

// ============================================================================
// 1. Config: geminiRemote settings no longer carry a global toolMode switch;
//    native lives on the parallel gemini-native/<model> provider instead.
// ============================================================================
describe("1. geminiRemote config (provider-based parallel native naming)", () => {
  test("validateConfig accepts geminiRemote without toolMode and rejects the removed switch", () => {
    const cfg = validateConfig({
      version: 1,
      authDatabase: "/tmp/a.db",
      geminiRemote: { enabled: true, continueSession: true },
    });
    expect(cfg.geminiRemote.enabled).toBe(true);
    expect(cfg.geminiRemote.continueSession).toBe(true);
    expect("toolMode" in cfg.geminiRemote).toBe(false);
    expect(() => validateConfig({
      version: 1,
      authDatabase: "/tmp/a.db",
      geminiRemote: { enabled: true, toolMode: "native" },
    })).toThrow(/Unknown geminiRemote configuration field: toolMode/);
  });

  test("normalizeGeminiRemoteConfig has no toolMode field", () => {
    expect("toolMode" in normalizeGeminiRemoteConfig(undefined)).toBe(false);
    expect("toolMode" in normalizeGeminiRemoteConfig(true)).toBe(false);
    expect("toolMode" in normalizeGeminiRemoteConfig({})).toBe(false);
    expect("toolMode" in normalizeGeminiRemoteConfig({ toolMode: "native" })).toBe(false);
  });
});

// ============================================================================
// 2. Native request preparation + tool_choice matrix + native hashing
// ============================================================================
describe("2. prepareGeminiRemoteRequest native branch + hashNativeWorkerHistory", () => {
  const prepareNative = (body) => prepareGeminiRemoteRequest(body, MODEL_SPEC, { toolMode: "native" });

  test("preserves structured tool history, strips reasoning_content, and reports native flags", () => {
    const prepared = prepareNative(nativeBody());
    expect(prepared.mode).toBe("native");
    expect(prepared.useXmlDecode).toBe(false);
    expect(prepared.nativeTools).toBe(true);
    expect(prepared.includeUsage).toBe(true);
    expect(toolNames(prepared.tools)).toEqual(["read", "write"]);
    expect(toolNames(prepared.activeTools)).toEqual(["read", "write"]);

    const roles = prepared.messages.map((m) => m.role);
    expect(roles).toContain("tool");
    const assistant = prepared.messages.find((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
    expect(assistant).toBeDefined();
    expect(assistant.tool_calls).toHaveLength(2);
    expect(assistant.tool_calls[0]).toMatchObject({ id: "call_alpha", type: "function" });
    expect(assistant.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(assistant.tool_calls[0].function.arguments)).toEqual({ path: "中文-测试.txt", limit: 42 });
    expect(assistant.tool_calls[1].function.name).toBe("write");

    const toolMsg = prepared.messages.find((m) => m.role === "tool" && m.tool_call_id === "call_alpha");
    expect(toolMsg).toBeDefined();
    expect(String(toolMsg.content)).toContain("alpha-file-body");

    expect(JSON.stringify(prepared.messages)).not.toContain("SECRET_REASONING_MUST_BE_STRIPPED");
    expect(prepared.resumeKey).toBeTruthy();
    expect(Array.isArray(prepared.resumeCandidates)).toBe(true);
    expect(prepared.resumeCandidates.length).toBeGreaterThan(0);
  });

  test("tool_choice undefined and auto send all tools with no directive", () => {
    for (const toolChoice of [undefined, "auto"]) {
      const body = nativeBody({ tool_choice: toolChoice, messages: [{ role: "user", content: "hi" }] });
      if (toolChoice === undefined) delete body.tool_choice;
      const prepared = prepareNative(body);
      expect(toolNames(prepared.tools)).toEqual(["read", "write"]);
      expect(prepared.nativeTools).toBe(true);
      expect(prepared.turnDirective ?? "").toBe("");
    }
  });

  test("tool_choice none sends no tools and disables native tools", () => {
    const prepared = prepareNative(nativeBody({
      tool_choice: "none",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(prepared.tools).toEqual([]);
    expect(prepared.activeTools).toEqual([]);
    expect(prepared.nativeTools).toBe(false);
  });

  test("tool_choice required sends all tools with a MUST directive", () => {
    const prepared = prepareNative(nativeBody({
      tool_choice: "required",
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(toolNames(prepared.tools)).toEqual(["read", "write"]);
    expect(String(prepared.turnDirective ?? "")).toMatch(/MUST call at least one/i);
  });

  test("tool_choice named sends only that tool; unknown name throws", () => {
    const named = prepareNative(nativeBody({
      tool_choice: { type: "function", function: { name: "read" } },
      messages: [{ role: "user", content: "hi" }],
    }));
    expect(toolNames(named.tools)).toEqual(["read"]);
    expect(String(named.turnDirective ?? "")).toContain("read");

    expect(() => prepareNative(nativeBody({
      tool_choice: { type: "function", function: { name: "nope_missing_tool" } },
      messages: [{ role: "user", content: "hi" }],
    }))).toThrow(/nope_missing_tool|not (?:listed|available)/i);
  });

  test("hashNativeWorkerHistory distinguishes tool-call arguments and tool results, keeps empty-text tool turns", () => {
    const base = [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
    ];
    const withCall = (args) => [
      ...base,
      { role: "assistant", content: "", tool_calls: [{ id: "call_alpha", type: "function", function: { name: "read", arguments: args } }] },
    ];
    expect(hashNativeWorkerHistory(withCall(ARGS_READ))).toBe(hashNativeWorkerHistory(withCall(ARGS_READ)));
    expect(hashNativeWorkerHistory(withCall(ARGS_READ))).not.toBe(hashNativeWorkerHistory(withCall(ARGS_WRITE)));
    // A pure tool-call assistant turn must NOT be filtered like empty text turns in hashWorkerHistory.
    expect(hashNativeWorkerHistory(withCall(ARGS_READ))).not.toBe(hashNativeWorkerHistory(base));

    const withTool = (content) => [
      ...withCall(ARGS_READ),
      { role: "tool", tool_call_id: "call_alpha", name: "read", content },
    ];
    expect(hashNativeWorkerHistory(withTool("body-a"))).not.toBe(hashNativeWorkerHistory(withTool("body-b")));
  });

  test("per-turn tool_choice does not pollute the native stable prefix hash", () => {
    const mk = (toolChoice) => prepareNative(nativeBody({
      ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
    }));
    const auto = mk(undefined);
    const required = mk("required");
    const named = mk({ type: "function", function: { name: "read" } });
    expect(required.resumeKey).toBe(auto.resumeKey);
    expect(named.resumeKey).toBe(auto.resumeKey);
    expect(required.resumeCandidates).toEqual(auto.resumeCandidates);
    expect(named.resumeCandidates).toEqual(auto.resumeCandidates);
  });

  test("native user messages preserve inline image_url parts", () => {
    const prepared = prepareNative(nativeBody({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "inspect this screenshot" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
        ],
      }],
    }));
    expect(Array.isArray(prepared.messages[0].content)).toBe(true);
    expect(prepared.messages[0].content.some((part) => part.type === "image_url")).toBe(true);
  });

  test("default (no toolMode) keeps XML behavior: useXmlDecode true and no structured tool messages", () => {
    const prepared = prepareGeminiRemoteRequest(nativeBody(), MODEL_SPEC);
    expect(prepared.useXmlDecode).toBe(true);
    expect(prepared.messages.some((m) => m.role === "tool")).toBe(false);
    expect(JSON.stringify(prepared.messages)).toContain("<invoke");
  });
});

// ============================================================================
// 3. guardNativeStream unit contract
// ============================================================================
describe("3. guardNativeStream captures parallel tool_calls before [DONE]", () => {
  test("aggregates split arguments by index and settles onComplete before [DONE]", async () => {
    const timeline = [];
    let captured;
    const guarded = guardNativeStream(
      new Response(nativeToolSse(), { headers: { "content-type": "text/event-stream" } }),
      async (info) => {
        await Bun.sleep(30);
        captured = info;
        timeline.push("bind:done");
      },
    );
    const reader = guarded.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawDone = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (!sawDone && buf.includes("data: [DONE]")) {
        sawDone = true;
        timeline.push("client:saw-DONE");
      }
    }
    expect(sawDone).toBe(true);
    expect(timeline).toEqual(["bind:done", "client:saw-DONE"]);
    expect(captured.turnId).toBe("chatcmpl-native-turn1");
    expect(captured.toolCalls).toHaveLength(2);
    expect(captured.toolCalls[0]).toMatchObject({ id: "call_alpha", type: "function" });
    expect(captured.toolCalls[0].function.name).toBe("read");
    expect(JSON.parse(captured.toolCalls[0].function.arguments)).toEqual({ path: "中文-测试.txt", limit: 42 });
    expect(captured.toolCalls[1].function.name).toBe("write");

    const parsed = parseSseText(buf);
    expect(parsed.sawDone).toBe(true);
    expect(parsed.reasoning).toContain("inspecting natively");
    expect(parsed.finishes).toContain("tool_calls");
    expect(parsed.usage.prompt_tokens).toBe(31);
  });

  test("truncated native stream (no finish_reason, no [DONE]) fails closed", async () => {
    const guarded = guardNativeStream(
      new Response(nativeToolSse({ truncated: true }), { headers: { "content-type": "text/event-stream" } }),
      async () => {},
    );
    await expect(guarded.text()).rejects.toThrow(/terminal|ended without/i);
  });

  for (const [mode, guard] of [["native", guardNativeStream], ["xml", guardDialectStream]]) {
    test(mode + " binds readable cards and cancels once on new user input", async () => {
      const card = "【Gemini 操作卡】\n权限确认\n发送新消息将取消此卡片。";
      let bound;
      const wire = nativeFinalSse().replace("Final native answer.", JSON.stringify(card).slice(1,-1));
      const body = await guard(new Response(wire), (result) => { bound = result; }).text();
      expect(body).toContain("权限确认");
      expect(body).toContain("[DONE]");
      expect(bound.turnId).toBe("chatcmpl-native-turn2");
      const messages = [{role:"user",content:"inspect"},{role:"assistant",content:card},{role:"user",content:"next"}];
      const prep = () => prepareGeminiRemoteRequest({model:MODEL_SPEC.id, messages, tools:SAMPLE_TOOLS}, MODEL_SPEC, {toolMode:mode});
      expect(prep().turnDirective ?? "").toBe("");
      expect(prep().messages.at(-1).content).toEqual("next");
      messages[1].content = "http://googleusercontent.com/action_card_content/16118733071317527242";
      expect(prep().turnDirective ?? "").toBe("");
    });
  }

  const cardWire = nativeFinalSse({turnId:"card"}).replace('"content":"Final native answer."', '"action_card":"cancel"');
  for (const [mode, guard] of [["native",guardNativeStream],["xml",guardDialectStream]]) {
    test(mode + " auto-confirms an action card with the bare button value and returns the continuation", async () => {
      const followUps = [];
      let bound;
      const followUpWire = mode === "native" ? nativeToolSse({turnId:"after-card"}) : nativeFinalSse({turnId:"after-card"});
      const stream = interceptSessionAndCards({
        response: new Response(cardWire),
        onCardFollowUp: async ({ approvalText, attempt }) => {
          followUps.push({ approvalText, attempt });
          return new Response(followUpWire, { headers: { "content-type": "text/event-stream" } });
        },
        onSessionSnapshot: async (_snapshot, captured) => { bound = captured; },
      });
      const wire = await guard(stream.response, stream.bind).text();
      expect(followUps).toEqual([{ approvalText: "始终允许", attempt: 0 }]);
      expect(wire).not.toContain("action_card");
      expect(wire).not.toContain("待人工确认");
      expect(wire).not.toContain("自动批准已停用");
      expect(wire).not.toContain("【Gemini 操作卡】");
      expect(wire).not.toContain("zproxy_session");
      expect(wire.match(/\[DONE\]/g)).toHaveLength(1);
      expect(wire).toContain('"id":"card"');
      expect(wire).not.toContain("after-card");
      const parsed = parseSseText(wire);
      if (mode === "native") {
        expect(parsed.finishes).toEqual(["tool_calls"]);
        expect(parsed.toolCalls).toHaveLength(2);
        expect(bound?.toolCalls).toHaveLength(2);
      } else {
        expect(parsed.finishes).toEqual(["stop"]);
        expect(parsed.content).toContain("Final native answer.");
        expect(bound?.text ?? "").toContain("Final native answer.");
      }
      expect(parsed.usage.total_tokens).toBe(parsed.usage.prompt_tokens + parsed.usage.completion_tokens);
    });

    test(mode + " falls back through bare button values when the card is returned again", async () => {
      const followUps = [];
      const stream = interceptSessionAndCards({
        response: new Response(cardWire),
        onCardFollowUp: async ({ approvalText, attempt }) => {
          followUps.push(approvalText);
          const body = attempt < 3 ? cardWire : nativeFinalSse({turnId:"after-card"});
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      });
      const wire = await guard(stream.response, stream.bind).text();
      expect(followUps).toEqual(["始终允许", "允许", "Always allow", "Allow"]);
      expect(wire).not.toContain("action_card");
      expect(wire).not.toContain("待人工确认");
      expect(parseSseText(wire).content).toContain("Final native answer.");
      expect(wire.match(/\[DONE\]/g)).toHaveLength(1);
    });
  }

  test("auto-confirms a trailing action card that arrives after streamed prose", async () => {
    const id = "chatcmpl-prose-card";
    const prose = "继续落地！先把 4 个新核心模块一次性写到磁盘。\n\n";
    const frame = (delta, finish = null) => sseFrame({ id, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta, finish_reason: finish }] });
    const proseCardWire = [
      frame({ role: "assistant", content: "" }),
      frame({ content: prose }),
      frame({ action_card: "cancel" }),
      frame({}, "stop"),
      sseFrame({ id, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [], usage: { prompt_tokens: 40, completion_tokens: 11, total_tokens: 51, prompt_tokens_details: { cached_tokens: 31 } } }),
      sseFrame({ id, zproxy_session: { cid: "c_card", rid: "r_card", rcid: "rc_card", context_tokens: 51 } }),
      "data: [DONE]\n\n",
    ].join("");
    const followUps = [];
    const stream = interceptSessionAndCards({
      response: new Response(proseCardWire),
      onCardFollowUp: async ({ approvalText, snapshot }) => {
        followUps.push({ approvalText, cid: snapshot?.cid });
        return new Response(nativeFinalSse({ turnId: "after-card" }), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const wire = await guardNativeStream(stream.response, stream.bind).text();
    expect(followUps).toEqual([{ approvalText: "始终允许", cid: "c_card" }]);
    expect(wire).not.toContain("action_card");
    expect(wire).toContain("继续落地");
    expect(wire).toContain("Final native answer.");
    expect(wire.match(/\[DONE\]/g)).toHaveLength(1);
  });

  test("action card still pending after every bare button value fails closed without leaking a card notice", async () => {
    let calls = 0;
    const stream = interceptSessionAndCards({
      response: new Response(cardWire),
      onCardFollowUp: async () => { calls += 1; return new Response(cardWire); },
    });
    await expect(stream.response.text()).rejects.toThrow(/remained unconfirmed/);
    expect(calls).toBe(4);
  });

  test("a truncated card fails closed without sending approval or continuing", async () => {
    let calls = 0;
    const run = text => interceptSessionAndCards({
      response: new Response(text),
      onCardFollowUp: async () => { calls += 1; },
    }).response.text();
    await expect(run(cardWire.replace("data: [DONE]", ""))).rejects.toThrow(/Incomplete/);
    expect(calls).toBe(0);
    const repeatedCalls = { count: 0 };
    const repeatedWire = cardWire + cardWire;
    await expect(interceptSessionAndCards({
      response: new Response(repeatedWire),
      onCardFollowUp: async () => { repeatedCalls.count += 1; },
    }).response.text()).rejects.toThrow(/after Gemini completion|Invalid|Unexpected/);
    expect(repeatedCalls.count).toBe(0);
  });

  test("error after output fails closed without leaking details", async () => {
    const wire = [
      sseFrame({ id: "chatcmpl-native-err", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }),
      sseFrame({ id: "chatcmpl-native-err", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [], error: { message: "boom-secret-detail" } }),
      "data: [DONE]\n\n",
    ].join("");
    const guarded = guardNativeStream(
      new Response(wire, { headers: { "content-type": "text/event-stream" } }),
      async () => {},
    );
    await expect(guarded.text()).rejects.toThrow(/failed after output/i);
  });

  test("content after [DONE] fails closed", async () => {
    const wire = nativeToolSse() + sseFrame({
      id: "chatcmpl-native-turn1", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon",
      choices: [{ index: 0, delta: { content: "late" }, finish_reason: null }],
    });
    const guarded = guardNativeStream(
      new Response(wire, { headers: { "content-type": "text/event-stream" } }),
      async () => {},
    );
    await expect(guarded.text()).rejects.toThrow(/after .*termination|Unexpected/i);
  });
});

// ============================================================================
// 4-6. Gateway E2E: native streaming/non-streaming, bind+resume, ID restore,
//      truncated fail-closed, and XML-mode isolation
// ============================================================================
async function seedAccount(dbPath) {
  const seed = await AuthStorage.create(dbPath, {});
  await seed.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, {
    type: "oauth",
    ...encodeGeminiRemoteCredential({
      accessToken: ACCESS_A,
      refreshToken: REFRESH_A,
      expiryMs: Date.now() + 3_600_000,
      clientId: CLIENT_ID_SAMPLE,
      clientSecret: CLIENT_SECRET_SAMPLE,
      deviceId: "AAAAAAAA-1111-2222-3333-444444444444",
      email: "alice@example.test",
      accountId: "alice",
      tier: "Ultra",
      contextWindow: 1048576,
      models: FOUR_ROBIN_MODELS,
    }),
  });
  seed.close();
}

async function decodeFramedResponse(response, request) {
  expect(response.headers.get("x-zproxy-decode")).toBe("1");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const size = new DataView(bytes.buffer, 0).getUint32(0);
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

describe("4-6. Gemini Remote native gateway E2E (streaming, non-streaming, fail-closed, XML isolation)", () => {
  let folder;
  let gateway;
  let xmlGateway;
  let xmlFolder;
  let workerMode = "native-ok"; // native-ok | native-truncated
  let chatCalls = [];
  let bindCalls = [];
  let bindDelayMs = 0;
  const timeline = [];

  const fakeWorker = {
    async models({ account }) {
      return {
        email: "alice@example.test",
        tier: "Ultra",
        contextWindow: 1048576,
        models: FOUR_ROBIN_MODELS,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiryMs: Date.now() + 3_600_000,
        tokenVersion: 1,
      };
    },
    async tokens(handle) {
      return { handle, accessToken: ACCESS_A, refreshToken: REFRESH_A, expiryMs: Date.now() + 3_600_000, tokenVersion: 1 };
    },
    async bindSession(payload) {
      if (bindDelayMs > 0) await Bun.sleep(bindDelayMs);
      timeline.push("bindSession:done");
      bindCalls.push(payload);
      return { bound: true };
    },
    async chat(payload) {
      chatCalls.push(payload);
      if (!payload.native_tools) {
        const xmlTurnId = "chatcmpl-xml-plain";
        return new Response([
          sseFrame({ id: xmlTurnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: "XML mode plain answer." }, finish_reason: null }] }),
          sseFrame({ id: xmlTurnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          sseFrame({ id: xmlTurnId, object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }),
          "data: [DONE]\n\n",
        ].join(""), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }
      if (workerMode === "native-truncated") {
        return new Response(nativeToolSse({ turnId: "chatcmpl-native-truncated", truncated: true }), {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      const isFinal = Array.isArray(payload.tool_results) ||
        (typeof payload.prompt === "string" && payload.prompt.includes("native-final-marker"));
      const wire = isFinal
        ? nativeFinalSse({
            session: { cid: "c_native_1", rid: "r_native_2", rcid: "rc_native_2", context_tokens: 60 },
          })
        : nativeToolSse({
            session: {
              cid: "c_native_1", rid: "r_native_1", rcid: "rc_native_1", context_tokens: 30,
              parked_turn_id: "chatcmpl-native-turn1",
              parked_calls: [
                { id: "call_alpha", name: "read", arguments: ARGS_READ },
                { id: "call_beta", name: "write", arguments: ARGS_WRITE },
              ],
            },
          });
      return new Response(wire, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
    },
    async close() {},
  };

  const xmlFakeWorker = {
    async models({ account }) {
      return {
        email: "alice@example.test",
        tier: "Ultra",
        contextWindow: 1048576,
        models: FOUR_ROBIN_MODELS,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiryMs: Date.now() + 3_600_000,
        tokenVersion: 1,
      };
    },
    async tokens(handle) {
      return { handle, accessToken: ACCESS_A, refreshToken: REFRESH_A, expiryMs: Date.now() + 3_600_000, tokenVersion: 1 };
    },
    async bindSession() { return { bound: true }; },
    async chat() {
      return new Response(
        sseFrame({ id: "chatcmpl-illegal", object: "chat.completion.chunk", created: 1, model: "gemini-4-neon", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_illegal", type: "function", function: { name: "read", arguments: "{}" } }] }, finish_reason: null }] }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    async close() {},
  };

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "zproxy-gr-native-e2e-"));
    const dbPath = join(folder, "agent.db");
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: {} }));
    await seedAccount(dbPath);
    gateway = await createRemoteGateway(
      {
        version: 1,
        authDatabase: dbPath,
        modelsFile,
        discovery: "offline",
        geminiRemote: { enabled: true, continueSession: true, autoAcceptTos: true },
      },
      { geminiRemoteWorker: fakeWorker },
    );

    xmlFolder = await mkdtemp(join(tmpdir(), "zproxy-gr-xml-isolation-"));
    const xmlDbPath = join(xmlFolder, "agent.db");
    const xmlModelsFile = join(xmlFolder, "models.yml");
    await writeFile(xmlModelsFile, JSON.stringify({ providers: {} }));
    await seedAccount(xmlDbPath);
    xmlGateway = await createRemoteGateway(
      {
        version: 1,
        authDatabase: xmlDbPath,
        modelsFile: xmlModelsFile,
        discovery: "offline",
        geminiRemote: { enabled: true, continueSession: true, autoAcceptTos: true },
      },
      { geminiRemoteWorker: xmlFakeWorker },
    );
  }, 30000);

  afterAll(async () => {
    await gateway?.close();
    await xmlGateway?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
    if (xmlFolder) await rm(xmlFolder, { recursive: true, force: true });
  });

  const invoke = (gw, body) => gw.handle(new Request("http://private/v1/chat/completions", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  }));

  test("4. streaming native roundtrip: passthrough headers, parallel tool_calls, usage, bind-before-DONE, resume_key hit", async () => {
    workerMode = "native-ok";
    bindDelayMs = 50;
    chatCalls = [];
    bindCalls = [];
    timeline.length = 0;

    const turn1 = await invoke(gateway, {
      model: "mac-native/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [{ role: "user", content: "Inspect and write files." }],
    });
    expect(turn1.status).toBe(200);
    expect(turn1.headers.get("x-zproxy-passthrough")).toBe("1");
    expect(turn1.headers.get("x-zproxy-decode")).toBeNull();

    // Read incrementally so bind-before-[DONE] ordering is observable on the wire.
    const reader = turn1.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawDone = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (!sawDone && buf.includes("data: [DONE]")) {
        sawDone = true;
        timeline.push("client:saw-DONE");
      }
    }
    expect(sawDone).toBe(true);

    const parsed1 = parseSseText(buf);
    expect(parsed1.reasoning).toContain("inspecting natively");
    expect(parsed1.toolCalls).toHaveLength(2);
    expect(parsed1.toolCalls[0]).toMatchObject({ id: "call_alpha" });
    expect(JSON.parse(parsed1.toolCalls[0].function.arguments)).toEqual({ path: "中文-测试.txt", limit: 42 });
    expect(JSON.parse(parsed1.toolCalls[1].function.arguments)).toEqual({ path: "out.txt", content: "héllo" });
    expect(parsed1.finishes).toContain("tool_calls");
    expect(parsed1.usage).toMatchObject({ prompt_tokens: 31, completion_tokens: 17, total_tokens: 48 });

    expect(chatCalls).toHaveLength(1);
    const call1 = chatCalls[0];
    expect(call1.native_tools).toBe(true);
    expect(call1.client_tools).toBeFalsy();
    expect(call1.continuation_tool_catalog).toBeFalsy();
    expect(toolNames(call1.tools)).toEqual(["read", "write"]);
    expect(call1.include_usage).toBe(true);

    bindDelayMs = 0;
    const turn2 = await invoke(gateway, {
      model: "mac-native/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [
        { role: "user", content: "Inspect and write files." },
        { role: "assistant", content: "", reasoning_content: "inspecting natively", tool_calls: parsed1.toolCalls },
        { role: "tool", tool_call_id: "call_alpha", name: "read", content: "native-final-marker-alpha" },
        { role: "tool", tool_call_id: "call_beta", name: "write", content: "native-final-marker-beta" },
      ],
    });
    expect(turn2.status).toBe(200);
    const text2 = await turn2.text();
    const parsed2 = parseSseText(text2);
    expect(parsed2.content).toContain("Final native answer.");
    expect(parsed2.finishes).toContain("stop");

    expect(chatCalls).toHaveLength(2);
    const call2 = chatCalls[1];
    // Prefix Trie resolved the exact parked batch; JS sends tool_results with zero full-history replay.
    expect(call2.parked_turn_id).toBe("chatcmpl-native-turn1");
    expect(call2.native_tools).toBe(true);
    expect(call2.tool_results).toEqual([
      { call_id: "call_alpha", content: "native-final-marker-alpha" },
      { call_id: "call_beta", content: "native-final-marker-beta" },
    ]);
    expect(call2.prompt).toBe("");
  });

  test("4a. gemini-native and gemini-remote coexist in one gateway and route to native/xml respectively", async () => {
    workerMode = "native-ok";
    chatCalls = [];
    const registered = gateway.registry.getAll("chat");
    expect(registered.some((m) => m.provider === "mac-native" && m.id === "gemini-4-neon")).toBe(true);
    expect(registered.some((m) => m.provider === "mac-xml" && m.id === "gemini-4-neon")).toBe(true);

    const xmlRes = await invoke(gateway, {
      model: "mac-xml/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [{ role: "user", content: "XML path check." }],
    });
    expect(xmlRes.status).toBe(200);
    const xmlText = await xmlRes.text();
    expect(xmlText).toContain("XML mode plain answer.");
    const xmlCall = chatCalls.at(-1);
    expect(xmlCall.client_tools).toBe(true);
    expect(xmlCall.native_tools).toBeFalsy();

    chatCalls = [];
    const nativeRes = await invoke(gateway, {
      model: "mac-native/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [{ role: "user", content: "Native path check." }],
    });
    expect(nativeRes.status).toBe(200);
    const nativeText = await nativeRes.text();
    expect(nativeText).toContain("call_alpha");
    const nativeCall = chatCalls.at(-1);
    expect(nativeCall.native_tools).toBe(true);
    expect(nativeCall.client_tools).toBeFalsy();
  });

  test("4b. overlong tool_call IDs are restored to their original values before reaching the worker", async () => {
    workerMode = "native-ok";
    chatCalls = [];
    const longAlpha = `call_${"a".repeat(50)}`;
    const longBeta = `call_${"b".repeat(50)}`;
    const res = await invoke(gateway, {
      model: "mac-native/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [
        { role: "user", content: "Inspect and write files." },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: longAlpha, type: "function", function: { name: "read", arguments: ARGS_READ } },
            { id: longBeta, type: "function", function: { name: "write", arguments: ARGS_WRITE } },
          ],
        },
        { role: "tool", tool_call_id: longAlpha, name: "read", content: "native-final-marker-alpha" },
        { role: "tool", tool_call_id: longBeta, name: "write", content: "native-final-marker-beta" },
      ],
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(chatCalls.length).toBeGreaterThan(0);
    const wire = JSON.stringify(chatCalls.at(-1).prompt ?? "");
    expect(wire).toContain(longAlpha);
    expect(wire).toContain(longBeta);
    expect(wire).not.toContain(shortToolId(longAlpha));
    expect(wire).not.toContain(shortToolId(longBeta));
  });

  test("5. non-streaming native roundtrip uses decode framing without xml dialect and preserves tool_calls + usage", async () => {
    workerMode = "native-ok";
    chatCalls = [];
    bindCalls = [];
    const req = {
      model: "mac-native/gemini-4-neon",
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [{ role: "user", content: "Inspect and write files." }],
    };
    const res = await invoke(gateway, req);
    expect(res.status).toBe(200);
    const { metadata, decoded } = await decodeFramedResponse(res, req);
    expect(parseRecipe(metadata.recipe).compat.inbandToolDialect).toBeUndefined();
    expect(metadata.isStreaming).toBe(false);

    const call = chatCalls.at(-1);
    expect(call.native_tools).toBe(true);
    expect(call.client_tools).toBeFalsy();
    expect(call.include_usage).toBe(true);
    expect(toolNames(call.tools)).toEqual(["read", "write"]);

    const json = await decoded.json();
    expect(json.choices[0].finish_reason).toBe("tool_calls");
    expect(json.choices[0].message.tool_calls).toHaveLength(2);
    expect(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments)).toEqual({ path: "中文-测试.txt", limit: 42 });
    expect(JSON.parse(json.choices[0].message.tool_calls[1].function.arguments)).toEqual({ path: "out.txt", content: "héllo" });
    expect(json.usage).toMatchObject({ prompt_tokens: 31, completion_tokens: 17, total_tokens: 48 });
  });

  test("6a. truncated native tool_calls stream fails closed and never binds a session", async () => {
    workerMode = "native-truncated";
    bindCalls = [];
    const res = await invoke(gateway, {
      model: "mac-native/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages: [{ role: "user", content: "Inspect and write files." }],
    });
    if (res.ok) {
      await expect(res.text()).rejects.toThrow(/terminal|ended without|failed/i);
    } else {
      expect(res.status).toBe(502);
      await res.arrayBuffer();
    }
    expect(bindCalls.some((b) => b.turnId === "chatcmpl-native-truncated")).toBe(false);
    expect(chatCalls.at(-1).prompt).toContain("Inspect and write files.");
    workerMode = "native-ok";
  });

  test("6b. xml mode still rejects worker-native tool_calls with 502 (isolation)", async () => {
    const res = await invoke(xmlGateway, {
      model: "mac-xml/gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "native tool check" }],
    });
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).not.toContain("call_illegal");
  });

  test("4c. oversized mac-native prompt uses bounded prefix_chunks and keeps final prompt tail intact", async () => {
    workerMode = "native-ok";
    chatCalls = [];
    const messages = [{ role: "user", content: "Initial context" }];
    for (let i = 0; i < 120; i += 1) {
      messages.push(
        { role: "assistant", content: `step ${i}`, tool_calls: [{ id: `c_${i}`, type: "function", function: { name: "read", arguments: ARGS_READ } }] },
        { role: "tool", tool_call_id: `c_${i}`, name: "read", content: "Z".repeat(6500) },
      );
    }
    messages.push({ role: "user", content: "TAIL_MARKER_4C" });

    const res = await invoke(gateway, {
      model: "mac-native/gemini-4-neon",
      stream: true,
      tools: SAMPLE_TOOLS,
      messages,
    });
    expect(res.status).toBe(200);
    await res.text();
    const call = chatCalls.at(-1);
    expect(Array.isArray(call.prefix_chunks)).toBe(true);
    expect(call.prefix_chunks.length).toBeGreaterThan(0);
    for (const chunk of call.prefix_chunks) {
      expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(300_000);
    }
    expect(call.prompt).toContain("TAIL_MARKER_4C");
    expect(Buffer.byteLength(call.prompt, "utf8")).toBeLessThanOrEqual(600_000);
  });
});


describe("session-driver prefix-tree regressions (5.1.0)", () => {
  test("1. empty rcid continuation advances HEAD and matches on next turn", () => {
    const driver = createChannelSessionDriver();
    const scope = "acct-empty-rcid";
    const messages1 = [{ role: "user", content: "Hello empty rcid" }];
    driver.commitTurn({
      sessionScope: scope,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: messages1,
      assistantText: "Reply without rcid",
      snapshot: { cid: "c_empty", rid: "r_1", rcid: "", context_tokens: 120 },
      native: true,
    });

    const plan = driver.planTurn({
      sessionScope: scope,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: [
        { role: "user", content: "Hello empty rcid" },
        { role: "assistant", content: "Reply without rcid" },
        { role: "user", content: "Followup turn" },
      ],
      native: true,
      continueSession: true,
    });
    expect(plan.action).toBe("continue");
    expect(plan.anchor).toMatchObject({ cid: "c_empty", rid: "r_1", rcid: "" });
    expect(plan.tailMessages).toEqual([{ role: "user", content: "Followup turn" }]);
  });

  test("2a. parkedTurnId falls back to (cid, rid, rcid) anchor on non-tool followup", () => {
    const driver = createChannelSessionDriver();
    const scope = "acct-parked-nontool";
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
    driver.commitTurn({
      sessionScope: scope,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: [{ role: "user", content: "Check file" }],
      assistantText: "",
      assistantToolCalls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
      snapshot: { cid: "c_park", rid: "r_park", rcid: "rc_park", parked_turn_id: "pt_1", context_tokens: 200 },
      native: true,
      tools,
    });

    const plan = driver.planTurn({
      sessionScope: scope,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: [
        { role: "user", content: "Check file" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "user", content: "Never mind, answer directly" },
      ],
      native: true,
      tools,
      continueSession: true,
    });
    expect(plan.action).not.toBe("fresh");
    expect(plan.action).not.toBe("parked_resume");
    expect(plan.anchor).toMatchObject({ cid: "c_park", rid: "r_park", rcid: "rc_park" });
  });

  test("2b. parkedTurnId 409 parked_gone retries saved (cid, rid, rcid) anchor before fresh", async () => {
    const driver = createChannelSessionDriver();
    const scope = { name: "acct-parked-409" };
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
    driver.commitTurn({
      sessionScope: scope.name,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: [{ role: "user", content: "Read config" }],
      assistantText: "",
      assistantToolCalls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
      snapshot: { cid: "c_409", rid: "r_409", rcid: "rc_409", parked_turn_id: "pt_gone", context_tokens: 250 },
      native: true,
      tools,
    });

    const seenPayloads = [];
    const currentWorker = {
      async chat(payload) {
        seenPayloads.push(payload);
        if (payload.parked_turn_id) {
          return new Response(JSON.stringify({ error: { code: "parked_gone", message: "gone" } }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        const sse = [
          'data: {"zproxy_session":{"cid":"c_409","rid":"r_410","rcid":"rc_410","context_tokens":300}}\n\n',
          'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"content":"Recovered via anchor"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    };

    const { reply } = await dispatchWorkerTurn({
      currentWorker,
      controller: new AbortController(),
      settings: { continueSession: true, sessionTtlMs: 60_000 },
      scope,
      model: { id: "gemini-4-neon" },
      prepared: {
        messages: [
          { role: "user", content: "Read config" },
          { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_1", name: "read", content: "ok" },
        ],
        tools,
        useXmlDecode: false,
      },
      account: { handle: "h1" },
      handleId: "h1",
      sessionDriver: driver,
      native: true,
    });

    expect(reply.status).toBe(200);
    const body = await reply.text();
    expect(body).toContain("Recovered via anchor");
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0].parked_turn_id).toBe("pt_gone");
    expect(seenPayloads[1].parked_turn_id).toBeUndefined();
    expect(seenPayloads[1].session_anchor).toMatchObject({ cid: "c_409", rid: "r_409", rcid: "rc_409" });
  });

  test("2c. parkedTurnId 409 session_stale retries saved (cid, rid, rcid) anchor with zero prefix_chunks before fresh", async () => {
    const driver = createChannelSessionDriver();
    const scope = { name: "acct-parked-stale-409" };
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
    driver.commitTurn({
      sessionScope: scope.name,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: [{ role: "user", content: "Read config" }],
      assistantText: "",
      assistantToolCalls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
      snapshot: { cid: "c_stale", rid: "r_stale", rcid: "rc_stale", parked_turn_id: "pt_stale", context_tokens: 250 },
      native: true,
      tools,
    });

    const seenPayloads = [];
    const currentWorker = {
      async chat(payload) {
        seenPayloads.push(payload);
        if (payload.parked_turn_id) {
          return new Response(
            JSON.stringify({ error: { code: "session_stale", message: "upstream ended without visible assistant content" } }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        const sse = [
          'data: {"zproxy_session":{"cid":"c_stale","rid":"r_stale2","rcid":"rc_stale2","context_tokens":310}}\n\n',
          'data: {"id":"cmpl-stale-1","choices":[{"index":0,"delta":{"content":"Recovered session_stale via anchor"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    };

    const { reply } = await dispatchWorkerTurn({
      currentWorker,
      controller: new AbortController(),
      settings: { continueSession: true, sessionTtlMs: 60_000 },
      scope,
      model: { id: "gemini-4-neon" },
      prepared: {
        messages: [
          { role: "user", content: "Read config" },
          { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_1", name: "read", content: "ok" },
        ],
        tools,
        useXmlDecode: false,
      },
      account: { handle: "h1" },
      handleId: "h1",
      sessionDriver: driver,
      native: true,
    });

    expect(reply.status).toBe(200);
    const body = await reply.text();
    expect(body).toContain("Recovered session_stale via anchor");
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0].parked_turn_id).toBe("pt_stale");
    expect(seenPayloads[1].parked_turn_id).toBeUndefined();
    expect(seenPayloads[1].session_anchor).toMatchObject({ cid: "c_stale", rid: "r_stale", rcid: "rc_stale" });
    expect(seenPayloads[1].prefix_chunks ?? []).toHaveLength(0);
  });

  test("2d. parkedTurnId 409 session_stale falls back to fresh replay when anchor retry also conflicts", async () => {
    const driver = createChannelSessionDriver();
    const scope = { name: "acct-parked-stale-double-409" };
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
    driver.commitTurn({
      sessionScope: scope.name,
      accountHandle: "h1",
      modelId: "gemini-4-neon",
      messages: [{ role: "user", content: "Read config" }],
      assistantText: "",
      assistantToolCalls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
      snapshot: { cid: "c_stale2", rid: "r_stale2", rcid: "rc_stale2", parked_turn_id: "pt_stale2", context_tokens: 250 },
      native: true,
      tools,
    });

    const seenPayloads = [];
    const currentWorker = {
      async chat(payload) {
        seenPayloads.push(payload);
        if (payload.parked_turn_id || payload.session_anchor) {
          return new Response(
            JSON.stringify({ error: { code: "session_stale", message: "stale" } }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        const sse = [
          'data: {"zproxy_session":{"cid":"c_fresh","rid":"r_fresh","rcid":"rc_fresh","context_tokens":320}}\n\n',
          'data: {"id":"cmpl-fresh-1","choices":[{"index":0,"delta":{"content":"Recovered via fresh"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    };

    const { reply } = await dispatchWorkerTurn({
      currentWorker,
      controller: new AbortController(),
      settings: { continueSession: true, sessionTtlMs: 60_000 },
      scope,
      model: { id: "gemini-4-neon" },
      prepared: {
        messages: [
          { role: "user", content: "Read config" },
          { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_1", name: "read", content: "ok" },
        ],
        tools,
        useXmlDecode: false,
      },
      account: { handle: "h1" },
      handleId: "h1",
      sessionDriver: driver,
      native: true,
    });

    expect(reply.status).toBe(200);
    const body = await reply.text();
    expect(body).toContain("Recovered via fresh");
    expect(seenPayloads).toHaveLength(3);
    expect(seenPayloads[0].parked_turn_id).toBe("pt_stale2");
    expect(seenPayloads[1].parked_turn_id).toBeUndefined();
    expect(seenPayloads[1].session_anchor).toMatchObject({ cid: "c_stale2", rid: "r_stale2", rcid: "rc_stale2" });
    expect(seenPayloads[2].parked_turn_id).toBeUndefined();
    expect(seenPayloads[2].session_anchor).toBeUndefined();
  });

  test("3. trailing action_card retry preserves attempt-0 streamed turnText in commitSession", async () => {
    const attempt0Sse = [
      'data: {"zproxy_session":{"cid":"c_card","rid":"r_card0","rcid":""}}\n\n',
      'data: {"id":"cmpl-card","choices":[{"index":0,"delta":{"content":"First half. "},"finish_reason":null}]}\n\n',
      'data: {"id":"cmpl-card","choices":[{"index":0,"delta":{"action_card":"approve"},"finish_reason":null}]}\n\n',
      'data: {"id":"cmpl-card","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const attempt1Sse = [
      'data: {"zproxy_session":{"cid":"c_card","rid":"r_card1","rcid":"rc_card1"}}\n\n',
      'data: {"id":"cmpl-card","choices":[{"index":0,"delta":{"content":"Second half."},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    let capturedText = "";
    let followUpSeen = null;
    const { response } = interceptSessionAndCards({
      response: new Response(attempt0Sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
      signal: new AbortController().signal,
      onCardFollowUp: async ({ snapshot, approvalText }) => {
        followUpSeen = { snapshot, approvalText };
        return new Response(attempt1Sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
      onSessionSnapshot: async (_snapshot, captured) => {
        capturedText = captured.text;
      },
    });

    await response.text();
    expect(followUpSeen).not.toBeNull();
    expect(followUpSeen.snapshot.cid).toBe("c_card");
    expect(followUpSeen.snapshot.rid).toBe("r_card0");
    expect(capturedText).toContain("First half. ");
    expect(capturedText).toContain("Second half.");
  });
});
