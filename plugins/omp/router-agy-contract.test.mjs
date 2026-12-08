// Adversarial contract tests for the lazy-router antigravity-cli (agy) adaptation.
// RED is expected while the adaptation is in flight: these tests pin the contract,
// not the current implementation. They are written against semantic behaviour so a
// lazy rename-only or leftover-literal implementation fails loudly.
import { describe, expect, test } from "bun:test";

import {
  createAccountCooldowns,
  excludeBlockedAccounts,
  planWithDirectRoutes,
  prioritizeDirectAccounts,
} from "./remote-routing.mjs";
import { probeBody, rewriteBody, formatForPath, providerOf } from "./router/formats.mjs";

// ---------------------------------------------------------------------------
// Contract surface. The adaptation retires the `google-antigravity` provider and
// points per-model direct-route injection at `antigravity-cli`. The exact exported
// name of the "schedulable" predicate may change (antigravitySchedulable /
// cliSchedulable / agySchedulable / a generic). Resolve it once here so every row
// uses the same seam, and fail with a clear message when none exists.
// ---------------------------------------------------------------------------
import * as routing from "./remote-routing.mjs";
const schedulable =
  routing.antigravitySchedulable ?? routing.cliSchedulable ?? routing.agySchedulable ?? routing.directSchedulable;

const AGY = "antigravity-cli";
const RETIRED = "google-antigravity";

// Catalog-seed-shaped agy models (see vendor antigravity-cli.kdl).
const agyModel = (id, over = {}) => ({
  provider: AGY, id, contextWindow: 1048576, maxTokens: 262144, ...over,
});
const retiredModel = (id, over = {}) => ({
  provider: RETIRED, id, contextWindow: 1048576, maxTokens: 262144, ...over,
});

describe("per-model direct-route injection targets antigravity-cli", () => {
  test("a schedulable predicate is exported under a known name", () => {
    expect(typeof schedulable).toBe("function");
  });

  // requirement subset matrix: provider x contextWindow x maxTokens.
  // signature: true = accepted as schedulable, false = rejected.
  const rows = [
    // [label, model, expected]
    ["agy full model accepted", agyModel("gemini-4-neon"), true],
    ["agy carbon accepted", agyModel("gemini-4-carbon"), true],
    ["agy zero contextWindow rejected", agyModel("gemini-4-neon", { contextWindow: 0 }), false],
    ["agy missing contextWindow rejected", agyModel("gemini-4-neon", { contextWindow: undefined }), false],
    ["agy negative contextWindow rejected", agyModel("gemini-4-neon", { contextWindow: -5 }), false],
    ["agy non-integer contextWindow rejected", agyModel("gemini-4-neon", { contextWindow: 1.5 }), false],
    ["agy zero maxTokens rejected", agyModel("gemini-4-neon", { maxTokens: 0 }), false],
    ["agy missing maxTokens rejected", agyModel("gemini-4-neon", { maxTokens: undefined }), false],
    ["retired provider full model NOT accepted", retiredModel("gemini-4-neon"), false],
    ["retired provider small model NOT accepted", retiredModel("gemini-3.8-flash", { contextWindow: 128000, maxTokens: 65536 }), false],
    ["null model rejected", null, false],
    ["undefined model rejected", undefined, false],
    ["other provider rejected", { provider: "mistral", id: "x", contextWindow: 100, maxTokens: 10 }, false],
  ];
  for (const [label, model, expected] of rows) {
    test(`schedulable: ${label}`, () => {
      expect(Boolean(schedulable(model))).toBe(expected);
    });
  }

  test("injection: agy model yields a provider-qualified direct+hidden route, retired does not", () => {
    const { routes, direct, hidden } = planWithDirectRoutes({}, [
      agyModel("gemini-4-neon"),
      retiredModel("gemini-4-neon"),
    ]);
    const agyRef = `${AGY}/gemini-4-neon`;
    const retiredRef = `${RETIRED}/gemini-4-neon`;
    // agy route injected with a model-only graph and correct limits.
    expect(routes[agyRef]).toBeDefined();
    expect(routes[agyRef].graph).toEqual({ type: "model", model: agyRef });
    expect(routes[agyRef].contextWindow).toBe(1048576);
    expect(routes[agyRef].maxOutputTokens).toBe(262144);
    expect(direct.has(agyRef)).toBe(true);
    expect(hidden.has(agyRef)).toBe(true);
    // retired provider must not be injected anywhere.
    expect(routes[retiredRef]).toBeUndefined();
    expect(direct.has(retiredRef)).toBe(false);
    expect(hidden.has(retiredRef)).toBe(false);
  });

  test("injection: a pre-configured route is never overwritten by a direct route", () => {
    const ref = `${AGY}/gemini-4-neon`;
    const configured = { graph: { type: "fallback", children: [{ type: "model", model: ref }] }, contextWindow: 1, maxOutputTokens: 1 };
    const { routes, direct } = planWithDirectRoutes({ [ref]: configured }, [agyModel("gemini-4-neon")]);
    expect(routes[ref].graph.type).toBe("fallback");
    expect(routes[ref].contextWindow).toBe(1);
    // a configured route wins, so it is not re-injected as a direct route.
    expect(direct.has(ref)).toBe(false);
  });

  test("injection: non-schedulable agy variants are skipped entirely", () => {
    const { routes, direct, hidden } = planWithDirectRoutes({}, [
      agyModel("gemini-4-neon", { contextWindow: 0 }),
      agyModel("gemini-4-argon", { maxTokens: undefined }),
      agyModel("gemini-4-carbon"),
    ]);
    expect(routes[`${AGY}/gemini-4-neon`]).toBeUndefined();
    expect(routes[`${AGY}/gemini-4-argon`]).toBeUndefined();
    expect(routes[`${AGY}/gemini-4-carbon`]).toBeDefined();
    expect(direct.size).toBe(1);
    expect(hidden.size).toBe(1);
  });

  test("injection: multiple agy models each get their own route", () => {
    const models = ["gemini-4-neon", "gemini-4-argon", "gemini-4-hydrogen", "claude-opus-5-5"].map(id => agyModel(id));
    const { direct } = planWithDirectRoutes({}, models);
    expect(direct.size).toBe(4);
    for (const m of models) expect(direct.has(`${AGY}/${m.id}`)).toBe(true);
  });
});

describe("account cooldowns are provider-agnostic and cover antigravity-cli", () => {
  const candidate = (provider, account) => ({ provider, account, model: `${provider}/m` });

  test("block + exclude filters only the blocked account, others survive", () => {
    const cooldowns = createAccountCooldowns();
    cooldowns.block(AGY, "acc-1");
    const candidates = [candidate(AGY, "acc-1"), candidate(AGY, "acc-2"), candidate("mistral", "acc-1")];
    const kept = excludeBlockedAccounts(candidates, cooldowns);
    expect(kept.map(c => `${c.provider}/${c.account}`)).toEqual([`${AGY}/acc-2`, "mistral/acc-1"]);
  });

  test("cooldown key is exactly provider/account — neither bare account nor other provider matches", () => {
    const cooldowns = createAccountCooldowns();
    cooldowns.block(AGY, "acc-1");
    // same account id under a different provider is a different key.
    expect(cooldowns.blocked("mistral", "acc-1")).toBe(false);
    // different account under the same provider is a different key.
    expect(cooldowns.blocked(AGY, "acc-2")).toBe(false);
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(true);
  });

  test("cooldown expires by itself using the injected clock", () => {
    let now = 1000;
    const cooldowns = createAccountCooldowns({ now: () => now });
    cooldowns.block(AGY, "acc-1", 100);
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(true);
    now = 1099;
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(true);
    now = 1100;
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(false);
  });

  test("a later block extends but never shortens the cooldown", () => {
    let now = 0;
    const cooldowns = createAccountCooldowns({ now: () => now });
    cooldowns.block(AGY, "acc-1", 1000); // until 1000
    now = 900;
    cooldowns.block(AGY, "acc-1", 50); // would end at 950 — must NOT shorten below 1000
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(true);
    now = 960;
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(true); // still benched past 950
    now = 1001;
    expect(cooldowns.blocked(AGY, "acc-1")).toBe(false);
  });

  test("undefined/null accounts are ignored rather than throwing", () => {
    const cooldowns = createAccountCooldowns();
    expect(() => cooldowns.block(AGY, undefined)).not.toThrow();
    expect(cooldowns.blocked(AGY, undefined)).toBe(false);
    expect(cooldowns.blocked(AGY, null)).toBe(false);
  });
});

describe("prioritizeDirectAccounts orders antigravity-cli oauth candidates", () => {
  const future = Date.now() + 3600_000;
  const past = Date.now() - 1000;
  const oauth = (email, expires) => ({ type: "oauth", access: "x", refresh: "r", expires, email });
  // oauthAccountKey derives the identity from the credential; email is the stable key here.
  const rows = [
    { id: 1, credential: oauth("a@x.com", future) },
    { id: 2, credential: oauth("b@x.com", past) },   // expired
    { id: 3, credential: oauth("c@x.com", future) },
  ];
  const candidates = [
    { provider: AGY, account: 1, model: `${AGY}/m` },
    { provider: AGY, account: 2, model: `${AGY}/m` },
    { provider: AGY, account: 3, model: `${AGY}/m` },
  ];

  test("all accounts remain covered — none dropped when there is no accountAccess restriction", () => {
    const out = prioritizeDirectAccounts(candidates, { provider: AGY, id: "m" }, rows);
    expect(out.length).toBe(3);
    expect(new Set(out.map(c => c.account))).toEqual(new Set([1, 2, 3]));
  });

  test("expired oauth credentials sort after fresh ones, stable within a tier", () => {
    const out = prioritizeDirectAccounts(candidates, { provider: AGY, id: "m" }, rows);
    // account 2 is expired -> priority higher (worse) -> later position.
    expect(out[out.length - 1].account).toBe(2);
    // fresh accounts keep their relative order (1 before 3).
    expect(out[0].account).toBe(1);
    expect(out[1].account).toBe(3);
  });

  test("accountAccess drops accounts whose identity is not listed", () => {
    // oauthAccountKey resolves to the bare accountId ?? email ?? projectId (no prefix),
    // so accountAccess is keyed by the bare identity string.
    const model = { provider: AGY, id: "m", accountAccess: { "a@x.com": {}, "c@x.com": {} } };
    const out = prioritizeDirectAccounts(candidates, model, rows);
    // account 2 (b@x.com) is not in accountAccess -> filtered out entirely.
    expect(out.every(c => c.account !== 2)).toBe(true);
    expect(out.length).toBe(2);
  });

  test("an accountId-bearing credential keys accountAccess by accountId, not email", () => {
    // a credential whose accountId wins over email must match accountAccess on the accountId.
    const withIds = [
      { id: 1, credential: { type: "oauth", access: "x", refresh: "r", expires: future, email: "a@x.com", accountId: "sub-123" } },
    ];
    const cands = [{ provider: AGY, account: 1, model: `${AGY}/m` }];
    const byAccountId = prioritizeDirectAccounts(cands, { provider: AGY, id: "m", accountAccess: { "sub-123": {} } }, withIds);
    expect(byAccountId.length).toBe(1);
    const byEmail = prioritizeDirectAccounts(cands, { provider: AGY, id: "m", accountAccess: { "a@x.com": {} } }, withIds);
    // email must NOT match when accountId is the resolved identity.
    expect(byEmail.length).toBe(0);
  });
});

describe("HTTP-only Antigravity sanitization is dead for antigravity-cli", () => {
  // A body whose tool schema the retired sanitizer WOULD mutate: `sanitizePropertyKeys`
  // deletes property names that fail the provider's PROPERTY_KEY pattern (a space-bearing
  // name like "bad key") and `sanitizeEnum` drops empty/non-string enum entries. A lazy
  // implementation that still applies the sanitizer to antigravity-cli will delete those
  // keys — so byte-identity here is a real kill, not a tautology. agy shapes its own
  // requests over ACP, so nothing may touch the schema.
  const MUTABLE_SCHEMA = {
    type: "object",
    properties: {
      q: { type: "string", description: "query" },
      "bad key": { type: "string" },          // <- sanitizer deletes this invalid name
      choice: { type: "string", enum: ["a", ""] }, // <- sanitizer drops the empty enum entry
    },
    required: ["q", "bad key"],                // <- sanitizer rewrites this list too
    additionalProperties: false,
  };
  // The sanitizer walks schema keys directly on the tool object (`parameters`,
  // `input_schema`, …) and inside `functionDeclarations`, in Gemini/Anthropic native
  // shape — NOT OpenAI's `tool.function.parameters`. So the fixture carries the schema
  // in sanitizer-visible positions, or the byte-identity assertions would be vacuous.
  const schemaBearingBody = () => ({
    model: `${AGY}/gemini-4-neon`,
    stream: false,
    messages: [{ role: "user", content: "hi" }],
    tools: [{
      name: "lookup",
      parameters: JSON.parse(JSON.stringify(MUTABLE_SCHEMA)),
    }],
  });

  test("fixture sanity: the schema really is sanitizer-mutable", async () => {
    // guards against a vacuous differential: prove a schema in this shape really is
    // mutated when the sanitizer runs, so byte-identity below is a real kill. If the
    // sanitizer is already deleted we cannot run it — then the invariant is structural:
    // the fixture must carry a pattern-rejected key and an empty enum entry.
    const mod = await import("./router/formats.mjs");
    expect(MUTABLE_SCHEMA.properties).toHaveProperty("bad key");
    expect(MUTABLE_SCHEMA.required).toContain("bad key");
    expect(MUTABLE_SCHEMA.properties.choice.enum).toContain("");
    if (typeof mod.sanitizeAntigravityBody === "function") {
      const probe = { tools: [{ name: "lookup", parameters: JSON.parse(JSON.stringify(MUTABLE_SCHEMA)) }] };
      const before = JSON.stringify(probe.tools);
      mod.sanitizeAntigravityBody(probe);
      expect(JSON.stringify(probe.tools)).not.toBe(before);
      expect(JSON.stringify(probe.tools)).not.toContain("bad key");
    }
  });

  test("probeBody for an antigravity-cli model leaves the tool schema untouched", () => {
    const probe = probeBody({ model: `${AGY}/gemini-4-neon`, effort: "high", maxTokens: 1024, prompt: "ping" });
    expect(probe.model).toBe(`${AGY}/gemini-4-neon`);
    // probe carries no tools at all; crucially it must not gain any ag-specific shape.
    expect(probe.tools).toBeUndefined();
    expect(probe.request).toBeUndefined();
    expect(probe.systemInstruction).toBeUndefined();
    // it is still an ordinary chat probe.
    expect(probe.messages).toEqual([{ role: "user", content: "ping" }]);
  });

  test("rewriteBody for an antigravity-cli model does not invoke the retired sanitizer", () => {
    const format = formatForPath("/v1/chat/completions");
    const body = schemaBearingBody();
    // snapshot BEFORE the call: rewriteBody shallow-copies, so the output and the input
    // can share the same nested tool objects. Comparing out.tools to body.tools afterwards
    // would be vacuous if both were mutated in place — pin the original bytes instead.
    const originalTools = JSON.parse(JSON.stringify(body.tools));
    const out = rewriteBody(format, body, { model: `${AGY}/gemini-4-neon`, effort: "high", maxTokens: 2048 });
    expect(out.tools).toEqual(originalTools);
    expect(JSON.stringify(out.tools)).toContain("bad key");
    expect(out.model).toBe(`${AGY}/gemini-4-neon`);
  });

  test("the retired sanitizer is no longer exported from formats.mjs", async () => {
    const mod = await import("./router/formats.mjs");
    // after the adaptation the symbol is gone; a lazy implementation that keeps it fails.
    expect(mod.sanitizeAntigravityBody).toBeUndefined();
  });

  test("no HTTP path special-cases the retired google-antigravity provider anymore", () => {
    // providerOf is a pure parser — it still splits any provider. The contract is that
    // NO behaviour branches on the retired id. rewriteBody on a retired id must behave
    // exactly like any other non-special provider (no sanitizer even if it existed).
    const format = formatForPath("/v1/chat/completions");
    const body = { ...schemaBearingBody(), model: `${RETIRED}/gemini-4-neon` };
    // snapshot before the call for the same shallow-copy reason. If a lazy implementation
    // keeps the sanitizer wired to the retired id, this body IS mutated and the test fails.
    const originalTools = JSON.parse(JSON.stringify(body.tools));
    const out = rewriteBody(format, body, { model: `${RETIRED}/gemini-4-neon`, effort: "high", maxTokens: 2048 });
    expect(out.tools).toEqual(originalTools);
    expect(JSON.stringify(out.tools)).toContain("bad key");
    expect(providerOf(`${RETIRED}/gemini-4-neon`)).toBe(RETIRED);
  });
});

describe("auth-gateway rotation is provider-agnostic (design verification)", () => {
  test("antigravity-cli is a first-class catalog api the router can route", () => {
    // the acp api is not an HTTP wire, but the router never fetches upstream directly.
    // this pins the design invariant: providerOf parsing handles the cli provider id.
    expect(providerOf(`${AGY}/gemini-4-neon`)).toBe(AGY);
  });
});
