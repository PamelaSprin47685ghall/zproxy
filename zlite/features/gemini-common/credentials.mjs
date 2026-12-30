// Shared OAuth credential resolution for public Gemini variant providers
// (`mac-xml`, `mac-native`, `web-xml`) that map onto backing SQLite credential
// pools (`gemini-remote`, `gemini-web`) while preserving per-model `accountAccess`.

import {
  createOAuthProvenance,
  refreshReasonFor,
  resolveAfterRotation,
  seedApiKeyResolver,
} from "@oh-my-pi/pi-ai/auth-retry";

/**
 * Resolve an initial credential and build a retry-capable `ApiKeyResolver`
 * against `authProvider` while honoring `model.accountAccess` even when the
 * public provider namespace differs from the backing SQLite provider key.
 */
export async function resolveVariantCredentials({
  registry,
  storage,
  authProvider,
  model,
  session,
  signal,
}) {
  const accountIds =
    model?.accountAccess && typeof model.accountAccess === "object"
      ? Object.keys(model.accountAccess)
      : undefined;
  const useScopedStorage =
    Boolean(accountIds?.length) &&
    typeof storage?.keys?.getWithCredential === "function" &&
    typeof storage?.limits?.rotate === "function" &&
    !registry.find?.(authProvider, model.id);

  const fetchScoped = (options = {}) =>
    storage.keys.getWithCredential(authProvider, session, {
      baseUrl: model.baseUrl,
      modelId: model.id,
      accountIds,
      ...options,
    });

  const initial = useScopedStorage
    ? await fetchScoped({ signal })
    : await registry.getApiKeyWithCredentialForProvider(authProvider, session, {
        modelId: model.id,
        baseUrl: model.baseUrl,
        signal,
      });

  const metaByKey = new Map();
  const remember = (entry) => {
    if (entry && typeof entry === "object" && typeof entry.apiKey === "string") {
      metaByKey.set(entry.apiKey, entry);
    }
    return entry;
  };
  remember(initial);

  let resolveKey;
  if (useScopedStorage) {
    const provenance = createOAuthProvenance();
    provenance.record(initial);
    const resolveScoped = async (options) => {
      const resolved = await fetchScoped(options);
      provenance.record(resolved);
      return resolved;
    };
    resolveKey = async ({ lastChance, error, signal: retrySignal, previousKey, serviceTier }) => {
      const rejectedAccessToken = provenance.accessFor(previousKey);
      if (error === undefined) return resolveScoped({ serviceTier, signal: retrySignal });
      if (lastChance) {
        const rotation = await storage.limits.rotate(authProvider, session, {
          error,
          modelId: model.id,
          baseUrl: model.baseUrl,
          signal: retrySignal,
          apiKey: previousKey,
        });
        return resolveAfterRotation(rotation, error, () => resolveScoped({ serviceTier, signal: retrySignal }));
      }
      return resolveScoped({
        forceRefresh: true,
        signal: retrySignal,
        refreshReason: refreshReasonFor(error),
        rejectedAccessToken,
        serviceTier,
      });
    };
  } else {
    const credentialModel = model.provider === authProvider ? model : { ...model, provider: authProvider };
    resolveKey = registry.resolver(credentialModel, session);
  }

  const resolver = seedApiKeyResolver(initial, async (context) => remember(await resolveKey(context)));
  return { initial, resolver, metaByKey };
}
