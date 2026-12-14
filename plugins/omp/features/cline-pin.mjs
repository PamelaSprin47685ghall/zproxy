// ClinePass upstream channel pinning policy wrapper.

import { isClineChatUrl, rewriteClineBody } from "../shim/cline-pin-upstream.mjs";

/** Create a compiled ClinePass matcher and body rewriter from feature settings. */
export function createClinePin(clineConfig) {
  const enabled = clineConfig?.enabled !== false;
  let target;
  if (enabled) {
    const raw = clineConfig.baseURL || (clineConfig.host ? `https://${clineConfig.host}` : "");
    if (raw) {
      try {
        const parsed = new URL(raw);
        target = {
          hosts: [parsed.hostname],
          allowHttp: parsed.protocol === "http:",
          expectedPath: `${parsed.pathname.replace(/\/$/, "")}/chat/completions`,
        };
      } catch {
        target = undefined;
      }
    }
  }
  const modelFilter = String(clineConfig?.models ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  return {
    isTarget(url) {
      return enabled && Boolean(target) && isClineChatUrl(url, target);
    },
    rewrite(bodyText) {
      return (
        rewriteClineBody(bodyText, {
          modelChannels: clineConfig?.modelChannels ?? {},
          defaultUpstream: clineConfig?.upstream,
          modelFilter,
        }) ?? bodyText
      );
    },
  };
}
