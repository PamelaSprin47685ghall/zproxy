import { describe, expect, test } from "bun:test";
import { createChannelSessionDriver, dispatchWorkerTurn, isSybillRefusalText } from "./features/gemini-common/session-driver.mjs";
import { guardNativeStream } from "./features/gemini-remote/request.mjs";

function makeSseResponse(frames) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function make409(code, message = "sybill") {
  return new Response(JSON.stringify({ error: { type: "conflict_error", code, message } }), {
    status: 409,
    headers: { "content-type": "application/json" },
  });
}

function makeArgs(sessionDriver, currentWorker, messages, { native = true, safeLimit = 400, chunkBudget = 320 } = {}) {
  return {
    currentWorker,
    controller: new AbortController(),
    settings: { continueSession: true, sessionTtlMs: 30 * 60 * 1000, saveHistory: false },
    scope: { name: "default" },
    model: { id: "gemini-4-neon", upstreamId: "gemini-4-neon" },
    modelAlias: "gemini-4-neon",
    prepared: {
      messages,
      tools: [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }],
      activeTools: [],
      useXmlDecode: false,
    },
    account: { id: "acc1" },
    handleId: "acc1",
    sessionDriver,
    native,
    safeLimit,
    chunkBudget,
    guardStream: native ? (res) => guardNativeStream(res) : null,
  };
}

describe("mac-native sybill refusal full-history chunked rebuild retry", () => {
  test("isSybillRefusalText matches 3p...sybil(l) variants only", () => {
    expect(isSybillRefusalText("Blocked by 3p_tool_sybill_policy.")).toBe(true);
    expect(isSybillRefusalText("status POLICY_DECISION_DENY")).toBe(true);
    expect(isSybillRefusalText("3p_tool_sybil_policy")).toBe(false);
    expect(isSybillRefusalText("policy_decision_deny")).toBe(false);
    expect(isSybillRefusalText("3P-SYBILL")).toBe(false);
    expect(isSybillRefusalText("Normal reply")).toBe(false);
  });

  test("409 sybill_refusal invalidates poisoned session and rebuilds via full-history prefix chunks", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seen = [];
    let call = 0;
    const worker = {
      async chat(payload) {
        call += 1;
        seen.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"turn1 ok"}}]}\n\n',
            'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: {"zproxy_session":{"cid":"c_poison","rid":"r_1","rcid":"rc_1"}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (call === 2) {
          return make409("sybill_refusal", "upstream returned 3p sybill refusal without tool calls");
        }
        return makeSseResponse([
          'data: {"id":"c3","choices":[{"index":0,"delta":{"role":"assistant","content":"rebuilt ok"}}]}\n\n',
          'data: {"id":"c3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"zproxy_session":{"cid":"c_fresh","rid":"r_3","rcid":"rc_3"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const msg1 = [{ role: "user", content: "A".repeat(260) }];
    const r1 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, msg1));
    await r1.reply.text();
    expect(seen[0].allow_sybill_retry).toBe(true);

    const msg2 = [
      { role: "user", content: "A".repeat(260) },
      { role: "assistant", content: "turn1 ok" },
      { role: "user", content: "B".repeat(260) },
    ];
    const r2 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, msg2));
    const body2 = await r2.reply.text();

    expect(call).toBe(3);
    expect(seen[1].session_anchor?.cid).toBe("c_poison");
    expect(seen[1].allow_sybill_retry).toBe(true);
    // Retry must be fresh full-history chunked rebuild with allow_sybill_retry disabled.
    expect(seen[2].session_anchor).toBeUndefined();
    expect(seen[2].allow_sybill_retry).toBeUndefined();
    expect(Array.isArray(seen[2].prefix_chunks) && seen[2].prefix_chunks.length > 0).toBe(true);
    expect(body2).toContain("rebuilt ok");
    expect(body2).not.toContain("sybill");
  });

  test("in-stream zproxy_sybill_refusal after thought rebuilds seamlessly and passes guardNativeStream", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seen = [];
    let call = 0;
    const worker = {
      async chat(payload) {
        call += 1;
        seen.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Thinking..."}}]}\n\n',
            'data: {"id":"c1","zproxy_sybill_refusal":true}\n\n',
            'data: {"id":"c1","zproxy_session":{"cid":"c_poison","rid":"r_1","rcid":"rc_1"}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"id":"c2","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
          'data: {"id":"c2","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}\n\n',
          'data: {"id":"c2","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"id":"c2","zproxy_session":{"cid":"c_fresh","rid":"r_2","rcid":"rc_2"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const msgs = [
      { role: "user", content: "X".repeat(260) },
      { role: "assistant", content: "Y".repeat(260) },
      { role: "user", content: "run ls" },
    ];
    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, msgs));
    const body = await res.reply.text();

    expect(call).toBe(2);
    expect(seen[1].session_anchor).toBeUndefined();
    expect(seen[1].allow_sybill_retry).toBeUndefined();
    expect(Array.isArray(seen[1].prefix_chunks) && seen[1].prefix_chunks.length > 0).toBe(true);
    expect(body).not.toContain("zproxy_sybill_refusal");
    expect(body).toContain('"finish_reason":"tool_calls"');
    expect(body.match(/"finish_reason"/g)?.length).toBe(1);
  });

  test("in-stream text with 0 tool calls matching 3p...sybill triggers full-history rebuild", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seen = [];
    let call = 0;
    const worker = {
      async chat(payload) {
        call += 1;
        seen.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"Sorry, blocked by 3p_tool_sybill_policy."}}]}\n\n',
            'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
            'data: {"id":"c1","zproxy_session":{"cid":"c_poison","rid":"r_1","rcid":"rc_1"}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"id":"c2","choices":[{"index":0,"delta":{"role":"assistant","content":"Here is the real answer."}}]}\n\n',
          'data: {"id":"c2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"id":"c2","zproxy_session":{"cid":"c_fresh","rid":"r_2","rcid":"rc_2"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const msgs = [
      { role: "user", content: "P".repeat(260) },
      { role: "assistant", content: "Q".repeat(260) },
      { role: "user", content: "help" },
    ];
    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, msgs));
    const body = await res.reply.text();

    expect(call).toBe(2);
    expect(seen[1].session_anchor).toBeUndefined();
    expect(seen[1].allow_sybill_retry).toBeUndefined();
    expect(Array.isArray(seen[1].prefix_chunks) && seen[1].prefix_chunks.length > 0).toBe(true);
    expect(body).toContain("Here is the real answer.");
    expect(body).not.toContain("3p_tool_sybill_policy");
    expect(body).not.toContain("Sorry, blocked");
    expect(body.match(/"finish_reason"/g)?.length).toBe(1);
  });

  test("mac-native reply WITH tool calls + 3p...sybill text does NOT retry", async () => {
    const sessionDriver = createChannelSessionDriver();
    let call = 0;
    const worker = {
      async chat() {
        call += 1;
        return makeSseResponse([
          'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"Checking 3p_tool_sybill_policy"}} ]}\n\n',
          'data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"bash","arguments":"{}"}}]}}]}\n\n',
          'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"id":"c1","zproxy_session":{"cid":"c_1","rid":"r_1","rcid":"rc_1"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }]));
    const body = await res.reply.text();
    expect(call).toBe(1);
    expect(body).toContain('"finish_reason":"tool_calls"');
  });

  test("mac-native reply with 0 tool calls + normal text does NOT retry", async () => {
    const sessionDriver = createChannelSessionDriver();
    let call = 0;
    const worker = {
      async chat() {
        call += 1;
        return makeSseResponse([
          'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"All good!"}}]}\n\n',
          'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"id":"c1","zproxy_session":{"cid":"c_1","rid":"r_1","rcid":"rc_1"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }]));
    const body = await res.reply.text();
    expect(call).toBe(1);
    expect(body).toContain("All good!");
  });

  test("bounded retry stops after 1 rebuild if upstream still returns 3p...sybill", async () => {
    const sessionDriver = createChannelSessionDriver();
    let call = 0;
    const worker = {
      async chat() {
        call += 1;
        return makeSseResponse([
          'data: {"id":"c' + call + '","choices":[{"index":0,"delta":{"role":"assistant","content":"Still blocked by 3p_tool_sybill_policy."}}]}\n\n',
          'data: {"id":"c' + call + '","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"id":"c' + call + '","zproxy_session":{"cid":"c_' + call + '","rid":"r_' + call + '","rcid":"rc_' + call + '" }}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }]));
    const body = await res.reply.text();
    expect(call).toBe(2);
    expect(body.match(/Still blocked by 3p_tool_sybill_policy\./g)?.length).toBe(1);
    expect(body.match(/"finish_reason"/g)?.length).toBe(1);
  });

  test("non-native mode does NOT retry on 3p...sybill", async () => {
    const sessionDriver = createChannelSessionDriver();
    let call = 0;
    const worker = {
      async chat() {
        call += 1;
        return makeSseResponse([
          'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":"Blocked by 3p_tool_sybill_policy."}}]}\n\n',
          'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: {"id":"c1","zproxy_session":{"cid":"c_1","rid":"r_1","rcid":"rc_1"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }], { native: false }));
    await res.reply.text();
    expect(call).toBe(1);
  });

  test("multi-chunk in-stream sybill refusal withholds all prose, emits clean tool_calls on rebuild, and preserves trie match", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seen = [];
    let call = 0;
    const worker = {
      async chat(payload) {
        call += 1;
        seen.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Checking..."}}]}\n\n',
            'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"First chunk of long prose before mention. "}}]}\n\n',
            'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Later hit 3p_tool_sybill_policy and POLICY_DECISION_DENY."}}]}\n\n',
            'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: {"id":"c1","zproxy_session":{"cid":"c_poison","rid":"r_1","rcid":"rc_1"}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"id":"c2","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}\n\n',
          'data: {"id":"c2","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"id":"c2","zproxy_session":{"cid":"c_fresh","rid":"r_2","rcid":"rc_2","parked_turn_id":"pt_2"}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const msgs = [
      { role: "user", content: "P".repeat(260) },
      { role: "assistant", content: "Q".repeat(260) },
      { role: "user", content: "run ls" },
    ];
    const res = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, msgs));
    const body = await res.reply.text();

    expect(call).toBe(2);
    expect(body).toContain("Checking...");
    expect(body).toContain('"finish_reason":"tool_calls"');
    expect(body).not.toContain("3p_tool_sybill_policy");
    expect(body).not.toContain("First chunk of long prose");

    const nextMsgs = [
      ...msgs,
      { role: "assistant", content: "", tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: '{"cmd":"ls"}' } }] },
      { role: "tool", tool_call_id: "tc1", name: "bash", content: "file.txt" },
    ];
    const plan = sessionDriver.planTurn({
      sessionScope: "default",
      accountHandle: "acc1",
      modelId: "gemini-4-neon",
      messages: nextMsgs,
      native: true,
      tools: [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }],
    });
    expect(plan.action).toBe("parked_resume");
    expect(plan.parked?.turnId).toBe("pt_2");
  });
});
