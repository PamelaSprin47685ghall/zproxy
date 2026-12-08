/**
 * agy-shim — a drop-in surrogate for the Antigravity CLI (`agy`) that omp
 * launches through PI_AGY_PATH. It spawns the real agy with identical argv and
 * sits inside the newline-delimited ACP JSON-RPC pipe, rewriting exactly one
 * thing: the omp system prompt.
 *
 * Why. omp's antigravity-cli provider ships the system prompt as
 * `_meta.antigravity.systemPrompt.append` at session creation and on every
 * session load; agy forwards that text in the upstream system-instruction slot,
 * and the upstream answers that phrasing with an unexplained 429
 * RESOURCE_EXHAUSTED that agy retries forever — the "no response" the user
 * sees. The fix is a demotion: the system text must travel as user content,
 * not as a system instruction.
 *
 * What the shim does:
 *   1. Every outbound frame — strip `_meta.antigravity.systemPrompt.append`
 *      out of the system slot and remember the text against the request id.
 *      This covers session/new, session/load, session/resume and session/fork,
 *      so the text never reaches the upstream system slot by any path.
 *   2. session/new only — when its response names the new session, arm that
 *      session to receive the text. The first session/prompt for it then
 *      merges the text into the first user text block as
 *      <developer>…</developer>\u0000ÿ<user text>, keeping the prompt
 *      block/message count unchanged. A loaded conversation already carries
 *      that block in its native history, so session/load is stripped but not
 *      re-injected.
 *
 * Everything else passes through byte-identical. JSON-RPC ids are never
 * renumbered, so responses and notifications stream back untouched. A frame
 * that fails to parse is forwarded verbatim — the shim never eats traffic.
 *
 * Configuration (env):
 *   AGY_SHIM_REAL   — path to the real agy binary (auto-resolves when unset).
 *   AGY_SHIM_LOG    — optional file that receives one line per rewrite.
 *   AGY_SHIM_OFF    — when non-empty, pass everything through unmodified.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const OPEN = "<developer>";
const CLOSE = "</developer>";
const SEP = "\u0000\uFEFF";

const disabled = !!process.env.AGY_SHIM_OFF;
const logPath = process.env.AGY_SHIM_LOG;

function log(line) {
	if (!logPath) return;
	try {
		fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* logging is best-effort */
	}
}

/**
 * Resolve the real agy binary. Explicit AGY_SHIM_REAL wins; otherwise pick the
 * newest versioned install under omp's managed bin directory, checking both the
 * ~/.omp root and the XDG data root. A candidate equal to this executable is
 * skipped so the shim can never recurse into itself.
 */
function resolveRealBinary() {
	if (process.env.AGY_SHIM_REAL) return process.env.AGY_SHIM_REAL;
	const home = process.env.HOME ?? "";
	const xdg = process.env.XDG_DATA_HOME;
	const roots = [path.join(home, ".omp")];
	if (xdg) roots.push(path.join(xdg, "omp"));
	const self = process.execPath;
	for (const root of roots) {
		const binDir = path.join(root, "antigravity-cli", "bin");
		let versions;
		try {
			versions = fs
				.readdirSync(binDir, { withFileTypes: true })
				.filter((e) => e.isDirectory() && /^\d+\.\d+\.\d+$/.test(e.name))
				.map((e) => e.name)
				.sort((a, b) => (a < b ? 1 : -1));
		} catch {
			continue;
		}
		for (const version of versions) {
			const candidate = path.join(binDir, version, process.platform === "win32" ? "agy.exe" : "agy");
			if (candidate !== self && fs.existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

const realBinary = resolveRealBinary();
if (!realBinary) {
	process.stderr.write("agy-shim: AGY_SHIM_REAL is not set and no managed agy was found\n");
	process.exit(64);
}

/** Wrap a system-instruction body in <developer> tags. */
function wrapSystem(system) {
	return `${OPEN}\n${system}\n${CLOSE}`;
}

/**
 * Merge the wrapped developer block into the first text block of `prompt`,
 * separated by Unicode NUL + BOM (` ￼`), so the block/message count
 * stays unchanged. Falls back to prepending a text block when `prompt` has no
 * text block.
 */
function injectSystemPrompt(prompt, system) {
	const wrapped = wrapSystem(system);
	const idx = prompt.findIndex(
		(block) =>
			typeof block === "object" &&
			block !== null &&
			block.type === "text" &&
			typeof block.text === "string",
	);
	if (idx === -1) {
		return [{ type: "text", text: wrapped }, ...prompt];
	}
	const block = prompt[idx];
	const next = [...prompt];
	next[idx] = { ...block, text: `${wrapped}${SEP}${block.text}` };
	return next;
}

/**
 * Strip the appended system prompt from an outbound frame's params and return
 * it. Newly-empty wrappers are pruned so the upstream never sees a bare
 * systemPrompt key. Returns undefined when the frame carries none.
 */
function stripSystemPrompt(params) {
	if (!params) return undefined;
	const meta = params._meta;
	if (typeof meta !== "object" || meta === null) return undefined;
	const antigravity = meta.antigravity;
	if (typeof antigravity !== "object" || antigravity === null) return undefined;
	const systemPrompt = antigravity.systemPrompt;
	if (typeof systemPrompt !== "object" || systemPrompt === null) return undefined;
	const append = systemPrompt.append;
	if (typeof append !== "string" || append.length === 0) return undefined;
	delete systemPrompt.append;
	if (Object.keys(systemPrompt).length === 0) delete antigravity.systemPrompt;
	if (Object.keys(antigravity).length === 0) delete meta.antigravity;
	if (Object.keys(meta).length === 0) delete params._meta;
	return append;
}

/**
 * The rewrite state machine:
 *   - pending: requestId -> { system, arm } captured at request time, awaiting
 *     the matching response so a session id can be bound.
 *   - armed:   sessionId -> system text to inject into that session's first
 *     prompt (only sessions created via session/new).
 */
class Demoter {
	pending = new Map();
	armed = new Map();

	outbound(frame) {
		if (disabled) return frame;
		const method = frame.method;
		if (typeof method !== "string") return frame;
		const params = frame.params;
		const system = stripSystemPrompt(params);
		if (system !== undefined && frame.id !== undefined && params) {
			// Only a freshly created session gets the block injected; a loaded
			// conversation already carries it in its native history.
			this.pending.set(frame.id, { system, arm: method === "session/new" });
			log(`${method} id=${String(frame.id)} system stripped (${system.length} chars)`);
		} else if (system !== undefined) {
			log(`${method} system stripped (${system.length} chars, no id)`);
		}
		if (method === "session/close") {
			const sessionId = params?.sessionId;
			if (typeof sessionId === "string") {
				this.armed.delete(sessionId);
			}
		}
		if (method === "session/prompt") {
			const sessionId = params?.sessionId;
			if (typeof sessionId === "string" && this.armed.has(sessionId)) {
				const text = this.armed.get(sessionId);
				this.armed.delete(sessionId);
				const prompt = Array.isArray(params.prompt) ? params.prompt : [];
				params.prompt = injectSystemPrompt(prompt, text);
				log(`session/prompt session=${sessionId} system merged into first user text block`);
			}
		}
		return frame;
	}

	inbound(frame) {
		if (disabled) return;
		const id = frame.id;
		if (id === undefined) return;
		const pending = this.pending.get(id);
		if (!pending) return;
		this.pending.delete(id);
		if (!pending.arm) return; // session/load and friends: stripped only.
		const result = frame.result;
		const sessionId = result?.sessionId;
		if (typeof sessionId === "string") {
			this.armed.set(sessionId, pending.system);
			log(`session/new id=${String(id)} bound to session=${sessionId}`);
		} else {
			log(`session/new id=${String(id)} had no sessionId; system dropped`);
		}
	}
}

/** Pipe one stream of NDJSON through a transform, line by line. */
async function pipeLines(readable, writable, onLine) {
	let buffer = "";
	readable.setEncoding("utf8");
	for await (const chunk of readable) {
		buffer += chunk;
		let index;
		while ((index = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line.trim().length === 0) {
				writable.write("\n");
				continue;
			}
			let out = line;
			try {
				const frame = JSON.parse(line);
				const rewritten = onLine(frame);
				if (rewritten) out = JSON.stringify(rewritten);
			} catch {
				// Not JSON — forward verbatim.
			}
			writable.write(out + "\n");
		}
	}
	if (buffer.length > 0) {
		let out = buffer;
		try {
			const frame = JSON.parse(buffer);
			const rewritten = onLine(frame);
			if (rewritten) out = JSON.stringify(rewritten);
		} catch {
			/* verbatim */
		}
		writable.write(out);
	}
	writable.end();
}

async function main() {
	// agy is launched as `<binary> acp --agent …`; the shim forwards argv untouched.
	const child = spawn(realBinary, process.argv.slice(2), {
		stdio: ["pipe", "pipe", "inherit"],
		env: process.env,
	});
	if (!child.stdin || !child.stdout) {
		process.stderr.write("agy-shim: failed to pipe the real agy\n");
		process.exit(70);
	}

	const demoter = new Demoter();
	const outPump = pipeLines(process.stdin, child.stdin, (frame) => demoter.outbound(frame));
	const inPump = pipeLines(child.stdout, process.stdout, (frame) => {
		demoter.inbound(frame);
		// undefined forwards the original line verbatim.
	});

	child.on("exit", (code, signal) => {
		Promise.allSettled([outPump, inPump]).finally(() => {
			if (signal) process.kill(process.pid, signal);
			else process.exit(code ?? 0);
		});
	});
	child.on("error", (error) => {
		process.stderr.write(`agy-shim: spawn error: ${String(error)}\n`);
		process.exit(70);
	});

	await Promise.allSettled([outPump, inPump]);
}

void main();
