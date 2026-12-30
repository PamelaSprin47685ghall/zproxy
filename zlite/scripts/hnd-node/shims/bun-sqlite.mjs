// bun:sqlite adapter backed by Node 24's built-in node:sqlite DatabaseSync.
// Covers the API surface used by @oh-my-pi/pi-utils and pi-ai AuthStorage:
// Database.run/query/prepare/exec/transaction/close, inTransaction, Statement
// all/get/run/values/iterate/finalize.
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const SQLITE_CANTOPEN = 14;
const SQLITE_READONLY = 8;

function normalizeError(error) {
  if (!error || typeof error !== "object") return error;
  if (typeof error.code === "string" && error.code.startsWith("SQLITE_")) return error;
  const msg = String(error.message || error.errstr || "");
  const errcode = Number(error.errcode ?? error.errno ?? NaN);
  let code = "";
  if (errcode === SQLITE_BUSY || /SQLITE_BUSY|database is locked|database table is locked/i.test(msg)) code = "SQLITE_BUSY";
  else if (errcode === SQLITE_CORRUPT || /malformed|SQLITE_CORRUPT/i.test(msg)) code = "SQLITE_CORRUPT";
  else if (errcode === SQLITE_NOTADB || /file is not a database/i.test(msg)) code = "SQLITE_NOTADB";
  else if (errcode === SQLITE_CANTOPEN || /unable to open/i.test(msg)) code = "SQLITE_CANTOPEN";
  else if (errcode === SQLITE_READONLY || /readonly database|read-only/i.test(msg)) code = "SQLITE_READONLY";
  if (code) {
    try { error.code = code; } catch { Object.defineProperty(error, "code", { value: code, configurable: true }); }
  }
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object"
    && !Array.isArray(value)
    && !(value instanceof Uint8Array)
    && !(value instanceof ArrayBuffer)
    && !(value instanceof Date);
}

function normalizeArgs(args) {
  if (args.length === 1 && Array.isArray(args[0])) return args[0];
  if (args.length === 1 && isPlainObject(args[0])) return [args[0]];
  return args;
}

function cleanNamedParams(params) {
  // Node's StatementSync accepts bare named parameters when allowed; ensure
  // values are only primitives/null/Uint8Array.
  if (params.length === 1 && isPlainObject(params[0])) {
    const out = {};
    for (const [k, v] of Object.entries(params[0])) out[k] = v === undefined ? null : v;
    return [out];
  }
  return params.map((v) => (v === undefined ? null : v));
}

class Statement {
  constructor(db, sql) {
    this._db = db;
    this._sql = String(sql);
    this._stmt = null;
    this._closed = false;
  }
  _ensure() {
    if (this._stmt) return this._stmt;
    if (this._closed) throw new Error("Statement is finalized");
    try {
      const stmt = this._db._db.prepare(this._sql);
      if (typeof stmt.setAllowBareNamedParameters === "function") stmt.setAllowBareNamedParameters(true);
      if (typeof stmt.setReadBigInts === "function") stmt.setReadBigInts(false);
      this._stmt = stmt;
      return stmt;
    } catch (error) {
      throw normalizeError(error);
    }
  }
  run(...args) {
    try {
      const params = cleanNamedParams(normalizeArgs(args));
      const result = this._ensure().run(...params);
      return {
        changes: Number(result?.changes ?? 0),
        lastInsertRowid: Number(result?.lastInsertRowid ?? 0),
      };
    } catch (error) {
      throw normalizeError(error);
    }
  }
  get(...args) {
    try {
      const params = cleanNamedParams(normalizeArgs(args));
      const row = this._ensure().get(...params);
      return row === undefined ? null : row;
    } catch (error) {
      throw normalizeError(error);
    }
  }
  all(...args) {
    try {
      const params = cleanNamedParams(normalizeArgs(args));
      const rows = this._ensure().all(...params);
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      throw normalizeError(error);
    }
  }
  values(...args) {
    try {
      const stmt = this._ensure();
      if (typeof stmt.setReturnArrays === "function") {
        const clone = this._db._db.prepare(this._sql);
        if (typeof clone.setAllowBareNamedParameters === "function") clone.setAllowBareNamedParameters(true);
        if (typeof clone.setReadBigInts === "function") clone.setReadBigInts(false);
        clone.setReturnArrays(true);
        return clone.all(...cleanNamedParams(normalizeArgs(args))).map((row) => Array.from(row));
      }
      const columns = typeof stmt.columns === "function" ? stmt.columns().map((c) => c.name) : null;
      const rows = stmt.all(...cleanNamedParams(normalizeArgs(args)));
      if (!columns) return rows.map((row) => Object.values(row));
      return rows.map((row) => columns.map((name) => row[name]));
    } catch (error) {
      throw normalizeError(error);
    }
  }
  *iterate(...args) {
    for (const row of this.all(...args)) yield row;
  }
  get columnNames() {
    try {
      const stmt = this._ensure();
      if (typeof stmt.columns === "function") return stmt.columns().map((c) => c.name);
    } catch {}
    return [];
  }
  finalize() {
    this._closed = true;
    try { this._stmt?.finalize?.(); } catch {}
    this._stmt = null;
  }
  [Symbol.dispose]() { this.finalize(); }
}

export class Database {
  constructor(filename, options = {}) {
    if (options && options.create === false && typeof filename === "string" && filename !== ":memory:" && !fs.existsSync(filename)) {
      const err = new Error(`unable to open database file: ${filename}`);
      err.code = "SQLITE_CANTOPEN";
      throw err;
    }
    const openOptions = {};
    if (options?.readonly || options?.readwrite === false) openOptions.readOnly = true;
    try {
      this._db = new DatabaseSync(filename, openOptions);
    } catch (error) {
      const normalized = normalizeError(error);
      if (typeof filename === "string" && !fs.existsSync(pathDir(filename))) {
        const err = new Error(`unable to open database file: ${filename}`);
        err.code = "SQLITE_CANTOPEN";
        throw err;
      }
      throw normalized;
    }
    this._statements = new Map();
    this._txDepth = 0;
    this._inTx = false;
  }
  _queryCache(sql) {
    let stmt = this._statements.get(sql);
    if (!stmt) {
      stmt = new Statement(this, sql);
      this._statements.set(sql, stmt);
    }
    return stmt;
  }
  _trackTransaction(sql) {
    const first = String(sql).trim().split(/\s+/)[0]?.toUpperCase();
    if (first === "BEGIN") { this._inTx = true; this._txDepth = Math.max(1, this._txDepth); }
    else if (first === "COMMIT" || first === "END") { this._inTx = false; this._txDepth = 0; }
    else if (first === "ROLLBACK") {
      if (this._txDepth <= 1 || /ROLLBACK\s*$/i.test(String(sql).trim())) {
        this._inTx = false;
        this._txDepth = 0;
      }
    }
    else if (first === "SAVEPOINT") { this._inTx = true; this._txDepth += 1; }
    else if (first === "RELEASE") { this._txDepth = Math.max(1, this._txDepth - 1); this._inTx = this._txDepth > 0; }
  }
  get inTransaction() { return this._inTx; }
  exec(sql) {
    try {
      this._db.exec(String(sql));
      // exec may contain multiple BEGIN/COMMIT statements; detect conservatively.
      const upper = String(sql).toUpperCase();
      if (/\bBEGIN\b/.test(upper) && !/\bROLLBACK\b/.test(upper) && !/\bCOMMIT\b/.test(upper)) { this._inTx = true; this._txDepth = Math.max(1, this._txDepth); }
      else if (/\bCOMMIT\b|\bROLLBACK\b/.test(upper)) { this._inTx = false; this._txDepth = 0; }
    } catch (error) {
      throw normalizeError(error);
    }
  }
  query(sql) {
    return this._queryCache(String(sql));
  }
  prepare(sql) {
    return new Statement(this, String(sql));
  }
  run(sql, ...args) {
    const text = String(sql);
    this._trackTransaction(text);
    try {
      if (args.length === 0) {
        // Bun's Database.run() accepts multi-statement SQL scripts (used by
        // pi-ai schema setup). node:sqlite's exec() handles multi-statements;
        // prepare().run() only accepts one statement.
        this._db.exec(text);
        return { changes: 0, lastInsertRowid: 0 };
      }
      return this.prepare(text).run(...args);
    } catch (error) {
      if (!this._inTx) this._txDepth = 0;
      throw normalizeError(error);
    }
  }
  transaction(fn) {
    const runTx = (mode, ...args) => {
      const nested = this._inTx;
      const savepoint = nested ? `zlite_sp_${this._txDepth + 1}_${Math.random().toString(36).slice(2, 8)}` : null;
      try {
        this._db.exec(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`);
        this._inTx = true;
        this._txDepth += 1;
        const result = fn(...args);
        if (result && typeof result.then === "function") {
          return result.then(
            (value) => {
              this._db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
              this._txDepth = Math.max(0, this._txDepth - 1);
              this._inTx = this._txDepth > 0;
              return value;
            },
            (error) => {
              try { this._db.exec(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : "ROLLBACK"); } catch {}
              this._txDepth = Math.max(0, this._txDepth - 1);
              this._inTx = this._txDepth > 0;
              throw error;
            },
          );
        }
        this._db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        this._txDepth = Math.max(0, this._txDepth - 1);
        this._inTx = this._txDepth > 0;
        return result;
      } catch (error) {
        try { this._db.exec(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : "ROLLBACK"); } catch {}
        this._txDepth = Math.max(0, this._txDepth - 1);
        this._inTx = this._txDepth > 0;
        throw normalizeError(error);
      }
    };
    const wrapped = (...args) => runTx("DEFERRED", ...args);
    wrapped.deferred = (...args) => runTx("DEFERRED", ...args);
    wrapped.immediate = (...args) => runTx("IMMEDIATE", ...args);
    wrapped.exclusive = (...args) => runTx("EXCLUSIVE", ...args);
    return wrapped;
  }
  close() {
    try { this._db.close(); } catch (error) { throw normalizeError(error); }
  }
  loadExtension() { throw new Error("SQLite extensions are disabled under Node"); }
  serialize() { return new Uint8Array(0); }
  get filename() { return this._db?.location?.() || ""; }
}

function pathDir(file) {
  const idx = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return idx > 0 ? file.slice(0, idx) : ".";
}

export default { Database };
