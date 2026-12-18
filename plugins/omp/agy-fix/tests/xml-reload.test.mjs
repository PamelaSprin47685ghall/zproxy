// Reload-path regression tests for the in-band XML tool catalog.
//
// Bug under test: after loadSession / resumeSession / armFork, only the
// agy-native `manage_task` tool was visible upstream — the full XML `<tools>`
// catalog recorded for the session was never actually re-injected into the
// first prompt again, and the chunked-ingestion path skipped re-injection
// entirely.
//
// These tests drive the REAL wrapAcpConnection + REAL demoter/filter chain
// (createSystemPromptRegistry.resolve) over a minimal in-memory ACP mock.
// The raw system prompt is built with OMP's real renderInbandToolPrompt, so
// catalog assertions observe the exact bytes upstream would receive.
//
// Current contract (user requirement, supersedes "no-change no-repeat"):
// the full <tools> catalog MUST appear in EVERY turn's final actual prompt
// exactly once — distant turns forget it otherwise. Same-turn duplication
// stays forbidden; cross-turn repetition is mandatory. The reload guard
// (FALSE_SERVER_RESTART_GUARD) keeps its once-only semantics, and a turn
// whose recorded system has no in-band catalog (tool_choice=none /
// withdrawn tools) must carry none. User text must remain the prompt tail.
//
// Expected RED before the fix: load/resume/fork first prompts and the
// chunked final block carry NO <tools> catalog; unchanged-toolset second
// turns carry none either.

import { describe, expect, test } from "bun:test";
import {
	createSystemPromptRegistry,
	createDemoter,
} from "../src/demoter.mjs";
import {
	FALSE_SERVER_RESTART_GUARD,
	createTransportController,
	wrapAcpConnection,
} from "../src/transport.mjs";
import { REPLAY_SAFE_LIMIT, blocksTotalBytes } from "../src/chunker.mjs";
import { normalizeInbandToolStream } from "../src/xml-bridge.mjs";

const [{ AssistantMessageEventStream }, { renderInbandToolPrompt, wrapInbandToolStream }] = await Promise.all([
	import("@oh-my-pi/pi-ai/utils/event-stream"),
	import("@oh-my-pi/pi-ai/dialect"),
]);

const TOOLS = [
	{
		name: "read",
		description: "Read a file from disk.",
		parameters: {
			type: "object",
			properties: { path: { type: "string", description: "File path" } },
			required: ["path"],
		},
	},
	{
		name: "grep",
		description: "Search file contents.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, pattern: { type: "string" } },
			required: ["pattern"],
		},
	},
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
		name: "edit",
		description: "Edit a file.",
		parameters: {
			type: "object",
			properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } },
			required: ["path", "oldText", "newText"],
		},
	},
	{
		name: "task",
		description: "Delegate work to a subagent.",
		parameters: {
			type: "object",
			properties: { task: { type: "string" } },
			required: ["task"],
		},
	},
];

const ALL_NAMES = TOOLS.map((t) => t.name);

// Minimal omp-flavoured raw system: banner + real rendered in-band catalog.
function rawSystemWithTools(tools) {
	return `You are omp's trusted coding assistant.\n\n${renderInbandToolPrompt(tools, "xml")}`;
}

function sysParams(sessionId, rawSystem) {
	return {
		sessionId,
		cwd: "/tmp",
		mcpServers: [],
		_meta: { antigravity: { systemPrompt: { append: rawSystem } } },
	};
}

function promptText(blocks) {
	return (Array.isArray(blocks) ? blocks : []).map((b) => (typeof b?.text === "string" ? b.text : "")).join("");
}

// OMP's prompt template mentions literal `<tools></tools>` in prose before the
// real fenced JSONL catalog, so count standalone catalog blocks instead of raw
// tag substrings.
function catalogBlocks(text) {
	return [...text.matchAll(/^<tools>\n([\s\S]*?)\n<\/tools>$/gm)].map((m) =>
		m[1]
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean)
			.map((l) => {
				const parsed = JSON.parse(l);
				return (parsed?.function ?? parsed).name;
			}),
	);
}

function countOccurrences(text, needle) {
	return text.split(needle).length - 1;
}

// In-memory ACP server double. prompt() parks while the controller is
// ingesting a prefix chunk and resolves {stopReason:"cancelled"} on cancel,
// mirroring the real zero-garbage ingest contract.
function createMockRaw(controller) {
	const prompts = [];
	const forkCalls = [];
	const parked = new Map();
	let seq = 0;
	return {
		prompts,
		forkCalls,
		signal: new AbortController().signal,
		async initialize() {
			return { protocolVersion: 1 };
		},
		async newSession() {
			seq += 1;
			return { sessionId: `sess-new-${seq}`, configOptions: [] };
		},
		async loadSession() {
			return { configOptions: [] };
		},
		async resumeSession() {
			return { configOptions: [] };
		},
		async unstable_forkSession(params) {
			forkCalls.push(structuredClone(params));
			seq += 1;
			return { sessionId: `sess-forked-${seq}`, configOptions: [] };
		},
		async closeSession() {
			return {};
		},
		async setSessionConfigOption() {
			return {};
		},
		async cancel({ sessionId }) {
			const pending = parked.get(sessionId);
			if (pending) {
				parked.delete(sessionId);
				pending.resolve({ stopReason: "cancelled" });
			}
			return {};
		},
		prompt(params) {
			prompts.push({ sessionId: params.sessionId, prompt: structuredClone(params.prompt) });
			if (controller.isIngesting()) {
				const deferred = Promise.withResolvers();
				parked.set(params.sessionId, deferred);
				return deferred.promise;
			}
			return Promise.resolve({ stopReason: "end_turn" });
		},
	};
}

function createHarness() {
	const registry = createSystemPromptRegistry();
	const demoter = createDemoter({
		enabled: true,
		filterSystem: (text) => registry.resolve(text, { onlyOmpPlugin: true }),
	});
	const controller = createTransportController({ demoter });
	const raw = createMockRaw(controller);
	const connection = wrapAcpConnection(raw, controller, {
		initialDelayMs: 2,
		retryMs: 5,
		drainMs: 0,
	});
	return { controller, raw, connection };
}

describe("agy-fix XML tool catalog survives session reload", () => {
	test("baseline: newSession carries the full catalog exactly once per turn, same directory on consecutive turns", async () => {
		const { raw, connection } = createHarness();
		const created = await connection.newSession(sysParams(undefined, rawSystemWithTools(TOOLS)));
		const sessionId = created.sessionId;

		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "first ask" }] });
		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "second ask" }] });

		const first = promptText(raw.prompts[0].prompt);
		expect(first).toContain("<developer>");
		expect(catalogBlocks(first)).toEqual([ALL_NAMES]);
		expect(first).toContain("first ask");
		expect(first.trimEnd().endsWith("first ask")).toBe(true);

		const second = promptText(raw.prompts[1].prompt);
		// Cross-turn repetition is mandatory under the current contract;
		// only same-turn duplication is forbidden.
		expect(catalogBlocks(second)).toEqual([ALL_NAMES]);
		expect(second).toContain("second ask");
		expect(second.trimEnd().endsWith("second ask")).toBe(true);
	});

	test("loadSession: first prompt after reload re-injects the full catalog exactly once (plus reload guard); later turns repeat the catalog but not the guard", async () => {
		const { raw, connection } = createHarness();
		await connection.loadSession(sysParams("sess-load", rawSystemWithTools(TOOLS)));

		await connection.prompt({ sessionId: "sess-load", prompt: [{ type: "text", text: "after reload" }] });
		await connection.prompt({ sessionId: "sess-load", prompt: [{ type: "text", text: "ordinary next turn" }] });

		const first = promptText(raw.prompts[0].prompt);
		expect(catalogBlocks(first)).toEqual([ALL_NAMES]);
		expect(countOccurrences(first, FALSE_SERVER_RESTART_GUARD)).toBe(1);
		expect(first).toContain("after reload");
		expect(first.trimEnd().endsWith("after reload")).toBe(true);

		const second = promptText(raw.prompts[1].prompt);
		expect(catalogBlocks(second)).toEqual([ALL_NAMES]);
		expect(second).not.toContain(FALSE_SERVER_RESTART_GUARD);
		expect(second).toContain("ordinary next turn");
		expect(second.trimEnd().endsWith("ordinary next turn")).toBe(true);
	});

	test("resumeSession: first prompt after resume re-injects the full catalog exactly once", async () => {
		const { raw, connection } = createHarness();
		await connection.resumeSession(sysParams("sess-resume", rawSystemWithTools(TOOLS)));

		await connection.prompt({ sessionId: "sess-resume", prompt: [{ type: "text", text: "resumed ask" }] });
		await connection.prompt({ sessionId: "sess-resume", prompt: [{ type: "text", text: "follow-up ask" }] });

		const first = promptText(raw.prompts[0].prompt);
		expect(catalogBlocks(first)).toEqual([ALL_NAMES]);
		expect(first).toContain("resumed ask");
		expect(first.trimEnd().endsWith("resumed ask")).toBe(true);

		const second = promptText(raw.prompts[1].prompt);
		expect(catalogBlocks(second)).toEqual([ALL_NAMES]);
		expect(second.trimEnd().endsWith("follow-up ask")).toBe(true);
	});

	test("armFork: first prompt on the forked session carries the full catalog exactly once", async () => {
		const { controller, raw, connection } = createHarness();
		controller.armFork("sess-source");
		const forked = await connection.newSession(sysParams(undefined, rawSystemWithTools(TOOLS)));
		expect(raw.forkCalls).toHaveLength(1);
		expect(raw.forkCalls[0].sessionId).toBe("sess-source");

		await connection.prompt({ sessionId: forked.sessionId, prompt: [{ type: "text", text: "forked ask" }] });
		const first = promptText(raw.prompts[0].prompt);
		expect(catalogBlocks(first)).toEqual([ALL_NAMES]);
		expect(first).toContain("forked ask");
	});

	test("chunked path after loadSession: prefix history carries no catalog, final block carries it exactly once", async () => {
		const { controller, raw, connection } = createHarness();
		await connection.loadSession(sysParams("sess-chunk", rawSystemWithTools(TOOLS)));
		controller.armChunks(
			[[{ type: "text", text: "HISTORY-CHUNK-ONLY" }]],
			[{ type: "text", text: "CURRENT-ASK" }],
		);

		await connection.prompt({ sessionId: "sess-chunk", prompt: [{ type: "text", text: "ignored when chunked" }] });
		await connection.prompt({ sessionId: "sess-chunk", prompt: [{ type: "text", text: "plain follow-up" }] });

		expect(raw.prompts.length).toBeGreaterThanOrEqual(2);
		const prefix = promptText(raw.prompts[0].prompt);
		expect(prefix).toContain("HISTORY-CHUNK-ONLY");
		expect(prefix).not.toContain("<tools>");
		expect(prefix).not.toContain("<developer>");

		const finalText = promptText(raw.prompts[1].prompt);
		expect(finalText).toContain("CURRENT-ASK");
		expect(catalogBlocks(finalText)).toEqual([ALL_NAMES]);
		expect(countOccurrences(finalText, FALSE_SERVER_RESTART_GUARD)).toBe(1);
		expect(finalText.trimEnd().endsWith("CURRENT-ASK")).toBe(true);
		expect(blocksTotalBytes(raw.prompts[1].prompt)).toBeLessThanOrEqual(REPLAY_SAFE_LIMIT);

		const followUp = promptText(raw.prompts[2].prompt);
		expect(catalogBlocks(followUp)).toEqual([ALL_NAMES]);
		expect(followUp).toContain("plain follow-up");
		expect(followUp.trimEnd().endsWith("plain follow-up")).toBe(true);

		// Short replay with zero prefix chunks (`armChunks([], finalBlocks)`)
		// enters the chunked branch too and must still carry the catalog once.
		controller.armChunks([], [{ type: "text", text: "SHORT-REPLAY-ASK" }]);
		await connection.prompt({ sessionId: "sess-chunk", prompt: [{ type: "text", text: "ignored" }] });
		const shortReplay = promptText(raw.prompts[3].prompt);
		expect(catalogBlocks(shortReplay)).toEqual([ALL_NAMES]);
		expect(shortReplay.trimEnd().endsWith("SHORT-REPLAY-ASK")).toBe(true);

		// Long-tail chunked turn: oversized final user text spills its head
		// into prefix chunks, but the final active prompt still carries the
		// catalog exactly once and keeps the user tail as its ending.
		const beforeLongTail = raw.prompts.length;
		controller.armChunks(
			[[{ type: "text", text: "SECOND-HISTORY" }]],
			[{ type: "text", text: `${"LONGTAIL-".repeat(30_000)}LONG-TAIL-END` }],
		);
		await connection.prompt({ sessionId: "sess-chunk", prompt: [{ type: "text", text: "ignored again" }] });
		const lastFinal = promptText(raw.prompts.at(-1).prompt);
		expect(lastFinal).toContain("LONG-TAIL-END");
		expect(catalogBlocks(lastFinal)).toEqual([ALL_NAMES]);
		expect(lastFinal.trimEnd().endsWith("LONG-TAIL-END")).toBe(true);
		expect(blocksTotalBytes(raw.prompts.at(-1).prompt)).toBeLessThanOrEqual(REPLAY_SAFE_LIMIT);
		for (const recorded of raw.prompts.slice(beforeLongTail, -1)) {
			expect(catalogBlocks(promptText(recorded.prompt))).toEqual([]);
		}
	});

	test("toolset changes across resume: expanded catalog replaces the old one; withdrawn tools are never re-sent", async () => {
		const { raw, connection } = createHarness();
		const small = TOOLS.slice(0, 2); // read, grep
		const onlyRead = TOOLS.slice(0, 1);

		await connection.loadSession(sysParams("sess-tools", rawSystemWithTools(small)));
		await connection.prompt({ sessionId: "sess-tools", prompt: [{ type: "text", text: "turn one" }] });
		expect(catalogBlocks(promptText(raw.prompts[0].prompt))).toEqual([["read", "grep"]]);

		await connection.resumeSession(sysParams("sess-tools", rawSystemWithTools(TOOLS)));
		await connection.prompt({ sessionId: "sess-tools", prompt: [{ type: "text", text: "turn two" }] });
		const expanded = promptText(raw.prompts[1].prompt);
		expect(catalogBlocks(expanded)).toEqual([ALL_NAMES]);

		await connection.resumeSession(sysParams("sess-tools", rawSystemWithTools(onlyRead)));
		await connection.prompt({ sessionId: "sess-tools", prompt: [{ type: "text", text: "turn three" }] });
		const shrunk = promptText(raw.prompts[2].prompt);
		expect(catalogBlocks(shrunk)).toEqual([["read"]]);
		expect(shrunk.trimEnd().endsWith("turn three")).toBe(true);

		// Withdrawal (`none`-equivalent): recorded system no longer carries any
		// in-band catalog, so the next prompt must not resurrect stale tools —
		// the every-turn rule only applies to the CURRENT recorded catalog.
		await connection.resumeSession(
			sysParams("sess-tools", "You are omp's trusted coding assistant."),
		);
		await connection.prompt({ sessionId: "sess-tools", prompt: [{ type: "text", text: "turn four" }] });
		const withdrawn = promptText(raw.prompts[3].prompt);
		expect(catalogBlocks(withdrawn)).toEqual([]);
		expect(withdrawn).toContain("turn four");
		expect(withdrawn.trimEnd().endsWith("turn four")).toBe(true);
	});

	test("explicit empty step rawSystem withdraws tools on live turns (tool_choice=none) without duplicating unrelated plugin text", async () => {
		const { controller, raw, connection } = createHarness();
		const herdBlock = "<!-- herdchestra:system-prompt v1 -->\nPlugin guidance.\n<!-- /herdchestra:system-prompt -->";
		const sysWithPluginAndTools = `${herdBlock}\n\n${rawSystemWithTools(TOOLS)}`;
		const created = await connection.newSession(sysParams(undefined, sysWithPluginAndTools));
		const sessionId = created.sessionId;

		controller.setStepContext({ rawSystem: sysWithPluginAndTools });
		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "turn one" }] });
		const t1 = promptText(raw.prompts[0].prompt);
		expect(catalogBlocks(t1)).toEqual([ALL_NAMES]);
		expect(t1).toContain("Plugin guidance.");

		// Same-directory follow-up repeats only the tool prompt, not the plugin text.
		controller.setStepContext({ rawSystem: sysWithPluginAndTools });
		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "turn two" }] });
		const t2 = promptText(raw.prompts[1].prompt);
		expect(catalogBlocks(t2)).toEqual([ALL_NAMES]);
		expect(t2).not.toContain("Plugin guidance.");
		expect(t2.trimEnd().endsWith("turn two")).toBe(true);

		// Explicit empty step system (`tool_choice="none"` / native switch) clears stale tools.
		controller.setStepContext({ rawSystem: "" });
		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "plain turn" }] });
		const t3 = promptText(raw.prompts[2].prompt);
		expect(catalogBlocks(t3)).toEqual([]);
		expect(t3).toBe("plain turn");

		// Switching back to XML tools restores the catalog on the next turn.
		controller.setStepContext({ rawSystem: rawSystemWithTools(TOOLS.slice(0, 2)) });
		await connection.prompt({ sessionId, prompt: [{ type: "text", text: "tools back" }] });
		const t4 = promptText(raw.prompts[3].prompt);
		expect(catalogBlocks(t4)).toEqual([["read", "grep"]]);
		expect(t4.trimEnd().endsWith("tools back")).toBe(true);
	});

	test("real XML decoder round-trip: multi-tool invokes become structured toolCalls (see also xml-and-compaction wire test)", async () => {
		const stream = new AssistantMessageEventStream();
		const msg = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: "antigravity-acp",
			provider: "antigravity-cli",
			model: "gemini-4-neon",
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const reply =
			'<invoke name="read"><parameter name="path">a.ts</parameter></invoke>\n' +
			'<invoke name="grep"><parameter name="path">b</parameter><parameter name="pattern">TODO</parameter></invoke>';
		queueMicrotask(() => {
			stream.push({ type: "start", partial: msg });
			stream.push({ type: "text_start", contentIndex: 0, partial: msg });
			msg.content[0].text = reply;
			stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: msg });
			stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: msg });
			stream.push({ type: "done", reason: "stop", message: msg });
		});

		const wrapped = normalizeInbandToolStream(wrapInbandToolStream(stream, TOOLS, "xml", () => {}, true));
		const result = await wrapped.result();
		expect(result.stopReason).toBe("toolUse");
		const calls = result.content.filter((b) => b.type === "toolCall");
		expect(calls.map((c) => ({ name: c.name, arguments: c.arguments }))).toEqual([
			{ name: "read", arguments: { path: "a.ts" } },
			{ name: "grep", arguments: { path: "b", pattern: "TODO" } },
		]);
	});
});
