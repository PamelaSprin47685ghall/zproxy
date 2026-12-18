// Gemini Web OAuth-style provider registration, browser sign-in, and agent.db
// credential serialization — matching OMP's other model providers.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoginCancelledError } from "@oh-my-pi/pi-ai/error";
import {
  GEMINI_AUTH_PROVIDERS,
  WEB_VARIANT_PROVIDERS,
  WEB_XML_PROVIDER,
} from "./lib/gemini-variants.mjs";

export const GEMINI_WEB_PROVIDER = GEMINI_AUTH_PROVIDERS.WEB;
export { WEB_VARIANT_PROVIDERS, WEB_XML_PROVIDER };
export const GEMINI_WEB_URL = "https://gemini.google.com/app";
const DEFAULT_ROTATE_INTERVAL_MS = 10 * 60_000;
const DEFAULT_CREDENTIAL_TTL_MS = 6 * 60 * 60_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const HANDLE_DOMAIN = "zproxy-gemini-web-handle-v1";
const REFRESH_SENTINEL = "gemini-web-cookie-session-v1";
const COOKIE_URLS = [
  "https://gemini.google.com",
  "https://accounts.google.com",
  "https://www.google.com",
  "https://google.com",
];

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize raw upstream cookies into a clean, serializable array. */
export function normalizeCookies(cookies) {
  if (!Array.isArray(cookies)) return [];
  const out = [];
  for (const item of cookies) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name || typeof item.value !== "string" || !item.value) {
      continue;
    }
    const domain = typeof item.domain === "string" && item.domain ? item.domain : ".google.com";
    const path = typeof item.path === "string" && item.path ? item.path : "/";
    const expires = typeof item.expires === "number" && Number.isFinite(item.expires) ? Math.trunc(item.expires) : 0;
    out.push({
      name: item.name,
      value: item.value,
      domain,
      path,
      expires,
      http_only: Boolean(item.http_only ?? item.httpOnly),
      secure: item.secure !== false,
      ...(typeof (item.same_site ?? item.sameSite) === "string" ? { same_site: item.same_site ?? item.sameSite } : {}),
    });
  }
  return out;
}

/** Encode a verified Gemini Web login as an OMP OAuthCredentials row for agent.db. */
export function encodeGeminiWebCredential({
  cookies,
  email,
  accountId,
  tier,
  authUser = 0,
  language = "en-US,en;q=0.9",
  chrome = 0,
  rotatedAt = 0,
  contextWindow,
  models,
  expires = Date.now() + DEFAULT_CREDENTIAL_TTL_MS,
}) {
  const normalized = normalizeCookies(cookies);
  if (!normalized.some(c => c.name === "__Secure-1PSID")) {
    throw new Error("Gemini Web credential is missing __Secure-1PSID.");
  }
  const stamp = Number.isInteger(rotatedAt) && rotatedAt > 0 ? rotatedAt : 0;
  const envelope = {
    v: 1,
    cookies: normalized,
    authUser: Number(authUser) || 0,
    language,
    chrome: Number(chrome) || 0,
    ...(stamp > 0 ? { rotatedAt: stamp } : {}),
  };
  const cred = {
    access: JSON.stringify(envelope),
    refresh: REFRESH_SENTINEL,
    expires: Number.isFinite(expires) ? expires : Date.now() + DEFAULT_CREDENTIAL_TTL_MS,
  };
  if (typeof email === "string" && email.trim()) cred.email = email.trim().toLowerCase();
  if (typeof accountId === "string" && accountId.trim()) cred.accountId = accountId.trim();
  else if (cred.email) cred.accountId = cred.email;
  if (typeof tier === "string" && tier.trim()) cred.tier = tier.trim();
  if (Number.isInteger(contextWindow) && contextWindow > 0) cred.contextWindow = contextWindow;
  if (Array.isArray(models) && models.length > 0) cred.models = models;
  return cred;
}

/** Decode either an OAuthCredential object or its access string into worker account fields. */
export function decodeGeminiWebCredential(input) {
  const rawAccess = typeof input === "string" ? input : input?.access;
  if (typeof rawAccess !== "string" || !rawAccess.trim()) {
    throw new Error("Gemini Web credential is missing or empty.");
  }
  let parsed;
  try { parsed = JSON.parse(rawAccess); }
  catch { throw new Error("Gemini Web credential payload is corrupted."); }
  if (!isRecord(parsed) || parsed.v !== 1) {
    throw new Error("Unsupported Gemini Web credential payload version.");
  }
  const cookies = normalizeCookies(parsed.cookies);
  if (!cookies.some(c => c.name === "__Secure-1PSID")) {
    throw new Error("Gemini Web credential has no __Secure-1PSID cookie.");
  }
  return {
    cookies,
    authUser: Number.isInteger(parsed.authUser) && parsed.authUser >= 0 ? parsed.authUser : 0,
    language: typeof parsed.language === "string" && parsed.language ? parsed.language : "en-US,en;q=0.9",
    chrome: Number.isInteger(parsed.chrome) && parsed.chrome >= 0 ? parsed.chrome : 0,
    rotatedAt: Number.isInteger(parsed.rotatedAt) && parsed.rotatedAt > 0 ? parsed.rotatedAt : 0,
  };
}

/**
 * Derive a stable, opaque account handle for the private Go worker (never carries secrets).
 * Prefer durable accountId/email first so OAuth refreshToken(credentials) and
 * gateway dispatch(row.credential, row.id) always share the exact same live *gemini.Client.
 */
export function geminiWebHandle(credential, credentialId) {
  const accountId = typeof credential?.accountId === "string" ? credential.accountId.trim() : "";
  const email = typeof credential?.email === "string" ? credential.email.trim().toLowerCase() : "";
  const fallback = credentialId !== undefined && credentialId !== null ? String(credentialId) : "";
  const durable = accountId || email || fallback;
  if (!durable) throw new Error("Gemini Web account has no durable identity.");
  return createHash("sha256").update(JSON.stringify([HANDLE_DOMAIN, durable])).digest("hex").slice(0, 48);
}

/** True when browser cookies contain a completed Google + Gemini Web sign-in. */
export function hasCompletedGeminiWebCookies(cookies) {
  if (!Array.isArray(cookies)) return false;
  let hasPsid = false;
  let hasSapisid = false;
  let hasGeminiSession = false;
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" || !cookie.value) continue;
    const domain = String(cookie.domain ?? "").toLowerCase();
    if (!domain.endsWith("google.com")) continue;
    if (cookie.name === "__Secure-1PSID") hasPsid = true;
    if (cookie.name === "SAPISID" || cookie.name === "__Secure-1PAPISID") hasSapisid = true;
    if ((cookie.name === "OSID" || cookie.name === "__Secure-OSID") && domain.includes("gemini.google.com")) {
      hasGeminiSession = true;
    }
  }
  return hasPsid && hasSapisid && hasGeminiSession;
}

/** Filter CDP cookies down to unpartitioned Google-domain cookies for upstream import. */
export function serializeGoogleBrowserCookies(cookies) {
  const kept = [];
  for (const cookie of cookies ?? []) {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" || !cookie.value) continue;
    if (cookie.partitionKey != null) continue;
    const domain = String(cookie.domain ?? "").toLowerCase().replace(/^\./, "");
    if (domain !== "google.com" && !domain.endsWith(".google.com")) continue;
    kept.push({
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || "/",
      expires: typeof cookie.expires === "number" ? cookie.expires : -1,
      httpOnly: Boolean(cookie.httpOnly),
      secure: Boolean(cookie.secure),
      sameSite: cookie.sameSite || "Lax",
    });
  }
  return JSON.stringify(kept);
}

export function hasDesktopDisplay() {
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * Launch a real, non-automation Chromium window pointing at gemini.google.com/app
 * (using the same OMP sign-in launcher used by Perplexity SSO) and collect all
 * unpartitioned Google cookies once the user finishes signing in.
 */
export async function captureGeminiWebBrowserCookies({
  signal,
  timeoutMs = LOGIN_TIMEOUT_MS,
  onProgress,
} = {}) {
  if (signal?.aborted) throw new LoginCancelledError();
  const timeout = AbortSignal.timeout(timeoutMs);
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const closed = new AbortController();
  const waiting = AbortSignal.any([lifetime, closed.signal]);

  const {
    DISABLE_AUTOMATION_CONTROLLED_ARG,
    ensureSignInChromiumExecutable,
    loadPuppeteer,
    removeUserDataDir,
    stealthIgnoreDefaultArgs,
  } = await import("@oh-my-pi/pi-coding-agent/tools/browser/launch");
  const { untilAborted } = await import("@oh-my-pi/pi-utils/abortable");

  let browser;
  let userDataDir;
  try {
    onProgress?.("Launching browser for Gemini Web sign-in...");
    const [puppeteer, executablePath] = await untilAborted(lifetime, () =>
      Promise.all([loadPuppeteer(), ensureSignInChromiumExecutable()]),
    );
    userDataDir = await mkdtemp(join(tmpdir(), "zproxy-gemini-web-login-"));
    lifetime.throwIfAborted();
    // Keep normal sandbox and TLS verification, and disable automation markers:
    // Google sign-in rejects automation-controlled browser sessions.
    browser = await puppeteer.launch({
      executablePath,
      headless: false,
      defaultViewport: null,
      pipe: true,
      ignoreDefaultArgs: [
        ...stealthIgnoreDefaultArgs(executablePath),
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--ignore-certificate-errors",
      ],
      args: [DISABLE_AUTOMATION_CONTROLLED_ARG, `--user-data-dir=${userDataDir}`],
      signal: lifetime,
      timeout: 30_000,
    });
    lifetime.throwIfAborted();
    browser.once("disconnected", () => closed.abort());
    const context = await untilAborted(waiting, () => browser.createBrowserContext());
    const page = await untilAborted(waiting, () => context.newPage());
    page.once("close", () => closed.abort());
    await untilAborted(waiting, () => page.goto(GEMINI_WEB_URL, { waitUntil: "domcontentloaded", timeout: 30_000 }));
    await untilAborted(waiting, () => page.bringToFront());
    onProgress?.("Sign in with your Google account in the browser window. Waiting for Gemini Web session...");
    const cdp = await untilAborted(waiting, () => page.createCDPSession());
    let readyAt = 0;
    while (true) {
      const currentUrl = page.url();
      const onGemini = currentUrl.startsWith("https://gemini.google.com/");
      const { cookies } = await untilAborted(waiting, () => cdp.send("Network.getCookies", { urls: COOKIE_URLS }));
      waiting.throwIfAborted();
      if (onGemini && hasCompletedGeminiWebCookies(cookies)) {
        const hasPsidts = cookies.some(c => c.name === "__Secure-1PSIDTS" && c.value);
        if (hasPsidts) return serializeGoogleBrowserCookies(cookies);
        if (readyAt === 0) readyAt = Date.now();
        // Give Google's RotateCookiesPage iframe a few seconds to mint __Secure-1PSIDTS
        // before falling back to server-side rotation.
        if (Date.now() - readyAt >= 5000) return serializeGoogleBrowserCookies(cookies);
      }
      await untilAborted(waiting, () => Bun.sleep(500));
    }
  } catch (error) {
    if (signal?.aborted) throw new LoginCancelledError();
    if (timeout.aborted) throw new Error("Gemini Web browser sign-in timed out. Start login again.");
    if (closed.signal.aborted) throw new Error("Browser window closed before Gemini Web sign-in completed.");
    throw error;
  } finally {
    try {
      if (browser) {
        try { await browser.close(); } catch {}
      }
    } finally {
      if (userDataDir) await removeUserDataDir(userDataDir).catch(() => rm(userDataDir, { recursive: true, force: true }).catch(() => {}));
    }
  }
}

function looksLikeCdpAddress(text) {
  return /^(?:ws|wss|http|https):\/\//i.test(text) || /^[a-z0-9.\[\]-]+:\d+$/i.test(text);
}

/**
 * Create the OMP OAuthProviderInterface for Gemini Web.
 * Works identically to OMP's other model providers: `/login`, `omp login gemini-web`,
 * `gemini-web-login.mjs`, and automatic AuthStorage refresh all share this contract.
 */
export function createGeminiWebOAuthProvider({
  getWorker,
  proxy = "",
  captureBrowser = captureGeminiWebBrowserCookies,
  canOpenBrowser = hasDesktopDisplay,
} = {}) {
  if (typeof getWorker !== "function") throw new Error("getWorker is required for Gemini Web OAuth.");
  return {
    id: GEMINI_WEB_PROVIDER,
    name: "Gemini Web (Browser Sign-In)",
    async login(callbacks = {}) {
      const signal = callbacks.signal;
      if (signal?.aborted) throw new LoginCancelledError();

      let rawCookies = "";
      let cdpAddress = "";
      let authUser = 0;

      // 1. Primary path: launch a real browser window when a desktop session is available.
      const tryBrowser = typeof captureBrowser === "function" && canOpenBrowser();
      if (tryBrowser) {
        try {
          callbacks.onAuth?.({
            url: GEMINI_WEB_URL,
            instructions: "Sign in with your Google account in the browser window that opens.",
          });
          rawCookies = await captureBrowser({ signal, onProgress: callbacks.onProgress });
        } catch (error) {
          if (error instanceof LoginCancelledError || signal?.aborted) throw new LoginCancelledError();
          if (!callbacks.onPrompt) throw error;
          callbacks.onProgress?.(`Browser launch unavailable (${error.message}). Falling back to manual/CDP import.`);
        }
      }

      // 2. Headless / SSH fallback: accept a CDP/BiDi browser debug address,
      //    a cookie file path, a Cookie header, or a DevTools "Copy as cURL" command.
      if (!rawCookies) {
        if (!callbacks.onPrompt) {
          throw new Error("No desktop display is available for browser sign-in and no interactive prompt was provided.");
        }
        callbacks.onAuth?.({
          url: GEMINI_WEB_URL,
          instructions: "Sign in to https://gemini.google.com/app in your browser, then enter a browser CDP address (e.g. 127.0.0.1:9222), a cookie file path, or paste a Cookie header / Copy as cURL command.",
        });
        const answer = (await callbacks.onPrompt({
          message: "Browser CDP address, cookie file path, or Cookie header / Copy as cURL",
          placeholder: "127.0.0.1:9222 or path/to/storage-state.json or Cookie header",
          secret: false,
        })).trim();
        if (signal?.aborted) throw new LoginCancelledError();
        if (!answer) throw new Error("Gemini Web sign-in input cannot be empty.");
        if (looksLikeCdpAddress(answer)) {
          cdpAddress = answer;
        } else if (!answer.includes("\n") && !answer.includes(";") && existsSync(answer)) {
          rawCookies = await readFile(answer, "utf8");
        } else {
          rawCookies = answer;
        }
      }

      const worker = getWorker();
      callbacks.onProgress?.("Verifying Gemini Web account and discovering available models...");
      // If multiple Google accounts are signed in to the same browser, let the user pick.
      if (callbacks.onPrompt) {
        try {
          const discovered = await worker.importCookies(
            { cookies: rawCookies || undefined, cdpAddress: cdpAddress || undefined, proxy, discover: true },
            { signal },
          );
          if (Array.isArray(discovered?.accounts) && discovered.accounts.length > 1) {
            const list = discovered.accounts.map(a => `[${a.auth_user}] ${a.email}`).join(", ");
            const picked = (await callbacks.onPrompt({
              message: `Multiple Google accounts found (${list}). Enter authuser index`,
              placeholder: String(discovered.accounts[0].auth_user),
              allowEmpty: true,
            })).trim();
            if (picked) {
              const num = Number.parseInt(picked, 10);
              if (!Number.isInteger(num) || num < 0) throw new Error(`Invalid authuser index: ${picked}`);
              authUser = num;
            } else {
              authUser = discovered.accounts[0].auth_user;
            }
          }
        } catch (error) {
          if (signal?.aborted) throw new LoginCancelledError();
          // Non-fatal: fall through to direct import with authUser = 0 so the real error surfaces clearly.
        }
      }

      const imported = await worker.importCookies(
        { cookies: rawCookies || undefined, cdpAddress: cdpAddress || undefined, authUser, proxy },
        { signal },
      );
      if (signal?.aborted) throw new LoginCancelledError();
      const hasPsidts = Array.isArray(imported.cookies) && imported.cookies.some(c => c.name === "__Secure-1PSIDTS" && c.value);
      return encodeGeminiWebCredential({
        cookies: imported.cookies,
        email: imported.email,
        accountId: imported.accountId,
        tier: imported.tier,
        authUser: imported.authUser ?? authUser,
        language: imported.language,
        chrome: imported.chrome,
        rotatedAt: hasPsidts ? Date.now() : 0,
        contextWindow: imported.contextWindow,
        models: imported.models,
      });
    },

    async refreshToken(credentials, signal) {
      const decoded = decodeGeminiWebCredential(credentials);
      const handle = geminiWebHandle(credentials);
      const worker = getWorker();
      const rotated = await worker.rotate(
        { account: { handle, ...decoded, proxy } },
        { signal },
      );
      const waitMs = Number.isFinite(rotated.nextWaitMs) && rotated.nextWaitMs >= 60_000
        ? rotated.nextWaitMs
        : DEFAULT_ROTATE_INTERVAL_MS;
      return encodeGeminiWebCredential({
        cookies: rotated.cookies?.length ? rotated.cookies : decoded.cookies,
        email: rotated.email || credentials.email,
        accountId: credentials.accountId,
        tier: rotated.tier || credentials.tier,
        authUser: decoded.authUser,
        language: decoded.language,
        chrome: decoded.chrome,
        rotatedAt: Date.now(),
        contextWindow: credentials.contextWindow,
        models: credentials.models,
        expires: Date.now() + Math.max(waitMs, DEFAULT_CREDENTIAL_TTL_MS),
      });
    },

    getApiKey(credentials) {
      return credentials.access;
    },
  };
}
