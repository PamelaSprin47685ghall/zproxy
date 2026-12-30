#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runGeminiRemoteLogin } from "./gemini-remote-login.mjs";
import { closeOmpBrowser, openWithOmpBrowser } from "./omp-browser.mjs";
import { resolveWorkerBinary } from "./worker-path.mjs";

export async function runLoginCli(rawArgv = [], { workerBin: injectedWorkerBin, authDb: injectedAuthDb } = {}) {
  const argv = [...rawArgv];
  const isHelp = argv.includes("--help") || argv.includes("-h");
  const defaultAuthDb = injectedAuthDb || process.env.ZPROXY_AUTH_DB || join(homedir(), ".omp", "agent", "agent.db");
  const workerBin = injectedWorkerBin || (isHelp ? "" : await resolveWorkerBinary());
  if (!isHelp && !argv.includes("--auth-db") && !argv.includes("--config")) argv.push("--auth-db", defaultAuthDb);
  if (!isHelp && !argv.includes("--binary") && workerBin && existsSync(workerBin)) argv.push("--binary", workerBin);
  const controller = new AbortController();
  try {
    await runGeminiRemoteLogin(argv, {
      openBrowser: (url) => openWithOmpBrowser(url, { signal: controller.signal }),
    });
  } finally {
    controller.abort();
    await closeOmpBrowser();
  }
}

if (import.meta.main) {
  await runLoginCli(process.argv.slice(2));
}
