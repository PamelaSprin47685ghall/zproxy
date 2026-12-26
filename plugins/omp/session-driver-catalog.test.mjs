import { describe, expect, test } from "bun:test";
import { buildWorkerChatPayload, createChannelSessionDriver, hashToolsCatalog } from "./features/gemini-common/session-driver.mjs";
import { prepareGeminiRemoteRequest, canonicalXmlAssistantReplies } from "./features/gemini-remote/request.mjs";

// BOT-71: the in-band tool catalog must be sent once per upstream conversation.
// Re-appending it on every continue inflated prompt/cached token usage by the
// catalog size each turn and tripped OMP compaction far below the real context.
const TOOLS = [
  { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
];
const TOOLS_CHANGED = [
  ...TOOLS,
  { type: "function", function: { name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } } },
];
const MODEL_ID = "gemini-4-neon";

function setup(dialect) {
  const provider = dialect === "hermes" ? "mac-hermes" : "mac-xml";
  const prep = (messages, tools = TOOLS) =>
    prepareGeminiRemoteRequest({ model: provider + "/" + MODEL_ID, stream: true, tools, messages }, { provider }, { toolMode: dialect });
  const driver = createChannelSessionDriver({ channel: "mac" });
  const build = (prepared, extra = {}) =>
    buildWorkerChatPayload({
      account: { handle: "h" },
      modelId: MODEL_ID,
      prepared,
      settings: { continueSession: true, sessionTtlMs: 600_000 },
      sessionScope: "s",
      accountHandle: "h",
      sessionDriver: driver,
      xmlSuffixHeader: true,
      ...extra,
    });
  return { prep, driver, build };
}

const firstMessages = [{ role: "user", content: "read a.txt" }];
const followMessages = [
  ...firstMessages,
  { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }] },
  { role: "tool", tool_call_id: "call_1", content: "file body" },
];

function assistantReply(dialect) {
  return dialect === "hermes"
    ? '<tool_call>\n{"name":"read","arguments":{"path":"a.txt"}}\n</tool_call>'
    : '<invoke name="read">\n<parameter name="path">a.txt</parameter>\n</invoke>';
}

function commitFirst(driver, p1, dialect) {
  const assistant = assistantReply(dialect);
  const variants = canonicalXmlAssistantReplies(assistant, MODEL_ID, p1.activeTools ?? [], p1.allTools ?? p1.activeTools ?? [], dialect);
  driver.commitTurn({
    sessionScope: "s",
    accountHandle: "h",
    modelId: MODEL_ID,
    messages: p1.messages,
    assistantText: assistant,
    canonicalVariantTexts: variants,
    snapshot: { cid: "c1", rid: "r1", rcid: "rc1", context_tokens: 12000 },
    native: false,
    tools: p1.tools ?? [],
    catalogHash: hashToolsCatalog(p1.activeTools ?? []),
    ttlMs: 600_000,
  });
}

for (const dialect of ["hermes", "xml"]) {
  describe("tool catalog injection on continue (" + dialect + ")", () => {
    test("fresh sends the catalog; continue with unchanged catalog does not re-send it", () => {
      const { prep, driver, build } = setup(dialect);
      const p1 = prep(firstMessages);
      const b1 = build(p1);
      expect(b1.plan.action).toBe("fresh");
      expect(p1.xmlToolPrompt.length).toBeGreaterThan(0);
      expect(b1.payload.prompt).toContain(p1.xmlToolPrompt);

      commitFirst(driver, p1, dialect);

      const p2 = prep(followMessages);
      const b2 = build(p2);
      expect(b2.plan.action).toBe("continue");
      expect(b2.payload.session_anchor?.cid).toBe("c1");
      expect(b2.payload.prompt).not.toContain(p2.xmlToolPrompt);
      expect(b2.payload.prompt).not.toContain("<tools>");
      // The continuation reminder and the new tool result are still present.
      expect(b2.payload.prompt).toContain("continuing an active session");
      expect(b2.payload.prompt).toContain("file body");
      for (const chunk of b2.payload.prefix_chunks ?? []) expect(chunk).not.toContain(p2.xmlToolPrompt);
    });

    test("changed catalog falls back to fresh and re-sends the new catalog", () => {
      const { prep, driver, build } = setup(dialect);
      commitFirst(driver, prep(firstMessages), dialect);
      const p2 = prep(followMessages, TOOLS_CHANGED);
      const b2 = build(p2);
      expect(b2.plan.action).toBe("fresh");
      expect(b2.payload.session_anchor).toBeUndefined();
      expect(b2.payload.prompt).toContain(p2.xmlToolPrompt);
      expect(b2.payload.prompt).toContain("bash");
    });
  });
}
