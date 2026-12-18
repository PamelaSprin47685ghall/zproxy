// Gemini Web account persistence, cookie rotation sync, warmup, and catalog registration.

import { oauthAccountKey } from "@oh-my-pi/pi-ai/auth/types";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import {
  GEMINI_WEB_PROVIDER,
  WEB_VARIANT_PROVIDERS,
  createGeminiWebOAuthProvider,
  decodeGeminiWebCredential,
  encodeGeminiWebCredential,
  geminiWebHandle,
} from "../../gemini-web-auth.mjs";
import { hasGeminiWebBinary } from "../../gemini-web-worker.mjs";
import { extractErrorText } from "../../lib/errors.mjs";
import { SOURCE_ID, accountPayload, toModelSpec } from "./config.mjs";

/** Own Gemini Web provider registration, model discovery, warmup, and rotated cookie persistence. */
export function createGeminiWebCatalog({
  config,
  settings,
  storage,
  registry,
  getWorker,
  hasWorker,
  seenCookieVersion,
  isClosed,
  isInjectedWorker,
}) {
  let registered = false;
  const discoveredHandles = new Set();
  const oauthProvider = createGeminiWebOAuthProvider({ getWorker, proxy: settings.proxy });

  const activeRows = () =>
    storage.credentials
      .list(GEMINI_WEB_PROVIDER)
      .filter((row) => !row.disabledCause && row.credential?.type === "oauth");

  const isEnabled = () => {
    if (isClosed() || settings.mode === "off") return false;
    if (settings.mode === "on") return true;
    return activeRows().length > 0 && (hasWorker() || hasGeminiWebBinary(settings.binary));
  };

  const persistRowUpdate = async (row, patch) => {
    if (isClosed()) return;
    const upsertOAuth = storage.credentials.upsertOAuth;
    const upsert = storage.credentials.upsert;
    if (typeof upsertOAuth !== "function" && typeof upsert !== "function") return;
    const current = storage.credentials
      .list(GEMINI_WEB_PROVIDER)
      .find((item) => item.id === row.id && !item.disabledCause);
    if (!current || current.credential?.type !== "oauth") return;
    let decoded;
    try { decoded = decodeGeminiWebCredential(current.credential); } catch { return; }
    const next = {
      type: "oauth",
      ...encodeGeminiWebCredential({
        cookies: patch.cookies?.length ? patch.cookies : decoded.cookies,
        email: current.credential.email || patch.email,
        accountId: current.credential.accountId,
        tier: patch.tier || current.credential.tier,
        authUser: decoded.authUser,
        language: decoded.language,
        chrome: decoded.chrome,
        rotatedAt: patch.rotatedAt ?? (patch.cookies?.length ? Date.now() : decoded.rotatedAt),
        contextWindow: patch.contextWindow ?? current.credential.contextWindow,
        models: patch.models ?? current.credential.models,
        expires: patch.expires ?? current.credential.expires,
      }),
    };
    try {
      if (typeof upsertOAuth === "function") {
        await upsertOAuth.call(storage.credentials, GEMINI_WEB_PROVIDER, next);
      } else {
        await upsert.call(storage.credentials, GEMINI_WEB_PROVIDER, next);
      }
    } catch {}
  };

  const syncRotatedCookies = async (row, handle) => {
    if (isClosed() || !row || !hasWorker()) return;
    try {
      const snapshot = await getWorker().cookies(handle);
      const version = Number(snapshot?.cookieVersion ?? 0);
      if (version > (seenCookieVersion.get(handle) ?? 0) && Array.isArray(snapshot?.cookies) && snapshot.cookies.length) {
        seenCookieVersion.set(handle, version);
        await persistRowUpdate(row, { cookies: snapshot.cookies, rotatedAt: Date.now() });
      }
    } catch {}
  };

  const warmupAccounts = async (rows) => {
    if (isClosed() || isInjectedWorker || config.discovery === "offline") return;
    for (const row of rows) {
      if (isClosed()) return;
      let decoded;
      try { decoded = decodeGeminiWebCredential(row.credential); } catch { continue; }
      try {
        const handle = geminiWebHandle(row.credential, row.id);
        const reply = await getWorker().models({
          account: accountPayload(settings, handle, decoded),
          refresh: false,
        });
        discoveredHandles.add(handle);
        if (
          !isClosed() &&
          Number(reply?.cookieVersion ?? 0) > (seenCookieVersion.get(handle) ?? 0) &&
          Array.isArray(reply?.cookies) &&
          reply.cookies.length
        ) {
          seenCookieVersion.set(handle, Number(reply.cookieVersion));
          await persistRowUpdate(row, {
            cookies: reply.cookies,
            rotatedAt: Date.now(),
            email: reply.email,
            tier: reply.tier,
            contextWindow: reply.contextWindow,
            models: Array.isArray(reply.models) && reply.models.length ? reply.models : undefined,
          });
        }
      } catch {}
    }
  };

  const registerProviders = (models) => {
    for (const provider of WEB_VARIANT_PROVIDERS) {
      registry.registerProvider(provider, {
        api: "openai-completions",
        baseUrl: "https://gemini.google.com",
        // Shares the backing `gemini-web` cookie credential pool in agent.db;
        // the custom handler resolves keys against GEMINI_WEB_PROVIDER and never sends this marker.
        apiKey: "zproxy-gemini-web-shared",
        models: models.map((spec) => ({ ...spec })),
      }, SOURCE_ID);
    }
  };

  const unregisterProviders = () => {
    for (const provider of WEB_VARIANT_PROVIDERS) {
      try { registry.unregisterProvider(provider); } catch {}
    }
    try { unregisterOAuthProvider(GEMINI_WEB_PROVIDER); } catch {}
  };

  const refresh = async () => {
    if (!isEnabled()) {
      if (registered) {
        unregisterProviders();
        registered = false;
      }
      return;
    }
    registerOAuthProvider({ ...oauthProvider, sourceId: SOURCE_ID });
    registered = true;

    const rows = activeRows();
    if (rows.length === 0) {
      registerProviders([]);
      return;
    }

    const byId = new Map();
    const accessById = new Map();
    const pendingWarmup = [];

    for (const row of rows) {
      let decoded;
      try { decoded = decodeGeminiWebCredential(row.credential); } catch { continue; }
      const cached = Array.isArray(row.credential.models) ? row.credential.models : [];
      const shouldDiscover =
        config.discovery === "online" || (config.discovery === "online-if-uncached" && cached.length === 0);

      let discovered = cached;
      if (shouldDiscover) {
        try {
          const handle = geminiWebHandle(row.credential, row.id);
          // Never force-reset an already discovered/active account on periodic
          // 5-minute catalog ticks: pass `refresh: false` once active so the
          // worker serves its live catalog and rotated cookies without stalling /chat.
          const forceRefresh = config.discovery === "online" && cached.length === 0 && !discoveredHandles.has(handle);
          const reply = await getWorker().models({
            account: accountPayload(settings, handle, decoded),
            refresh: forceRefresh,
          });
          if (Array.isArray(reply?.models) && reply.models.length > 0) {
            discovered = reply.models;
            discoveredHandles.add(handle);
            const changedVersion = Number(reply.cookieVersion ?? 0) > (seenCookieVersion.get(handle) ?? 0);
            if (Number(reply.cookieVersion ?? 0) > 0) seenCookieVersion.set(handle, Number(reply.cookieVersion));
            await persistRowUpdate(row, {
              cookies: reply.cookies,
              rotatedAt: changedVersion ? Date.now() : decoded.rotatedAt,
              email: reply.email,
              tier: reply.tier,
              contextWindow: reply.contextWindow,
              models: reply.models,
            });
          }
        } catch (error) {
          process.stderr.write(
            `zproxy-gemini-web discovery warning for account ${row.id}: ${extractErrorText(error?.message ?? String(error), 200)}\n`,
          );
        }
      } else {
        pendingWarmup.push(row);
      }

      const accountKey = oauthAccountKey(row.credential);
      for (const entry of discovered) {
        if (!entry?.id) continue;
        const existing = byId.get(entry.id);
        if (!existing || (entry.contextWindow ?? 0) > (existing.contextWindow ?? 0)) {
          byId.set(entry.id, entry);
        }
        if (accountKey) {
          let map = accessById.get(entry.id);
          if (!map) {
            map = {};
            accessById.set(entry.id, map);
          }
          map[accountKey] = { available: true };
        }
      }
    }

    const models = [...byId.values()].map((entry) => toModelSpec(entry, accessById.get(entry.id)));
    registerProviders(models);

    if (pendingWarmup.length > 0) {
      void warmupAccounts(pendingWarmup);
    }
  };

  const close = () => {
    discoveredHandles.clear();
    if (registered) {
      unregisterProviders();
      registered = false;
    }
  };

  return { activeRows, isEnabled, oauthProvider, persistRowUpdate, syncRotatedCookies, refresh, close };
}
