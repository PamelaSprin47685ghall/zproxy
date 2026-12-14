// Opt-in background disk garbage collector for server-hosted `agy` state.
//
// `AgyHost.close()` intentionally keeps conversation SQLite databases on disk
// for Tier 1A/1B recovery, and omp's managed binary updater retains previous
// 300+ MiB `agy` releases. On long-lived gateways (zproxy), those artifacts
// grow without bound unless pruned by both age and byte budget.
//
// Disabled by default (`conversationMaxAgeMs <= 0` and no disk bounds) so
// standalone desktop `omp` keeps user history intact. Enabled explicitly on
// `zproxy` servers.

import * as fs from "node:fs/promises";
import * as path from "node:path";

const UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.db$/i;
const UUID_SIDECAR_RE =
	/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.db(?:-wal|-shm|\.checkpoints)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_PBTXT_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.pbtxt$/i;
const VERSION_DIR_RE = /^[0-9][a-zA-Z0-9._-]*$/;

const DEFAULT_INITIAL_DELAY_MS = 5_000;
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_SOON_COOLDOWN_MS = 15_000;
const JUNK_GRACE_MS = 5 * 60_000;
const ORPHAN_OVER_BUDGET_GRACE_MS = 10_000;

async function lstatOrNull(filePath) {
	try {
		return await fs.lstat(filePath);
	} catch {
		return null;
	}
}

async function mtimeOrZero(filePath) {
	const st = await lstatOrNull(filePath);
	return st ? st.mtimeMs : 0;
}

async function safeReaddir(dirPath) {
	try {
		return await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		return [];
	}
}

async function measureBytes(targetPath) {
	const rootStat = await lstatOrNull(targetPath);
	if (!rootStat) return 0;
	if (!rootStat.isDirectory()) return rootStat.size || 0;

	let total = 0;
	const stack = [targetPath];
	while (stack.length > 0) {
		const dir = stack.pop();
		for (const entry of await safeReaddir(dir)) {
			const child = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(child);
			} else if (entry.isFile() || entry.isSymbolicLink()) {
				const st = await lstatOrNull(child);
				if (st) total += st.size || 0;
			}
		}
	}
	return total;
}

async function removeConversationArtifacts(appDir, id) {
	const store = path.join(appDir, "conversations", `${id}.db`);
	await Promise.all([
		...["", "-wal", "-shm", ".checkpoints"].map((suffix) => fs.rm(`${store}${suffix}`, { force: true }).catch(() => {})),
		fs.rm(path.join(appDir, "brain", id), { recursive: true, force: true }).catch(() => {}),
		fs.rm(path.join(appDir, "annotations", `${id}.pbtxt`), { force: true }).catch(() => {}),
	]);
}

async function measureConversationBytes(appDir, id) {
	const store = path.join(appDir, "conversations", `${id}.db`);
	const sizes = await Promise.all([
		...["", "-wal", "-shm", ".checkpoints"].map((suffix) => measureBytes(`${store}${suffix}`)),
		measureBytes(path.join(appDir, "brain", id)),
		measureBytes(path.join(appDir, "annotations", `${id}.pbtxt`)),
	]);
	let total = 0;
	for (const size of sizes) total += size;
	return total;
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
 * Prune expired conversation stores/brain/annotations under `geminiRoot`, stale
 * `.tmp` / `log/` / `crashes/` junk, and superseded `agy` binary versions under
 * sibling `bin/`, while enforcing `maxDiskBytes` and `minFreeBytes` via LRU
 * eviction. Never deletes active in-flight conversations, OAuth tokens, config
 * files, or active binaries.
 */
export async function pruneStaleAgyDisk({
	geminiRoot,
	conversationMaxAgeMs = 0,
	maxDiskBytes = Infinity,
	minFreeBytes = 0,
	isConversationActive = () => false,
	isConversationProtected = () => false,
	onEvictConversation = null,
	statfs = fs.statfs,
	now = () => Date.now(),
	log = null,
} = {}) {
	const hasTtl = Number.isFinite(conversationMaxAgeMs) && conversationMaxAgeMs > 0;
	const hasMaxBytes = Number.isFinite(maxDiskBytes) && maxDiskBytes > 0;
	const hasMinFree = Number.isFinite(minFreeBytes) && minFreeBytes > 0;
	if (!geminiRoot || (!hasTtl && !hasMaxBytes && !hasMinFree)) {
		return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
	}

	const nowMs = now();
	const cutoffMs = hasTtl ? nowMs - conversationMaxAgeMs : -Infinity;
	const junkCutoffMs = nowMs - JUNK_GRACE_MS;
	const overBudgetGraceCutoffMs = nowMs - ORPHAN_OVER_BUDGET_GRACE_MS;
	const trackBytes = hasMaxBytes || hasMinFree;

	let conversationsRemoved = 0;
	let orphansRemoved = 0;
	let totalBytes = 0;
	const survivingConversations = [];
	const evictableJunk = [];

	const accountDirs = await safeReaddir(geminiRoot);
	for (const acct of accountDirs) {
		if (!acct.isDirectory()) continue;
		const appDir = path.join(geminiRoot, acct.name, "antigravity-cli");
		const convDir = path.join(appDir, "conversations");
		const existingDbIds = new Set();
		const survivingIds = new Set();

		// Clean stale `.tmp` files directly under antigravity-cli (e.g. interrupted token/summary writes).
		for (const entry of await safeReaddir(appDir)) {
			if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
			const target = path.join(appDir, entry.name);
			const st = await lstatOrNull(target);
			if (!st) continue;
			if (st.mtimeMs > 0 && st.mtimeMs <= junkCutoffMs) {
				await fs.rm(target, { force: true }).catch(() => {});
			} else if (trackBytes) {
				totalBytes += st.size || 0;
			}
		}

		// Clean old ACP logs & crash dumps so they never grow unboundedly.
		for (const sub of ["log", "crashes"]) {
			const subDir = path.join(appDir, sub);
			for (const entry of await safeReaddir(subDir)) {
				const target = path.join(subDir, entry.name);
				const st = await lstatOrNull(target);
				if (!st) continue;
				if (st.mtimeMs > 0 && st.mtimeMs <= junkCutoffMs) {
					await fs.rm(target, { recursive: true, force: true }).catch(() => {});
				} else if (trackBytes) {
					const bytes = entry.isDirectory() ? await measureBytes(target) : st.size || 0;
					totalBytes += bytes;
					if (st.mtimeMs <= overBudgetGraceCutoffMs) {
						evictableJunk.push({ path: target, mtimeMs: st.mtimeMs, bytes, countAsOrphan: false });
					}
				}
			}
		}

		const convEntries = await safeReaddir(convDir);
		for (const entry of convEntries) {
			if (!entry.isFile()) continue;
			const dbMatch = UUID_DB_RE.exec(entry.name);
			if (dbMatch) existingDbIds.add(dbMatch[1]);
		}

		for (const entry of convEntries) {
			if (!entry.isFile()) continue;
			if (entry.name.endsWith(".tmp")) {
				const target = path.join(convDir, entry.name);
				const st = await lstatOrNull(target);
				if (!st) continue;
				if (st.mtimeMs > 0 && st.mtimeMs <= junkCutoffMs) {
					await fs.rm(target, { force: true }).catch(() => {});
				} else if (trackBytes) {
					totalBytes += st.size || 0;
				}
				continue;
			}

			const match = UUID_DB_RE.exec(entry.name);
			if (!match) continue;
			const id = match[1];
			const active = Boolean(isConversationActive(id));
			const isProtected = Boolean(isConversationProtected(id));
			const dbPath = path.join(convDir, entry.name);
			const latestMtime = Math.max(
				await mtimeOrZero(dbPath),
				await mtimeOrZero(`${dbPath}-wal`),
				await mtimeOrZero(`${dbPath}.checkpoints`),
			);

			if (hasTtl && !active && !isProtected && latestMtime > 0 && latestMtime <= cutoffMs) {
				await removeConversationArtifacts(appDir, id);
				conversationsRemoved += 1;
				continue;
			}

			survivingIds.add(id);
			if (trackBytes) {
				const bytes = await measureConversationBytes(appDir, id);
				totalBytes += bytes;
				survivingConversations.push({ appDir, id, latestMtime, bytes, protected: isProtected });
			}
		}

		// Clean orphan WAL/SHM/checkpoint sidecars whose `.db` is gone.
		for (const entry of convEntries) {
			if (!entry.isFile()) continue;
			const sidecar = UUID_SIDECAR_RE.exec(entry.name);
			if (!sidecar) continue;
			const id = sidecar[1];
			if (survivingIds.has(id) || existingDbIds.has(id) || isConversationActive(id) || isConversationProtected(id)) {
				continue;
			}
			const target = path.join(convDir, entry.name);
			const st = await lstatOrNull(target);
			if (!st) continue;
			if (st.mtimeMs > 0 && st.mtimeMs <= junkCutoffMs) {
				await fs.rm(target, { force: true }).catch(() => {});
			} else if (trackBytes) {
				totalBytes += st.size || 0;
				if (st.mtimeMs <= overBudgetGraceCutoffMs) {
					evictableJunk.push({ path: target, mtimeMs: st.mtimeMs, bytes: st.size || 0, countAsOrphan: false });
				}
			}
		}

		// Clean up orphan brain/<uuid> directories whose conversation DB is gone.
		const brainDir = path.join(appDir, "brain");
		for (const entry of await safeReaddir(brainDir)) {
			if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
			const id = entry.name;
			if (survivingIds.has(id) || existingDbIds.has(id) || isConversationActive(id) || isConversationProtected(id)) {
				continue;
			}
			const target = path.join(brainDir, id);
			const mtime = await mtimeOrZero(target);
			if (hasTtl && mtime > 0 && mtime <= cutoffMs) {
				await fs.rm(target, { recursive: true, force: true }).catch(() => {});
				orphansRemoved += 1;
			} else if (trackBytes && mtime > 0) {
				const bytes = await measureBytes(target);
				totalBytes += bytes;
				if (mtime <= overBudgetGraceCutoffMs) {
					evictableJunk.push({ path: target, mtimeMs: mtime, bytes, countAsOrphan: true });
				}
			}
		}

		// Clean up orphan annotations/<uuid>.pbtxt files whose conversation DB is gone.
		const annotationsDir = path.join(appDir, "annotations");
		for (const entry of await safeReaddir(annotationsDir)) {
			if (!entry.isFile()) continue;
			const match = UUID_PBTXT_RE.exec(entry.name);
			if (!match) continue;
			const id = match[1];
			if (survivingIds.has(id) || existingDbIds.has(id) || isConversationActive(id) || isConversationProtected(id)) {
				continue;
			}
			const target = path.join(annotationsDir, entry.name);
			const st = await lstatOrNull(target);
			if (!st) continue;
			if (hasTtl && st.mtimeMs > 0 && st.mtimeMs <= cutoffMs) {
				await fs.rm(target, { force: true }).catch(() => {});
				orphansRemoved += 1;
			} else if (trackBytes && st.mtimeMs > 0) {
				const bytes = st.size || 0;
				totalBytes += bytes;
				if (st.mtimeMs <= overBudgetGraceCutoffMs) {
					evictableJunk.push({ path: target, mtimeMs: st.mtimeMs, bytes, countAsOrphan: true });
				}
			}
		}
	}

	if (trackBytes) {
		let freeBytes = null;
		if (hasMinFree && typeof statfs === "function") {
			try {
				const st = await statfs(geminiRoot);
				const avail = Number(st?.bavail);
				const bsize = Number(st?.bsize);
				if (Number.isFinite(avail) && Number.isFinite(bsize) && avail >= 0 && bsize > 0) {
					freeBytes = avail * bsize;
				}
			} catch {
				freeBytes = null;
			}
		}
		const overMaxBytes = hasMaxBytes ? Math.max(0, totalBytes - maxDiskBytes) : 0;
		const underMinFree = hasMinFree && freeBytes !== null ? Math.max(0, minFreeBytes - freeBytes) : 0;
		let reclaimNeeded = Math.max(overMaxBytes, underMinFree);

		if (reclaimNeeded > 0) {
			evictableJunk.sort((a, b) => a.mtimeMs - b.mtimeMs);
			for (const junk of evictableJunk) {
				if (reclaimNeeded <= 0) break;
				await fs.rm(junk.path, { recursive: true, force: true }).catch(() => {});
				reclaimNeeded -= junk.bytes;
				if (junk.countAsOrphan) orphansRemoved += 1;
			}
		}

		if (reclaimNeeded > 0) {
			survivingConversations.sort(
				(a, b) => Number(a.protected) - Number(b.protected) || a.latestMtime - b.latestMtime,
			);
			for (const conv of survivingConversations) {
				if (reclaimNeeded <= 0) break;
				if (isConversationActive(conv.id)) continue;
				await removeConversationArtifacts(conv.appDir, conv.id);
				try {
					onEvictConversation?.(conv.id);
				} catch {
					// Best-effort tip eviction callback.
				}
				reclaimNeeded -= conv.bytes;
				conversationsRemoved += 1;
			}
		}
	}

	const binRoot = path.join(path.dirname(geminiRoot), "bin");
	const binariesRemoved = hasTtl ? await pruneOldBinaries(binRoot, cutoffMs, log) : 0;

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
	maxDiskBytes = Infinity,
	minFreeBytes = 0,
	isConversationActive = () => false,
	isConversationProtected = () => false,
	onEvictConversation = null,
	initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
	intervalMs = DEFAULT_INTERVAL_MS,
	soonCooldownMs = DEFAULT_SOON_COOLDOWN_MS,
	log = null,
} = {}) {
	const hasTtl = Number.isFinite(conversationMaxAgeMs) && conversationMaxAgeMs > 0;
	const hasMaxBytes = Number.isFinite(maxDiskBytes) && maxDiskBytes > 0;
	const hasMinFree = Number.isFinite(minFreeBytes) && minFreeBytes > 0;
	if ((!hasTtl && !hasMaxBytes && !hasMinFree) || typeof agyGeminiDir !== "function") {
		return {
			runOnce: async () => ({ conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 }),
			scheduleSoon() {},
			stop() {},
		};
	}

	let stopped = false;
	let running = false;
	let lastRunAt = 0;
	let initialTimer = null;
	let periodicTimer = null;
	let soonTimer = null;

	const runOnce = async () => {
		if (stopped || running) return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
		running = true;
		lastRunAt = Date.now();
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
				maxDiskBytes,
				minFreeBytes,
				isConversationActive,
				isConversationProtected,
				onEvictConversation,
				log,
			});
		} catch {
			return { conversationsRemoved: 0, orphansRemoved: 0, binariesRemoved: 0 };
		} finally {
			running = false;
		}
	};

	const scheduleSoon = (delayMs = 5_000) => {
		if (stopped || running || soonTimer !== null) return;
		const elapsed = Date.now() - lastRunAt;
		const waitMs = Math.max(delayMs, elapsed < soonCooldownMs ? soonCooldownMs - elapsed : 0);
		soonTimer = setTimeout(() => {
			soonTimer = null;
			if (!stopped) void runOnce();
		}, waitMs);
		soonTimer.unref?.();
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
		scheduleSoon,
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
			if (soonTimer !== null) {
				clearTimeout(soonTimer);
				soonTimer = null;
			}
		},
	};
}
