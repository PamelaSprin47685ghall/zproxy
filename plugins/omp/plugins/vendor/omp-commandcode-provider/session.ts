/**
 * Session identity.
 *
 * The body's threadId keys the gateway's session state and prompt-cache
 * affinity, so a stable id per conversation matters for cost. The gateway
 * validates threadId as a strict RFC 4122 UUID (the CLI sends its session's
 * crypto.randomUUID()), so the fallback id is a deterministic
 * UUID derived from the working directory, system prompt, and opening user
 * message — the same convention other omp provider extensions use (e.g. the
 * GitLab Duo provider) — so the same conversation keeps its identity across
 * restarts while distinct conversations stay apart. Only the version (4) and
 * variant (8) nibbles are pinned; the remaining 124 bits are FNV-1a hash
 * output.
 */
import { createHash } from "node:crypto";
import type { Context } from "@oh-my-pi/pi-ai";

/**
 * The harness hands the system prompt as parts (pi-ai `Context.systemPrompt`
 * is `string[]`). The gateway's `params.system` schema rejects an array of
 * strings (observed 400 "expected string, received array at params.system",
 * 2026-10-31 — the union's other branch is an array of objects), so the
 * parts canonicalize to one "\n\n"-joined string. Shared by the request
 * body (stream.ts) and the session seed below so both agree.
 */
export function systemPromptText(systemPrompt: string | string[] | undefined): string {
	const parts = typeof systemPrompt === "string" ? [systemPrompt] : (systemPrompt ?? []);
	return parts.join("\n\n");
}

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1a(input: string, seed: number): number {
	let hash = seed >>> 0;
	for (let index = 0; index < input.length; index++) {
		hash ^= input.charCodeAt(index);
		// Math.imul keeps the multiply in 32-bit space; a plain `*` would lose
		// precision past 2^53 and make the hash platform-dependent.
		hash = Math.imul(hash, FNV_PRIME) >>> 0;
	}
	return hash >>> 0;
}

function sessionDigest(seed: string): string {
	const lanes = [
		fnv1a(seed, FNV_OFFSET),
		fnv1a(seed, FNV_PRIME),
		fnv1a(`${seed}\u00002`, FNV_OFFSET),
		fnv1a(`${seed}\u00003`, FNV_PRIME),
	];
	return lanes.map((lane) => lane.toString(16).padStart(8, "0")).join("");
}

export function deriveSessionId(context: Context): string {
	let firstUser = "";
	for (const message of context.messages) {
		if (message.role !== "user") continue;
		if (typeof message.content === "string") firstUser = message.content;
		else
			firstUser = message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("");
		if (firstUser.length > 0) break;
	}
	const seed = `${process.cwd()}\u0000${systemPromptText(context.systemPrompt)}\u0000${firstUser}`;
	const hex = sessionDigest(seed);
	// The gateway validates threadId as a strict RFC 4122 UUID (the CLI sends
	// crypto.randomUUID() session ids), so pin the version (4) and variant (8)
	// nibbles; everything else is hash output.
	const digits = hex.split("");
	digits[12] = "4";
	digits[16] = "8";
	const versioned = digits.join("");
	return `${versioned.slice(0, 8)}-${versioned.slice(8, 12)}-${versioned.slice(12, 16)}-${versioned.slice(16, 20)}-${versioned.slice(20, 32)}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether the Command Code gateway accepts a UUID-shaped threadId. Probed
 * live on 2026-12-18: it accepts version nibbles 1-8 with RFC 4122 variant
 * nibbles 8/9/a/b, plus the nil and max UUIDs. A UUID-shaped value outside
 * that (e.g. zproxy's hashed session id 669c754b-3866-77ab-5b90-..., variant
 * nibble 5) is rejected with 400 Invalid UUID at "threadId".
 */
export function isGatewayUuid(value: string): boolean {
	if (!UUID_RE.test(value)) return false;
	const lower = value.toLowerCase();
	if (lower === "00000000-0000-0000-0000-000000000000" || lower === "ffffffff-ffff-ffff-ffff-ffffffffffff") return true;
	const version = lower[14];
	const variant = lower[19];
	return version >= "1" && version <= "8" && "89ab".includes(variant);
}

/**
 * Deterministically map an arbitrary non-empty string to an RFC 4122 UUID
 * (SHA-256 -> first 16 bytes, version nibble 5, variant bits 10xx), formatted
 * as lowercase 8-4-4-4-12. The same input always yields the same UUID, so a
 * multi-turn session keyed by a non-UUID harness id keeps one threadId.
 */
export function uuidFromString(value: string): string {
	const bytes = createHash("sha256").update(value, "utf8").digest().subarray(0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x50;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Buffer.from(bytes).toString("hex");
	return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20, 32);
}

/**
 * Resolve the body's threadId, which the gateway validates as a strict UUID.
 * - a sessionId that is already a UUID the gateway accepts (version 1-8,
 *   RFC 4122 variant, or nil/max) is kept as-is;
 * - a UUID-shaped sessionId the gateway rejects (other version or variant
 *   nibbles) is treated like a non-UUID string;
 * - a non-empty non-UUID sessionId (omp/zproxy ids, ULIDs, prefixed ids) is
 *   mapped deterministically to a UUID derived from that string;
 * - a missing/empty sessionId falls back to the conversation-derived UUID
 *   (stable across turns of the same conversation), and to a random UUID only
 *   if that derivation is unavailable.
 */
export function resolveThreadId(sessionId: unknown, context: Context): string {
	if (typeof sessionId === "string" && sessionId.length > 0) {
		return isGatewayUuid(sessionId) ? sessionId : uuidFromString(sessionId);
	}
	try {
		return deriveSessionId(context);
	} catch {
		return crypto.randomUUID();
	}
}
