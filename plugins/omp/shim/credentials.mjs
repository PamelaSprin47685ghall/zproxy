// Token-spec resolver and provider block-reset helper for OMP credential storage.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

const require_ = createRequire(import.meta.url);
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function expandHome(file) {
  if (typeof file !== "string" || file === "") return undefined;
  if (file === "~") return homedir();
  if (file.startsWith("~/")) return join(homedir(), file.slice(2));
  return file;
}

function bunSqlite() {
  try {
    return require_("bun:sqlite");
  } catch {
    return undefined;
  }
}

function openReadonlyDb(dbPath) {
  const file = expandHome(dbPath);
  if (!file || !existsSync(file)) return undefined;
  const sqlite = bunSqlite();
  if (!sqlite?.Database) return undefined;
  let db;
  try {
    db = new sqlite.Database(file, { readonly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    return db;
  } catch {
    try { db?.close(); } catch {}
    return undefined;
  }
}

/** Clear every stored credential block for one provider after a transient refusal. */
export async function clearProviderBlocks(dbPath, provider) {
  if (typeof dbPath !== "string" || typeof provider !== "string" || provider === "") return false;
  const { Database } = await import("bun:sqlite");
  let db;
  try {
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 2000");
    db.query("DELETE FROM auth_credential_blocks WHERE provider_key LIKE ?").run(`${provider}:%`);
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

function tokenValue(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const placeholder = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (!placeholder) return trimmed;
  const fromEnv = process.env[placeholder[1]];
  if (typeof fromEnv !== "string") return trimmed;
  const envValue = fromEnv.trim();
  return envValue === "" ? undefined : envValue;
}

function resolveJsonSpec(json) {
  if (!json || typeof json !== "object") return undefined;
  const file = expandHome(json.file);
  if (!file || typeof json.path !== "string" || json.path === "") return undefined;
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  for (const key of json.path.split(".")) {
    if (key === "" || value === null || value === undefined) return undefined;
    value = value[key];
  }
  return tokenValue(value);
}

function resolveSqliteSpec(sqlite) {
  if (!sqlite || typeof sqlite !== "object") return undefined;
  const file = expandHome(sqlite.file);
  if (!file) return undefined;

  let column;
  if (sqlite.column !== undefined) {
    if (typeof sqlite.column !== "string" || !SQL_IDENTIFIER.test(sqlite.column)) return undefined;
    column = sqlite.column;
  }
  let query = typeof sqlite.query === "string" && sqlite.query.trim() !== "" ? sqlite.query : undefined;

  if (!query) {
    const table = sqlite.table;
    if (typeof table !== "string" || !SQL_IDENTIFIER.test(table)) return undefined;
    query = `SELECT * FROM "${table}"`;
  }

  const db = openReadonlyDb(file);
  if (!db) return undefined;
  try {
    const row = db.query(query).get();
    if (!row) return undefined;
    const value = column === undefined ? Object.values(row)[0] : row[column];
    return tokenValue(value);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * Resolve one configured plugin token spec (`string`, `{ value }`, `{ env }`,
 * `{ json: { file, path } }`, or `{ sqlite: { file, table?, column?, query? } }`).
 */
export function resolveTokenSpec(spec) {
  try {
    if (typeof spec === "string") return tokenValue(spec);
    if (!spec || typeof spec !== "object") return undefined;
    if (spec.value !== undefined) return tokenValue(spec.value);
    if (spec.env !== undefined) {
      if (typeof spec.env !== "string" || spec.env === "") return undefined;
      return tokenValue(process.env[spec.env]);
    }
    if (spec.json !== undefined) return resolveJsonSpec(spec.json);
    if (spec.sqlite !== undefined) return resolveSqliteSpec(spec.sqlite);
    return undefined;
  } catch {
    return undefined;
  }
}

/** Lightweight facade preserving `CredentialRepository.resolveTokenSpec()` / `close()`. */
export class CredentialRepository {
  resolveTokenSpec(spec) {
    return resolveTokenSpec(spec);
  }

  close() {}
}
