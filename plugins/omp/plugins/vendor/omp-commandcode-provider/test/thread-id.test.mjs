// zproxy: threadId must always be a UUID the Command Code gateway accepts.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolveThreadId, uuidFromString, deriveSessionId } from "../session.ts";

const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const context = { systemPrompt: "sys", messages: [{ role: "user", content: "hello" }], tools: [] };

describe("resolveThreadId", () => {
	test("keeps a valid UUID sessionId as-is (any case)", () => {
		expect(resolveThreadId("550e8400-e29b-41d4-a716-446655440000", context)).toBe("550e8400-e29b-41d4-a716-446655440000");
		expect(resolveThreadId("550E8400-E29B-41D4-A716-446655440000", context)).toBe("550E8400-E29B-41D4-A716-446655440000");
	});

	test("maps a non-empty non-UUID sessionId to a deterministic v5-shaped UUID", () => {
		for (const sid of ["01JFG8Z3K9QWERTY12345678AB", "omp-session-abc", "sess_123", "not-a-uuid"]) {
			const a = resolveThreadId(sid, context);
			const b = resolveThreadId(sid, { ...context, messages: [{ role: "user", content: "later turn" }] });
			expect(a).toMatch(UUID_V5);
			expect(b).toBe(a);
		}
		expect(resolveThreadId("omp-session-abc", context)).not.toBe(resolveThreadId("omp-session-abd", context));
	});

	test("uuidFromString matches SHA-256 with version 5 and RFC variant bits", () => {
		const sid = "omp-session-abc";
		const bytes = createHash("sha256").update(sid, "utf8").digest().subarray(0, 16);
		bytes[6] = (bytes[6] & 0x0f) | 0x50;
		bytes[8] = (bytes[8] & 0x3f) | 0x80;
		const hex = Buffer.from(bytes).toString("hex");
		const expected = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
		expect(uuidFromString(sid)).toBe(expected);
	});

	test("missing or empty sessionId falls back to the stable conversation-derived UUID", () => {
		const derived = deriveSessionId(context);
		expect(derived).toMatch(UUID_ANY);
		expect(resolveThreadId(undefined, context)).toBe(derived);
		expect(resolveThreadId("", context)).toBe(derived);
		expect(resolveThreadId(undefined, context)).toBe(resolveThreadId(undefined, context));
	});
});
