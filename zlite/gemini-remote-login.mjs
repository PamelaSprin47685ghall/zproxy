#!/usr/bin/env bun
// Sign in to Gemini Remote (Google OAuth PKCE, local gemini-remote config/token import,
// direct refresh/access token import, or Gemini.app credential extraction) and store the
// verified OAuth credential directly in OMP's agent.db — identical to every other provider.
import { chmod, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as readline from "node:readline";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import {
  GEMINI_REMOTE_PROVIDER,
  MAC_VARIANT_PROVIDERS,
  createGeminiRemoteOAuthProvider,
  encodeGeminiRemoteCredential,
  extractCredentialsFromApp,
  hasDesktopDisplay,
  normalizeDeviceId,
} from "./gemini-remote-auth.mjs";
import { createGeminiRemoteWorker, defaultGeminiRemoteBinary } from "./gemini-remote-worker.mjs";
import { validateConfig } from "./remote-config.mjs";
import { openWithOmpBrowser } from "./omp-browser.mjs";

function usage() {
  return `Usage:
  bun gemini-remote-login.mjs --config remote.json [options]
  bun gemini-remote-login.mjs --auth-db /path/to/agent.db [options]

Options:
  --config PATH          Read authDatabase (and optional geminiRemote.* defaults) from remote.json
  --auth-db PATH         Write directly to this OMP agent.db SQLite file
  --via USER@HOST        Sign in or read local credentials here, then import over SSH stdin into remote agent.db
  --remote-omp PATH      Remote OMP directory when using --via (default /opt/zproxy/omp)
  --remote-config PATH   Remote omp.json path when using --via (default /etc/zproxy/omp.json)
  --import-local [DIR]   Import OAuth credentials & token from local gemini-remote config dir (default ~/.config/gemini-remote)
  --import-token TOKEN   Import a Google refresh_token (1//...) or access_token (ya29...); pass "-" to read from stdin
  --stdin-token          Read JSON payload or raw token from stdin (used internally by --via)
  --extract-keys PATH    Extract OAuth client_id & client_secret from a macOS Gemini.app bundle or binary
  --client-id ID         Google OAuth Client ID (*.apps.googleusercontent.com)
  --client-secret SEC    Google OAuth Client Secret (GOCSPX-...)
  --no-browser           Do not automatically open a local browser window during PKCE OAuth
  --accept-tos           Automatically accept pending Gemini Terms of Service during verification
  --proxy URL            Optional HTTP/HTTPS/SOCKS proxy for OAuth & Robin verification
  --binary PATH          Override the zproxy-gemini-remote Go worker executable
  --list                 List Gemini Remote accounts stored in agent.db (never prints tokens/secrets)
  --logout EMAIL_OR_ID   Remove a stored Gemini Remote account from agent.db
  --help                 Show this help
`;
}

export function parseLoginArgs(argv) {
  const options = {
    proxy: "",
    clientId: "",
    clientSecret: "",
    noBrowser: false,
    acceptTos: false,
    stdinToken: false,
    list: false,
    remoteOmp: "/opt/zproxy/omp",
    remoteConfig: "/etc/zproxy/omp.json",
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
    else if (arg === "--import-local") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) options.importLocal = argv[++i];
      else options.importLocal = true;
    } else if (arg === "--import-token") options.importToken = next();
    else if (arg === "--stdin-token") options.stdinToken = true;
    else if (arg === "--extract-keys") options.extractKeys = next();
    else if (arg === "--client-id") options.clientId = next();
    else if (arg === "--client-secret") options.clientSecret = next();
    else if (arg === "--no-browser") options.noBrowser = true;
    else if (arg === "--accept-tos") options.acceptTos = true;
    else if (arg === "--proxy") options.proxy = next();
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
      rl.question(question, (answer) => resolveLine(answer));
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
    if (total > limit) throw new Error("Stdin credential payload exceeds 4 MiB limit.");
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8").trim();
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function defaultLocalConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(xdg, "gemini-remote") : join(homedir(), ".config", "gemini-remote");
}

async function readLocalClientConfig(dirOption) {
  const dir = typeof dirOption === "string" ? resolve(dirOption) : defaultLocalConfigDir();
  try {
    const cfg = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    return {
      dir,
      clientId: typeof cfg?.oauth_client_id === "string" ? cfg.oauth_client_id.trim() : "",
      clientSecret: typeof cfg?.oauth_client_secret === "string" ? cfg.oauth_client_secret.trim() : "",
      deviceId: typeof cfg?.device_id === "string" ? cfg.device_id.trim() : "",
      locale: typeof cfg?.locale === "string" ? cfg.locale.trim() : "",
      timeZone: typeof cfg?.time_zone === "string" ? cfg.time_zone.trim()
        : typeof cfg?.timezone === "string" ? cfg.timezone.trim() : "",
    };
  } catch (error) {
    if (error?.code === "ENOENT") return { dir, clientId: "", clientSecret: "", deviceId: "", locale: "", timeZone: "" };
    throw new Error(`Failed to read ${join(dir, "config.json")}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readLocalGeminiRemoteDir(dirOption) {
  const localCfg = await readLocalClientConfig(dirOption);
  const dir = localCfg.dir;
  let tok;
  try {
    tok = JSON.parse(await readFile(join(dir, "token.json"), "utf8"));
  } catch (error) {
    throw new Error(`Failed to read ${join(dir, "token.json")}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const expiryMs = tok?.expiry ? Date.parse(tok.expiry) : 0;
  return {
    accessToken: typeof tok?.access_token === "string" ? tok.access_token.trim() : "",
    refreshToken: typeof tok?.refresh_token === "string" ? tok.refresh_token.trim() : "",
    expiryMs: Number.isFinite(expiryMs) && expiryMs > 0 ? expiryMs : 0,
    clientId: localCfg.clientId,
    clientSecret: localCfg.clientSecret,
    deviceId: localCfg.deviceId,
    locale: localCfg.locale,
    timeZone: localCfg.timeZone,
  };
}

function parseTokenEnvelope(rawText, defaults = {}) {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error("Token input is empty.");
  if (trimmed.startsWith("{")) {
    let parsed;
    try { parsed = JSON.parse(trimmed); }
    catch { throw new Error("Invalid JSON token payload on stdin."); }
    return {
      accessToken: typeof parsed.accessToken === "string" ? parsed.accessToken.trim()
        : typeof parsed.access_token === "string" ? parsed.access_token.trim() : "",
      refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken.trim()
        : typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : "",
      expiryMs: Number.isFinite(parsed.expiryMs) ? parsed.expiryMs : 0,
      clientId: (typeof parsed.clientId === "string" ? parsed.clientId.trim() : "") || defaults.clientId || "",
      clientSecret: (typeof parsed.clientSecret === "string" ? parsed.clientSecret.trim() : "") || defaults.clientSecret || "",
      deviceId: (typeof parsed.deviceId === "string" ? parsed.deviceId.trim() : "") || defaults.deviceId || "",
      locale: (typeof parsed.locale === "string" ? parsed.locale.trim() : "") || defaults.locale || "en-US",
      timeZone: (typeof parsed.timeZone === "string" ? parsed.timeZone.trim() : "") || defaults.timeZone || "UTC",
    };
  }
  const isRefresh = trimmed.startsWith("1//");
  return {
    accessToken: isRefresh ? "" : trimmed,
    refreshToken: isRefresh ? trimmed : "",
    expiryMs: 0,
    clientId: defaults.clientId || "",
    clientSecret: defaults.clientSecret || "",
    deviceId: defaults.deviceId || "",
    locale: defaults.locale || "en-US",
    timeZone: defaults.timeZone || "UTC",
  };
}

async function runViaSsh(options, deps = {}) {
  const target = options.via.trim();
  if (!target || /[\s\u0000-\u001f]/.test(target)) throw new Error("Invalid --via SSH target.");
  const remoteDir = options.remoteOmp.replace(/\/+$/, "");
  const remoteBin = `${remoteDir}/bin/bun`;
  const remoteScript = `${remoteDir}/gemini-remote-login.mjs`;
  const remoteArgs = [remoteBin, remoteScript, "--config", options.remoteConfig];

  const spawn = deps.spawn ?? Bun.spawn;
  if (options.list) {
    remoteArgs.push("--list");
    const proc = spawn(["ssh", target, remoteArgs.map(shellQuote).join(" ")], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`Remote --list failed with exit code ${code}.`);
    return;
  }
  if (options.logout) {
    remoteArgs.push("--logout", options.logout);
    const proc = spawn(["ssh", target, remoteArgs.map(shellQuote).join(" ")], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const code = await proc.exited;
    if (code !== 0) throw new Error(`Remote --logout failed with exit code ${code}.`);
    return;
  }

  let clientId = options.clientId;
  let clientSecret = options.clientSecret;
  if (options.extractKeys) {
    const extracted = await (deps.extractKeys ?? extractCredentialsFromApp)(options.extractKeys);
    clientId ||= extracted.clientId;
    clientSecret ||= extracted.clientSecret;
  }

  let payload;
  if (options.importLocal) {
    payload = await (deps.readLocalDir ?? readLocalGeminiRemoteDir)(options.importLocal);
    if (clientId) payload.clientId = clientId;
    if (clientSecret) payload.clientSecret = clientSecret;
  } else if (options.importToken) {
    const raw = options.importToken === "-"
      ? await (deps.readStdin ?? readAllStdin)()
      : options.importToken;
    payload = parseTokenEnvelope(raw, { clientId, clientSecret });
  } else {
    throw new Error("When using --via, pass --import-local or --import-token to transfer credentials over SSH stdin.");
  }

  remoteArgs.push("--stdin-token");
  if (options.proxy) remoteArgs.push("--proxy", options.proxy);
  if (options.acceptTos) remoteArgs.push("--accept-tos");
  process.stdout.write(`Verifying Gemini Remote credential on ${target} and saving into remote agent.db...\n`);
  const proc = spawn(["ssh", target, remoteArgs.map(shellQuote).join(" ")], {
    stdin: new Response(JSON.stringify(payload)),
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`Remote import on ${target} failed with exit code ${code}.`);
}

export async function runGeminiRemoteLogin(argv, deps = {}) {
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
  let binary = options.binary ? resolve(options.binary) : defaultGeminiRemoteBinary();
  let clientId = options.clientId;
  let clientSecret = options.clientSecret;
  let autoAcceptTos = options.acceptTos;

  if (options.config) {
    const configPath = resolve(options.config);
    const parsed = validateConfig(JSON.parse(await readFile(configPath, "utf8")), dirname(configPath));
    authDatabase ??= parsed.authDatabase;
    const gr = typeof parsed.geminiRemote === "object" ? parsed.geminiRemote : undefined;
    if (!proxy && gr?.proxy) proxy = gr.proxy;
    if (!options.binary && gr?.binary) binary = gr.binary;
    if (!clientId && gr?.clientId) clientId = gr.clientId;
    if (!clientSecret && gr?.clientSecret) clientSecret = gr.clientSecret;
    if (!autoAcceptTos && gr?.autoAcceptTos === true) autoAcceptTos = true;
  }

  if (options.extractKeys) {
    const extracted = await (deps.extractKeys ?? extractCredentialsFromApp)(options.extractKeys);
    clientId ||= extracted.clientId;
    clientSecret ||= extracted.clientSecret;
    if (!authDatabase && !options.importLocal && !options.importToken && !options.stdinToken) {
      process.stdout.write(`Extracted OAuth Client ID: ${extracted.clientId}\n`);
      process.stdout.write(`Extracted OAuth Client Secret: ${extracted.clientSecret.slice(0, 10)}***\n`);
      return;
    }
  }

  if (!clientId) clientId = process.env.GEMINI_REMOTE_CLIENT_ID?.trim() || "";
  if (!clientSecret) clientSecret = process.env.GEMINI_REMOTE_CLIENT_SECRET?.trim() || "";
  if ((!clientId || !clientSecret) && !options.importLocal && !options.importToken && !options.stdinToken) {
    const localCfg = await readLocalClientConfig();
    if (!clientId && localCfg.clientId) clientId = localCfg.clientId;
    if (!clientSecret && localCfg.clientSecret) clientSecret = localCfg.clientSecret;
  }

  if (!authDatabase) throw new Error("Pass --config remote.json or --auth-db /path/to/agent.db.");

  await mkdir(dirname(authDatabase), { recursive: true, mode: 0o700 });
  const storage = await AuthStorage.create(authDatabase, {});
  await chmod(authDatabase, 0o600);
  await storage.credentials.reload();

  try {
    if (options.list) {
      const rows = storage.credentials.list(GEMINI_REMOTE_PROVIDER);
      if (!rows.length) {
        process.stdout.write("No Gemini Remote accounts stored.\n");
        return;
      }
      for (const row of rows) {
        const cred = row.credential ?? {};
        const status = row.disabledCause ? `disabled (${row.disabledCause})` : "active";
        const models = Array.isArray(cred.models) ? cred.models.map((m) => m.id).join(", ") : "pending discovery";
        process.stdout.write(`id=${row.id} email=${cred.email ?? "unknown"} tier=${cred.tier ?? "unknown"} status=${status} models=[${models}]\n`);
      }
      return;
    }

    if (options.logout) {
      const target = options.logout.trim().toLowerCase();
      const rows = storage.credentials.list(GEMINI_REMOTE_PROVIDER);
      const match = rows.find((r) => String(r.id) === target || String(r.credential?.email ?? "").toLowerCase() === target);
      if (!match) throw new Error(`No Gemini Remote account matching "${options.logout}".`);
      await storage.credentials.removeById(GEMINI_REMOTE_PROVIDER, match.id);
      process.stdout.write(`Removed Gemini Remote account ${match.credential?.email ?? match.id}.\n`);
      return;
    }

    const worker = deps.worker ?? createGeminiRemoteWorker({ binary });
    const ownWorker = !deps.worker;
    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error("Login cancelled."));
    process.once("SIGINT", onSigint);
    try {
      let credential;
      if (options.importLocal || options.importToken || options.stdinToken) {
        let envelope;
        if (options.importLocal) {
          envelope = await (deps.readLocalDir ?? readLocalGeminiRemoteDir)(options.importLocal);
          if (clientId) envelope.clientId = clientId;
          if (clientSecret) envelope.clientSecret = clientSecret;
        } else if (options.stdinToken) {
          envelope = parseTokenEnvelope(await (deps.readStdin ?? readAllStdin)(), { clientId, clientSecret });
        } else {
          const raw = options.importToken === "-"
            ? await (deps.readStdin ?? readAllStdin)()
            : options.importToken;
          envelope = parseTokenEnvelope(raw, { clientId, clientSecret });
        }

        const deviceId = normalizeDeviceId(envelope.deviceId);
        const imported = await worker.importToken({
          accessToken: envelope.accessToken || undefined,
          refreshToken: envelope.refreshToken || undefined,
          expiryMs: envelope.expiryMs || undefined,
          clientId: envelope.clientId || undefined,
          clientSecret: envelope.clientSecret || undefined,
          deviceId,
          locale: envelope.locale || "en-US",
          timeZone: envelope.timeZone || "UTC",
          proxy,
          autoAcceptTos,
        }, { signal: controller.signal });

        credential = encodeGeminiRemoteCredential({
          accessToken: imported.accessToken || envelope.accessToken,
          refreshToken: imported.refreshToken || envelope.refreshToken,
          expiryMs: imported.expiryMs || envelope.expiryMs,
          clientId: envelope.clientId,
          clientSecret: envelope.clientSecret,
          deviceId,
          email: imported.email,
          accountId: imported.accountId,
          tier: imported.tier,
          locale: envelope.locale || "en-US",
          timeZone: envelope.timeZone || "UTC",
          contextWindow: imported.contextWindow,
          models: imported.models,
        });
        await storage.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, { type: "oauth", ...credential });
      } else {
        const provider = createGeminiRemoteOAuthProvider({
          getWorker: () => worker,
          proxy,
          clientId,
          clientSecret,
          autoAcceptTos,
          openBrowser: deps.openBrowser ?? ((url) => openWithOmpBrowser(url)),
          canOpenBrowser: options.noBrowser ? () => false : (deps.canOpenBrowser ?? hasDesktopDisplay),
        });
        registerOAuthProvider(provider);
        try {
          await storage.oauth.login(GEMINI_REMOTE_PROVIDER, {
            signal: controller.signal,
            onAuth(info) {
              if (info.url) process.stdout.write(`Open this URL to sign in:\n${info.url}\n`);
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
          unregisterOAuthProvider(GEMINI_REMOTE_PROVIDER);
        }
        const rows = storage.credentials.list(GEMINI_REMOTE_PROVIDER);
        credential = rows.at(-1)?.credential;
      }

      const modelList = Array.isArray(credential?.models) && credential.models.length
        ? credential.models.flatMap((m) => MAC_VARIANT_PROVIDERS.map((p) => `${p}/${m.id}`)).join(", ")
        : "(run server discovery to populate)";
      process.stdout.write(`Logged in to Gemini Remote as ${credential?.email ?? "account"}.\n`);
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
  runGeminiRemoteLogin(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`Gemini Remote login failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
