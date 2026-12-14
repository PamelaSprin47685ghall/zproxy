import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
	computeNoThinkingDigest,
	computeRunningPrefixDigests,
	createTipRegistry,
	hashSessionScope,
	hashSystemPrompt,
	stripThinkingMessages,
} from "../src/tip-registry.mjs";

const ompReconcile = await import("@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile").catch(
	() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/reconcile.ts"),
);
const ompUtils = await import("@oh-my-pi/pi-utils").catch(
	() => import("/opt/zproxy/omp/vendor/omp/packages/utils/src/index.ts"),
);

function fakeDigest(messages) {
	const h = createHash("sha256");
	for (const m of messages) {
		h.update(JSON.stringify({ role: m.role, content: m.content, toolCallId: m.toolCallId }));
		h.update("\n");
	}
	return h.digest("hex");
}

function fakeMatchesShaken(original, candidate) {
	if (original === candidate) return true;
	return /^\[shaken ~\d+ tokens — recover: local:\/\/\d+\.log \(region \d+\)\]$/.test(candidate);
}

describe("tip-registry (in-RAM official ACP session/fork matcher)", () => {
	test("matches exact tip, shaken/pruned tip, rejects tampered user messages, and invalidates cleanly", () => {
		const reg = createTipRegistry();
		const m0 = { role: "user", content: [{ type: "text", text: "original long prompt" }] };
		const m1 = {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }],
		};
		const m2 = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "file1\nfile2" }],
		};
		const m3Base = {
			role: "assistant",
			content: [{ type: "text", text: "done" }],
		};
		const digest = fakeDigest([m0, m1, m2, m3Base]);
		const m3 = {
			...m3Base,
			providerPayload: { type: "antigravityCli", conversationId: "conv-1", digest },
		};

		reg.record({
			conversationId: "conv-1",
			digest,
			geminiDir: "/g/acctA",
			messages: [m0, m1, m2, m3],
			transcriptDigest: fakeDigest,
		});

		const followUp = { role: "user", content: [{ type: "text", text: "continue" }] };

		// 1. Exact unshaken match.
		const exact = reg.findRestorableTip([m0, m1, m2, m3, followUp], {
			geminiDir: "/g/acctA",
			transcriptDigest: fakeDigest,
			matchesShakenText: fakeMatchesShaken,
		});
		expect(exact).toEqual({
			anchorIndex: 3,
			conversationId: "conv-1",
			digest,
			geminiDir: "/g/acctA",
		});

		// 2. Shaken or prunedAt prefixes MUST be rejected so omp compaction/shake
		//    always starts a fresh agy session rather than patching an old bloated one.
		const shakenM0 = { role: "user", content: [{ type: "text", text: "[shaken ~200 tokens — recover: local://9.log (region 1)]" }] };
		const prunedM2 = { ...m2, prunedAt: 12345, content: [{ type: "text", text: "[pruned]" }] };
		expect(
			reg.findRestorableTip([shakenM0, m1, m2, m3, followUp], {
				geminiDir: "/g/acctA",
				transcriptDigest: fakeDigest,
			}),
		).toBeNull();
		expect(
			reg.findRestorableTip([m0, m1, prunedM2, m3, followUp], {
				geminiDir: "/g/acctA",
				transcriptDigest: fakeDigest,
			}),
		).toBeNull();

		// 3. Different account geminiDir is rejected.
		expect(
			reg.findRestorableTip([m0, m1, m2, m3, followUp], {
				geminiDir: "/g/acctB",
				transcriptDigest: fakeDigest,
				matchesShakenText: fakeMatchesShaken,
			}),
		).toBeNull();

		// 4. Arbitrary user edit (tampering) is rejected.
		const tamperedM0 = { role: "user", content: [{ type: "text", text: "edited prompt!" }] };
		expect(
			reg.findRestorableTip([tamperedM0, m1, m2, m3, followUp], {
				geminiDir: "/g/acctA",
				transcriptDigest: fakeDigest,
				matchesShakenText: fakeMatchesShaken,
			}),
		).toBeNull();

		// 5. Invalidate immediately prevents stale fork.
		reg.invalidate("conv-1");
		expect(
			reg.findRestorableTip([m0, m1, m2, m3, followUp], {
				geminiDir: "/g/acctA",
				transcriptDigest: fakeDigest,
				matchesShakenText: fakeMatchesShaken,
			}),
		).toBeNull();
	});

	test("computeRunningPrefixDigests matches real omp transcriptDigest byte-for-byte", () => {
		const msgs = [
			{ role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "secret thought" },
					{ type: "text", text: "answer 1" },
					{ type: "toolCall", id: "c1", name: "read", arguments: { b: 2, a: 1 } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "file body" }],
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "thought 2" },
					{ type: "text", text: "final" },
				],
				timestamp: 4,
			},
		];

		const { fullDigests, noThinkingDigests } = computeRunningPrefixDigests(msgs, ompUtils.stableStringifyJson);
		expect(fullDigests[1]).toBe(ompReconcile.transcriptDigest(msgs.slice(0, 2)));
		expect(fullDigests[3]).toBe(ompReconcile.transcriptDigest(msgs.slice(0, 4)));

		const stripped = stripThinkingMessages(msgs);
		expect(noThinkingDigests[1]).toBe(ompReconcile.transcriptDigest(stripped.slice(0, 2)));
		expect(noThinkingDigests[3]).toBe(ompReconcile.transcriptDigest(stripped.slice(0, 4)));
		expect(noThinkingDigests[3]).toBe(computeNoThinkingDigest(msgs, ompUtils.stableStringifyJson));
		expect(fullDigests[3]).not.toBe(noThinkingDigests[3]);
	});

	test("stateless lookup recovers both exact & thinking-stripped histories while isolating tenants by system+tools scope", () => {
		const reg = createTipRegistry();
		const scopeA = hashSessionScope(["Tenant A rules"], [{ name: "bash" }], ompUtils.stableStringifyJson);
		const scopeB = hashSessionScope(["Tenant B rules"], [{ name: "bash" }], ompUtils.stableStringifyJson);
		const scopeDifferentTools = hashSessionScope(
			["Tenant A rules"],
			[{ name: "bash" }, { name: "read" }],
			ompUtils.stableStringifyJson,
		);
		expect(scopeA).not.toBe(scopeB);
		expect(scopeA).not.toBe(scopeDifferentTools);
		expect(hashSystemPrompt(["A"])).not.toBe(hashSystemPrompt(["B"]));

		const u1 = { role: "user", content: [{ type: "text", text: "hello" }] };
		const a1WithThinking = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal chain of thought" },
				{ type: "text", text: "world" },
			],
		};
		const a1Stripped = {
			role: "assistant",
			content: [{ type: "text", text: "world" }],
		};
		const u2 = { role: "user", content: [{ type: "text", text: "next question" }] };

		const fullDigest = ompReconcile.transcriptDigest([u1, a1WithThinking]);
		const noThinkDigest = computeNoThinkingDigest([u1, a1WithThinking], ompUtils.stableStringifyJson);
		const ckpt = { steps: 6, generations: 2, executions: 1 };

		reg.recordCheckpoint({
			conversationId: "conv-stateless",
			digest: fullDigest,
			noThinkingDigest: noThinkDigest,
			checkpoint: ckpt,
			noThinkingCheckpoint: ckpt,
			geminiDir: "/g/acctA",
			systemHash: scopeA,
		});
		reg.record({
			conversationId: "conv-stateless",
			digest: fullDigest,
			noThinkingDigest: noThinkDigest,
			geminiDir: "/g/acctA",
			systemHash: scopeA,
			messages: [u1, a1WithThinking],
			transcriptDigest: ompReconcile.transcriptDigest,
		});

		// Stateless OpenAI client strips thinking and sends ZERO providerPayload:
		const ckptHit = reg.findRestorableCheckpoint([u1, a1Stripped, u2], {
			geminiDir: "/g/acctA",
			systemHash: scopeA,
			stableStringifyJson: ompUtils.stableStringifyJson,
		});
		expect(ckptHit).toMatchObject({
			anchorIndex: 1,
			conversationId: "conv-stateless",
			digest: noThinkDigest,
			stripThinking: true,
		});

		const tipHit = reg.findRestorableTip([u1, a1Stripped, u2], {
			geminiDir: "/g/acctA",
			systemHash: scopeA,
			transcriptDigest: ompReconcile.transcriptDigest,
			stableStringifyJson: ompUtils.stableStringifyJson,
		});
		expect(tipHit).toMatchObject({
			anchorIndex: 1,
			conversationId: "conv-stateless",
		});

		// Tenant isolation: different system prompt OR different tools NEVER cross-match!
		expect(
			reg.findRestorableCheckpoint([u1, a1Stripped, u2], {
				geminiDir: "/g/acctA",
				systemHash: scopeB,
				stableStringifyJson: ompUtils.stableStringifyJson,
			}),
		).toBeNull();
		expect(
			reg.findRestorableTip([u1, a1Stripped, u2], {
				geminiDir: "/g/acctA",
				systemHash: scopeDifferentTools,
				transcriptDigest: ompReconcile.transcriptDigest,
				stableStringifyJson: ompUtils.stableStringifyJson,
			}),
		).toBeNull();

		// Invalidating the live tip clears tipsByDigest while keeping immutable checkpointsByDigest intact!
		reg.invalidate("conv-stateless");
		expect(
			reg.findRestorableTip([u1, a1Stripped, u2], {
				geminiDir: "/g/acctA",
				systemHash: scopeA,
				transcriptDigest: ompReconcile.transcriptDigest,
				stableStringifyJson: ompUtils.stableStringifyJson,
			}),
		).toBeNull();
		expect(
			reg.findRestorableCheckpoint([u1, a1Stripped, u2], {
				geminiDir: "/g/acctA",
				systemHash: scopeA,
				stableStringifyJson: ompUtils.stableStringifyJson,
			}),
		).not.toBeNull();
	});
});
