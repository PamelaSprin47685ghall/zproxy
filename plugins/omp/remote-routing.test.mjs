import { expect, test } from "bun:test";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createRemoteGateway } from "./remote.mjs";
import { excludeBlockedAccounts, unpackRoutingResponse, packRoutingResponse, prioritizeDirectAccounts,
  antigravitySchedulable, planWithDirectRoutes, dropPrivateHeaders,
  planProvidersOfRoutes, createAccountCooldowns } from "./remote-routing.mjs";
import { markGatewayRequestRejected, VERDICT_SOURCE } from "./router/attempt.mjs";
import { GatewayDispatcher } from "./router/dispatcher.mjs";
import { formatForPath } from "./router/formats.mjs";
import { HealthRegistry } from "./router/health.mjs";
import { LazyRouter } from "./router/router.mjs";

test("filtering drops only the benched account of a candidate list", () => {
  let now = 1_000;
  const cooldowns = createAccountCooldowns({ now: () => now });
  const candidates = [
    { provider: "ag", account: 1, model: "m" },
    { provider: "ag", account: 2, model: "m" },
    { provider: "other", account: 1, model: "m" },
  ];
  cooldowns.block("ag", 1);
  // The cooldown names one account inside one provider, so the same id under
  // another provider keeps serving.
  expect(excludeBlockedAccounts(candidates, cooldowns).map((c) => `${c.provider}/${c.account}`))
    .toEqual(["ag/2", "other/1"]);
  now += 30 * 60_000;
  expect(excludeBlockedAccounts(candidates, cooldowns)).toHaveLength(3);
});

test("an account-level refusal benches the whole account until its interval ends", () => {
  let now = 1_000;
  const cooldowns = createAccountCooldowns({ now: () => now });
  cooldowns.block("provider", 7);
  expect(cooldowns.blocked("provider", 7)).toBe(true);
  // Another account of the same provider stays usable.
  expect(cooldowns.blocked("provider", 8)).toBe(false);
  // The interval is the routing layer's usual one.
  now += 30 * 60_000 - 1;
  expect(cooldowns.blocked("provider", 7)).toBe(true);
  now += 1;
  expect(cooldowns.blocked("provider", 7)).toBe(false);
});

test("a second refusal extends the bench and a shorter one cannot cut it", () => {
  let now = 1_000;
  const cooldowns = createAccountCooldowns({ now: () => now });
  cooldowns.block("provider", 7);
  now += 10 * 60_000;
  cooldowns.block("provider", 7);
  now += 30 * 60_000 - 1;
  expect(cooldowns.blocked("provider", 7)).toBe(true);
  cooldowns.block("provider", 7, 1_000);
  expect(cooldowns.blocked("provider", 7)).toBe(true);
  now += 1_000;
  expect(cooldowns.blocked("provider", 7)).toBe(false);
});

const encoder = new TextEncoder();
const payload = 'data: {"choices":[{"index":0,"delta":{"content":"raw answer"},"finish_reason":null}]}\n\n'
  + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n'
  + "data: [DONE]\n\n";

function framed(metadata, raw) {
  const json = encoder.encode(JSON.stringify(metadata));
  const prefix = new Uint8Array(4 + json.length);
  new DataView(prefix.buffer).setUint32(0, json.length);
  prefix.set(json, 4);
  return new Response(new ReadableStream({ start(target) {
    // Deliberately split both the length and JSON, then combine the last JSON byte with raw data.
    target.enqueue(prefix.subarray(0, 2));
    target.enqueue(prefix.subarray(2, prefix.length - 1));
    target.enqueue(new Uint8Array([prefix.at(-1), ...encoder.encode(raw)]));
    target.close();
  } }), { headers: { "x-zproxy-decode": "1", "content-type": "text/event-stream" } });
}

test("routing metrics see only raw bytes and public alias rewriting never changes provider bytes", async () => {
  const meta = { decoder: "omp-response", version: 2, modelAlias: "模型/model", recipe: "{}" };
  const unpacked = await unpackRoutingResponse(framed(meta, payload));
  expect(unpacked.headers.get("x-zproxy-private-metadata")).toBeTruthy();
  const packed = await packRoutingResponse(unpacked, "lazy/公共");
  expect(packed.headers.has("x-zproxy-private-metadata")).toBe(false);
  const bytes = new Uint8Array(await packed.arrayBuffer());
  const length = new DataView(bytes.buffer).getUint32(0);
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4, length + 4))).modelAlias).toBe("lazy/公共");
  expect(new TextDecoder().decode(bytes.subarray(length + 4))).toBe(payload);
});

test("routing metadata bounds cancel the raw body", async () => {
  let canceled = false;
  const response = new Response(new ReadableStream({ start(target) { target.enqueue(new Uint8Array([0, 1, 0, 0])); },
    cancel() { canceled = true; } }), { headers: { "x-zproxy-decode": "1" } });
  await expect(unpackRoutingResponse(response)).rejects.toThrow("exceeds its limit");
  expect(canceled).toBe(true);
});

test("a routing prefix failure releases the response and long aliases remain local", async () => {
  let canceled = false;
  const broken = new Response(new ReadableStream({ cancel() { canceled = true; } }),
    { headers: { "x-zproxy-private-metadata": Buffer.from("invalid json").toString("base64url") } });
  await expect(packRoutingResponse(broken, "public")).rejects.toThrow();
  expect(canceled).toBe(true);
  const unpacked = await unpackRoutingResponse(framed({ decoder: "omp-response", version: 2 }, payload));
  const packed = await packRoutingResponse(unpacked, "界".repeat(43));
  const bytes = new Uint8Array(await packed.arrayBuffer());
  const length = new DataView(bytes.buffer).getUint32(0);
  expect(JSON.parse(new TextDecoder().decode(bytes.subarray(4, length + 4))).modelAlias).toBe("");
});

test("original lazy policy fails over using shared server state and preserves raw SSE", async () => {
  const folder = await mkdtemp(join(tmpdir(), "zproxy-routing-"));
  let gateway;
  const calls = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    calls.push({ model: body.model, auth: request.headers.get("authorization") });
    if (body.model === "unavailable") return Response.json({ error: { message: "insufficient_quota" } }, { status: 429 });
    return new Response(payload, { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const model = id => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: { fixture: { api: "openai-completions",
      baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "server-route-secret", models: [model("unavailable"), model("good")] } } }));
    await writeFile(join(folder, "routes.json"), JSON.stringify({ contextWindow: 8192, maxOutputTokens: 1024,
      peakWindows: [{ from: "00:00", to: "24:00" }],
      routes: { "lazy/public": { graph: { type: "fallback", children: [
        { type: "model", model: "fixture/unavailable" }, { type: "model", model: "fixture/good" },
      ] } } } }));
    const shimsConfig = join(folder, "shims.json");
    await writeFile(shimsConfig, JSON.stringify({ version: 2, stateDbPath: join(folder, "routing.sqlite"),
      features: { "lazy-router": { enabled: true, routesFile: "routes.json", store: "sqlite", headerTimeoutMs: 3000 },
        "plugin-bridge": { enabled: false }, "kiro-credential-sync": { enabled: false } } }));
    gateway = await createRemoteGateway({ version: 1, authDatabase: join(folder, "auth.db"), modelsFile, shimsConfig,
      discovery: "offline", headerTimeoutMs: 3000 }, { fetch });
    const invoke = async id => {
      const response = await gateway.handle(new Request("http://private/v1/chat/completions", { method: "POST", headers: {
        "content-type": "application/json", "x-zproxy-user-id": id.repeat(32),
        "x-zproxy-user-nickname": Buffer.from("Route user").toString("base64url"),
      }, body: JSON.stringify({ model: "lazy/public", messages: [{ role: "user", content: "hello" }], stream: true }) }));
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(response.status).toBe(200);
      expect(response.headers.has("x-zproxy-private-metadata")).toBe(false);
      const length = new DataView(bytes.buffer).getUint32(0);
      const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(4, length + 4)));
      expect(metadata.modelAlias).toBe("lazy/public");
      expect(JSON.parse(metadata.recipe).id).toBe("good");
      expect(new TextDecoder().decode(bytes.subarray(length + 4))).toBe(payload);
      expect(JSON.stringify(metadata)).not.toContain("server-route-secret");
    };
    await invoke("a");
    const failedCalls = calls.filter(call => call.model === "unavailable").length;
    expect(failedCalls).toBeGreaterThan(0);
    await invoke("b");
    expect(calls.filter(call => call.model === "unavailable").length).toBe(failedCalls);
    expect(calls.every(call => call.auth === "Bearer server-route-secret")).toBe(true);
  } finally { await gateway?.close(); server.stop(true); await rm(folder, { recursive: true, force: true }); }
}, 20000);

test("lazy router fails over past 200 SSE monthly-usage and insufficient-credits errors and cools both for 30 minutes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "zproxy-sse-quota-failover-"));
  let gateway;
  const calls = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.json();
      calls.push({ path, model: body.model });
      if (path === "/api/chat") {
        // Native ollama-chat path: 429 monthly usage limit -> server.ts encodes it
        // inside a 200 SSE stream after an assistant-role preamble chunk.
        return new Response(
          "you (fixture) have reached your monthly usage limit, upgrade for higher limits or add usage credits",
          { status: 429, headers: { "retry-after": "1800" } },
        );
      }
      if (body.model === "credits-spent") {
        // OpenAI-compat raw-handoff path: 200 SSE error frame with credit exhaustion wording.
        return new Response(
          `data: ${JSON.stringify({
            error: {
              type: "upstream_error",
              message:
                "You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
            },
          })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(payload, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    const model = id => ({
      id, name: id, reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({
      providers: {
        "ollama-cloud": { baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "ollama-secret" },
        reseller: { api: "openai-completions", baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "reseller-secret", models: [model("credits-spent")] },
        backup: { api: "openai-completions", baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "backup-secret", models: [model("good")] },
      },
    }));
    await writeFile(join(folder, "routes.json"), JSON.stringify({
      contextWindow: 8192,
      maxOutputTokens: 1024,
      peakWindows: [{ from: "00:00", to: "24:00" }],
      routes: {
        "lazy/deepseek": {
          graph: {
            type: "fallback",
            children: [
              { type: "model", model: "ollama-cloud/deepseek-v4.1-flash:1017" },
              { type: "model", model: "reseller/credits-spent" },
              { type: "model", model: "backup/good" },
            ],
          },
        },
      },
    }));
    const shimsConfig = join(folder, "shims.json");
    await writeFile(shimsConfig, JSON.stringify({
      version: 2,
      stateDbPath: join(folder, "routing.sqlite"),
      features: {
        "lazy-router": { enabled: true, routesFile: "routes.json", store: "sqlite", headerTimeoutMs: 5000 },
        "plugin-bridge": { enabled: false },
        "kiro-credential-sync": { enabled: false },
      },
    }));
    gateway = await createRemoteGateway(
      { version: 1, authDatabase: join(folder, "auth.db"), modelsFile, shimsConfig, discovery: "offline", headerTimeoutMs: 5000 },
      { fetch },
    );
    const send = async id => {
      const response = await gateway.handle(new Request("http://private/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-zproxy-user-id": id.repeat(32),
          "x-zproxy-user-nickname": Buffer.from("Route user").toString("base64url"),
        },
        body: JSON.stringify({ model: "lazy/deepseek", messages: [{ role: "user", content: "hello" }], stream: true }),
      }));
      expect(response.status).toBe(200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const length = new DataView(bytes.buffer).getUint32(0);
      const metadata = JSON.parse(new TextDecoder().decode(bytes.subarray(4, length + 4)));
      expect(JSON.parse(metadata.recipe).id).toBe("good");
      expect(new TextDecoder().decode(bytes.subarray(length + 4))).toBe(payload);
    };

    const before = Date.now();
    await send("a");
    expect(calls.map(c => c.model)).toContain("deepseek-v4.1-flash:1017");
    expect(calls.map(c => c.model)).toContain("credits-spent");
    expect(calls.at(-1)?.model).toBe("good");

    const snapshot = JSON.parse(gateway.statusSnapshot());
    const units = snapshot.routes.flatMap(route => (route.channels ?? []).flatMap(channel => channel.units ?? []));
    const cooling = units.filter(unit => unit.health === "cooling");
    expect(cooling.map(u => u.model).sort()).toEqual(["ollama-cloud/deepseek-v4.1-flash:1017", "reseller/credits-spent"]);
    for (const unit of cooling) {
      expect(unit.reason).toMatch(/^quota:/);
      expect(Date.parse(unit.nextProbeAt) - before).toBeGreaterThanOrEqual(29 * 60_000);
    }

    const failedBeforeSecond = calls.filter(c => c.model !== "good").length;
    await send("b");
    expect(calls.filter(c => c.model !== "good").length).toBe(failedBeforeSecond);
  } finally {
    await gateway?.close();
    server.stop(true);
    await rm(folder, { recursive: true, force: true });
  }
}, 20000);

test("direct AG scheduling prefers eligible fresh accounts and skips inaccessible accounts", () => {
  const candidates = [1, 2, 3, 4].map(account => ({ account }));
  const credentials = [
    { id: 1, credential: { type: "oauth", email: "not-in-catalog", expires: 2000 } },
    { id: 2, credential: { type: "oauth", email: "allowed-expired", expires: 999 } },
    { id: 3, credential: { type: "oauth", email: "allowed-fresh", expires: 2000 } },
    { id: 4, credential: { type: "oauth", email: "allowed-fresh-too", expires: 2000 } },
  ];
  const model = { accountAccess: { "allowed-expired": {}, "allowed-fresh": {}, "allowed-fresh-too": {} } };
  expect(prioritizeDirectAccounts(candidates, model, credentials, 1000).map(c => c.account)).toEqual([3, 4, 2]);
});

test("direct route injection keeps a configured route and ignores an unschedulable model", () => {
  const configuredRoutes = { "antigravity-cli/kept": { graph: { type: "fallback", children: [
    { type: "model", model: "fixture/one" }, { type: "model", model: "fixture/two" },
  ] } } };
  const models = [
    { provider: "antigravity-cli", id: "kept", contextWindow: 1000, maxTokens: 100 },
    { provider: "antigravity-cli", id: "added", contextWindow: 2000, maxTokens: 200 },
    { provider: "antigravity-cli", id: "no-window", maxTokens: 200 },
    { provider: "antigravity-cli", id: "zero-tokens", contextWindow: 2000, maxTokens: 0 },
    { provider: "other", id: "ignored", contextWindow: 2000, maxTokens: 200 },
  ];
  expect(antigravitySchedulable(models[2])).toBe(false);
  expect(antigravitySchedulable(models[3])).toBe(false);
  const injected = planWithDirectRoutes(configuredRoutes, models);
  // A configured route keeps its graph: the plan, not the catalog, decides it.
  expect(injected.routes["antigravity-cli/kept"].graph.type).toBe("fallback");
  expect(injected.direct.has("antigravity-cli/kept")).toBe(false);
  expect(injected.routes["antigravity-cli/added"]).toEqual({
    contextWindow: 2000, maxOutputTokens: 200,
    graph: { type: "model", model: "antigravity-cli/added" },
  });
  expect([...injected.direct]).toEqual(["antigravity-cli/added"]);
  // An injected direct route stays callable by name but is never advertised.
  expect([...injected.hidden]).toEqual(["antigravity-cli/added"]);
  // A model the catalog gains later joins its own route on the next compile.
  const later = planWithDirectRoutes(configuredRoutes, [...models,
    { provider: "antigravity-cli", id: "late", contextWindow: 4000, maxTokens: 400 }]);
  expect([...later.direct].sort()).toEqual(["antigravity-cli/added", "antigravity-cli/late"]);
  expect([...later.hidden].sort()).toEqual(["antigravity-cli/added", "antigravity-cli/late"]);
  expect([...planProvidersOfRoutes(later)].sort()).toEqual(["antigravity-cli", "fixture"]);
});

test("a direct provider 402 is retried once and then kept as 402", async () => {
  const folder = await mkdtemp(join(tmpdir(), "zproxy-direct-402-"));
  let gateway;
  try {
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: { fixture: {
      api: "openai-completions", baseUrl: "http://fixture.invalid/v1", apiKey: "fixture-key",
      models: [{ id: "spent", name: "Spent", reasoning: false, input: ["text"],
        contextWindow: 8192, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
    await writeFile(join(folder, "routes.json"), JSON.stringify({ contextWindow: 8192,
      maxOutputTokens: 1024, peakWindows: [{ from: "00:00", to: "24:00" }], routes: {} }));
    const shimsConfig = join(folder, "shims.json");
    await writeFile(shimsConfig, JSON.stringify({ version: 2, stateDbPath: join(folder, "routing.db"),
      features: { "lazy-router": { enabled: true, routesFile: "routes.json", store: "memory",
        headerTimeoutMs: 3000 }, "plugin-bridge": { enabled: false },
      "kiro-credential-sync": { enabled: false } } }));
    let calls = 0;
    gateway = await createRemoteGateway({ version: 1, discovery: "offline",
      authDatabase: join(folder, "auth.db"), modelsFile, shimsConfig,
      headerTimeoutMs: 1000, idleTimeoutMs: 1000 }, {
      async fetch() {
        calls++;
        return Response.json({ error: { type: "insufficient_quota",
          message: "add credit at console.mistral.example" } }, { status: 402 });
      },
    });
    const response = await gateway.handle(new Request("http://private/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-zproxy-user-id": "d".repeat(32),
        "x-zproxy-user-nickname": Buffer.from("Fixture").toString("base64url") },
      body: JSON.stringify({ model: "fixture/spent", stream: true,
        messages: [{ role: "user", content: "hello" }] }),
    }));
    const text = await response.text();
    expect(response.status).toBe(402);
    expect(JSON.parse(text).error.type).toBe("insufficient_quota");
    expect(calls).toBeGreaterThanOrEqual(2);
  } finally { await gateway?.close(); await rm(folder, { recursive: true, force: true }); }
}, 20000);

test("configured rating weights select the upstream model through the gateway", async () => {
  const folder = await mkdtemp(join(tmpdir(), "zproxy-rating-gateway-"));
  const calls = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    calls.push((await request.json()).model);
    return new Response(payload, { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const model = id => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const modelsFile = join(folder, "models.yml");
    await writeFile(modelsFile, JSON.stringify({ providers: { fixture: { api: "openai-completions",
      baseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "fixture-key", models: [model("cheap"), model("rich")] } } }));
    await writeFile(join(folder, "routes.json"), JSON.stringify({ contextWindow: 8192, maxOutputTokens: 1024,
      peakWindows: [{ from: "00:00", to: "24:00" }], routes: { "lazy/public": { graph: { type: "rating", children: [
        { type: "model", model: "fixture/cheap", intelligence: 50, cost: 1 },
        { type: "model", model: "fixture/rich", intelligence: 60, cost: 2 },
      ] } } } }));
    for (const [costWeight, expected] of [[0, "rich"], [40, "cheap"]]) {
      const shimsConfig = join(folder, `shims-${costWeight}.json`);
      await writeFile(shimsConfig, JSON.stringify({ version: 2, stateDbPath: join(folder, `state-${costWeight}.db`),
        features: { "lazy-router": { enabled: true, routesFile: "routes.json", store: "memory",
          headerTimeoutMs: 3000, routing: { temperature: 0, costWeight } },
        "plugin-bridge": { enabled: false }, "kiro-credential-sync": { enabled: false } } }));
      const gateway = await createRemoteGateway({ version: 1, authDatabase: join(folder, `auth-${costWeight}.db`),
        modelsFile, shimsConfig, discovery: "offline", headerTimeoutMs: 3000 }, { fetch });
      try {
        const response = await gateway.handle(new Request("http://private/v1/chat/completions", { method: "POST",
          headers: { "content-type": "application/json", "x-zproxy-user-id": "a".repeat(32),
            "x-zproxy-user-nickname": Buffer.from("Rating user").toString("base64url") },
          body: JSON.stringify({ model: "lazy/public", messages: [{ role: "user", content: "hello" }], stream: true }) }));
        expect(response.status).toBe(200);
        await response.arrayBuffer();
        expect(calls.at(-1)).toBe(expected);
      } finally { await gateway.close(); }
    }
  } finally { server.stop(true); await rm(folder, { recursive: true, force: true }); }
}, 20000);

/** The one direct Antigravity request every classification test sends. */

// An account the upstream withdrew is benched for the whole account, not just
// for the model of that one attempt: the first request fails over to the other
// account, and every later request of any model skips the benched one.

function buildTestRouter({ candidates, catalogMap, runAttemptFn, nowMs = Date.UTC(2026, 11, 1, 0, 0, 0) }) {
  const health = new HealthRegistry({ now: () => nowMs });
  const policy = {
    routeNames: ["lazy/test"],
    modelIdOf: (id) => id,
    displayNameOf: (id) => id,
    contextWindowOf: () => 8192,
    maxOutputTokensOf: () => 1024,
    maxInFlight: () => 0,
    periodAt: () => "peak",
    candidatesFor: () => candidates,
  };
  const catalog = {
    ready: true,
    gatewaySnapshotFresh: true,
    host: new Map(),
    find: (model) => catalogMap[model] ?? { contextWindow: 8192, input: ["text"], baseUrl: "http://fixture.invalid" },
  };
  const dispatcher = { run: runAttemptFn };
  const router = new LazyRouter({
    policy,
    catalog,
    health,
    dispatcher,
    faults: { take: () => undefined },
    emit: () => {},
    settings: { headerTimeoutMs: 1000, probeTimeoutMs: 1000, probeIntervalMs: 60_000 },
    accountDirectory: { version: 1, all: () => [], tierOf: () => null },
    planData: { routes: { "lazy/test": { contextWindow: 8192, maxOutputTokens: 1024 } } },
    now: () => new Date(nowMs),
  });
  return { router, health };
}

async function serveTestRouter(router) {
  const body = { model: "lazy/test", messages: [{ role: "user", content: "hello" }] };
  const request = new Request("http://127.0.0.1/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return router.serve(formatForPath("/v1/chat/completions"), body, request);
}

test("router avoids duplicate provider prefix, skips same model on local 400, and fails over with full attempt aggregation", async () => {
  const called = [];
  const { router } = buildTestRouter({
    candidates: [
      { routeId: "lazy/test", provider: "antigravity-cli", account: 1, unitKey: "antigravity-cli/a1", model: "antigravity-cli/gemini-4-argon", effort: "default" },
      { routeId: "lazy/test", provider: "antigravity-cli", account: 2, unitKey: "antigravity-cli/a2", model: "antigravity-cli/gemini-4-argon", effort: "default" },
      { routeId: "lazy/test", provider: "backup", account: "default", unitKey: "backup/default", model: "bare-model", effort: "default" },
    ],
    catalogMap: {
      "antigravity-cli/gemini-4-argon": { contextWindow: 128_000, input: ["text"], baseUrl: "http://ag.invalid" },
      "bare-model": { contextWindow: 128_000, input: ["text"], baseUrl: "http://backup.invalid" },
    },
    runAttemptFn: async (attempt) => {
      called.push(`${attempt.unit.key}:${attempt.model}`);
      if (attempt.provider === "antigravity-cli") {
        // Uncontacted local 400 must NOT short-circuit other providers, but skips repeat accounts of the same model.
        return {
          verdict: {
            ok: false,
            status: 400,
            source: VERDICT_SOURCE.GATEWAY,
            message: "upstream 400 Bad Request",
            detail: "local projection rejected for alice@example.com on projects/secret-p1",
          },
          upstreamContacted: false,
        };
      }
      return {
        verdict: {
          ok: false,
          status: 503,
          source: VERDICT_SOURCE.UPSTREAM,
          message: "upstream 503 Service Unavailable",
          detail: "backup overloaded Bearer sk-secret1234567890",
        },
        upstreamContacted: true,
      };
    },
  });
  try {
    const response = await serveTestRouter(router);
    expect(response.status).toBe(503);
    expect(called).toEqual(["antigravity-cli/a1:antigravity-cli/gemini-4-argon", "backup/default:bare-model"]);
    const text = (await response.json()).error.message;
    expect(text).toContain("antigravity-cli/gemini-4-argon");
    expect(text).not.toContain("antigravity-cli/antigravity-cli/");
    expect(text).toContain("backup/bare-model");
    expect(text).toContain("local projection rejected");
    expect(text).toContain("backup overloaded");
    expect(text).not.toContain("alice@example.com");
    expect(text).not.toContain("secret-p1");
    expect(text).not.toContain("sk-secret1234567890");
  } finally {
    router.dispose();
  }
});

test("trusted Opus policy rejection stays 400 without retrying another account or blocking model fallback", async () => {
  const calls = [];
  const opus = "antigravity-cli/claude-opus-5-5";
  const gateway = new GatewayDispatcher({ headerTimeoutMs: 1000 });
  gateway.bind(async request => {
    const { model } = await request.json();
    calls.push(model);
    if (model === opus) {
      markGatewayRequestRejected();
      return Response.json({ error: {
        type: "invalid_request_error",
        message: "AGY Opus 5.5 requires either XML tool prompts or a native tools list, not both.",
      } }, { status: 400 });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "fallback output" }, finish_reason: "stop" }] });
  });
  const primary = [
    { routeId: "lazy/test", provider: "antigravity-cli", account: "default", unitKey: "antigravity-cli/a1", model: opus, effort: "default" },
    { routeId: "lazy/test", provider: "antigravity-cli", account: "default", unitKey: "antigravity-cli/a2", model: opus, effort: "default" },
  ];
  const backup = { routeId: "lazy/test", provider: "backup", account: "default", unitKey: "backup/default", model: "backup/ok", effort: "default" };
  for (const withBackup of [false, true]) {
    const { router } = buildTestRouter({
      candidates: withBackup ? [...primary, backup] : primary,
      catalogMap: {
        [opus]: { contextWindow: 128_000, input: ["text"], baseUrl: "http://ag.invalid" },
        "backup/ok": { contextWindow: 128_000, input: ["text"], baseUrl: "http://backup.invalid" },
      },
      runAttemptFn: (...args) => gateway.run(...args),
    });
    try {
      calls.length = 0;
      const response = await serveTestRouter(router);
      expect(response.status).toBe(withBackup ? 200 : 400);
      expect(calls).toEqual(withBackup ? [opus, "backup/ok"] : [opus]);
      const body = await response.json();
      if (!withBackup) {
        expect(body.error.type).toBe("invalid_request_error");
        expect(body.error.message).toContain("requires either XML tool prompts or a native tools list");
      }
    } finally { router.dispose(); }
  }
});

test("router reads context requirement and gateway rejection pattern from verdict.detail", async () => {
  const called = [];
  const { router } = buildTestRouter({
    candidates: [
      { routeId: "lazy/test", provider: "p1", account: "default", unitKey: "p1/default", model: "p1/small", effort: "default" },
      { routeId: "lazy/test", provider: "p2", account: "default", unitKey: "p2/default", model: "p2/medium", effort: "default" },
      { routeId: "lazy/test", provider: "p3", account: "default", unitKey: "p3/default", model: "p3/large", effort: "default" },
    ],
    catalogMap: {
      "p1/small": { contextWindow: 32_000, input: ["text"], baseUrl: "http://p1.invalid" },
      "p2/medium": { contextWindow: 64_000, input: ["text"], baseUrl: "http://p2.invalid" },
      "p3/large": { contextWindow: 200_000, input: ["text"], baseUrl: "http://p3.invalid" },
    },
    runAttemptFn: async (attempt) => {
      called.push(attempt.model);
      if (attempt.model === "p1/small") {
        return {
          verdict: {
            ok: false,
            status: 400,
            source: VERDICT_SOURCE.UPSTREAM,
            message: "upstream 400 Bad Request",
            detail: "Your messages resulted in 90000 tokens, exceeding model context.",
          },
          upstreamContacted: true,
        };
      }
      return {
        verdict: { ok: true, status: 200, source: VERDICT_SOURCE.UPSTREAM },
        response: Response.json({
          id: "chatcmpl-big",
          object: "chat.completion",
          model: "p3/large",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        upstreamContacted: true,
      };
    },
  });
  try {
    const response = await serveTestRouter(router);
    expect(response.status).toBe(200);
    // p2/medium (64k < 90k) must be skipped based on verdict.detail context requirement.
    expect(called).toEqual(["p1/small", "p3/large"]);
  } finally {
    router.dispose();
  }

  // Verify upstream-contacted GenerateContentRequest.contents rejection matches verdict.detail and still fails over.
  const called2 = [];
  const { router: router2 } = buildTestRouter({
    candidates: [
      { routeId: "lazy/test", provider: "ag", account: 1, unitKey: "ag/1", model: "ag/m1", effort: "default" },
      { routeId: "lazy/test", provider: "other", account: "default", unitKey: "other/default", model: "other/m2", effort: "default" },
    ],
    catalogMap: {
      "ag/m1": { contextWindow: 128_000, input: ["text"], baseUrl: "http://ag.invalid" },
      "other/m2": { contextWindow: 128_000, input: ["text"], baseUrl: "http://other.invalid" },
    },
    runAttemptFn: async (attempt) => {
      called2.push(attempt.model);
      if (attempt.model === "ag/m1") {
        return {
          verdict: {
            ok: false,
            status: 400,
            source: VERDICT_SOURCE.UPSTREAM,
            message: "upstream 400 Bad Request",
            detail: "GenerateContentRequest.contents: contents is not specified",
          },
          upstreamContacted: true,
        };
      }
      return {
        verdict: { ok: true, status: 200, source: VERDICT_SOURCE.UPSTREAM },
        response: Response.json({
          id: "chatcmpl-ok",
          object: "chat.completion",
          model: "other/m2",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        upstreamContacted: true,
      };
    },
  });
  try {
    const response2 = await serveTestRouter(router2);
    expect(response2.status).toBe(200);
    expect(called2).toEqual(["ag/m1", "other/m2"]);
  } finally {
    router2.dispose();
  }
});

test("router returns 400 only when every attempt is FAILURE.REQUEST, independent of order", async () => {
  const runCase = async (verdicts) => {
    let idx = 0;
    const { router } = buildTestRouter({
      candidates: verdicts.map((_, i) => ({
        routeId: "lazy/test",
        provider: `p${i}`,
        account: "default",
        unitKey: `p${i}/default`,
        model: `p${i}/m${i}`,
        effort: "default",
      })),
      catalogMap: Object.fromEntries(
        verdicts.map((_, i) => [`p${i}/m${i}`, { contextWindow: 128_000, input: ["text"], baseUrl: `http://p${i}.invalid` }]),
      ),
      runAttemptFn: async () => verdicts[idx++],
    });
    try {
      return await serveTestRouter(router);
    } finally {
      router.dispose();
    }
  };

  const reqFail = {
    verdict: { ok: false, status: 400, source: VERDICT_SOURCE.UPSTREAM, message: "upstream 400 Bad Request", detail: "bad schema" },
    upstreamContacted: true,
  };
  const quotaFail = {
    verdict: { ok: false, status: 429, source: VERDICT_SOURCE.UPSTREAM, message: "upstream 429 Too Many Requests", category: "quota", detail: "quota reached" },
    upstreamContacted: true,
  };

  expect((await runCase([reqFail, quotaFail])).status).toBe(503);
  expect((await runCase([quotaFail, reqFail])).status).toBe(503);
  expect((await runCase([reqFail, reqFail])).status).toBe(400);
});

test("router reports redacted cooling reasons and ISO nextProbeAt when every candidate is cooling", async () => {
  const nowMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const untilMs = nowMs + 15 * 60_000;
  const { router, health } = buildTestRouter({
    nowMs,
    candidates: [
      { routeId: "lazy/test", provider: "antigravity-cli", account: 1, unitKey: "antigravity-cli/a1", model: "antigravity-cli/gemini-4-argon", effort: "default" },
    ],
    catalogMap: {
      "antigravity-cli/gemini-4-argon": { contextWindow: 128_000, input: ["text"], baseUrl: "http://ag.invalid" },
    },
    runAttemptFn: async () => {
      throw new Error("cooling candidate must not be invoked");
    },
  });
  health.markDead("antigravity-cli/a1", "antigravity-cli/gemini-4-argon", {
    reason: "quota: upstream 429 for hidden@example.com",
    until: untilMs,
  });
  try {
    const response = await serveTestRouter(router);
    expect(response.status).toBe(503);
    const message = (await response.json()).error.message;
    expect(message).toContain("antigravity-cli/gemini-4-argon");
    expect(message).not.toContain("antigravity-cli/antigravity-cli/");
    expect(message).toContain("quota: upstream 429");
    expect(message).toContain(`until ${new Date(untilMs).toISOString()}`);
    expect(message).not.toContain("hidden@example.com");
  } finally {
    router.dispose();
  }
});

test("router learns affinity only from a completed upstream response", async () => {
  for (const [contacted, cancel, expected] of [[true, false, 1], [true, true, 0], [false, false, 0]]) {
    const { router } = buildTestRouter({
      candidates: [{ routeId: "lazy/test", provider: "fixture", account: "default",
        unitKey: "fixture/default", model: "fixture/one", effort: "default" }],
      catalogMap: {},
      runAttemptFn: async () => ({
        verdict: { ok: true, status: 200, source: VERDICT_SOURCE.UPSTREAM },
        response: new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(payload));
            if (!cancel) controller.close();
          },
        }), { headers: { "content-type": "text/event-stream" } }),
        upstreamContacted: contacted,
      }),
    });
    let remembered = 0;
    router.affinity = { remember() { remembered += 1; } };
    const response = await serveTestRouter(router);
    expect(response.status).toBe(200);
    expect(remembered).toBe(0);
    if (cancel) await response.body.cancel("fixture disconnected");
    else await response.text();
    expect(remembered).toBe(expected);
  }
});
