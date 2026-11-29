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

test("a non-ok quota-worded upstream reply becomes a quota signal, not a generic 502", async () => {
  const upstreamBody = { error: { type: "insufficient_quota", message: QUOTA_TEXT } };
  const fallback = makeFallback(async () => jsonResponse(400, upstreamBody));
  const response = await fallback(makeRequest(), null);
  expect([402, 429]).toContain(response.status);
  const body = await response.json();
  expect(body.error.type).toBe("insufficient_quota");
  // The provider's own text never crosses the boundary.
  expect(JSON.stringify(body)).not.toContain("purchase more credits");
  expect(JSON.stringify(body)).not.toContain(QUOTA_TEXT);
});

test("a non-quota upstream failure keeps the generic 502 shape", async () => {
  const fallback = makeFallback(async () => jsonResponse(500, { error: { message: "internal error" } }));
  const response = await fallback(makeRequest(), null);
  expect(response.status).toBe(502);
  const body = await response.json();
  expect(body.error.type).toBe("upstream_error");
});
