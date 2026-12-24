// Contract tests for the 5 unified `{agy,mac,web}-{xml,native}` namespaces
// (excluding `web-native`), supporting both `agy-{xml,native}/gemini-*` and
// `agy-{xml,native}/claude-*`, plus gateway routing & rejection checks.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
  AGY_NATIVE_PROVIDER,
  AGY_VARIANT_PROVIDERS,
  AGY_XML_PROVIDER,
  GEMINI_AUTH_PROVIDERS,
  GEMINI_VARIANTS,
  GEMINI_VARIANT_PROVIDERS,
  MAC_NATIVE_PROVIDER,
  MAC_HERMES_PROVIDER,
  MAC_VARIANT_PROVIDERS,
  MAC_XML_PROVIDER,
  TEXT_DIALECT_VARIANT_PROVIDERS,
  WEB_VARIANT_PROVIDERS,
  WEB_XML_PROVIDER,
  getGeminiVariant,
  parseGeminiVariantRef,
  projectAgyVariantModels,
  resolveAgyVariantRef,
} from "./lib/gemini-variants.mjs";
import {
  createAntigravityXmlProviderStream,
  validateAgyGatewayToolPolicy,
  withAgyGatewayToolPolicy,
} from "./agy-fix/src/xml-bridge.mjs";
import { encodeGeminiRemoteCredential } from "./gemini-remote-auth.mjs";
import { encodeGeminiWebCredential } from "./gemini-web-auth.mjs";
import { createRemoteGateway } from "./remote.mjs";

const HEADERS = {
  "content-type": "application/json",
  "x-zproxy-user-id": "b".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("Variants QA").toString("base64url"),
};

describe("Single source of truth: lib/gemini-variants.mjs", () => {
  test("exposes exactly 6 channel-mode variants and never defines web-native", () => {
    expect(GEMINI_VARIANT_PROVIDERS).toEqual([
      AGY_XML_PROVIDER,
      AGY_NATIVE_PROVIDER,
      MAC_XML_PROVIDER,
      MAC_NATIVE_PROVIDER,
      MAC_HERMES_PROVIDER,
      WEB_XML_PROVIDER,
    ]);
    expect(AGY_VARIANT_PROVIDERS).toEqual(["agy-xml", "agy-native"]);
    expect(MAC_VARIANT_PROVIDERS).toEqual(["mac-xml", "mac-native", "mac-hermes"]);
    expect(WEB_VARIANT_PROVIDERS).toEqual(["web-xml"]);
    expect(TEXT_DIALECT_VARIANT_PROVIDERS).toEqual(["mac-xml", "mac-hermes", "web-xml"]);

    expect(getGeminiVariant("web-native")).toBeNull();
    expect(parseGeminiVariantRef("web-native/gemini-4-neon")).toBeNull();
    expect("web-native" in GEMINI_VARIANTS).toBe(false);

    // Backing SQLite auth_credentials.provider keys stay unchanged.
    expect(GEMINI_VARIANTS["agy-xml"].authProvider).toBe(GEMINI_AUTH_PROVIDERS.AGY);
    expect(GEMINI_VARIANTS["agy-native"].authProvider).toBe(GEMINI_AUTH_PROVIDERS.AGY);
    expect(GEMINI_VARIANTS["mac-xml"].authProvider).toBe(GEMINI_AUTH_PROVIDERS.MAC);
    expect(GEMINI_VARIANTS["mac-native"].authProvider).toBe(GEMINI_AUTH_PROVIDERS.MAC);
    expect(GEMINI_VARIANTS["web-xml"].authProvider).toBe(GEMINI_AUTH_PROVIDERS.WEB);
  });

  test("resolveAgyVariantRef resolves both Gemini and Claude models under agy-xml and agy-native", () => {
    for (const [ref, expectedMode, expectedId] of [
      ["agy-xml/gemini-4-neon", "xml", "gemini-4-neon"],
      ["agy-native/gemini-4-neon", "native", "gemini-4-neon"],
      ["agy-xml/claude-opus-5-5", "xml", "claude-opus-5-5"],
      ["agy-native/claude-opus-5-5", "native", "claude-opus-5-5"],
      ["agy-xml/claude-sonnet-5-5", "xml", "claude-sonnet-5-5"],
      ["agy-native/claude-sonnet-5-5", "native", "claude-sonnet-5-5"],
    ]) {
      expect(resolveAgyVariantRef(ref)).toMatchObject({
        toolMode: expectedMode,
        modelId: expectedId,
        authProvider: "antigravity-cli",
        authRef: `antigravity-cli/${expectedId}`,
      });
    }

    expect(resolveAgyVariantRef("mac-xml/gemini-4-neon")).toBeNull();
    expect(resolveAgyVariantRef("web-xml/gemini-4-neon")).toBeNull();
    expect(resolveAgyVariantRef("web-native/gemini-4-neon")).toBeNull();
    expect(resolveAgyVariantRef("antigravity-cli/gemini-4-neon")).toBeNull();
  });

  test("projectAgyVariantModels projects both Gemini and Claude antigravity-cli models and honors disabledProviders", () => {
    const models = [
      { provider: "antigravity-cli", id: "gemini-4-neon" },
      { provider: "antigravity-cli", id: "claude-opus-5-5" },
      { provider: "openai-codex", id: "gpt-6.1-terra" },
    ];
    expect(projectAgyVariantModels(models).map((m) => `${m.provider}/${m.id}`)).toEqual([
      "agy-xml/gemini-4-neon",
      "agy-native/gemini-4-neon",
      "agy-xml/claude-opus-5-5",
      "agy-native/claude-opus-5-5",
    ]);
    expect(projectAgyVariantModels(models, new Set(["agy-native"])).map((m) => `${m.provider}/${m.id}`)).toEqual([
      "agy-xml/gemini-4-neon",
      "agy-xml/claude-opus-5-5",
    ]);
    expect(projectAgyVariantModels(models, new Set(["antigravity-cli"]))).toEqual([]);
  });

  test("presets/rates.json covers all 5 variant namespaces and omits web-native", () => {
    const rates = JSON.parse(readFileSync(new URL("./presets/rates.json", import.meta.url), "utf8")).rates;
    for (const key of [
      "agy-xml/gemini-4-neon",
      "agy-native/gemini-4-neon",
      "agy-xml/claude-opus-5-5",
      "agy-native/claude-opus-5-5",
      "agy-xml/claude-sonnet-5-5",
      "agy-native/claude-sonnet-5-5",
      "mac-xml/gemini-4-neon",
      "mac-native/gemini-4-neon",
      "web-xml/gemini-4-neon",
    ]) {
      expect(rates[key]).toBeDefined();
    }
    expect(Object.keys(rates).some((k) => k.startsWith("web-native/"))).toBe(false);
  });
});

describe("AGY gateway tool policy override for agy-xml and agy-native", () => {
  const SAMPLE_TOOLS = [
    { name: "read", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  ];
  const GEMINI_MODEL = { provider: "antigravity-cli", id: "gemini-4-neon", api: "antigravity-acp" };
  const CLAUDE_MODEL = { provider: "antigravity-cli", id: "claude-opus-5-5", api: "antigravity-acp" };

  test("formatOverride forces xml or native for both Gemini and Claude regardless of env defaults", () => {
    const sentContexts = [];
    const wrapped = createAntigravityXmlProviderStream({
      streamAntigravityCli: (model, context) => {
        sentContexts.push({ model: model.id, tools: context.tools, systemPrompt: context.systemPrompt });
        return { raw: true };
      },
      renderInbandToolPrompt: () => "<tools-xml>",
      encodeInbandToolHistory: (messages) => messages,
      wrapInbandToolStream: (stream) => ({ wrappedXml: true, stream }),
      isEnabled: () => false, // Even when default xml bridge is disabled, explicit agy-xml must win.
    });

    const baseContext = { systemPrompt: ["Be concise."], messages: [{ role: "user", content: "hi" }], tools: SAMPLE_TOOLS };

    // 1. agy-xml on Gemini + Claude forces XML bridge
    for (const model of [GEMINI_MODEL, CLAUDE_MODEL]) {
      const out = withAgyGatewayToolPolicy(
        "auto",
        () => wrapped(model, baseContext, {}),
        { AGY_FIX_NON_GEMINI_TOOL_FORMAT: "native" },
        { formatOverride: "xml" },
      );
      expect(out.wrappedXml).toBe(true);
      expect(sentContexts.at(-1).tools).toBeUndefined();
      expect(sentContexts.at(-1).systemPrompt.join("\n")).toContain("<tools-xml>");
    }

    // 2. agy-native on Gemini + Claude forces native ACP tools even when env prefers xml
    for (const model of [GEMINI_MODEL, CLAUDE_MODEL]) {
      const out = withAgyGatewayToolPolicy(
        "auto",
        () => wrapped(model, baseContext, {}),
        { AGY_FIX_NON_GEMINI_TOOL_FORMAT: "xml", AGY_FIX_OPUS_55_TOOL_FORMAT: "xml" },
        { formatOverride: "native" },
      );
      expect(out.raw).toBe(true);
      expect(sentContexts.at(-1).tools).toEqual(SAMPLE_TOOLS);
    }

    // 3. agy-native with tool_choice="none" strips tools
    withAgyGatewayToolPolicy(
      "none",
      () => wrapped(GEMINI_MODEL, baseContext, {}),
      {},
      { formatOverride: "native" },
    );
    expect(sentContexts.at(-1).tools).toBeUndefined();

    // 4. agy-native rejects required / named tool_choice with HTTP 400 pointing to agy-xml/<model>
    for (const model of [GEMINI_MODEL, CLAUDE_MODEL]) {
      expect(() =>
        withAgyGatewayToolPolicy(
          "required",
          () => validateAgyGatewayToolPolicy(model, baseContext, true),
          {},
          { formatOverride: "native" },
        ),
      ).toThrow(/use agy-xml\/<model>/);
    }
  });
});

describe("Gateway E2E namespace dispatch: 5 variants active, web-native rejected", () => {
  test("mac-xml, mac-native, web-xml dispatch to their respective modes and web-native returns 404", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zproxy-variants-"));
    const authDatabase = join(dir, "agent.db");
    const modelsFile = join(dir, "models.yml");
    const modelCache = join(dir, "models.db");

    try {
      await writeFile(modelsFile, "providers: {}\n");
      const seed = await AuthStorage.create(authDatabase, {});
      await seed.credentials.upsertOAuth(GEMINI_AUTH_PROVIDERS.MAC, {
        type: "oauth",
        ...encodeGeminiRemoteCredential({
          accessToken: "ya29.mac-test-access",
          refreshToken: "1//mac-test-refresh",
          expiryMs: Date.now() + 3600_000,
          clientId: "client-id.apps.googleusercontent.com",
          clientSecret: "GOCSPX-secret",
          email: "mac@example.test",
          tier: "ultra",
          models: [{ id: "gemini-4-neon", contextWindow: 1048576, reasoning: true, input: ["text", "image"] }],
        }),
      });
      await seed.credentials.upsertOAuth(GEMINI_AUTH_PROVIDERS.WEB, {
        type: "oauth",
        ...encodeGeminiWebCredential({
          cookies: [
            { name: "__Secure-1PSID", value: "psid-val", domain: ".google.com", path: "/" },
            { name: "__Secure-1PSIDTS", value: "psidts-val", domain: ".google.com", path: "/" },
          ],
          email: "web@example.test",
          tier: "ultra",
          models: [{ id: "gemini-4-neon", contextWindow: 1048576, reasoning: true, input: ["text", "image"] }],
        }),
      });
      seed.close();

      const macPayloads = [];
      const webPayloads = [];
      const sseAnswer = (text) =>
        new Response(
          `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", model: "gemini-4-neon", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "cmpl-1", object: "chat.completion.chunk", model: "gemini-4-neon", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n` +
          "data: [DONE]\n\n",
          { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
        );

      const gateway = await createRemoteGateway(
        {
          version: 1,
          authDatabase,
          modelsFile,
          modelCache,
          discovery: "offline",
          geminiRemote: { enabled: true },
          geminiWeb: { enabled: true },
        },
        {
          geminiRemoteWorker: {
            async models() { return { models: [] }; },
            async tokens() { return { tokenVersion: 0 }; },
            async chat(payload) { macPayloads.push(payload); return sseAnswer("mac-ok"); },
            async close() {},
          },
          geminiWebWorker: {
            async models() { return { models: [] }; },
            async cookies() { return { cookieVersion: 0, cookies: [] }; },
            async chat(payload) { webPayloads.push(payload); return sseAnswer("web-ok"); },
            async close() {},
          },
        },
      );

      try {
        const post = (model) =>
          gateway.handle(new Request("http://private/v1/chat/completions", {
            method: "POST",
            headers: HEADERS,
            body: JSON.stringify({
              model,
              stream: true,
              tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
              messages: [{ role: "user", content: "ping" }],
            }),
          }));

        // mac-xml -> XML mode (client_tools: true, native_tools unset)
        const macXmlRes = await post("mac-xml/gemini-4-neon");
        expect(macXmlRes.status).toBe(200);
        await macXmlRes.text();
        expect(macPayloads.at(-1).client_tools).toBe(true);
        expect(macPayloads.at(-1).native_tools).toBeUndefined();

        // mac-native -> Native mode (native_tools: true, client_tools unset)
        const macNativeRes = await post("mac-native/gemini-4-neon");
        expect(macNativeRes.status).toBe(200);
        await macNativeRes.text();
        expect(macPayloads.at(-1).native_tools).toBe(true);
        expect(macPayloads.at(-1).client_tools).toBeUndefined();

        // web-xml -> XML mode (client_tools: true)
        const webXmlRes = await post("web-xml/gemini-4-neon");
        expect(webXmlRes.status).toBe(200);
        await webXmlRes.text();
        expect(webPayloads.at(-1).client_tools).toBe(true);

        // web-native MUST NOT exist -> 404
        const webNativeRes = await post("web-native/gemini-4-neon");
        expect(webNativeRes.status).toBe(404);
        await webNativeRes.text();

        // Legacy names are no longer exposed directly
        for (const legacy of ["gemini-remote/gemini-4-neon", "gemini-native/gemini-4-neon", "gemini-web/gemini-4-neon"]) {
          const res = await post(legacy);
          expect(res.status).toBe(404);
          await res.text();
        }
      } finally {
        await gateway.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
