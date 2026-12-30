import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const DEFAULT_WORKER_BASE = "zproxy-gemini-remote";

export function workerBinaryFilename(platform = process.platform) {
  return platform === "win32" ? DEFAULT_WORKER_BASE + ".exe" : DEFAULT_WORKER_BASE;
}

export function isCompiledBinary({ metaUrl = import.meta.url, execPath = process.execPath } = {}) {
  if (typeof metaUrl === "string" && (metaUrl.includes("/$bunfs/") || metaUrl.includes("~BUN/"))) return true;
  const base = (execPath || "").toLowerCase();
  if (base === "node" || base.endsWith("/node") || base.endsWith("\\node.exe")) return false;
  return !base.endsWith("/bun") && !base.endsWith("\\bun.exe") && base !== "bun";
}

function getCacheDir(platform = process.platform) {
  const candidates = [];
  if (platform === "win32") {
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "zlite", "bin"));
    candidates.push(join(homedir(), "AppData", "Local", "zlite", "bin"));
  } else if (platform === "darwin") {
    candidates.push(join(homedir(), "Library", "Caches", "zlite", "bin"));
  } else {
    if (process.env.XDG_CACHE_HOME) candidates.push(join(process.env.XDG_CACHE_HOME, "zlite", "bin"));
    candidates.push(join(homedir(), ".cache", "zlite", "bin"));
  }
  candidates.push(join(tmpdir(), "zlite-bin"));
  for (const dir of candidates) {
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; } catch {}
  }
  return tmpdir();
}

function findEmbeddedWorker(embeddedFiles, platform = process.platform) {
  if (!Array.isArray(embeddedFiles) || embeddedFiles.length === 0) return null;
  const exact = workerBinaryFilename(platform);
  for (const file of embeddedFiles) {
    const name = typeof file?.name === "string" ? file.name : "";
    const base = name.split(/[/\\]/).pop() || name;
    if (base === exact || base.startsWith(DEFAULT_WORKER_BASE + "-") || base === DEFAULT_WORKER_BASE) return file;
  }
  return null;
}

async function extractEmbeddedWorker(blob, platform = process.platform) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const ext = platform === "win32" ? ".exe" : "";
  const target = join(getCacheDir(platform), DEFAULT_WORKER_BASE + "-" + hash + ext);
  if (existsSync(target)) {
    try {
      if (statSync(target).size === bytes.byteLength) {
        if (platform !== "win32") try { chmodSync(target, 0o755); } catch {}
        return target;
      }
    } catch {}
  }
  const tmp = target + ".tmp." + process.pid + "." + Date.now();
  writeFileSync(tmp, bytes, { mode: 0o755 });
  if (platform !== "win32") try { chmodSync(tmp, 0o755); } catch {}
  renameSync(tmp, target);
  if (platform !== "win32") try { chmodSync(target, 0o755); } catch {}
  return target;
}

export async function resolveWorkerBinary({
  env = process.env,
  embeddedFiles = typeof Bun !== "undefined" ? Bun.embeddedFiles : undefined,
  execPath = process.execPath,
  baseDir = import.meta.dir || import.meta.dirname || process.cwd(),
  platform = process.platform,
  compiled = isCompiledBinary({ execPath }),
} = {}) {
  const envBin = typeof env?.ZPROXY_GEMINI_REMOTE_BIN === "string" ? env.ZPROXY_GEMINI_REMOTE_BIN.trim() : "";
  if (envBin) return envBin;
  const filename = workerBinaryFilename(platform);
  if (compiled) {
    const embedded = findEmbeddedWorker(embeddedFiles, platform);
    if (embedded) return await extractEmbeddedWorker(embedded, platform);
    const nextToExec = resolve(dirname(execPath), "bin", filename);
    if (existsSync(nextToExec)) return nextToExec;
    const flatNextToExec = resolve(dirname(execPath), filename);
    if (existsSync(flatNextToExec)) return flatNextToExec;
  }
  return resolve(baseDir, "bin", filename);
}
