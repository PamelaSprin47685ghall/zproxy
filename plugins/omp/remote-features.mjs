// Compose server-only compatibility features (plugins, Kiro sync, Cline pinning, Copilot Auto).

import { createClinePin } from "./features/cline-pin.mjs";
import { createCopilotAuto, getWireInfo } from "./features/copilot-auto.mjs";
import { createKiroSyncController, syncKiro } from "./features/kiro-sync.mjs";
import { createPluginLoader } from "./features/plugin-loader.mjs";
import { loadConfig } from "./shim/config.mjs";
import { CredentialRepository } from "./shim/credentials.mjs";
import { readOutboundBodyText, requestUrl, withRequestBody } from "./shim/outbound.mjs";
import { traceContext, traceHeaders, traceUrl } from "./trace.mjs";

export { getWireInfo, syncKiro };

const MAX_BODY_BYTES = 64 * 1024 * 1024;

export async function createRemoteFeatures({ config, storage, registry, fetch: baseFetch = fetch }) {
  const empty = {
    fetch: (input, init, next = baseFetch) => next(input, init),
    dispatch: (request, peer, scope, next) => next(request, peer, scope),
    refresh: async () => {},
    close: async () => {},
    usesCustomTransport: () => false,
  };
  if (!config.shimsConfig) return empty;

  const settings = loadConfig(config.shimsConfig);
  const features = settings.features;
  const repository = new CredentialRepository({ agentDbPath: config.authDatabase });
  const pluginLoader = createPluginLoader({
    pluginConfig: features["plugin-bridge"],
    tokens: settings.pluginBridge.tokens,
    storage,
    registry,
    repository,
  });
  const kiroController = createKiroSyncController({
    kiroConfig: features["kiro-credential-sync"],
    storage,
  });

  let closed = false;
  try {
    await pluginLoader.init();
    await kiroController.start();
  } catch (error) {
    await kiroController.close();
    await pluginLoader.close();
    repository.close();
    throw error;
  }

  const copilotAuto = createCopilotAuto({ config: features["copilot-auto"], registry });
  const clinePin = createClinePin(features["cline-pin-upstream"]);

  const shapedFetch = async (input, init, next = baseFetch) => {
    const url = requestUrl(input);
    const copilotTarget = copilotAuto.isTarget(url);
    const clineTargeted = clinePin.isTarget(url);
    if (!copilotTarget && !clineTargeted) return next(input, init);
    const text = await readOutboundBodyText(input, init);
    if (text === undefined || Buffer.byteLength(text) > MAX_BODY_BYTES) {
      throw new Error("The provider request body cannot be rewritten within its limit.");
    }
    const outgoing = clineTargeted ? clinePin.rewrite(text) : text;
    const replay = withRequestBody(input, init, outgoing);
    traceContext.getStore()?.write("feature_rewrite", {
      url: traceUrl(url),
      body: outgoing,
      headers: traceHeaders(replay.init.headers),
    });
    if (!copilotTarget) return next(replay.target, replay.init);
    return copilotAuto.interceptFetch({ input, init, url, outgoing, replay, next });
  };

  return {
    fetch: shapedFetch,
    dispatch: copilotAuto.wrapDispatch,
    refresh: kiroController.refresh,
    usesCustomTransport: pluginLoader.usesCustomTransport,
    async close() {
      if (closed) return;
      closed = true;
      await kiroController.close();
      await pluginLoader.close();
      repository.close();
    },
  };
}
