import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hasNativeCheckpoint, installAgyFixPatch } from "../src/patch.mjs";
import { SYSTEM_OPEN } from "../src/demoter.mjs";
import {
	ChunkIngestError,
	RestoreFallbackError,
	createTransportController,
	resolveRealAgyBinary,
	sendIngestChunk,
	wrapAcpConnection,
} from "../src/transport.mjs";

const [{ AgyHost }, { StepWriter }, { planTurn, transcriptDigest }, { conversationStorePath, readConversationCheckpoint }, { AssistantMessageEventStream }, { stableStringifyJson }, { matchesShakenText }] =
	await Promise.all([
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/host").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/host.ts"),
		),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/step-writer.ts"),
		),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/reconcile.ts"),
		),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/conversation-store.ts"),
		),
		import("@oh-my-pi/pi-ai/utils/event-stream").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/utils/event-stream.ts"),
		),
		import("@oh-my-pi/pi-utils").catch(() => import("/opt/zproxy/omp/vendor/omp/packages/utils/src/index.ts")),
		import("@oh-my-pi/pi-utils/shake-text").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/utils/src/shake-text.ts"),
		),
	]);

function createFakeAgyConversationDb(geminiDir, conversationId) {
	const storePath = conversationStorePath(geminiDir, conversationId);
	fs.mkdirSync(path.dirname(storePath), { recursive: true });
	const db = new Database(storePath);
	try {
		db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
		db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, payload BLOB)");
		db.run("CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, parent_idx INTEGER)");
		db.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, payload BLOB)");
		db.run("CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, payload BLOB)");
		db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [conversationId, "traj-1"]);
		db.run("INSERT INTO steps VALUES (0, X'0102'), (1, X'0304')");
		db.run("INSERT INTO parent_references VALUES (0, 0), (1, 0)");
		db.run("INSERT INTO gen_metadata VALUES (0, X'05')");
		db.run("INSERT INTO executor_metadata VALUES (0, X'06')");
	} finally {
		db.close();
	}
	return storePath;
}

const TEST_MODEL = {
	id: "gemini-4-neon",
	name: "gemini-4-neon",
	api: "antigravity-acp",
	provider: "antigravity-cli",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

/**
 * In-memory fake ACP server implementing initialize, newSession, loadSession,
 * unstable_forkSession, closeSession, setSessionConfigOption, prompt, cancel,
 * and MCP tool calls for deterministic end-to-end AgyHost tests.
 */
function createFakeAcpHarness({ failFork = false, onLoadSession = null, onPromptTurn = null, onCancel = null, modelId = TEST_MODEL.id } = {}) {
	let nextSessionSeq = 1;
	const calls = {
		newSession: [],
		loadSession: [],
		forkSession: [],
		configOptions: [],
		prompts: [],
		cancels: [],
		transportStarts: 0,
		transportCloses: 0,
	};
	const sessions = new Map();
	const activePrompts = new Map();

	const startTransportFactory = (controller) => async (options) => {
		calls.transportStarts += 1;
		const abortController = new AbortController();
		let closed = false;
		const exited = Promise.withResolvers();

		const rawConn = {
			signal: abortController.signal,
			async initialize() {
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {}, close: {} } },
				};
			},
			async newSession(params) {
				calls.newSession.push(structuredClone(params));
				const id = `00000000-0000-4000-8000-${String(nextSessionSeq++).padStart(12, "0")}`;
				sessions.set(id, { prompts: [] });
				return {
					sessionId: id,
					configOptions: [
						{ id: "model", type: "select", currentValue: modelId, options: [{ value: modelId }] },
						{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
					],
				};
			},
			async loadSession(params) {
				calls.loadSession.push(structuredClone(params));
				if (typeof onLoadSession === "function") {
					await onLoadSession(params);
				}
				if (!sessions.has(params.sessionId)) sessions.set(params.sessionId, { prompts: [] });
				return {
					configOptions: [
						{ id: "model", type: "select", currentValue: modelId, options: [{ value: modelId }] },
						{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
					],
				};
			},
			async unstable_forkSession(params) {
				calls.forkSession.push(structuredClone(params));
				if (failFork) throw new Error("Simulated fork failure");
				const id = `11111111-1111-4000-8000-${String(nextSessionSeq++).padStart(12, "0")}`;
				const src = sessions.get(params.sessionId);
				sessions.set(id, { prompts: src ? [...src.prompts] : [], forkedFrom: params.sessionId });
				return {
					sessionId: id,
					configOptions: [
						{ id: "model", type: "select", currentValue: modelId, options: [{ value: modelId }] },
						{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
					],
				};
			},
			async closeSession() {
				return {};
			},
			async setSessionConfigOption(params) {
				calls.configOptions.push(structuredClone(params));
				return {};
			},
			async cancel({ sessionId }) {
				calls.cancels.push(sessionId);
				if (typeof onCancel === "function") {
					await onCancel({ sessionId, activePrompts });
				}
				const pending = activePrompts.get(sessionId);
				if (pending) {
					activePrompts.delete(sessionId);
					pending.resolve({ stopReason: "cancelled" });
				}
			},
			prompt(params) {
				const sessionId = params.sessionId;
				calls.prompts.push({ sessionId, prompt: structuredClone(params.prompt) });
				const state = sessions.get(sessionId) ?? { prompts: [] };
				state.prompts.push(params.prompt);
				sessions.set(sessionId, state);

				// If controller is currently ingesting a pre-chunk, park briefly so the
				// cancel loop deterministically cancels it with zero output.
				if (controller.isIngesting()) {
					const deferred = Promise.withResolvers();
					activePrompts.set(sessionId, deferred);
					return deferred.promise;
				}

				const emitUpdate = (update) => {
					if (controller.noteIngestUpdate(update)) return;
					if (controller.noteTurnUpdate(update)) return;
					options.onUpdate({ sessionId, update });
				};

				return (async () => {
					if (typeof onPromptTurn === "function") {
						return onPromptTurn({ sessionId, params, emitUpdate, onCall: options.onCall, activePrompts });
					}
					emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } });
					return { stopReason: "end_turn" };
				})();
			},
		};

		const connection = wrapAcpConnection(rawConn, controller, {
			initialDelayMs: 2,
			retryMs: 5,
			drainMs: 0,
		});
		return {
			connection,
			exited: exited.promise,
			close() {
				if (closed) return;
				closed = true;
				calls.transportCloses += 1;
				connection.onTransportClosed();
				abortController.abort();
				exited.resolve(0);
			},
		};
	};

	return { calls, sessions, startTransportFactory };
}

describe("agy-fix runtime patch integration", () => {
	let patchHandle = null;
	let tmpDir = null;

	beforeEach(() => {
		// Isolate from any prior activateAgyFix() call in the same test runner process.
		const existing = AgyHost.prototype[Symbol.for("agy-fix.patch-installed.v1")];
		existing?.uninstall?.();
		delete globalThis[Symbol.for("agy-fix.extension-activated.v1")];
	});

	afterEach(() => {
		patchHandle?.uninstall();
		patchHandle = null;
		if (tmpDir) {
			fs.rmSync(tmpDir, { recursive: true, force: true });
			tmpDir = null;
		}
	});

	test("demotes system prompt on session/new, records dense #park checkpoint, and restores Esc abort via official session/fork", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-test-"));
		const recordedCheckpoints = [];
		let executionsReady = false;
		let turnCount = 0;

		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ sessionId, emitUpdate, onCall }) => {
				turnCount += 1;
				if (turnCount === 1) {
					// Turn 1: emit a tool call (#park) so executions === 0 checkpoint fails,
					// testing Tip Registry + official ACP session/fork on Esc recovery!
					emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_bash" });
					// Park the MCP call; never resolves because we simulate Esc abort before Turn 2!
					void onCall("bash", { command: "echo hi" }, sessionId);
					return new Promise(() => {});
				}
				// Turn 2 (after Esc abort -> session/fork): finish with end_turn!
				executionsReady = true;
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RESUMED_OK" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: (_dir, id, digest) => {
					if (!executionsReady) throw new Error("executions === 0");
					const ckpt = { steps: 10, generations: 2, executions: 1 };
					recordedCheckpoints.push({ id, digest, ckpt });
					return ckpt;
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const tools = [{ name: "bash", description: "run bash", parameters: { type: "object", properties: { command: { type: "string" } } } }];
		const u1 = {
			role: "user",
			content: [{ type: "text", text: "<goal_context>\nfirst prompt\n</goal_context>" }],
			timestamp: 1,
		};

		// Turn 1: parks on tool call (#park). Pass a third-party/non-omp system prompt
		// to verify _meta is stripped AND third-party system prompts are NOT injected.
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["TOP SECRET SYSTEM RULES"], messages: [u1], tools }, {}, w1);
		expect(w1.output.stopReason).toBe("toolUse");

		// Verify _meta stripped from newSession and non-omp system prompt is dropped completely.
		expect(harness.calls.newSession).toHaveLength(1);
		expect(harness.calls.newSession[0]._meta).toBeUndefined();
		expect(harness.calls.prompts[0].prompt).toHaveLength(1);
		expect(harness.calls.prompts[0].prompt[0].text).toBe("<goal_context>\nfirst prompt\n</goal_context>");
		expect(harness.calls.prompts[0].prompt[0].text).not.toContain(SYSTEM_OPEN);
		expect(harness.calls.prompts[0].prompt[0].text).not.toContain("TOP SECRET SYSTEM RULES");

		// Simulate Esc abort killing the live host (wiping #ledger)!
		host.close();
		expect(host.replayedDigests()).toBeUndefined();

		// Turn 2: user sends follow-up after Esc abort (unshaken exact prefix -> official ACP session/fork).
		const tr1 = {
			role: "toolResult",
			toolCallId: w1.output.content.find((c) => c.type === "toolCall").id,
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "Aborted by user" }],
			timestamp: 2,
		};
		const u2 = { role: "user", content: [{ type: "text", text: "keep going" }], timestamp: 3 };

		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(
			TEST_MODEL,
			{ systemPrompt: ["TOP SECRET SYSTEM RULES"], messages: [u1, w1.output, tr1, u2], tools },
			{},
			w2,
		);

		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((c) => c.type === "text")?.text).toBe("RESUMED_OK");
		// Verify Happy Path 1B fired: official ACP session/fork called, NO second newSession, NO system re-injection!
		expect(harness.calls.forkSession).toHaveLength(1);
		expect(harness.calls.forkSession[0].sessionId).toBe(w1.output.providerPayload.conversationId);
		expect(harness.calls.forkSession[0]._meta).toBeUndefined();
		expect(harness.calls.newSession).toHaveLength(1);
		const turn2PromptText = harness.calls.prompts[1].prompt.map((b) => b.text).join("\n");
		expect(turn2PromptText).not.toContain(SYSTEM_OPEN);
		// Verify checkpoint was re-recorded under the FULL digest (including u1..w2.output).
		expect(w2.output.providerPayload.digest).toBe(transcriptDigest([u1, w1.output, tr1, u2, w2.output]));
		expect(recordedCheckpoints.some((r) => r.digest === w2.output.providerPayload.digest)).toBe(true);

		await host.dispose();
	});

	test.each([TEST_MODEL, { ...TEST_MODEL, id: "claude-opus-5-5", name: "claude-opus-5-5" }])("Tier 2 cold-ingests and resumes native tools on Turn 2 with $id", async (model) => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-chunk-"));
		let realTurns = 0;

		const harness = createFakeAcpHarness({
			modelId: model.id,
			onPromptTurn: async ({ sessionId, emitUpdate, onCall }) => {
				realTurns += 1;
				if (realTurns === 1) {
					emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_echo" });
					const mcpResult = await onCall("echo", { msg: "ping" }, sessionId);
					// After MCP tool result arrives in Turn 2 (resume!), finish with end_turn!
					emitUpdate({
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `FINAL:${mcpResult.content[0].text}` },
					});
					return { stopReason: "end_turn" };
				}
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UNEXPECTED_NEW_TURN" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("executions === 0");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		// Build a 320 KB DeepSeek -> Gemini transcript (zero antigravityCli payloads!).
		const history = [{ role: "user", content: [{ type: "text", text: "Switch from DeepSeek" }], timestamp: 1 }];
		for (let i = 0; i < 16; i += 1) {
			history.push(
				{
					role: "assistant",
					content: [{ type: "toolCall", id: `ds_${i}`, name: "read", arguments: { path: `f${i}.ts` } }],
					timestamp: 10 + i * 2,
				},
				{
					role: "toolResult",
					toolCallId: `ds_${i}`,
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: `FILE_${i}:` + "z".repeat(20_000) }],
					timestamp: 11 + i * 2,
				},
			);
		}
		history.push({ role: "user", content: [{ type: "text", text: "Now call echo tool" }], timestamp: 999 });

		const host = new AgyHost(tmpDir);
		const tools = [{ name: "echo", description: "echo", parameters: { type: "object", properties: { msg: { type: "string" } } } }];

		const ompPluginSys = [
			"<!-- herdchestra:system-prompt v1 -->\nPLUGIN_RULES\n<!-- /herdchestra:system-prompt -->",
			"You are omp's trusted coding assistant.\n<critical>\nend\n</critical>",
		];

		// Turn 1: Tier 2 ingests prefix chunks via prompt + retry-cancel, then streams final chunk -> toolUse!
		const w1 = new StepWriter(model, new AssistantMessageEventStream());
		await host.step(model, { systemPrompt: ompPluginSys, messages: history, tools }, {}, w1);
		expect(w1.output.stopReason).toBe("toolUse");
		expect(w1.output.content.find((c) => c.type === "toolCall")).toMatchObject({ name: "echo", arguments: { msg: "ping" } });
		expect(harness.calls.cancels.length).toBeGreaterThanOrEqual(2); // >= 2 intermediate chunks cancelled!
		expect(harness.calls.prompts.length).toBeGreaterThanOrEqual(3); // >= 2 pre-chunks + 1 final chunk
		// FIFO RPC barrier: setSessionConfigOption called both on initial configure and after prefix ingestion!
		expect(harness.calls.configOptions.length).toBeGreaterThanOrEqual(2);
		// Demoted omp plugin prompt was placed on the FINAL active chunk (with omp base stripped)!
		expect(harness.calls.prompts[0].prompt[0].text).not.toContain(SYSTEM_OPEN);
		expect(harness.calls.prompts.at(-1).prompt[0].text).toContain(SYSTEM_OPEN);
		expect(harness.calls.prompts.at(-1).prompt[0].text).toContain("PLUGIN_RULES");
		expect(harness.calls.prompts.at(-1).prompt[0].text).not.toContain("You are omp");
		expect(w1.output.providerPayload.digest).toBe(transcriptDigest([...history, w1.output]));

		const promptCountBeforeTurn2 = harness.calls.prompts.length;
		const cancelCountBeforeTurn2 = harness.calls.cancels.length;

		// Turn 2: deliver toolResult -> MUST resume natively over MCP with ZERO re-ingestion!
		const callId = w1.output.content.find((c) => c.type === "toolCall").id;
		const tr = {
			role: "toolResult",
			toolCallId: callId,
			toolName: "echo",
			isError: false,
			content: [{ type: "text", text: "PONG_42" }],
			timestamp: 1000,
		};
		const w2 = new StepWriter(model, new AssistantMessageEventStream());
		await host.step(model, { systemPrompt: ompPluginSys, messages: [...history, w1.output, tr], tools }, {}, w2);

		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((c) => c.type === "text")?.text).toBe("FINAL:PONG_42");
		// Zero extra prompts or cancels on Turn 2: pure live MCP resume!
		expect(harness.calls.prompts.length).toBe(promptCountBeforeTurn2);
		expect(harness.calls.cancels.length).toBe(cancelCountBeforeTurn2);
		expect(harness.calls.newSession).toHaveLength(1);

		await host.dispose();
	});

	test("falls back cleanly to Tier 2 when official ACP session/fork fails", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-forkfail-"));
		const harness = createFakeAcpHarness({ failFork: true });

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const u1 = { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 };
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1], tools: [] }, {}, w1);

		// Wipe live ledger to force restore attempt; fake server rejects session/fork -> must fall back to newSession!
		host.close();
		const u2 = { role: "user", content: [{ type: "text", text: "after fork fail" }], timestamp: 2 };
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1, w1.output, u2], tools: [] }, {}, w2);

		expect(harness.calls.forkSession).toHaveLength(1);
		expect(harness.calls.newSession).toHaveLength(2);
		expect(w2.output.stopReason).toBe("stop");

		await host.dispose();
	});

	test("resolveRealAgyBinary bypasses external agy-shim while respecting custom PI_AGY_PATH", async () => {
		const deps = {
			resolveAgyBinary: async () => "/managed/bin/1.5.25/agy",
			ensureAgyInstalled: async (dir) => `${dir}/1.5.25/agy`,
			agyGeminiDir: () => "/home/u/.omp/antigravity-cli/gemini",
		};
		expect(await resolveRealAgyBinary(deps, {})).toBe("/managed/bin/1.5.25/agy");
		expect(await resolveRealAgyBinary(deps, { PI_AGY_PATH: "/usr/local/bin/agy-shim" })).toBe(
			"/home/u/.omp/antigravity-cli/bin/1.5.25/agy",
		);
		expect(
			await resolveRealAgyBinary(deps, {
				PI_AGY_PATH: "/usr/local/bin/agy-shim",
				AGY_SHIM_REAL: "/opt/real/agy",
			}),
		).toBe("/opt/real/agy");
		// Custom non-shim PI_AGY_PATH delegates to resolveAgyBinary verbatim.
		const customDeps = { ...deps, resolveAgyBinary: async () => "/opt/custom/agy" };
		expect(await resolveRealAgyBinary(customDeps, { PI_AGY_PATH: "/opt/custom/agy" })).toBe("/opt/custom/agy");
	});

	test("stateless OpenAI client (zero providerPayload + stripped thinking) hits live resume, Tier 1A checkpoint, Tier 1B fork, and isolates tenants", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-stateless-"));
		let turn = 0;

		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ sessionId, emitUpdate }) => {
				turn += 1;
				emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `secret-thought-${turn}` } });
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `REPLY_${turn}` } });
				// Materialize a real SQLite DB for session 1 so native readConversationCheckpoint + forkConversation works!
				if (turn === 1) {
					createFakeAgyConversationDb(tmpDir, sessionId);
				}
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const hostA = new AgyHost(tmpDir);
		const u1 = { role: "user", content: [{ type: "text", text: "remember token ALPHA" }], timestamp: 1 };

		// Turn 1: fresh session with thinking output -> records both fullDigest and noThinkingDigest checkpoints.
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostA.step(TEST_MODEL, { systemPrompt: ["TENANT_A_SYS"], messages: [u1], tools: [] }, {}, w1);
		expect(w1.output.content.some((p) => p.type === "thinking")).toBe(true);
		expect(w1.output.providerPayload?.checkpoint).toBeTruthy();
		expect(harness.calls.newSession).toHaveLength(1);

		// Stateless OpenAI client strips thinking AND omits providerPayload on Turn 2!
		const statelessA1 = {
			role: "assistant",
			content: [{ type: "text", text: "REPLY_1" }],
			timestamp: 2,
		};
		const u2 = { role: "user", content: [{ type: "text", text: "turn 2" }], timestamp: 3 };

		// Turn 2 on same live hostA -> MUST hit native live resume (0 newSession, 0 loadSession, 0 forkSession)!
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostA.step(
			TEST_MODEL,
			{ systemPrompt: ["TENANT_A_SYS"], messages: [u1, statelessA1, u2], tools: [] },
			{},
			w2,
		);
		expect(harness.calls.newSession).toHaveLength(1);
		expect(harness.calls.loadSession).toHaveLength(0);
		expect(harness.calls.forkSession).toHaveLength(0);
		expect(w2.output.content.find((p) => p.type === "text")?.text).toBe("REPLY_2");

		// Simulate gateway LRU eviction / brand-new AgyHost instance (cold host, zero providerPayload, thinking stripped).
		// Turn 3 branches from Turn 1's checkpoint -> MUST hit Tier 1A native checkpoint restore (`loadSession`)!
		const hostA2 = new AgyHost(tmpDir);
		const u2Branch = { role: "user", content: [{ type: "text", text: "turn 2 branch" }], timestamp: 4 };
		const w3 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostA2.step(
			TEST_MODEL,
			{ systemPrompt: ["TENANT_A_SYS"], messages: [u1, statelessA1, u2Branch], tools: [] },
			{},
			w3,
		);
		expect(harness.calls.loadSession).toHaveLength(1);
		expect(harness.calls.newSession).toHaveLength(1); // Did NOT create a fresh session!
		expect(harness.calls.forkSession).toHaveLength(0);
		expect(w3.output.content.find((p) => p.type === "text")?.text).toBe("REPLY_3");

		// Turn 4 on another brand-new AgyHost continuing from w3: because forkConversation
		// materialized a real SQLite DB for w3's forked id, w3 also recorded a Tier 1A checkpoint!
		const statelessA3 = { role: "assistant", content: [{ type: "text", text: "REPLY_3" }], timestamp: 5 };
		const u4 = { role: "user", content: [{ type: "text", text: "turn 4 stateless checkpoint" }], timestamp: 6 };
		const hostA3 = new AgyHost(tmpDir);
		const w4 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostA3.step(
			TEST_MODEL,
			{ systemPrompt: ["TENANT_A_SYS"], messages: [u1, statelessA1, u2Branch, statelessA3, u4], tools: [] },
			{},
			w4,
		);
		expect(harness.calls.loadSession).toHaveLength(2);
		expect(harness.calls.newSession).toHaveLength(1);
		expect(w4.output.content.find((p) => p.type === "text")?.text).toBe("REPLY_4");

		// Turn 5: remove w4's checkpoint file to simulate a tip without durable checkpoint
		// (e.g., executions===0 or #park) -> Turn 5 on a brand-new host MUST pick the fresher
		// Tier 1B official ACP `session/fork` (idx 5) over the older Tier 1A checkpoint (idx 3)!
		const w4Store = conversationStorePath(tmpDir, w4.output.providerPayload.conversationId);
		fs.rmSync(`${w4Store}.checkpoints`, { force: true });
		const statelessA4 = { role: "assistant", content: [{ type: "text", text: "REPLY_4" }], timestamp: 7 };
		const u5 = { role: "user", content: [{ type: "text", text: "turn 5 fresher stateless fork" }], timestamp: 8 };
		const hostA4 = new AgyHost(tmpDir);
		const w5 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostA4.step(
			TEST_MODEL,
			{
				systemPrompt: ["TENANT_A_SYS"],
				messages: [u1, statelessA1, u2Branch, statelessA3, u4, statelessA4, u5],
				tools: [],
			},
			{},
			w5,
		);
		expect(harness.calls.forkSession).toHaveLength(1);
		expect(harness.calls.forkSession[0].sessionId).toBe(w4.output.providerPayload.conversationId);
		expect(harness.calls.newSession).toHaveLength(1);
		expect(w5.output.content.find((p) => p.type === "text")?.text).toBe("REPLY_5");

		// Tenant B with DIFFERENT systemPrompt sending identical message prefix -> MUST NOT match Tenant A!
		const hostB = new AgyHost(tmpDir);
		const wB = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostB.step(
			TEST_MODEL,
			{ systemPrompt: ["TENANT_B_DIFFERENT_SYS"], messages: [u1, statelessA1, u2Branch], tools: [] },
			{},
			wB,
		);
		expect(harness.calls.newSession).toHaveLength(2); // Forced fresh session!
		expect(harness.calls.loadSession).toHaveLength(2);
		expect(harness.calls.forkSession).toHaveLength(1);

		await Promise.all([hostA.dispose(), hostA2.dispose(), hostA3.dispose(), hostA4.dispose(), hostB.dispose()]);
	});

	test("concurrent requests on the same outer AgyHost run cleanly on isolated ephemeral host without 'already running' crash", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-concurrent-"));
		const releaseFirst = Promise.withResolvers();
		let started = 0;

		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ emitUpdate }) => {
				const seq = ++started;
				if (seq === 1) {
					await releaseFirst.promise;
				}
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `CONCURRENT_${seq}` } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const sharedHost = new AgyHost(tmpDir);
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());

		const p1 = sharedHost.step(
			TEST_MODEL,
			{ systemPrompt: ["SHARED"], messages: [{ role: "user", content: [{ type: "text", text: "req 1" }], timestamp: 1 }], tools: [] },
			{},
			w1,
		);
		// Let p1 enter and mark primaryState.busy = true before launching overlapping request p2.
		await new Promise((r) => setTimeout(r, 15));

		const u2 = { role: "user", content: [{ type: "text", text: "req 2 parallel" }], timestamp: 2 };
		const p2 = sharedHost.step(
			TEST_MODEL,
			{ systemPrompt: ["SHARED"], messages: [u2], tools: [] },
			{},
			w2,
		);

		// p2 completes immediately while p1 is still held!
		await p2;
		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((p) => p.type === "text")?.text).toBe("CONCURRENT_2");

		releaseFirst.resolve();
		await p1;
		expect(w1.output.stopReason).toBe("stop");
		expect(w1.output.content.find((p) => p.type === "text")?.text).toBe("CONCURRENT_1");

		// Because ephemeral host closed (not disposed) on success, p2's tip remains forkable for a stateless follow-up!
		const statelessA2 = { role: "assistant", content: [{ type: "text", text: "CONCURRENT_2" }], timestamp: 3 };
		const u2Next = { role: "user", content: [{ type: "text", text: "follow up on req 2" }], timestamp: 4 };
		const freshHost = new AgyHost(tmpDir);
		const w2Next = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await freshHost.step(
			TEST_MODEL,
			{ systemPrompt: ["SHARED"], messages: [u2, statelessA2, u2Next], tools: [] },
			{},
			w2Next,
		);
		expect(harness.calls.forkSession).toHaveLength(1);
		expect(harness.calls.forkSession[0].sessionId).toBe(w2.output.providerPayload.conversationId);

		await Promise.all([sharedHost.dispose(), freshHost.dispose()]);
	});

	test("sendIngestChunk enforces timeout instead of hanging when upstream prompt never settles", async () => {
		const controller = createTransportController();
		let cancelCount = 0;
		const hungConnection = {
			prompt: () => new Promise(() => {}),
			cancel: async () => {
				cancelCount += 1;
			},
		};
		const startedAt = Date.now();
		await expect(
			sendIngestChunk(hungConnection, "sess-hung", [{ type: "text", text: "chunk" }], controller, {
				initialDelayMs: 5,
				retryMs: 5,
				timeoutMs: 40,
			}),
		).rejects.toBeInstanceOf(ChunkIngestError);
		expect(Date.now() - startedAt).toBeLessThan(1000);
		expect(cancelCount).toBeGreaterThanOrEqual(1);
		expect(controller.isIngesting()).toBe(false);
	});

	test("surfaces standalone Google ToS account-disabled banner as 403 without leaking appeal URL or poisoning tips", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-disabled-"));
		let mode = "disabled";
		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ emitUpdate }) => {
				if (mode === "disabled") {
					emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "prior thought" } });
					emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n" } });
					emitUpdate({
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: "⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal.\n\nSubmit Appeal: https://antigravity.google.com/appeal\n",
						},
					});
					return { stopReason: "end_turn" };
				}
				// Quoting the banner inside normal prose must NOT be falsely rejected!
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The error text is: " } });
				emitUpdate({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: "⚠ This service has been disabled in this account for violation of Terms of Service.",
					},
				});
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		let caught = null;
		try {
			await host.step(
				TEST_MODEL,
				{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }], tools: [] },
				{},
				w1,
			);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeTruthy();
		expect(caught.status).toBe(403);
		expect(caught.code).toBe("ACCOUNT_DISABLED");
		// Appeal URL was never emitted to writer output and tipRegistry stayed clean.
		expect(JSON.stringify(w1.output.content)).not.toContain("antigravity.google.com/appeal");
		expect(patchHandle.tipRegistry.size()).toBe(0);

		// Normal prose quoting the banner passes through untouched.
		mode = "quoted";
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "quote it" }], timestamp: 2 }], tools: [] },
			{},
			w2,
		);
		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((b) => b.type === "text")?.text).toContain("The error text is:");

		await host.dispose();
	});

	test("skips mutated #park SQLite checkpoints, restores earlier durable end_turn checkpoint, and never emits >150KB error on async QA fork", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-mutated-ckpt-"));
		const sourceConvId = crypto.randomUUID();
		createFakeAgyConversationDb(tmpDir, sourceConvId);
		const storePath = conversationStorePath(tmpDir, sourceConvId);

		const bigPad = "P".repeat(170_000);
		const u1 = { role: "user", content: [{ type: "text", text: `big prefix ${bigPad}` }], timestamp: 1 };
		const a1 = {
			role: "assistant",
			content: [{ type: "text", text: "durable end_turn answer" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			stopReason: "stop",
			timestamp: 2,
		};
		const endTurnDigest = transcriptDigest([u1, a1]);
		const durableCkpt = readConversationCheckpoint(tmpDir, sourceConvId, endTurnDigest);
		a1.providerPayload = {
			type: "antigravityCli",
			conversationId: sourceConvId,
			digest: endTurnDigest,
			checkpoint: durableCkpt,
		};

		// Simulate an in-flight #park (toolUse) step written into SQLite, recorded as a
		// stale legacy checkpoint, and then mutated in-place by agy when the tool returned.
		const db = new Database(storePath);
		db.run("INSERT INTO steps VALUES (2, X'AA')");
		db.run("INSERT INTO parent_references VALUES (2, 1)");
		db.run("INSERT INTO gen_metadata VALUES (1, X'01')");
		db.close();

		const u2 = { role: "user", content: [{ type: "text", text: "run async qa" }], timestamp: 3 };
		const a2 = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-async", name: "todo", arguments: { mode: "async", role: "qa" } }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			stopReason: "toolUse",
			timestamp: 4,
		};
		const staleToolDigest = transcriptDigest([u1, a1, u2, a2]);
		const staleToolCkpt = readConversationCheckpoint(tmpDir, sourceConvId, staleToolDigest);
		a2.providerPayload = {
			type: "antigravityCli",
			conversationId: sourceConvId,
			digest: staleToolDigest,
			checkpoint: staleToolCkpt,
		};

		// Mutate step 2 in place (exact behavior of agy 1.5.25 when MCP tool result arrives).
		const dbMut = new Database(storePath);
		dbMut.run("UPDATE steps SET payload = X'BBCC' WHERE idx = 2");
		dbMut.close();

		// Pre-check: mutated #park checkpoint MUST be rejected; durable end_turn checkpoint MUST survive.
		expect(hasNativeCheckpoint(conversationStorePath, tmpDir, sourceConvId, staleToolCkpt, staleToolDigest)).toBe(false);
		expect(hasNativeCheckpoint(conversationStorePath, tmpDir, sourceConvId, durableCkpt, endTurnDigest)).toBe(true);

		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ emitUpdate }) => {
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "QA_FORK_OK" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const tr2 = {
			role: "toolResult",
			toolCallId: "tc-async",
			toolName: "todo",
			isError: false,
			content: [{ type: "text", text: "QA started" }],
			timestamp: 5,
		};
		const uQa = { role: "user", content: [{ type: "text", text: "execute qa checks" }], timestamp: 6 };

		// Fresh AgyHost (exact behavior of async QA sub-session) with >170KB inherited prefix
		const qaHost = new AgyHost(tmpDir);
		const wQa = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await qaHost.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [u1, a1, u2, a2, tr2, uQa], tools: [] },
			{},
			wQa,
		);

		expect(wQa.output.stopReason).toBe("stop");
		expect(wQa.output.content.find((b) => b.type === "text")?.text).toBe("QA_FORK_OK");
		// Restored durable a1 checkpoint via loadSession (NOT crashed with 150,000-byte limit!)
		expect(harness.calls.loadSession).toHaveLength(1);
		expect(harness.calls.newSession).toHaveLength(0);

		// Also verify new toolUse turns never pollute providerPayload.checkpoint
		const parentHarness = createFakeAcpHarness({
			onPromptTurn: async ({ sessionId, emitUpdate, onCall }) => {
				emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_bash" });
				void onCall("bash", { command: "echo ok" }, sessionId);
				return new Promise(() => {});
			},
		});
		patchHandle.uninstall();
		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => ({ steps: 99, generations: 9, executions: 2 }),
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: parentHarness.startTransportFactory },
		);
		const parentHost = new AgyHost(tmpDir);
		const wTool = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await parentHost.step(
			TEST_MODEL,
			{
				systemPrompt: ["SYS"],
				messages: [{ role: "user", content: [{ type: "text", text: "run tool" }], timestamp: 10 }],
				tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } }],
			},
			{},
			wTool,
		);
		expect(wTool.output.stopReason).toBe("toolUse");
		expect(wTool.output.providerPayload?.checkpoint).toBeUndefined();

		await qaHost.dispose();
		await parentHost.dispose();
	});

	test("falls back cleanly to Tier 2 chunking when Tier 1A loadSession fails on a >180KB conversation (zero 150KB leak)", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-t1a-fallback-"));
		const sourceConvId = crypto.randomUUID();
		createFakeAgyConversationDb(tmpDir, sourceConvId);

		const bigText = "X".repeat(185_000);
		const u1 = { role: "user", content: [{ type: "text", text: bigText }], timestamp: 1 };
		const a1 = {
			role: "assistant",
			content: [{ type: "text", text: "turn 1 done" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			stopReason: "stop",
			timestamp: 2,
		};
		const d1 = transcriptDigest([u1, a1]);
		const ckpt = readConversationCheckpoint(tmpDir, sourceConvId, d1);
		a1.providerPayload = {
			type: "antigravityCli",
			conversationId: sourceConvId,
			digest: d1,
			checkpoint: ckpt,
		};
		const u2 = { role: "user", content: [{ type: "text", text: "continue after load failure" }], timestamp: 3 };

		let loadAttempts = 0;
		const harness = createFakeAcpHarness({
			onLoadSession: async () => {
				loadAttempts += 1;
				throw new Error("simulated incompatible native store");
			},
			onPromptTurn: async ({ emitUpdate }) => {
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TIER2_RESCUED" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const w = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1, a1, u2], tools: [] }, {}, w);

		expect(loadAttempts).toBe(1);
		expect(w.output.stopReason).toBe("stop");
		expect(w.output.content.find((b) => b.type === "text")?.text).toBe("TIER2_RESCUED");
		// Fell back to Tier 2 fresh session + zero-garbage prefix chunking (at least 2 prompts: >=1 ingest + 1 final)
		expect(harness.calls.newSession).toHaveLength(1);
		expect(harness.calls.prompts.length).toBeGreaterThanOrEqual(2);

		await host.dispose();
	});

	test("Tier 1A restore chunks oversized >160KB tails and resumes natively on Turn 2", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-t1a-chunked-tail-"));
		const sourceConvId = crypto.randomUUID();
		createFakeAgyConversationDb(tmpDir, sourceConvId);

		const u1 = { role: "user", content: [{ type: "text", text: "anchor turn 1" }], timestamp: 1 };
		const a1 = {
			role: "assistant",
			content: [{ type: "text", text: "anchor done" }],
			api: TEST_MODEL.api,
			provider: TEST_MODEL.provider,
			model: TEST_MODEL.id,
			stopReason: "stop",
			timestamp: 2,
		};
		const d1 = transcriptDigest([u1, a1]);
		const ckpt = readConversationCheckpoint(tmpDir, sourceConvId, d1);
		a1.providerPayload = {
			type: "antigravityCli",
			conversationId: sourceConvId,
			digest: d1,
			checkpoint: ckpt,
		};

		// Oversized tail (>160KB) accumulated since durable end_turn checkpoint
		const u2 = { role: "user", content: [{ type: "text", text: `huge tail ${"T".repeat(165_000)}` }], timestamp: 3 };
		const u3 = { role: "user", content: [{ type: "text", text: "follow up turn" }], timestamp: 4 };

		let turn = 0;
		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ emitUpdate }) => {
				turn += 1;
				emitUpdate({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: turn === 1 ? "TAIL_CHUNKED_OK" : "TURN2_LIVE_RESUME_OK" },
				});
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1, a1, u2], tools: [] }, {}, w1);
		expect(w1.output.stopReason).toBe("stop");
		expect(w1.output.content.find((b) => b.type === "text")?.text).toBe("TAIL_CHUNKED_OK");
		expect(harness.calls.loadSession).toHaveLength(1);
		expect(harness.calls.newSession).toHaveLength(0);

		// Turn 2 should hit live resume directly on the same loaded session (still only 1 loadSession, 0 newSession)
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1, a1, u2, w1.output, u3], tools: [] }, {}, w2);
		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((b) => b.type === "text")?.text).toBe("TURN2_LIVE_RESUME_OK");
		expect(harness.calls.loadSession).toHaveLength(1);
		expect(harness.calls.newSession).toHaveLength(0);

		await host.dispose();
	});

	test("post-compaction chunked replay survives #stopProcess() restart (tools change / failed #abandonTurn) without leaking sentinel", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-compact-restart-"));
		let promptCalls = 0;
		const receivedPrompts = [];

		const harness = createFakeAcpHarness({
			onCancel: async ({ sessionId }) => {
				// Simulate retiring parked agy process failing #abandonTurn cancel so innerHost calls #stopProcess().
				if (sessionId.endsWith("000000000001")) {
					throw new Error("Simulated stale parked cancel failure");
				}
			},
			onPromptTurn: async ({ sessionId, params, emitUpdate, onCall }) => {
				promptCalls += 1;
				receivedPrompts.push({ sessionId, text: params.prompt.map((b) => b.text ?? "").join("") });
				if (promptCalls === 1) {
					// Turn 1 parks on a tool call, exactly like omp before soft-compaction fires.
					emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_read" });
					const toolPromise = onCall("read", { path: "foo.ts" }, sessionId);
					void toolPromise.catch(() => undefined);
					return new Promise(() => {});
				}
				emitUpdate({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: promptCalls === 2 ? "COMPACTED_RESUME_OK" : "POST_COMPACT_FOLLOWUP_OK" },
				});
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const toolsBefore = [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }];
		const toolsAfter = [
			...toolsBefore,
			{ name: "edit", description: "edit", parameters: { type: "object", properties: {} } },
		];

		const ompPluginSys = [
			"<!-- herdchestra:system-prompt v1 -->\nCOMPACT_PLUGIN_RULES\n<!-- /herdchestra:system-prompt -->",
			"You are omp's trusted coding assistant.\n<critical>\nend\n</critical>",
		];

		// Turn 1: live session parks on toolUse.
		const preCompact = [{ role: "user", content: [{ type: "text", text: "Initial task before compaction" }], timestamp: 1 }];
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ompPluginSys, messages: preCompact, tools: toolsBefore }, {}, w1);
		expect(w1.output.stopReason).toBe("toolUse");
		expect(harness.calls.transportStarts).toBe(1);

		// Compaction rewrites history into summary + >150KB kept recent messages,
		// and tools/process restart triggers innerHost.#stopProcess() -> oldTransport.close().
		const compactedMessages = [
			{
				role: "user",
				content: [{ type: "text", text: `COMPACTION_SUMMARY_MARKER\n${"S".repeat(25_000)}` }],
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: `KEPT_ASSISTANT_MARKER\n${"A".repeat(175_000)}` }],
				timestamp: 3,
			},
			{
				role: "developer",
				content: [{ type: "text", text: "RESUME_LATEST_INTENT_MARKER" }],
				timestamp: 4,
			},
		];

		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ompPluginSys, messages: compactedMessages, tools: toolsAfter }, {}, w2);
		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((b) => b.type === "text")?.text).toBe("COMPACTED_RESUME_OK");

		// Confirm old transport actually closed and a fresh transport started.
		expect(harness.calls.transportCloses).toBeGreaterThanOrEqual(1);
		expect(harness.calls.transportStarts).toBe(2);

		// Every prompt sent to the replacement session must contain real compacted content — NEVER the sentinel.
		const newSessionId = harness.calls.newSession[1] ? harness.calls.prompts.at(-1).sessionId : null;
		expect(newSessionId).toBeTruthy();
		const newSessionPrompts = harness.calls.prompts.filter((p) => p.sessionId === newSessionId);
		expect(newSessionPrompts.length).toBeGreaterThanOrEqual(2);
		const allNewText = newSessionPrompts
			.map((p) => p.prompt.map((b) => b.text ?? "").join(""))
			.join("\n");
		expect(allNewText).not.toContain("[agy-fix-prefix");
		expect(allNewText).toContain(SYSTEM_OPEN);
		expect(allNewText).toContain("COMPACT_PLUGIN_RULES");
		expect(allNewText).not.toContain("You are omp");
		expect(allNewText).toContain("COMPACTION_SUMMARY_MARKER");
		expect(allNewText).toContain("KEPT_ASSISTANT_MARKER");
		expect(allNewText).toContain("RESUME_LATEST_INTENT_MARKER");

		// Turn 3: follow-up after compaction should hit live resume without re-sending chunks.
		const followUp = { role: "user", content: [{ type: "text", text: "Continue work" }], timestamp: 5 };
		const w3 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(
			TEST_MODEL,
			{ systemPrompt: ompPluginSys, messages: [...compactedMessages, w2.output, followUp], tools: toolsAfter },
			{},
			w3,
		);
		expect(w3.output.content.find((b) => b.type === "text")?.text).toBe("POST_COMPACT_FOLLOWUP_OK");
		expect(harness.calls.newSession).toHaveLength(2);

		await host.dispose();
	});

	test("anchored live resume guards against silent downgrade to fresh newSession on parkedTurnMoves", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-anchored-guard-"));
		let promptTurns = 0;

		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ sessionId, emitUpdate, onCall, activePrompts }) => {
				promptTurns += 1;
				if (promptTurns === 1) {
					emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_read" });
					const toolPromise = onCall("read", { path: "a.ts" }, sessionId);
					void toolPromise.catch(() => undefined);
					const deferred = Promise.withResolvers();
					activePrompts.set(sessionId, deferred);
					return deferred.promise;
				}
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RECOVERED_FULL_CONTEXT" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const tools1 = [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }];
		const tools2 = [...tools1, { name: "bash", description: "bash", parameters: { type: "object", properties: {} } }];

		// Turn 1: >140KB triggers Tier 2 chunking (state.anchor !== null) and parks on toolUse.
		const m1 = [
			{ role: "user", content: [{ type: "text", text: `ANCHOR_PREFIX_MARKER\n${"P".repeat(170_000)}` }], timestamp: 1 },
		];
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: m1, tools: tools1 }, {}, w1);
		expect(w1.output.stopReason).toBe("toolUse");
		const callBlock = w1.output.content.find((b) => b.type === "toolCall");

		// Turn 2: tools change while parked -> innerHost downgrades resume -> fresh.
		// Guarded live resume must reject newSession with RestoreFallbackError and
		// re-enter 3-tier ladder (recovering via Tier 1B session/fork or Tier 2,
		// NEVER sending `[agy-fix-prefix:...]` to a blank new session).
		const tr1 = {
			role: "toolResult",
			toolCallId: callBlock.id,
			toolName: callBlock.name,
			content: [{ type: "text", text: "TOOL_RESULT_PAYLOAD" }],
			isError: false,
			timestamp: 2,
		};
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [...m1, w1.output, tr1], tools: tools2 }, {}, w2);
		expect(w2.output.stopReason).toBe("stop");
		expect(w2.output.content.find((b) => b.type === "text")?.text).toBe("RECOVERED_FULL_CONTEXT");

		// Inspect every prompt ever sent to rawConn: zero leaked sentinel tokens!
		for (const sent of harness.calls.prompts) {
			const text = sent.prompt.map((b) => b.text ?? "").join("");
			expect(text).not.toContain("[agy-fix-prefix");
		}
		// Final recovered session (forked via Tier 1B from Turn 1's tip) holds both full prefix and tool result.
		expect(harness.calls.forkSession).toHaveLength(1);
		const lastSessionId = harness.calls.prompts.at(-1).sessionId;
		const recoveredSession = harness.sessions.get(lastSessionId);
		const recoveredText = recoveredSession.prompts
			.map((blocks) => blocks.map((b) => b.text ?? "").join(""))
			.join("\n");
		expect(recoveredText).toContain("ANCHOR_PREFIX_MARKER");
		expect(recoveredText).toContain("TOOL_RESULT_PAYLOAD");

		await host.dispose();
	});

	test("wrapAcpConnection.prompt refuses unexpanded registered sentinel while allowing normal user discussion of '[agy-fix-prefix]'", async () => {
		const controller = createTransportController();
		const sentinelToken = "[agy-fix-prefix:12345678-1234-4123-8123-123456789abc]";
		controller.registerSentinel(sentinelToken);

		const sent = [];
		const rawConn = {
			signal: new AbortController().signal,
			async initialize() {
				return {};
			},
			async newSession() {
				return { sessionId: "s-guard", configOptions: [] };
			},
			async loadSession() {
				return { configOptions: [] };
			},
			async resumeSession() {
				return {};
			},
			async unstable_forkSession() {
				return { sessionId: "s-fork", configOptions: [] };
			},
			async closeSession() {
				return {};
			},
			async setSessionConfigOption() {
				return {};
			},
			async cancel() {},
			async prompt(params) {
				sent.push(params.prompt);
				return { stopReason: "end_turn" };
			},
		};

		const conn = wrapAcpConnection(rawConn, controller, { initialDelayMs: 1, retryMs: 2, drainMs: 0 });
		await conn.newSession({ cwd: "/tmp", mcpServers: [] });

		// Unexpanded registered sentinel must throw RestoreFallbackError and NEVER reach rawConn.prompt.
		await expect(
			conn.prompt({ sessionId: "s-guard", prompt: [{ type: "text", text: sentinelToken }] }),
		).rejects.toBeInstanceOf(RestoreFallbackError);
		expect(sent).toHaveLength(0);

		// Normal user message discussing the literal string "[agy-fix-prefix]" passes through untouched.
		await conn.prompt({
			sessionId: "s-guard",
			prompt: [{ type: "text", text: "Why did agy reply Received [agy-fix-prefix]?" }],
		});
		expect(sent).toHaveLength(1);
		expect(sent[0][0].text).toContain("Received [agy-fix-prefix]?");
	});

	test("Tier 1A chunked-tail loadSession failure still trips RestoreFallbackError after #stopProcess() and falls back to Tier 2", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-t1a-loadfail-"));
		const sourceConvId = "00000000-0000-4000-8000-000000000077";
		createFakeAgyConversationDb(tmpDir, sourceConvId);

		const u1 = { role: "user", content: [{ type: "text", text: "EARLIER_TURN_MARKER" }], timestamp: 1 };
		const a1 = { role: "assistant", content: [{ type: "text", text: "EARLIER_REPLY_MARKER" }], timestamp: 2 };
		const d1 = transcriptDigest([u1, a1]);
		const ckpt = readConversationCheckpoint(tmpDir, sourceConvId, d1);
		a1.providerPayload = {
			type: "antigravityCli",
			conversationId: sourceConvId,
			digest: d1,
			checkpoint: ckpt,
		};
		const u2 = { role: "user", content: [{ type: "text", text: `TAIL_MARKER\n${"Q".repeat(165_000)}` }], timestamp: 3 };

		const harness = createFakeAcpHarness({
			onLoadSession: async () => {
				throw new Error("Simulated incompatible store loadSession failure");
			},
			onPromptTurn: async ({ emitUpdate }) => {
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TIER2_RECOVERED" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		const host = new AgyHost(tmpDir);
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1, a1, u2], tools: [] }, {}, w1);
		expect(w1.output.stopReason).toBe("stop");
		expect(w1.output.content.find((b) => b.type === "text")?.text).toBe("TIER2_RECOVERED");

		// Confirm zero sentinel leaks and full transcript (both earlier turn and tail) delivered via Tier 2!
		for (const sent of harness.calls.prompts) {
			const text = sent.prompt.map((b) => b.text ?? "").join("");
			expect(text).not.toContain("[agy-fix-prefix");
		}
		const allText = harness.calls.prompts
			.map((p) => p.prompt.map((b) => b.text ?? "").join(""))
			.join("\n");
		expect(allText).toContain("EARLIER_TURN_MARKER");
		expect(allText).toContain("TAIL_MARKER");

		await host.dispose();
	});

	test("drops omp built-in system prompt completely and demotes ONLY plugin modifications (both ExtensionRunner host and stateless zproxy)", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-omp-strip-"));

		class FakeExtensionRunner {
			constructor(modifier = null) {
				this.modifier = modifier;
			}
			async emitBeforeAgentStart(_prompt, _images, systemPrompt) {
				if (!this.modifier) return undefined;
				const next = this.modifier(systemPrompt);
				return next ? { systemPrompt: next } : undefined;
			}
		}
		const origEmit = FakeExtensionRunner.prototype.emitBeforeAgentStart;

		const ompBlocks = [
			"You are omp's trusted coding assistant.\n\n# Engineering\n- Rule A\n- Rule B\n\n<critical>\nNEVER yield\n</critical>",
			"# Browser user sessions\n\n- Relay actions.",
			"<project-context>\n<workstation>\n- OS: linux\n</workstation>\n</project-context>\n\n<critical>\nMust verify.\n</critical>",
		];
		const herdBlock =
			"<!-- herdchestra:system-prompt v1 -->\nHerdchestra stance only.\n<!-- /herdchestra:system-prompt -->";

		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ emitUpdate }) => {
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				ExtensionRunner: FakeExtensionRunner,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{ startTransportFactory: harness.startTransportFactory },
		);

		expect(FakeExtensionRunner.prototype.emitBeforeAgentStart).not.toBe(origEmit);

		// Case 1: Pure omp session (no plugin modified systemPrompt) -> NO <developer>, NO omp text!
		const runnerPlain = new FakeExtensionRunner(null);
		await runnerPlain.emitBeforeAgentStart("hi", undefined, ompBlocks);
		const host1 = new AgyHost(tmpDir);
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host1.step(
			TEST_MODEL,
			{ systemPrompt: ompBlocks, messages: [{ role: "user", content: [{ type: "text", text: "PLAIN_USER_PROMPT" }], timestamp: 1 }], tools: [] },
			{},
			w1,
		);
		expect(harness.calls.newSession[0]._meta).toBeUndefined();
		expect(harness.calls.prompts[0].prompt).toEqual([{ type: "text", text: "PLAIN_USER_PROMPT" }]);

		// Case 2: omp + plugin (Herdchestra prepend + custom inline rule) -> ONLY plugin delta inside <developer>!
		const runnerWithPlugins = new FakeExtensionRunner((base) => [
			herdBlock,
			base[0].replace("- Rule B", "- Rule B\n- PLUGIN_INLINE_ADDITION"),
			...base.slice(1),
		]);
		const modRes = await runnerWithPlugins.emitBeforeAgentStart("work", undefined, ompBlocks);
		const modifiedPrompt = modRes.systemPrompt;

		const host2 = new AgyHost(tmpDir);
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host2.step(
			TEST_MODEL,
			{ systemPrompt: modifiedPrompt, messages: [{ role: "user", content: [{ type: "text", text: "PLUGIN_USER_PROMPT" }], timestamp: 2 }], tools: [] },
			{},
			w2,
		);
		const prompt2 = harness.calls.prompts[1].prompt[0].text;
		expect(prompt2).toContain("<developer>\n");
		expect(prompt2).toContain("Herdchestra stance only.");
		expect(prompt2).toContain("- PLUGIN_INLINE_ADDITION");
		expect(prompt2).toContain("\u0000\uFEFFPLUGIN_USER_PROMPT");
		expect(prompt2).not.toContain("You are omp");
		expect(prompt2).not.toContain("Browser user sessions");
		expect(prompt2).not.toContain("<project-context>");

		// Case 3: Async child sub-session clones parent's `modifiedPrompt` as its base and makes no further changes ->
		// registry traces back to original omp base and STILL keeps only the plugin delta!
		const childRunner = new FakeExtensionRunner(null);
		await childRunner.emitBeforeAgentStart("qa task", undefined, modifiedPrompt);
		const host3 = new AgyHost(tmpDir);
		const w3 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host3.step(
			TEST_MODEL,
			{ systemPrompt: modifiedPrompt, messages: [{ role: "user", content: [{ type: "text", text: "CHILD_QA_PROMPT" }], timestamp: 3 }], tools: [] },
			{},
			w3,
		);
		const prompt3 = harness.calls.prompts[2].prompt[0].text;
		expect(prompt3).toContain("Herdchestra stance only.");
		expect(prompt3).toContain("- PLUGIN_INLINE_ADDITION");
		expect(prompt3).not.toContain("You are omp");

		// Case 4: Remote zproxy mode (unseen single flattened system string, no ExtensionRunner trace):
		// 4a. Pure omp flattened string -> completely omitted (no <developer>).
		const zproxyPure = [ompBlocks.join("\n\n") + "\n"];
		const host4 = new AgyHost(tmpDir);
		const w4 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host4.step(
			TEST_MODEL,
			{ systemPrompt: zproxyPure, messages: [{ role: "user", content: [{ type: "text", text: "ZPROXY_PURE_USER" }], timestamp: 4 }], tools: [] },
			{},
			w4,
		);
		expect(harness.calls.prompts[3].prompt).toEqual([{ type: "text", text: "ZPROXY_PURE_USER" }]);

		// 4b. Flattened omp string with Herdchestra prefix + trailing extension -> ONLY plugin parts demoted!
		const zproxyWithPlugin = [`${herdBlock}\n\n${ompBlocks.join("\n\n")}\n\nEXTRA_TRAILING_EXTENSION_RULE`];
		const host5 = new AgyHost(tmpDir);
		const w5 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host5.step(
			TEST_MODEL,
			{ systemPrompt: zproxyWithPlugin, messages: [{ role: "user", content: [{ type: "text", text: "ZPROXY_PLUGIN_USER" }], timestamp: 5 }], tools: [] },
			{},
			w5,
		);
		const prompt5 = harness.calls.prompts[4].prompt[0].text;
		expect(prompt5).toBe(
			`<developer>\n${herdBlock}\n\nEXTRA_TRAILING_EXTENSION_RULE\n</developer>\u0000\uFEFFZPROXY_PLUGIN_USER`,
		);
		expect(prompt5).not.toContain("You are omp");

		// 4c. Third-party harnesses (opencode / claude-code / any non-omp harness) on zproxy ->
		// system prompt is ALWAYS dropped completely (no _meta, no <developer>).
		const opencodePrompt = ["You are OpenCode, an interactive CLI agent for software engineering.\n# Instructions\nBe concise."];
		const host6 = new AgyHost(tmpDir);
		const w6 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host6.step(
			TEST_MODEL,
			{ systemPrompt: opencodePrompt, messages: [{ role: "user", content: [{ type: "text", text: "OPENCODE_USER_MSG" }], timestamp: 6 }], tools: [] },
			{},
			w6,
		);
		expect(harness.calls.newSession[5]._meta).toBeUndefined();
		expect(harness.calls.prompts[5].prompt).toEqual([{ type: "text", text: "OPENCODE_USER_MSG" }]);

		await Promise.all([
			host1.dispose(),
			host2.dispose(),
			host3.dispose(),
			host4.dispose(),
			host5.dispose(),
			host6.dispose(),
		]);

		// uninstall() cleanly restores ExtensionRunner.prototype.emitBeforeAgentStart
		patchHandle.uninstall();
		patchHandle = null;
		expect(FakeExtensionRunner.prototype.emitBeforeAgentStart).toBe(origEmit);
	});

	test("diskGc spares active live conversation and evicts closed conversation + tipRegistry checkpoint under maxDiskBytes", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-fix-diskgc-live-"));
		const geminiRoot = path.join(tmpDir, "gemini");
		const acctDir = path.join(geminiRoot, "acct1");
		fs.mkdirSync(acctDir, { recursive: true });

		let turn = 0;
		const harness = createFakeAcpHarness({
			onPromptTurn: async ({ sessionId, emitUpdate }) => {
				turn += 1;
				createFakeAgyConversationDb(acctDir, sessionId);
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `REPLY_${turn}` } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => geminiRoot,
				resolveGeminiDir: () => acctDir,
				readConversationCheckpoint,
				matchesShakenText,
				stableStringifyJson,
			},
			{
				startTransportFactory: harness.startTransportFactory,
				conversationMaxAgeMs: 24 * 3600_000,
				maxDiskBytes: 20_000, // ~1 DB fits, 2 DBs exceed budget
				minFreeBytes: 0,
			},
		);

		// Session 1 runs and stays live on host1.
		const host1 = new AgyHost(acctDir);
		const u1 = { role: "user", content: [{ type: "text", text: "turn 1" }], timestamp: 1 };
		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host1.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1], tools: [] }, {}, w1);
		const id1 = w1.output.providerPayload.conversationId;
		const db1 = conversationStorePath(acctDir, id1);
		expect(fs.existsSync(db1)).toBe(true);

		// Session 2 runs on host2 while host1 is STILL live -> total bytes > maxDiskBytes,
		// so diskGc must spare BOTH active live conversations!
		const host2 = new AgyHost(acctDir);
		const u2 = { role: "user", content: [{ type: "text", text: "turn 2" }], timestamp: 2 };
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host2.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u2], tools: [] }, {}, w2);
		const id2 = w2.output.providerPayload.conversationId;
		const db2 = conversationStorePath(acctDir, id2);
		expect(fs.existsSync(db2)).toBe(true);

		await patchHandle.diskGc.runOnce();
		expect(fs.existsSync(db1)).toBe(true);
		expect(fs.existsSync(db2)).toBe(true);

		// Close host1 (simulating idleStopMs eviction; DB stays on disk for Tier 1A/1B).
		// Now id1 is inactive -> diskGc MUST evict id1 from disk AND tipRegistry while keeping live id2!
		host1.close();
		await patchHandle.diskGc.runOnce();
		expect(fs.existsSync(db1)).toBe(false);
		expect(fs.existsSync(db2)).toBe(true);
		expect(patchHandle.tipRegistry.has(id1)).toBe(false);
		expect(patchHandle.tipRegistry.hasCheckpointFor(id1)).toBe(false);
		expect(patchHandle.tipRegistry.has(id2)).toBe(true);

		// Follow-up for evicted id1 falls back cleanly to Tier 2 (newSession) instead of crashing.
		const statelessA1 = { role: "assistant", content: [{ type: "text", text: "REPLY_1" }], timestamp: 3 };
		const u1b = { role: "user", content: [{ type: "text", text: "follow up after eviction" }], timestamp: 4 };
		const host1b = new AgyHost(acctDir);
		const w1b = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await host1b.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [u1, statelessA1, u1b], tools: [] }, {}, w1b);
		expect(w1b.output.stopReason).toBe("stop");
		expect(harness.calls.loadSession).toHaveLength(0);
		expect(harness.calls.newSession).toHaveLength(3);

		await Promise.all([host1.dispose(), host2.dispose(), host1b.dispose()]);
	});
});
