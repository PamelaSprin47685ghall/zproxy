// Bounded, deadline-guarded loader for bundled and installed OMP provider plugins.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { report } from "../shim/contracts.mjs";
import { installVendorPlugin, loadVendorShim, registerExtensionProviderMeta } from "../shim/host-bridge.mjs";
import { createPluginHost, discoverPlugins } from "../shim/plugin-bridge.mjs";

const DEFAULT_PLUGIN_DEADLINE_MS = 15_000;
const BUNDLED_PLUGINS_DIR = fileURLToPath(new URL("../plugins/", import.meta.url));
const PLUGIN_DEADLINE = Symbol.for("zproxy.plugin-deadline");

function errorMessage(error) {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
}

async function withDeadline(task, timeoutMs) {
  let timer;
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(PLUGIN_DEADLINE), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Own discovery, eager deadline-bounded initialization, extension provider metadata
 * registration, and LIFO teardown for OMP plugins.
 */
export function createPluginLoader({ pluginConfig, tokens = {}, storage, registry, repository }) {
  const providers = new Map();
  const disposers = [];
  let stopped = false;
  let pluginDeadlinePassed = false;

  const runDisposer = async (dispose, name) => {
    try {
      await dispose();
    } catch (error) {
      report(`plugin-bridge: ${name} disposer failed`, { error: errorMessage(error) });
    }
  };

  const releaseProviders = () => {
    for (const [id, entry] of providers) {
      try {
        entry.dispose();
      } catch (error) {
        report(`plugin-bridge: ${id} metadata dispose failed`, { error: errorMessage(error) });
      }
      try {
        registry.unregisterProvider(id);
      } catch (error) {
        report(`plugin-bridge: unregisterProvider(${id}) failed`, { error: errorMessage(error) });
      }
    }
    providers.clear();
  };

  const register = (id, supplied, packageName, shim) => {
    if (stopped) {
      report(`plugin-bridge: ${packageName} registered ${id} after close; discarded`);
      return;
    }
    if (pluginDeadlinePassed) {
      report(`plugin-bridge: ${packageName} registered ${id} after the initialization deadline; discarded`);
      return;
    }
    const value = { ...supplied };
    if (value.oauth === true) delete value.oauth;
    if (value.models?.length === 1 && (registry.getProviderModels?.(id)?.length ?? 0) > 1) delete value.models;
    if (Object.hasOwn(tokens, id)) {
      const token = repository.resolveTokenSpec(tokens[id]);
      if (typeof token === "string" && token) storage.keys.setConfig(id, token);
      else if (token !== undefined) throw new Error("The configured provider token is not a string.");
    }
    if (value.streamSimple && value.api) shim.registerTransport?.(value.api, value.streamSimple);
    const sourceId = `zproxy-plugin:${packageName}`;
    registry.registerProvider(id, value, sourceId);
    providers.get(id)?.dispose();
    const dispose = registerExtensionProviderMeta(id, {
      api: value.api,
      baseUrl: value.baseUrl,
      headers: value.headers,
      models: value.models,
      streamSimple: value.streamSimple ?? shim.streamSimple,
      fetchDynamicModels: value.fetchDynamicModels,
      resolveApiKey: () => repository.resolveTokenSpec(tokens[id]),
    });
    providers.set(id, { api: value.api, custom: typeof value.streamSimple === "function", dispose });
  };

  const init = async () => {
    if (!pluginConfig?.enabled) return;
    const directory = resolve(pluginConfig.pluginsDir ?? BUNDLED_PLUGINS_DIR);
    const selected = Array.isArray(pluginConfig.plugins) ? new Set(pluginConfig.plugins) : undefined;
    const advertised = discoverPlugins(directory).filter((plugin) => !selected || selected.has(plugin.name));
    if (!advertised.length) return;

    const vendor = await installVendorPlugin({ pluginsDir: directory });
    disposers.push(vendor.dispose);
    const shim = await loadVendorShim("@earendil-works/pi-ai");
    shim.setHostStream?.(streamSimple);

    const load = (async () => {
      for (const plugin of advertised) {
        for (const entry of plugin.entries) {
          if (stopped || pluginDeadlinePassed) return;
          let initialize;
          try {
            const module = await import(entry);
            initialize = module.default ?? module;
          } catch (error) {
            report(`plugin-bridge: cannot import ${entry}`, { error: errorMessage(error) });
            continue;
          }
          if (typeof initialize !== "function") {
            report(`plugin-bridge: ${entry} has no initializer`);
            continue;
          }
          const host = createPluginHost((id, value) => register(id, value, plugin.name, shim), {
            onUnregister(id) {
              if (stopped) return;
              const entryRecord = providers.get(id);
              if (!entryRecord) return;
              entryRecord.dispose();
              providers.delete(id);
              registry.unregisterProvider(id);
            },
          });
          let dispose;
          try {
            dispose = await initialize(host);
          } catch (error) {
            report(`plugin-bridge: ${plugin.name} threw during init`, { error: errorMessage(error) });
            continue;
          }
          if (typeof dispose === "function") {
            if (stopped || pluginDeadlinePassed) await runDisposer(dispose, plugin.name);
            else disposers.push(dispose);
          }
        }
      }
    })();

    const settled = load.catch((error) => {
      report("plugin-bridge: plugin initialization failed", { error: errorMessage(error) });
    });
    const deadline = Number.isFinite(pluginConfig.eagerTimeoutMs) && pluginConfig.eagerTimeoutMs > 0
      ? pluginConfig.eagerTimeoutMs
      : DEFAULT_PLUGIN_DEADLINE_MS;
    if ((await withDeadline(settled, deadline)) === PLUGIN_DEADLINE) {
      pluginDeadlinePassed = true;
      report(`plugin-bridge: plugin initialization exceeded ${deadline}ms; discarding later registrations`);
    }
  };

  const close = async () => {
    stopped = true;
    for (const dispose of disposers.splice(0).reverse()) {
      await runDisposer(dispose, "plugin-bridge");
    }
    releaseProviders();
  };

  return {
    init,
    usesCustomTransport: (model) => [...providers.values()].some((entry) => entry.custom && entry.api === model.api),
    close,
  };
}
