// Synchronize rotated kiro-cli OAuth tokens into OMP's AuthStorage by row id.

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

const MAX_TOKEN_BYTES = 65536;
const KIRO_IDLE = Object.freeze({ synced: false, retry: false });
const KIRO_SYNCED = Object.freeze({ synced: true, retry: false });
const KIRO_RETRY = Object.freeze({ synced: false, retry: true });
const KIRO_FIELDS = ["access", "refresh", "expires", "region", "profileArn"];

function validToken(value) {
  return typeof value === "string" && value.trim() !== "" && value.trim() !== "undefined";
}

function readKiroToken(database) {
  const row = database.query("SELECT value FROM auth_kv WHERE key = 'kirocli:social:token'").get();
  if (!row || typeof row.value !== "string" || Buffer.byteLength(row.value) > MAX_TOKEN_BYTES) return undefined;
  let token;
  try { token = JSON.parse(row.value); } catch { return undefined; }
  if (!token || typeof token !== "object") return undefined;
  return validToken(token.access_token) && validToken(token.refresh_token) ? token : undefined;
}

function readKiroSource(path) {
  let database;
  try {
    database = new Database(path, { readonly: true, create: false });
    return readKiroToken(database);
  } catch {
    return undefined;
  } finally {
    try { database?.close(); } catch {}
  }
}

function kiroProfileArn(value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function kiroFallbackExpiry(stored) {
  const deadline = Number(stored);
  return Number.isFinite(deadline) && deadline > Date.now() ? deadline : Date.now() + 3600000;
}

function matchKiroRow(rows, token) {
  if (rows.length === 1) return rows[0];
  const profile = kiroProfileArn(token.profile_arn);
  if (!profile) return undefined;
  const matching = rows.filter((row) => kiroProfileArn(row.credential.profileArn) === profile);
  return matching.length === 1 ? matching[0] : undefined;
}

async function writeKiro(storage, row, next) {
  const replace = storage.credentials.replaceById;
  if (typeof replace !== "function") return KIRO_IDLE;
  try {
    if ((await replace.call(storage.credentials, "kiro", row.id, next)) === -1) return KIRO_RETRY;
    const saved = storage.credentials.list("kiro").find((item) => item.id === row.id && !item.disabledCause);
    return saved && KIRO_FIELDS.every((key) => saved.credential?.[key] === next[key]) ? KIRO_SYNCED : KIRO_RETRY;
  } catch {
    return KIRO_RETRY;
  }
}

/**
 * Copy the kiro-cli token onto the matching existing account row without inserting clones.
 */
export async function syncKiro(storage, path) {
  const token = readKiroSource(path);
  if (!token) return KIRO_IDLE;
  const rows = storage.credentials.list("kiro").filter((row) => !row.disabledCause && row.credential?.type === "oauth");
  const row = matchKiroRow(rows, token);
  if (!row) return KIRO_IDLE;
  const current = row.credential;
  const profile = kiroProfileArn(token.profile_arn);
  const stored = kiroProfileArn(current.profileArn);
  if (profile && stored && profile !== stored) return KIRO_IDLE;
  const expiry = typeof token.expires_at === "string" ? Date.parse(token.expires_at) : NaN;
  const next = {
    ...current,
    access: token.access_token,
    refresh: `${token.refresh_token}|desktop`,
    expires: Number.isFinite(expiry) ? expiry : kiroFallbackExpiry(current.expires),
    region: typeof token.region === "string" && token.region ? token.region : current.region ?? "us-east-1",
    profileArn: profile ?? current.profileArn,
  };
  if (KIRO_FIELDS.every((key) => current[key] === next[key])) return KIRO_IDLE;
  return writeKiro(storage, row, next);
}

/** Manage debounced polling and shutdown for external kiro-cli credential sync. */
export function createKiroSyncController({ kiroConfig, storage }) {
  const kiroPath = resolve(kiroConfig.dbPath ?? join(homedir(), ".local", "share", "kiro-cli", "data.sqlite3"));
  let stopped = false;
  let busy;
  let lastStamp;
  let timer;

  const refresh = () => busy ??= (async () => {
    if (stopped || !kiroConfig.enabled) return;
    let source;
    try {
      source = await stat(kiroPath);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    const wal = await stat(`${kiroPath}-wal`).catch(() => undefined);
    const accounts = storage.credentials
      .list("kiro")
      .map((row) => [row.id, row.disabledCause, row.credential?.expires, row.credential?.profileArn]);
    const stamp = [source.mtimeMs, source.size, wal?.mtimeMs, wal?.size, JSON.stringify(accounts)].join(":");
    if (stamp === lastStamp) return;
    const result = await syncKiro(storage, kiroPath);
    if (!result.retry) lastStamp = stamp;
  })().finally(() => {
    busy = undefined;
  });

  const start = async () => {
    await refresh().catch(() => process.stderr.write("The external Kiro credential could not be synchronized.\n"));
    if (kiroConfig.enabled && !stopped) {
      timer = setInterval(() => {
        refresh().catch(() => process.stderr.write("The external Kiro credential could not be synchronized.\n"));
      }, kiroConfig.pollMs);
      timer.unref();
    }
  };

  const close = async () => {
    stopped = true;
    clearInterval(timer);
    await busy;
  };

  return { refresh, start, close };
}
