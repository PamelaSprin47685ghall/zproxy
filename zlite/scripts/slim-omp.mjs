#!/usr/bin/env bun
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, lstatSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
const ROOT = process.cwd();
const NM = join(ROOT, "node_modules");
const DRY_RUN = process.argv.includes("--dry-run");
const DROP_PUPPETEER = process.argv.includes("--drop-puppeteer");
const SKIP_ROOT_DIRS = new Set(["node_modules", "build", "dist", "scripts", ".git"]);
const CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".json", ".txt"];
function dirStats(dir) {
  let bytes = 0; let files = 0; const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop(); let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const d of entries) {
      const p = join(cur, d["name"]);
      if (d["isDirectory"]()) stack.push(p);
      else if (d["isFile"]()) { files++; try { bytes += statSync(p).size; } catch {} }
    }
  }
  return { bytes, files };
}
const STUB_INDEX = [
  "const heldLocks = new Set();",
  "export const ProcessStatus = Object.freeze({ Running: \"running\", Exited: \"exited\", Stopped: \"stopped\", Zombie: \"zombie\" });",
  "export class Process { static fromPath() { return []; } static fromPid() { return null; } static current() { return null; } kill() { return false; } terminate() { return false; } wait() { return 0; } }",
  "export class FileLock { constructor(p) { this.lockPath = p; this.released = false; } static tryAcquire(p) { if (heldLocks.has(p)) return null; heldLocks.add(p); return new FileLock(p); } static isHeld(p) { return heldLocks.has(p); } release() { if (!this.released) { this.released = true; heldLocks.delete(this.lockPath); } } unlock() { this.release(); } [Symbol.dispose]() { this.release(); } }",
  "export class NativeOAuthCallback { constructor() { throw new Error(\"NativeOAuthCallback is unavailable in zlite\"); } }",
  "export function renderMermaidAscii(x) { return String(x ?? \"\"); }",
  "export function appleFmAvailability() { return { available: false, reason: \"stubbed-in-zlite\" }; }",
  "export function appleFmCancel() {}",
  "export async function appleFmGenerate() { throw new Error(\"Apple Foundation Models unavailable in zlite\"); }",
].join(String.fromCharCode(10)) + String.fromCharCode(10);
const STUB_PATH = "export function expandWindowsLongPath(p) { return p; }" + String.fromCharCode(10);
const STUB_SQLITE_LOCKS = "export function installSqliteLockShim() { return false; }" + String.fromCharCode(10);
const STUB_EMPTY = "export {};" + String.fromCharCode(10);
const NATIVE_STUBS = [
  ["native/index.js", STUB_INDEX],
  ["native/path.js", STUB_PATH],
  ["native/sqlite-locks.js", STUB_SQLITE_LOCKS],
  ["native/desktop.js", STUB_EMPTY],
  ["native/clipboard.js", STUB_EMPTY],
  ["native/vcs.js", STUB_EMPTY],
  ["native/file-poll.js", STUB_EMPTY],
];
function writeNativeStubs() {
  const pkgDir = join(NM, "@oh-my-pi", "pi-natives");
  if (!existsSync(pkgDir)) return [];
  const written = [];
  if (!DRY_RUN) {
    const nativeDir = join(pkgDir, "native");
    rmSync(nativeDir, { recursive: true, force: true });
    mkdirSync(nativeDir, { recursive: true });
    for (const [rel, body] of NATIVE_STUBS) {
      const target = join(pkgDir, rel);
      writeFileSync(target, body, "utf8");
      written.push(relative(ROOT, target));
    }
    const pkgJsonPath = join(pkgDir, "package.json");
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    delete pkg.optionalDependencies;
    pkg.main = "./native/index.js";
    pkg.exports = {
      ".": { import: "./native/index.js", default: "./native/index.js" },
      "./path": { import: "./native/path.js", default: "./native/path.js" },
      "./sqlite-locks": { import: "./native/sqlite-locks.js", default: "./native/sqlite-locks.js" },
      "./desktop": { import: "./native/desktop.js", default: "./native/desktop.js" },
      "./clipboard": { import: "./native/clipboard.js", default: "./native/clipboard.js" },
      "./vcs": { import: "./native/vcs.js", default: "./native/vcs.js" },
      "./file-poll": { import: "./native/file-poll.js", default: "./native/file-poll.js" },
      "./THIRD-PARTY-NOTICES.txt": "./THIRD-PARTY-NOTICES.txt",
    };
    writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + String.fromCharCode(10), "utf8");
  } else {
    for (const [rel] of NATIVE_STUBS) written.push(relative(ROOT, join(pkgDir, rel)));
  }
  return written;
}
function findRootEntries(dir, out = []) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const nm = d["name"];
    if (d["isDirectory"]()) {
      if (dir === ROOT && SKIP_ROOT_DIRS.has(nm)) continue;
      findRootEntries(join(dir, nm), out);
    } else if (d["isFile"]() && CODE_EXTS.has(extname(nm))) {
      out.push(join(dir, nm));
    }
  }
  return out;
}
function tryFileCandidates(base) {
  for (const ext of RESOLVE_EXTS) {
    const p = base + ext;
    try { if (statSync(p)["isFile"]()) return p; } catch {}
  }
  if (base.endsWith(".js")) {
    const tsBase = base.slice(0, -3);
    for (const ext of [".ts", ".tsx", ".mts"]) {
      const p = tsBase + ext;
      try { if (statSync(p)["isFile"]()) return p; } catch {}
    }
  }
  try {
    if (statSync(base)["isDirectory"]()) {
      for (const idx of ["index.ts", "index.tsx", "index.mts", "index.js", "index.mjs", "index.cjs"]) {
        const p = join(base, idx);
        try { if (statSync(p)["isFile"]()) return p; } catch {}
      }
    }
  } catch {}
  return null;
}
function pkgRootFor(filePath) {
  const rel = relative(NM, filePath);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.replaceAll(String.fromCharCode(92), "/").split("/");
  if (parts[0].startsWith("@") && parts.length >= 2) return join(NM, parts[0], parts[1]);
  return join(NM, parts[0]);
}
function parseBareSpecifier(spec) {
  if (spec.startsWith("@")) {
    const i = spec.indexOf("/");
    if (i === -1) return { pkgName: spec, subpath: "." };
    const j = spec.indexOf("/", i + 1);
    if (j === -1) return { pkgName: spec, subpath: "." };
    return { pkgName: spec.slice(0, j), subpath: "." + spec.slice(j) };
  }
  const i = spec.indexOf("/");
  if (i === -1) return { pkgName: spec, subpath: "." };
  return { pkgName: spec.slice(0, i), subpath: "." + spec.slice(i) };
}
function pickExportTarget(target) {
  if (typeof target === "string") return target;
  if (Array.isArray(target)) { for (const item of target) { const p = pickExportTarget(item); if (p) return p; } return null; }
  if (!target || typeof target !== "object") return null;
  for (const k of ["bun", "import", "module", "default", "require"]) {
    if (k in target) {
      const picked = pickExportTarget(target[k]);
      if (picked) return picked;
    }
  }
  return null;
}
function matchExports(exportsField, subpath) {
  if (typeof exportsField === "string") return subpath === "." ? exportsField : null;
  if (!exportsField || typeof exportsField !== "object") return null;
  if (subpath in exportsField) return pickExportTarget(exportsField[subpath]);
  for (const [pattern, val] of Object.entries(exportsField)) {
    const star = pattern.indexOf("*");
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      const mid = subpath.slice(prefix.length, subpath.length - suffix.length);
      const target = pickExportTarget(val);
      if (target) return target.replaceAll("*", mid);
    }
  }
  return null;
}
function findPackageDir(pkgName, fromFile) {
  let dir = dirname(fromFile);
  while (true) {
    const candidate = join(dir, "node_modules", pkgName);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const top = join(NM, pkgName);
  return existsSync(top) ? top : null;
}
function resolveSpecifier(spec, fromFile) {
  if (!spec || spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") return null;
  if (DROP_PUPPETEER && (spec === "puppeteer-core" || spec.startsWith("puppeteer-core/") || spec.startsWith("@puppeteer/"))) return null;
  if (spec.startsWith("./") || spec.startsWith("../")) return tryFileCandidates(resolve(dirname(fromFile), spec));
  if (isAbsolute(spec)) return tryFileCandidates(spec);
  const { pkgName, subpath } = parseBareSpecifier(spec);
  const pkgDir = findPackageDir(pkgName, fromFile);
  if (!pkgDir) return null;
  const pkgJsonPath = join(pkgDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (pkg.exports) {
        const mapped = matchExports(pkg.exports, subpath);
        if (mapped) { const r = tryFileCandidates(join(pkgDir, mapped)); if (r) return r; }
      }
      if (subpath === ".") {
        for (const field of [pkg.module, pkg.main]) {
          if (typeof field === "string") { const r = tryFileCandidates(join(pkgDir, field)); if (r) return r; }
        }
      }
    } catch {}
  }
  return tryFileCandidates(join(pkgDir, subpath === "." ? "" : subpath));
}
function scanFileImports(filePath) {
  const ext = extname(filePath);
  if (!CODE_EXTS.has(ext)) return [];
  let src = readFileSync(filePath, "utf8"); if (src.startsWith("#!")) { const nl = src.indexOf(String.fromCharCode(10)); src = nl === -1 ? "" : src.slice(nl + 1); }
  const loader = ext === ".ts" || ext === ".mts" || ext === ".cts" ? "ts" : ext === ".tsx" ? "tsx" : ext === ".jsx" ? "jsx" : "js";
  const specs = new Set();
  try {
    const tr = new Bun.Transpiler({ loader });
    for (const imp of tr.scanImports(src)) { if (imp?.path) specs.add(imp.path); }
  } catch (err) { console.error("scanImports failed:", filePath, err?.message || err); }
  return [...specs];
}
function collectReachable() {
  const entries = findRootEntries(ROOT);
  const keep = new Set(); const keptPkgs = new Set(); const visited = new Set(); const queue = [...entries];
  const piNativesDir = join(NM, "@oh-my-pi", "pi-natives");
  if (existsSync(piNativesDir)) {
    keptPkgs.add(piNativesDir);
    keep.add(join(piNativesDir, "package.json"));
    for (const [rel] of NATIVE_STUBS) keep.add(join(piNativesDir, rel));
  }
  while (queue.length > 0) {
    const file = queue.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const inNM = !relative(NM, file).startsWith("..");
    if (inNM) {
      keep.add(file);
      const pkgDir = pkgRootFor(file);
      if (pkgDir) { keptPkgs.add(pkgDir); const pj = join(pkgDir, "package.json"); if (existsSync(pj)) keep.add(pj); }
    }
    for (const spec of scanFileImports(file)) {
      const resolved = resolveSpecifier(spec, file);
      if (!resolved) continue;
      if (!relative(NM, resolved).startsWith("..") && !visited.has(resolved)) queue.push(resolved);
    }
  }
  return { entries: entries.length, keep, keptPkgs };
}
function pruneNodeModules(keep) {
  let removedFiles = 0; let removedBytes = 0; let removedDirs = 0;
  function walk(dir) {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return true; }
    let empty = true;
    for (const d of entries) {
      const p = join(dir, d["name"]);
      if (d["isDirectory"]()) {
        if (walk(p)) { removedDirs++; if (!DRY_RUN) rmSync(p, { recursive: true, force: true }); }
        else empty = false;
      } else if (d["isFile"]() || d["isSymbolicLink"]()) {
        if (keep.has(p)) empty = false;
        else { removedFiles++; try { const st = lstatSync(p); if (st["isFile"]()) removedBytes += st.size; } catch {} if (!DRY_RUN) rmSync(p, { force: true }); }
      }
    }
    return empty;
  }
  walk(NM);
  return { removedFiles, removedBytes, removedDirs };
}
const before = dirStats(NM);
const stubsWritten = writeNativeStubs();
const { entries, keep, keptPkgs } = collectReachable();
const pruned = pruneNodeModules(keep);
const after = DRY_RUN ? { bytes: before.bytes - pruned.removedBytes, files: before.files - pruned.removedFiles } : dirStats(NM);
console.log(JSON.stringify({ dryRun: DRY_RUN, dropPuppeteer: DROP_PUPPETEER, entries, stubsWritten, keptFiles: keep.size, keptPackages: [...keptPkgs].map(p => relative(NM, p)).sort(), before, after, savedBytes: before.bytes - after.bytes, removed: pruned }, null, 2));
