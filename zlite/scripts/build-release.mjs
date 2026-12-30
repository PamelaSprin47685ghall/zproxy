#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildWorker, workerOutputPath } from "./build-worker.mjs";
const ROOT = process.cwd();
const DIST = join(ROOT, "dist");
const TARGETS = [
  { id: "linux-x64", bunTarget: "bun-linux-x64", worker: "zproxy-gemini-remote-linux-x64", outfile: "zlite-linux-x64" },
  { id: "linux-arm64", bunTarget: "bun-linux-arm64", worker: "zproxy-gemini-remote-linux-arm64", outfile: "zlite-linux-arm64" },
  { id: "darwin-x64", bunTarget: "bun-darwin-x64", worker: "zproxy-gemini-remote-darwin-x64", outfile: "zlite-darwin-x64" },
  { id: "darwin-arm64", bunTarget: "bun-darwin-arm64", worker: "zproxy-gemini-remote-darwin-arm64", outfile: "zlite-darwin-arm64" },
  { id: "windows-x64", bunTarget: "bun-windows-x64", worker: "zproxy-gemini-remote-windows-x64.exe", outfile: "zlite-windows-x64.exe" },
];
const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const selected = only.length > 0 ? TARGETS.filter((t) => only.includes(t.id)) : TARGETS;
if (selected.length === 0) throw new Error("No matching targets for: " + only.join(", "));
mkdirSync(DIST, { recursive: true });
// Always rebuild each embedded worker from source (repo overlay + pinned upstream).
// Never embed a loose prebuilt worker: a stale one reintroduced the truncation bug.
await buildWorker(selected.map((t) => t.id));
const results = [];
const sums = [];
for (const t of selected) {
  const workerPath = workerOutputPath(t.id);
  if (!existsSync(workerPath)) throw new Error("Worker build produced no binary: " + workerPath);
  const outPath = join(DIST, t.outfile);
  // Do NOT pass --windows-hide-console: Windows double-click needs the live log console.
  const cmd = [
    process.execPath, "build", "--compile", "--minify",
    "--target=" + t.bunTarget,
    "--asset", workerPath,
    "--outfile", outPath,
    join(ROOT, "server.mjs"),
  ];
  const proc = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    const err = new TextDecoder().decode(proc.stderr) || new TextDecoder().decode(proc.stdout);
    throw new Error("Build failed for " + t.id + " (exit " + proc.exitCode + "): " + err);
  }
  const bytes = readFileSync(outPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const size = statSync(outPath).size;
  sums.push(sha256 + "  " + t.outfile);
  results.push({ id: t.id, outfile: t.outfile, size, sha256, worker: t.worker });
  console.log("built " + t.outfile + " (" + size + " bytes) sha256=" + sha256.slice(0, 12));
}
if (only.length === 0) {
  writeFileSync(join(DIST, "SHA256SUMS"), sums.join(String.fromCharCode(10)) + String.fromCharCode(10), "utf8");
}
console.log(JSON.stringify({ count: results.length, results }, null, 2));
