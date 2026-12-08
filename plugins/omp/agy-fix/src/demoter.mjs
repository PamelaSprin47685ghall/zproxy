// Pure system-prompt demotion state machine — drop-in in-process replacement
// for zproxy's agy-shim (/opt/zproxy/omp/agy-shim/agy-shim.mjs).
//
// Why: omp sends the system prompt in `_meta.antigravity.systemPrompt.append`
// on session/new and session/load; agy forwards that slot to upstream
// systemInstruction, which can trigger infinite 429 RESOURCE_EXHAUSTED loops.
// Demoting it into the first user text block as
// `<developer>\n...\n</developer>\u0000\uFEFF<user text>` on session/new's
// first prompt (and stripping without re-injecting on load/fork/resume) keeps
// the prompt block/message count unchanged while eliminating the 429.

export const SYSTEM_OPEN = "<developer>";
export const SYSTEM_CLOSE = "</developer>";
export const SYSTEM_SEP = "\u0000\uFEFF";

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

/**
 * Strip `_meta.antigravity.systemPrompt.append` without mutating caller inputs.
 * Newly-empty wrapper objects (`systemPrompt`, `antigravity`, `_meta`) are
 * pruned so upstream never sees empty shell keys.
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

export function isDemoterEnabled(env = process.env) {
	if (!env) return true;
	if (env.AGY_SHIM_OFF && String(env.AGY_SHIM_OFF).trim() !== "") return false;
	if (env.AGY_FIX_DEMOTE_SYSTEM === "0" || env.AGY_FIX_DEMOTE_SYSTEM === "false") return false;
	return true;
}

export function createDemoter({ enabled = true, onLog = null } = {}) {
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
			if (stripped.system !== undefined) {
				log(`session/new system stripped (${stripped.system.length} chars)`);
			}
			return stripped;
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
