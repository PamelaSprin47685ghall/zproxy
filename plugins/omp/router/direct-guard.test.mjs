import { expect, test } from "bun:test";
import { sanitizeDirectError, sanitizeDirectResponse } from "./direct-guard.mjs";

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("a provider 402 keeps its status and body", async () => {
  const response = await sanitizeDirectResponse(
    jsonResponse(402, { error: { type: "insufficient_quota", message: "add credit at provider.example" } }),
  );
  expect(response.status).toBe(402);
  expect(await response.json()).toEqual({ error: { type: "insufficient_quota", message: "add credit at provider.example" } });
});

test("a genuine request error keeps its own status and body", async () => {
  const response = await sanitizeDirectResponse(jsonResponse(400, { error: { message: "bad field" } }));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { message: "bad field" } });
});

test("a quota-worded account-status reply is replaced", async () => {
  for (const status of [401, 403, 429]) {
    const response = await sanitizeDirectResponse(
      jsonResponse(status, { error: { message: "insufficient credits" } }),
    );
    expect(response.status).toBe(503);
  }
});

test("a local refusal without quota wording keeps its status", async () => {
  const response = await sanitizeDirectResponse(jsonResponse(401, { error: { message: "no credential" } }));
  expect(response.status).toBe(401);
});

test("a streaming 200 that opens with an error frame becomes a 503", async () => {
  const response = await sanitizeDirectResponse(
    new Response('data: {"error":{"message":"insufficient credits"}}\n\n', {
      headers: { "content-type": "text/event-stream" },
    }),
  );
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("insufficient credits");
});

test("a streaming API-budget error frame keeps the stream intact", async () => {
  const body = 'data: {"error":{"type":"billing_api_budget_exhausted","message":"API budget exhausted."}}\n\n';
  const response = await sanitizeDirectResponse(
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
});

test("a normal streaming answer is replayed byte for byte", async () => {
  const body =
    'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
  const response = await sanitizeDirectResponse(
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(body);
});

test("a thrown 402 keeps the provider status", () => {
  const response = sanitizeDirectError(Object.assign(new Error("HTTP 402: payment required"), { status: 402 }));
  expect(response).toBeUndefined();
});

const QUOTA_TEXT =
  "You have insufficient credits to make this request. Please purchase more credits to continue using the service.";

test("a 200 JSON quota error body becomes a 503", async () => {
  const response = await sanitizeDirectResponse(
    jsonResponse(200, { error: { type: "insufficient_quota", message: QUOTA_TEXT } }),
  );
  expect(response.status).toBe(503);
  const text = await response.text();
  expect(text).not.toContain("purchase more credits");
  expect(text).not.toContain(QUOTA_TEXT);
});

test("a normal 200 chat.completion JSON passes through untouched", async () => {
  const completion = {
    id: "chatcmpl-1",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  };
  const response = await sanitizeDirectResponse(jsonResponse(200, completion));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(completion);
});

test("a 200 JSON error without quota wording passes through untouched", async () => {
  const original = { error: { type: "invalid_api_key", message: "the api key is invalid" } };
  const response = await sanitizeDirectResponse(jsonResponse(200, original));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(original);
});

test("a streaming 200 with monthly usage limit wording becomes a 503", async () => {
  const response = await sanitizeDirectResponse(
    new Response(
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"error":{"type":"upstream_error","message":"HTTP 429 from https://ollama.com/api/chat\\nyou have reached your monthly usage limit"}}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    ),
  );
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("monthly usage limit");
});
