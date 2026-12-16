import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
  GEMINI_WEB_PROVIDER,
  encodeGeminiWebCredential,
} from "./gemini-web-auth.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { prepareGeminiWebRequest } from "./remote-gemini-web.mjs";
import { createRemoteGateway } from "./remote.mjs";

const PSID_A = "branch-test-psid-a-0123456789abcdef";
const PSIDTS_A = "branch-test-psidts-a-fedcba9876543210";

const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "a".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("Branch QA user").toString("base64url"),
};

const MODEL_SPEC = {
  id: "gemini-4-hydrogen",
  provider: GEMINI_WEB_PROVIDER,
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
        properties: {
          path: { type: "string" },
          limit: { type: "number" },
        },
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
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
];

function sseResponse(turnId, deltas, { thought } = {}) {
  const chunks = [
    `data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model: "gemini-4-hydrogen",
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    })}\n\n`,
  ];
  if (thought) {
    chunks.push(`data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model: "gemini-4-hydrogen",
      choices: [{ index: 0, delta: { reasoning_content: thought }, finish_reason: null }],
    })}\n\n`);
  }
  for (const content of deltas) {
    chunks.push(`data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model: "gemini-4-hydrogen",
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    })}\n\n`);
  }
  chunks.push(`data: ${JSON.stringify({
    id: turnId,
    object: "chat.completion.chunk",
    created: 1,
    model: "gemini-4-hydrogen",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  })}\n\n`);
  chunks.push(`data: ${JSON.stringify({
    id: turnId,
    object: "chat.completion.chunk",
    created: 1,
    model: "gemini-4-hydrogen",
    choices: [],
    usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
  })}\n\n`);
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

async function consumeAndDecode(response, request) {
  expect(response.status).toBe(200);
  if (response.headers.get("x-zproxy-decode") !== "1") {
    return { text: await response.text(), decodedJson: null };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const size = new DataView(bytes.buffer).getUint32(0);
  const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(4, size + 4)));
  const decoded = await decodeUpstream({
    path: "/v1/chat/completions",
    request,
    metadata,
    recipe: metadata.recipe,
    status: response.status,
    headers: [...response.headers],
    body: new Response(bytes.subarray(size + 4)).body,
  });
  expect(decoded.status).toBe(200);
  return {
    metadata,
    decodedJson: request.stream ? null : await decoded.json(),
    decodedText: request.stream ? await decoded.text() : null,
  };
}

function buildConversation(assistantCount, { trailingAssistant = false, withSystem = true } = {}) {
  const messages = [];
  if (withSystem) messages.push({ role: "system", content: "Stay concise." });
  for (let i = 0; i < assistantCount; i++) {
    messages.push({ role: "user", content: `user-turn-${i}` });
    messages.push({ role: "assistant", content: `assistant-turn-${i}` });
  }
  if (!trailingAssistant) {
    messages.push({ role: "user", content: `user-turn-${assistantCount}` });
  }
  return messages;
}

describe("R1 & R3 & R5: prepareGeminiWebRequest tool_choice stripping, reverse resumeCandidates, and 256 cap", () => {
  test("table-driven tool_choice matrix keeps system prefix byte-identical and isolates turnDirective", () => {
    const baseMessages = [
      { role: "system", content: "System policy." },
      { role: "user", content: "Inspect README.md" },
    ];
    const baseline = prepareGeminiWebRequest(
      { model: "gemini-web/gemini-4-hydrogen", messages: baseMessages, tools: SAMPLE_TOOLS },
      MODEL_SPEC,
    );

    const cases = [
      { label: "omitted (default auto)", toolChoice: undefined, wantDirective: false, wantXml: true, sameMessages: true },
      { label: "explicit auto", toolChoice: "auto", wantDirective: false, wantXml: true, sameMessages: true },
      { label: "required", toolChoice: "required", wantDirective: true, wantXml: true, sameMessages: true },
      {
        label: "named openai function",
        toolChoice: { type: "function", function: { name: "read" } },
        wantDirective: true,
        wantDirectiveContains: "read",
        wantXml: true,
        sameMessages: true,
      },
      {
        label: "named anthropic-style tool",
        toolChoice: { type: "tool", name: "write" },
        wantDirective: true,
        wantDirectiveContains: "write",
        wantXml: true,
        sameMessages: true,
      },
      { label: "none", toolChoice: "none", wantDirective: false, wantXml: false, sameMessages: false },
    ];

    for (const tc of cases) {
      const prepared = prepareGeminiWebRequest(
        {
          model: "gemini-web/gemini-4-hydrogen",
          messages: baseMessages,
          tools: SAMPLE_TOOLS,
          ...(tc.toolChoice !== undefined ? { tool_choice: tc.toolChoice } : {}),
        },
        MODEL_SPEC,
      );
      expect(prepared.useXmlDecode).toBe(tc.wantXml);
      expect(typeof prepared.turnDirective).toBe("string");
      if (tc.wantDirective) {
        expect(prepared.turnDirective.trim().length).toBeGreaterThan(0);
        if (tc.wantDirectiveContains) {
          expect(prepared.turnDirective).toContain(tc.wantDirectiveContains);
        }
      } else {
        expect(prepared.turnDirective).toBe("");
      }
      // System message must NEVER carry per-turn MUST call instructions.
      for (const msg of prepared.messages) {
        if (msg.role === "system") {
          expect(String(msg.content)).not.toContain("MUST call");
        }
      }
      if (tc.sameMessages) {
        expect(prepared.messages).toEqual(baseline.messages);
      }
    }

    // Unknown tool_choice name must still fail closed.
    expect(() => prepareGeminiWebRequest(
      {
        model: "gemini-web/gemini-4-hydrogen",
        messages: baseMessages,
        tools: SAMPLE_TOOLS,
        tool_choice: { type: "function", function: { name: "does_not_exist" } },
      },
      MODEL_SPEC,
    )).toThrow(/not listed in tools/i);
  });

  test("table-driven resumeCandidates covers degenerate shapes, strict descending order, and partial-prefix edits", () => {
    const shapes = [
      {
        name: "single user turn",
        messages: [{ role: "user", content: "hello" }],
        wantIndices: [],
      },
      {
        name: "system + user only",
        messages: [
          { role: "system", content: "rules" },
          { role: "user", content: "hello" },
        ],
        wantIndices: [],
      },
      {
        name: "trailing assistant cannot be resumed (empty tail)",
        messages: buildConversation(1, { trailingAssistant: true }),
        wantIndices: [],
      },
      {
        name: "leading assistant at index 0 is excluded",
        messages: [
          { role: "assistant", content: "orphan" },
          { role: "user", content: "follow-up" },
        ],
        wantIndices: [],
      },
      {
        name: "multi-turn ending on assistant keeps earlier assistants only",
        messages: buildConversation(3, { trailingAssistant: true }),
        // workerMessages: [0:S, 1:U0, 2:A0, 3:U1, 4:A1, 5:U2, 6:A2] -> A2 at 6 excluded
        wantIndices: [4, 2],
      },
      {
        name: "standard 3 assistant turns in strict descending order",
        messages: buildConversation(3, { trailingAssistant: false }),
        // workerMessages: [0:S, 1:U0, 2:A0, 3:U1, 4:A1, 5:U2, 6:A2, 7:U3]
        wantIndices: [6, 4, 2],
      },
    ];

    for (const row of shapes) {
      const prepared = prepareGeminiWebRequest(
        { model: "gemini-web/gemini-4-hydrogen", messages: row.messages },
        MODEL_SPEC,
      );
      expect(Array.isArray(prepared.resumeCandidates)).toBe(true);
      expect(prepared.resumeCandidates.map(c => c.index)).toEqual(row.wantIndices);
      expect(prepared.resumeKey).toBe(prepared.resumeCandidates[0]?.key ?? "");
      for (const candidate of prepared.resumeCandidates) {
        expect(prepared.messages[candidate.index].role).toBe("assistant");
        expect(candidate.index + 1).toBeLessThan(prepared.messages.length);
        expect(candidate.key).toMatch(/^[a-f0-9]{32}$/);
      }
    }

    // Partial-prefix edit witness: [S, U1, A1, U2_edited, A2_other, U3] must match A1's key from [S, U1, A1, U2].
    const original = prepareGeminiWebRequest(
      {
        model: "gemini-web/gemini-4-hydrogen",
        tools: SAMPLE_TOOLS,
        messages: [
          { role: "system", content: "System policy." },
          { role: "user", content: "Step 1" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
          },
          { role: "tool", tool_call_id: "c1", name: "read", content: "original-result" },
        ],
      },
      MODEL_SPEC,
    );
    const editedWithForeignReply = prepareGeminiWebRequest(
      {
        model: "gemini-web/gemini-4-hydrogen",
        tools: SAMPLE_TOOLS,
        messages: [
          { role: "system", content: "System policy." },
          { role: "user", content: "Step 1" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
          },
          { role: "tool", tool_call_id: "c1", name: "read", content: "edited-result" },
          { role: "assistant", content: "Reply generated by another model" },
          { role: "user", content: "Continue from here" },
        ],
      },
      MODEL_SPEC,
    );
    // System parts = [user system, xml tool prompt], so A1 is at index 3, A2_other is at index 5.
    expect(original.resumeCandidates).toHaveLength(1);
    expect(editedWithForeignReply.resumeCandidates).toHaveLength(2);
    expect(editedWithForeignReply.resumeCandidates[0].index).toBeGreaterThan(editedWithForeignReply.resumeCandidates[1].index);
    expect(editedWithForeignReply.resumeCandidates[1].index).toBe(original.resumeCandidates[0].index);
    expect(editedWithForeignReply.resumeCandidates[1].key).toBe(original.resumeCandidates[0].key);
    expect(editedWithForeignReply.resumeCandidates[0].key).not.toBe(original.resumeCandidates[0].key);
  });

  test("caps resumeCandidates at 256 entries keeping the newest (highest-index) assistants", () => {
    for (const totalAssistants of [256, 257, 270]) {
      const messages = buildConversation(totalAssistants, { trailingAssistant: false, withSystem: true });
      const prepared = prepareGeminiWebRequest(
        { model: "gemini-web/gemini-4-hydrogen", messages },
        MODEL_SPEC,
      );
      const expectedLen = Math.min(totalAssistants, 256);
      expect(prepared.resumeCandidates).toHaveLength(expectedLen);
      // With 1 system message at index 0, assistant i sits at workerMessages index 2*i + 2.
      const newestAssistantIdx = 2 * (totalAssistants - 1) + 2;
      const oldestKeptIdx = 2 * (totalAssistants - expectedLen) + 2;
      expect(prepared.resumeCandidates[0].index).toBe(newestAssistantIdx);
      expect(prepared.resumeCandidates[expectedLen - 1].index).toBe(oldestKeptIdx);
      expect(prepared.resumeKey).toBe(prepared.resumeCandidates[0].key);

      // Strictly descending indices and unique keys.
      const seenKeys = new Set();
      for (let i = 0; i < prepared.resumeCandidates.length; i++) {
        const cur = prepared.resumeCandidates[i];
        expect(prepared.messages[cur.index].role).toBe("assistant");
        if (i > 0) expect(cur.index).toBeLessThan(prepared.resumeCandidates[i - 1].index);
        expect(seenKeys.has(cur.key)).toBe(false);
        seenKeys.add(cur.key);
      }
    }
  });
});

describe("R1-R4: createRemoteGateway end-to-end branching, tool_choice continuity, and continueSession toggle", () => {
  let folder;
  let dbPath;
  let modelsFile;
  let gateway;
  let chatCalls = [];
  let bindCalls = [];
  let turnCounter = 0;
  let nextReplyFactory = () => ["OK"];

  const fakeWorker = {
    async models({ account }) {
      return {
        email: "branch-qa@example.test",
        tier: "ultra",
        contextWindow: 1048576,
        models: [
          { id: "gemini-4-hydrogen", displayName: "4 Hydrogen", thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
        ],
        cookies: account.cookies,
        cookieVersion: 0,
      };
    },
    async cookies() { return { cookies: [], cookieVersion: 0 }; },
    async bindSession(payload) {
      bindCalls.push(payload);
      return { bound: true };
    },
    async chat(payload) {
      chatCalls.push(payload);
      const turnId = `chatcmpl-gw-branch-${++turnCounter}`;
      return sseResponse(turnId, nextReplyFactory(payload, turnId));
    },
    async close() {},
  };

  async function seedGateway(geminiWebConfig) {
    const dir = await mkdtemp(join(tmpdir(), "zproxy-gw-branch-"));
    const db = join(dir, "agent.db");
    const mf = join(dir, "models.yml");
    await writeFile(mf, JSON.stringify({ providers: {} }));
    const seed = await AuthStorage.create(db, {});
    await seed.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: [
          { name: "__Secure-1PSID", value: PSID_A, domain: ".google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: PSIDTS_A, domain: ".google.com", path: "/" },
        ],
        email: "branch-qa@example.test",
        accountId: "branch-qa",
        tier: "ultra",
        contextWindow: 1048576,
        models: [
          { id: "gemini-4-hydrogen", displayName: "4 Hydrogen", thinkingLevels: ["low", "medium", "high"], contextWindow: 1048576 },
        ],
      }),
    });
    seed.close();
    const gw = await createRemoteGateway(
      { version: 1, authDatabase: db, modelsFile: mf, discovery: "offline", geminiWeb: geminiWebConfig },
      { geminiWebWorker: fakeWorker },
    );
    return { dir, db, mf, gw };
  }

  beforeAll(async () => {
    const seeded = await seedGateway(true);
    folder = seeded.dir;
    dbPath = seeded.db;
    modelsFile = seeded.mf;
    gateway = seeded.gw;
  }, 30000);

  afterAll(async () => {
    await gateway?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  const post = (gw, body) =>
    gw.handle(new Request("http://private/v1/chat/completions", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify(body),
    }));

  test("Turn 1 tool_choice=required/named -> Turn 2 auto keeps exact prefix key match via bindSession", async () => {
    for (const tc of [
      { label: "required -> auto", choice: "required", mustContain: "" },
      { label: "named -> auto", choice: { type: "function", function: { name: "read" } }, mustContain: "read" },
    ]) {
      const beforeChat = chatCalls.length;
      const beforeBind = bindCalls.length;

      // Model wraps XML call in prose + fenced code block to test canonical XML key normalization.
      const fencedXml = 'Checking file.\n```xml\n\x3cinvoke name="read">\x3cparameter name="path">notes.md\x3c/parameter>\x3cparameter name="limit">5\x3c/parameter>\x3c/invoke>\n```';
      nextReplyFactory = () => [fencedXml];

      const req1 = {
        model: "gemini-web/gemini-4-hydrogen",
        stream: false,
        tools: SAMPLE_TOOLS,
        tool_choice: tc.choice,
        messages: [
          { role: "system", content: `Scenario ${tc.label}` },
          { role: "user", content: "Read notes.md" },
        ],
      };
      const res1 = await post(gateway, req1);
      const out1 = await consumeAndDecode(res1, req1);
      expect(out1.decodedJson.choices[0].finish_reason).toBe("tool_calls");
      const toolCall = out1.decodedJson.choices[0].message.tool_calls[0];
      expect(toolCall.function.name).toBe("read");
      expect(JSON.parse(toolCall.function.arguments)).toEqual({ path: "notes.md", limit: 5 });

      const sent1 = chatCalls[beforeChat];
      expect(sent1.continue_session).toBe(true);
      expect(sent1.client_tools).toBe(true);
      expect(sent1.continuation_tool_catalog.split("\n").map(line => JSON.parse(line).function))
        .toContainEqual(expect.objectContaining({ name: "read", parameters: expect.any(Object) }));
      expect(typeof sent1.turn_directive).toBe("string");
      expect(sent1.turn_directive.trim().length).toBeGreaterThan(0);
      if (tc.mustContain) expect(sent1.turn_directive).toContain(tc.mustContain);
      for (const msg of sent1.messages) {
        if (msg.role === "system") expect(String(msg.content)).not.toContain("MUST call");
      }
      expect(sent1.resume_candidates).toBeUndefined();
      expect(sent1.resume_key).toBeUndefined();

      await Bun.sleep(15);
      expect(bindCalls.length).toBe(beforeBind + 1);
      const bound1 = bindCalls[beforeBind];
      expect(bound1.sessionScope).toBe(HEADERS["x-zproxy-user-id"]);
      expect(bound1.key).toMatch(/^[a-f0-9]{32}$/);

      // Turn 2 switches tool_choice to "auto" and replays assistant.tool_calls + role:"tool".
      nextReplyFactory = () => ["Done summarizing."];
      const req2 = {
        model: "gemini-web/gemini-4-hydrogen",
        stream: false,
        tools: SAMPLE_TOOLS,
        tool_choice: "auto",
        messages: [
          { role: "system", content: `Scenario ${tc.label}` },
          { role: "user", content: "Read notes.md" },
          {
            role: "assistant",
            content: out1.decodedJson.choices[0].message.content,
            tool_calls: [toolCall],
          },
          { role: "tool", tool_call_id: toolCall.id, name: "read", content: "FILE_CONTENT_OK" },
        ],
      };
      const res2 = await post(gateway, req2);
      const out2 = await consumeAndDecode(res2, req2);
      expect(out2.decodedJson.choices[0].finish_reason).toBe("stop");

      const sent2 = chatCalls[beforeChat + 1];
      expect(sent2.turn_directive).toBeUndefined();
      expect(sent2.continue_session).toBe(true);
      expect(sent2.continuation_tool_catalog).toBe(sent1.continuation_tool_catalog);
      expect(Array.isArray(sent2.resume_candidates)).toBe(true);
      expect(sent2.resume_candidates).toHaveLength(1);
      expect(sent2.resume_candidates[0].key).toBe(bound1.key);
      expect(sent2.resume_key).toBe(bound1.key);
      expect(sent2.messages[sent2.resume_candidates[0].index].role).toBe("assistant");
    }
  });

  test("partial-prefix backtracking and multi-branch tool/plain conversations keep distinct isolated keys", async () => {
    const sys = { role: "system", content: "Multi-branch test." };
    const u1 = { role: "user", content: "Read target.txt" };

    // Turn 1: tool turn -> binds keyT1
    const xmlCall = '\x3cinvoke name="read">\x3cparameter name="path">target.txt\x3c/parameter>\x3c/invoke>';
    nextReplyFactory = () => [xmlCall];
    const b0 = bindCalls.length;
    const reqT1 = {
      model: "gemini-web/gemini-4-hydrogen",
      stream: false,
      tools: SAMPLE_TOOLS,
      tool_choice: "required",
      messages: [sys, u1],
    };
    const outT1 = await consumeAndDecode(await post(gateway, reqT1), reqT1);
    const tc1 = outT1.decodedJson.choices[0].message.tool_calls[0];
    const a1Msg = { role: "assistant", content: outT1.decodedJson.choices[0].message.content, tool_calls: [tc1] };
    await Bun.sleep(15);
    const keyT1 = bindCalls[b0].key;

    // Branch A (Turn 2A): continues from Turn 1 -> binds keyA
    nextReplyFactory = () => ["Branch A answer."];
    const req2A = {
      model: "gemini-web/gemini-4-hydrogen",
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [sys, u1, a1Msg, { role: "tool", tool_call_id: tc1.id, name: "read", content: "RESULT_A" }],
    };
    await consumeAndDecode(await post(gateway, req2A), req2A);
    await Bun.sleep(15);
    const keyA = bindCalls[b0 + 1].key;
    expect(keyA).not.toBe(keyT1);

    // Partial-prefix request: intermediate turn edited + foreign assistant reply inserted -> [S, U1, A1, ToolEdited, ForeignA2, U3]
    nextReplyFactory = () => ["Backtracked answer."];
    const cBeforeBacktrack = chatCalls.length;
    const reqBacktrack = {
      model: "gemini-web/gemini-4-hydrogen",
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [
        sys,
        u1,
        a1Msg,
        { role: "tool", tool_call_id: tc1.id, name: "read", content: "RESULT_EDITED" },
        { role: "assistant", content: "Foreign model reply never stored in Gemini Web" },
        { role: "user", content: "Now continue cleanly." },
      ],
    };
    await consumeAndDecode(await post(gateway, reqBacktrack), reqBacktrack);
    const sentBacktrack = chatCalls[cBeforeBacktrack];
    expect(sentBacktrack.resume_candidates).toHaveLength(2);
    expect(sentBacktrack.resume_candidates[0].index).toBeGreaterThan(sentBacktrack.resume_candidates[1].index);
    // Candidate 0 is ForeignA2 (unknown to worker), candidate 1 MUST match keyT1 so Go worker backtracks to Turn 1!
    expect(sentBacktrack.resume_candidates[0].key).not.toBe(keyA);
    expect(sentBacktrack.resume_candidates[1].key).toBe(keyT1);

    // Branch B from Turn 1 (sibling tool branch): resumes keyT1 and binds an independent keyB.
    nextReplyFactory = () => ["Branch B answer."];
    const bBeforeB = bindCalls.length;
    const cBeforeB = chatCalls.length;
    const req2B = {
      model: "gemini-web/gemini-4-hydrogen",
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [sys, u1, a1Msg, { role: "tool", tool_call_id: tc1.id, name: "read", content: "RESULT_B" }],
    };
    await consumeAndDecode(await post(gateway, req2B), req2B);
    await Bun.sleep(15);
    const sent2B = chatCalls[cBeforeB];
    expect(sent2B.resume_candidates).toHaveLength(1);
    expect(sent2B.resume_candidates[0].key).toBe(keyT1);
    const keyB = bindCalls[bBeforeB].key;
    expect(keyB).not.toBe(keyA);
    expect(keyB).not.toBe(keyT1);

    // Resume Branch A (Turn 3A) after Branch B: resume_candidates must carry [keyA, keyT1] in exact descending order.
    nextReplyFactory = () => ["Branch A turn 3."];
    const cBefore3A = chatCalls.length;
    const req3A = {
      model: "gemini-web/gemini-4-hydrogen",
      stream: false,
      tools: SAMPLE_TOOLS,
      messages: [
        sys,
        u1,
        a1Msg,
        { role: "tool", tool_call_id: tc1.id, name: "read", content: "RESULT_A" },
        { role: "assistant", content: "Branch A answer." },
        { role: "user", content: "Follow up on Branch A." },
      ],
    };
    await consumeAndDecode(await post(gateway, req3A), req3A);
    const sent3A = chatCalls[cBefore3A];
    expect(sent3A.resume_candidates.map(c => c.key)).toEqual([keyA, keyT1]);

    // Plain-text conversation without tools must NOT collide with tool-catalog prefix keyT1.
    nextReplyFactory = () => ["Plain reply."];
    const cBeforePlain = chatCalls.length;
    const reqPlain = {
      model: "gemini-web/gemini-4-hydrogen",
      stream: false,
      messages: [
        sys,
        u1,
        { role: "assistant", content: xmlCall },
        { role: "user", content: "Plain follow-up." },
      ],
    };
    await consumeAndDecode(await post(gateway, reqPlain), reqPlain);
    const sentPlain = chatCalls[cBeforePlain];
    expect(sentPlain.client_tools).toBeUndefined();
    expect(sentPlain.resume_candidates).toHaveLength(1);
    expect(sentPlain.resume_candidates[0].key).not.toBe(keyT1);
  });

  test("continueSession: false omits all session fields and skips bindSession while keeping turn_directive active", async () => {
    const off = await seedGateway({ enabled: true, continueSession: false });
    try {
      const beforeBind = bindCalls.length;
      const beforeChat = chatCalls.length;
      const xmlCall = '\x3cinvoke name="read">\x3cparameter name="path">x.txt\x3c/parameter>\x3c/invoke>';
      nextReplyFactory = () => [xmlCall];

      // Case 1: multi-turn + tool_choice=required -> NO session fields, YES turn_directive + client_tools
      const reqRequired = {
        model: "gemini-web/gemini-4-hydrogen",
        stream: false,
        tools: SAMPLE_TOOLS,
        tool_choice: "required",
        messages: [
          { role: "system", content: "No continue." },
          { role: "user", content: "u1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "u2" },
        ],
      };
      await consumeAndDecode(await post(off.gw, reqRequired), reqRequired);
      await Bun.sleep(15);

      const sentReq = chatCalls[beforeChat];
      expect(sentReq.continue_session).toBeUndefined();
      expect(sentReq.session_ttl_ms).toBeUndefined();
      expect(sentReq.session_scope).toBeUndefined();
      expect(sentReq.resume_key).toBeUndefined();
      expect(sentReq.resume_candidates).toBeUndefined();
      expect(sentReq.client_tools).toBe(true);
      expect(typeof sentReq.turn_directive).toBe("string");
      expect(sentReq.turn_directive.trim().length).toBeGreaterThan(0);
      expect(String(sentReq.messages[0].content)).not.toContain("MUST call");
      expect(bindCalls.length).toBe(beforeBind);

      // Case 2: multi-turn + tool_choice=auto -> NO session fields, NO turn_directive
      nextReplyFactory = () => ["plain text"];
      const reqAuto = {
        model: "gemini-web/gemini-4-hydrogen",
        stream: false,
        tools: SAMPLE_TOOLS,
        tool_choice: "auto",
        messages: [
          { role: "system", content: "No continue." },
          { role: "user", content: "u1" },
          { role: "assistant", content: "a1" },
          { role: "user", content: "u2" },
        ],
      };
      await consumeAndDecode(await post(off.gw, reqAuto), reqAuto);
      await Bun.sleep(15);

      const sentAuto = chatCalls[beforeChat + 1];
      expect(sentAuto.continue_session).toBeUndefined();
      expect(sentAuto.resume_key).toBeUndefined();
      expect(sentAuto.resume_candidates).toBeUndefined();
      expect(sentAuto.turn_directive).toBeUndefined();
      expect(bindCalls.length).toBe(beforeBind);
    } finally {
      await off.gw.close();
      await rm(off.dir, { recursive: true, force: true });
    }
  });
});
