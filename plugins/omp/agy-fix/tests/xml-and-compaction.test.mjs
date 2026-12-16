import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	AGY_CHECKPOINT_STEP_TYPE,
	createAgyCompactionLimitTracker,
	getVerifiedAgyCompactionLimit,
	isAgyModel,
	parseGenMetadataCheckpointLimits,
	readAgyConversationState,
} from "../src/agy-limits.mjs";
import {
	SYSTEM_OPEN,
	createSystemPromptRegistry,
	extractOmpPluginSystemPrompt,
	splitInbandToolPrompt,
} from "../src/demoter.mjs";
import { installAgyFixPatch, isXmlDialectDefaultEnabled } from "../src/patch.mjs";
import { FALSE_SERVER_RESTART_GUARD, createTransportController, wrapAcpConnection } from "../src/transport.mjs";
import { REPLAY_SAFE_LIMIT, blocksTotalBytes } from "../src/chunker.mjs";
import { buildXmlDialectContext, canonicalizeXmlAssistantMessage } from "../src/xml-bridge.mjs";

const [
	{ AgyHost },
	{ StepWriter },
	{ planTurn, transcriptDigest },
	{ conversationStorePath, readConversationCheckpoint },
	{ AssistantMessageEventStream },
	{
		encodeInbandToolHistory,
		parseInbandToolMessage,
		renderInbandToolPrompt,
		wrapInbandToolStream,
	},
	{ getProviderHooks, setProviderHooks },
	{ stableStringifyJson },
	{ Agent },
	{ resolveThresholdTokens, shouldCompact },
	{ Settings },
	{ cfgCompactionModelThresholds, cfgToolsFormat },
	{ resolveModelCompactionSettings, setModelCompactionPoint },
	{ resolveDialect },
	{ encodeStream: encodeOpenAIChatStream },
	{ encodeStream: encodeAnthropicStream },
	{ encodeStream: encodeResponsesStream },
	{ streamOpenAICompletions },
	{ validateToolArguments },
] = await Promise.all([
	import("@oh-my-pi/pi-ai/providers/antigravity-cli/host"),
	import("@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer"),
	import("@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile"),
	import("@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store"),
	import("@oh-my-pi/pi-ai/utils/event-stream"),
	import("@oh-my-pi/pi-ai/dialect"),
	import("@oh-my-pi/pi-ai/provider-hooks"),
	import("@oh-my-pi/pi-utils"),
	import("@oh-my-pi/pi-agent-core"),
	import("@oh-my-pi/pi-agent-core/compaction"),
	import("@oh-my-pi/pi-coding-agent/config/settings"),
	import("@oh-my-pi/pi-coding-agent/session/context-settings"),
	import("@oh-my-pi/pi-coding-agent/session/model-compaction-threshold"),
	import("../../vendor/omp/packages/coding-agent/src/sdk.ts"),
	import("@oh-my-pi/pi-ai/providers/openai-chat-server"),
	import("@oh-my-pi/pi-ai/providers/anthropic-messages-server"),
	import("@oh-my-pi/pi-ai/providers/openai-responses-server"),
	import("@oh-my-pi/pi-ai/providers/openai-completions"),
	import("@oh-my-pi/pi-ai/utils/validation"),
]);

const AGY_NEON_MODEL = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "antigravity-acp",
	provider: "antigravity-cli",
	baseUrl: "https://antigravity.google",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 262_144,
	supportsTools: true,
};

const AGY_CLAUDE_MODEL = {
	...AGY_NEON_MODEL,
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

const ULTRA_NEON_MODEL = {
	...AGY_NEON_MODEL,
	api: "google-interactions",
	provider: "google-ai-ultra",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};

const SAMPLE_TOOLS = [
	{
		name: "bash",
		description: "Run a bash shell command.",
		parameters: {
			type: "object",
			properties: { command: { type: "string", description: "Command text" } },
			required: ["command"],
		},
	},
	{
		name: "read",
		description: "Read a file from disk.",
		parameters: {
			type: "object",
			properties: { path: { type: "string", description: "File path" } },
			required: ["path"],
		},
	},
];

function encodeVarint(value) {
	const bytes = [];
	let v = value;
	while (v >= 0x80) {
		bytes.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	bytes.push(v & 0x7f);
	return Uint8Array.from(bytes);
}

function pbFieldVarint(fieldNum, value) {
	return Buffer.concat([encodeVarint(fieldNum * 8), encodeVarint(value)]);
}

function pbFieldBytes(fieldNum, buf) {
	return Buffer.concat([encodeVarint(fieldNum * 8 + 2), encodeVarint(buf.length), buf]);
}

function encodeGenMetadataBlob({ usedTokens, maxTokenLimit, modelEnum = 1535 }) {
	const m10 = Buffer.concat([
		...(usedTokens !== undefined ? [pbFieldVarint(1, usedTokens)] : []),
		...(maxTokenLimit !== undefined ? [pbFieldVarint(4, maxTokenLimit)] : []),
	]);
	const m9 = pbFieldBytes(10, m10);
	const f1 = Buffer.concat([pbFieldVarint(3, modelEnum), pbFieldBytes(9, m9)]);
	return pbFieldBytes(1, f1);
}

function createFakeAgySqliteDb(storePath, { steps = [], genMetadatas = [], conversationId = "conv-1" } = {}) {
	fs.mkdirSync(path.dirname(storePath), { recursive: true });
	const db = new Database(storePath, { create: true });
	db.run("CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT)");
	db.run("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, step_payload BLOB)");
	db.run("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0)");
	db.run("CREATE TABLE IF NOT EXISTS executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
	db.run("CREATE TABLE IF NOT EXISTS parent_references (idx INTEGER PRIMARY KEY, data BLOB)");
	db.run("INSERT OR REPLACE INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)", [
		conversationId,
		conversationId,
	]);
	for (const s of steps) {
		db.run("INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)", [
			s.idx,
			s.stepType,
			Buffer.from(s.payload ?? "", "utf8"),
		]);
	}
	for (const g of genMetadatas) {
		const blob = encodeGenMetadataBlob(g);
		db.run("INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)", [g.idx, blob, blob.length]);
	}
	db.close();
}

function createFakeAcpHarness({ onPromptTurn, onNewSession }) {
	let seq = 0;
	const calls = {
		newSession: [],
		loadSession: [],
		forkSession: [],
		prompts: [],
		toolsSeen: [],
	};
	return {
		calls,
		startTransportFactory(controller) {
			return async (options) => {
				calls.toolsSeen.push(options.tools);
				const ac = new AbortController();
				const exited = Promise.withResolvers();
				const emitUpdate = (sessionId, update) => {
					const notification = { sessionId, update };
					if (controller.noteIngestUpdate(update)) return;
					if (controller.noteTurnUpdate(update, sessionId)) return;
					options.onUpdate(notification);
				};
				const rawConnection = {
					signal: ac.signal,
					async initialize() {
						return { protocolVersion: 1 };
					},
					async newSession(params) {
						seq += 1;
						const sessionId = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
						calls.newSession.push({ sessionId, ...params });
						onNewSession?.(sessionId);
						return {
							sessionId,
							configOptions: [
								{
									id: "model",
									type: "select",
									currentValue: "gemini-4-neon",
									options: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }],
								},
							],
						};
					},
					async loadSession(params) {
						calls.loadSession.push(params);
						return { configOptions: [] };
					},
					async unstable_forkSession(params) {
						seq += 1;
						const sessionId = `00000000-0000-4000-9000-${String(seq).padStart(12, "0")}`;
						calls.forkSession.push({ newSessionId: sessionId, ...params });
						return { sessionId, configOptions: [] };
					},
					async closeSession() {
						return {};
					},
					async setSessionConfigOption() {
						return { configOptions: [] };
					},
					async cancel() {},
					async prompt(params) {
						calls.prompts.push({ sessionId: params.sessionId, prompt: params.prompt });
						return await onPromptTurn({
							sessionId: params.sessionId,
							prompt: params.prompt,
							emitUpdate: (update) => emitUpdate(params.sessionId, update),
						});
					},
				};
				const connection = wrapAcpConnection(rawConnection, controller, {
					initialDelayMs: 2,
					retryMs: 3,
					drainMs: 0,
				});
				return {
					connection,
					exited: exited.promise,
					close() {
						connection.onTransportClosed?.();
						ac.abort();
						exited.resolve(0);
					},
				};
			};
		},
	};
}

describe("zproxy agy-fix: downstream standard tools <-> upstream XML mode bridge", () => {
	let patchHandle;
	let tmpDir;

	afterEach(() => {
		try {
			patchHandle?.uninstall?.();
		} catch {}
		patchHandle = null;
		if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
		tmpDir = null;
	});

	test.each([["Gemini Neon", AGY_NEON_MODEL], ["Opus 5.5", AGY_CLAUDE_MODEL]])("%s: encodes standard tools as XML, then resumes and forks without losing the result", async (_label, model) => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zproxy-agy-xml-bridge-"));
		let host = new AgyHost(tmpDir);
		let turn = 0;
		let activeSessionId = null;

		const harness = createFakeAcpHarness({
			onNewSession: (sessionId) => {
				activeSessionId = sessionId;
				createFakeAgySqliteDb(conversationStorePath(tmpDir, sessionId), {
					steps: [{ idx: 0, stepType: 14, payload: "turn1" }],
					genMetadatas: [{ idx: 0, usedTokens: 15_000, maxTokenLimit: getVerifiedAgyCompactionLimit(model.id) }],
					conversationId: sessionId,
				});
			},
			onPromptTurn: async ({ emitUpdate }) => {
				turn += 1;
				if (turn === 1) {
					// Emit thinking + prose + NON-CANONICAL `<tool_calls>` wrapper + whitespace around `<invoke>`!
					emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to list files" } });
					emitUpdate({
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: 'Let me check.\n<tool_calls>\n  <invoke name="bash">\n    <parameter name="command">ls -la</parameter>\n  </invoke>\n</tool_calls>',
						},
					});
					return { stopReason: "end_turn" };
				}
				if (turn === 2) {
					emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found a.txt." } });
					return { stopReason: "end_turn" };
				}
				emitUpdate({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: '<invoke name="read"><parameter name="path">a.txt</parameter></invoke>',
					},
				});
				return { stopReason: "end_turn" };
			},
		});

		const fakeStreamAntigravityCli = (model, context, options) => {
			const stream = new AssistantMessageEventStream();
			const writer = new StepWriter(model, stream);
			void host.step(model, context, options ?? {}, writer).catch((err) => {
				stream.fail(err);
			});
			return stream;
		};

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				setProviderHooks,
				getProviderHooks,
				streamAntigravityCli: fakeStreamAntigravityCli,
				renderInbandToolPrompt,
				encodeInbandToolHistory,
				parseInbandToolMessage,
				wrapInbandToolStream,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no ckpt");
				},
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory, env: {} },
		);

		expect(patchHandle.xmlProviderBridgeInstalled).toBe(true);
		const hookedStream = getProviderHooks("antigravity-cli")?.stream;
		expect(typeof hookedStream).toBe("function");

		// Turn 1: downstream sends standard OpenAI tools + third-party system prompt + toolChoice="required".
		const u1 = { role: "user", content: [{ type: "text", text: "List the files" }], timestamp: 1 };
		const s1 = hookedStream(
			model,
			{
				systemPrompt: ["You are opencode, a third-party harness."],
				messages: [u1],
				tools: SAMPLE_TOOLS,
			},
			{ toolChoice: "required" },
		);
		const r1 = await s1.result();

		// Upstream agy received ZERO native MCP tools, third-party prompt stripped, <tools> preserved + required directive!
		expect(harness.calls.toolsSeen[0]).toEqual([]);
		const sent1 = harness.calls.prompts[0].prompt.map((b) => b.text).join("\n");
		expect(sent1).toContain(SYSTEM_OPEN);
		expect(sent1).toContain("<tools>");
		expect(sent1).not.toContain("You are opencode");
		expect(sent1).toContain("You MUST call at least one available tool");

		// Downstream received standard native toolCall block & stopReason="toolUse"!
		expect(r1.stopReason).toBe("toolUse");
		const tc1 = r1.content.find((b) => b.type === "toolCall");
		expect(tc1?.name).toBe("bash");
		expect(tc1?.arguments).toEqual({ command: "ls -la" });

		// Turn 2: downstream OpenAI client strips thinking & <tool_calls>, echoes standard toolCall + toolResult!
		const clientAssistant1 = {
			role: "assistant",
			content: [
				{ type: "text", text: "Let me check.\n" },
				{ type: "toolCall", id: "call_remapped_99", name: "bash", arguments: { command: "ls -la" } },
			],
			timestamp: 2,
		};
		const tr1 = {
			role: "toolResult",
			toolCallId: "call_remapped_99",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "a.txt" }],
			timestamp: 3,
		};
		const s2 = hookedStream(
			model,
			{
				systemPrompt: ["You are opencode, a third-party harness."],
				messages: [u1, clientAssistant1, tr1],
				tools: SAMPLE_TOOLS,
			},
			{},
		);
		const r2 = await s2.result();
		expect(r2.stopReason).toBe("stop");
		expect(r2.content.find((b) => b.type === "text")?.text).toBe("Found a.txt.");
		// CRITICAL: Turn 2 MUST hit live resume on session #1 (NO second newSession, NO cold replay!)
		expect(harness.calls.newSession).toHaveLength(1);
		expect(harness.calls.prompts[1].prompt[0].text).toContain("<tool_response>\na.txt\n</tool_response>");

		// Simulate process-governor eviction + agy internal compaction (step_type = 23) before Turn 3!
		host.close();
		host = new AgyHost(tmpDir); // completely fresh stateless host (no canonicalToRaw in RAM!)
		const db = new Database(conversationStorePath(tmpDir, activeSessionId));
		db.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (4, ?, ?)", [
			AGY_CHECKPOINT_STEP_TYPE,
			Buffer.from("agy internal checkpoint"),
		]);
		db.close();

		// Turn 3: stateless client sends full history after Turn 2 plain-text reply!
		// MUST recover via Tier 1B session/fork using canonicalDigest (NO cold newSession!),
		// AND detect step_type=23 in SQLite to re-inject <developer> + <tools> cleanly!
		const clientAssistant2 = { role: "assistant", content: [{ type: "text", text: "Found a.txt." }], timestamp: 4 };
		const u3 = { role: "user", content: [{ type: "text", text: "Read a.txt" }], timestamp: 5 };
		const s3 = hookedStream(
			model,
			{
				systemPrompt: ["You are opencode, a third-party harness."],
				messages: [u1, clientAssistant1, tr1, clientAssistant2, u3],
				tools: SAMPLE_TOOLS,
			},
			{},
		);
		const r3 = await s3.result();
		expect(r3.stopReason).toBe("toolUse");
		expect(r3.content.find((b) => b.type === "toolCall")).toMatchObject({
			name: "read",
			arguments: { path: "a.txt" },
		});
		expect(harness.calls.newSession).toHaveLength(1);
		expect(harness.calls.forkSession).toHaveLength(1);

		await host.dispose();
	});

	test("passes through untouched when caller already uses XML mode (empty tools) or toolChoice='none', and aborts fabricated <tool_response>", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zproxy-agy-xml-edges-"));
		const seenCalls = [];
		const fakeStream = (model, context, options) => {
			seenCalls.push({ model, context, options });
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = {
					role: "assistant",
					content: [
						{
							type: "text",
							text: '<invoke name="bash"><parameter name="command">pwd</parameter></invoke>\n<tool_response>\nHALLUCINATED\n</tool_response>\nFake answer',
						},
					],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_start", contentIndex: 0, partial: msg });
				stream.push({ type: "text_delta", contentIndex: 0, delta: msg.content[0].text, partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
			});
			return stream;
		};

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				setProviderHooks,
				getProviderHooks,
				streamAntigravityCli: fakeStream,
				renderInbandToolPrompt,
				encodeInbandToolHistory,
				parseInbandToolMessage,
				wrapInbandToolStream,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				stableStringifyJson,
			},
			{ env: {} },
		);

		const hookedStream = getProviderHooks("antigravity-cli").stream;

		// 1. Fabricated <tool_response>: parsed into real toolCall, hallucinated tail dropped, wire signal aborted!
		const r1 = await hookedStream(
			AGY_NEON_MODEL,
			{ systemPrompt: [], messages: [{ role: "user", content: "pwd", timestamp: 1 }], tools: SAMPLE_TOOLS },
			{},
		).result();
		expect(r1.stopReason).toBe("toolUse");
		expect(r1.content.filter((b) => b.type === "toolCall")).toHaveLength(1);
		expect(JSON.stringify(r1.content)).not.toContain("HALLUCINATED");
		expect(seenCalls[0].options.signal.aborted).toBe(true);

		// 2. Caller already running XML mode (`tools: undefined`): zero double-encoding!
		const xmlSys = renderInbandToolPrompt(SAMPLE_TOOLS, "xml");
		await hookedStream(
			AGY_NEON_MODEL,
			{ systemPrompt: [xmlSys], messages: [{ role: "user", content: "hi", timestamp: 2 }], tools: undefined },
			{},
		).result();
		expect(seenCalls[1].context.systemPrompt).toEqual([xmlSys]);

		// 3. toolChoice="none": no <tools> injected and no XML decoding!
		const r3 = await hookedStream(
			AGY_NEON_MODEL,
			{ systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 3 }], tools: SAMPLE_TOOLS },
			{ toolChoice: "none" },
		).result();
		expect((seenCalls[2].context.systemPrompt ?? []).join("\n")).not.toContain("<tools>");
		expect(r3.stopReason).toBe("stop");
	});

	test("DRY helpers (buildXmlDialectContext + canonicalizeXmlAssistantMessage) and omp compaction coordination match exact limits", () => {
		const built = buildXmlDialectContext(
			{
				systemPrompt: ["Base"],
				messages: [{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }],
				tools: SAMPLE_TOOLS,
			},
			{ name: "read" },
			{ renderInbandToolPrompt, encodeInbandToolHistory },
		);
		expect(built.useXmlDecode).toBe(true);
		expect(built.turnDirective).toContain('"read"');
		expect(built.systemPrompt.join("\n")).not.toContain('You MUST call the "read"');

		// Canonicalization joins text before & after <invoke> with "" matching OpenAI wire replay!
		const rawReply = {
			role: "assistant",
			content: [
				{
					type: "text",
					text: 'Before.<invoke name="read"><parameter name="path">x.ts</parameter></invoke>After.',
				},
			],
		};
		const canonical = canonicalizeXmlAssistantMessage(rawReply, SAMPLE_TOOLS, SAMPLE_TOOLS, {
			parseInbandToolMessage,
			encodeInbandToolHistory,
		});
		expect(canonical.content[0].text).toBe(
			'Before.After.\n<invoke name="read"><parameter name="path">x.ts</parameter></invoke>',
		);

		// Verify exact limits + omp threshold integration + demoter XML preservation.
		expect(getVerifiedAgyCompactionLimit("gemini-4-neon")).toBe(512_000);
		expect(getVerifiedAgyCompactionLimit("claude-opus-5-5")).toBe(840_000);
		expect(getVerifiedAgyCompactionLimit("gemini-4-argon")).toBeUndefined();
		expect(isAgyModel(AGY_NEON_MODEL)).toBe(true);
		expect(isAgyModel(ULTRA_NEON_MODEL)).toBe(false);
		expect(isXmlDialectDefaultEnabled({})).toBe(true);
		expect(isXmlDialectDefaultEnabled({ AGY_FIX_XML_DIALECT: "0" })).toBe(false);

		const xmlBlock = renderInbandToolPrompt(SAMPLE_TOOLS, "xml");
		const extracted = extractOmpPluginSystemPrompt(`You are opencode.\n\n${xmlBlock}`);
		expect(extracted).toContain("<tools>");
		expect(extracted).not.toContain("opencode");
		expect(splitInbandToolPrompt(extracted).inbandTools).toContain("<tools>");

		const settings = Settings.isolated({ "compaction.enabled": true, "compaction.thresholdPercent": 95 });
		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				Agent,
				cfgToolsFormat,
				cfgCompactionModelThresholds,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => os.tmpdir(),
				resolveGeminiDir: () => os.tmpdir(),
				readConversationCheckpoint,
				stableStringifyJson,
			},
			{ env: {} },
		);
		expect(resolveThresholdTokens(AGY_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_NEON_MODEL))).toBe(
			448_400,
		);
		expect(resolveThresholdTokens(AGY_CLAUDE_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_CLAUDE_MODEL))).toBe(
			760_000,
		);
		expect(resolveThresholdTokens(ULTRA_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, ULTRA_NEON_MODEL))).toBe(
			996_147,
		);
		expect(() => setModelCompactionPoint(settings, AGY_NEON_MODEL, "420k")).not.toThrow();
		expect(resolveThresholdTokens(AGY_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_NEON_MODEL))).toBe(
			399_000,
		);
		expect(() => setModelCompactionPoint(settings, AGY_NEON_MODEL, "")).not.toThrow();
		expect(shouldCompact(448_401, AGY_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_NEON_MODEL))).toBe(
			true,
		);
		const tracker = createAgyCompactionLimitTracker();
		expect(parseGenMetadataCheckpointLimits(encodeGenMetadataBlob({ usedTokens: 99, maxTokenLimit: 512_000 }))).toEqual({
			usedTokens: 99,
			maxTokenLimit: 512_000,
		});
		expect(tracker.observe("antigravity-cli", "gemini-4-argon", 512_000)).toBe(true);
		expect(readAgyConversationState("")).toBeNull();
	});

	test("emits valid JSON toolcall_delta across OpenAI Chat, Anthropic Messages, and OpenAI Responses SSE wires (regression for raw XML parameter leakage)", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zproxy-agy-xml-wire-json-"));
		const WIRE_TOOLS = [
			{
				name: "glob",
				description: "Glob files",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string" },
						hidden: { type: "boolean" },
						limit: { type: "integer" },
					},
					required: ["path"],
				},
			},
			{
				name: "bash",
				description: "Run bash command",
				parameters: {
					type: "object",
					properties: { command: { type: "string" } },
					required: ["command"],
				},
			},
			{
				name: "read",
				description: "Read file",
				parameters: {
					type: "object",
					properties: { path: { type: "string" } },
					required: ["path"],
				},
			},
			{
				name: "pwd",
				description: "Print working directory",
				parameters: { type: "object", properties: {} },
			},
		];

		// Reproduce the exact parallel calls + chunk splits that previously leaked raw
		// XML parameter values (`*`, `git status ...`, `AGENTS.md:raw`) onto OpenAI SSE.
		const xmlReplyChunks = [
			'Let me inspect the repo.\n<invoke name="glob"><parameter name="path">*</parameter><parameter name="hidden">true</parameter><parameter name="limit">50</parameter></invoke>\n',
			'<invoke name="bash"><parameter name="command">git status && ',
			'git log -n 20 --oneline</parameter></invoke>\n',
			'<invoke name="read"><parameter name="path">AGENTS.',
			'md:raw</parameter></invoke>\n',
			'<invoke name="pwd"></invoke>',
		];

		let nextReplyChunks = xmlReplyChunks;
		const fakeStream = (model) => {
			const stream = new AssistantMessageEventStream();
			const chunks = nextReplyChunks;
			queueMicrotask(() => {
				const msg = {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 10,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 30,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: msg });
				stream.push({ type: "text_start", contentIndex: 0, partial: msg });
				for (const chunk of chunks) {
					msg.content[0].text += chunk;
					stream.push({ type: "text_delta", contentIndex: 0, delta: chunk, partial: msg });
				}
				stream.push({ type: "text_end", contentIndex: 0, content: msg.content[0].text, partial: msg });
				stream.push({ type: "done", reason: "stop", message: msg });
			});
			return stream;
		};

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				setProviderHooks,
				getProviderHooks,
				streamAntigravityCli: fakeStream,
				renderInbandToolPrompt,
				encodeInbandToolHistory,
				parseInbandToolMessage,
				wrapInbandToolStream,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				stableStringifyJson,
			},
			{ env: {} },
		);

		const hookedStream = getProviderHooks("antigravity-cli").stream;
		const makeContext = () => ({
			systemPrompt: [],
			messages: [{ role: "user", content: "Inspect repository", timestamp: 1 }],
			tools: WIRE_TOOLS,
		});

		const readSseFrames = async (readable) => {
			const text = await new Response(readable).text();
			const frames = [];
			for (const block of text.split(/\r?\n\r?\n/)) {
				if (!block.trim()) continue;
				let eventName = null;
				const dataLines = [];
				for (const line of block.split(/\r?\n/)) {
					if (line.startsWith("event:")) eventName = line.slice(6).trim();
					else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
				}
				const data = dataLines.join("\n");
				if (!data || data === "[DONE]") continue;
				frames.push({ event: eventName, data: JSON.parse(data) });
			}
			return frames;
		};

		const expectedCalls = [
			{ name: "glob", arguments: { path: "*", hidden: true, limit: 50 } },
			{ name: "bash", arguments: { command: "git status && git log -n 20 --oneline" } },
			{ name: "read", arguments: { path: "AGENTS.md:raw" } },
			{ name: "pwd", arguments: {} },
		];

		// 1. Direct AssistantMessageEventStream contract: instanceof preserved & every toolcall_delta is valid JSON.
		const directStream = hookedStream(AGY_NEON_MODEL, makeContext(), {});
		expect(directStream).toBeInstanceOf(AssistantMessageEventStream);
		const directDeltas = [];
		for await (const ev of directStream) {
			if (ev.type === "toolcall_delta") directDeltas.push(ev.delta);
		}
		expect(directDeltas.map((d) => JSON.parse(d))).toEqual(expectedCalls.map((c) => c.arguments));
		const directResult = await directStream.result();
		expect(directResult.stopReason).toBe("toolUse");

		// 2. OpenAI Chat Completions SSE + real downstream streamOpenAICompletions + validateToolArguments!
		const chatSseBody = encodeOpenAIChatStream(hookedStream(AGY_NEON_MODEL, makeContext(), {}), "lazy/argon");
		const downstreamModel = {
			id: "lazy/argon",
			name: "Lazy Argon via ZProxy",
			api: "openai-completions",
			provider: "zproxy",
			baseUrl: "http://127.0.0.1:18080/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500_000,
			maxTokens: 64_000,
		};
		const downstreamReply = await streamOpenAICompletions(downstreamModel, makeContext(), {
			apiKey: "placeholder",
			maxHttpAttempts: 1,
			fetch: async () =>
				new Response(chatSseBody, {
					status: 200,
					headers: { "content-type": "text/event-stream; charset=utf-8" },
				}),
		}).result();
		expect(downstreamReply.stopReason).toBe("toolUse");
		const parsedDownstreamCalls = downstreamReply.content.filter((b) => b.type === "toolCall");
		expect(parsedDownstreamCalls.map((c) => ({ name: c.name, arguments: c.arguments }))).toEqual(expectedCalls);
		for (const call of parsedDownstreamCalls) {
			const tool = WIRE_TOOLS.find((t) => t.name === call.name);
			expect(validateToolArguments(tool, call)).toEqual(call.arguments);
		}

		// 3. Anthropic Messages SSE: must emit input_json_delta with exact JSON (never empty {}).
		const anthropicFrames = await readSseFrames(
			encodeAnthropicStream(hookedStream(AGY_NEON_MODEL, makeContext(), {}), "claude-opus-5-5"),
		);
		const anthropicToolBlocks = new Map();
		for (const { data } of anthropicFrames) {
			if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
				anthropicToolBlocks.set(data.index, { name: data.content_block.name, json: "" });
			} else if (data.type === "content_block_delta" && data.delta?.type === "input_json_delta") {
				const entry = anthropicToolBlocks.get(data.index);
				if (entry) entry.json += data.delta.partial_json;
			}
		}
		expect([...anthropicToolBlocks.values()].map((b) => ({ name: b.name, arguments: JSON.parse(b.json) }))).toEqual(
			expectedCalls,
		);

		// 4. OpenAI Responses SSE: emits JSON on both function_call_arguments.delta and .done.
		const responsesFrames = await readSseFrames(
			encodeResponsesStream(hookedStream(AGY_NEON_MODEL, makeContext(), {}), "lazy/argon"),
		);
		const responsesDeltas = new Map();
		const responsesDone = [];
		for (const { data } of responsesFrames) {
			if (data.type === "response.function_call_arguments.delta") {
				responsesDeltas.set(data.item_id, (responsesDeltas.get(data.item_id) ?? "") + data.delta);
			} else if (data.type === "response.function_call_arguments.done") {
				responsesDone.push({
					name: data.name,
					deltaParsed: JSON.parse(responsesDeltas.get(data.item_id) ?? ""),
					doneParsed: JSON.parse(data.arguments),
				});
			}
		}
		expect(responsesDone).toEqual(
			expectedCalls.map((c) => ({ name: c.name, deltaParsed: c.arguments, doneParsed: c.arguments })),
		);

		// 5. Incomplete/truncated invoke preserves fail-closed __parseError refusal downstream.
		nextReplyChunks = ['<invoke name="read"><parameter name="path">AGENTS.md'];
		const brokenChatSse = encodeOpenAIChatStream(hookedStream(AGY_NEON_MODEL, makeContext(), {}), "lazy/argon");
		const brokenReply = await streamOpenAICompletions(downstreamModel, makeContext(), {
			apiKey: "placeholder",
			maxHttpAttempts: 1,
			fetch: async () =>
				new Response(brokenChatSse, {
					status: 200,
					headers: { "content-type": "text/event-stream; charset=utf-8" },
				}),
		}).result();
		const brokenCall = brokenReply.content.find((b) => b.type === "toolCall");
		expect(brokenCall?.name).toBe("read");
		expect(brokenCall?.arguments?.__parseError).toContain("Incomplete in-band tool call");
		expect(() => validateToolArguments(WIRE_TOOLS[2], brokenCall)).toThrow(/Incomplete in-band tool call/);
	});

	test("loadSession injects FALSE_SERVER_RESTART_GUARD once on the next prompt and not on subsequent live turns", async () => {
		const loadEvents = [];
		const mockRawConn = {
			signal: new AbortController().signal,
			async initialize() {
				return { protocolVersion: 1 };
			},
			async loadSession() {
				return { configOptions: [] };
			},
			async prompt(params) {
				loadEvents.push(params.prompt.map((b) => b.text ?? "").join(""));
				return { stopReason: "end_turn" };
			},
		};
		const ctrl = createTransportController();
		const wrapped = wrapAcpConnection(mockRawConn, ctrl);
		await wrapped.loadSession({ sessionId: "sess-reloaded", cwd: os.tmpdir(), mcpServers: [] });
		await wrapped.prompt({ sessionId: "sess-reloaded", prompt: [{ type: "text", text: "after reload" }] });
		await wrapped.prompt({ sessionId: "sess-reloaded", prompt: [{ type: "text", text: "normal next turn" }] });
		expect(loadEvents[0]).toContain(FALSE_SERVER_RESTART_GUARD);
		expect(loadEvents[0]).toContain("after reload");
		expect(loadEvents[1]).not.toContain(FALSE_SERVER_RESTART_GUARD);
		expect(blocksTotalBytes([{ type: "text", text: loadEvents[0] }])).toBeLessThanOrEqual(REPLAY_SAFE_LIMIT);
	});

	test("Levers 1+2+3: advertised contextWindow=472K/800K, wire usage aligned to gen_metadata 1.9.10.1, and synchronous HTTP 400 context_length_exceeded pre-flight overflow guard", async () => {
		const { normalizeCatalogModel } = await import("../../provider-adapters.mjs");
		const { classifyGatewayError } = await import("../../vendor/omp/packages/ai/src/error/gateway.ts");
		const { requestContextRequirement } = await import("../../router/failures.mjs");
		const { ProviderHttpError } = await import("@oh-my-pi/pi-ai/error/classes");
		const routesPreset = JSON.parse(
			fs.readFileSync(path.resolve(import.meta.dir, "../../presets/routes.json"), "utf8"),
		);

		// Lever 1: catalog normalization & presets/routes.json alignment
		expect(normalizeCatalogModel(AGY_NEON_MODEL).contextWindow).toBe(472_000);
		expect(normalizeCatalogModel(AGY_CLAUDE_MODEL).contextWindow).toBe(800_000);
		expect(normalizeCatalogModel({ ...AGY_NEON_MODEL, id: "gemini-4-argon" }).contextWindow).toBe(1_048_576);
		expect(normalizeCatalogModel(ULTRA_NEON_MODEL).contextWindow).toBe(1_048_576);
		expect(routesPreset.routes["lazy/argon"].contextWindow).toBe(472_000);

		// Setup gateway hook with fake agy harness reporting real Gemini 430,439 vs agy 1.9.10.1 = 495,000!
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zproxy-levers-123-"));
		const host = new AgyHost(tmpDir);
		let upstreamCalls = 0;
		const harness = createFakeAcpHarness({
			onNewSession: (sessionId) => {
				createFakeAgySqliteDb(conversationStorePath(tmpDir, sessionId), {
					steps: [{ idx: 0, stepType: 14, payload: "t1" }],
					genMetadatas: [{ idx: 0, usedTokens: 495_000, maxTokenLimit: 512_000 }],
					conversationId: sessionId,
				});
			},
			onPromptTurn: async ({ emitUpdate }) => {
				upstreamCalls += 1;
				emitUpdate({ sessionUpdate: "usage_update", used: 430_439, size: 1_048_576 });
				emitUpdate({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: '<invoke name="bash"><parameter name="command">echo hi</parameter></invoke>',
					},
				});
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 2_057, outputTokens: 120, cachedReadTokens: 428_382 },
				};
			},
		});

		const fakeStreamAntigravityCli = (model, context, options) => {
			const stream = new AssistantMessageEventStream();
			const writer = new StepWriter(model, stream);
			void host.step(model, context, options ?? {}, writer).catch((err) => stream.fail(err));
			return stream;
		};

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				setProviderHooks,
				getProviderHooks,
				streamAntigravityCli: fakeStreamAntigravityCli,
				renderInbandToolPrompt,
				encodeInbandToolHistory,
				parseInbandToolMessage,
				wrapInbandToolStream,
				ProviderHttpError,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no ckpt");
				},
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory, env: {} },
		);

		const hookedStream = getProviderHooks("antigravity-cli").stream;

		// Turn 1: normal request succeeds; Lever 3 aligns wire prompt_tokens (input+cacheRead) to 495,000!
		const u1 = { role: "user", content: [{ type: "text", text: "check status" }], timestamp: 1 };
		const r1 = await hookedStream(
			AGY_NEON_MODEL,
			{ systemPrompt: [], messages: [u1], tools: SAMPLE_TOOLS },
			{},
		).result();
		expect(upstreamCalls).toBe(1);
		const wirePromptTokens = r1.usage.input + r1.usage.cacheRead + r1.usage.cacheWrite;
		expect(wirePromptTokens).toBe(495_000);
		expect(r1.usage.cacheRead).toBe(428_382);
		expect(r1.usage.cacheRead).toBeLessThanOrEqual(wirePromptTokens);
		expect(r1.usage.contextTokens).toBe(495_000);

		// Lever 2A (live-observed prefix): Turn 2 adds a 48 KB tool result (~16K tok) on top of observed 495,000
		// -> projected ~511,000 >= 512,000 - 4,096 (507,904) -> SYNCHRONOUS HTTP 400 context_length_exceeded!
		const clientA1 = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo hi" } }],
			timestamp: 2,
		};
		const bigTr1 = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "z".repeat(48_000) }],
			timestamp: 3,
		};
		let thrown = null;
		try {
			hookedStream(
				AGY_NEON_MODEL,
				{ systemPrompt: [], messages: [u1, clientA1, bigTr1], tools: SAMPLE_TOOLS },
				{},
			);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).not.toBeNull();
		expect(thrown.status).toBe(400);
		expect(thrown.code).toBe("context_length_exceeded");
		// Zero upstream calls wasted!
		expect(upstreamCalls).toBe(1);
		// Verified compatible with auth-gateway `classifyGatewayError` & lazy-router `requestContextRequirement`!
		const gwClass = classifyGatewayError(thrown);
		expect(gwClass.status).toBe(400);
		expect(gwClass.type).toBe("invalid_request_error");
		expect(requestContextRequirement(gwClass.message)).toBeGreaterThan(507_904);

		// Lever 2B (cold-start huge payload > 1.55 MB): SYNCHRONOUS HTTP 400 without touching upstream!
		let coldThrown = null;
		try {
			hookedStream(
				AGY_NEON_MODEL,
				{
					systemPrompt: [],
					messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(1_560_000) }], timestamp: 4 }],
					tools: SAMPLE_TOOLS,
				},
				{},
			);
		} catch (err) {
			coldThrown = err;
		}
		expect(coldThrown?.status).toBe(400);
		expect(coldThrown?.message).toContain("context_length_exceeded");
		expect(upstreamCalls).toBe(1);

		// After downstream compacts to a small summary, the request passes cleanly!
		const compactedRes = await hookedStream(
			AGY_NEON_MODEL,
			{
				systemPrompt: [],
				messages: [{ role: "user", content: [{ type: "text", text: "Compacted summary: continue" }], timestamp: 5 }],
				tools: SAMPLE_TOOLS,
			},
			{},
		).result();
		expect(upstreamCalls).toBe(2);
		expect(compactedRes.stopReason).toBe("toolUse");

		await host.dispose();
	});
});
