#!/usr/bin/env bun
// Build the zproxy-gemini-remote Go worker from source.
//
// Sources:
//   - overlay: <repo>/plugins/omp/gemini-remote (this repository, same commit)
//   - upstream protocol library: gemini-desktop-linux at the commit pinned in zlite/worker-pin.json
// The worker is never taken from a loose prebuilt binary (bin/, build/workers/): that is how a
// stale Dec-25 worker slipped into the HND0 node build and brought back the truncation bug.
//
// Usage: bun scripts/build-worker.mjs [target ...]
//   targets: linux-x64 (default) linux-arm64 darwin-x64 darwin-arm64 windows-x64
// Output: build/workers/zproxy-gemini-remote-<target>[.exe] and build/workers/zproxy-gemini-remote-<target>.json
// Env:
//   ZLITE_GO                  Go toolchain binary (must report worker-pin.json goVersion)
//   ZLITE_WORKER_UPSTREAM_DIR existing gemini-desktop-linux checkout/snapshot (otherwise fetched into build/upstream)
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ZLITE = resolve(import.meta.dir, "..");
const REPO = resolve(ZLITE, "..");
const OVERLAY = join(REPO, "plugins", "omp", "gemini-remote");
const PIN = JSON.parse(readFileSync(join(ZLITE, "worker-pin.json"), "utf8"));
const OUT = join(ZLITE, "build", "workers");

const TARGETS = {
  "linux-x64": { GOOS: "linux", GOARCH: "amd64", GOAMD64: "v1" },
  "linux-arm64": { GOOS: "linux", GOARCH: "arm64" },
  "darwin-x64": { GOOS: "darwin", GOARCH: "amd64", GOAMD64: "v1" },
  "darwin-arm64": { GOOS: "darwin", GOARCH: "arm64" },
  "windows-x64": { GOOS: "windows", GOARCH: "amd64", GOAMD64: "v1" },
};

function run(cmd, opts = {}) {
  const p = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  if (p.status !== 0) {
    throw new Error(`command failed (${p.status}): ${cmd.join(" ")}\n${p.stderr || p.stdout || ""}`);
  }
  return (p.stdout || "").trim();
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function findGo() {
  const go = process.env.ZLITE_GO || "go";
  const version = run([go, "version"]);
  // Compare the full release string, not just the numeric version: a distribution rebuild such as
  // "go1.27.5-X:nodwarf5" has the same version number but compiles a different binary (it does not
  // reproduce the pinned sha256). A GOEXPERIMENT set in the environment changes the output too.
  const release = version.split(/\s+/)[2] || "";
  const want = PIN.goRelease || "go" + PIN.goVersion;
  if (release !== want) {
    throw new Error(`worker build needs the official Go toolchain ${want} (pinned for reproducibility), got: ${version}. Set ZLITE_GO to an official ${want} toolchain.`);
  }
  const experiment = run([go, "env", "GOEXPERIMENT"], { env: { ...process.env, GOENV: "off" } });
  if (experiment !== "") {
    throw new Error(`worker build needs GOEXPERIMENT unset (pinned toolchain ${want}), got GOEXPERIMENT=${experiment}`);
  }
  return go;
}

function upstreamSource() {
  const commit = PIN.upstream.commit;
  const supplied = process.env.ZLITE_WORKER_UPSTREAM_DIR;
  if (supplied) {
    const dir = resolve(supplied);
    if (!existsSync(join(dir, "go.mod"))) throw new Error("ZLITE_WORKER_UPSTREAM_DIR is not a gemini-desktop-linux tree: " + dir);
    const marker = join(dir, "SOURCE_COMMIT");
    if (existsSync(marker)) {
      const got = readFileSync(marker, "utf8").trim();
      if (got !== commit) throw new Error(`upstream snapshot is ${got}, pinned ${commit}`);
    } else {
      const head = run(["git", "-C", dir, "rev-parse", "HEAD"]);
      if (head !== commit) throw new Error(`upstream checkout is ${head}, pinned ${commit}`);
    }
    return dir;
  }
  const dir = join(ZLITE, "build", "upstream", "gemini-desktop-linux-" + commit.slice(0, 12));
  if (existsSync(join(dir, "go.mod"))) return dir;
  mkdirSync(dirname(dir), { recursive: true });
  const tmp = mkdtempSync(join(dirname(dir), ".fetch-"));
  try {
    run(["git", "init", "-q", tmp]);
    run(["git", "-C", tmp, "fetch", "-q", "--depth", "1", PIN.upstream.repository, commit]);
    run(["git", "-C", tmp, "checkout", "-q", "FETCH_HEAD"]);
    const head = run(["git", "-C", tmp, "rev-parse", "HEAD"]);
    if (head !== commit) throw new Error(`fetched ${head}, pinned ${commit}`);
    rmSync(join(tmp, ".git"), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    cpSync(tmp, dir, { recursive: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return dir;
}

function stage(upstream) {
  if (!existsSync(join(OVERLAY, "cmd", "zproxy-gemini-remote", "main.go"))) {
    throw new Error("worker overlay missing (build from a checkout of the zproxy repository): " + OVERLAY);
  }
  const work = mkdtempSync(join(tmpdir(), "zlite-worker-"));
  for (const name of readdirSync(upstream)) {
    if (name === "cmd" || name === ".git") continue;
    symlinkSync(join(upstream, name), join(work, name));
  }
  mkdirSync(join(work, "cmd"));
  const upstreamCmd = join(upstream, "cmd");
  if (existsSync(upstreamCmd)) {
    for (const name of readdirSync(upstreamCmd)) symlinkSync(join(upstreamCmd, name), join(work, "cmd", name));
  }
  const overlayCmd = join(OVERLAY, "cmd");
  for (const name of readdirSync(overlayCmd)) {
    if (existsSync(join(work, "cmd", name))) throw new Error("overlay would replace upstream cmd/" + name);
    cpSync(join(overlayCmd, name), join(work, "cmd", name), { recursive: true });
  }
  return work;
}

function overlayDigest() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(OVERLAY);
  const h = createHash("sha256");
  for (const f of files.sort()) h.update(f.slice(OVERLAY.length) + "\0" + sha256(f) + "\n");
  return h.digest("hex");
}

export function workerOutputPath(target) {
  return join(OUT, "zproxy-gemini-remote-" + target + (target.startsWith("windows") ? ".exe" : ""));
}

export function buildWorker(targets = ["linux-x64"]) {
  const go = findGo();
  const upstream = upstreamSource();
  mkdirSync(OUT, { recursive: true });
  const results = [];
  for (const target of targets) {
    const spec = TARGETS[target];
    if (!spec) throw new Error("unknown worker target: " + target);
    const work = stage(upstream);
    const out = workerOutputPath(target);
    // Never reuse a previous output: if the compile fails, no stale binary may be left behind.
    rmSync(out, { force: true });
    rmSync(out + ".json", { force: true });
    try {
      const env = {
        ...process.env,
        GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOFLAGS: "", CGO_ENABLED: "0",
        GOOS: spec.GOOS, GOARCH: spec.GOARCH,
      };
      if (spec.GOAMD64) env.GOAMD64 = spec.GOAMD64; else delete env.GOAMD64;
      delete env.GOEXPERIMENT;
      const ldflags = `${PIN.ldflags} -X main.upstreamVersion=${PIN.upstreamVersionStamp}`;
      run([go, "build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=" + ldflags, "-o", out, "./cmd/zproxy-gemini-remote"], { cwd: work, env });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    if (!target.startsWith("windows")) chmodSync(out, 0o755);
    const bytes = readFileSync(out);
    if (PIN.requiredSymbol && !bytes.includes(Buffer.from(PIN.requiredSymbol))) {
      throw new Error(`built worker ${out} lacks ${PIN.requiredSymbol}: stale or wrong worker source`);
    }
    const digest = sha256(out);
    const expected = PIN.expectedSha256?.[target];
    const manifest = {
      target, sha256: digest, bytes: bytes.length,
      upstreamCommit: PIN.upstream.commit, upstreamVersionStamp: PIN.upstreamVersionStamp,
      overlaySha256: overlayDigest(), goVersion: PIN.goVersion,
      goRelease: PIN.goRelease || "go" + PIN.goVersion,
      matchesPinnedSha256: expected ? expected === digest : null,
    };
    writeFileSync(out + ".json", JSON.stringify(manifest, null, 2) + "\n");
    if (expected && expected !== digest) {
      rmSync(out, { force: true });
      rmSync(out + ".json", { force: true });
      throw new Error(`${target} worker sha256 ${digest} differs from pinned ${expected} (zlite/worker-pin.json); refusing to ship a non-reproducible worker`);
    }
    console.log(`worker ${target}: ${out} sha256=${digest}${expected ? (expected === digest ? " (matches pin)" : " (DIFFERS from pin)") : ""}`);
    results.push(manifest);
  }
  return results;
}

if (import.meta.main) {
  const targets = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  buildWorker(targets.length ? targets : ["linux-x64"]);
}
