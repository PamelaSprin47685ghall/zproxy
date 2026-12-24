// Single source of truth for the 5 exposed Gemini provider namespaces:
// `{agy,mac,web}-{xml,native}` (explicitly excluding `web-native`).
//
// Underlying SQLite `auth_credentials.provider` keys stay unchanged
// (`antigravity-cli`, `gemini-remote`, `gemini-web`) so persisted accounts in
// `agent.db` continue working without re-login.

export const GEMINI_AUTH_PROVIDERS = Object.freeze({
  AGY: "antigravity-cli",
  MAC: "gemini-remote",
  WEB: "gemini-web",
});

export const AGY_XML_PROVIDER = "agy-xml";
export const AGY_NATIVE_PROVIDER = "agy-native";
export const MAC_XML_PROVIDER = "mac-xml";
export const MAC_NATIVE_PROVIDER = "mac-native";
export const MAC_HERMES_PROVIDER = "mac-hermes";
export const WEB_XML_PROVIDER = "web-xml";

export const GEMINI_VARIANTS = Object.freeze({
  [AGY_XML_PROVIDER]: Object.freeze({
    provider: AGY_XML_PROVIDER,
    channel: "agy",
    toolMode: "xml",
    authProvider: GEMINI_AUTH_PROVIDERS.AGY,
    textDialect: false,
  }),
  [AGY_NATIVE_PROVIDER]: Object.freeze({
    provider: AGY_NATIVE_PROVIDER,
    channel: "agy",
    toolMode: "native",
    authProvider: GEMINI_AUTH_PROVIDERS.AGY,
    textDialect: false,
  }),
  [MAC_XML_PROVIDER]: Object.freeze({
    provider: MAC_XML_PROVIDER,
    channel: "mac",
    toolMode: "xml",
    authProvider: GEMINI_AUTH_PROVIDERS.MAC,
    textDialect: true,
  }),
  [MAC_NATIVE_PROVIDER]: Object.freeze({
    provider: MAC_NATIVE_PROVIDER,
    channel: "mac",
    toolMode: "native",
    authProvider: GEMINI_AUTH_PROVIDERS.MAC,
    textDialect: false,
  }),
  // mac-hermes mirrors mac-xml but speaks OMP's official Hermes in-band dialect.
  [MAC_HERMES_PROVIDER]: Object.freeze({
    provider: MAC_HERMES_PROVIDER,
    channel: "mac",
    toolMode: "hermes",
    authProvider: GEMINI_AUTH_PROVIDERS.MAC,
    textDialect: true,
  }),
  [WEB_XML_PROVIDER]: Object.freeze({
    provider: WEB_XML_PROVIDER,
    channel: "web",
    toolMode: "xml",
    authProvider: GEMINI_AUTH_PROVIDERS.WEB,
    textDialect: true,
  }),
});

export const GEMINI_VARIANT_LIST = Object.freeze(Object.values(GEMINI_VARIANTS));
export const GEMINI_VARIANT_PROVIDERS = Object.freeze(Object.keys(GEMINI_VARIANTS));
export const AGY_VARIANT_PROVIDERS = Object.freeze(
  GEMINI_VARIANT_LIST.filter((variant) => variant.channel === "agy").map((variant) => variant.provider),
);
export const MAC_VARIANT_PROVIDERS = Object.freeze(
  GEMINI_VARIANT_LIST.filter((variant) => variant.channel === "mac").map((variant) => variant.provider),
);
export const WEB_VARIANT_PROVIDERS = Object.freeze(
  GEMINI_VARIANT_LIST.filter((variant) => variant.channel === "web").map((variant) => variant.provider),
);
export const TEXT_DIALECT_VARIANT_PROVIDERS = Object.freeze(
  GEMINI_VARIANT_LIST.filter((variant) => variant.textDialect).map((variant) => variant.provider),
);

/** Look up metadata for one of the 5 public Gemini variant providers, or null (including `web-native`). */
export function getGeminiVariant(provider) {
  if (typeof provider !== "string") return null;
  return Object.hasOwn(GEMINI_VARIANTS, provider) ? GEMINI_VARIANTS[provider] : null;
}

/**
 * Parse a `provider/model` selector when its provider is one of the 5 exposed
 * channel-mode variants (`agy-xml`, `agy-native`, `mac-xml`, `mac-native`, `web-xml`).
 */
export function parseGeminiVariantRef(ref) {
  if (typeof ref !== "string") return null;
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  const provider = ref.slice(0, slash);
  const variant = getGeminiVariant(provider);
  if (!variant) return null;
  const modelId = ref.slice(slash + 1).trim();
  if (!modelId) return null;
  return { variant, provider, modelId };
}

/**
 * Resolve `agy-xml/<model>` or `agy-native/<model>` (Gemini, Claude, etc.)
 * onto the backing `antigravity-cli/<model>` reference and explicit tool mode.
 */
export function resolveAgyVariantRef(ref) {
  const parsed = parseGeminiVariantRef(ref);
  if (!parsed || parsed.variant.channel !== "agy") return null;
  return {
    variant: parsed.variant,
    provider: parsed.provider,
    modelId: parsed.modelId,
    authProvider: parsed.variant.authProvider,
    authRef: `${parsed.variant.authProvider}/${parsed.modelId}`,
    toolMode: parsed.variant.toolMode,
  };
}

/** Project backing `antigravity-cli` models (Gemini + Claude) into public `agy-xml` and `agy-native` entries. */
export function projectAgyVariantModels(models, disabledProviders = new Set()) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const disabled = disabledProviders instanceof Set ? disabledProviders : new Set(disabledProviders ?? []);
  if (disabled.has(GEMINI_AUTH_PROVIDERS.AGY)) return [];
  const activeProviders = AGY_VARIANT_PROVIDERS.filter((provider) => !disabled.has(provider));
  if (activeProviders.length === 0) return [];
  const projected = [];
  for (const model of models) {
    if (model?.provider !== GEMINI_AUTH_PROVIDERS.AGY || !model?.id) continue;
    for (const provider of activeProviders) {
      projected.push({ ...model, provider });
    }
  }
  return projected;
}
