// ClinePass: pure helpers to match Cline chat URLs and pin upstream channels.

import { matchHttpsHost } from "./contracts.mjs";

/** True when the URL is the configured Cline chat endpoint. */
export function isClineChatUrl(url, target) {
  if (!target) return false;
  const { matched, url: parsed } = matchHttpsHost(url, target.hosts, { allowHttp: target.allowHttp });
  if (!matched || !parsed) return false;
  return parsed.pathname === target.expectedPath;
}

/** Normalize one channel entry to a non-empty string list. */
function channelList(entry) {
  if (typeof entry === "string") return entry === "" ? [] : [entry];
  if (Array.isArray(entry)) return entry.filter((value) => typeof value === "string" && value !== "");
  if (entry && typeof entry === "object" && Array.isArray(entry.only)) {
    return entry.only.filter((value) => typeof value === "string" && value !== "");
  }
  return [];
}

/** Rewrite one body with the channel pins. Return a new body or undefined. */
export function rewriteClineBody(bodyText, { modelChannels, defaultUpstream, modelFilter }) {
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  if (modelFilter.length > 0 && !modelFilter.includes(parsed.model)) return undefined;

  const model = typeof parsed.model === "string" ? parsed.model : "";
  const stripped = model.startsWith("cline-pass/") ? model.slice("cline-pass/".length) : model;
  const configured = modelChannels[model] ?? modelChannels[stripped];
  const only = configured === undefined ? channelList(defaultUpstream) : channelList(configured);
  if (only.length === 0) return undefined;

  // Preserve a caller-supplied pin when already present.
  const callerOnly = parsed.provider?.only ?? parsed.providerOptions?.gateway?.only;
  if (!Array.isArray(callerOnly) || callerOnly.length === 0) {
    parsed.provider = { ...(parsed.provider ?? {}), only };
    parsed.providerOptions = {
      ...(parsed.providerOptions ?? {}),
      gateway: { ...(parsed.providerOptions?.gateway ?? {}), only },
    };
  }

  return JSON.stringify(parsed);
}
