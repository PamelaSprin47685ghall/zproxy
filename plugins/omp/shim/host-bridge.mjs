// Extension provider metadata registry and vendored host-compatibility package loader.

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { report, verboseLog } from "./contracts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDOR_ROOT = resolve(HERE, "vendor");

const VENDOR_PACKAGES = Object.freeze([
  Object.freeze({
    directory: "earendil-works-pi-ai",
    name: "@earendil-works/pi-ai",
    entry: "index.mjs",
    subpaths: Object.freeze({ compat: "compat.mjs" }),
  }),
  Object.freeze({
    directory: "earendil-works-pi-coding-agent",
    name: "@earendil-works/pi-coding-agent",
    entry: "index.mjs",
    subpaths: Object.freeze({}),
  }),
]);

const STATE_KEY = Symbol.for("zproxy.omp.host-bridge.state");
const VENDOR_KEY = Symbol.for("zproxy.omp.host-bridge.vendor");
const TIMEOUT = Symbol.for("zproxy.omp.timeout");

const EXTENSION_REFRESH_TTL_MS = 60_000;
const EXTENSION_REFRESH_TIMEOUT_MS = 15_000;

function state() {
  let current = globalThis[STATE_KEY];
  if (current) return current;

  current = {
    extensionProviders: new Map(),
    extensionRefreshes: new Map(),
    vendor: { modules: new Map(), pluginInstalled: false, mode: undefined },
  };
  Object.defineProperty(globalThis, STATE_KEY, { value: current, configurable: true });
  return current;
}

function isThenable(value) {
  return (
    value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function"
  );
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function withTimeout(task, timeoutMs) {
  let timer;
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(TIMEOUT), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([Promise.resolve(task), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function assertInside(root, target, label) {
  const rel = relative(resolve(root), resolve(target));
  if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return;
  throw new Error(`${label} escapes ${root}: ${target}`);
}

// ---------------------------------------------------------------------------
// Extension provider metadata
// ---------------------------------------------------------------------------

function extensionDescriptor(entry) {
  return {
    id: entry.name,
    api: entry.api,
    baseUrl: entry.baseUrl,
    headers: entry.headers && typeof entry.headers === "object" ? { ...entry.headers } : entry.headers,
    streamSimple: entry.streamSimple,
    models: (entry.models ?? []).map((model) => ({ ...model })),
    fetchDynamicModels: entry.fetchDynamicModels,
    resolveApiKey: entry.resolveApiKey,
  };
}

/** Publish the model metadata and transport of one extension provider. */
export function registerExtensionProviderMeta(name, meta) {
  if (typeof name !== "string" || name === "" || !meta || typeof meta !== "object") {
    throw new TypeError("registerExtensionProviderMeta expects a provider name and a metadata object");
  }
  const shared = state();
  const entry = {
    name,
    ...meta,
    models: Array.isArray(meta.models) ? meta.models.map((model) => ({ ...model })) : [],
    headers: meta.headers && typeof meta.headers === "object" ? { ...meta.headers } : meta.headers,
  };
  shared.extensionProviders.set(name, entry);
  shared.extensionRefreshes.delete(name);
  return () => {
    if (shared.extensionProviders.get(name) === entry) shared.extensionProviders.delete(name);
  };
}

/** Return the transport descriptor of one extension provider, or undefined. */
export function getExtensionProvider(name) {
  const entry = state().extensionProviders.get(name);
  return entry ? extensionDescriptor(entry) : undefined;
}

async function refreshExtensionProvider(shared, entry, credentials) {
  const record = shared.extensionRefreshes.get(entry.name) ?? { at: 0, running: undefined };
  if (record.running) return record.running;
  const now = Date.now();
  if (now - record.at < EXTENSION_REFRESH_TTL_MS) return undefined;
  record.at = now;
  shared.extensionRefreshes.set(entry.name, record);

  const task = (async () => {
    try {
      let token = entry.resolveApiKey?.();
      if (isThenable(token)) token = await token;
      if (!token && typeof credentials?.resolve === "function") {
        const credential = await credentials.resolve(entry.name);
        token = typeof credential === "string" ? credential : credential?.secret;
      }
      if (typeof token !== "string" || token === "") return;

      const fresh = await withTimeout(entry.fetchDynamicModels(token), EXTENSION_REFRESH_TIMEOUT_MS);
      if (fresh === TIMEOUT || !Array.isArray(fresh) || fresh.length === 0) return;
      if (shared.extensionProviders.get(entry.name) !== entry) return;

      const models = fresh.filter((model) => model && typeof model === "object").map((model) => ({ ...model }));
      if (models.length > 0) entry.models = models;
    } catch (error) {
      verboseLog("host-bridge: dynamic extension model refresh failed", {
        provider: entry.name,
        error: errorMessage(error),
      });
    }
  })();
  record.running = task;
  const settle = () => {
    if (record.running === task) record.running = undefined;
  };
  task.then(settle, settle);
  return task;
}

/** Refresh models for extension providers that declare `fetchDynamicModels`. Never throws. */
export async function refreshExtensionProviders({ credentials } = {}) {
  const shared = state();
  const entries = [...shared.extensionProviders.values()].filter(
    (entry) => typeof entry.fetchDynamicModels === "function",
  );
  await Promise.all(entries.map((entry) => refreshExtensionProvider(shared, entry, credentials)));
}

/** List extension-provider models as OpenAI `/v1/models` rows. */
export function listExtensionProviders() {
  const rows = [];
  for (const [name, meta] of state().extensionProviders) {
    for (const model of meta.models ?? []) {
      if (!model || typeof model.id !== "string") continue;
      if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0) continue;
      rows.push({
        id: `${name}/${model.id}`,
        object: "model",
        owned_by: name,
        api: model.api ?? meta.api,
        context_length: model.contextWindow,
        max_output_tokens: Number.isFinite(model.maxTokens) ? model.maxTokens : 0,
        input_modalities: ["text"],
      });
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Vendor compatibility packages
// ---------------------------------------------------------------------------

/** Import one vendored shim by package name. */
export async function loadVendorShim(name = "@earendil-works/pi-ai") {
  const pkg = VENDOR_PACKAGES.find((candidate) => candidate.name === name);
  if (!pkg) throw new Error(`Unknown vendored package: ${name}`);
  const shared = state();
  const cached = shared.vendor.modules.get(name);
  if (cached) return cached;
  const entry = join(VENDOR_ROOT, pkg.directory, pkg.entry);
  const module = await import(pathToFileURL(entry).href);
  shared.vendor.modules.set(name, module);
  return module;
}

async function loadVendorModules() {
  const modules = new Map();
  for (const pkg of VENDOR_PACKAGES) {
    const root = resolve(VENDOR_ROOT, pkg.directory);
    assertInside(VENDOR_ROOT, root, "vendor package");
    const entry = resolve(root, pkg.entry);
    assertInside(root, entry, "vendor entry");
    modules.set(pkg.name, { entry, module: await import(pathToFileURL(entry).href) });
    for (const [subpath, file] of Object.entries(pkg.subpaths)) {
      const target = resolve(root, file);
      assertInside(root, target, "vendor subpath");
      modules.set(`${pkg.name}/${subpath}`, { entry: target, module: await import(pathToFileURL(target).href) });
    }
  }
  return modules;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function installBunVendorPlugin(modules) {
  const shared = state();
  const existing = globalThis[VENDOR_KEY];
  if (existing?.installed || shared.vendor.pluginInstalled) return;

  Bun.plugin({
    name: "zproxy:omp-vendor-packages",
    setup(build) {
      for (const pkg of VENDOR_PACKAGES) {
        const root = resolve(VENDOR_ROOT, pkg.directory);
        const rootModule = modules.get(pkg.name);
        if (rootModule) {
          build.module(pkg.name, () => ({ exports: rootModule.module, loader: "object" }));
        }
        for (const [subpath] of Object.entries(pkg.subpaths)) {
          const subModule = modules.get(`${pkg.name}/${subpath}`);
          if (!subModule) continue;
          build.module(`${pkg.name}/${subpath}`, () => ({ exports: subModule.module, loader: "object" }));
        }
        if (typeof build.onResolve === "function") {
          build.onResolve({ filter: new RegExp(`^${escapeRegExp(pkg.name)}(?:/.*)?$`), namespace: "file" }, (args) => {
            const suffix = args.path === pkg.name ? "" : args.path.slice(pkg.name.length + 1);
            if (suffix === "") return { path: resolve(root, pkg.entry) };
            const file = pkg.subpaths[suffix];
            if (!file) return undefined;
            return { path: resolve(root, file) };
          });
        }
      }
    },
  });

  shared.vendor.pluginInstalled = true;
  shared.vendor.mode = "plugin";
  Object.defineProperty(globalThis, VENDOR_KEY, {
    value: { installed: true },
    configurable: true,
  });
}

/** Hash one directory tree. Symlinks are hashed by target text, not followed. */
export function hashTree(root) {
  const hash = createHash("sha256");
  let files = 0;
  const walk = (directory, prefix) => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const absolutePath = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        hash.update(`link\0${relativePath}\0${readlinkSync(absolutePath)}\0`);
        continue;
      }
      if (entry.isDirectory()) {
        hash.update(`dir\0${relativePath}\0`);
        walk(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      const content = readFileSync(absolutePath);
      hash.update(`file\0${relativePath}\0${content.length}\0`);
      hash.update(content);
      files += 1;
    }
  };
  walk(root, "");
  hash.update(`count\0${files}\0`);
  return hash.digest("hex");
}

function directoryHashOrNull(path) {
  try {
    return statSync(path).isDirectory() ? hashTree(path) : null;
  } catch {
    return null;
  }
}

function packageSegments(name) {
  const parts = name.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") throw new Error(`Invalid package name: ${name}`);
  return parts;
}

function copyVendorPackage(shared, pluginsDir, pkg) {
  const source = resolve(VENDOR_ROOT, pkg.directory);
  assertInside(VENDOR_ROOT, source, "vendor source");
  if (!existsSync(source)) {
    report(`vendor package ${pkg.name} is missing`, { source });
    return false;
  }

  const nodeModules = resolve(pluginsDir, "node_modules");
  const [scope, name] = packageSegments(pkg.name);
  const target = resolve(nodeModules, scope, name);
  assertInside(nodeModules, target, "vendor target");

  const sourceHash = hashTree(source);
  if (existsSync(target) && directoryHashOrNull(target) === sourceHash) {
    verboseLog(`vendor package ${pkg.name} is current`);
    return true;
  }

  const nonce = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const stagingRoot = resolve(pluginsDir, `.zproxy-omp-vendor-${nonce}`);
  assertInside(pluginsDir, stagingRoot, "vendor staging");
  const staged = join(stagingRoot, "package");
  const backup = resolve(dirname(target), `.${basename(target)}.old-${nonce}`);
  assertInside(nodeModules, backup, "vendor backup");

  let movedOld = false;
  try {
    mkdirSync(stagingRoot, { recursive: true });
    cpSync(source, staged, { recursive: true });
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) {
      renameSync(target, backup);
      movedOld = true;
    }
    renameSync(staged, target);
    if (movedOld) rmSync(backup, { recursive: true, force: true });
    shared.vendor.mode = "copy";
    return true;
  } catch (error) {
    report(`cannot install vendored ${pkg.name}`, { error: errorMessage(error) });
    if (movedOld && !existsSync(target)) {
      try { renameSync(backup, target); } catch {}
    }
    return false;
  } finally {
    try { rmSync(stagingRoot, { recursive: true, force: true }); } catch {}
  }
}

/** Install the vendored host-compatibility packages via in-memory Bun.plugin or atomic copy fallback. */
export async function installVendorPlugin({ pluginsDir } = {}) {
  const shared = state();
  const directory = pluginsDir;
  const installed = VENDOR_PACKAGES.map((pkg) => pkg.name);
  if (typeof directory !== "string" || directory === "") {
    report("installVendorPlugin requires the runtime plugins directory");
    return { installed: [], dispose() {} };
  }

  let modules;
  try {
    modules = await loadVendorModules();
  } catch (error) {
    report("vendored packages are unavailable", { error: errorMessage(error) });
    return { installed: [], dispose() {} };
  }

  if (typeof Bun !== "undefined" && typeof Bun.plugin === "function") {
    try {
      installBunVendorPlugin(modules);
      return { installed, dispose() {} };
    } catch (error) {
      report("Bun.plugin vendor mapping failed; falling back to a copy", {
        error: errorMessage(error),
      });
    }
  }

  const result = [];
  for (const pkg of VENDOR_PACKAGES) {
    if (copyVendorPackage(shared, directory, pkg)) result.push(pkg.name);
  }
  return { installed: result, dispose() {} };
}
