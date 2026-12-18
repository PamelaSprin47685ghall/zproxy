#!/usr/bin/env bun
// Sign in to Gemini Web (browser window, CDP/BiDi browser debug port, or cookie import)
// and store the verified OAuth credential directly in OMP's agent.db — identical to
// every other provider in zproxy.
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import * as readline from "node:readline";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import {
  GEMINI_WEB_PROVIDER,
  WEB_XML_PROVIDER,
  captureGeminiWebBrowserCookies,
  createGeminiWebOAuthProvider,
  encodeGeminiWebCredential,
  hasDesktopDisplay,
} from "./gemini-web-auth.mjs";
import { createGeminiWebWorker, defaultGeminiWebBinary } from "./gemini-web-worker.mjs";
import { validateConfig } from "./remote.mjs";

function usage() {
  return `Usage:
  bun gemini-web-login.mjs --config remote.json [options]
  bun gemini-web-login.mjs --auth-db /path/to/agent.db [options]

Options:
  --config PATH        Read authDatabase (and optional geminiWeb.proxy/binary) from remote.json
  --auth-db PATH       Write directly to this OMP agent.db SQLite file
  --via USER@HOST      Sign in using a local browser window, then import over SSH stdin into the remote server
  --remote-omp PATH    Remote OMP directory when using --via (default /opt/zproxy/omp)
  --remote-config PATH Remote omp.json path when using --via (default /etc/zproxy/omp.json)
  --cdp ADDRESS        Read cookies from a running browser debug port (e.g. 127.0.0.1:9222)
  --cookie-file PATH   Import a Playwright storage-state.json, cookie JSON, or cookies.txt file
  --stdin-cookies      Read raw cookie JSON/header from stdin (used internally by --via)
  --paste              Paste a Cookie header or DevTools "Copy as cURL" command via stdin
  --authuser N         Account index (/u/N) when a browser holds multiple Google accounts (default 0)
  --proxy URL          Optional HTTP/HTTPS/SOCKS proxy for Gemini Web verification
  --binary PATH        Override the zproxy-gemini-web Go worker executable
  --list               List Gemini Web accounts stored in agent.db (never prints cookies)
  --logout EMAIL_OR_ID Remove a stored Gemini Web account from agent.db
  --help               Show this help
`;
}

export function parseLoginArgs(argv) {
  const options = {
    authUser: 0, proxy: "", paste: false, stdinCookies: false, list: false,
    remoteOmp: "/opt/zproxy/omp", remoteConfig: "/etc/zproxy/omp.json",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}.`);
      return argv[++i];
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--config") options.config = next();
    else if (arg === "--auth-db") options.authDb = next();
    else if (arg === "--via") options.via = next();
    else if (arg === "--remote-omp") options.remoteOmp = next();
    else if (arg === "--remote-config") options.remoteConfig = next();
    else if (arg === "--cdp") options.cdp = next();
    else if (arg === "--cookie-file") options.cookieFile = next();
    else if (arg === "--stdin-cookies") options.stdinCookies = true;
    else if (arg === "--paste") options.paste = true;
    else if (arg === "--authuser") {
      const n = Number.parseInt(next(), 10);
      if (!Number.isInteger(n) || n < 0) throw new Error("Invalid --authuser index.");
      options.authUser = n;
    } else if (arg === "--proxy") options.proxy = next();
    else if (arg === "--binary") options.binary = next();
    else if (arg === "--list") options.list = true;
    else if (arg === "--logout") options.logout = next();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((resolveLine, rejectLine) => {
      rl.once("SIGINT", () => rejectLine(new Error("Login cancelled.")));
      rl.question(question, answer => resolveLine(answer));
    });
  } finally {
    rl.close();
  }
}

async function readAllStdin(limit = 4 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > limit) throw new Error("Stdin cookie payload exceeds 4 MiB limit.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8").trim();
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function runViaSsh(options, deps = {}) {
  const target = options.via.trim();
  if (!target || /[\s\u0000-\u001f]/.test(target)) throw new Error("Invalid --via SSH target.");
  const remoteBin = `${options.remoteOmp.replace(/\/+$/, "")}/bin/bun`;
  const remoteScript = `${options.remoteOmp.replace(/\/+$/, "")}/gemini-web-login.mjs`;
  const remoteArgs = [remoteBin, remoteScript, "--config", options.remoteConfig];

  if (options.list) {
    remoteArgs.push("--list");
    const proc = Bun.spawn(["ssh", target, remoteArgs.map(shellQuote).join(" ")], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`Remote --list failed with exit code ${code}.`);
    return;
  }
  if (options.logout) {
    remoteArgs.push("--logout", options.logout);
    const proc = Bun.spawn(["ssh", target, remoteArgs.map(shellQuote).join(" ")], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`Remote --logout failed with exit code ${code}.`);
    return;
  }

  let rawCookies;
  if (options.cookieFile) {
    rawCookies = await readFile(resolve(options.cookieFile), "utf8");
  } else {
    const capture = deps.captureBrowser ?? captureGeminiWebBrowserCookies;
    rawCookies = await capture({
      onProgress: message => process.stdout.write(`${message}\n`),
    });
  }
  if (!rawCookies || !rawCookies.trim()) throw new Error("No Gemini Web cookies were captured.");

  remoteArgs.push("--stdin-cookies", "--authuser", String(options.authUser));
  if (options.proxy) remoteArgs.push("--proxy", options.proxy);
  process.stdout.write(`Verifying session on ${target} and saving into remote agent.db...\n`);
  const proc = Bun.spawn(["ssh", target, remoteArgs.map(shellQuote).join(" ")], {
    stdin: new Response(rawCookies),
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`Remote import on ${target} failed with exit code ${code}.`);
}

export async function runGeminiWebLogin(argv, deps = {}) {
  const options = parseLoginArgs(argv);
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  if (options.via) {
    await runViaSsh(options, deps);
    return;
  }
  let authDatabase = options.authDb ? resolve(options.authDb) : undefined;
  let proxy = options.proxy;
  let binary = options.binary ? resolve(options.binary) : defaultGeminiWebBinary();

  if (options.config) {
    const configPath = resolve(options.config);
    const parsed = validateConfig(JSON.parse(await readFile(configPath, "utf8")), dirname(configPath));
    authDatabase ??= parsed.authDatabase;
    if (!proxy && typeof parsed.geminiWeb === "object" && parsed.geminiWeb?.proxy) proxy = parsed.geminiWeb.proxy;
    if (!options.binary && typeof parsed.geminiWeb === "object" && parsed.geminiWeb?.binary) binary = parsed.geminiWeb.binary;
  }
  if (!authDatabase) throw new Error("Pass --config remote.json or --auth-db /path/to/agent.db.");

  await mkdir(dirname(authDatabase), { recursive: true, mode: 0o700 });
  const storage = await AuthStorage.create(authDatabase, {});
  await chmod(authDatabase, 0o600);
  await storage.credentials.reload();

  try {
    if (options.list) {
      const rows = storage.credentials.list(GEMINI_WEB_PROVIDER);
      if (!rows.length) {
        process.stdout.write("No Gemini Web accounts stored.\n");
        return;
      }
      for (const row of rows) {
        const cred = row.credential ?? {};
        const status = row.disabledCause ? `disabled (${row.disabledCause})` : "active";
        const models = Array.isArray(cred.models) ? cred.models.map(m => m.id).join(", ") : "pending discovery";
        process.stdout.write(`id=${row.id} email=${cred.email ?? "unknown"} tier=${cred.tier ?? "unknown"} status=${status} models=[${models}]\n`);
      }
      return;
    }

    if (options.logout) {
      const target = options.logout.trim().toLowerCase();
      const rows = storage.credentials.list(GEMINI_WEB_PROVIDER);
      const match = rows.find(r => String(r.id) === target || String(r.credential?.email ?? "").toLowerCase() === target);
      if (!match) throw new Error(`No Gemini Web account matching "${options.logout}".`);
      await storage.credentials.removeById(GEMINI_WEB_PROVIDER, match.id);
      process.stdout.write(`Removed Gemini Web account ${match.credential?.email ?? match.id}.\n`);
      return;
    }

    const worker = deps.worker ?? createGeminiWebWorker({ binary });
    const ownWorker = !deps.worker;
    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error("Login cancelled."));
    process.once("SIGINT", onSigint);
    try {
      let credential;
      if (options.cdp || options.cookieFile || options.paste || options.stdinCookies) {
        let rawCookies;
        if (options.cookieFile) {
          rawCookies = await readFile(resolve(options.cookieFile), "utf8");
        } else if (options.stdinCookies) {
          rawCookies = await (deps.readStdin ?? readAllStdin)();
        } else if (options.paste) {
          rawCookies = (await (deps.prompt ?? promptLine)("Paste Cookie header or Copy as cURL command: ")).trim();
        }
        const imported = await worker.importCookies(
          { cookies: rawCookies, cdpAddress: options.cdp, authUser: options.authUser, proxy },
          { signal: controller.signal },
        );
        credential = encodeGeminiWebCredential({
          cookies: imported.cookies,
          email: imported.email,
          accountId: imported.accountId,
          tier: imported.tier,
          authUser: imported.authUser ?? options.authUser,
          language: imported.language,
          chrome: imported.chrome,
          contextWindow: imported.contextWindow,
          models: imported.models,
        });
        await storage.credentials.upsertOAuth(GEMINI_WEB_PROVIDER, { type: "oauth", ...credential });
      } else {
        const provider = createGeminiWebOAuthProvider({
          getWorker: () => worker,
          proxy,
          captureBrowser: deps.captureBrowser ?? captureGeminiWebBrowserCookies,
          canOpenBrowser: deps.canOpenBrowser ?? hasDesktopDisplay,
        });
        registerOAuthProvider(provider);
        try {
          await storage.oauth.login(GEMINI_WEB_PROVIDER, {
            signal: controller.signal,
            onAuth(info) {
              if (info.instructions) process.stdout.write(`${info.instructions}\n`);
            },
            onProgress(message) {
              process.stdout.write(`${message}\n`);
            },
            onPrompt(prompt) {
              const suffix = prompt.placeholder ? ` (${prompt.placeholder})` : "";
              return (deps.prompt ?? promptLine)(`${prompt.message}${suffix}: `);
            },
          });
        } finally {
          unregisterOAuthProvider(GEMINI_WEB_PROVIDER);
        }
        const rows = storage.credentials.list(GEMINI_WEB_PROVIDER);
        credential = rows.at(-1)?.credential;
      }

      const modelList = Array.isArray(credential?.models) && credential.models.length
        ? credential.models.map(m => `${WEB_XML_PROVIDER}/${m.id}`).join(", ")
        : "(run server discovery to populate)";
      process.stdout.write(`Logged in to Gemini Web as ${credential?.email ?? "account"}.\n`);
      process.stdout.write(`Tier: ${credential?.tier || "standard"} | Available models: ${modelList}\n`);
      process.stdout.write(`Saved to ${authDatabase}\n`);
    } finally {
      process.removeListener("SIGINT", onSigint);
      if (ownWorker) await worker.close();
    }
  } finally {
    storage.close();
  }
}

if (import.meta.main) {
  runGeminiWebLogin(process.argv.slice(2)).catch(error => {
    process.stderr.write(`Gemini Web login failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
