// Contract tests for the post-ag2api recipe boundary. The Antigravity codec is
// gone: no recipe may name antigravity2api, and no compat bag may carry a
// model family. Ordinary providers keep their existing exact validation.
import { describe, expect, test } from "bun:test";
import { descriptorFor, parseRecipe, serializeRecipe, supportsRawApi } from "./contract.mjs";

const base = { provider: "fixture", id: "fixture-model", reasoning: true, input: ["text"] };
const recipe = (api, compat = {}, extra = {}) => JSON.stringify({ api, ...base, compat, ...extra });
const LEGAL_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "google-gemini-cli"];
const FAMILIES = ["google", "anthropic", "openai"];

describe("parseRecipe accepts only the five ordinary codec apis", () => {
  // R1: every surviving api round-trips with an empty and a populated compat bag.
  const rows = [];
  for (const api of LEGAL_APIS) {
    rows.push([api, {}, "empty compat"]);
    rows.push([api, { toolNamePrefix: "mcp__omp__" }, "tool prefix"]);
    rows.push([api, { mistralReasoningContentParts: true }, "boolean compat"]);
  }
  for (const [api, compat, label] of rows) {
    test(`${api} with ${label} round-trips`, () => {
      const parsed = parseRecipe(recipe(api, compat));
      expect(parsed.api).toBe(api);
      expect(parsed.provider).toBe("fixture");
      expect(serializeRecipe(parsed)).toBe(recipe(api, compat));
    });
  }

  // R2: the retired codec is rejected outright, whatever else is valid.
  test("antigravity2api is rejected even with a well-formed family and provider", () => {
    expect(() => parseRecipe(recipe("antigravity2api", { agProvider: "google" }))).toThrow(/codec|unsupported/i);
    expect(() => parseRecipe(JSON.stringify({ api: "antigravity2api", ...base, provider: "google-antigravity", compat: { agProvider: "google" } }))).toThrow();
  });

  test("antigravity2api is rejected even without any compat family", () => {
    expect(() => parseRecipe(recipe("antigravity2api"))).toThrow(/codec|unsupported/i);
  });

  test("an unknown api spelling is rejected too", () => {
    for (const api of ["antigravity", "ag2api", "antigravity-acp", "ANTIGRAVITY2API", "openai-completion"]) {
      expect(() => parseRecipe(recipe(api))).toThrow(/codec|unsupported/i);
    }
  });
});

describe("compat.agProvider is gone from the whitelist", () => {
  // R3 x R8: a family key must fail inside every legal api, alone or beside
  // legitimate keys, whatever its value — a lazy removal that only rejects
  // antigravity2api but keeps agProvider in COMPAT_KEYS fails here.
  const rows = [];
  for (const api of LEGAL_APIS) {
    for (const family of FAMILIES) rows.push([api, { agProvider: family }, `family ${family}`]);
    rows.push([api, { agProvider: "bogus" }, "unknown family"]);
    rows.push([api, { agProvider: "google", toolNamePrefix: "mcp__omp__" }, "family beside legal key"]);
    rows.push([api, { toolNamePrefix: "mcp__omp__", agProvider: "anthropic" }, "family after legal key"]);
  }
  for (const [api, compat, label] of rows) {
    test(`${api} rejects ${label}`, () => {
      expect(() => parseRecipe(recipe(api, compat))).toThrow(/compat|family/i);
    });
  }

  test("agProvider with a non-string truthy value is still rejected, not type-confused into acceptance", () => {
    for (const value of [true, 1, ["google"], { family: "google" }]) {
      expect(() => parseRecipe(recipe("openai-completions", { agProvider: value }))).toThrow();
    }
  });
});

describe("no raw seam exists for the ACP transport", () => {
  // R4: antigravity-acp never enters the local decode path. supportsRawApi is
  // the gate descriptorFor uses first, so both levels are pinned.
  test("supportsRawApi rejects the ACP api and the retired codec", () => {
    for (const api of ["antigravity-acp", "antigravity2api", ""]) {
      expect(supportsRawApi(api)).toBe(false);
    }
  });

  test("descriptorFor returns undefined for antigravity-acp models", () => {
    const model = { api: "antigravity-acp", provider: "antigravity-cli", id: "gemini-4-carbon", reasoning: true, input: ["text"], contextWindow: 1048576, maxTokens: 262144, compat: {} };
    expect(descriptorFor(model)).toBeUndefined();
    expect(descriptorFor(model, {}, "antigravity-acp")).toBeUndefined();
  });

  test("descriptorFor still emits recipes for raw-seam providers", () => {
    const model = { api: "openai-completions", provider: "fixture", id: "fixture-model", reasoning: true, input: ["text"], contextWindow: 8192, maxTokens: 4096, compat: {} };
    const recipeValue = descriptorFor({ ...model, contextWindow: null, maxTokens: null });
    expect(recipeValue).not.toHaveProperty("contextWindow");
    expect(recipeValue).not.toHaveProperty("maxTokens");
    expect(recipeValue).toBeDefined();
    expect(recipeValue.api).toBe("openai-completions");
  });

  test("descriptorFor reduces extended upstream input modalities such as audio to decoder-supported text/image", () => {
    const model = { api: "openai-codex-responses", provider: "openai-codex", id: "gpt-6.3-astra", reasoning: true, input: ["text", "image", "audio", "audio"], contextWindow: 272000, maxTokens: 128000, compat: {} };
    const recipeValue = descriptorFor(model);
    expect(recipeValue.api).toBe("openai-responses");
    expect(recipeValue.input).toEqual(["text", "image"]);
    const audioOnly = descriptorFor({ ...model, input: ["audio"] });
    expect(audioOnly.input).toEqual(["text"]);
  });
});

describe("ordinary validation does not regress", () => {
  // R5: one row per independent validation rule; each must keep throwing.
  const rejection = (label, mutate) => [label, mutate];
  const validText = recipe("openai-completions");
  const rows = [
    rejection("duplicate top-level key", () => validText.replace('"api":"openai-completions"', '"api":"openai-completions","api":"openai-completions"')),
    rejection("unknown top-level key", () => validText.replace('"compat":{}', '"compat":{},"account":"secret"')),
    rejection("unknown compat key", () => recipe("openai-completions", { apiKey: "secret" })),
    rejection("oversized provider", () => recipe("openai-completions", {}, { provider: "p".repeat(200) })),
    rejection("control character in provider", () => recipe("openai-completions", {}, { provider: "fixture\u0007" })),
    rejection("empty input array", () => recipe("openai-completions", {}, { input: [] })),
    rejection("duplicate input kind", () => recipe("openai-completions", {}, { input: ["text", "text"] })),
    rejection("unknown input kind", () => recipe("openai-completions", {}, { input: ["audio"] })),
    rejection("three input kinds", () => recipe("openai-completions", {}, { input: ["text", "image", "text"] })),
    rejection("legacy contextWindow", () => recipe("openai-completions", {}, { contextWindow: 8192 })),
    rejection("legacy maxTokens", () => recipe("openai-completions", {}, { maxTokens: 1024 })),
    rejection("non-boolean reasoning", () => recipe("openai-completions", {}, { reasoning: 1 })),
    rejection("non-boolean boolean compat", () => recipe("openai-completions", { mistralReasoningContentParts: "yes" })),
    rejection("unknown markup parser", () => recipe("openai-completions", { streamMarkupHealingPattern: "code" })),
    rejection("oversized recipe", () => validText + " ".repeat(8193)),
  ];
  for (const [label, mutate] of rows) {
    test(`rejects ${label}`, () => {
      expect(() => parseRecipe(mutate())).toThrow();
    });
  }

  // R5 positive control: the markup keys that ARE legal stay legal.
  for (const markup of ["thinking", "kimi", "dsml", "qwen", null]) {
    test(`accepts streamMarkupHealingPattern ${String(markup)}`, () => {
      expect(parseRecipe(recipe("openai-completions", { streamMarkupHealingPattern: markup })).compat.streamMarkupHealingPattern).toBe(markup);
    });
  }

  test("accepts a two-kind input array in either order", () => {
    for (const input of [["text", "image"], ["image", "text"]]) {
      expect(parseRecipe(recipe("openai-completions", {}, { input })).input).toEqual(input);
    }
  });
});

describe("serializeRecipe is an exact inverse", () => {
  // R6: serialize(parse(x)) === x byte-for-byte for every legal shape.
  test("round-trip is byte-identical across apis and compat shapes", () => {
    for (const api of LEGAL_APIS) {
      for (const compat of [{}, { toolNamePrefix: "_" }, { streamMarkupHealingPattern: null }]) {
        const text = recipe(api, compat);
        expect(serializeRecipe(parseRecipe(text))).toBe(text);
      }
    }
  });

  test("serializeRecipe refuses to emit a retired recipe even from a hand-built object", () => {
    const retired = { api: "antigravity2api", ...base, compat: {} };
    expect(() => serializeRecipe(retired)).toThrow(/codec|unsupported/i);
    const smuggled = { api: "openai-completions", ...base, compat: { agProvider: "google" } };
    expect(() => serializeRecipe(smuggled)).toThrow();
  });
});


test("descriptorFor computes officialEndpoint from real baseUrl", () => {
  const official = descriptorFor({
    api: "anthropic-messages",
    provider: "anthropic",
    id: "claude-sonnet-4-5",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    compat: { officialEndpoint: true },
  });
  expect(official.compat.officialEndpoint).toBe(true);
  const proxied = descriptorFor({
    api: "anthropic-messages",
    provider: "anthropic",
    id: "claude-sonnet-4-5",
    baseUrl: "https://proxy.example.com",
    reasoning: true,
    input: ["text"],
    compat: { officialEndpoint: true },
  });
  expect(proxied.compat.officialEndpoint).toBeUndefined();
});
