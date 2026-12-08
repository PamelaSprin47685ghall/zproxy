import { describe, expect, test } from "bun:test";
import {
	SYSTEM_CLOSE,
	SYSTEM_OPEN,
	SYSTEM_SEP,
	createDemoter,
	injectSystemPrompt,
	isDemoterEnabled,
	stripSystemPrompt,
	wrapSystemPrompt,
} from "../src/demoter.mjs";

describe("demoter (in-process zproxy agy-shim replacement)", () => {
	test("stripSystemPrompt removes append, prunes empty wrappers, and never mutates input", () => {
		const original = {
			cwd: "/work",
			mcpServers: [],
			_meta: {
				antigravity: {
					systemPrompt: { append: "System rules here" },
				},
			},
		};
		const snapshot = JSON.stringify(original);

		const { params, system } = stripSystemPrompt(original);
		expect(system).toBe("System rules here");
		expect(params._meta).toBeUndefined();
		expect(params.cwd).toBe("/work");
		expect(JSON.stringify(original)).toBe(snapshot);
	});

	test("stripSystemPrompt preserves sibling _meta and antigravity keys", () => {
		const original = {
			cwd: "/work",
			_meta: {
				other: 42,
				antigravity: {
					tier: "pro",
					systemPrompt: { append: "Rules", mode: "extra" },
				},
			},
		};
		const { params, system } = stripSystemPrompt(original);
		expect(system).toBe("Rules");
		expect(params._meta.other).toBe(42);
		expect(params._meta.antigravity.tier).toBe("pro");
		expect(params._meta.antigravity.systemPrompt).toEqual({ mode: "extra" });
	});

	test("injectSystemPrompt merges <developer>...</developer> + NUL+BOM into first text block without changing block count", () => {
		const prompt = [
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "text", text: "user question" },
		];
		const merged = injectSystemPrompt(prompt, "My rules");
		expect(merged).toHaveLength(2); // block count unchanged!
		expect(merged[0]).toEqual(prompt[0]);
		expect(merged[1]).toEqual({
			type: "text",
			text: `${SYSTEM_OPEN}\nMy rules\n${SYSTEM_CLOSE}${SYSTEM_SEP}user question`,
		});
		expect(wrapSystemPrompt("My rules")).toBe("<developer>\nMy rules\n</developer>");
		// Original prompt was not mutated.
		expect(prompt[1].text).toBe("user question");

		// Image-only prompt falls back to prepending a text block.
		const imageOnly = [{ type: "image", data: "BBBB", mimeType: "image/png" }];
		const fallback = injectSystemPrompt(imageOnly, "My rules");
		expect(fallback).toHaveLength(2);
		expect(fallback[0]).toEqual({ type: "text", text: "<developer>\nMy rules\n</developer>" });
		expect(fallback[1]).toEqual(imageOnly[0]);
	});

	test("demoter arms only session/new, consumes once on first prompt, and never re-injects on load/fork", () => {
		const demoter = createDemoter({ enabled: true });

		const created = demoter.beforeNewSession({
			cwd: "/work",
			_meta: { antigravity: { systemPrompt: { append: "My prompt" } } },
		});
		expect(created.params._meta).toBeUndefined();
		demoter.afterNewSession("s-1", created.system);

		expect(demoter.consumeSystem("s-1")).toBe("My prompt");
		// Second prompt on the same session must NOT re-inject.
		expect(demoter.consumeSystem("s-1")).toBeNull();

		// session/load and session/fork strip without arming.
		const loaded = demoter.beforeExistingSession("session/load", {
			sessionId: "s-2",
			_meta: { antigravity: { systemPrompt: { append: "Loaded rules" } } },
		});
		expect(loaded._meta).toBeUndefined();
		expect(demoter.consumeSystem("s-2")).toBeNull();

		const forked = demoter.beforeExistingSession("session/fork", {
			sessionId: "s-3",
			_meta: { antigravity: { systemPrompt: { append: "Forked rules" } } },
		});
		expect(forked._meta).toBeUndefined();
		expect(demoter.consumeSystem("s-3")).toBeNull();
	});

	test("closeSession clears armed entry and env flags disable demoter", () => {
		const demoter = createDemoter({ enabled: true });
		const { system } = demoter.beforeNewSession({
			_meta: { antigravity: { systemPrompt: { append: "Sys" } } },
		});
		demoter.afterNewSession("s-close", system);
		expect(demoter.armedCount()).toBe(1);
		demoter.onCloseSession("s-close");
		expect(demoter.armedCount()).toBe(0);
		expect(demoter.consumeSystem("s-close")).toBeNull();

		expect(isDemoterEnabled({})).toBe(true);
		expect(isDemoterEnabled({ AGY_SHIM_OFF: "1" })).toBe(false);
		expect(isDemoterEnabled({ AGY_FIX_DEMOTE_SYSTEM: "0" })).toBe(false);
		expect(isDemoterEnabled({ AGY_FIX_DEMOTE_SYSTEM: "false" })).toBe(false);
	});
});
