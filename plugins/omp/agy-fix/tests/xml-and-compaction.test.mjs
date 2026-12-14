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
import { wrapAcpConnection } from "../src/transport.mjs";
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

	test("encodes downstream standard tools into XML upstream, decodes <invoke> back to standard toolCall, and hits live resume + post-eviction fork across non-canonical XML replies", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zproxy-agy-xml-bridge-"));
		let host = new AgyHost(tmpDir);
		let turn = 0;
		let activeSessionId = null;

		const harness = createFakeAcpHarness({
			onNewSession: (sessionId) => {
				activeSessionId = sessionId;
				createFakeAgySqliteDb(conversationStorePath(tmpDir, sessionId), {
					steps: [{ idx: 0, stepType: 14, payload: "turn1" }],
					genMetadatas: [{ idx: 0, usedTokens: 15_000, maxTokenLimit: 512_000 }],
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
			AGY_NEON_MODEL,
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
			AGY_NEON_MODEL,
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
			AGY_NEON_MODEL,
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
			486_400,
		);
		expect(resolveThresholdTokens(AGY_CLAUDE_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_CLAUDE_MODEL))).toBe(
			798_000,
		);
		expect(resolveThresholdTokens(ULTRA_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, ULTRA_NEON_MODEL))).toBe(
			996_147,
		);
		expect(() => setModelCompactionPoint(settings, AGY_NEON_MODEL, "450k")).not.toThrow();
		expect(resolveThresholdTokens(AGY_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_NEON_MODEL))).toBe(
			427_500,
		);
		expect(() => setModelCompactionPoint(settings, AGY_NEON_MODEL, "")).not.toThrow();
		expect(shouldCompact(486_401, AGY_NEON_MODEL.contextWindow, resolveModelCompactionSettings(settings, AGY_NEON_MODEL))).toBe(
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
});
