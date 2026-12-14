// Verified Antigravity CLI (`agy`) compaction limit table + read-only SQLite
// inspector for live `gen_metadata` limits and `step_type = 23` checkpoints.
//
// Policy:
// - NEVER modify official `agy` binary behavior, flags, or experiment env vars.
// - NEVER fabricate "conservative" guesses for models whose exact `agy`
//   `max_token_limit` is not proven. Static entries below are strictly verified
//   from `agy 1.5.30` embedded `model_profiles` / `NewLegacyStaticCatalog` and
//   real `gen_metadata` records; all other models (and any upstream changes)
//   are discovered live on Turn 1 directly from `agy`'s own `gen_metadata`.

import { Database } from "bun:sqlite";
import * as fs from "node:fs";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

// CORTEX_STEP_TYPE_CHECKPOINT (0x17 = 23) verified in agy 1.5.30 StepToChatMessages
// and 22 real compacted conversation DBs.
export const AGY_CHECKPOINT_STEP_TYPE = 23;

/**
 * Safety headroom subtracted from agy's `max_token_limit` when projecting into
 * `omp`'s `compaction.modelThresholds` base. Matches agy's own single-turn
 * reserve (`0x9c40` = 40,000 in `ClampCheckpointConfigForModelInfo`) so `omp`
 * compacts before a single large tool output or post-`/shake` `chars/4`
 * estimate can cross agy's hard `max_token_limit` ceiling.
 */
export const AGY_COMPACTION_SAFETY_MARGIN_TOKENS = 40_000;

export function toOmpCompactionBase(agyLimit) {
	if (!Number.isSafeInteger(agyLimit) || agyLimit <= 0) return undefined;
	return Math.max(64_000, agyLimit - AGY_COMPACTION_SAFETY_MARGIN_TOKENS);
}

// Verified exact `max_token_limit` values from `agy 1.5.30` `model_profiles` +
// `models` aliases + `base.checkpoint-variant = "claude-1m_840k"` + live DBs.
// Models without a verified static mapping (e.g. gemini-4-argon, gemini-3.8-flash,
// gpt-oss-120b-medium) are deliberately omitted and learned live on Turn 1.
const VERIFIED_ANTIGRAVITY_LIMITS = Object.freeze({
	"gemini-4-neon": 512_000,
	"gemini-4-neon-low": 512_000,
	"gemini-4-neon-medium": 512_000,
	"gemini-4-neon-high": 512_000,
	"gemini-4-neon-xhigh": 512_000,
	"gemini-4-hydrogen": 512_000,
	"gemini-4-hydrogen-low": 512_000,
	"gemini-4-hydrogen-medium": 512_000,
	"gemini-4-hydrogen-high": 512_000,
	"gemini-4-hydrogen-xhigh": 512_000,
	"gemini-4-carbon": 512_000,
	"gemini-4-carbon-low": 512_000,
	"gemini-4-carbon-medium": 512_000,
	"gemini-4-carbon-high": 512_000,
	"claude-opus-5-5": 840_000,
	"claude-opus-5-5-low": 840_000,
	"claude-opus-5-5-medium": 840_000,
	"claude-opus-5-5-high": 840_000,
	"claude-sonnet-5-5": 840_000,
	"claude-sonnet-5-5-low": 840_000,
	"claude-sonnet-5-5-medium": 840_000,
	"claude-sonnet-5-5-high": 840_000,
});

export function isAgyModel(model) {
	return model?.api === "antigravity-acp";
}

export function getVerifiedAgyCompactionLimit(modelId) {
	if (typeof modelId !== "string" || !modelId) return undefined;
	const normalized = modelId.trim().toLowerCase();
	return Object.hasOwn(VERIFIED_ANTIGRAVITY_LIMITS, normalized)
		? VERIFIED_ANTIGRAVITY_LIMITS[normalized]
		: undefined;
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

function readVarint(buf, offset) {
	let result = 0;
	let shift = 0;
	let pos = offset;
	while (pos < buf.length && shift <= 49) {
		const byte = buf[pos];
		pos += 1;
		result += (byte & 0x7f) * 2 ** shift;
		if ((byte & 0x80) === 0) return { value: result, next: pos };
		shift += 7;
	}
	while (pos < buf.length && (buf[pos] & 0x80) !== 0) pos += 1;
	if (pos < buf.length) pos += 1;
	return { value: Number.NaN, next: pos };
}

function parseProtoFields(buf) {
	const fields = [];
	if (!(buf instanceof Uint8Array) || buf.length === 0) return fields;
	let pos = 0;
	const end = buf.length;
	while (pos < end) {
		const tag = readVarint(buf, pos);
		if (!Number.isFinite(tag.value) || tag.next > end) break;
		pos = tag.next;
		const fieldNumber = Math.floor(tag.value / 8);
		const wireType = tag.value & 7;
		if (wireType === 0) {
			const v = readVarint(buf, pos);
			pos = v.next;
			fields.push({ fieldNumber, wireType, value: v.value });
		} else if (wireType === 1) {
			if (pos + 8 > end) break;
			fields.push({ fieldNumber, wireType, value: buf.subarray(pos, pos + 8) });
			pos += 8;
		} else if (wireType === 2) {
			const len = readVarint(buf, pos);
			if (!Number.isSafeInteger(len.value) || len.value < 0 || len.next + len.value > end) break;
			pos = len.next;
			fields.push({ fieldNumber, wireType, value: buf.subarray(pos, pos + len.value) });
			pos += len.value;
		} else if (wireType === 5) {
			if (pos + 4 > end) break;
			fields.push({ fieldNumber, wireType, value: buf.subarray(pos, pos + 4) });
			pos += 4;
		} else {
			break;
		}
	}
	return fields;
}

function findFirstProtoField(fields, fieldNumber, wireType) {
	for (const f of fields) {
		if (f.fieldNumber === fieldNumber && f.wireType === wireType) return f.value;
	}
	return undefined;
}

export function parseGenMetadataCheckpointLimits(data) {
	if (!(data instanceof Uint8Array) || data.length === 0) return null;
	const top = parseProtoFields(data);
	const f1 = findFirstProtoField(top, 1, 2);
	if (!f1) return null;
	const m1 = parseProtoFields(f1);
	const f9 = findFirstProtoField(m1, 9, 2);
	if (!f9) return null;
	const m9 = parseProtoFields(f9);
	const f10 = findFirstProtoField(m9, 10, 2);
	if (!f10) return null;
	const m10 = parseProtoFields(f10);
	const rawLimit = findFirstProtoField(m10, 4, 0);
	const rawUsed = findFirstProtoField(m10, 1, 0);
	const maxTokenLimit =
		typeof rawLimit === "number" && Number.isSafeInteger(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
	const usedTokens =
		typeof rawUsed === "number" && Number.isSafeInteger(rawUsed) && rawUsed >= 0 ? rawUsed : undefined;
	if (maxTokenLimit === undefined && usedTokens === undefined) return null;
	return { maxTokenLimit, usedTokens };
}

export function readAgyConversationState(storePath) {
	if (typeof storePath !== "string" || !storePath) return null;
	if (!isSqliteFile(storePath)) return null;
	let db;
	try {
		db = new Database(storePath, { readonly: true, create: false });
		const stepRow = db.query("SELECT max(idx) AS maxStepIdx FROM steps").get();
		const ckptRow = db
			.query("SELECT max(idx) AS maxCkptIdx FROM steps WHERE step_type = ?")
			.get(AGY_CHECKPOINT_STEP_TYPE);
		const genRow = db.query("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1").get();
		const limits = genRow?.data instanceof Uint8Array ? parseGenMetadataCheckpointLimits(genRow.data) : null;
		return {
			maxStepIdx: typeof stepRow?.maxStepIdx === "number" ? stepRow.maxStepIdx : -1,
			maxCheckpointStepIdx: typeof ckptRow?.maxCkptIdx === "number" ? ckptRow.maxCkptIdx : null,
			maxTokenLimit: limits?.maxTokenLimit,
			usedTokens: limits?.usedTokens,
		};
	} catch {
		return null;
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close error.
		}
	}
}

function selectorMatchesWildcard(selector, configured) {
	if (!configured || typeof configured !== "object") return false;
	if (Object.hasOwn(configured, selector)) return true;
	for (const key of Object.keys(configured)) {
		if (key.endsWith("*") && selector.startsWith(key.slice(0, -1))) {
			return true;
		}
	}
	return false;
}

export function createAgyCompactionLimitTracker() {
	const liveLimits = new Map();
	let version = 0;

	const staticEntries = Object.entries(VERIFIED_ANTIGRAVITY_LIMITS).map(([modelId, limit]) => [
		`antigravity-cli/${modelId}`,
		limit,
	]);

	let lastConfigured = undefined;
	let lastVersion = -1;
	let lastSuppressedKey = null;
	let lastMerged = null;

	return {
		observe(provider, modelId, maxTokenLimit) {
			if (
				typeof provider !== "string" ||
				!provider ||
				typeof modelId !== "string" ||
				!modelId ||
				typeof maxTokenLimit !== "number" ||
				!Number.isSafeInteger(maxTokenLimit) ||
				maxTokenLimit <= 0
			) {
				return false;
			}
			const key = `${provider}/${modelId}`;
			if (liveLimits.get(key) === maxTokenLimit) return false;
			liveLimits.set(key, maxTokenLimit);
			version += 1;
			return true;
		},

		getLimit(provider, modelId) {
			if (typeof modelId !== "string" || !modelId) return undefined;
			if (typeof provider === "string" && provider) {
				const live = liveLimits.get(`${provider}/${modelId}`);
				if (live !== undefined) return live;
			}
			return getVerifiedAgyCompactionLimit(modelId);
		},

		mergeThresholds(configured, suppressedKey = null) {
			const base =
				configured && typeof configured === "object" && !Array.isArray(configured) ? configured : {};
			if (
				lastMerged !== null &&
				lastConfigured === configured &&
				lastVersion === version &&
				lastSuppressedKey === suppressedKey
			) {
				return lastMerged;
			}

			const merged = {};
			for (const [key, limit] of staticEntries) {
				if (key === suppressedKey) continue;
				if (selectorMatchesWildcard(key, base)) continue;
				const ompBase = toOmpCompactionBase(limit);
				if (ompBase) merged[key] = ompBase;
			}
			for (const [key, limit] of liveLimits.entries()) {
				if (key === suppressedKey) continue;
				if (selectorMatchesWildcard(key, base)) continue;
				const ompBase = toOmpCompactionBase(limit);
				if (ompBase) merged[key] = ompBase;
			}
			for (const [key, value] of Object.entries(base)) {
				merged[key] = value;
			}

			lastConfigured = configured;
			lastVersion = version;
			lastSuppressedKey = suppressedKey;
			lastMerged = merged;
			return merged;
		},

		clearLive() {
			liveLimits.clear();
			version += 1;
		},
	};
}
