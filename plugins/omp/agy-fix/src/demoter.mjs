// Pure system-prompt demotion & whitelist-only omp-plugin filter — in-process
// replacement for zproxy's agy-shim (/opt/zproxy/omp/agy-shim/agy-shim.mjs).
//
// Policy (fail-closed):
// 1. Always strip `_meta.antigravity.systemPrompt.append` on session/new,
//    session/load, session/resume, and session/fork so upstream never sees
//    systemPrompt over ACP _meta.
// 2. Upstream `agy` actively blocks harness system prompts (including omp's
//    built-in prompt and third-party harnesses such as opencode) even when
//    demoted into user text. Therefore ALL built-in / external harness system
//    prompts are dropped completely (zero bytes, no `<developer>` wrapper).
// 3. ONLY modifications made by `omp` plugins/extensions are preserved and
//    demoted into `<developer>\n...\n</developer>\u0000\uFEFF<user text>` on
//    `session/new`'s first prompt:
//    - Inside an `omp` host (`ExtensionRunner` present): tracked accurately by
//      diffing raw `base` vs plugin-modified `final` in `emitBeforeAgentStart`.
//    - On stateless remote gateways like `zproxy` (no `ExtensionRunner`):
//      non-`omp` harnesses (opencode, claude-code, custom clients, etc.) are
//      dropped unconditionally; `omp` requests have all built-in `omp` sections
//      stripped so only plugin additions remain.

import { createHash } from "node:crypto";

export const SYSTEM_OPEN = "<developer>";
export const SYSTEM_CLOSE = "</developer>";
export const SYSTEM_SEP = "\u0000\uFEFF";

const OMP_BANNER = "You are omp's trusted coding assistant.";
const OMP_CRITICAL_SECTION = "⁂ Critical";
const OMP_PROJECT_OPEN = "<project-context>";
const OMP_PROJECT_CLOSE = "</project-context>";
const OMP_CRITICAL_CLOSE = "</critical>";

const HERDCHESTRA_BLOCK_RE =
	/<!--\s*herdchestra:system-prompt\b[^>]*-->[\s\S]*?<!--\s*\/herdchestra:system-prompt\s*-->/g;

// Exact omp in-band tool prompt rendered by `@oh-my-pi/pi-ai/dialect`
// (`prompt-template.md`). Appended by `agent-loop.ts` (or `xml-bridge.mjs`)
// AFTER `before_agent_start`, so stripping it out before `systemPromptRegistry`
// lookup keeps `byFinalHash` 100% accurate and guarantees XML `<tools>`
// definitions survive even for custom SYSTEM.md / third-party zproxy clients
// whose harness prompts are stripped.
const INBAND_TOOL_PROMPT_HEADER =
	"# Tools\n\nYou may call one or more functions to assist with the user query.\nTool calls are emitted as text using the exact syntax below, not as native provider tool messages.";

export function splitInbandToolPrompt(text) {
	if (typeof text !== "string" || text.length === 0) {
		return { baseSystem: "", inbandTools: undefined };
	}
	const idx = text.lastIndexOf(INBAND_TOOL_PROMPT_HEADER);
	if (idx === -1) {
		return { baseSystem: text, inbandTools: undefined };
	}
	const tail = text.slice(idx);
	if (!tail.includes("<tools>") || !tail.includes("</tools>")) {
		return { baseSystem: text, inbandTools: undefined };
	}
	const before = text.slice(0, idx).trim();
	const inbandTools = tail.trim();
	return { baseSystem: before, inbandTools: inbandTools || undefined };
}

export function extractInbandToolPrompt(text) {
	return splitInbandToolPrompt(text).inbandTools;
}

export function hasInbandToolPrompt(text) {
	return extractInbandToolPrompt(text) !== undefined;
}

// Known omp built-in prelude sections appended by coding-agent after the main
// system prompt and before `<project-context>`.
const OMP_EVAL_PRELUDE_RE =
	/(?:^|\n\n)(?:# Browser user sessions\n[\s\S]*?(?=\n\n(?:When committing, use the eval `commit` namespace|Binary analysis lives in eval's `dsm` namespace|Sharing a database with a child:|<project-context>|$))|When committing, use the eval `commit` namespace[^\n]*(?:\n[^\n]+)*|Binary analysis lives in eval's `dsm` namespace[^\n]*(?:\n[^\n]+)*|Sharing a database with a child:[^\n]*(?:\n[^\n]+)*)/g;

const MAX_TRACKED_PROMPTS = 64;

export function wrapSystemPrompt(system) {
	return `${SYSTEM_OPEN}\n${system}\n${SYSTEM_CLOSE}`;
}

export function systemBlockBytes(system) {
	if (typeof system !== "string" || system.length === 0) return 0;
	return Buffer.byteLength(`${wrapSystemPrompt(system)}${SYSTEM_SEP}`, "utf8") + 2;
}

/**
 * Merge the wrapped `<developer>` block into the first text block of `prompt`,
 * separated by Unicode NUL + BOM (`\u0000\uFEFF`), so the block/message count
 * stays unchanged. Falls back to prepending a text block when `prompt` has no
 * text block. Never mutates `prompt` or its elements in place.
 */
export function injectSystemPrompt(prompt, system) {
	const list = Array.isArray(prompt) ? prompt : [];
	if (typeof system !== "string" || system.length === 0) return list;
	const wrapped = wrapSystemPrompt(system);
	const idx = list.findIndex(
		(block) =>
			typeof block === "object" &&
			block !== null &&
			block.type === "text" &&
			typeof block.text === "string",
	);
	if (idx === -1) {
		return [{ type: "text", text: wrapped }, ...list];
	}
	const block = list[idx];
	const next = list.slice();
	next[idx] = { ...block, text: `${wrapped}${SYSTEM_SEP}${block.text}` };
	return next;
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(text) {
	return createHash("sha256").update(text).digest("hex");
}

function normalizePromptBlocks(systemPrompt) {
	if (Array.isArray(systemPrompt)) {
		return systemPrompt
			.filter((block) => typeof block === "string")
			.map((block) => block.trim())
			.filter((block) => block.length > 0);
	}
	if (typeof systemPrompt === "string") {
		const trimmed = systemPrompt.trim();
		return trimmed ? [trimmed] : [];
	}
	return [];
}

function joinPromptBlocks(blocks) {
	return blocks.join("\n\n").trim();
}

/**
 * Strip `_meta.antigravity.systemPrompt.append` without mutating caller inputs.
 * Newly-empty wrapper objects (`systemPrompt`, `antigravity`, `_meta`) are
 * pruned so upstream never sees empty shell keys, while sibling keys are kept.
 */
export function stripSystemPrompt(params) {
	if (!isPlainObject(params)) return { params, system: undefined };
	const meta = params._meta;
	if (!isPlainObject(meta)) return { params, system: undefined };
	const antigravity = meta.antigravity;
	if (!isPlainObject(antigravity)) return { params, system: undefined };
	const systemPrompt = antigravity.systemPrompt;
	if (!isPlainObject(systemPrompt)) return { params, system: undefined };
	const append = systemPrompt.append;
	if (typeof append !== "string" || append.length === 0) {
		return { params, system: undefined };
	}

	const nextSystemPrompt = { ...systemPrompt };
	delete nextSystemPrompt.append;

	const nextAntigravity = { ...antigravity };
	if (Object.keys(nextSystemPrompt).length === 0) {
		delete nextAntigravity.systemPrompt;
	} else {
		nextAntigravity.systemPrompt = nextSystemPrompt;
	}

	const nextMeta = { ...meta };
	if (Object.keys(nextAntigravity).length === 0) {
		delete nextMeta.antigravity;
	} else {
		nextMeta.antigravity = nextAntigravity;
	}

	const nextParams = { ...params };
	if (Object.keys(nextMeta).length === 0) {
		delete nextParams._meta;
	} else {
		nextParams._meta = nextMeta;
	}

	return { params: nextParams, system: append };
}

/**
 * Strip omp's built-in system prompt sections from a flattened string and
 * return ONLY omp plugin additions, or `undefined` if none exist.
 *
 * Fail-closed for third-party harnesses (opencode, claude-code, codex, etc.):
 * - If the text contains omp's built-in banner, remove all omp built-in blocks
 *   and return only the remaining plugin prefix/suffix.
 * - Otherwise, unless an explicit `herdchestra:system-prompt` block is present
 *   (e.g. an omp client using a custom SYSTEM.md over zproxy), drop the entire
 *   system prompt and return `undefined`.
 */
export function extractOmpPluginSystemPrompt(text) {
	if (typeof text !== "string") return undefined;
	const trimmed = text.trim();
	if (!trimmed) return undefined;

	const { baseSystem, inbandTools } = splitInbandToolPrompt(trimmed);
	const strippedBase = extractOmpPluginBaseSystemPrompt(baseSystem);
	const combined = [strippedBase, inbandTools].filter(Boolean).join("\n\n").trim();
	return combined || undefined;
}

function extractOmpPluginBaseSystemPrompt(text) {
	if (typeof text !== "string") return undefined;
	const trimmed = text.trim();
	if (!trimmed) return undefined;

	const bannerIdx = trimmed.indexOf(OMP_BANNER);
	if (bannerIdx === -1) {
		// Not a standard omp prompt (e.g. opencode / claude-code / other harness).
		// Drop unconditionally unless explicit omp herdchestra plugin markers exist.
		const herdMatches = trimmed.match(HERDCHESTRA_BLOCK_RE);
		if (!herdMatches || herdMatches.length === 0) return undefined;
		const kept = herdMatches.map((m) => m.trim()).filter(Boolean).join("\n\n");
		return kept || undefined;
	}

	const prefix = trimmed.slice(0, bannerIdx).trim();
	let rest = trimmed.slice(bannerIdx);

	// 1. Remove omp main prompt body (`You are omp's trusted coding assistant.`
	// through its terminal `⁂ Critical\n<critical>...</critical>` section).
	// Note: omp's tool declarations and Tool Policy contain earlier `<critical>`
	// tags, so anchor on `⁂ Critical` (before `<project-context>` if present)
	// rather than the first `</critical>`.
	const projBeforeMain = rest.indexOf(OMP_PROJECT_OPEN);
	const mainSearchEnd = projBeforeMain !== -1 ? projBeforeMain : rest.length;
	const critSecIdx = rest.indexOf(OMP_CRITICAL_SECTION);
	let mainEndIdx = -1;
	if (critSecIdx !== -1 && critSecIdx < mainSearchEnd) {
		const closeIdx = rest.indexOf(OMP_CRITICAL_CLOSE, critSecIdx + OMP_CRITICAL_SECTION.length);
		if (closeIdx !== -1 && closeIdx < mainSearchEnd) {
			mainEndIdx = closeIdx + OMP_CRITICAL_CLOSE.length;
		}
	}
	if (mainEndIdx === -1) {
		const lastCloseBeforeProj = rest.lastIndexOf(OMP_CRITICAL_CLOSE, mainSearchEnd);
		if (lastCloseBeforeProj !== -1 && lastCloseBeforeProj < mainSearchEnd) {
			mainEndIdx = lastCloseBeforeProj + OMP_CRITICAL_CLOSE.length;
		} else if (projBeforeMain !== -1) {
			mainEndIdx = projBeforeMain;
		}
	}
	if (mainEndIdx === -1) {
		// Fail closed: never leak a truncated omp system prompt to agy.
		return prefix || undefined;
	}
	rest = rest.slice(mainEndIdx);

	// 2. Remove known omp eval/browser/commit/dsm prelude sections BEFORE removing
	// `<project-context>` so the `<project-context>` boundary remains visible.
	rest = rest.replace(OMP_EVAL_PRELUDE_RE, "\n\n");

	// 3. Remove omp `<project-context>...</project-context>` and its immediately
	// following `<critical>...</critical>` footer (without touching any later
	// plugin section that might contain its own `<critical>` tag).
	const projOpenIdx = rest.indexOf(OMP_PROJECT_OPEN);
	if (projOpenIdx !== -1) {
		const beforeProj = rest.slice(0, projOpenIdx);
		const projCloseIdx = rest.indexOf(OMP_PROJECT_CLOSE, projOpenIdx + OMP_PROJECT_OPEN.length);
		if (projCloseIdx === -1) {
			rest = beforeProj;
		} else {
			let afterProj = rest.slice(projCloseIdx + OMP_PROJECT_CLOSE.length);
			const tailCriticalMatch = afterProj.match(/^\s*<critical>[\s\S]*?<\/critical>/);
			if (tailCriticalMatch) {
				afterProj = afterProj.slice(tailCriticalMatch[0].length);
			}
			rest = `${beforeProj}\n\n${afterProj}`;
		}
	}

	// Collapse whitespace and collect surviving plugin additions.
	const suffix = rest.replace(/\n{3,}/g, "\n\n").trim();
	const parts = [prefix, suffix].filter(Boolean);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

// Backwards-compatible export alias.
export const stripOmpSystemPrompt = extractOmpPluginSystemPrompt;

function stripSubstrings(candidate, baseBlocks) {
	let remaining = candidate;
	let matchedAny = false;
	for (const base of baseBlocks) {
		if (!base) continue;
		const idx = remaining.indexOf(base);
		if (idx !== -1) {
			matchedAny = true;
			remaining = `${remaining.slice(0, idx)}\n\n${remaining.slice(idx + base.length)}`;
		}
	}
	return { matchedAny, remaining: remaining.replace(/\n{3,}/g, "\n\n").trim() };
}

function extractAddedLines(baseText, finalText) {
	const baseCounts = new Map();
	for (const line of baseText.split("\n")) {
		const key = line.trim();
		if (!key) continue;
		baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
	}
	const added = [];
	for (const line of finalText.split("\n")) {
		const key = line.trim();
		if (!key) continue;
		const count = baseCounts.get(key) ?? 0;
		if (count > 0) {
			baseCounts.set(key, count - 1);
		} else {
			added.push(line);
		}
	}
	return added.join("\n").trim();
}

/**
 * Compute ONLY the plugin-authored additions/modifications between omp's raw
 * `baseBlocks` and the post-`before_agent_start` `finalBlocks`.
 * Returns `""` when no plugin modified the system prompt.
 */
export function extractSystemPromptDelta(baseBlocks, finalBlocks) {
	const base = normalizePromptBlocks(baseBlocks);
	const final = normalizePromptBlocks(finalBlocks);
	if (final.length === 0) return "";

	const baseJoined = joinPromptBlocks(base);
	const finalJoined = joinPromptBlocks(final);
	if (finalJoined === baseJoined) return "";
	if (base.length === 0) return finalJoined;

	// Build multiset of unmodified base blocks so unchanged omp blocks drop out cleanly.
	const baseSet = new Map();
	for (const block of base) {
		baseSet.set(block, (baseSet.get(block) ?? 0) + 1);
	}

	const unmatchedFinal = [];
	for (const block of final) {
		const count = baseSet.get(block) ?? 0;
		if (count > 0) {
			baseSet.set(block, count - 1);
		} else {
			unmatchedFinal.push(block);
		}
	}
	if (unmatchedFinal.length === 0) return "";

	const unmatchedBase = [];
	for (const [block, count] of baseSet.entries()) {
		for (let i = 0; i < count; i += 1) unmatchedBase.push(block);
	}

	const kept = [];
	for (const block of unmatchedFinal) {
		// Case A: plugin concatenated an entire base block with prefix/suffix.
		const sub = stripSubstrings(block, base);
		if (sub.matchedAny) {
			if (sub.remaining) kept.push(sub.remaining);
			continue;
		}
		// Case B: plugin edited an existing omp block in-place (inserted/changed lines).
		if (unmatchedBase.length > 0 && block.includes(OMP_BANNER)) {
			const lineDelta = extractAddedLines(unmatchedBase.join("\n\n"), block);
			if (lineDelta) kept.push(lineDelta);
			continue;
		}
		// Case C: pure plugin-authored block (e.g. Herdchestra system prompt prepended as block 0).
		if (block.includes(OMP_BANNER)) {
			const clean = extractOmpPluginSystemPrompt(block);
			if (clean) kept.push(clean);
		} else {
			kept.push(block);
		}
	}

	return kept.join("\n\n").trim();
}

/**
 * Tracks exact `(base -> final)` system-prompt transitions observed in omp's
 * `ExtensionRunner.emitBeforeAgentStart` so `agy-fix` knows with 100% precision
 * which bytes came from `omp` plugins vs `omp` itself (and traces inherited
 * child sub-sessions back to the parent's raw omp base).
 */
export function createSystemPromptRegistry() {
	// hash(joined final) -> { delta: string, rootBase: string[] }
	const byFinalHash = new Map();

	function remember(finalKey, entry) {
		if (byFinalHash.has(finalKey)) byFinalHash.delete(finalKey);
		byFinalHash.set(finalKey, entry);
		while (byFinalHash.size > MAX_TRACKED_PROMPTS) {
			const oldest = byFinalHash.keys().next().value;
			byFinalHash.delete(oldest);
		}
	}

	return {
		record(baseBlocks, finalBlocks) {
			const base = normalizePromptBlocks(baseBlocks);
			const final = normalizePromptBlocks(finalBlocks ?? base);
			const baseKey = sha256(joinPromptBlocks(base));
			const finalKey = sha256(joinPromptBlocks(final));

			// If an async sub-session cloned its parent's already-plugin-modified
			// systemPrompt as its own `base`, trace back to the parent's original
			// raw omp base so plugin modifications survive unchanged.
			const inherited = byFinalHash.get(baseKey);
			const rootBase = inherited ? inherited.rootBase : base;
			const delta = extractSystemPromptDelta(rootBase, final);

			remember(finalKey, { delta, rootBase });
			return delta;
		},

		resolve(systemText, { onlyOmpPlugin = true } = {}) {
			if (typeof systemText !== "string") return undefined;
			const trimmed = systemText.trim();
			if (!trimmed) return undefined;
			if (!onlyOmpPlugin) return systemText;

			const { baseSystem, inbandTools } = splitInbandToolPrompt(trimmed);

			let pluginDelta;
			if (baseSystem) {
				const entry = byFinalHash.get(sha256(baseSystem));
				if (entry) {
					pluginDelta = entry.delta ? entry.delta : undefined;
				} else {
					pluginDelta = extractOmpPluginBaseSystemPrompt(baseSystem);
				}
			}

			const parts = [pluginDelta, inbandTools].filter(Boolean);
			return parts.length > 0 ? parts.join("\n\n") : undefined;
		},

		clear() {
			byFinalHash.clear();
		},
	};
}

export function isDemoterEnabled(env = process.env) {
	if (!env) return true;
	if (env.AGY_SHIM_OFF && String(env.AGY_SHIM_OFF).trim() !== "") return false;
	if (env.AGY_FIX_DEMOTE_SYSTEM === "0" || env.AGY_FIX_DEMOTE_SYSTEM === "false") return false;
	return true;
}

export function shouldFilterToOmpPluginOnly(env = process.env) {
	if (!env) return true;
	const keep = env.AGY_FIX_KEEP_SYSTEM ?? env.AGY_FIX_KEEP_OMP_SYSTEM;
	if (keep === "1" || keep === "true") return false;
	return true;
}

// Backwards-compatible export alias.
export const shouldStripOmpSystemPrompt = shouldFilterToOmpPluginOnly;

export function createDemoter({ enabled = true, filterSystem = null, onLog = null } = {}) {
	const armed = new Map();

	const log = (message) => {
		if (typeof onLog === "function") {
			try {
				onLog(message);
			} catch {
				// Logging is best-effort.
			}
		}
	};

	return {
		enabled: Boolean(enabled),

		beforeNewSession(params) {
			if (!enabled) return { params, system: undefined };
			const stripped = stripSystemPrompt(params);
			if (stripped.system === undefined) return stripped;
			const filtered =
				typeof filterSystem === "function" ? filterSystem(stripped.system) : stripped.system;
			const finalSystem =
				typeof filtered === "string" && filtered.trim().length > 0 ? filtered : undefined;
			if (finalSystem !== undefined) {
				log(
					`session/new system stripped (${stripped.system.length} -> ${finalSystem.length} plugin chars)`,
				);
			} else {
				log(`session/new system dropped (${stripped.system.length} chars, no omp plugin delta)`);
			}
			return { params: stripped.params, system: finalSystem };
		},

		afterNewSession(sessionId, system) {
			if (!enabled || typeof sessionId !== "string" || !sessionId) return;
			if (typeof system === "string" && system.length > 0) {
				armed.set(sessionId, system);
				log(`session/new armed session=${sessionId}`);
			}
		},

		beforeExistingSession(method, params) {
			if (!enabled) return params;
			const stripped = stripSystemPrompt(params);
			if (stripped.system !== undefined) {
				log(`${method} system stripped (${stripped.system.length} chars)`);
			}
			return stripped.params;
		},

		filterRawSystem(rawSystem) {
			if (!enabled || typeof rawSystem !== "string" || rawSystem.length === 0) return undefined;
			const filtered = typeof filterSystem === "function" ? filterSystem(rawSystem) : rawSystem;
			return typeof filtered === "string" && filtered.trim().length > 0 ? filtered : undefined;
		},

		peekArmedBytes(sessionId) {
			if (!enabled || typeof sessionId !== "string") return 0;
			const system = armed.get(sessionId);
			return system ? systemBlockBytes(system) : 0;
		},

		consumeSystem(sessionId) {
			if (!enabled || typeof sessionId !== "string") return null;
			const system = armed.get(sessionId);
			if (system === undefined) return null;
			armed.delete(sessionId);
			log(`session/prompt merged demoted <developer> system for session=${sessionId}`);
			return system;
		},

		onCloseSession(sessionId) {
			if (typeof sessionId === "string") armed.delete(sessionId);
		},

		clear() {
			armed.clear();
		},

		armedCount() {
			return armed.size;
		},
	};
}
