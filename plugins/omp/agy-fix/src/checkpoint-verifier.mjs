// Read-only SQLite checkpoint verification, active gemini-dir resolution,
// XML dialect environment flag evaluation, and replay error classification.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ForkFallbackError, RestoreFallbackError } from "./ingest.mjs";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const REMOTE_REFRESH_SENTINEL = "remote-oauth-refresh";
const TOKEN_REL_PATH = path.join("antigravity-cli", "antigravity-oauth-token");
const FINGERPRINT_PREFIX = "v2:";

export function isXmlDialectDefaultEnabled(env = process.env) {
	if (!env) return true;
	const flag = env.AGY_FIX_XML_DIALECT;
	if (typeof flag === "string") {
		const norm = flag.trim().toLowerCase();
		if (norm === "0" || norm === "false" || norm === "off" || norm === "native") return false;
	}
	const piDialect = env.PI_DIALECT;
	if (typeof piDialect === "string") {
		const norm = piDialect.trim().toLowerCase();
		if (norm !== "" && norm !== "auto") return false;
	}
	return true;
}

function sha256Json(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function findLastAgyConversationId(messages) {
	if (!Array.isArray(messages)) return null;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i];
		if (m?.role === "assistant" && m.providerPayload?.type === "antigravityCli") {
			const id = m.providerPayload.conversationId;
			if (typeof id === "string" && id) return id;
		}
	}
	return null;
}

export function createGeminiDirResolver({ agyGeminiDir, conversationStorePath }) {
	const byVersion = new Map();
	const byConversation = new Map();

	function listAccountDirs() {
		let root;
		try {
			root = agyGeminiDir();
		} catch {
			return [];
		}
		try {
			return fs
				.readdirSync(root, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => path.join(root, entry.name));
		} catch {
			return [];
		}
	}

	function tokenMatchesVersion(dir, credentialVersion) {
		const file = path.join(dir, TOKEN_REL_PATH);
		let raw;
		try {
			raw = fs.readFileSync(file, "utf8");
		} catch {
			return false;
		}
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return false;
		}
		const token = parsed?.token;
		if (!token || typeof token !== "object") return false;
		if (typeof token.refresh_token === "string" && token.refresh_token.length > 0) {
			if (sha256Json([token.refresh_token]) === credentialVersion) return true;
		}
		if (typeof token.access_token === "string" && typeof token.expiry === "string") {
			const expires = Date.parse(token.expiry);
			if (Number.isFinite(expires)) {
				if (sha256Json([REMOTE_REFRESH_SENTINEL, token.access_token, expires]) === credentialVersion) {
					return true;
				}
			}
		}
		return false;
	}

	return function resolveActiveGeminiDir(credentialVersion, hintConversationId) {
		if (typeof credentialVersion === "string" && credentialVersion) {
			const cached = byVersion.get(credentialVersion);
			if (cached && tokenMatchesVersion(cached, credentialVersion)) return cached;
			const dirs = listAccountDirs();
			for (const dir of dirs) {
				if (tokenMatchesVersion(dir, credentialVersion)) {
					byVersion.set(credentialVersion, dir);
					return dir;
				}
			}
		}

		if (typeof hintConversationId === "string" && hintConversationId) {
			const cached = byConversation.get(hintConversationId);
			if (cached) {
				try {
					if (fs.existsSync(conversationStorePath(cached, hintConversationId))) return cached;
				} catch {
					// Ignore invalid id.
				}
			}
			for (const dir of listAccountDirs()) {
				try {
					if (fs.existsSync(conversationStorePath(dir, hintConversationId))) {
						byConversation.set(hintConversationId, dir);
						return dir;
					}
				} catch {
					// Ignore invalid id.
				}
			}
		}

		const dirs = listAccountDirs();
		if (dirs.length === 1) return dirs[0];
		let newestDir = null;
		let newestMtime = -1;
		for (const dir of dirs) {
			try {
				const st = fs.statSync(path.join(dir, TOKEN_REL_PATH));
				if (st.mtimeMs > newestMtime) {
					newestMtime = st.mtimeMs;
					newestDir = dir;
				}
			} catch {
				// Ignore dirs without staged token.
			}
		}
		return newestDir;
	};
}

function isSqliteFile(filePath) {
	let fd;
	try {
		fd = fs.openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(SQLITE_MAGIC.length);
		const read = fs.readSync(fd, buf, 0, SQLITE_MAGIC.length, 0);
		return read === SQLITE_MAGIC.length && buf.equals(SQLITE_MAGIC);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close failure.
			}
		}
	}
}

function readNextIndex(db, table) {
	const row = db.query(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`).get();
	return row?.next ?? 0;
}

function computeSqlitePrefixFingerprint(db, checkpoint) {
	const hash = createHash("sha256");
	const tables = [
		["steps", checkpoint.steps],
		["parent_references", checkpoint.steps],
		["gen_metadata", checkpoint.generations],
		["executor_metadata", checkpoint.executions],
	];
	for (const [table, end] of tables) {
		hash.update(table);
		const columns = table === "gen_metadata" ? "idx" : "*";
		for (const row of db.query(`SELECT ${columns} FROM ${table} WHERE idx < ? ORDER BY idx`).iterate(end)) {
			for (const key of Object.keys(row).sort()) {
				hash.update(JSON.stringify(key));
				const value = row[key];
				if (value instanceof Uint8Array) {
					hash.update(`blob:${value.byteLength}:`);
					hash.update(value);
				} else {
					const text = value === null ? "null" : String(value);
					hash.update(`${typeof value}:${text.length}:${text}`);
				}
			}
			hash.update("\n");
		}
	}
	return FINGERPRINT_PREFIX + hash.digest("hex");
}

function verifySqliteCheckpoint(store, conversationId, checkpoint, recordedFingerprint) {
	let db;
	try {
		db = new Database(store, { readonly: true, create: false });
		const rows = db.query("SELECT cascade_id FROM trajectory_meta").all();
		if (rows.length !== 1 || rows[0]?.cascade_id !== conversationId) return false;
		if (
			checkpoint.steps > readNextIndex(db, "steps") ||
			checkpoint.generations > readNextIndex(db, "gen_metadata") ||
			checkpoint.executions > readNextIndex(db, "executor_metadata")
		) {
			return false;
		}
		return computeSqlitePrefixFingerprint(db, checkpoint) === recordedFingerprint;
	} catch {
		return false;
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close error.
		}
	}
}

/**
 * Check read-only whether omp's native `.checkpoints` sidecar holds a valid
 * record for `(conversationId, checkpoint, digest)` AND, when the store is a
 * real SQLite database, verify that `prefixFingerprint(db, checkpoint)` still matches.
 */
export function hasNativeCheckpoint(conversationStorePath, geminiDir, conversationId, checkpoint, digest) {
	if (!geminiDir || !conversationId || !checkpoint || !digest) return false;
	let store;
	try {
		store = conversationStorePath(geminiDir, conversationId);
	} catch {
		return false;
	}
	if (!fs.existsSync(store)) return false;
	let raw;
	try {
		raw = fs.readFileSync(`${store}.checkpoints`, "utf8");
	} catch {
		return false;
	}
	let matchedFingerprint = null;
	const lines = raw.split("\n");
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		const line = lines[i];
		if (!line) continue;
		try {
			const rec = JSON.parse(line);
			if (
				rec?.digest === digest &&
				typeof rec?.fingerprint === "string" &&
				rec.fingerprint.startsWith(FINGERPRINT_PREFIX) &&
				rec?.checkpoint?.steps === checkpoint.steps &&
				rec?.checkpoint?.generations === checkpoint.generations &&
				rec?.checkpoint?.executions === checkpoint.executions &&
				rec.checkpoint.steps > 0 &&
				rec.checkpoint.generations > 0 &&
				rec.checkpoint.executions > 0
			) {
				matchedFingerprint = rec.fingerprint;
				break;
			}
		} catch {
			// Skip incomplete lines.
		}
	}
	if (!matchedFingerprint) return false;
	if (!isSqliteFile(store)) return true;
	return verifySqliteCheckpoint(store, conversationId, checkpoint, matchedFingerprint);
}

export function findValidNativeRestore(
	fullMessages,
	{ geminiDir, conversationStorePath, transcriptDigest, retiredConversationIds },
) {
	for (let index = fullMessages.length - 1; index >= 0; index -= 1) {
		const message = fullMessages[index];
		if (message?.role !== "assistant") continue;
		const payload = message.providerPayload;
		if (payload?.type !== "antigravityCli" || !payload.checkpoint) continue;
		if (retiredConversationIds?.has(payload.conversationId)) continue;
		if (transcriptDigest(fullMessages.slice(0, index + 1)) !== payload.digest) continue;
		if (
			!hasNativeCheckpoint(
				conversationStorePath,
				geminiDir,
				payload.conversationId,
				payload.checkpoint,
				payload.digest,
			)
		) {
			continue;
		}
		return {
			anchorIndex: index,
			conversationId: payload.conversationId,
			digest: payload.digest,
			checkpoint: payload.checkpoint,
			replay: fullMessages.slice(index + 1),
		};
	}
	return null;
}

export function isFallbackableReplayError(error) {
	if (!error) return false;
	if (
		error instanceof ForkFallbackError ||
		error instanceof RestoreFallbackError ||
		error?.cause instanceof ForkFallbackError ||
		error?.cause instanceof RestoreFallbackError
	) {
		return true;
	}
	const message = typeof error?.message === "string" ? error.message : String(error);
	return (
		/above the \d+-byte limit/i.test(message) ||
		/conversation replay is \d+ bytes/i.test(message) ||
		/Official ACP session\/fork failed/i.test(message) ||
		/Tier 1A restore silently degraded/i.test(message) ||
		/Refused to send unexpanded agy-fix sentinel prompt/i.test(message) ||
		/Antigravity CLI checkpoint/i.test(message)
	);
}
