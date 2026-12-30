// Minimal Bun global polyfill for running our Node 24 bundle on hosts where the
// Bun binary cannot execute (for example CPUs without SSE4.2). Uses only Node
// built-ins; Bun runtime is left untouched when process.versions.bun exists.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import util from "node:util";
import crypto from "node:crypto";
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

export function installBunGlobal() {
  if (typeof process !== "undefined" && process.versions && typeof process.versions.bun === "string") return;
  if (globalThis.Bun && globalThis.Bun.__zliteNodeCompat) return;

  const toPath = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof URL) return fileURLToPath(value);
    if (value && typeof value === "object" && typeof value.path === "string") return value.path;
    if (typeof value === "number") return value;
    return String(value);
  };

  const hashBuf = (data, seed = 0) => {
    const h = crypto.createHash("sha256");
    if (seed !== undefined && seed !== null) h.update(String(seed));
    h.update(typeof data === "string" ? data : Buffer.from(data ?? ""));
    return h.digest();
  };
  const uint32 = (data, seed) => hashBuf(data, seed).readUInt32BE(0);
  const uint64 = (data, seed) => BigInt("0x" + hashBuf(data, seed).subarray(0, 8).toString("hex"));

  function bunHash(data, seed) {
    return Number(uint64(data, seed) & 0x1fffffffffffffn);
  }
  bunHash.wyhash = (data, seed) => uint64(data, seed);
  bunHash.xxHash32 = (data, seed) => uint32(data, seed);
  bunHash.xxHash64 = (data, seed) => uint64(data, seed);
  bunHash.murmur32 = (data, seed) => uint32(data, seed);
  bunHash.murmur64v2 = (data, seed) => uint64(data, seed);
  bunHash.cityHash32 = (data, seed) => uint32(data, seed);
  bunHash.cityHash64 = (data, seed) => uint64(data, seed);
  bunHash.rapidhash = (data, seed) => uint64(data, seed);
  bunHash.adler32 = (data) => {
    const buf = typeof data === "string" ? Buffer.from(data) : Buffer.from(data ?? "");
    let a = 1, b = 0;
    for (const byte of buf) { a = (a + byte) % 65521; b = (b + a) % 65521; }
    return ((b << 16) | a) >>> 0;
  };
  bunHash.crc32 = (data) => {
    const buf = typeof data === "string" ? Buffer.from(data) : Buffer.from(data ?? "");
    return zlib.crc32 ? zlib.crc32(buf) >>> 0 : uint32(buf);
  };

  class CryptoHasher {
    constructor(algorithm = "sha256") { this._hash = crypto.createHash(algorithm); }
    update(data) {
      this._hash.update(typeof data === "string" ? data : Buffer.from(data ?? ""));
      return this;
    }
    digest(encoding) {
      if (encoding) return this._hash.digest(encoding);
      return new Uint8Array(this._hash.digest());
    }
    copy() {
      const clone = Object.create(CryptoHasher.prototype);
      clone._hash = this._hash.copy();
      return clone;
    }
    reset() { this._hash = crypto.createHash(this._algorithm || "sha256"); }
  }

  class BunFile {
    constructor(pathValue, options = {}) {
      this.path = toPath(pathValue);
      this.name = typeof this.path === "string" ? path.basename(this.path) : String(this.path);
      this.type = options.type || "";
    }
    get size() {
      try { return fs.statSync(this.path).size; } catch { return 0; }
    }
    async exists() {
      try { await fsp.access(this.path); return true; } catch { return false; }
    }
    async stat() { return fsp.stat(this.path); }
    async text() { return fsp.readFile(this.path, "utf8"); }
    async json() { return JSON.parse(await this.text()); }
    async arrayBuffer() {
      const buf = await fsp.readFile(this.path);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    async bytes() { return new Uint8Array(await fsp.readFile(this.path)); }
    stream() { return Readable.toWeb(fs.createReadStream(this.path)); }
    slice(start = 0, end, type) {
      const buf = fs.readFileSync(this.path);
      const sliced = buf.subarray(start, end);
      return new Blob([sliced], { type: type || this.type });
    }
    writer() {
      const self = this;
      const chunks = [];
      const out = new Writable({
        write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
        final(cb) {
          fsp.writeFile(self.path, Buffer.concat(chunks)).then(() => cb(), (err) => cb(err));
        },
      });
      return out;
    }
  }

  class Glob {
    constructor(pattern) { this.pattern = String(pattern); }
    match(input) {
      const source = this.pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "§§")
        .replace(/\*/g, "[^/]*")
        .replace(/§§/g, ".*")
        .replace(/\?/g, "[^/]");
      return new RegExp("^" + source + "$").test(String(input));
    }
    async *scan({ cwd = process.cwd(), onlyFiles = true } = {}) {
      if (typeof fs.globSync === "function") {
        for (const entry of fs.globSync(this.pattern, { cwd, withFileTypes: false })) {
          if (!onlyFiles) { yield entry; continue; }
          try { if (fs.statSync(path.resolve(cwd, entry)).isFile()) yield entry; } catch {}
        }
        return;
      }
      const walk = async function* (dir, rel) {
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const abs = path.join(dir, ent.name);
          const relPath = rel ? rel + "/" + ent.name : ent.name;
          if (ent.isDirectory()) yield* walk(abs, relPath);
          else if (this.match(relPath)) yield relPath;
        }
      }.bind(this);
      yield* walk(path.resolve(cwd), "");
    }
  }

  const semver = {
    parse(v) {
      const m = String(v ?? "").trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
      if (!m) return null;
      return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease: m[4] || null };
    },
    order(a, b) {
      const pa = semver.parse(a), pb = semver.parse(b);
      if (!pa || !pb) return String(a).localeCompare(String(b));
      return pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
    },
    satisfies(version, range) {
      const v = semver.parse(version);
      if (!v) return false;
      const text = String(range ?? "").trim();
      if (!text || text === "*") return true;
      return text.split("||").some((part) => {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        return tokens.every((token) => {
          if (token.startsWith("^")) {
            const p = semver.parse(token.slice(1));
            if (!p) return false;
            const lower = `${p.major}.${p.minor}.${p.patch}`;
            const upper = p.major > 0 ? `${p.major + 1}.0.0` : p.minor > 0 ? `0.${p.minor + 1}.0` : `0.0.${p.patch + 1}`;
            return semver.order(version, lower) >= 0 && semver.order(version, upper) < 0;
          }
          if (token.startsWith(">=")) return semver.order(version, token.slice(2)) >= 0;
          if (token.startsWith("<=")) return semver.order(version, token.slice(2)) <= 0;
          if (token.startsWith(">")) return semver.order(version, token.slice(1)) > 0;
          if (token.startsWith("<")) return semver.order(version, token.slice(1)) < 0;
          if (token.startsWith("=")) return semver.order(version, token.slice(1)) === 0;
          return semver.order(version, token) === 0;
        });
      });
    },
  };

  const Bun = {
    __zliteNodeCompat: true,
    env: process.env,
    argv: process.argv,
    main: process.argv[1] ? path.resolve(process.argv[1]) : "",
    version: "1.5.0-node",
    revision: "node",
    origin: "",
    isMainThread: true,
    TOML: {
      parse(text) {
        const out = {};
        let section = out;
        for (const rawLine of String(text).split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#")) continue;
          if (line.startsWith("[") && line.endsWith("]")) {
            section = out;
            for (const key of line.slice(1, -1).split(".")) {
              section[key] = section[key] || {};
              section = section[key];
            }
            continue;
          }
          const idx = line.indexOf("=");
          if (idx < 0) continue;
          const key = line.slice(0, idx).trim();
          const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
          section[key] = val;
        }
        return out;
      },
    },
    file(pathValue, options) { return new BunFile(pathValue, options); },
    async write(dest, data) {
      const target = typeof dest === "number" ? dest : toPath(dest);
      let buf;
      if (typeof data === "string") buf = Buffer.from(data, "utf8");
      else if (data instanceof Uint8Array) buf = Buffer.from(data);
      else if (data instanceof ArrayBuffer) buf = Buffer.from(data);
      else if (data instanceof Blob || data instanceof Response) buf = Buffer.from(await data.arrayBuffer());
      else if (Array.isArray(data)) buf = Buffer.from(await new Blob(data).arrayBuffer());
      else buf = Buffer.from(String(data ?? ""), "utf8");
      if (typeof target === "number") {
        await new Promise((resolve, reject) => fs.write(target, buf, (err) => err ? reject(err) : resolve()));
      } else {
        await fsp.writeFile(target, buf);
      }
      return buf.byteLength;
    },
    async sleep(ms) { return new Promise((resolve) => setTimeout(resolve, Number(ms) || 0)); },
    sleepSync(seconds) {
      const ms = Math.max(0, Number(seconds) || 0) * 1000;
      if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    deepEquals(a, b) { return util.isDeepStrictEqual(a, b); },
    hash: bunHash,
    CryptoHasher,
    SHA1: class { static hash(data, enc) { return crypto.createHash("sha1").update(typeof data === "string" ? data : Buffer.from(data)).digest(enc || "hex"); } },
    SHA224: class { static hash(data, enc) { return crypto.createHash("sha224").update(typeof data === "string" ? data : Buffer.from(data)).digest(enc || "hex"); } },
    SHA256: class { static hash(data, enc) { return crypto.createHash("sha256").update(typeof data === "string" ? data : Buffer.from(data)).digest(enc || "hex"); } },
    SHA384: class { static hash(data, enc) { return crypto.createHash("sha384").update(typeof data === "string" ? data : Buffer.from(data)).digest(enc || "hex"); } },
    SHA512: class { static hash(data, enc) { return crypto.createHash("sha512").update(typeof data === "string" ? data : Buffer.from(data)).digest(enc || "hex"); } },
    sha(data, enc) { return crypto.createHash("sha256").update(typeof data === "string" ? data : Buffer.from(data)).digest(enc); },
    inspect(value) { return util.inspect(value, { breakLength: Infinity, colors: false, compact: true, depth: Infinity }); },
    stripANSI(value) { return String(value ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ""); },
    which(cmd, options = {}) {
      if (!cmd) return null;
      if (cmd.includes("/")) {
        try { fs.accessSync(cmd, fs.constants.X_OK); return cmd; } catch { return null; }
      }
      const envPath = options.PATH || options.path || process.env.PATH || "";
      for (const dir of envPath.split(path.delimiter)) {
        if (!dir) continue;
        const full = path.join(dir, cmd);
        try { fs.accessSync(full, fs.constants.X_OK); return full; } catch {}
      }
      return null;
    },
    spawn(cmd, options = {}) {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      const stdio = [
        options.stdin === "inherit" ? "inherit" : options.stdin === "ignore" ? "ignore" : "pipe",
        options.stdout === "inherit" ? "inherit" : options.stdout === "ignore" ? "ignore" : "pipe",
        options.stderr === "inherit" ? "inherit" : options.stderr === "ignore" ? "ignore" : "pipe",
      ];
      const child = nodeSpawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: options.env,
        stdio,
        signal: options.signal,
        windowsHide: true,
      });
      const exited = new Promise((resolve) => {
        child.once("exit", (code) => resolve(code ?? -1));
        child.once("error", () => resolve(-1));
      });
      const wrapStream = (stream) => stream ? Readable.toWeb(stream) : undefined;
      const stdinStream = child.stdin ? new Writable({ write(chunk, enc, cb) { child.stdin.write(chunk, enc, cb); } }) : undefined;
      const result = {
        pid: child.pid,
        stdout: wrapStream(child.stdout),
        stderr: wrapStream(child.stderr),
        stdin: stdinStream,
        exited,
        get exitCode() { return child.exitCode; },
        kill(signal) { try { child.kill(signal); } catch {} },
        unref() { child.unref(); return result; },
        ref() { child.ref(); return result; },
        async text() {
          const chunks = [];
          for await (const chunk of (child.stdout || [])) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks).toString("utf8");
        },
      };
      return result;
    },
    spawnSync(cmd, options = {}) {
      const argv = Array.isArray(cmd) ? cmd : [cmd];
      const res = nodeSpawnSync(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: options.env,
        input: options.stdin,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
        encoding: null,
      });
      return {
        success: res.status === 0,
        exitCode: res.status ?? -1,
        signalCode: res.signal,
        stdout: res.stdout ? new Uint8Array(res.stdout) : new Uint8Array(0),
        stderr: res.stderr ? new Uint8Array(res.stderr) : new Uint8Array(0),
        error: res.error,
      };
    },
    secrets: {
      async get() { return null; },
      async set() { throw new Error("Bun.secrets is unavailable under Node"); },
      async delete() {},
    },
    gc() { if (typeof globalThis.gc === "function") globalThis.gc(); },
    randomUUIDv7() {
      const bytes = crypto.randomBytes(16);
      const ms = BigInt(Date.now());
      bytes[0] = Number((ms >> 40n) & 0xffn);
      bytes[1] = Number((ms >> 32n) & 0xffn);
      bytes[2] = Number((ms >> 24n) & 0xffn);
      bytes[3] = Number((ms >> 16n) & 0xffn);
      bytes[4] = Number((ms >> 8n) & 0xffn);
      bytes[5] = Number(ms & 0xffn);
      bytes[6] = (bytes[6] & 0x0f) | 0x70;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = bytes.toString("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
    randomUUIDv5(name, namespace = "6ba7b810-9dad-11d1-80b4-00c04fd430c8") {
      const nsBytes = Buffer.from(String(namespace).replace(/-/g, ""), "hex");
      const hash = crypto.createHash("sha1").update(nsBytes).update(String(name)).digest();
      const bytes = Buffer.from(hash.subarray(0, 16));
      bytes[6] = (bytes[6] & 0x0f) | 0x50;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = bytes.toString("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
    gzipSync(data, options) { return zlib.gzipSync(data, options); },
    gunzipSync(data, options) { return new Uint8Array(zlib.gunzipSync(data, options)); },
    zstdCompressSync(data, options) {
      if (typeof zlib.zstdCompressSync !== "function") throw new Error("zstd unavailable");
      return new Uint8Array(zlib.zstdCompressSync(data, options));
    },
    zstdDecompressSync(data, options) {
      if (typeof zlib.zstdDecompressSync !== "function") throw new Error("zstd unavailable");
      return new Uint8Array(zlib.zstdDecompressSync(data, options));
    },
    concatArrayBuffers(parts, maxLength) {
      const bufs = parts.map((part) => Buffer.from(part));
      const total = maxLength ? Math.min(maxLength, bufs.reduce((sum, b) => sum + b.length, 0)) : undefined;
      const out = Buffer.concat(bufs, total);
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    },
    semver,
    Glob,
    JSONL: {
      parse(text) { return String(text).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); },
      stringify(items) { return items.map((item) => JSON.stringify(item)).join("\n") + "\n"; },
    },
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    serve() { throw new Error("Bun.serve is unavailable under Node"); },
    listen() { throw new Error("Bun.listen is unavailable under Node"); },
    WebSocket: globalThis.WebSocket,
  };

  globalThis.Bun = Bun;
}
