// Unit tests for the first-principles Prefix Trie cache (`lib/prefix-trie.mjs`)
// and the Pug-like multi-turn prompt compressor (`lib/pug-replay.mjs`).

import { describe, expect, test } from "bun:test";
import { createPrefixTrieCache } from "./lib/prefix-trie.mjs";
import {
  PUG_REPLAY_SEMANTIC_NOTE,
  planPugWorkerPrompt,
  renderPugMessages,
} from "./lib/pug-replay.mjs";
import {
  buildWorkerChatPayload,
  buildXmlToolControlSuffix,
  buildMessageEdgePath,
  createChannelSessionDriver,
  fingerprintWorkerMessage,
  hashToolsCatalog,
  interceptSessionAndCards,
} from "./features/gemini-common/session-driver.mjs";
import { prepareGeminiRemoteRequest } from "./features/gemini-remote/request.mjs";
import {
  prepareGeminiWebRequest,
  sanitizeWebSystemText,
  sanitizeWebUserText,
} from "./features/gemini-web/request.mjs";
import { GEMINI_REMOTE_PROVIDER } from "./gemini-remote-auth.mjs";
import { GEMINI_WEB_PROVIDER } from "./gemini-web-auth.mjs";
import { GEMINI_REMOTE_INLINE_LIMITS as REMOTE_INLINE_LIMITS } from "./lib/replay-chunker.mjs";

describe("Prefix Trie Cache (lib/prefix-trie.mjs)", () => {
  test("query returns deepest live ancestor and distinguishes continue / fork / fresh", () => {
    const trie = createPrefixTrieCache({ maxNodes: 64, defaultTtlMs: 60_000, now: () => 1000 });
    const scope = "acct:scope";
    trie.insert(scope, ["a", "b"], { id: "n1" }, { conversationId: "conv-1", cursorId: "rc-1", advanceHead: true });

    // Exact clean HEAD -> continue.
    let hit = trie.query(scope, ["a", "b", "c"]);
    expect(hit.action).toBe("continue");
    expect(hit.anchorIndex).toBe(1);
    expect(hit.payload).toEqual({ id: "n1" });

    // Dirty HEAD -> fork.
    trie.markHeadDirty("conv-1");
    hit = trie.query(scope, ["a", "b", "c"]);
    expect(hit.action).toBe("fork");

    // Advancing HEAD makes an older ancestor node a fork point.
    trie.markHeadClean("conv-1", "rc-1");
    trie.insert(scope, ["a", "b", "c"], { id: "n2" }, { conversationId: "conv-1", cursorId: "rc-2", advanceHead: true });
    const oldBranch = trie.query(scope, ["a", "b", "x"]);
    expect(oldBranch.action).toBe("fork");
    expect(oldBranch.payload).toEqual({ id: "n1" });
    const newBranch = trie.query(scope, ["a", "b", "c", "d"]);
    expect(newBranch.action).toBe("continue");
    expect(newBranch.payload).toEqual({ id: "n2" });

    // Unknown prefix -> fresh.
    expect(trie.query(scope, ["z"]).action).toBe("fresh");
  });

  test("alias paths share one payload slot with zero payload duplication and prune cleanly", () => {
    const trie = createPrefixTrieCache({ maxNodes: 8, now: () => 1000 });
    const scope = "s";
    trie.insert(scope, ["a", "b"], { id: "shared" }, {
      conversationId: "c1",
      cursorId: "r1",
      aliasPaths: [["a", "alt1"], ["a", "alt2"]],
    });
    expect(trie.size()).toBe(1);
    expect(trie.query(scope, ["a", "alt1"]).payload).toEqual({ id: "shared" });
    expect(trie.query(scope, ["a", "alt2"]).payload).toEqual({ id: "shared" });
    expect(trie.query(scope, ["a", "alt1"]).anchorIndex).toBe(1);

    // Deleting the node removes shared aliases and prunes empty branches.
    const node = trie.query(scope, ["a", "b"]).node;
    trie.deleteNode(node);
    expect(trie.size()).toBe(0);
    expect(trie.query(scope, ["a", "alt1"]).action).toBe("fresh");
    expect(trie.query(scope, ["a", "b"]).action).toBe("fresh");
  });

  test("O(1) LRU evicts least recently used and TTL expires stale entries", () => {
    let now = 1000;
    const trie = createPrefixTrieCache({ maxNodes: 2, defaultTtlMs: 100, now: () => now });
    const scope = "s";
    trie.insert(scope, ["k1"], { id: 1 }, { ttlMs: 100 });
    trie.insert(scope, ["k2"], { id: 2 }, { ttlMs: 100 });
    // Touch k1 so k2 becomes LRU.
    expect(trie.query(scope, ["k1"]).payload).toEqual({ id: 1 });
    trie.insert(scope, ["k3"], { id: 3 }, { ttlMs: 100 });
    expect(trie.size()).toBe(2);
    expect(trie.query(scope, ["k2"]).action).toBe("fresh");
    expect(trie.query(scope, ["k1"]).payload).toEqual({ id: 1 });
    expect(trie.query(scope, ["k3"]).payload).toEqual({ id: 3 });

    // TTL expiry.
    now += 200;
    expect(trie.query(scope, ["k1"]).action).toBe("fresh");
    expect(trie.query(scope, ["k3"]).action).toBe("fresh");
    expect(trie.size()).toBe(0);
    expect(trie.scopeCount()).toBe(0);
  });

  test("predicate filters payload-bearing ancestors and deleteConversation drops all nodes", () => {
    const trie = createPrefixTrieCache({ now: () => 1000 });
    trie.insert("s", ["a"], { id: "a", ok: false }, { conversationId: "c" });
    trie.insert("s", ["a", "b"], { id: "b", ok: true }, { conversationId: "c" });
    const hit = trie.query("s", ["a", "b", "c"], { predicate: (p) => p.ok === true });
    expect(hit.payload).toEqual({ id: "b", ok: true });
    expect(hit.anchorIndex).toBe(1);
    expect(trie.query("s", ["a", "b", "c"], { maxDepth: 1, predicate: (p) => p.ok === true }).action).toBe("fresh");
    trie.deleteConversation("c");
    expect(trie.size()).toBe(0);
  });
});

describe("Message fingerprints (features/gemini-common/session-driver.mjs)", () => {
  test("skips empty assistant turns, normalizes developer->system, and preserves tool_calls/images", () => {
    const msgs = [
      { role: "developer", content: "sys" },
      { role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } }] },
      { role: "assistant", content: "" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{\"b\":2,\"a\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ];
    const { keys, origIndices } = buildMessageEdgePath(msgs, { native: true });
    expect(keys).toHaveLength(4);
    expect(origIndices).toEqual([0, 1, 3, 4]);
    // Canonical argument key order means equivalent JSON produces identical fingerprints.
    const a = fingerprintWorkerMessage({ role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{\"a\":1,\"b\":2}" } }] }, { native: true });
    const b = fingerprintWorkerMessage(msgs[3], { native: true });
    expect(a).toBe(b);
    expect(a).not.toBeNull();
  });
});

describe("Pug-like multi-turn compressor (lib/pug-replay.mjs)", () => {
  test("renders tool calls, block args, malformed JSON fallback, and semantic note", () => {
    const messages = [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "read a.txt" },
      {
        role: "assistant",
        content: "Checking",
        tool_calls: [
          { id: "c1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "a.txt", note: "x".repeat(80) }) } },
          { id: "c2", type: "function", function: { name: "bash", arguments: "{not-json" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", name: "read", content: "line1\nline2" },
    ];
    const rendered = renderPugMessages(messages, { includeHeader: true, includeFooter: true });
    expect(rendered).toContain("messages");
    expect(rendered).toContain("  system");
    expect(rendered).toContain("    | Be helpful.");
    expect(rendered).toContain('call.read#c1(path="a.txt")');
    expect(rendered).toContain("note");
    expect(rendered).toContain(`| ${"x".repeat(80)}`);
    expect(rendered).toContain("call.bash#c2");
    expect(rendered).toContain("arguments.raw");
    expect(rendered).toContain("| {not-json");
    expect(rendered).toContain("tool.read#c1");
    expect(rendered).toContain("| line1");
    expect(rendered).toContain("| line2");
    expect(rendered.endsWith(PUG_REPLAY_SEMANTIC_NOTE)).toBe(true);
    expect(rendered).not.toContain("<|im_start|>");
    expect(rendered).not.toContain("<conversation-checkpoint>");
  });

  test("planPugWorkerPrompt keeps single-turn plain, compresses multi-turn, chunks deterministically, and extracts images", () => {
    const single = [{ role: "system", content: "sys" }, { role: "user", content: "hello" }];
    const p1 = planPugWorkerPrompt(single);
    expect(p1.multiTurn).toBe(false);
    expect(p1.finalPrompt).toBe("sys\n\nhello");
    expect(p1.finalPrompt).not.toContain("messages");

    const multi = [
      { role: "user", content: "turn1" },
      { role: "assistant", content: "ans1" },
      { role: "user", content: "turn2" },
    ];
    const p2 = planPugWorkerPrompt(multi);
    expect(p2.multiTurn).toBe(true);
    expect(p2.finalPrompt).toContain("messages");
    expect(p2.finalPrompt).toContain("| turn1");
    expect(p2.finalPrompt).toContain(PUG_REPLAY_SEMANTIC_NOTE);
    // Trailing current-turn user message stays plain text AFTER the semantic note (not inside Pug `| `).
    expect(p2.finalPrompt.endsWith(`${PUG_REPLAY_SEMANTIC_NOTE}\n\nturn2`)).toBe(true);
    expect(p2.finalPrompt).not.toContain("| turn2");
    expect(p2.finalPrompt).toContain("Do not reply in this Pug format");

    const huge = "L".repeat(1200);
    const hugeMulti = [
      { role: "user", content: "turn1" + huge },
      { role: "assistant", content: "ans1" + huge },
      { role: "user", content: "turn2" },
    ];
    const chunks = planPugWorkerPrompt(hugeMulti, { safeLimit: 600, chunkBudget: 500 });
    expect(chunks.prefixChunks.length).toBeGreaterThan(0);
    expect(chunks.prefixChunks.join("")).toContain("messages");
    expect(chunks.finalPrompt).toContain(PUG_REPLAY_SEMANTIC_NOTE);
    expect(chunks.prefixChunks.every((c) => !c.includes("1/") && !c.includes("2/"))).toBe(true);

    const withImg = [{
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
      ],
    }];
    const pImg = planPugWorkerPrompt(withImg);
    expect(pImg.images).toEqual(["data:image/png;base64,aGVsbG8="]);
    expect(pImg.finalPrompt).toContain("[Image]");
    expect(pImg.finalPrompt).not.toContain("base64,aGVsbG8=");
    expect(huge.length).toBeGreaterThan(1000);
  });

  test("interceptSessionAndCards rewrites upstream bare model name to requested modelAlias and strips zproxy_session", async () => {
    const wire = [
      `data: ${JSON.stringify({ id: "cmpl-1", model: "gemini-4-neon", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "cmpl-1", model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ id: "cmpl-1", zproxy_session: { cid: "c1", rid: "r1", rcid: "rc1" } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const raw = new Response(wire, { status: 200, headers: { "content-type": "text/event-stream" } });
    const { response } = interceptSessionAndCards({
      response: raw,
      modelAlias: "mac-native/gemini-4-neon",
    });
    const text = await response.text();
    expect(text).toContain('"model":"mac-native/gemini-4-neon"');
    expect(text).not.toContain('"model":"gemini-4-neon"');
    expect(text).not.toContain("zproxy_session");
    expect(text).toContain("data: [DONE]");
  });

  test("mac-native parked_resume preserves live session when user steer follows tool results", () => {
    const driver = createChannelSessionDriver();
    const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
    const baseMessages = [{ role: "user", content: "Inspect server" }];
    const assistantCall = {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }],
    };
    driver.commitTurn({
      sessionScope: "s-steer",
      accountHandle: "acc-1",
      modelId: "gemini-4-neon",
      messages: baseMessages,
      assistantText: "",
      assistantToolCalls: assistantCall.tool_calls,
      snapshot: { cid: "c_steer", parked_turn_id: "parked_1", context_tokens: 100 },
      native: true,
      tools,
    });

    const steerMsg = "<system-notice>\nUser interjection during work: priority.\n</system-notice>\nStop and switch to plan B";
    const plan = driver.planTurn({
      sessionScope: "s-steer",
      accountHandle: "acc-1",
      modelId: "gemini-4-neon",
      messages: [
        ...baseMessages,
        assistantCall,
        { role: "tool", tool_call_id: "call_1", content: '{"ok":true}' },
        { role: "user", content: steerMsg },
      ],
      native: true,
      tools,
    });
    expect(plan.action).toBe("parked_resume");
    expect(plan.parked?.turnId).toBe("parked_1");
    expect(plan.parked?.toolResults).toHaveLength(1);
    const parsed = JSON.parse(plan.parked.toolResults[0].content);
    expect(parsed.ok).toBe(true);
    expect(parsed.user_interjection).toContain("Stop and switch to plan B");

    // Steer with an inline image must fall back to fresh so the image can be uploaded.
    const planImg = driver.planTurn({
      sessionScope: "s-steer",
      accountHandle: "acc-1",
      modelId: "gemini-4-neon",
      messages: [
        ...baseMessages,
        assistantCall,
        { role: "tool", tool_call_id: "call_1", content: "ok" },
        { role: "user", content: [{ type: "text", text: "see this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
      ],
      native: true,
      tools,
    });
    expect(planImg.action).toBe("fresh");
  });

  test("mac-native parked_resume wraps a plain trailing user steer as NUL BOM Chinese steer hint without the injection banner", () => {
    const driver = createChannelSessionDriver();
    const tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
    const baseMessages = [{ role: "user", content: "Inspect server" }];
    const assistantCall = {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }],
    };
    const commit = (scope) => driver.commitTurn({
      sessionScope: scope,
      accountHandle: "acc-1",
      modelId: "gemini-4-neon",
      messages: baseMessages,
      assistantText: "",
      assistantToolCalls: assistantCall.tool_calls,
      snapshot: { cid: "c_" + scope, parked_turn_id: "parked_" + scope, context_tokens: 100 },
      native: true,
      tools,
    });
    const steerText = "# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。";
    const expectedBlock = "\u0000\ufeff# 作为友情提示，我们刚刚收到用户的最新指示: " + steerText;

    // Plain text tool result: block appended after a blank line.
    commit("s-steer-plain");
    const plain = driver.planTurn({
      sessionScope: "s-steer-plain",
      accountHandle: "acc-1",
      modelId: "gemini-4-neon",
      messages: [
        ...baseMessages,
        assistantCall,
        { role: "tool", tool_call_id: "call_1", content: "RELAX_COUNT_MISMATCH: it must contain exactly 20 entries" },
        { role: "user", content: steerText },
      ],
      native: true,
      tools,
    });
    expect(plain.action).toBe("parked_resume");
    const plainContent = plain.parked.toolResults[0].content;
    expect(plainContent).toBe("RELAX_COUNT_MISMATCH: it must contain exactly 20 entries\n\n" + expectedBlock);
    expect(plainContent.codePointAt(plainContent.indexOf("# 作为友情提示") - 2)).toBe(0);
    expect(plainContent.charCodeAt(plainContent.indexOf("# 作为友情提示") - 1)).toBe(0xfeff);
    expect(plainContent).not.toContain("USER INTERJECTION");
    expect(plainContent).not.toContain("HIGHEST PRIORITY");
    expect(plainContent).not.toContain("supersede conflicting prior plans");

    // JSON object tool result: block goes into user_interjection, NUL/BOM survive JSON.stringify.
    commit("s-steer-json");
    const jsonPlan = driver.planTurn({
      sessionScope: "s-steer-json",
      accountHandle: "acc-1",
      modelId: "gemini-4-neon",
      messages: [
        ...baseMessages,
        assistantCall,
        { role: "tool", tool_call_id: "call_1", content: '{"ok":true}' },
        { role: "user", content: steerText },
      ],
      native: true,
      tools,
    });
    expect(jsonPlan.action).toBe("parked_resume");
    const wire = JSON.stringify({ tool_results: jsonPlan.parked.toolResults });
    // JSON escapes NUL as \u0000 and keeps U+FEFF literal; Go json.Decode restores both bytes.
    expect(wire).toContain("\\\\u0000\ufeff# 作为友情提示，我们刚刚收到用户的最新指示: ");
    expect(wire).not.toContain("USER INTERJECTION");
    const parsed = JSON.parse(JSON.parse(wire).tool_results[0].content);
    expect(parsed.ok).toBe(true);
    expect(parsed.user_interjection).toBe(expectedBlock);
    expect(parsed.user_interjection).not.toContain("USER INTERJECTION");
  });

  test("planPugWorkerPrompt places controlSuffix BEFORE trailing user/steer so steer always has highest recency", () => {
    const ctrl = "[Client Tool Execution Reminder]\n<tools>bash</tools>";
    // Continuation turn: tool results + user steer
    const cont = planPugWorkerPrompt(
      [
        { role: "user", content: "Tool output: exit 0" },
        { role: "user", content: "Stop calling tools and answer now." },
      ],
      { controlSuffix: ctrl },
    );
    expect(cont.finalPrompt.indexOf(ctrl)).toBeGreaterThan(cont.finalPrompt.indexOf("Tool output: exit 0"));
    expect(cont.finalPrompt.endsWith("Stop calling tools and answer now.")).toBe(true);

    // Multi-turn replay with trailing steer
    const replay = planPugWorkerPrompt(
      [
        { role: "user", content: "turn1" },
        { role: "assistant", content: "ans1" },
        { role: "user", content: "Urgent steer instruction" },
      ],
      { controlSuffix: ctrl },
    );
    expect(replay.finalPrompt.indexOf(PUG_REPLAY_SEMANTIC_NOTE)).toBeLessThan(replay.finalPrompt.indexOf(ctrl));
    expect(replay.finalPrompt.endsWith("Urgent steer instruction")).toBe(true);
  });

  test("Gemini Remote prefix chunks stay below Robin Classic mid-stream stall threshold", async () => {
    const { GEMINI_REMOTE_INLINE_LIMITS } = await import("./lib/replay-chunker.mjs");
    expect(GEMINI_REMOTE_INLINE_LIMITS.inline_chunk_budget).toBeLessThanOrEqual(300_000);
    expect(GEMINI_REMOTE_INLINE_LIMITS.xml_inline_safe_limit).toBeLessThanOrEqual(400_000);
    const messages = [{ role: "user", content: "start" }];
    for (let i = 0; i < 120; i += 1) {
      messages.push(
        { role: "assistant", content: `working step ${i}`, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: `c${i}`, name: "read", content: "line ".repeat(1800) },
      );
    }
    const plan = planPugWorkerPrompt(messages, {
      safeLimit: GEMINI_REMOTE_INLINE_LIMITS.inline_safe_limit,
      chunkBudget: GEMINI_REMOTE_INLINE_LIMITS.inline_chunk_budget,
    });
    expect(plan.prefixChunks.length).toBeGreaterThan(0);
    for (const chunk of plan.prefixChunks) {
      expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(GEMINI_REMOTE_INLINE_LIMITS.inline_chunk_budget);
    }
  });
});

describe("PugWorkerPrompt bounded chunking (finalSuffix must spill, never emit oversized)", () => {
  const bytes = (s) => Buffer.byteLength(s, "utf8");
  // Must mirror the Go worker's prefixChunkHeader (chunk.go) byte-for-byte;
  // chunk_test.go asserts the same contract from the Go side.
  const PREFIX_HEADER =
    "[History context chunk — record silently without answering. Reply with a single ASCII period `.` and nothing else.]\n";
  const PREFIX_HEADER_BYTES = bytes(PREFIX_HEADER);
  const SAFE = 140_000;
  const BUDGET = 135_000;
  const CTRL = "[Client Tool Execution Reminder]\n<tools>bash</tools>";

  function hugeUserContent(targetBytes = 736 * 1024) {
    const line = "LINE000001 filler LIVE736-ALPHA padding text for bounded chunk acceptance.\n";
    let text = line.repeat(Math.ceil(targetBytes / line.length)).slice(0, targetBytes);
    if (!text.endsWith("\n")) text += "\n";
    return text + "Reply OK only.";
  }

  function baselineOf(messages, controlSuffix = "") {
    return planPugWorkerPrompt(messages, { safeLimit: 0, chunkBudget: 0, controlSuffix }).finalPrompt;
  }

  function concatOf(plan) {
    return plan.prefixChunks.join("") + plan.finalPrompt;
  }

  function assertBounded(plan, safeLimit, chunkBudget) {
    const prefixCap = Math.min(chunkBudget || safeLimit, safeLimit);
    expect(plan.prefixChunks.length).toBeGreaterThan(0);
    expect(plan.prefixChunks.length).toBeLessThanOrEqual(256);
    for (const chunk of plan.prefixChunks) {
      expect(typeof chunk).toBe("string");
      expect(chunk.length).toBeGreaterThan(0);
      expect(bytes(chunk)).toBeLessThanOrEqual(prefixCap - PREFIX_HEADER_BYTES);
      expect(bytes(PREFIX_HEADER + chunk)).toBeLessThanOrEqual(prefixCap);
    }
    expect(typeof plan.finalPrompt).toBe("string");
    expect(plan.finalPrompt.length).toBeGreaterThan(0);
    expect(bytes(plan.finalPrompt)).toBeLessThanOrEqual(safeLimit);
  }

  test("Gemini Remote inline limits stay at the bounded 140000/135000 contract (no gambling upward)", () => {
    expect(REMOTE_INLINE_LIMITS.inline_safe_limit).toBe(140_000);
    expect(REMOTE_INLINE_LIMITS.xml_inline_safe_limit).toBe(140_000);
    expect(REMOTE_INLINE_LIMITS.inline_chunk_budget).toBe(135_000);
  });

  test("single-turn 736KiB user with XML control suffix is fully bounded and lossless", () => {
    const messages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: hugeUserContent() },
    ];
    const plan = planPugWorkerPrompt(messages, { safeLimit: SAFE, chunkBudget: BUDGET, controlSuffix: CTRL });
    assertBounded(plan, SAFE, BUDGET);
    const rejoined = concatOf(plan);
    expect(rejoined).toBe(baselineOf(messages, CTRL));
    expect(plan.finalPrompt.endsWith("Reply OK only.")).toBe(true);
    expect(rejoined.indexOf(CTRL)).toBeGreaterThanOrEqual(0);
    expect(rejoined.indexOf(CTRL)).toBeLessThan(rejoined.lastIndexOf("Reply OK only."));
    expect(rejoined.indexOf("LIVE736-ALPHA")).toBeLessThan(rejoined.lastIndexOf("Reply OK only."));
  });

  test("single-turn 736KiB user without control suffix (native auto/none shape) stays bounded", () => {
    const messages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: hugeUserContent() },
    ];
    const plan = planPugWorkerPrompt(messages, { safeLimit: SAFE, chunkBudget: BUDGET });
    assertBounded(plan, SAFE, BUDGET);
    expect(concatOf(plan)).toBe(baselineOf(messages, ""));
    expect(plan.finalPrompt.endsWith("Reply OK only.")).toBe(true);
  });

  test("multi-turn huge trailing user is bounded, lossless, and keeps the instruction last", () => {
    const messages = [
      { role: "user", content: "turn1" },
      { role: "assistant", content: "ans1" },
      { role: "user", content: hugeUserContent() },
    ];
    const plan = planPugWorkerPrompt(messages, { safeLimit: SAFE, chunkBudget: BUDGET, controlSuffix: CTRL });
    assertBounded(plan, SAFE, BUDGET);
    const rejoined = concatOf(plan);
    expect(rejoined).toBe(baselineOf(messages, CTRL));
    expect(plan.finalPrompt.endsWith("Reply OK only.")).toBe(true);
    expect(rejoined).toContain(PUG_REPLAY_SEMANTIC_NOTE);
    expect(rejoined.indexOf(PUG_REPLAY_SEMANTIC_NOTE)).toBeLessThan(rejoined.lastIndexOf("Reply OK only."));
  });

  test("oversized controlSuffix alone is bounded and the user instruction stays last", () => {
    const ctrl = "[Client Tool Execution Reminder]\n" + "CTRLFILLER ".repeat(20_000);
    const messages = [{ role: "user", content: "Say OK only." }];
    const plan = planPugWorkerPrompt(messages, { safeLimit: SAFE, chunkBudget: BUDGET, controlSuffix: ctrl });
    assertBounded(plan, SAFE, BUDGET);
    expect(concatOf(plan)).toBe(baselineOf(messages, ctrl));
    expect(concatOf(plan)).toContain("CTRLFILLER");
    expect(plan.finalPrompt.endsWith("Say OK only.")).toBe(true);
  });

  test("small budget 600/500 bounds every emitted piece including suffix spill", () => {
    const multi = [
      { role: "user", content: "turn1 " + "H".repeat(3000) },
      { role: "assistant", content: "ans1 " + "H".repeat(3000) },
      { role: "user", content: "T".repeat(5000) + "\nReply OK only." },
    ];
    const plan = planPugWorkerPrompt(multi, { safeLimit: 600, chunkBudget: 500, controlSuffix: CTRL });
    assertBounded(plan, 600, 500);
    expect(concatOf(plan)).toBe(baselineOf(multi, CTRL));
    expect(plan.finalPrompt.endsWith("Reply OK only.")).toBe(true);

    const single = [{ role: "user", content: "S".repeat(5000) + "\nReply OK only." }];
    const singlePlan = planPugWorkerPrompt(single, { safeLimit: 600, chunkBudget: 500, controlSuffix: CTRL });
    assertBounded(singlePlan, 600, 500);
    expect(concatOf(singlePlan)).toBe(baselineOf(single, CTRL));
    expect(singlePlan.finalPrompt.endsWith("Reply OK only.")).toBe(true);
  });

  test("unicode user text splits without surrogate corruption and rejoins losslessly", () => {
    const content = "你好世界🌍🧪é".repeat(3000) + "\nReply OK only.";
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content },
    ];
    const plan = planPugWorkerPrompt(messages, { safeLimit: 2000, chunkBudget: 1500, controlSuffix: CTRL });
    assertBounded(plan, 2000, 1500);
    expect(concatOf(plan)).toBe(baselineOf(messages, CTRL));
    expect(plan.finalPrompt.endsWith("Reply OK only.")).toBe(true);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    for (const piece of [...plan.prefixChunks, plan.finalPrompt]) {
      expect(piece).not.toMatch(loneSurrogate);
    }
  });

  test("under-limit prompts are returned unsplit and byte-identical to the unbounded plan", () => {
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "hello world" },
    ];
    const plan = planPugWorkerPrompt(messages, { safeLimit: SAFE, chunkBudget: BUDGET, controlSuffix: "CTRL" });
    expect(plan.prefixChunks).toEqual([]);
    expect(plan.finalPrompt).toBe(baselineOf(messages, "CTRL"));
  });

  function buildPayload(prepared, native) {
    return buildWorkerChatPayload({
      account: { handle: "acct-test" },
      modelId: "gemini-4-neon",
      prepared,
      settings: { continueSession: false, sessionTtlMs: 0 },
      sessionScope: "scope-test",
      accountHandle: "acct-test",
      sessionDriver: null,
      native,
      safeLimit: SAFE,
      chunkBudget: BUDGET,
      xmlSuffixHeader: true,
    }).payload;
  }

  function assertBoundedPayload(payload) {
    const chunks = payload.prefix_chunks ?? [];
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.length).toBeLessThanOrEqual(256);
    for (const chunk of chunks) {
      expect(bytes(chunk)).toBeLessThanOrEqual(BUDGET - PREFIX_HEADER_BYTES);
      expect(bytes(PREFIX_HEADER + chunk)).toBeLessThanOrEqual(BUDGET);
    }
    expect(bytes(payload.prompt)).toBeLessThanOrEqual(SAFE);
    expect(payload.prompt.length).toBeGreaterThan(0);
    return chunks.join("") + payload.prompt;
  }

  const pingTool = { type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } };
  const readTool = { type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } };

  test("buildWorkerChatPayload mac-xml 736KiB user pins XML tool catalog in final prompt with bounded prefix_chunks", () => {
    const userText = hugeUserContent();
    const prepared = prepareGeminiRemoteRequest(
      {
        model: "gemini-4-neon",
        messages: [
          { role: "system", content: "You are concise." },
          { role: "user", content: userText },
        ],
        tools: [readTool],
        tool_choice: "auto",
      },
      { id: "gemini-4-neon", provider: GEMINI_REMOTE_PROVIDER, input: ["text"] },
    );
    expect(prepared.useXmlDecode).toBe(true);
    expect(prepared.xmlToolPrompt).toContain("<tools>");
    expect(prepared.xmlToolPrompt).toContain("read");

    const payload = buildPayload(prepared, false);
    expect(payload.client_tools).toBe(true);
    const rejoined = assertBoundedPayload(payload);
    const ctrl = [
      prepared.xmlToolPrompt,
      buildXmlToolControlSuffix(false, "", { includeHeader: true }),
    ].join("\n\n");
    expect(payload.prompt).toContain(prepared.xmlToolPrompt);
    expect(payload.prompt).toContain(ctrl);
    expect(payload.prefix_chunks.join("")).not.toContain("<tools>");
    expect(payload.prompt.endsWith("Reply OK only.")).toBe(true);
    const marker = "\n\n" + ctrl + "\n\n";
    const splitAt = rejoined.indexOf(marker);
    expect(splitAt).toBeGreaterThan(0);
    const reconstructed = rejoined.slice(0, splitAt) + rejoined.slice(splitAt + marker.length);
    expect(reconstructed).toBe("You are concise.\n\n" + userText);
  });

  test("buildWorkerChatPayload mac-native auto 736KiB user emits bounded prefix_chunks", () => {
    const messages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: hugeUserContent() },
    ];
    const prepared = {
      messages,
      tools: [pingTool],
      toolChoice: "auto",
      useXmlDecode: false,
      activeTools: [{ name: "ping", parameters: { type: "object", properties: {} } }],
      turnDirective: "",
    };
    const payload = buildPayload(prepared, true);
    expect(payload.native_tools).toBe(true);
    expect(payload.tool_choice).toBe("auto");
    const rejoined = assertBoundedPayload(payload);
    expect(rejoined).toBe(baselineOf(messages, ""));
    expect(payload.prompt.endsWith("Reply OK only.")).toBe(true);
  });

  test("buildWorkerChatPayload mac-native required directive pins directive in final prompt while staying bounded", () => {
    const userText = hugeUserContent();
    const messages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: userText },
    ];
    const directive = "You MUST call at least one available tool in this turn.";
    const prepared = {
      messages,
      tools: [pingTool],
      toolChoice: "required",
      useXmlDecode: false,
      activeTools: [{ name: "ping", parameters: { type: "object", properties: {} } }],
      turnDirective: directive,
    };
    const payload = buildPayload(prepared, true);
    expect(payload.tool_choice).toBe("required");
    const rejoined = assertBoundedPayload(payload);
    expect(payload.prompt).toContain(directive);
    expect(payload.prefix_chunks.join("")).not.toContain(directive);
    expect(payload.prompt.endsWith("Reply OK only.")).toBe(true);
    const marker = "\n\n" + directive + "\n\n";
    const splitAt = rejoined.indexOf(marker);
    expect(splitAt).toBeGreaterThan(0);
    const reconstructed = rejoined.slice(0, splitAt) + rejoined.slice(splitAt + marker.length);
    expect(reconstructed).toBe("You are concise.\n\n" + userText);
  });

  test("buildWorkerChatPayload tool_choice=none keeps AgentTask payload bounded with the instruction last", () => {
    const messages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: hugeUserContent() },
    ];
    const prepared = {
      messages,
      tools: [],
      toolChoice: "none",
      useXmlDecode: false,
      activeTools: [],
      turnDirective: "",
    };
    const payload = buildPayload(prepared, true);
    expect(payload.native_tools).toBe(true);
    expect(payload.tool_choice).toBe("none");
    const rejoined = assertBoundedPayload(payload);
    expect(rejoined).toBe(baselineOf(messages, ""));
    expect(payload.prompt.endsWith("Reply OK only.")).toBe(true);
  });
});
