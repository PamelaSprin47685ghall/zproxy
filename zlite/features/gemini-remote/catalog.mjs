// Gemini Remote account persistence, OAuth token refresh sync, warmup, and catalog registration.

import { oauthAccountKey } from "@oh-my-pi/pi-ai/auth/types";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import {
  GEMINI_REMOTE_PROVIDER,
  MAC_VARIANT_PROVIDERS,
  createGeminiRemoteOAuthProvider,
  decodeGeminiRemoteCredential,
  encodeGeminiRemoteCredential,
  geminiRemoteHandle,
} from "../../gemini-remote-auth.mjs";
import { hasGeminiRemoteBinary } from "../../gemini-remote-worker.mjs";
import { extractErrorText } from "../../lib/errors.mjs";
import { ROBIN_BASE_URL, SOURCE_ID, accountPayload, toModelSpec } from "./config.mjs";

/** Own Gemini Remote provider registration, model discovery, warmup, and OAuth token persistence. */
export function createGeminiRemoteCatalog({
  config,
  settings,
  storage,
  registry,
  getWorker,
  hasWorker,
  seenTokenVersion,
  isClosed,
  isInjectedWorker,
}) {
  let registered = false;
  const discoveredHandles = new Set();
  const fallbackCreds = { clientId: settings.clientId, clientSecret: settings.clientSecret };
  const oauthProvider = createGeminiRemoteOAuthProvider({
    getWorker,
    proxy: settings.proxy,
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    autoAcceptTos: settings.autoAcceptTos,
  });

  const activeRows = () =>
    storage.credentials
      .list(GEMINI_REMOTE_PROVIDER)
      .filter((row) => !row.disabledCause && row.credential?.type === "oauth");

  const isEnabled = () => {
    if (isClosed() || settings.mode === "off") return false;
    if (settings.mode === "on") return true;
    return activeRows().length > 0 && (hasWorker() || hasGeminiRemoteBinary(settings.binary));
  };

  const persistRowUpdate = async (row, patch) => {
    if (isClosed()) return;
    const upsertOAuth = storage.credentials.upsertOAuth;
    const upsert = storage.credentials.upsert;
    if (typeof upsertOAuth !== "function" && typeof upsert !== "function") return;
    const current = storage.credentials
      .list(GEMINI_REMOTE_PROVIDER)
      .find((item) => item.id === row.id && !item.disabledCause);
    if (!current || current.credential?.type !== "oauth") return;
    let decoded;
    try { decoded = decodeGeminiRemoteCredential(current.credential, fallbackCreds); } catch { return; }
    const nextExpiry = Number.isFinite(patch.expiryMs) && patch.expiryMs > 0
      ? patch.expiryMs
      : decoded.expiryMs;
    const next = {
      type: "oauth",
      ...encodeGeminiRemoteCredential({
        accessToken: patch.accessToken || decoded.accessToken,
        refreshToken: patch.refreshToken || decoded.refreshToken,
        expiryMs: nextExpiry,
        clientId: decoded.clientId,
        clientSecret: decoded.clientSecret,
        deviceId: decoded.deviceId,
        email: current.credential.email || patch.email,
        accountId: current.credential.accountId || patch.accountId,
        tier: patch.tier || current.credential.tier,
        locale: decoded.locale,
        timeZone: decoded.timeZone,
        contextWindow: patch.contextWindow ?? current.credential.contextWindow,
        models: patch.models ?? current.credential.models,
        expires: patch.expires ?? (nextExpiry > 0 ? nextExpiry : current.credential.expires),
      }),
    };
    try {
      if (typeof upsertOAuth === "function") {
        await upsertOAuth.call(storage.credentials, GEMINI_REMOTE_PROVIDER, next);
      } else {
        await upsert.call(storage.credentials, GEMINI_REMOTE_PROVIDER, next);
      }
    } catch {}
  };

  const syncRefreshedTokens = async (row, handle) => {
    if (isClosed() || !row || !hasWorker()) return;
    try {
      const worker = getWorker();
      if (typeof worker.tokens !== "function") return;
      const snapshot = await worker.tokens(handle);
      const version = Number(snapshot?.tokenVersion ?? 0);
      if (
        version > (seenTokenVersion.get(handle) ?? 0) &&
        (snapshot?.accessToken || snapshot?.refreshToken)
      ) {
        seenTokenVersion.set(handle, version);
        await persistRowUpdate(row, {
          accessToken: snapshot.accessToken,
          refreshToken: snapshot.refreshToken,
          expiryMs: snapshot.expiryMs,
        });
      }
    } catch {}
  };

  const warmupAccounts = async (rows) => {
    if (isClosed() || isInjectedWorker || config.discovery === "offline") return;
    for (const row of rows) {
      if (isClosed()) return;
      let decoded;
      try { decoded = decodeGeminiRemoteCredential(row.credential, fallbackCreds); } catch { continue; }
      try {
        const handle = geminiRemoteHandle(row.credential, row.id);
        const reply = await getWorker().models({
          account: accountPayload(settings, handle, decoded),
          refresh: false,
        });
        discoveredHandles.add(handle);
        const version = Number(reply?.tokenVersion ?? 0);
        if (!isClosed() && version > (seenTokenVersion.get(handle) ?? 0)) {
          seenTokenVersion.set(handle, version);
          await persistRowUpdate(row, {
            accessToken: reply.accessToken,
            refreshToken: reply.refreshToken,
            expiryMs: reply.expiryMs,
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
    for (const provider of MAC_VARIANT_PROVIDERS) {
      registry.registerProvider(provider, {
        api: "openai-completions",
        baseUrl: ROBIN_BASE_URL,
        // Shares the backing `gemini-remote` OAuth credential pool in agent.db;
        // the custom handler resolves keys against GEMINI_REMOTE_PROVIDER and never sends this marker.
        apiKey: "zproxy-gemini-remote-shared",
        models: models.map((spec) => ({ ...spec })),
      }, SOURCE_ID);
    }
  };

  const unregisterProviders = () => {
    for (const provider of MAC_VARIANT_PROVIDERS) {
      try { registry.unregisterProvider(provider); } catch {}
    }
    // Injected/shared workers (HND multi-user mode) share one process-wide OAuth
    // provider across per-user bridges; closing one bridge must not unregister it.
    if (!isInjectedWorker) {
      try { unregisterOAuthProvider(GEMINI_REMOTE_PROVIDER); } catch {}
    }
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
      try { decoded = decodeGeminiRemoteCredential(row.credential, fallbackCreds); } catch { continue; }
      const cached = Array.isArray(row.credential.models) ? row.credential.models : [];
      const shouldDiscover =
        config.discovery === "online" || (config.discovery === "online-if-uncached" && cached.length === 0);

      let discovered = cached;
      if (shouldDiscover) {
        try {
          const handle = geminiRemoteHandle(row.credential, row.id);
          const forceRefresh = config.discovery === "online" && cached.length === 0 && !discoveredHandles.has(handle);
          const reply = await getWorker().models({
            account: accountPayload(settings, handle, decoded),
            refresh: forceRefresh,
          });
          if (Array.isArray(reply?.models) && reply.models.length > 0) {
            discovered = reply.models;
            discoveredHandles.add(handle);
            const version = Number(reply.tokenVersion ?? 0);
            if (version > (seenTokenVersion.get(handle) ?? 0)) {
              seenTokenVersion.set(handle, version);
            }
            await persistRowUpdate(row, {
              accessToken: reply.accessToken,
              refreshToken: reply.refreshToken,
              expiryMs: reply.expiryMs,
              email: reply.email,
              tier: reply.tier,
              contextWindow: reply.contextWindow,
              models: reply.models,
            });
          }
        } catch (error) {
          process.stderr.write(
            `zproxy-gemini-remote discovery warning for account ${row.id}: ${extractErrorText(error?.message ?? String(error), 200)}\n`,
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

  return { activeRows, isEnabled, oauthProvider, persistRowUpdate, syncRefreshedTokens, refresh, close };
}
