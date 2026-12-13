// Opt-in background disk garbage collector for server-hosted `agy` state.
//
// `AgyHost.close()` intentionally keeps conversation SQLite databases on disk
// for Tier 1A/1B recovery, and omp's managed binary updater retains previous
// 300+ MiB `agy` releases. On long-lived gateways (zproxy), those artifacts
// grow without bound unless pruned.
//
// Disabled by default (`conversationMaxAgeMs <= 0`) so standalone desktop `omp`
// keeps user history intact. Enabled explicitly on `zproxy` servers.

import * as fs from "node:fs/promises";
import * as path from "node:path";

const UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.db$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_PBTXT_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.pbtxt$/i;
const VERSION_DIR_RE = /^[0-9][a-zA-Z0-9._-]*$/;

const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 3600_000;

async function mtimeOrZero(filePath) {
	try {
		return (await fs.stat(filePath)).mtimeMs;
	} catch {
		return 0;
	}
}

async function safeReaddir(dirPath) {
	try {
		return await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		return [];
	}
}

async function removeConversationArtifacts(appDir, id) {
	const store = path.join(appDir, "conversations", `${id}.db`);
	await Promise.all([
		...["", "-wal", "-shm", ".checkpoints"].map((suffix) => fs.rm(`${store}${suffix}`, { force: true }).catch(() => {})),
		fs.rm(path.join(appDir, "brain", id), { recursive: true, force: true }).catch(() => {}),
		fs.rm(path.join(appDir, "annotations", `${id}.pbtxt`), { force: true }).catch(() => {}),
	]);
}

async function pruneOldBinaries(binRoot, cutoffMs, log) {
	let activeVersion = null;
	try {
		const raw = await fs.readFile(path.join(binRoot, "install.json"), "utf8");
		const parsed = JSON.parse(raw);
		if (typeof parsed?.version === "string" && VERSION_DIR_RE.test(parsed.version)) {
			const exeName = process.platform === "win32" ? "agy.exe" : "agy";
			const activeExe = path.join(binRoot, parsed.version, exeName);
			if ((await mtimeOrZero(activeExe)) > 0) {
				activeVersion = parsed.version;
			}
		}
	} catch {
		return 0;
	}
	if (!activeVersion) return 0;

	let removed = 0;
	for (const entry of await safeReaddir(binRoot)) {
		if (!entry.isDirectory() || entry.name === activeVersion || !VERSION_DIR_RE.test(entry.name)) continue;
		const versionDir = path.join(binRoot, entry.name);
		const mtime = await mtimeOrZero(versionDir);
		if (mtime === 0 || mtime > cutoffMs) continue;
		try {
			await fs.rm(versionDir, { recursive: true, force: true });
			removed += 1;
			log?.(`pruned superseded agy binary version ${entry.name}`);
		} catch {
			// Best-effort cleanup.
		}
	}
	return removed;
}

/**
 * Prune expired conversation stores/brain/annotations under `geminiRoot` and
 * superseded `agy` binary versions under sibling `bin/`. Never deletes
 * protected conversations, OAuth tokens, config files, or active binaries.
 */
export async function pruneStaleAgyDisk({
	geminiRoot,
	conversationMaxAgeMs,
	isConversationProtected = () => false,
	now = () => Date.now(),
	log = null,
} = {}) {
	if (!geminiRoot || !Number.isFinite(conversationMaxAgeMs) || conversationMaxAgeMs <= 0) {
		return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
	}
	const cutoffMs = now() - conversationMaxAgeMs;
	let conversationsRemoved = 0;
	let orphansRemoved = 0;

	const accountDirs = await safeReaddir(geminiRoot);
	for (const acct of accountDirs) {
		if (!acct.isDirectory()) continue;
		const appDir = path.join(geminiRoot, acct.name, "antigravity-cli");
		const convDir = path.join(appDir, "conversations");
		const survivingIds = new Set();

		for (const entry of await safeReaddir(convDir)) {
			if (!entry.isFile()) continue;
			const match = UUID_DB_RE.exec(entry.name);
			if (!match) continue;
			const id = match[1];
			if (isConversationProtected(id)) {
				survivingIds.add(id);
				continue;
			}
			const dbPath = path.join(convDir, entry.name);
			const latestMtime = Math.max(
				await mtimeOrZero(dbPath),
				await mtimeOrZero(`${dbPath}-wal`),
				await mtimeOrZero(`${dbPath}.checkpoints`),
			);
			if (latestMtime === 0 || latestMtime > cutoffMs) {
				survivingIds.add(id);
				continue;
			}
			await removeConversationArtifacts(appDir, id);
			conversationsRemoved += 1;
		}

		// Clean up orphan brain/<uuid> directories whose conversation DB is gone.
		const brainDir = path.join(appDir, "brain");
		for (const entry of await safeReaddir(brainDir)) {
			if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
			const id = entry.name;
			if (survivingIds.has(id) || isConversationProtected(id)) continue;
			const target = path.join(brainDir, id);
			const mtime = await mtimeOrZero(target);
			if (mtime === 0 || mtime > cutoffMs) continue;
			await fs.rm(target, { recursive: true, force: true }).catch(() => {});
			orphansRemoved += 1;
		}

		// Clean up orphan annotations/<uuid>.pbtxt files whose conversation DB is gone.
		const annotationsDir = path.join(appDir, "annotations");
		for (const entry of await safeReaddir(annotationsDir)) {
			if (!entry.isFile()) continue;
			const match = UUID_PBTXT_RE.exec(entry.name);
			if (!match) continue;
			const id = match[1];
			if (survivingIds.has(id) || isConversationProtected(id)) continue;
			const target = path.join(annotationsDir, entry.name);
			const mtime = await mtimeOrZero(target);
			if (mtime === 0 || mtime > cutoffMs) continue;
			await fs.rm(target, { force: true }).catch(() => {});
			orphansRemoved += 1;
		}
	}

	const binRoot = path.join(path.dirname(geminiRoot), "bin");
	const binariesRemoved = await pruneOldBinaries(binRoot, cutoffMs, log);

	if (conversationsRemoved > 0 || orphansRemoved > 0 || binariesRemoved > 0) {
		log?.(
			`disk GC pruned conversations=${conversationsRemoved} orphans=${orphansRemoved} oldBinaries=${binariesRemoved}`,
		);
	}
	return { conversationsRemoved, orphansRemoved, binariesRemoved };
}

export function startDiskGcScheduler({
	agyGeminiDir,
	conversationMaxAgeMs = 0,
	isConversationProtected = () => false,
	initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
	intervalMs = DEFAULT_INTERVAL_MS,
	log = null,
} = {}) {
	if (!Number.isFinite(conversationMaxAgeMs) || conversationMaxAgeMs <= 0 || typeof agyGeminiDir !== "function") {
		return {
			runOnce: async () => ({ conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 }),
			stop() {},
		};
	}

	let stopped = false;
	let running = false;
	let initialTimer = null;
	let periodicTimer = null;

	const runOnce = async () => {
		if (stopped || running) return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
		running = true;
		try {
			let geminiRoot;
			try {
				geminiRoot = agyGeminiDir();
			} catch {
				return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
			}
			return await pruneStaleAgyDisk({
				geminiRoot,
				conversationMaxAgeMs,
				isConversationProtected,
				log,
			});
		} catch {
			return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
		} finally {
			running = false;
		}
	};

	initialTimer = setTimeout(() => {
		initialTimer = null;
		if (stopped) return;
		void runOnce();
		periodicTimer = setInterval(() => {
			if (!stopped) void runOnce();
		}, intervalMs);
		periodicTimer.unref?.();
	}, initialDelayMs);
	initialTimer.unref?.();

	return {
		runOnce,
		stop() {
			stopped = true;
			if (initialTimer !== null) {
				clearTimeout(initialTimer);
				initialTimer = null;
			}
			if (periodicTimer !== null) {
				clearInterval(periodicTimer);
				periodicTimer = null;
			}
		},
	};
}
