import { describe, expect, test } from "bun:test";
import {
	SYSTEM_CLOSE,
	SYSTEM_OPEN,
	SYSTEM_SEP,
	createDemoter,
	createSystemPromptRegistry,
	extractOmpPluginSystemPrompt,
	extractSystemPromptDelta,
	injectSystemPrompt,
	isDemoterEnabled,
	shouldFilterToOmpPluginOnly,
	stripOmpSystemPrompt,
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

		expect(shouldFilterToOmpPluginOnly({})).toBe(true);
		expect(shouldFilterToOmpPluginOnly({ AGY_FIX_KEEP_SYSTEM: "0" })).toBe(true);
		expect(shouldFilterToOmpPluginOnly({ AGY_FIX_KEEP_OMP_SYSTEM: "false" })).toBe(true);
		expect(shouldFilterToOmpPluginOnly({ AGY_FIX_KEEP_SYSTEM: "1" })).toBe(false);
		expect(shouldFilterToOmpPluginOnly({ AGY_FIX_KEEP_OMP_SYSTEM: "true" })).toBe(false);
	});

	test("extractOmpPluginSystemPrompt drops ALL third-party harness prompts (opencode, claude-code, custom) and pure omp, keeping ONLY omp plugin additions", () => {
		const ompMain = [
			"You are omp's trusted coding assistant.",
			"",
			"# Engineering",
			"- Correctness, then maintainability.",
			"",
			"// <critical>",
			"// - MUST read file at least once before editing.",
			"// </critical>",
			"type edit = (_: { path: string });",
			"",
			"⁂ Tool Policy",
			"<critical>",
			"NEVER use python via bash for edits.",
			"</critical>",
			"",
			"⁂ Critical",
			"<critical>",
			"- NEVER yield while actionable work remains.",
			"</critical>",
		].join("\n");
		const browserPrelude = "# Browser user sessions\n\n- Relay and CDP actions operate on real user sessions.";
		const commitPrelude =
			'When committing, use the eval `commit` namespace (`d = await commit.draft()`).';
		const projectCtx = [
			"<project-context>",
			"<workstation>",
			"- OS: linux",
			"</workstation>",
			"</project-context>",
			"",
			"<critical>",
			"- Each response MUST advance the task.",
			"</critical>",
		].join("\n");

		const pureOmp = [ompMain, browserPrelude, commitPrelude, projectCtx].join("\n\n");
		expect(extractOmpPluginSystemPrompt(pureOmp)).toBeUndefined();
		expect(stripOmpSystemPrompt(pureOmp)).toBeUndefined();

		// Pure omp without project-context still drops preludes and returns undefined.
		expect(extractOmpPluginSystemPrompt([ompMain, browserPrelude, commitPrelude].join("\n\n"))).toBeUndefined();

		// Truncated omp prompt missing </critical> fails closed (never leaks omp text).
		expect(
			extractOmpPluginSystemPrompt("You are omp's trusted coding assistant.\n# Engineering\n..."),
		).toBeUndefined();

		// Third-party harnesses (opencode, claude-code, codex, arbitrary custom system prompts) -> ALWAYS dropped!
		expect(
			extractOmpPluginSystemPrompt("You are OpenCode, the best coding agent on the planet.\n# Tools\n..."),
		).toBeUndefined();
		expect(
			extractOmpPluginSystemPrompt("You are Claude Code, Anthropic's official CLI for Claude."),
		).toBeUndefined();
		expect(extractOmpPluginSystemPrompt("You are a helpful SQL reviewer.")).toBeUndefined();

		// Herdchestra prefix + omp + trailing plugin with its own <critical> block.
		const herdBlock =
			"<!-- herdchestra:system-prompt v1 -->\nSteward stance here.\n<!-- /herdchestra:system-prompt -->";
		const trailingPlugin =
			"## My Custom Plugin\n<critical>\n- Always sign off with OK.\n</critical>";
		const combined = [herdBlock, pureOmp, trailingPlugin].join("\n\n");

		const kept = extractOmpPluginSystemPrompt(combined);
		expect(kept).toBe(`${herdBlock}\n\n${trailingPlugin}`);
		expect(kept).not.toContain("You are omp");
		expect(kept).not.toContain("# Browser user sessions");
		expect(kept).not.toContain("<project-context>");

		// Custom SYSTEM.md + herdchestra over zproxy -> non-omp body dropped, explicit herdchestra block kept.
		expect(
			extractOmpPluginSystemPrompt(`${herdBlock}\n\nCustom user SYSTEM.md body without omp banner`),
		).toBe(herdBlock);
	});

	test("extractSystemPromptDelta & createSystemPromptRegistry capture exact omp plugin edits, trace inherited child prompts, and drop unmodified bases", () => {
		const ompBase = [
			"You are omp's trusted coding assistant.\n\n# Engineering\nline 1\nline 2\nline 3\n\n<critical>\nend\n</critical>",
			"<project-context>\n<workstation>- OS: linux</workstation>\n</project-context>\n\n<critical>\nproj\n</critical>",
		];
		const herdBlock = "<!-- herdchestra:system-prompt v1 -->\nHerd rules\n<!-- /herdchestra:system-prompt -->";

		const reg = createSystemPromptRegistry();

		// 1. Unmodified omp base -> empty delta -> resolved as undefined (completely omitted!).
		expect(reg.record(ompBase, ompBase)).toBe("");
		expect(reg.resolve(ompBase.join("\n\n"))).toBeUndefined();

		// 2. Plugin prepends a block (Herdchestra pattern) -> only plugin block kept.
		const withHerd = [herdBlock, ...ompBase];
		expect(reg.record(ompBase, withHerd)).toBe(herdBlock);
		expect(reg.resolve(withHerd.join("\n\n"))).toBe(herdBlock);

		// 3. Async child sub-session clones parent's `withHerd` as its own base and makes no new edits ->
		// registry traces back to original `ompBase` so `herdBlock` is STILL preserved!
		expect(reg.record(withHerd, withHerd)).toBe(herdBlock);
		expect(reg.resolve(withHerd.join("\n\n"))).toBe(herdBlock);

		// 4. Plugin mutates an existing omp block in-place (inserting lines in the middle).
		const editedBlock0 = ompBase[0].replace("line 2", "line 2\nPLUGIN_INSERTED_RULE_A\nPLUGIN_INSERTED_RULE_B");
		const mutated = [editedBlock0, ompBase[1]];
		const lineDelta = extractSystemPromptDelta(ompBase, mutated);
		expect(lineDelta).toBe("PLUGIN_INSERTED_RULE_A\nPLUGIN_INSERTED_RULE_B");
		expect(lineDelta).not.toContain("You are omp");

		// 5. Plugin joins everything into a single string with prefix + suffix.
		const joinedMutated = [`PLUGIN_HEAD\n\n${ompBase.join("\n\n")}\n\nPLUGIN_TAIL`];
		const subDelta = extractSystemPromptDelta(ompBase, joinedMutated);
		expect(subDelta).toBe("PLUGIN_HEAD\n\nPLUGIN_TAIL");

		// 6. Unmodified task subagent base (no plugin touched it) -> dropped completely!
		const subagentBase = [...ompBase, "⁂ Role\nYou are a focused reviewer."];
		expect(reg.record(subagentBase, subagentBase)).toBe("");
		expect(reg.resolve(subagentBase.join("\n\n"))).toBeUndefined();

		// 7. Custom non-standard omp base (user SYSTEM.md) with NO plugin edits still omits cleanly when tracked.
		const customOmpBase = ["Custom user SYSTEM.md without omp banner"];
		expect(reg.record(customOmpBase, customOmpBase)).toBe("");
		expect(reg.resolve(customOmpBase.join("\n\n"))).toBeUndefined();
		// When plugin appends a block onto custom SYSTEM.md, ONLY the plugin addition is kept!
		const customWithPlugin = [...customOmpBase, "Plugin extra rule"];
		expect(reg.record(customOmpBase, customWithPlugin)).toBe("Plugin extra rule");
		expect(reg.resolve(customWithPlugin.join("\n\n"))).toBe("Plugin extra rule");

		// 8. Untracked third-party harness prompt (e.g. opencode on zproxy) -> dropped completely!
		expect(reg.resolve("You are OpenCode, an interactive CLI coding agent.")).toBeUndefined();
	});
});
