// Gemini Remote OAuth provider registration, PKCE sign-in, Gemini.app credential
// extraction, and agent.db credential serialization — matching OMP's other providers.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { LoginCancelledError } from "@oh-my-pi/pi-ai/error";
import {
  GEMINI_AUTH_PROVIDERS,
  MAC_NATIVE_PROVIDER,
  MAC_VARIANT_PROVIDERS,
  MAC_XML_PROVIDER,
} from "./lib/gemini-variants.mjs";

export const GEMINI_REMOTE_PROVIDER = GEMINI_AUTH_PROVIDERS.MAC;
export { MAC_NATIVE_PROVIDER, MAC_VARIANT_PROVIDERS, MAC_XML_PROVIDER };
export const GEMINI_REMOTE_AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
export const GEMINI_REMOTE_SCOPES = Object.freeze([
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/assistant",
  "https://www.googleapis.com/auth/client_channel",
  "https://www.googleapis.com/auth/gemini",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/photos.image.readonly",
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
  "https://www.googleapis.com/auth/oauth_integrations",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/supportcontent",
  "https://www.googleapis.com/auth/mobile_user_preferences",
  "https://www.googleapis.com/auth/notifications",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/aicode",
]);

const DEFAULT_CREDENTIAL_TTL_MS = 55 * 60_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const HANDLE_DOMAIN = "zproxy-gemini-remote-handle-v1";
const ACCESS_ONLY_REFRESH_SENTINEL = "gemini-remote-access-only-v1";
const CLIENT_ID_RE = /[0-9]{10,15}-[a-z0-9]{20,40}\.apps\.googleusercontent\.com/;
const SECRET_PREFIX = Buffer.from("GOCSPX-", "ascii");
const SECRET_LEN = 35;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isSecretByte(c) {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x5f;
}

function deterministicDeviceId(seed) {
  const hex = createHash("sha256").update(JSON.stringify(["zproxy-gemini-remote-device-v1", seed])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`.toUpperCase();
}

export function normalizeDeviceId(value, fallbackSeed = "") {
  const cleaned = cleanString(value).toUpperCase();
  if (cleaned) return cleaned;
  if (fallbackSeed) return deterministicDeviceId(fallbackSeed);
  return randomUUID().toUpperCase();
}

/** Encode a verified Gemini Remote OAuth session as an OMP OAuthCredentials row for agent.db. */
export function encodeGeminiRemoteCredential({
  accessToken = "",
  refreshToken = "",
  expiryMs = 0,
  clientId = "",
  clientSecret = "",
  deviceId = "",
  email,
  accountId,
  tier,
  locale = "en-US",
  timeZone = "UTC",
  contextWindow,
  models,
  expires,
}) {
  const cleanAccess = cleanString(accessToken);
  const cleanRefresh = cleanString(refreshToken);
  if (!cleanAccess && !cleanRefresh) {
    throw new Error("Gemini Remote credential requires at least refreshToken or accessToken.");
  }
  const cleanClientId = cleanString(clientId);
  const cleanClientSecret = cleanString(clientSecret);
  const normalizedEmail = cleanString(email).toLowerCase();
  const normalizedAccountId = cleanString(accountId) || normalizedEmail;
  const resolvedDeviceId = normalizeDeviceId(deviceId, normalizedAccountId);
  const resolvedExpiry = Number.isFinite(expires) && expires > 0
    ? Math.trunc(expires)
    : Number.isFinite(expiryMs) && expiryMs > 0
      ? Math.trunc(expiryMs)
      : Date.now() + DEFAULT_CREDENTIAL_TTL_MS;
  const cleanLocale = cleanString(locale) || "en-US";
  const cleanTimeZone = cleanString(timeZone) || "UTC";

  const envelope = {
    v: 1,
    ...(cleanAccess ? { accessToken: cleanAccess } : {}),
    ...(cleanClientId ? { clientId: cleanClientId } : {}),
    ...(cleanClientSecret ? { clientSecret: cleanClientSecret } : {}),
    deviceId: resolvedDeviceId,
    locale: cleanLocale,
    timeZone: cleanTimeZone,
    expiryMs: resolvedExpiry,
  };
  const cred = {
    access: JSON.stringify(envelope),
    refresh: cleanRefresh || ACCESS_ONLY_REFRESH_SENTINEL,
    expires: resolvedExpiry,
  };
  if (normalizedEmail) cred.email = normalizedEmail;
  if (normalizedAccountId) cred.accountId = normalizedAccountId;
  if (cleanString(tier)) cred.tier = cleanString(tier);
  if (Number.isInteger(contextWindow) && contextWindow > 0) cred.contextWindow = contextWindow;
  if (Array.isArray(models) && models.length > 0) cred.models = models;
  return cred;
}

/** Decode either an OAuthCredential object or its access string into worker account fields. */
export function decodeGeminiRemoteCredential(input, fallback = {}) {
  const isObject = isRecord(input);
  const rawAccess = typeof input === "string" ? input : input?.access;
  if (typeof rawAccess !== "string" || !rawAccess.trim()) {
    throw new Error("Gemini Remote credential is missing or empty.");
  }
  let parsed;
  try { parsed = JSON.parse(rawAccess); }
  catch { throw new Error("Gemini Remote credential payload is corrupted."); }
  if (!isRecord(parsed) || parsed.v !== 1) {
    throw new Error("Unsupported Gemini Remote credential payload version.");
  }

  const rawRefresh = isObject ? cleanString(input.refresh) : "";
  const refreshToken = rawRefresh && rawRefresh !== ACCESS_ONLY_REFRESH_SENTINEL
    ? rawRefresh
    : cleanString(parsed.refreshToken) || cleanString(fallback.refreshToken);
  const accessToken = cleanString(parsed.accessToken) || cleanString(fallback.accessToken);
  if (!accessToken && !refreshToken) {
    throw new Error("Gemini Remote credential has neither accessToken nor refreshToken.");
  }

  const clientId = cleanString(parsed.clientId) || cleanString(fallback.clientId);
  const clientSecret = cleanString(parsed.clientSecret) || cleanString(fallback.clientSecret);
  const durableSeed = isObject
    ? cleanString(input.accountId) || cleanString(input.email).toLowerCase()
    : cleanString(fallback.accountId) || cleanString(fallback.email).toLowerCase();
  const deviceId = normalizeDeviceId(parsed.deviceId || fallback.deviceId, durableSeed);
  const expiryMs = Number.isFinite(parsed.expiryMs) && parsed.expiryMs > 0
    ? Math.trunc(parsed.expiryMs)
    : isObject && Number.isFinite(input.expires) && input.expires > 0
      ? Math.trunc(input.expires)
      : 0;

  return {
    accessToken,
    refreshToken,
    expiryMs,
    clientId,
    clientSecret,
    deviceId,
    locale: cleanString(parsed.locale) || cleanString(fallback.locale) || "en-US",
    timeZone: cleanString(parsed.timeZone) || cleanString(fallback.timeZone) || "UTC",
  };
}

/**
 * Derive a stable, opaque 48-hex account handle for the private Go worker.
 * Never carries accessToken, refreshToken, clientSecret, or plaintext email.
 */
export function geminiRemoteHandle(credential, credentialId) {
  const accountId = cleanString(credential?.accountId);
  const email = cleanString(credential?.email).toLowerCase();
  const fallback = credentialId !== undefined && credentialId !== null ? String(credentialId) : "";
  const durable = accountId || email || fallback;
  if (!durable) throw new Error("Gemini Remote account has no durable identity.");
  return createHash("sha256").update(JSON.stringify([HANDLE_DOMAIN, durable])).digest("hex").slice(0, 48);
}

/**
 * Extract OAuth 2.0 Client ID and single-byte XOR-masked GOCSPX-* Client Secret
 * from a macOS Gemini.app bundle directory or raw Mach-O executable binary.
 */
export async function extractCredentialsFromApp(appOrBinPath) {
  let target = cleanString(appOrBinPath);
  if (!target) throw new Error("Gemini.app path is required.");
  try {
    if (statSync(target).isDirectory()) {
      const candidate = join(target, "Contents", "MacOS", "Gemini");
      if (statSync(candidate).isFile()) target = candidate;
    }
  } catch (error) {
    throw new Error(`Failed to inspect Gemini.app path (${target}): ${error instanceof Error ? error.message : String(error)}`);
  }

  let data;
  try {
    data = await readFile(target);
  } catch (error) {
    throw new Error(`Failed to read binary (${target}): ${error instanceof Error ? error.message : String(error)}`);
  }

  const latin1 = data.toString("latin1");
  const idMatch = CLIENT_ID_RE.exec(latin1);
  if (!idMatch) {
    throw new Error("Could not find a Google OAuth Client ID (*.apps.googleusercontent.com) in the binary.");
  }
  const clientId = idMatch[0];

  let clientSecret = "";
  const buf = Buffer.allocUnsafe(SECRET_LEN);
  outer: for (let i = 0; i + SECRET_LEN <= data.length; i++) {
    const key = data[i] ^ SECRET_PREFIX[0];
    for (let j = 1; j < SECRET_PREFIX.length; j++) {
      if ((data[i + j] ^ key) !== SECRET_PREFIX[j]) continue outer;
    }
    for (let j = 0; j < SECRET_LEN; j++) {
      const ch = data[i + j] ^ key;
      if (j >= SECRET_PREFIX.length && !isSecretByte(ch)) continue outer;
      buf[j] = ch;
    }
    clientSecret = buf.toString("ascii");
    break;
  }

  if (!clientSecret) {
    throw new Error("Could not find a Google OAuth Client Secret (GOCSPX-*) in the binary.");
  }
  return { clientId, clientSecret };
}

/** Generate a PKCE S256 verifier/challenge pair and random OAuth state token. */
export function generatePkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  return { verifier, challenge, state };
}

/** Build the Google OAuth 2.0 PKCE authorization URL matching macOS Gemini.app scopes. */
export function buildAuthorizationUrl({ clientId, redirectUri, challenge, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GEMINI_REMOTE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  return `${GEMINI_REMOTE_AUTH_URL}?${params.toString()}`;
}

export function hasDesktopDisplay() {
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

async function defaultOpenBrowser(url) {
  const cmd = process.platform === "darwin"
    ? ["open", url]
    : process.platform === "win32"
      ? ["cmd", "/c", "start", "", url]
      : ["xdg-open", url];
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  proc.unref?.();
}

function parseManualCodeOrToken(answer, expectedState) {
  const trimmed = cleanString(answer);
  if (!trimmed) throw new Error("Gemini Remote sign-in input cannot be empty.");
  if (trimmed.startsWith("1//")) return { kind: "refreshToken", value: trimmed };
  if (trimmed.startsWith("ya29.")) return { kind: "accessToken", value: trimmed };
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    const err = parsed.searchParams.get("error");
    if (err) throw new Error(`Google OAuth error: ${err}`);
    const state = parsed.searchParams.get("state");
    if (expectedState && state && state !== expectedState) {
      throw new Error("OAuth callback state mismatch.");
    }
    const code = parsed.searchParams.get("code");
    if (!code) throw new Error("Redirect URL is missing the OAuth code parameter.");
    return { kind: "code", value: code };
  }
  return { kind: "code", value: trimmed };
}

async function waitForLoopbackCallback({ state, signal, timeoutMs = LOGIN_TIMEOUT_MS }) {
  return new Promise((resolveReady, rejectReady) => {
    let settled = false;
    let resolveCode;
    let rejectCode;
    const codePromise = new Promise((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });

    const server = createServer((req, res) => {
      try {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        const errStr = parsed.searchParams.get("error");
        if (errStr) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          res.end(`OAuth error: ${errStr}`);
          finishCode(new Error(`Google OAuth error: ${errStr}`), true);
          return;
        }
        if (parsed.searchParams.get("state") !== state) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          res.end("OAuth state mismatch.");
          return;
        }
        const code = parsed.searchParams.get("code");
        if (!code) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          res.end("Missing OAuth code.");
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body><h2>Gemini Remote authentication complete. You may close this window.</h2></body></html>");
        finishCode(code, false);
      } catch (error) {
        res.writeHead(500);
        res.end("Internal error.");
        finishCode(error, true);
      }
    });

    let timer;
    const closeServer = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { server.close(); } catch {}
    };

    const finishCode = (value, isError) => {
      if (settled) return;
      settled = true;
      closeServer();
      if (isError) rejectCode(value);
      else resolveCode(value);
    };

    const onAbort = () => finishCode(new LoginCancelledError(), true);
    if (signal?.aborted) {
      rejectReady(new LoginCancelledError());
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      finishCode(new Error("Gemini Remote OAuth sign-in timed out. Start login again."), true);
    }, timeoutMs);
    timer.unref?.();

    server.once("error", (error) => {
      closeServer();
      rejectReady(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        closeServer();
        rejectReady(new Error("Failed to bind loopback OAuth callback listener."));
        return;
      }
      resolveReady({
        redirectUri: `http://127.0.0.1:${addr.port}`,
        codePromise,
        cancel() { finishCode(new LoginCancelledError(), true); },
      });
    });
  });
}

/**
 * Create the OMP OAuthProviderInterface for Gemini Remote.
 * Shares AuthStorage / automatic refresh / CLI sign-in contracts with all other providers.
 */
export function createGeminiRemoteOAuthProvider({
  getWorker,
  proxy = "",
  clientId = "",
  clientSecret = "",
  autoAcceptTos = false,
  openBrowser = defaultOpenBrowser,
  canOpenBrowser = hasDesktopDisplay,
} = {}) {
  if (typeof getWorker !== "function") throw new Error("getWorker is required for Gemini Remote OAuth.");

  const fallbackCreds = { clientId: cleanString(clientId), clientSecret: cleanString(clientSecret) };

  return {
    id: GEMINI_REMOTE_PROVIDER,
    name: "Gemini Remote (Google OAuth)",

    async login(callbacks = {}) {
      const signal = callbacks.signal;
      if (signal?.aborted) throw new LoginCancelledError();

      let resolvedClientId = fallbackCreds.clientId;
      let resolvedClientSecret = fallbackCreds.clientSecret;

      if ((!resolvedClientId || !resolvedClientSecret) && callbacks.onPrompt) {
        if (!resolvedClientId) {
          resolvedClientId = cleanString(await callbacks.onPrompt({
            message: "Google OAuth Client ID (or press Enter to paste an existing access token)",
            placeholder: "123456789012-xxx.apps.googleusercontent.com",
            allowEmpty: true,
          }));
        }
        if (signal?.aborted) throw new LoginCancelledError();
        if (resolvedClientId && !resolvedClientSecret) {
          resolvedClientSecret = cleanString(await callbacks.onPrompt({
            message: "Google OAuth Client Secret",
            placeholder: "GOCSPX-...",
            secret: true,
          }));
        }
      }
      if (signal?.aborted) throw new LoginCancelledError();

      const worker = getWorker();
      const deviceId = randomUUID().toUpperCase();

      if (resolvedClientId && resolvedClientSecret) {
        const { verifier, challenge, state } = generatePkcePair();
        const loopback = await waitForLoopbackCallback({ state, signal });
        const authUrl = buildAuthorizationUrl({
          clientId: resolvedClientId,
          redirectUri: loopback.redirectUri,
          challenge,
          state,
        });
        callbacks.onAuth?.({
          url: authUrl,
          instructions: "Open the URL in your browser to sign in with your Google account.",
        });

        const desktop = typeof canOpenBrowser === "function" && canOpenBrowser();
        if (desktop && typeof openBrowser === "function") {
          try {
            callbacks.onProgress?.("Opening browser for Gemini Remote Google OAuth sign-in...");
            await openBrowser(authUrl);
          } catch {}
        }

        let tokenInput;
        if (!desktop && callbacks.onPrompt) {
          const promptPromise = callbacks.onPrompt({
            message: "Complete sign-in in your browser, or paste the redirect URL / code / refresh token (1//...)",
            placeholder: `${loopback.redirectUri}/?code=... or 1//...`,
            secret: false,
          }).then((answer) => parseManualCodeOrToken(answer, state));
          const cbPromise = loopback.codePromise.then((code) => ({ kind: "code", value: code }));
          try {
            tokenInput = await Promise.race([cbPromise, promptPromise]);
          } finally {
            loopback.cancel();
            cbPromise.catch(() => {});
            promptPromise.catch(() => {});
          }
        } else {
          const code = await loopback.codePromise;
          tokenInput = { kind: "code", value: code };
        }
        if (signal?.aborted) throw new LoginCancelledError();

        callbacks.onProgress?.("Exchanging OAuth credential and discovering Gemini Remote models...");
        const imported = tokenInput.kind === "code"
          ? await worker.exchange({
              code: tokenInput.value,
              codeVerifier: verifier,
              redirectUri: loopback.redirectUri,
              clientId: resolvedClientId,
              clientSecret: resolvedClientSecret,
              deviceId,
              proxy,
              autoAcceptTos,
            }, { signal })
          : await worker.importToken({
              ...(tokenInput.kind === "refreshToken"
                ? { refreshToken: tokenInput.value }
                : { accessToken: tokenInput.value }),
              clientId: resolvedClientId,
              clientSecret: resolvedClientSecret,
              deviceId,
              proxy,
              autoAcceptTos,
            }, { signal });
        if (signal?.aborted) throw new LoginCancelledError();

        return encodeGeminiRemoteCredential({
          accessToken: imported.accessToken,
          refreshToken: imported.refreshToken,
          expiryMs: imported.expiryMs,
          clientId: resolvedClientId,
          clientSecret: resolvedClientSecret,
          deviceId,
          email: imported.email,
          accountId: imported.accountId,
          tier: imported.tier,
          contextWindow: imported.contextWindow,
          models: imported.models,
        });
      }

      if (!callbacks.onPrompt) {
        throw new Error("Gemini Remote OAuth requires clientId and clientSecret (configure geminiRemote.clientId/clientSecret or pass --client-id/--client-secret).");
      }
      const raw = cleanString(await callbacks.onPrompt({
        message: "Paste a Google OAuth refresh token (1//...) or access token (ya29...)",
        placeholder: "ya29....",
        secret: true,
      }));
      if (signal?.aborted) throw new LoginCancelledError();
      const parsed = parseManualCodeOrToken(raw, "");
      if (parsed.kind === "code") {
        throw new Error("Exchanging an authorization code requires OAuth clientId and clientSecret.");
      }
      const imported = await worker.importToken({
        ...(parsed.kind === "refreshToken"
          ? { refreshToken: parsed.value }
          : { accessToken: parsed.value }),
        clientId: resolvedClientId,
        clientSecret: resolvedClientSecret,
        deviceId,
        proxy,
        autoAcceptTos,
      }, { signal });
      return encodeGeminiRemoteCredential({
        accessToken: imported.accessToken,
        refreshToken: imported.refreshToken,
        expiryMs: imported.expiryMs,
        clientId: resolvedClientId,
        clientSecret: resolvedClientSecret,
        deviceId,
        email: imported.email,
        accountId: imported.accountId,
        tier: imported.tier,
        contextWindow: imported.contextWindow,
        models: imported.models,
      });
    },

    async refreshToken(credentials, signal) {
      const decoded = decodeGeminiRemoteCredential(credentials, fallbackCreds);
      if (!decoded.refreshToken) {
        throw new Error("Gemini Remote credential has no refresh_token; sign in again with gemini-remote-login.mjs.");
      }
      const handle = geminiRemoteHandle(credentials);
      const worker = getWorker();
      const refreshed = await worker.refresh(
        {
          account: {
            handle,
            ...decoded,
            proxy,
            autoAcceptTos,
          },
          force: true,
        },
        { signal },
      );
      return encodeGeminiRemoteCredential({
        accessToken: refreshed.accessToken || decoded.accessToken,
        refreshToken: refreshed.refreshToken || decoded.refreshToken,
        expiryMs: refreshed.expiryMs || decoded.expiryMs,
        clientId: decoded.clientId,
        clientSecret: decoded.clientSecret,
        deviceId: decoded.deviceId,
        email: refreshed.email || credentials.email,
        accountId: credentials.accountId,
        tier: refreshed.tier || credentials.tier,
        locale: decoded.locale,
        timeZone: decoded.timeZone,
        contextWindow: credentials.contextWindow,
        models: credentials.models,
        expires: refreshed.expiryMs || Date.now() + DEFAULT_CREDENTIAL_TTL_MS,
      });
    },

    getApiKey(credentials) {
      return credentials.access;
    },
  };
}
