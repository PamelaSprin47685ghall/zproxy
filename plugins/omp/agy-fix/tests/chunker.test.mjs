import { describe, expect, test } from "bun:test";
import {
	blocksTotalBytes,
	buildReplayChunks,
	splitOversizedText,
	splitPromptBlocks,
} from "../src/chunker.mjs";

function makeToolTurn(idx, payloadSize) {
	const callId = `call_${idx}`;
	return [
		{
			role: "assistant",
			content: [
				{ type: "text", text: `Calling tool ${idx}` },
				{ type: "toolCall", id: callId, name: "read", arguments: { path: `file_${idx}.txt` } },
			],
		},
		{
			role: "toolResult",
			toolCallId: callId,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: `R${idx}:` + "a".repeat(payloadSize) }],
		},
	];
}

describe("chunker (zero-garbage deterministic atomic-turn replay chunking)", () => {
	test("small transcripts stay single-shot without chunking", () => {
		const msgs = [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			...makeToolTurn(1, 500),
			{ role: "user", content: [{ type: "text", text: "next" }] },
		];
		const plan = buildReplayChunks(msgs);
		expect(plan.chunked).toBe(false);
		expect(plan.prefixChunks).toHaveLength(0);
		expect(plan.finalBlocks.length).toBeGreaterThan(0);
	});

	test("large transcript splits into <=budget chunks with zero 1/K headers, zero ACK, and no half-open toolCall", () => {
		const msgs = [{ role: "user", content: [{ type: "text", text: "initial task" }] }];
		for (let i = 0; i < 16; i += 1) {
			msgs.push(...makeToolTurn(i, 20_000));
		}
		msgs.push({ role: "user", content: [{ type: "text", text: "final user question" }] });

		const maxChunkBytes = 90_000;
		const plan = buildReplayChunks(msgs, { maxChunkBytes, safeSingleLimit: 95_000 });
		expect(plan.chunked).toBe(true);
		expect(plan.prefixChunks.length).toBeGreaterThanOrEqual(3);

		const allChunks = [...plan.prefixChunks, plan.finalBlocks];
		for (const chunk of allChunks) {
			expect(blocksTotalBytes(chunk)).toBeLessThanOrEqual(maxChunkBytes);
			const joined = chunk.filter((b) => b.type === "text").map((b) => b.text).join("\n");
			expect(joined).not.toMatch(/part="\d+\/\d+"/);
			expect(joined).not.toContain("ACK");
			expect(joined).not.toContain("more-follows");
		}

		// Every intermediate chunk must use PI Dialect gemini (zero ChatML / XML wrappers)
		// and contain balanced tool_code / tool_outputs counts (no half-open tool call!).
		for (const chunk of plan.prefixChunks) {
			const joined = chunk.filter((b) => b.type === "text").map((b) => b.text).join("\n");
			expect(joined).not.toContain("<|im_start|>");
			expect(joined).not.toContain("<|im_end|>");
			expect(joined).not.toContain("<conversation-checkpoint>");
			const calls = (joined.match(/```tool_code/g) ?? []).length;
			const results = (joined.match(/```tool_outputs/g) ?? []).length;
			expect(calls).toBe(results);
		}
	});

	test("prefix invariance: Chunk 0 bytes are identical whether total history is 3 chunks or 6 chunks", () => {
		const base = [{ role: "user", content: [{ type: "text", text: "start" }] }];
		for (let i = 0; i < 8; i += 1) base.push(...makeToolTurn(i, 25_000));
		const extended = [...base];
		for (let i = 8; i < 18; i += 1) extended.push(...makeToolTurn(i, 25_000));

		const planSmall = buildReplayChunks([...base, { role: "user", content: "q1" }], {
			maxChunkBytes: 80_000,
			safeSingleLimit: 85_000,
		});
		const planLarge = buildReplayChunks([...extended, { role: "user", content: "q2" }], {
			maxChunkBytes: 80_000,
			safeSingleLimit: 85_000,
		});

		expect(planSmall.chunked).toBe(true);
		expect(planLarge.chunked).toBe(true);
		expect(planSmall.prefixChunks[0]).toEqual(planLarge.prefixChunks[0]);
		expect(planSmall.prefixChunks[1]).toEqual(planLarge.prefixChunks[1]);
	});

	test("leadingBytes budget shrinks only Chunk 0 so demoted system prompt never overflows", () => {
		const msgs = [{ role: "user", content: "start" }];
		for (let i = 0; i < 6; i += 1) msgs.push(...makeToolTurn(i, 25_000));
		msgs.push({ role: "user", content: "end" });

		const leadingBytes = 35_000;
		const maxChunkBytes = 90_000;
		const plan = buildReplayChunks(msgs, { maxChunkBytes, safeSingleLimit: 90_000, leadingBytes });
		expect(plan.chunked).toBe(true);
		expect(blocksTotalBytes(plan.prefixChunks[0]) + leadingBytes).toBeLessThanOrEqual(maxChunkBytes);
		for (const chunk of [...plan.prefixChunks.slice(1), plan.finalBlocks]) {
			expect(blocksTotalBytes(chunk)).toBeLessThanOrEqual(maxChunkBytes);
		}
	});

	test("splitOversizedText preserves multi-byte CJK and emoji surrogate pairs without corruption", () => {
		const sample = ("你好世界🚀测试文本\n").repeat(200);
		const pieces = splitOversizedText(sample, 400);
		expect(pieces.length).toBeGreaterThan(5);
		expect(pieces.join("")).toBe(sample);
		for (const p of pieces) {
			expect(Buffer.byteLength(p, "utf8") + 2).toBeLessThanOrEqual(400);
			// No unpaired lone surrogates.
			expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(p)).toBe(false);
		}
	});

	test("splitPromptBlocks splits oversized single user paste cleanly", () => {
		const big = [{ type: "text", text: "hello world\n".repeat(15_000) }];
		const res = splitPromptBlocks(big, 50_000);
		expect(res.chunked).toBe(true);
		for (const chunk of [...res.prefixChunks, res.finalBlocks]) {
			expect(blocksTotalBytes(chunk)).toBeLessThanOrEqual(50_000);
		}
		const rebuilt = [...res.prefixChunks, res.finalBlocks].flat().map((b) => b.text).join("");
		expect(rebuilt).toBe(big[0].text);
	});

	test("dangling assistant(toolCall) with no toolResult stays paired with following user message", () => {
		const msgs = [
			{ role: "user", content: [{ type: "text", text: "A".repeat(45_000) }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "calling" },
					{ type: "toolCall", id: "orphan_call", name: "bash", arguments: { cmd: "pwd" } },
				],
			},
			// Uncontrolled client omitted toolResult and jumped straight to next user message.
			{ role: "user", content: [{ type: "text", text: "never mind, continue: " + "B".repeat(5_000) }] },
			{ role: "assistant", content: [{ type: "text", text: "ok: " + "C".repeat(45_000) }] },
			{ role: "user", content: [{ type: "text", text: "final" }] },
		];
		const plan = buildReplayChunks(msgs, { maxChunkBytes: 60_000, safeSingleLimit: 60_000 });
		expect(plan.chunked).toBe(true);
		const allChunks = [...plan.prefixChunks, plan.finalBlocks];
		const callChunkIdx = allChunks.findIndex((c) =>
			c.some((b) => b.type === "text" && b.text.includes('call.bash') && b.text.includes('cmd="pwd"')),
		);
		expect(callChunkIdx).toBeGreaterThanOrEqual(0);
		const callChunkText = allChunks[callChunkIdx]
			.filter((b) => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		// The dangling tool_call and the following user recovery message stayed together in the same chunk!
		expect(callChunkText).toContain("never mind, continue:");
	});

	test("skips malformed non-base64 image parts while preserving valid base64 images", () => {
		const msgs = [
			{
				role: "user",
				content: [
					{ type: "text", text: "check images" },
					{ type: "image", data: "not valid base64 !!! @@@", mimeType: "image/png" },
					{ type: "image", data: "", mimeType: "image/png" },
					{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
				],
			},
		];
		const plan = buildReplayChunks(msgs);
		const images = plan.finalBlocks.filter((b) => b.type === "image");
		expect(images).toEqual([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
	});

	test("multi-turn replay uses Pug-like compression for both native and xml variants, verbatim for single-turn", () => {
		const single = [{ role: "user", content: [{ type: "text", text: "hello only" }] }];
		const singlePlan = buildReplayChunks(single, { dialect: "gemini" });
		expect(singlePlan.hasReplay).toBe(false);
		expect(singlePlan.finalBlocks).toEqual([{ type: "text", text: "hello only" }]);

		const multi = [
			{ role: "user", content: [{ type: "text", text: "read file" }] },
			...makeToolTurn(1, 32),
			{ role: "user", content: [{ type: "text", text: "now summarize" }] },
		];

		for (const opts of [{ dialect: "gemini" }, { dialect: "xml" }]) {
			const plan = buildReplayChunks(multi, opts);
			const joined = plan.finalBlocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
			expect(plan.hasReplay).toBe(true);
			expect(joined).toContain("messages");
			expect(joined).toContain("user\n    | read file");
			expect(joined).toContain("call.read#call_1(path=\"file_1.txt\")");
			expect(joined).toContain("tool.read#call_1");
			expect(joined).toContain("now summarize");
			expect(joined).toContain("semantically it is identical to a multi-turn conversation");
			expect(joined).not.toContain("<|im_start|>");
			expect(joined).not.toContain("<conversation-checkpoint>");
			expect(joined).not.toContain("<start_of_turn>");
			expect(joined).not.toContain("Human: ");
		}
	});
});
