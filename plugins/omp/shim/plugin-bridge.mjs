// Plugin discovery and minimal host adapter for installed OMP plugins.

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { report, verboseLog } from "./contracts.mjs";

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function hasEntries(value) {
  return typeof value === "string" || (Array.isArray(value) && value.length > 0);
}

function isInside(root, value) {
  const rel = relative(resolve(root), resolve(value));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveEntryFile(packageDir, entry) {
  if (typeof entry !== "string" || entry === "" || isAbsolute(entry)) return undefined;
  const candidate = resolve(packageDir, entry);
  if (!isInside(packageDir, candidate)) return undefined;

  let stat;
  try {
    stat = statSync(candidate);
  } catch {
    return undefined;
  }
  if (stat.isFile()) return candidate;
  if (!stat.isDirectory()) return undefined;

  for (const name of ["index.js", "index.mjs", "index.ts", "index.cjs"]) {
    const index = join(candidate, name);
    try {
      if (statSync(index).isFile()) return index;
    } catch {}
  }
  return undefined;
}

function addManifestEntries(out, packageDir, value) {
  const values = Array.isArray(value) ? value : [value];
  for (const entry of values) {
    const resolved = resolveEntryFile(packageDir, entry);
    if (resolved && !out.includes(resolved)) out.push(resolved);
  }
}

/**
 * Extension entry points of one installed plugin.
 * Preference: `omp.extensions`, then `pi.extensions`, then `main`.
 */
export function entryPointsOf(packageDir, packageJson, manifest, enabledFeatures = null) {
  if (!packageDir || !packageJson || typeof packageJson !== "object") return [];
  const out = [];

  if (hasEntries(packageJson.omp?.extensions)) {
    addManifestEntries(out, packageDir, packageJson.omp.extensions);
  } else if (hasEntries(packageJson.pi?.extensions)) {
    addManifestEntries(out, packageDir, packageJson.pi.extensions);
  } else if (typeof packageJson.main === "string" && packageJson.main !== "") {
    addManifestEntries(out, packageDir, packageJson.main);
  }

  const features = manifest?.features;
  if (features && typeof features === "object") {
    const enabled = Array.isArray(enabledFeatures)
      ? enabledFeatures
      : enabledFeatures === null
        ? Object.keys(features).filter((name) => features[name]?.default === true)
        : [];
    for (const name of enabled) {
      const feature = features[name];
      if (feature && hasEntries(feature.extensions)) addManifestEntries(out, packageDir, feature.extensions);
    }
  }

  return out;
}

function packagePath(nodeModules, name) {
  if (typeof name !== "string" || name === "" || isAbsolute(name)) return undefined;
  const candidate = resolve(nodeModules, name);
  if (!isInside(nodeModules, candidate) || candidate === resolve(nodeModules)) return undefined;
  return candidate;
}

/**
 * Enumerate enabled plugins from `package.json` and `omp-plugins.lock.json`.
 */
export function discoverPlugins(pluginsDir) {
  const nodeModules = join(pluginsDir, "node_modules");
  if (!existsSync(nodeModules)) return [];

  const packageJson = readJson(join(pluginsDir, "package.json")) ?? {};
  const lock = readJson(join(pluginsDir, "omp-plugins.lock.json")) ?? {};
  const lockPlugins = lock.plugins && typeof lock.plugins === "object" ? lock.plugins : {};

  const names = new Set(Object.keys(packageJson.dependencies ?? {}));
  for (const name of Object.keys(lockPlugins)) names.add(name);
  names.delete("zproxy-omp");

  const plugins = [];
  for (const name of names) {
    const runtime = lockPlugins[name];
    if (runtime && runtime.enabled === false) {
      verboseLog(`plugin ${name} is disabled in the lockfile`);
      continue;
    }
    const packageDir = packagePath(nodeModules, name);
    if (!packageDir || !existsSync(packageDir)) continue;

    const manifestJson = readJson(join(packageDir, "package.json"));
    if (!manifestJson) {
      report(`plugin ${name} has no readable package.json`);
      continue;
    }
    const manifest = manifestJson.omp ?? manifestJson.pi;
    if (!manifest || typeof manifest !== "object") continue;

    const enabledFeatures = Array.isArray(runtime?.enabledFeatures) ? runtime.enabledFeatures : null;
    const entries = entryPointsOf(packageDir, manifestJson, manifest, enabledFeatures);
    if (entries.length === 0) {
      verboseLog(`plugin ${name} declares no extension entry`);
      continue;
    }
    plugins.push({
      name,
      version: typeof manifestJson.version === "string" ? manifestJson.version : "0.0.0",
      packageDir,
      entries,
      enabledFeatures,
    });
  }
  return plugins;
}

/** Minimal plugin host surface exposed when loading OMP plugins on the server. */
export function createPluginHost(onProvider, { onUnregister } = {}) {
  const eventHandlers = new Map();
  const reported = new Set();

  const unsupported = (name) => {
    if (reported.has(name)) return;
    reported.add(name);
    report(`plugin host: ${name}() is not implemented in the gateway; ignored`);
  };

  const on = (event, handler) => {
    if (typeof event !== "string" || typeof handler !== "function") {
      unsupported("on");
      return () => {};
    }
    let handlers = eventHandlers.get(event);
    if (!handlers) {
      handlers = new Set();
      eventHandlers.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) eventHandlers.delete(event);
    };
  };

  return {
    registerProvider(id, config) {
      if (typeof id !== "string" || id === "" || !config || typeof config !== "object") {
        report("plugin host: registerProvider expects a provider name and a config object", { id });
        return;
      }
      onProvider(id, config);
    },
    unregisterProvider(id) {
      if (typeof id !== "string" || id === "") {
        report("plugin host: unregisterProvider expects a provider name");
        return;
      }
      onUnregister?.(id);
    },
    registerCommand() {
      unsupported("registerCommand");
    },
    registerTool() {
      unsupported("registerTool");
    },
    registerHook() {
      unsupported("registerHook");
    },
    registerSkill() {
      unsupported("registerSkill");
    },
    registerTheme() {
      unsupported("registerTheme");
    },
    on,
    events: {
      on,
      emit(event, ...args) {
        for (const handler of eventHandlers.get(event) ?? []) {
          try {
            handler(...args);
          } catch (error) {
            report(`plugin event "${event}" handler failed`, { error: errorMessage(error) });
          }
        }
      },
    },
  };
}
