import { normalizeEmail } from "./hnd-store.mjs";

// Public-account fallback for HND multi-user mode.
// Users without their own usable Google binding are routed through one configured
// "public" Google account (by default the admin's binding). Everything is driven by
// settings so the account or the label can change later without code changes:
//   ZLITE_HND_PUBLIC_ACCOUNT          Google email (or zlite user UUID) that owns the shared binding.
//                                     Set to "off"/"none"/"disabled" to turn the fallback off.
//   ZLITE_HND_PUBLIC_ACCOUNT_LABEL    Label shown to users instead of the account identity.
//   ZLITE_HND_PUBLIC_ACCOUNT_ENABLED  "0"/"false"/"off"/"no" disables the fallback.
export const DEFAULT_PUBLIC_ACCOUNT = "kunweiz.260903@gmail.com";
export const DEFAULT_PUBLIC_ACCOUNT_LABEL = "公共账号限时内测";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OFF_VALUES = new Set(["0", "false", "off", "no", "none", "disabled"]);

export function readPublicAccountConfig(env = process.env) {
  const rawAccount = env.ZLITE_HND_PUBLIC_ACCOUNT;
  const account = String(rawAccount === undefined || rawAccount === null || String(rawAccount).trim() === ""
    ? DEFAULT_PUBLIC_ACCOUNT
    : rawAccount).trim().toLowerCase();
  const enabledRaw = String(env.ZLITE_HND_PUBLIC_ACCOUNT_ENABLED ?? "").trim().toLowerCase();
  const enabled = !OFF_VALUES.has(enabledRaw) && !OFF_VALUES.has(account);
  const labelRaw = String(env.ZLITE_HND_PUBLIC_ACCOUNT_LABEL ?? "").trim();
  const label = labelRaw || DEFAULT_PUBLIC_ACCOUNT_LABEL;
  return { enabled, account: OFF_VALUES.has(account) ? "" : account, label };
}

/** Find the active user whose own Google binding is the configured public account. */
export function findPublicAccountOwner(users, config) {
  if (!config?.enabled || !config.account) return null;
  const list = Array.isArray(users) ? users : [];
  if (UUID_RE.test(config.account)) {
    return list.find((u) => u && u.active && String(u.uuid || "").toLowerCase() === config.account && u.google?.email) || null;
  }
  const want = normalizeEmail(config.account);
  const matches = list.filter((u) => u && u.active && normalizeEmail(u.google?.email || "") === want);
  // Prefer the tenant admin if several users bound the same Google account.
  return matches.find((u) => u.isTenantAdmin) || matches[0] || null;
}

/**
 * Decide which user's Google binding serves a request.
 * ownBindingUsable(user) must be true only when the user has a Google binding record
 * and its credential database exists.
 * Returns { kind: "own" | "public" | "none", owner }.
 */
export function resolveUpstreamBinding(user, { ownBindingUsable, users, config }) {
  if (!user || !user.active) return { kind: "none", owner: null };
  if (ownBindingUsable(user)) return { kind: "own", owner: user };
  const owner = findPublicAccountOwner(users, config);
  if (owner && ownBindingUsable(owner)) return { kind: "public", owner };
  return { kind: "none", owner: null };
}

/** User-facing description of the Google account in use. Never exposes the public account identity. */
export function describeGoogleForUser(user, route, config) {
  if (route.kind === "own") {
    return { bound: true, email: user.google?.email || null, public: false, label: null, canBindOwn: true };
  }
  if (route.kind === "public") {
    return { bound: false, email: null, public: true, label: config.label, canBindOwn: true };
  }
  return { bound: false, email: null, public: false, label: null, canBindOwn: true };
}
