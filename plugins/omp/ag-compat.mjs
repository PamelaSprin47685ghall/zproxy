// Compatibility shims for the ag2api (official Google hop) path.
//
// OMP 19.3.0 removed the p-i-ai `google-gemini-cli` provider and the p-i-catalog
// `wire/gemini-headers` module that zproxy's ag2api layer used for credential
// parsing and per-model wire constants. These two pure functions are their
// exact 19.1.x/19.2.x behaviour (offline fallback table included), so the
// official hop keeps working on current OMP. zproxy-owned: survives vendor
// upgrades. Source: OMP can1357/oh-my-pi (MIT), packages/ai/src/providers/
// google-gemini-cli.ts and packages/catalog/src/wire/gemini-headers.ts.

const INVALID_MESSAGE = "Invalid Google Cloud Code Assist credentials. Use /login to re-authenticate.";
const MISSING_MESSAGE = "Missing token or projectId in Google Cloud credentials. Use /login to re-authenticate.";

function optionalString(value) {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeExpiryMs(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return value < 10_000_000_000 ? value * 1000 : value;
}

/** Parse a stored Antigravity / Cloud Code Assist credential JSON blob. */
export function parseGeminiCliCredentials(apiKeyRaw) {
	const record = parseRecord(apiKeyRaw);
	const projectId = optionalString(record.projectId) ?? optionalString(record.project_id);
	const token = optionalString(record.token);
	if (token === undefined || projectId === undefined) throw new Error(MISSING_MESSAGE);
	return {
		accessToken: token,
		projectId,
		refreshToken: optionalString(record.refreshToken) ?? optionalString(record.refresh),
		expiresAt: normalizeExpiryMs(record.expiresAt ?? record.expires),
		email: optionalString(record.email),
		accountId: optionalString(record.accountId),
	};
}

function parseRecord(apiKeyRaw) {
	let rawCredentials;
	try {
		rawCredentials = JSON.parse(apiKeyRaw);
	} catch {
		throw new Error(INVALID_MESSAGE);
	}
	return rawCredentials && typeof rawCredentials === "object" ? rawCredentials : {};
}

/**
 * Identity for the official hop. Two shapes occur: the legacy JSON envelope
 * (`{token, projectId, ...}`), and — since OMP 19.3.0 removed the provider
 * that wrapped credentials — the bare OAuth access token, with projectId and
 * email read from the stored credential row.
 */
export function parseAntigravityIdentity(apiKey, credential) {
	const text = typeof apiKey === "string" ? apiKey : "";
	let record;
	try {
		record = JSON.parse(text);
	} catch {
		record = undefined;
	}
	if (record && typeof record === "object"
		&& (typeof record.token === "string" || typeof record.projectId === "string" || typeof record.project_id === "string")) {
		return parseGeminiCliCredentials(apiKey);
	}
	const data = credential && typeof credential === "object" ? credential : {};
	const accessToken = text.length > 0 ? text : optionalString(data.access);
	const projectId = optionalString(data.projectId) ?? optionalString(data.project_id);
	if (accessToken === undefined || projectId === undefined) throw new Error(MISSING_MESSAGE);
	return {
		accessToken,
		projectId,
		refreshToken: optionalString(data.refreshToken) ?? optionalString(data.refresh),
		expiresAt: normalizeExpiryMs(data.expiresAt ?? data.expires),
		email: optionalString(data.email),
		accountId: optionalString(data.accountId),
	};
}

/** Offline per-model wire constants (enum + maxOutputTokens), captured from the old catalog. */
export const ANTIGRAVITY_MODEL_WIRE_PROFILES = Object.freeze({
	"gemini-3.5-flash-extra-low": Object.freeze({ modelEnum: "MODEL_PLACEHOLDER_M187", maxOutputTokens: 65536 }),
	"gemini-3.5-flash-low": Object.freeze({ modelEnum: "MODEL_PLACEHOLDER_M20", maxOutputTokens: 65536 }),
	"gemini-3-flash-agent": Object.freeze({ modelEnum: "MODEL_PLACEHOLDER_M132", maxOutputTokens: 65536 }),
	"gemini-3.1-pro-low": Object.freeze({ modelEnum: "MODEL_PLACEHOLDER_M36", maxOutputTokens: 65535 }),
	"gemini-pro-agent": Object.freeze({ modelEnum: "MODEL_PLACEHOLDER_M16", maxOutputTokens: 65535 }),
	"claude-sonnet-4-6": Object.freeze({ maxOutputTokens: 64000 }),
	"claude-opus-4-6-thinking": Object.freeze({ maxOutputTokens: 64000 }),
});

/** First discovered profile map listing the wire id wins; else the offline table. */
export function getAntigravityModelWireProfile(wireModelId, ...discovered) {
	for (const profiles of discovered) {
		const profile = profiles?.[wireModelId];
		if (profile !== undefined) return profile;
	}
	return ANTIGRAVITY_MODEL_WIRE_PROFILES[wireModelId];
}
