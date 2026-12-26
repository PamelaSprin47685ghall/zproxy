
import { describe, expect, test } from "bun:test";
import {
  buildWorkerChatPayload,
  createChannelSessionDriver,
  dispatchWorkerTurn,
  hashToolsCatalog,
  isToolSchemaEvictedSignal,
  TOOL_SCHEMA_EVICTED_MAGIC as MAGIC,
  TOOL_SCHEMA_EVICTED_OVERFLOW_MESSAGE as OVERFLOW,
} from "./features/gemini-common/session-driver.mjs";
import { prepareGeminiRemoteRequest, canonicalXmlAssistantReplies, guardDialectStream } from "./features/gemini-remote/request.mjs";
import { serializeRecipe } from "./contract.mjs";
import { decodeUpstream } from "./local-codec.mjs";

const TOOLS = [
  { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
];
const MODEL_ID = "gemini-4-neon";
const BT = String.fromCharCode(96);
const first = [{ role: "user", content: "read a.txt" }];
const follow = [
  ...first,
  { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }] },
  { role: "tool", tool_call_id: "call_1", content: "file body" },
];
const third = [...follow, { role: "assistant", content: "summary" }, { role: "user", content: "next" }];
const call1 = '<tool_call>\n{"name":"read","arguments":{"path":"a.txt"}}\n</tool_call>';

function prep(messages, tools = TOOLS) {
  return prepareGeminiRemoteRequest({ model: "mac-hermes/" + MODEL_ID, stream: true, tools, messages }, { provider: "mac-hermes" }, { toolMode: "hermes" });
}

function sseFrames(text, { chunk = 5, reasoning = "", session = { cid: "c1", rid: "r2", rcid: "rc2" } } = {}) {
  const frames = ['data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n'];
  if (reasoning) frames.push("data: " + JSON.stringify({ id: "x", choices: [{ index: 0, delta: { reasoning_content: reasoning } }] }) + "\n\n");
  for (let i = 0; i < text.length; i += chunk) {
    frames.push("data: " + JSON.stringify({ id: "x", choices: [{ index: 0, delta: { content: text.slice(i, i + chunk) } }] }) + "\n\n");
  }
  frames.push('data: {"id":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n');
  if (session) frames.push("data: " + JSON.stringify({ zproxy_session: session }) + "\n\n");
  frames.push("data: [DONE]\n\n");
  return frames;
}
function sseResponse(frames, pieceSize = 0) {
  const enc = new TextEncoder();
  const all = frames.join("");
  const pieces = [];
  if (pieceSize > 0) for (let i = 0; i < all.length; i += pieceSize) pieces.push(all.slice(i, i + pieceSize));
  else pieces.push(...frames);
  return new Response(new ReadableStream({ start(c) { for (const p of pieces) c.enqueue(enc.encode(p)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function runTurn(driver, prepared, frames, pieceSize = 0) {
  const seen = [];
  const worker = { async chat(payload) { seen.push(payload); return sseResponse(frames, pieceSize); } };
  const { reply, plan } = await dispatchWorkerTurn({
    currentWorker: worker,
    controller: new AbortController(),
    settings: { continueSession: true, sessionTtlMs: 600_000 },
    scope: { name: "s" },
    model: { id: MODEL_ID },
    modelAlias: MODEL_ID,
    prepared,
    account: { handle: "h" },
    handleId: "h",
    sessionDriver: driver,
    native: false,
    xmlSuffixHeader: true,
    canonicalVariantFn: (text) => canonicalXmlAssistantReplies(text, MODEL_ID, prepared.activeTools ?? [], prepared.allTools ?? prepared.activeTools ?? [], "hermes"),
    guardStream: (res) => guardDialectStream(res),
  });
  return { text: await reply.text(), plan, seen };
}

function joinedContent(wire) {
  let out = "";
  for (const line of wire.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (!d || d === "[DONE]") continue;
    out += JSON.parse(d).choices?.[0]?.delta?.content ?? "";
  }
  return out;
}

async function decodeReply(wire, stream) {
  const recipe = serializeRecipe({ api: "openai-completions", provider: "mac-hermes", id: "gemini-auto", reasoning: false, input: ["text"], compat: { streamMarkupHealingPattern: null, inbandToolDialect: "hermes" } });
  const request = { model: "alias", stream, messages: [{ role: "user", content: "hi" }], tools: TOOLS };
  const res = await decodeUpstream({ path: "/v1/chat/completions", request, recipe, body: new Response(wire).body, headers: [["content-type", "text/event-stream"]] });
  return { status: res.status, body: await res.text() };
}

describe("evicted tool schema magic string instruction", () => {
  test("continue with tools carries the instruction; fresh and no-tool turns do not", () => {
    const driver = createChannelSessionDriver({ channel: "mac" });
    const build = (prepared) => buildWorkerChatPayload({ account: { handle: "h" }, modelId: MODEL_ID, prepared, settings: { continueSession: true, sessionTtlMs: 600_000 }, sessionScope: "s", accountHandle: "h", sessionDriver: driver, xmlSuffixHeader: true });
    const p1 = prep(first);
    const b1 = build(p1);
    expect(b1.plan.action).toBe("fresh");
    expect(b1.payload.prompt).not.toContain(MAGIC);
    driver.commitTurn({ sessionScope: "s", accountHandle: "h", modelId: MODEL_ID, messages: p1.messages, assistantText: call1, canonicalVariantTexts: canonicalXmlAssistantReplies(call1, MODEL_ID, p1.activeTools ?? [], p1.allTools ?? [], "hermes"), snapshot: { cid: "c1", rid: "r1", rcid: "rc1" }, native: false, tools: p1.tools ?? [], catalogHash: hashToolsCatalog(p1.activeTools ?? []), ttlMs: 600_000 });
    const b2 = build(prep(follow));
    expect(b2.plan.action).toBe("continue");
    expect(b2.payload.prompt).toContain(MAGIC);
    expect(b2.payload.prompt).toContain("output only " + MAGIC + " and nothing else");
    expect(b2.payload.prompt).not.toContain(prep(follow).xmlToolPrompt);
    expect(MAGIC.toLowerCase()).not.toContain("o" + "mp");
    const n1 = prep(first, []);
    expect(build(n1).payload.prompt ?? "").not.toContain(MAGIC);
  });
});

describe("evicted tool schema signal detection", () => {
  test("matches standalone magic string variants", () => {
    for (const t of [MAGIC, "\n" + MAGIC + "\n", BT + MAGIC + BT, BT.repeat(4) + "\n" + MAGIC + "\n" + BT.repeat(4), '"' + MAGIC + '"', "I cannot see the tool schema. " + MAGIC]) {
      expect(isToolSchemaEvictedSignal(t)).toBe(true);
    }
  });
  test("does not match tool calls, long dumps, or embedded identifiers", () => {
    expect(isToolSchemaEvictedSignal(MAGIC, { toolCalls: 1 })).toBe(false);
    expect(isToolSchemaEvictedSignal(call1 + MAGIC)).toBe(false);
    expect(isToolSchemaEvictedSignal("x" + MAGIC)).toBe(false);
    expect(isToolSchemaEvictedSignal(MAGIC + " and then a long explanation. ".repeat(30))).toBe(false);
    expect(isToolSchemaEvictedSignal("ordinary answer")).toBe(false);
  });
});

describe("evicted tool schema signal on continue turns", () => {
  for (const [label, text, piece] of [
    ["plain", MAGIC, 0],
    ["split across SSE byte chunks", "\n" + MAGIC + "\n", 3],
    ["backtick wrapped", BT.repeat(4) + "\n" + MAGIC + "\n" + BT.repeat(4), 0],
  ]) {
    test("continue reply (" + label + ") becomes context overflow, is not leaked, and invalidates the anchor", async () => {
      const driver = createChannelSessionDriver({ channel: "mac" });
      const r1 = await runTurn(driver, prep(first), sseFrames(call1, { session: { cid: "c1", rid: "r1", rcid: "rc1" } }));
      expect(r1.plan.action).toBe("fresh");
      const r2 = await runTurn(driver, prep(follow), sseFrames(text, { chunk: 4, reasoning: "thinking about tools" }), piece);
      expect(r2.plan.action).toBe("continue");
      expect(r2.seen[0].prompt).toContain(MAGIC);
      expect(r2.text).not.toContain(MAGIC);
      expect(r2.text).toContain("context_length_exceeded");
      expect(r2.text).toContain(OVERFLOW.slice(0, 40));
      for (const stream of [false, true]) {
        const d = await decodeReply(r2.text, stream);
        if (stream) {
          expect(d.body).toContain('"error"');
          expect(d.body).toContain("maximum context length is 472000 tokens");
          expect(d.body).not.toContain(MAGIC);
        } else {
          expect(d.status).toBe(400);
          const j = JSON.parse(d.body);
          expect(j.error.code).toBe("context_length_exceeded");
          expect(j.error.message).toMatch(/maximum context length is \d+ tokens/);
        }
      }
      const b3 = buildWorkerChatPayload({ account: { handle: "h" }, modelId: MODEL_ID, prepared: prep(follow), settings: { continueSession: true, sessionTtlMs: 600_000 }, sessionScope: "s", accountHandle: "h", sessionDriver: driver, xmlSuffixHeader: true });
      expect(b3.plan.action).toBe("fresh");
      expect(b3.payload.session_anchor).toBeUndefined();
    });
  }

  test("normal continue tool call is untouched and keeps the anchor", async () => {
    const driver = createChannelSessionDriver({ channel: "mac" });
    await runTurn(driver, prep(first), sseFrames(call1, { session: { cid: "c1", rid: "r1", rcid: "rc1" } }));
    const r2 = await runTurn(driver, prep(follow), sseFrames(call1, { session: { cid: "c1", rid: "r2", rcid: "rc2" } }));
    expect(r2.plan.action).toBe("continue");
    expect(joinedContent(r2.text)).toContain("tool_call");
    expect(r2.text).not.toContain("context_length_exceeded");
    const d = await decodeReply(r2.text, false);
    expect(d.status).toBe(200);
    expect(JSON.parse(d.body).choices[0].finish_reason).toBe("tool_calls");
  });

  test("tool call whose arguments mention the magic string does not trigger", async () => {
    const driver = createChannelSessionDriver({ channel: "mac" });
    await runTurn(driver, prep(first), sseFrames(call1, { session: { cid: "c1", rid: "r1", rcid: "rc1" } }));
    const callMagic = '<tool_call>\n{"name":"read","arguments":{"path":"' + MAGIC + '.txt"}}\n</tool_call>';
    const r2 = await runTurn(driver, prep(follow), sseFrames(callMagic));
    expect(joinedContent(r2.text)).toContain(MAGIC);
    expect(r2.text).not.toContain("context_length_exceeded");
    const d = await decodeReply(r2.text, false);
    expect(JSON.parse(d.body).choices[0].finish_reason).toBe("tool_calls");
  });

  test("long prose mentioning the magic string passes through", async () => {
    const driver = createChannelSessionDriver({ channel: "mac" });
    await runTurn(driver, prep(first), sseFrames(call1, { session: { cid: "c1", rid: "r1", rcid: "rc1" } }));
    const prose = "The constant " + MAGIC + " is documented here. " + "More explanation follows. ".repeat(30);
    const r2 = await runTurn(driver, prep(follow), sseFrames(prose));
    expect(joinedContent(r2.text)).toContain("More explanation follows.");
    expect(r2.text).not.toContain("context_length_exceeded");
  });

  test("fresh turn printing the magic string is not converted", async () => {
    const driver = createChannelSessionDriver({ channel: "mac" });
    const r1 = await runTurn(driver, prep(first), sseFrames(MAGIC));
    expect(r1.plan.action).toBe("fresh");
    expect(joinedContent(r1.text)).toContain(MAGIC);
    expect(r1.text).not.toContain("context_length_exceeded");
  });
});
