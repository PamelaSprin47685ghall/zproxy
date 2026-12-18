/**
 * Regression suite for the outbound /v1/generate message contract.
 *
 * These tests express the gateway's rule independently of the extension's
 * implementation: every tool-call of an assistant turn must be answered
 * inside the single `role:"tool"` message immediately following it, and
 * tool-result images (which have no tool-result output form) follow that
 * message. They characterize behavior the pre-refactor and post-refactor
 * converters must both exhibit, so they can be run against either.
 *
 * The suite is self-contained (no imports beyond the conversion entry point
 * and the registration used by the end-to-end case) so it can pin behavior
 * on a branch whose implementation does not yet have a wire-contract module.
 */
import { afterEach, mock, test } from "bun:test";
import assert from "node:assert/strict";
import registerCommandCode, { convertMessages } from "../index.ts";

const realFetch = globalThis.fetch;
let provider;

registerCommandCode({
	registerProvider(_name, config) {
		provider = config;
	},
	on() {},
	pi: { getAgentDir: () => "/nonexistent" },
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

const image = (data, mimeType = "image/png") => ({ type: "image", data, mimeType });
const dataUrl = (data, mimeType = "image/png") => `data:${mimeType};base64,${data}`;

// The gateway's pairing rule, stated once and applied to every fixture.
function wireViolations(messages) {
	const problems = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.content.length === 0) problems.push(`messages[${i}].${message.role}: empty content`);
		if (message.role !== "assistant") continue;
		const callIds = message.content.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
		if (callIds.length === 0) continue;
		const next = messages[i + 1];
		if (next?.role !== "tool") {
			problems.push(`messages[${i}]: ${callIds.length} tool call(s) with no adjacent tool message`);
			continue;
		}
		const resultIds = next.content.map((p) => p.toolCallId);
		for (const id of callIds) {
			if (!resultIds.includes(id)) problems.push(`tool result missing for tool call ${id}`);
		}
		for (const id of resultIds) {
			if (!callIds.includes(id)) problems.push(`tool result for unknown tool call ${id}`);
		}
	}
	return problems;
}

function assertWireValid(messages, label) {
	assert.deepEqual(wireViolations(messages), [], `${label}: ${JSON.stringify(messages)}`);
}

const model = {
	id: "deepseek/deepseek-v4-flash",
	name: "DeepSeek V4 Flash",
	api: "commandcode-generate",
	provider: "commandcode-alpha",
	reasoning: true,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 64_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

// ---- Conversion shape -------------------------------------------------------

test("wire shape: text, reasoning, calls and results map to ModelMessage parts", () => {
	const out = convertMessages([
		{ role: "user", content: "hi" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "why" },
				{ type: "text", text: "calling" },
				{ type: "toolCall", id: "c1", name: "view_image", arguments: { p: "x.png" } },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] },
	]);
	assert.deepEqual(out, [
		{ role: "user", content: [{ type: "text", text: "hi" }] },
		{
			role: "assistant",
			content: [
				{ type: "reasoning", text: "why" },
				{ type: "text", text: "calling" },
				{ type: "tool-call", toolCallId: "c1", toolName: "view_image", input: { p: "x.png" } },
			],
		},
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "c1",
					toolName: "view_image",
					output: { type: "text", value: "ok" },
				},
			],
		},
	]);
});

test("wire shape: empty assistant text and reasoning are dropped, calls kept", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "" },
				{ type: "text", text: "" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: true, content: [{ type: "text", text: "boom" }] },
	]);
	assert.deepEqual(out[1].content, [{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} }]);
	assert.deepEqual(out[2].content[0].output, { type: "error-text", value: "boom" });
	assertWireValid(out, "shape");
});

test("wire shape: unsupported assistant blocks are dropped", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "redacted_thinking", data: "x" },
				{ type: "text", text: "kept" },
			],
		},
	]);
	assert.deepEqual(out[1].content, [{ type: "text", text: "kept" }]);
});

test("wire shape: developer turns go out as user turns in place", () => {
	const out = convertMessages([
		{ role: "user", content: "hi" },
		{ role: "assistant", content: [{ type: "text", text: "hello" }] },
		{ role: "developer", content: [{ type: "text", text: "continue" }] },
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "user"],
	);
	assert.deepEqual(out[2].content, [{ type: "text", text: "continue" }]);
});

// ---- Tool-result grouping ---------------------------------------------------

test("wire grouping: parallel calls are answered in one adjacent tool message", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
				{ type: "toolCall", id: "c3", name: "grep", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "a" }] },
		{ role: "toolResult", toolCallId: "c2", isError: false, content: [{ type: "text", text: "b" }] },
		{ role: "toolResult", toolCallId: "c3", isError: false, content: [{ type: "text", text: "c" }] },
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2", "c3"],
	);
	assertWireValid(out, "parallel calls");
});

test("wire grouping: an image on the last result follows the complete tool message", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
				{ type: "toolCall", id: "c2", name: "view_image", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] },
		{
			role: "toolResult",
			toolCallId: "c2",
			isError: false,
			content: [{ type: "text", text: "img" }, image("BB==")],
		},
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2"],
	);
	assert.deepEqual(out[3].content, [{ type: "image", image: dataUrl("BB=="), mediaType: "image/png" }]);
	assertWireValid(out, "last result image");
});

test("wire grouping: an image on an earlier result must not split the tool message", () => {
	const out = convertMessages([
		{ role: "user", content: "go" },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "c1", name: "view_image", arguments: {} },
				{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
			],
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			isError: false,
			content: [{ type: "text", text: "img" }, image("AA==")],
		},
		{ role: "toolResult", toolCallId: "c2", isError: false, content: [{ type: "text", text: "ok" }] },
	]);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2"],
	);
	assert.deepEqual(out[3].content, [{ type: "image", image: dataUrl("AA=="), mediaType: "image/png" }]);
	assertWireValid(out, "earlier result image");
});

test("wire grouping text-only: an earlier image keeps the placeholders after the tool message", () => {
	const out = convertMessages(
		[
			{ role: "user", content: "go" },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "view_image", arguments: {} },
					{ type: "toolCall", id: "c2", name: "view_image", arguments: {} },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				isError: false,
				content: [{ type: "text", text: "old" }, image("AA==")],
			},
			{
				role: "toolResult",
				toolCallId: "c2",
				isError: false,
				content: [{ type: "text", text: "new" }, image("BB==")],
			},
		],
		true,
	);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(
		out[2].content.map((p) => p.toolCallId),
		["c1", "c2"],
	);
	assert.deepEqual(out[3].content, [
		{ type: "text", text: "[image omitted: the active model is text-only]" },
		{ type: "text", text: `<attached_image index="0" mediaType="image/png" />` },
	]);
	assertWireValid(out, "text-only earlier image");
});

test("wire grouping text-only: a lone last image becomes a placeholder after the tool message", () => {
	const out = convertMessages(
		[
			{ role: "user", content: "go" },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "view_image", arguments: {} }] },
			{
				role: "toolResult",
				toolCallId: "c1",
				isError: false,
				content: [{ type: "text", text: "img" }, image("AA==")],
			},
		],
		true,
	);
	assert.deepEqual(
		out.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assert.deepEqual(out[3].content, [
		{ type: "text", text: `<attached_image index="0" mediaType="image/png" />` },
	]);
	assertWireValid(out, "text-only last image");
});

// ---- Generated histories ----------------------------------------------------

test("wire grouping: generated conversations are always wire-valid", () => {
	let seed = 0x51a7e;
	const rand = () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	};
	let callSeq = 0;
	const history = () => {
		const messages = [];
		const count = 1 + Math.floor(rand() * 6);
		for (let m = 0; m < count; m++) {
			if (rand() < 0.35) {
				const role = rand() < 0.2 ? "developer" : "user";
				if (rand() < 0.5) {
					messages.push({ role, content: `prompt ${m}` });
					continue;
				}
				const content = [{ type: "text", text: `prompt ${m}` }];
				if (rand() < 0.4) content.push(image("AA=="));
				messages.push({ role, content });
				continue;
			}
			const content = [];
			if (rand() < 0.5) content.push({ type: "thinking", thinking: "hmm" });
			if (rand() < 0.7) content.push({ type: "text", text: `reply ${m}` });
			const results = [];
			const calls = Math.floor(rand() * 3);
			for (let c = 0; c < calls; c++) {
				const id = `c${callSeq++}`;
				content.push({ type: "toolCall", id, name: "tool", arguments: { n: c } });
				const blocks = [{ type: "text", text: `result ${c}` }];
				if (rand() < 0.4) blocks.push(image("AA=="));
				if (rand() < 0.15) blocks.push(image("BB==", "image/jpeg"));
				results.push({ role: "toolResult", toolCallId: id, isError: rand() < 0.1, content: blocks });
			}
			if (content.length === 0) content.push({ type: "text", text: `reply ${m}` });
			messages.push({ role: "assistant", content });
			messages.push(...results);
		}
		return messages;
	};

	for (let iteration = 0; iteration < 250; iteration++) {
		const messages = history();
		for (const textOnly of [false, true]) {
			const converted = convertMessages(messages, textOnly);
			assertWireValid(converted, `iteration ${iteration} textOnly=${textOnly}`);
			for (let i = 0; i < converted.length; i++) {
				if (converted[i].role !== "assistant") continue;
				const calls = converted[i].content.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
				if (calls.length === 0) continue;
				assert.deepEqual(
					converted[i + 1].content.map((p) => p.toolCallId),
					calls,
					`iteration ${iteration}: every call answered in order`,
				);
			}
		}
	}
});

// ---- End to end: the request body carries the grouped shape ----------------

test("request body: a turn with an image result and a later call is wire-valid", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return new Response('{"type":"finish","finishReason":"stop"}', {
			status: 200,
			headers: { "content-type": "application/x-ndjson" },
		});
	});
	await (async () => {
		for await (const _event of provider.streamSimple(
			{ ...model, input: ["text", "image"] },
			{
				systemPrompt: "",
				tools: [],
				messages: [
					{ role: "user", content: "go" },
					{
						role: "assistant",
						content: [
							{ type: "toolCall", id: "c1", name: "view_image", arguments: {} },
							{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
						],
					},
					{
						role: "toolResult",
						toolCallId: "c1",
						isError: false,
						content: [{ type: "text", text: "img" }, image("AA==")],
					},
					{ role: "toolResult", toolCallId: "c2", isError: false, content: [{ type: "text", text: "ok" }] },
				],
			},
			{ apiKey: "user_test" },
		)) {
			// drain
		}
	})();
	assert.deepEqual(Object.keys(body).sort(), [
		"config",
		"memory",
		"params",
		"permissionMode",
		"skills",
		"taste",
		"threadId",
	]);
	assert.deepEqual(
		body.params.messages.map((m) => m.role),
		["user", "assistant", "tool", "user"],
	);
	assertWireValid(body.params.messages, "request body");
});

// ---- Stream parsing, error mapping and usage fallbacks ----------------------

function ndjson(lines) {
	return new Response(lines.join("\n"), {
		status: 200,
		headers: { "content-type": "application/x-ndjson" },
	});
}

async function drain(context, options, override) {
	const events = [];
	const stream = provider.streamSimple(
		override ?? model,
		context ?? { systemPrompt: "", messages: [], tools: [] },
		options ?? { apiKey: "user_test" },
	);
	for await (const event of stream) events.push(event);
	return events;
}

async function run(mockImpl, { context, options, model: override } = {}) {
	globalThis.fetch = mock(mockImpl);
	return drain(context, options, override);
}

async function runLines(lines, ctx, options, override) {
	return run(async () => ndjson(lines), { context: ctx, options, model: override });
}

const errors = (events) => events.filter((event) => event.type === "error");
const firstError = (events) => errors(events)[0].error;
const done = (events) => events.find((event) => event.type === "done");

test("stream parsing: non-object, empty and typeless frames are ignored", async () => {
	const events = await runLines(["null", "42", '"str"', '{"type":""}', '{"type":"finish"}']);
	assert.equal(done(events).reason, "stop");
});

test("stream parsing: a final frame without a trailing newline is parsed", async () => {
	globalThis.fetch = mock(
		async () =>
			new Response('{"type":"finish","finishReason":"length"}', {
				status: 200,
				headers: { "content-type": "application/x-ndjson" },
			}),
	);
	const events = [];
	for await (const event of provider.streamSimple(
		model,
		{ systemPrompt: "", messages: [] },
		{ apiKey: "k" },
	)) {
		events.push(event);
	}
	assert.equal(done(events).reason, "length");
});

test("stream parsing: malformed frames report the line and a bounded preview", async () => {
	const short = await runLines(['{"type":"finish"}', "{not json"]);
	assert.match(firstError(short).errorMessage, /line 2: \{not json/);

	const longLine = `{"broken": "${"x".repeat(300)}`;
	const long = await runLines([longLine]);
	assert.match(firstError(long).errorMessage, /x{200,}\.\.\./);
});

test("stream errors: structured error objects render status and retryability", async () => {
	const events = await runLines([
		'{"type":"error","error":{"type":"server_error","message":"boom","statusCode":500,"isRetryable":true}}',
	]);
	assert.match(firstError(events).errorMessage, /server_error: boom \(status 500\) \[retryable=true\]/);

	const bare = await runLines(['{"type":"error","error":{}}']);
	assert.match(firstError(bare).errorMessage, /^Command Code stream error: error: \{\}$/);

	const withMessage = await runLines(['{"type":"error","message":"nope"}']);
	assert.match(firstError(withMessage).errorMessage, /nope/);

	const untyped = await runLines(['{"type":"error"}']);
	assert.equal(firstError(untyped).errorMessage, "Command Code stream error: Command Code stream error");

	const stringError = await runLines(['{"type":"error","error":"plain text"}']);
	assert.match(firstError(stringError).errorMessage, /plain text/);
});

test("stream errors: thrown non-Error values stringify without throwing", async () => {
	const thrown = async (value) => {
		const events = await run(async () => {
			throw value;
		});
		return firstError(events).errorMessage;
	};

	assert.equal(await thrown("just a string"), "just a string");
	assert.equal(await thrown(undefined), "undefined");
	assert.match(await thrown({ big: 1n }), /non-serializable/);
	const empty = new Error("");
	empty.stack = "";
	assert.equal(await thrown(empty), "Error");
});

test("usage: output tokens fall back to the snake_case field", async () => {
	const events = await runLines([
		'{"type":"finish","usage":{"input_tokens":5,"output_tokens":3,"cachedInputTokens":1}}',
	]);
	assert.deepEqual(
		{ input: done(events).message.usage.input, output: done(events).message.usage.output },
		{ input: 4, output: 3 },
	);
});

test("usage: finish without usage keeps the meter at zero", async () => {
	const events = await runLines(['{"type":"finish","finishReason":"stop"}']);
	assert.equal(done(events).message.usage.totalTokens, 0);
});

test("usage: cache-write-tokens patches only a zero cache write", async () => {
	const patched = await runLines([
		'{"type":"finish","usage":{"inputTokens":10,"outputTokens":1,"inputTokenDetails":{"cacheWriteTokens":0}}}',
		'{"type":"cache-write-tokens","cacheWriteTokens":7}',
	]);
	assert.equal(done(patched).message.usage.cacheWrite, 7);

	const kept = await runLines([
		'{"type":"finish","usage":{"inputTokens":10,"outputTokens":1,"inputTokenDetails":{"cacheWriteTokens":2}}}',
		'{"type":"cache-write-tokens","cacheWriteTokens":7}',
	]);
	assert.equal(done(kept).message.usage.cacheWrite, 2);

	const invalid = await runLines([
		'{"type":"finish","usage":{"inputTokens":10,"outputTokens":1}}',
		'{"type":"cache-write-tokens","cacheWriteTokens":"7"}',
		'{"type":"cache-write-tokens","cacheWriteTokens":-1}',
	]);
	assert.equal(done(invalid).message.usage.cacheWrite, 0);
});

test("usage: the anthropic 1h split folds into cacheWrite and ignores invalid values", async () => {
	const raised = await runLines([
		'{"type":"finish","usage":{"inputTokens":10,"outputTokens":1,"inputTokenDetails":{"cacheWriteTokens":2}}}',
		'{"type":"provider-metadata","providerMetadata":{"anthropic":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":6}}}}}',
	]);
	assert.equal(done(raised).message.usage.cacheWrite, 6);

	const unchanged = await runLines([
		'{"type":"finish","usage":{"inputTokens":10,"outputTokens":1,"inputTokenDetails":{"cacheWriteTokens":5}}}',
		'{"type":"provider-metadata","providerMetadata":{"anthropic":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":2}}}}}',
	]);
	assert.equal(done(unchanged).message.usage.cacheWrite, 5);

	const ignored = await runLines([
		'{"type":"finish","usage":{"inputTokens":10,"outputTokens":1}}',
		'{"type":"provider-metadata","providerMetadata":{"gateway":{}}}',
		'{"type":"provider-metadata","providerMetadata":{"anthropic":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":"6"}}}}}',
	]);
	assert.equal(done(ignored).message.usage.cacheWrite, 0);
});

test("tool calls: tool-input-end completes from accumulated JSON", async () => {
	const events = await runLines([
		'{"type":"tool-input-start","id":"c1","toolName":"t"}',
		'{"type":"tool-input-delta","id":"c1","delta":"{\\"a\\":1}"}',
		'{"type":"tool-input-end","id":"c1"}',
		'{"type":"finish","finishReason":"tool-calls"}',
	]);
	const end = events.find((event) => event.type === "toolcall_end");
	assert.deepEqual(end.toolCall.arguments, { a: 1 });
});

test("tool calls: truncated accumulated JSON keeps empty arguments", async () => {
	const events = await runLines([
		'{"type":"tool-input-start","id":"c1","toolName":"t"}',
		'{"type":"tool-input-delta","id":"c1","delta":"{"}',
		'{"type":"tool-input-end","id":"c1"}',
		'{"type":"finish"}',
	]);
	const end = events.find((event) => event.type === "toolcall_end");
	assert.deepEqual(end.toolCall.arguments, {});
});

test("tool calls: a non-object complete input falls back to accumulated JSON", async () => {
	const events = await runLines([
		'{"type":"tool-input-start","id":"c1","toolName":"t"}',
		'{"type":"tool-input-delta","id":"c1","delta":"{\\"a\\":2}"}',
		'{"type":"tool-call","toolCallId":"c1","toolName":"t","input":"nope"}',
		'{"type":"finish"}',
	]);
	const end = events.find((event) => event.type === "toolcall_end");
	assert.deepEqual(end.toolCall.arguments, { a: 2 });
});

test("tool calls: a bare tool-call creates the block and ends once", async () => {
	const events = await runLines([
		'{"type":"tool-call","toolCallId":"bare","name":"t","input":{"q":1}}',
		'{"type":"tool-call","toolCallId":"bare","name":"t","input":{"q":1}}',
		'{"type":"finish","finishReason":"tool-calls"}',
	]);
	assert.equal(events.filter((event) => event.type === "toolcall_end").length, 1);
	assert.deepEqual(events.find((event) => event.type === "toolcall_end").toolCall.arguments, { q: 1 });
	assert.equal(done(events).reason, "toolUse");
});

test("block streams: events for an id of another block kind are ignored", async () => {
	const events = await runLines([
		'{"type":"text-start","id":"x"}',
		'{"type":"tool-input-delta","id":"x","delta":"{}"}',
		'{"type":"reasoning-start","id":"y"}',
		'{"type":"text-delta","id":"y","text":"nope"}',
		'{"type":"text-end","id":"y"}',
		'{"type":"tool-input-start","id":"z","toolName":"t"}',
		'{"type":"text-delta","id":"z","text":"nope"}',
		'{"type":"text-end","id":"z"}',
		'{"type":"tool-input-delta","id":"z","delta":"{\\"k\\":1}"}',
		'{"type":"tool-input-end","id":"z"}',
		'{"type":"finish"}',
	]);
	assert.equal(events.filter((event) => event.type === "text_end").length, 0);
	assert.equal(events.filter((event) => event.type === "thinking_end").length, 0);
	assert.deepEqual(events.find((event) => event.type === "toolcall_end").toolCall.arguments, { k: 1 });
});

test("request body: reasoning passes through without a catalog effort list", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return ndjson(['{"type":"finish"}']);
	});
	await drain(
		{ systemPrompt: "", messages: [] },
		{ apiKey: "k", reasoning: "high" },
		{ ...model, id: "test/no-catalog-row", thinking: undefined },
	);
	assert.equal(body.params.reasoning_effort, "high");
	assert.equal(body.params.max_tokens, model.maxTokens);
});

test("request body: unknown efforts rank as medium and all-off lists send nothing", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return ndjson(['{"type":"finish"}']);
	});
	const runEffort = async (thinking, reasoning) => {
		await drain(
			{ systemPrompt: "", messages: [] },
			{ apiKey: "k", reasoning },
			{ ...model, id: "test/no-catalog-row", thinking },
		);
		return body.params.reasoning_effort;
	};
	assert.equal(await runEffort({ mode: "effort", efforts: ["low", "high"] }, "weird"), "low");
	assert.equal(await runEffort({ mode: "effort", efforts: ["low", "ultra"] }, "weird"), "ultra");
	assert.equal(await runEffort({ mode: "effort", efforts: ["off"] }, "high"), undefined);
});

test("request body: max_tokens defaults to 8192 and an absent system prompt joins empty", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return ndjson(['{"type":"finish"}']);
	});
	await drain(
		{
			messages: [
				{ role: "assistant", content: [{ type: "text", text: "a" }] },
				{ role: "user", content: "hi" },
			],
		},
		{ apiKey: "k" },
		{ ...model, maxTokens: undefined },
	);
	assert.equal(body.params.max_tokens, 8192);
	assert.equal(body.params.system, "");
	assert.match(body.threadId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("request body: an empty assistant message is dropped, not sent", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return ndjson(['{"type":"finish"}']);
	});
	await drain({
		systemPrompt: "",
		messages: [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "" },
					{ type: "text", text: "" },
				],
			},
			{ role: "user", content: "again" },
		],
	});
	assert.deepEqual(
		body.params.messages.map((m) => m.role),
		["user", "user"],
	);
});

test("request body: text-only models keep the latest image placeholder and older markers", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return ndjson(['{"type":"finish"}']);
	});
	await drain({
		systemPrompt: "",
		messages: [
			{ role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
			{ role: "user", content: [{ type: "image", data: "BB==", mimeType: "image/jpeg" }] },
		],
	});
	assert.deepEqual(body.params.messages, [
		{ role: "user", content: [{ type: "text", text: "[image omitted: the active model is text-only]" }] },
		{
			role: "user",
			content: [{ type: "text", text: '<attached_image index="0" mediaType="image/jpeg" />' }],
		},
	]);
});

test("request body: CMD_ZDR is omitted unless it is exactly 1", async () => {
	let headers;
	globalThis.fetch = mock(async (_url, init) => {
		headers = init.headers;
		return ndjson(['{"type":"finish"}']);
	});
	delete process.env.CMD_ZDR;
	await drain();
	assert.equal(headers["x-cmd-zdr"], undefined);
});

test("request body: a missing API key fails before any request", async () => {
	let called = false;
	const events = await run(
		async () => {
			called = true;
			return ndjson(['{"type":"finish"}']);
		},
		{ options: {} },
	);
	assert.equal(called, false);
	assert.match(firstError(events).errorMessage, /No Command Code API key/);
});

test("response errors: an empty body falls back to the status text and a failing read is caught", async () => {
	const empty = await run(async () => new Response("", { status: 500, statusText: "Sad" }));
	assert.match(firstError(empty).errorMessage, /Command Code 500: Sad/);

	const unreadable = await run(async () => ({
		ok: false,
		status: 503,
		statusText: "Unavailable",
		body: null,
		text: async () => {
			throw new Error("read failed");
		},
	}));
	assert.match(firstError(unreadable).errorMessage, /Command Code 503: Unavailable/);
});

test("stream parsing: a trailing newline ends the buffer cleanly", async () => {
	globalThis.fetch = mock(
		async () =>
			new Response('{"type":"finish"}\n', {
				status: 200,
				headers: { "content-type": "application/x-ndjson" },
			}),
	);
	const events = await drain();
	assert.equal(done(events).reason, "stop");
});

test("block streams: missing ids and cross-kind ends are ignored", async () => {
	const events = await runLines([
		'{"type":"tool-input-start"}',
		'{"type":"tool-input-delta"}',
		'{"type":"tool-input-end"}',
		'{"type":"tool-input-delta","id":"nope","delta":"{}"}',
		'{"type":"text-end","id":"nope"}',
		'{"type":"reasoning-end","id":"nope"}',
		'{"type":"text-start","id":"t1"}',
		'{"type":"reasoning-delta","id":"t1","text":"x"}',
		'{"type":"reasoning-end","id":"t1"}',
		'{"type":"reasoning-start","id":"r1"}',
		'{"type":"tool-input-end","id":"r1"}',
		'{"type":"finish"}',
	]);
	assert.equal(events.filter((event) => event.type === "toolcall_start").length, 0);
	assert.equal(events.filter((event) => event.type === "thinking_end").length, 0);
	assert.equal(events.filter((event) => event.type === "toolcall_end").length, 0);
});

test("tool calls: a delta after a bare tool-call uses empty accumulated JSON", async () => {
	const events = await runLines([
		'{"type":"tool-call","toolCallId":"b","name":"t","input":{"a":1}}',
		'{"type":"tool-input-end","id":"b"}',
		'{"type":"tool-input-delta","id":"b","delta":"{\\"z\\":2}"}',
		'{"type":"tool-input-end","id":"b"}',
		'{"type":"finish"}',
	]);
	const ends = events.filter((event) => event.type === "toolcall_end");
	assert.equal(ends.length, 1);
	assert.deepEqual(ends[0].toolCall.arguments, { a: 1 });
});

test("block streams: deltas without text carry an empty chunk", async () => {
	const events = await runLines([
		'{"type":"reasoning-start","id":"r"}',
		'{"type":"reasoning-delta","id":"r"}',
		'{"type":"reasoning-end","id":"r"}',
		'{"type":"text-start","id":"t"}',
		'{"type":"text-delta","id":"t"}',
		'{"type":"text-end","id":"t"}',
		'{"type":"tool-input-start","id":"tool","toolName":"t"}',
		'{"type":"tool-input-delta","id":"tool"}',
		'{"type":"tool-input-end","id":"tool"}',
		'{"type":"finish"}',
	]);
	assert.equal(events.find((event) => event.type === "thinking_end").content, "");
	assert.equal(events.find((event) => event.type === "text_end").content, "");
});

test("stream errors: DEBUG logging does not change the failure", async () => {
	const previous = process.env.DEBUG;
	process.env.DEBUG = "1";
	try {
		const events = await run(async () => {
			throw new Error("boom");
		});
		assert.match(firstError(events).errorMessage, /boom/);
	} finally {
		if (previous === undefined) delete process.env.DEBUG;
		else process.env.DEBUG = previous;
	}
});

test("request body: a model without input modalities is treated as text-only", async () => {
	let body;
	globalThis.fetch = mock(async (_url, init) => {
		body = JSON.parse(init.body);
		return ndjson(['{"type":"finish"}']);
	});
	const textOnlyModel = { ...model };
	delete textOnlyModel.input;
	await drain(
		{
			systemPrompt: "",
			messages: [
				{ role: "user", content: [{ type: "text", text: "look" }, image("AA==")] },
				{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			],
		},
		{ apiKey: "k" },
		{ ...textOnlyModel, id: "test/no-catalog-row" },
	);
	assert.deepEqual(body.params.messages[0].content, [
		{ type: "text", text: "look" },
		{ type: "text", text: '<attached_image index="1" mediaType="image/png" />' },
	]);
});

test("wire shape: a result without a recorded call keeps its own tool name", () => {
	const out = convertMessages([
		{
			role: "toolResult",
			toolCallId: "orphan",
			toolName: "some_tool",
			isError: false,
			content: [{ type: "text", text: "x" }],
		},
	]);
	assert.equal(out[0].content[0].toolName, "some_tool");
});
