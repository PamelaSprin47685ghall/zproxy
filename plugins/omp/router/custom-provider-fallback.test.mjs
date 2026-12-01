import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCustomProviderFallback } from "./custom-provider-fallback.mjs";

const QUOTA_TEXT =
  "You have insufficient credits to make this request. Please purchase more credits to continue using the service.";

function makeContext() {
  const dir = mkdtempSync(join(tmpdir(), "cpf-test-"));
  const tokenPath = join(dir, "token");
  writeFileSync(tokenPath, "test-admin-token");
  return { tokenPath };
}

function makeConfigured(api = "openai-completions") {
  return new Map([
    [
      "testp/m",
      {
        descriptor: {
          name: "testp",
          api,
          baseUrl: "https://upstream.example/v1",
          apiKey: "upstream-key",
          models: [{ id: "m" }],
        },
        model: { id: "m" },
        base: new URL("https://upstream.example/v1"),
      },
    ],
  ]);
}

function makeRequest() {
  return new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-admin-token" },
    body: JSON.stringify({ model: "testp/m", messages: [{ role: "user", content: "hi" }] }),
  });
}

function makeFallback(fetchImpl) {
  const { tokenPath } = makeContext();
  const inner = () => new Response("inner", { status: 418 });
  return withCustomProviderFallback(inner, {
    tokenPath,
    fetchImpl,
    configured: makeConfigured(),
    nativeRegistered: () => false,
  });
}

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a non-ok quota-worded upstream reply keeps quota classification and returns redacted upstream text", async () => {
  const upstreamBody = {
    error: {
      type: "insufficient_quota",
      message: `${QUOTA_TEXT} for billing@example.com token Bearer sk-secret1234567890`,
    },
  };
  const fallback = makeFallback(async () => jsonResponse(400, upstreamBody));
  const response = await fallback(makeRequest(), null);
  expect([402, 429]).toContain(response.status);
  const body = await response.json();
  expect(body.error.type).toBe("insufficient_quota");
  expect(body.error.message).toContain(QUOTA_TEXT);
  expect(body.error.message).not.toContain("billing@example.com");
  expect(body.error.message).not.toContain("sk-secret1234567890");
});

test("a non-quota upstream failure preserves real status and redacted upstream message", async () => {
  const fallback = makeFallback(async () =>
    jsonResponse(500, { error: { message: "backend overloaded on projects/priv-123" } }),
  );
  const response = await fallback(makeRequest(), null);
  expect(response.status).toBe(500);
  const body = await response.json();
  expect(body.error.type).toBe("upstream_error");
  expect(body.error.message).toContain("backend overloaded");
  expect(body.error.message).not.toContain("priv-123");
});

test("a fetch exception includes redacted error detail", async () => {
  const fallback = makeFallback(async () => {
    throw new Error("ECONNREFUSED for user@example.com");
  });
  const response = await fallback(makeRequest(), null);
  expect(response.status).toBe(502);
  const body = await response.json();
  expect(body.error.type).toBe("upstream_error");
  expect(body.error.message).toContain("ECONNREFUSED");
  expect(body.error.message).not.toContain("user@example.com");
});

test("responsesSseAsChat preserves tool calls across sparse indices, omitted deltas/added, suffix top-ups, and response.output[]", async () => {
  const { responsesSseAsChat } = await import("./protocol-codec.mjs");
  const sseBody = (events) => new Response(
    events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  const parseChatSse = async (res) => {
    const text = await res.text();
    const calls = new Map();
    let finishReason = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const line = block.split(/\r?\n/).find(l => l.startsWith("data:"));
      if (!line) continue;
      const raw = line.slice(5).trimStart();
      if (raw === "[DONE]") continue;
      const chunk = JSON.parse(raw);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      for (const tc of choice.delta?.tool_calls ?? []) {
        const cur = calls.get(tc.index) ?? { index: tc.index, id: "", name: "", arguments: "", idFrames: 0, nameFrames: 0 };
        if (tc.id) { cur.id += tc.id; cur.idFrames++; }
        if (tc.function?.name) { cur.name += tc.function.name; cur.nameFrames++; }
        if (typeof tc.function?.arguments === "string") cur.arguments += tc.function.arguments;
        calls.set(tc.index, cur);
      }
    }
    return { finishReason, calls: [...calls.values()].sort((a, b) => a.index - b.index) };
  };

  const transformed = responsesSseAsChat(sseBody([
    // Reasoning occupies output_index 0; first function_call at output_index 1 must get contiguous index 0.
    { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_0" } },
    { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: '{"path":"RE' },
    { type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_1", arguments: "" },
    { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"README.md"}' } },
    // Call 2: no deltas at all (only added + output_item.done)
    { type: "response.output_item.added", output_index: 2, item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "pwd", arguments: "" } },
    { type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "pwd", arguments: "{}" } },
    // Call 3: appears only in response.completed.response.output[]
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          { type: "function_call", id: "fc_3", call_id: "call_3", name: "bash", arguments: '{"cmd":"ls"}' },
        ],
      },
    },
  ]), "muse-ember-1.0");

  const parsed = await parseChatSse(transformed);
  expect(parsed.finishReason).toBe("tool_calls");
  expect(parsed.calls.map(c => c.index)).toEqual([0, 1, 2]);
  expect(parsed.calls[0].id).toBe("call_1");
  expect(parsed.calls[0].name).toBe("read");
  expect(parsed.calls[0].idFrames).toBe(1);
  expect(parsed.calls[0].nameFrames).toBe(1);
  expect(JSON.parse(parsed.calls[0].arguments)).toEqual({ path: "README.md" });
  expect(parsed.calls[1].name).toBe("pwd");
  expect(JSON.parse(parsed.calls[1].arguments)).toEqual({});
  expect(parsed.calls[2].name).toBe("bash");
  expect(JSON.parse(parsed.calls[2].arguments)).toEqual({ cmd: "ls" });
});
