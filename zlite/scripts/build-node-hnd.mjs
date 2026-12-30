#!/usr/bin/env bun
import { build } from "bun";
import { mkdirSync, rmSync, copyFileSync, chmodSync } from "node:fs";
import { resolve } from "node:path";
import { buildWorker, workerOutputPath } from "./build-worker.mjs";

const root = resolve(import.meta.dir, "..");
const outdir = resolve(root, "dist/node-hnd");
const shim = (name) => resolve(root, "scripts/hnd-node/shims", name);
const omptypeSrc = resolve(root, "node_modules/@oh-my-pi/omptype/src");

mkdirSync(outdir, { recursive: true });

const aliasPlugin = {
  name: "hnd-node-aliases",
  setup(b) {
    b.onResolve({ filter: /^bun:sqlite$/ }, () => ({ path: shim("bun-sqlite.mjs") }));
    b.onResolve({ filter: /^bun:ffi$/ }, () => ({ path: shim("bun-ffi.mjs") }));
    b.onResolve({ filter: /^bun$/ }, () => ({ path: shim("bun-builtin.mjs") }));
    b.onResolve({ filter: /^ws$/ }, () => ({ path: shim("ws.mjs") }));
    b.onResolve({ filter: /^@oh-my-pi\/omptype$/ }, () => ({ path: resolve(omptypeSrc, "index.ts") }));
    b.onResolve({ filter: /^@oh-my-pi\/omptype\/(.+)$/ }, (args) => ({ path: resolve(omptypeSrc, args.path.slice("@oh-my-pi/omptype/".length) + ".ts") }));
    b.onResolve({ filter: /^@oh-my-pi\/pi-natives(\/.*)?$/ }, () => ({ path: shim("pi-natives.mjs") }));
    b.onResolve({ filter: /^\.\/omp-browser\.mjs$/ }, () => ({ path: shim("omp-browser.mjs") }));
    b.onResolve({ filter: /^\.\/login\.mjs$/ }, () => ({ path: shim("login.mjs") }));
  },
};

const result = await build({
  entrypoints: [resolve(root, "scripts/hnd-node/hnd-node-entry.mjs")],
  outdir,
  naming: "hnd-node.mjs",
  format: "esm",
  target: "node",
  minify: false,
  sourcemap: "none",
  plugins: [aliasPlugin],
  throw: false,
});

if (!result.success) {
  for (const message of result.logs) {
    console.error(message.message ?? message);
  }
  process.exit(1);
}
for (const output of result.outputs) {
  console.log(`${output.path} ${output.size} bytes`);
}

// The HND0 service runs the worker from /opt/zlite-hnd/bin/zproxy-gemini-remote
// (ZPROXY_GEMINI_REMOTE_BIN). Build it from source next to the bundle so the deployed
// worker always matches this commit instead of a loose copy of bin/zproxy-gemini-remote.
await buildWorker(["linux-x64"]);
const workerOut = resolve(outdir, "zproxy-gemini-remote");
copyFileSync(workerOutputPath("linux-x64"), workerOut);
chmodSync(workerOut, 0o755);
console.log(workerOut + " worker built from source");
