import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { renderInbandToolPrompt, encodeInbandToolHistory, wrapInbandToolStream } from "@oh-my-pi/pi-ai/dialect";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error/classes";
import { createAntigravityXmlProviderStream } from "./agy-fix/src/xml-bridge.mjs";
import { createRemoteGateway } from "./remote.mjs";

const provider = "antigravity-cli";
const opus = "claude-opus-5-5";
const sonnet = "claude-sonnet-5-5";
const gemini = "gemini-4-neon";
const callId = "agy_0123456789abcdef0123456789abcdef";
const name = "lookup";
const args = { path: "test:α" };
const definition = { name, description: "Fixture lookup", parameters: {
  type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false,
} };
const tool = { type: "function", function: definition };
const invoke = `<invoke name="${name}"><parameter name="path">${args.path}</parameter></invoke>`;
const headers = { "content-type": "application/json", "x-zproxy-user-id": "a".repeat(32),
  "x-zproxy-user-nickname": Buffer.from("AGY fixture").toString("base64url") };
const initial = { role: "user", content: "Look up a fixture" };

async function readSse(response) {
  expect(response.status).toBe(200);
  const data = (await response.text()).split("\n")
    .filter(line => line.startsWith("data: ")).map(line => line.slice(6));
  expect(data.pop()).toBe("[DONE]");
  const events = data.map(JSON.parse);
  expect(events.some(event => event.error)).toBe(false);
  const choices = events.flatMap(event => event.choices ?? []);
  const fragments = choices.flatMap(choice => choice.delta?.tool_calls ?? []);
  return {
    ids: fragments.map(call => call.id).filter(Boolean),
    indices: [...new Set(fragments.map(call => call.index))],
    name: fragments.map(call => call.function?.name ?? "").join(""),
    args: fragments.map(call => call.function?.arguments ?? "").join(""),
    finish: choices.map(choice => choice.finish_reason).filter(Boolean),
    text: choices.map(choice => choice.delta?.content ?? "").join(""),
  };
}

test("zproxy carries Opus 5.5 native vs XML ownership through the real gateway; Gemini remains XML", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zproxy-agy-opus-"));
  const modelsFile = join(dir, "models.yml");
  const oldMode = process.env.AGY_FIX_OPUS_55_TOOL_FORMAT;
  const oldGeneralMode = process.env.AGY_FIX_NON_GEMINI_TOOL_FORMAT;
  delete process.env.AGY_FIX_NON_GEMINI_TOOL_FORMAT;
  const observations = [];
  let gateway, previousHooks;
  try {
    // Let OMP resolve the real built-in ACP model IDs. The hook below prevents
    // credential staging, process startup, and any network request.
    await writeFile(modelsFile, JSON.stringify({ providers: { [provider]: { apiKey: "fixture-only-no-network" } } }));
    gateway = await createRemoteGateway({ version: 1, modelsFile, authDatabase: join(dir, "auth.db"), discovery: "offline" });
    previousHooks = getProviderHooks(provider);
    setProviderHooks(provider, { ...previousHooks, stream: createAntigravityXmlProviderStream({
      ProviderHttpError, renderInbandToolPrompt, encodeInbandToolHistory, wrapInbandToolStream, isEnabled: () => true,
      streamAntigravityCli(model, context, options) {
        const sys = context.systemPrompt?.join("\n") ?? "";
        const last = context.messages.at(-1);
        observations.push({ id: model.id, tools: (context.tools ?? []).map(t => t.name), sys, last,
          sessionId: options?.sessionId, sessionState: options?.providerSessionState });
        const stream = new AssistantMessageEventStream();
        const writer = new StepWriter(model, stream);
        let reason = "stop";
        if (last.role === "toolResult" || JSON.stringify(last).includes("fixture-result")) {
          writer.text("received fixture-result");
        } else if (context.tools?.length) {
          writer.toolCall({ type: "toolCall", id: callId, name, arguments: args });
          reason = "toolUse";
        } else if (sys.includes("<tools>")) {
          writer.text(invoke.slice(0, 20));
          writer.text(invoke.slice(20));
        } else writer.text("no tools");
        writer.finish(reason, { type: "antigravityCli", conversationId: "fixture-conversation", digest: "fixture" });
        return stream;
      },
    }) });
    const request = (id, fields = {}) => gateway.handle(new Request("http://private/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify({ model: `${provider}/${id}`, messages: [initial], stream: true, ...fields }),
    }));
    const responseTo = (id) => [initial, {
      role: "assistant", content: null, tool_calls: [{ type: "function", id, function: { name, arguments: JSON.stringify(args) } }],
    }, { role: "tool", tool_call_id: id, content: "fixture-result" }];

    delete process.env.AGY_FIX_OPUS_55_TOOL_FORMAT;
    const native = await readSse(await request(opus, { tools: [tool], tool_choice: "auto" }));
    expect(native).toEqual({ ids: [callId], indices: [0], name, args: JSON.stringify(args), finish: ["tool_calls"], text: "" });
    expect(observations.at(-1)).toMatchObject({ id: opus, tools: [name], sys: "" });
    const nativeSession = observations.at(-1);
    expect(typeof nativeSession.sessionId).toBe("string");
    expect(nativeSession.sessionState).toBeInstanceOf(Map);
    const followNative = await readSse(await request(opus, { tools: [tool], messages: responseTo(native.ids[0]) }));
    expect(followNative).toMatchObject({ indices: [], text: "received fixture-result", finish: ["stop"] });
    expect(observations.at(-1).last).toMatchObject({ role: "toolResult", toolCallId: callId });
    expect(observations.at(-1).sessionId).toBe(nativeSession.sessionId);
    expect(observations.at(-1).sessionState).toBe(nativeSession.sessionState);

    const xmlPrompt = { role: "system", content: renderInbandToolPrompt([definition], "xml") };
    const raw = await readSse(await request(opus, { messages: [xmlPrompt, initial] }));
    expect(raw).toMatchObject({ indices: [], text: invoke, finish: ["stop"] });
    expect(observations.at(-1)).toMatchObject({ id: opus, tools: [], sys: xmlPrompt.content });
    const followRaw = await readSse(await request(opus, { messages: [xmlPrompt, initial,
      { role: "assistant", content: raw.text }, { role: "user", content: "<tool_response>fixture-result</tool_response>" }] }));
    expect(followRaw).toMatchObject({ indices: [], text: "received fixture-result", finish: ["stop"] });

    const seen = observations.length;
    expect((await request(opus, { tools: [tool], messages: [xmlPrompt, initial] })).status).toBe(400);
    expect((await request(opus, { tools: [tool], tool_choice: "required" })).status).toBe(400);
    expect(observations).toHaveLength(seen);
    const disabled = await readSse(await request(opus, { tools: [tool], tool_choice: "none" }));
    expect(disabled).toMatchObject({ indices: [], text: "no tools", finish: ["stop"] });
    expect(observations.at(-1).tools).toEqual([]);

    process.env.AGY_FIX_OPUS_55_TOOL_FORMAT = "xml";
    const sonnetNative = await readSse(await request(sonnet, { tools: [tool] }));
    expect(sonnetNative).toMatchObject({ ids: [callId], name, args: JSON.stringify(args), finish: ["tool_calls"] });
    expect(observations.at(-1)).toMatchObject({ id: sonnet, tools: [name], sys: "" });
    const xml = await readSse(await request(opus, { tools: [tool], tool_choice: "required" }));
    expect(xml.ids).toHaveLength(1);
    expect(xml).toMatchObject({ indices: [0], name, args: JSON.stringify(args), finish: ["tool_calls"], text: "" });
    expect(observations.at(-1).tools).toEqual([]);
    expect(observations.at(-1).sys).toContain("<tools>");
    const followXml = await readSse(await request(opus, { tools: [tool], messages: responseTo(xml.ids[0]) }));
    expect(followXml).toMatchObject({ indices: [], text: "received fixture-result", finish: ["stop"] });
    expect(JSON.stringify(observations.at(-1).last)).toContain("<tool_response>");

    process.env.AGY_FIX_NON_GEMINI_TOOL_FORMAT = "xml";
    const sonnetXml = await readSse(await request(sonnet, { tools: [tool], tool_choice: "required" }));
    expect(sonnetXml).toMatchObject({ indices: [0], name, args: JSON.stringify(args), finish: ["tool_calls"] });
    expect(observations.at(-1)).toMatchObject({ id: sonnet, tools: [] });
    expect(observations.at(-1).sys).toContain("<tools>");
    process.env.AGY_FIX_NON_GEMINI_TOOL_FORMAT = "native";
    const opusNativeOverride = await readSse(await request(opus, { tools: [tool] }));
    expect(opusNativeOverride.ids).toEqual([callId]);
    process.env.AGY_FIX_OPUS_55_TOOL_FORMAT = "native";
    const neon = await readSse(await request(gemini, { tools: [tool] }));
    expect(neon).toMatchObject({ indices: [0], name, args: JSON.stringify(args), finish: ["tool_calls"] });
    expect(observations.at(-1)).toMatchObject({ id: gemini, tools: [] });
    expect(observations.at(-1).sys).toContain("<tools>");
  } finally {
    if (previousHooks) setProviderHooks(provider, previousHooks);
    if (oldGeneralMode === undefined) delete process.env.AGY_FIX_NON_GEMINI_TOOL_FORMAT;
    else process.env.AGY_FIX_NON_GEMINI_TOOL_FORMAT = oldGeneralMode;
    if (oldMode === undefined) delete process.env.AGY_FIX_OPUS_55_TOOL_FORMAT;
    else process.env.AGY_FIX_OPUS_55_TOOL_FORMAT = oldMode;
    await gateway?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
