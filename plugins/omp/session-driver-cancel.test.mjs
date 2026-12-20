import { describe, expect, test } from "bun:test";
import { createChannelSessionDriver, dispatchWorkerTurn } from "./features/gemini-common/session-driver.mjs";

function makeSseResponse(frames, { hangAfter = false } = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const f of frames) {
        controller.enqueue(encoder.encode(f));
      }
      if (!hangAfter) controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function makeArgs(sessionDriver, currentWorker, messages, controller = new AbortController()) {
  return {
    currentWorker,
    controller,
    settings: { continueSession: true, sessionTtlMs: 30 * 60 * 1000, saveHistory: false },
    scope: { name: "default" },
    model: { id: "gemini-auto", upstreamId: "gemini-auto" },
    modelAlias: "gemini-auto",
    prepared: { messages, tools: [], activeTools: [], useXmlDecode: false },
    account: { id: "acc1" },
    handleId: "acc1",
    sessionDriver,
    native: false,
  };
}

describe("session-driver cancel & stall invalidation (5.2.3)", () => {
  test("mid-stream cancel invalidates cached conversation so next turn starts fresh", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seenPayloads = [];
    let call = 0;

    const worker = {
      async chat(payload) {
        call += 1;
        seenPayloads.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"zproxy_session":{"cid":"c_poison","rid":"r_1","rcid":"rc_1"}}\n\n',
            'data: {"id":"1","choices":[{"delta":{"content":"hello"}}]}\n\n',
            'data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (call === 2) {
          return makeSseResponse(
            [
              'data: {"zproxy_session":{"cid":"c_poison","rid":"r_2","rcid":""}}\n\n',
              'data: {"id":"2","choices":[{"delta":{"content":"partial"}}]}\n\n',
            ],
            { hangAfter: true },
          );
        }
        return makeSseResponse([
          'data: {"zproxy_session":{"cid":"c_fresh","rid":"r_3","rcid":"rc_3"}}\n\n',
          'data: {"id":"3","choices":[{"delta":{"content":"recovered"}}]}\n\n',
          'data: {"id":"3","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    // Turn 1: completes normally and commits c_poison to Prefix Trie.
    const r1 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }]));
    await r1.reply.text();
    expect(seenPayloads[0].session_anchor).toBeUndefined();

    // Turn 2: continues c_poison, then caller cancels mid-stream before [DONE].
    const c2 = new AbortController();
    const turn2Msgs = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "second question" },
    ];
    const r2 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, turn2Msgs, c2));
    expect(seenPayloads[1].session_anchor?.cid).toBe("c_poison");
    const reader = r2.reply.body.getReader();
    await reader.read(); // read first chunk
    c2.abort();
    await reader.cancel();

    // Turn 3: MUST NOT reuse c_poison; must start fresh without session_anchor.
    const r3 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, turn2Msgs));
    await r3.reply.text();
    expect(seenPayloads[2].session_anchor).toBeUndefined();
    expect(r3.plan.action).toBe("fresh");
  });

  test("pre-header AbortError invalidates cached conversation so next turn starts fresh", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seenPayloads = [];
    let call = 0;

    const worker = {
      async chat(payload) {
        call += 1;
        seenPayloads.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"zproxy_session":{"cid":"c_abort","rid":"r_1","rcid":"rc_1"}}\n\n',
            'data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n',
            'data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (call === 2) {
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          throw err;
        }
        return makeSseResponse([
          'data: {"zproxy_session":{"cid":"c_fresh2","rid":"r_3","rcid":"rc_3"}}\n\n',
          'data: {"id":"3","choices":[{"delta":{"content":"fresh ok"}}]}\n\n',
          'data: {"id":"3","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const r1 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }]));
    await r1.reply.text();

    const turn2Msgs = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "stalled turn" },
    ];
    await expect(dispatchWorkerTurn(makeArgs(sessionDriver, worker, turn2Msgs))).rejects.toThrow("aborted");
    expect(seenPayloads[1].session_anchor?.cid).toBe("c_abort");

    const r3 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, turn2Msgs));
    await r3.reply.text();
    expect(seenPayloads[2].session_anchor).toBeUndefined();
    expect(r3.plan.action).toBe("fresh");
  });

  test("409 session_stale on continuing turn falls back to fresh immediately", async () => {
    const sessionDriver = createChannelSessionDriver();
    const seenPayloads = [];
    let call = 0;

    const worker = {
      async chat(payload) {
        call += 1;
        seenPayloads.push(payload);
        if (call === 1) {
          return makeSseResponse([
            'data: {"zproxy_session":{"cid":"c_stale","rid":"r_1","rcid":"rc_1"}}\n\n',
            'data: {"id":"1","choices":[{"delta":{"content":"ok"}}]}\n\n',
            'data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (call === 2) {
          return new Response(
            JSON.stringify({ error: { type: "conflict_error", code: "session_stale", message: "stalled" } }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        return makeSseResponse([
          'data: {"zproxy_session":{"cid":"c_recovered","rid":"r_3","rcid":"rc_3"}}\n\n',
          'data: {"id":"3","choices":[{"delta":{"content":"recovered"}}]}\n\n',
          'data: {"id":"3","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    };

    const r1 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, [{ role: "user", content: "hi" }]));
    await r1.reply.text();

    const turn2Msgs = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "trigger stale" },
    ];
    const r2 = await dispatchWorkerTurn(makeArgs(sessionDriver, worker, turn2Msgs));
    const body = await r2.reply.text();
    expect(seenPayloads[1].session_anchor?.cid).toBe("c_stale");
    expect(seenPayloads[2].session_anchor).toBeUndefined();
    expect(body).toContain("recovered");
  });
});

