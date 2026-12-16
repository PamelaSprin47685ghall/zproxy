import { describe, expect, test } from "bun:test";
import { encodeInbandToolHistory, parseInbandToolMessage } from "@oh-my-pi/pi-ai/dialect";
import { createGeminiWebCatalog } from "./features/gemini-web/catalog.mjs";
import { normalizeGeminiWebConfig, toModelSpec } from "./features/gemini-web/config.mjs";
import {
  guardDialectStream,
  hashWorkerHistory,
  prepareGeminiWebRequest,
} from "./features/gemini-web/request.mjs";
import { GEMINI_WEB_PROVIDER, encodeGeminiWebCredential } from "./gemini-web-auth.mjs";
import { canonicalizeXmlAssistantVariants } from "./lib/xml-dialect.mjs";
import { createRemoteGeminiWeb } from "./remote-gemini-web.mjs";

const PSID_A = "rootfix-qa-psid-a-0123456789abcdef";
const PSID_B = "rootfix-qa-psid-b-fedcba9876543210";

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read file contents.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run shell command.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

const MODEL = {
  id: "gemini-4-neon",
  provider: GEMINI_WEB_PROVIDER,
  api: "openai-completions",
  baseUrl: "https://gemini.google.com",
  reasoning: true,
  input: ["text", "image"],
  supportsTools: true,
  contextWindow: 1048576,
  maxTokens: 65536,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const DISCOVERED_MODELS = [
  {
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    thinkingLevels: ["low", "medium", "high"],
    contextWindow: 1048576,
  },
];

function makeCredential({ psid = PSID_A, email = "qa-a@example.test", models = undefined } = {}) {
  return {
    type: "oauth",
    ...encodeGeminiWebCredential({
      cookies: [
        { name: "__Secure-1PSID", value: psid, domain: ".google.com", path: "/" },
        { name: "__Secure-1PSIDTS", value: `${psid}-ts`, domain: ".google.com", path: "/" },
      ],
      email,
      accountId: email,
      tier: "ultra",
      contextWindow: 1048576,
      models,
    }),
  };
}

function makeMemoryStorage(initialRows) {
  const rows = initialRows.map((row) => ({ ...row, credential: { ...row.credential } }));
  const upsertCalls = [];
  return {
    rows,
    upsertCalls,
    credentials: {
      list(provider) {
        return provider === GEMINI_WEB_PROVIDER ? rows.map((r) => ({ ...r, credential: { ...r.credential } })) : [];
      },
      async upsertOAuth(provider, next) {
        if (provider !== GEMINI_WEB_PROVIDER) return;
        upsertCalls.push(next);
        const match = rows.find(
          (r) =>
            (next.accountId && r.credential.accountId === next.accountId) ||
            (next.email && r.credential.email === next.email),
        );
        if (match) match.credential = { ...match.credential, ...next };
        else rows.push({ id: rows.length + 1, provider, disabledCause: null, credential: { ...next } });
      },
    },
  };
}

function makeRegistryStub() {
  const registered = [];
  return {
    registered,
    registerProvider(provider, spec, sourceId) {
      registered.push({ provider, spec, sourceId });
    },
    unregisterProvider() {},
  };
}

function makeSseResponse(turnId, contentDeltas, { includeDone = true } = {}) {
  const frames = [
    `data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model: MODEL.id,
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    })}\n\n`,
    ...contentDeltas.map(
      (content) =>
        `data: ${JSON.stringify({
          id: turnId,
          object: "chat.completion.chunk",
          created: 1,
          model: MODEL.id,
          choices: [{ index: 0, delta: { content }, finish_reason: null }],
        })}\n\n`,
    ),
    `data: ${JSON.stringify({
      id: turnId,
      object: "chat.completion.chunk",
      created: 1,
      model: MODEL.id,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  ];
  if (includeDone) frames.push("data: [DONE]\n\n");
  return new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const frame of frames) controller.enqueue(enc.encode(frame));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

/**
 * Drain a raw SSE stream or a length-prefixed framed decode stream and invoke
 * `onDoneObserved` at the exact chunk where `data: [DONE]` becomes visible downstream.
 */
async function readStreamObservingDone(response, { framed = false, onDoneObserved }) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let prefixSkipped = !framed;
  let headerBytes = new Uint8Array(0);
  let headerTarget = 0;
  let text = "";
  let doneNotified = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    let payload = value;
    if (!prefixSkipped) {
      const merged = new Uint8Array(headerBytes.length + payload.length);
      merged.set(headerBytes, 0);
      merged.set(payload, headerBytes.length);
      if (merged.length < 4) {
        headerBytes = merged;
        continue;
      }
      if (headerTarget === 0) {
        headerTarget = 4 + new DataView(merged.buffer, merged.byteOffset, merged.byteLength).getUint32(0);
      }
      if (merged.length < headerTarget) {
        headerBytes = merged;
        continue;
      }
      prefixSkipped = true;
      payload = merged.subarray(headerTarget);
    }
    if (payload.length > 0) {
      text += decoder.decode(payload, { stream: true });
      if (!doneNotified && text.includes("data: [DONE]")) {
        doneNotified = true;
        onDoneObserved?.();
      }
    }
  }
  text += decoder.decode();
  if (!doneNotified && text.includes("data: [DONE]")) {
    doneNotified = true;
    onDoneObserved?.();
  }
  return { text, sawDone: doneNotified };
}

function collectBoundKeys(bindCalls) {
  const keys = new Set();
  for (const call of bindCalls) {
    if (typeof call?.key === "string" && call.key) keys.add(call.key);
    if (Array.isArray(call?.keys)) {
      for (const k of call.keys) {
        if (typeof k === "string" && k) keys.add(k);
      }
    }
  }
  return keys;
}

describe("R1: toModelSpec defaultEffort aligns with upstream low-latency default", () => {
  const CASES = [
    {
      name: "standard low/medium/high defaults to low while keeping all efforts",
      thinkingLevels: ["low", "medium", "high"],
      expectedReasoning: true,
      expectedDefault: "low",
      expectedEfforts: ["low", "medium", "high"],
    },
    {
      name: "reordered high/medium/low still selects low (rejects naive levels[0] shortcut)",
      thinkingLevels: ["high", "medium", "low"],
      expectedReasoning: true,
      expectedDefault: "low",
      expectedEfforts: ["high", "medium", "low"],
    },
    {
      name: "medium/high without low falls back to levels[0]",
      thinkingLevels: ["medium", "high"],
      expectedReasoning: true,
      expectedDefault: "medium",
      expectedEfforts: ["medium", "high"],
    },
    {
      name: "single high level falls back to high",
      thinkingLevels: ["high"],
      expectedReasoning: true,
      expectedDefault: "high",
      expectedEfforts: ["high"],
    },
    {
      name: "empty levels disables reasoning and omits thinking object",
      thinkingLevels: [],
      expectedReasoning: false,
      expectedDefault: undefined,
      expectedEfforts: undefined,
    },
    {
      name: "omitted levels disables reasoning and omits thinking object",
      thinkingLevels: undefined,
      expectedReasoning: false,
      expectedDefault: undefined,
      expectedEfforts: undefined,
    },
  ];

  for (const row of CASES) {
    test(row.name, () => {
      const spec = toModelSpec({
        id: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        thinkingLevels: row.thinkingLevels,
        contextWindow: 1048576,
      });
      expect(spec.reasoning).toBe(row.expectedReasoning);
      if (row.expectedReasoning) {
        expect(spec.thinking).toEqual({
          efforts: row.expectedEfforts,
          defaultEffort: row.expectedDefault,
        });
      } else {
        expect(spec.thinking).toBeUndefined();
      }
    });
  }
});

describe("R2: catalog periodic refresh never resets active cached accounts with refresh: true", () => {
  const MATRIX = [
    {
      name: "online discovery with pre-cached models never sends refresh: true on periodic refreshes",
      discovery: "online",
      rows: () => [{ id: 10, provider: GEMINI_WEB_PROVIDER, disabledCause: null, credential: makeCredential({ psid: PSID_A, email: "cached@example.test", models: DISCOVERED_MODELS }) }],
      rounds: 3,
      workerActiveBeforeRefresh: true,
      assertCalls(calls, storage) {
        const refreshTrueCalls = calls.filter((c) => c.refresh === true);
        expect(refreshTrueCalls).toEqual([]);
        expect(storage.rows[0].credential.models?.length).toBeGreaterThan(0);
      },
    },
    {
      name: "online discovery with uncached account discovers on round 1, then never sends refresh: true on rounds 2-3",
      discovery: "online",
      rows: () => [{ id: 11, provider: GEMINI_WEB_PROVIDER, disabledCause: null, credential: makeCredential({ psid: PSID_A, email: "fresh@example.test", models: undefined }) }],
      rounds: 3,
      workerActiveBeforeRefresh: false,
      assertCalls(calls, storage) {
        expect(calls.length).toBeGreaterThanOrEqual(1);
        expect(storage.rows[0].credential.models?.map((m) => m.id)).toEqual(["gemini-4-neon"]);
        const laterCalls = calls.slice(1);
        expect(laterCalls.filter((c) => c.refresh === true)).toEqual([]);
      },
    },
    {
      name: "mixed cached + newly added uncached account under online discovery discovers uncached without resetting cached",
      discovery: "online",
      rows: () => [
        { id: 20, provider: GEMINI_WEB_PROVIDER, disabledCause: null, credential: makeCredential({ psid: PSID_A, email: "acct-cached@example.test", models: DISCOVERED_MODELS }) },
        { id: 21, provider: GEMINI_WEB_PROVIDER, disabledCause: null, credential: makeCredential({ psid: PSID_B, email: "acct-new@example.test", models: undefined }) },
      ],
      rounds: 2,
      workerActiveBeforeRefresh: true,
      assertCalls(calls, storage) {
        const cachedAcctCalls = calls.filter((c) => c.psid === PSID_A);
        expect(cachedAcctCalls.filter((c) => c.refresh === true)).toEqual([]);
        const newAcctCalls = calls.filter((c) => c.psid === PSID_B);
        expect(newAcctCalls.length).toBeGreaterThanOrEqual(1);
        expect(storage.rows[1].credential.models?.map((m) => m.id)).toEqual(["gemini-4-neon"]);
        // On round 2, even the newly discovered account is now cached and must not be reset.
        expect(newAcctCalls.slice(1).filter((c) => c.refresh === true)).toEqual([]);
      },
    },
  ];

  for (const scenario of MATRIX) {
    test(scenario.name, async () => {
      const storage = makeMemoryStorage(scenario.rows());
      const registry = makeRegistryStub();
      const calls = [];
      let workerStarted = scenario.workerActiveBeforeRefresh;
      const worker = {
        async models(payload) {
          workerStarted = true;
          const psid = payload.account.cookies.find((c) => c.name === "__Secure-1PSID")?.value;
          calls.push({ handle: payload.account.handle, psid, refresh: payload.refresh });
          return {
            email: "discovered@example.test",
            tier: "ultra",
            contextWindow: 1048576,
            models: DISCOVERED_MODELS,
            cookies: payload.account.cookies,
            cookieVersion: 1,
          };
        },
        async cookies() { return { cookies: [], cookieVersion: 0 }; },
      };

      const catalog = createGeminiWebCatalog({
        config: { discovery: scenario.discovery },
        settings: normalizeGeminiWebConfig({ enabled: true }),
        storage,
        registry,
        getWorker: () => worker,
        hasWorker: () => workerStarted,
        seenCookieVersion: new Map(),
        isClosed: () => false,
        isInjectedWorker: true,
      });

      try {
        for (let i = 0; i < scenario.rounds; i++) {
          await catalog.refresh();
        }
        scenario.assertCalls(calls, storage);
        expect(registry.registered.length).toBe(scenario.rounds);
        expect(registry.registered.at(-1).spec.models.map((m) => m.id)).toEqual(["gemini-4-neon"]);
      } finally {
        catalog.close();
      }
    });
  }
});

describe("R3 x R4: multi-variant XML alias binding completes before [DONE] with bounded failure isolation", () => {
  const MULTI_SEGMENT_RAW =
    '先检查文件\n<invoke name="read"><parameter name="path">a.txt</parameter></invoke>\n继续检查\n<invoke name="read"><parameter name="path">b.txt</parameter></invoke>';
  const INTERLEAVED_RAW =
    'First part<invoke name="read"><parameter name="path">a.txt</parameter></invoke>Second part<invoke name="read"><parameter name="path">b.txt</parameter></invoke>';

  test("guardDialectStream awaits async onComplete before emitting data: [DONE]", async () => {
    let settled = false;
    let settledWhenDoneArrived = false;

    const raw = makeSseResponse("chatcmpl-gw-guard-race", [
      '先检查文件\n<invoke name="read"><parameter name="path">a.txt</parameter></invoke>',
    ]);
    const guarded = guardDialectStream(raw, async () => {
      await Bun.sleep(120);
      settled = true;
    });

    const { sawDone } = await readStreamObservingDone(guarded, {
      framed: false,
      onDoneObserved() {
        settledWhenDoneArrived = settled;
      },
    });
    expect(sawDone).toBe(true);
    expect(settled).toBe(true);
    expect(settledWhenDoneArrived).toBe(true);
  });

  const BIND_MATRIX = [
    {
      name: "delayed bindSession (120ms) finishes before downstream [DONE] and binds all canonical variants",
      rawReply: MULTI_SEGMENT_RAW,
      bindMode: "delay",
      delayMs: 120,
      expectSettledAtDone: true,
      expectAllVariants: true,
      maxElapsedMs: 3000,
    },
    {
      name: "interleaved text/tool reply binds both join('') and join('\\n') variants and hits on Turn 2 replay",
      rawReply: INTERLEAVED_RAW,
      bindMode: "delay",
      delayMs: 80,
      expectSettledAtDone: true,
      expectAllVariants: true,
      maxElapsedMs: 3000,
    },
    {
      name: "rejecting bindSession never breaks SSE completion or swallows data: [DONE]",
      rawReply: MULTI_SEGMENT_RAW,
      bindMode: "reject",
      delayMs: 40,
      expectSettledAtDone: true,
      expectAllVariants: false,
      maxElapsedMs: 3000,
    },
    {
      name: "hanging bindSession is bounded by timeout and still delivers data: [DONE]",
      rawReply: MULTI_SEGMENT_RAW,
      bindMode: "hang",
      delayMs: 0,
      expectSettledAtDone: false,
      expectAllVariants: false,
      maxElapsedMs: 3800,
    },
  ];

  for (const row of BIND_MATRIX) {
    test(row.name, async () => {
      const storage = makeMemoryStorage([
        {
          id: 70,
          provider: GEMINI_WEB_PROVIDER,
          disabledCause: null,
          credential: makeCredential({ psid: PSID_A, email: "ultra@example.test", models: DISCOVERED_MODELS }),
        },
      ]);
      const bindCalls = [];
      let bindSettled = false;
      let bindSettledAtDone = false;

      const worker = {
        async models() {
          return {
            email: "ultra@example.test",
            tier: "ultra",
            contextWindow: 1048576,
            models: DISCOVERED_MODELS,
            cookies: [],
            cookieVersion: 0,
          };
        },
        async cookies() { return { cookies: [], cookieVersion: 0 }; },
        async bindSession(payload) {
          bindCalls.push(payload);
          if (row.bindMode === "hang") {
            await new Promise(() => {});
          }
          if (row.delayMs > 0) await Bun.sleep(row.delayMs);
          bindSettled = true;
          if (row.bindMode === "reject") throw new Error("transient unix socket error");
          return { bound: true };
        },
        async chat() {
          return makeSseResponse("chatcmpl-gw-turn-1", [row.rawReply]);
        },
        async close() {},
      };

      const cred = storage.rows[0].credential;
      const registry = {
        registerProvider() {},
        unregisterProvider() {},
        async getApiKeyWithCredentialForProvider() {
          return { apiKey: cred.access, credentialId: 70, oauthIdentity: { accountId: cred.accountId } };
        },
        resolver() {
          return async () => ({ apiKey: cred.access, credentialId: 70, oauthIdentity: { accountId: cred.accountId } });
        },
      };

      const gw = createRemoteGeminiWeb({
        config: { discovery: "offline", geminiWeb: { enabled: true, continueSession: true } },
        storage,
        registry,
        resolveModel: () => MODEL,
        worker,
      });

      const turn1Body = {
        model: "gemini-web/gemini-4-neon",
        stream: true,
        tools: TOOLS,
        messages: [
          { role: "system", content: "You are helpful." },
          { role: "user", content: "Read a.txt and b.txt." },
        ],
      };

      const scope = {
        name: "qa-scope-user",
        completionPath: "/v1/chat/completions",
        allows: () => true,
        credentialSessionId: (_p, hash) => hash,
        retain: () => () => {},
      };

      const startedAt = Date.now();
      try {
        const req = new Request("http://zproxy-omp/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(turn1Body),
        });
        const response = await gw.handle(req, scope);
        expect(response.status).toBe(200);

        const { sawDone } = await readStreamObservingDone(response, {
          framed: true,
          onDoneObserved() {
            bindSettledAtDone = bindSettled;
          },
        });
        const elapsed = Date.now() - startedAt;

        expect(sawDone).toBe(true);
        expect(elapsed).toBeLessThan(row.maxElapsedMs);
        expect(bindCalls.length).toBeGreaterThanOrEqual(1);
        for (const call of bindCalls) {
          expect(call.turnId).toBe("chatcmpl-gw-turn-1");
          expect(call.sessionScope).toBe("qa-scope-user");
          expect(typeof call.handle).toBe("string");
          expect(call.handle.length).toBeGreaterThan(0);
        }

        if (row.expectSettledAtDone) {
          expect(bindSettledAtDone).toBe(true);
        }

        if (row.expectAllVariants) {
          const preparedTurn1 = prepareGeminiWebRequest(turn1Body, MODEL);
          const seed = {
            role: "assistant",
            content: [{ type: "text", text: row.rawReply }],
            api: "openai-completions",
            provider: GEMINI_WEB_PROVIDER,
            model: MODEL.id,
            usage: {
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 0,
          };
          const expectedVariants = canonicalizeXmlAssistantVariants(seed, preparedTurn1.activeTools, preparedTurn1.allTools, {
            parseInbandToolMessage,
            encodeInbandToolHistory,
            requireToolCall: false,
          });
          // Guard against vacuous fixture: this witness MUST genuinely produce >= 2 distinct variants.
          expect(expectedVariants.length).toBeGreaterThanOrEqual(2);

          const expectedKeys = expectedVariants.map((variant) => {
            const text = variant.content
              .filter((b) => b?.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join("\n");
            return hashWorkerHistory([...preparedTurn1.messages, { role: "assistant", content: text }]);
          });
          const distinctExpected = [...new Set(expectedKeys)];
          expect(distinctExpected.length).toBeGreaterThanOrEqual(2);

          const actualBoundKeys = collectBoundKeys(bindCalls);
          for (const key of distinctExpected) {
            expect(actualBoundKeys.has(key)).toBe(true);
          }

          // Cross-check Turn 2 replay under both OpenAI join("") and OMP join("\n") client reconstructions.
          const toolCalls = [
            { id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) } },
            { id: "call_2", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "b.txt" }) } },
          ];
          const clientReplays =
            row.rawReply === INTERLEAVED_RAW
              ? ["First partSecond part", "First part\nSecond part"]
              : ["先检查文件\n\n继续检查\n", "先检查文件\n\n\n继续检查\n"];

          for (const assistantText of clientReplays) {
            const turn2Prepared = prepareGeminiWebRequest(
              {
                ...turn1Body,
                messages: [
                  ...turn1Body.messages,
                  { role: "assistant", content: assistantText, tool_calls: toolCalls },
                  { role: "tool", tool_call_id: "call_1", content: "contents-a" },
                  { role: "tool", tool_call_id: "call_2", content: "contents-b" },
                ],
              },
              MODEL,
            );
            const candidateKeys = turn2Prepared.resumeCandidates.map((c) => c.key);
            expect(candidateKeys.some((k) => actualBoundKeys.has(k))).toBe(true);
          }
        }
      } finally {
        await gw.close();
      }
    });
  }
});

describe("R5: turnDirective stays isolated from stable prefix resume hashes across tool_choice modes", () => {
  const BASE_HISTORY = [
    { role: "system", content: "Follow instructions." },
    { role: "user", content: "Check repo status." },
    {
      role: "assistant",
      content: "Running read.",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "README.md" }) } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "# zproxy" },
    { role: "user", content: "Now inspect git status." },
  ];

  test("omitted, auto, required, and named tool_choice produce identical resumeKey & resumeCandidates", () => {
    const table = [
      { label: "omitted", tool_choice: undefined, expectDirective: false, expectUseXml: true },
      { label: "auto", tool_choice: "auto", expectDirective: false, expectUseXml: true },
      { label: "required", tool_choice: "required", expectDirective: true, expectUseXml: true },
      {
        label: "named-openai",
        tool_choice: { type: "function", function: { name: "bash" } },
        expectDirective: true,
        expectUseXml: true,
        directiveContains: '"bash"',
      },
      {
        label: "named-anthropic",
        tool_choice: { type: "tool", name: "read" },
        expectDirective: true,
        expectUseXml: true,
        directiveContains: '"read"',
      },
    ];

    const baseline = prepareGeminiWebRequest(
      { model: "gemini-web/gemini-4-neon", stream: true, tools: TOOLS, messages: BASE_HISTORY },
      MODEL,
    );
    expect(baseline.resumeKey).toMatch(/^[a-f0-9]{32}$/);
    expect(baseline.resumeCandidates.length).toBeGreaterThanOrEqual(1);

    for (const row of table) {
      const prepared = prepareGeminiWebRequest(
        {
          model: "gemini-web/gemini-4-neon",
          stream: true,
          tools: TOOLS,
          ...(row.tool_choice !== undefined ? { tool_choice: row.tool_choice } : {}),
          messages: BASE_HISTORY,
        },
        MODEL,
      );
      expect(prepared.useXmlDecode).toBe(row.expectUseXml);
      expect(prepared.resumeKey).toBe(baseline.resumeKey);
      expect(prepared.resumeCandidates).toEqual(baseline.resumeCandidates);
      if (row.expectDirective) {
        expect(prepared.turnDirective.length).toBeGreaterThan(0);
        if (row.directiveContains) expect(prepared.turnDirective).toContain(row.directiveContains);
      } else {
        expect(prepared.turnDirective).toBe("");
      }
    }
  });

  test("tool_choice='none' disables XML decode with empty turnDirective; unknown named tool throws", () => {
    const nonePrepared = prepareGeminiWebRequest(
      { model: "gemini-web/gemini-4-neon", stream: true, tools: TOOLS, tool_choice: "none", messages: BASE_HISTORY },
      MODEL,
    );
    expect(nonePrepared.useXmlDecode).toBe(false);
    expect(nonePrepared.turnDirective).toBe("");

    expect(() =>
      prepareGeminiWebRequest(
        {
          model: "gemini-web/gemini-4-neon",
          stream: true,
          tools: TOOLS,
          tool_choice: { type: "function", function: { name: "nonexistent_tool" } },
          messages: BASE_HISTORY,
        },
        MODEL,
      ),
    ).toThrow(/nonexistent_tool/);
  });
});
