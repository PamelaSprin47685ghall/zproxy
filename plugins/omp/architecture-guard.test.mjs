// Static and runtime architecture guards for plugins/omp.
// Enforces acyclic layered boundaries, zero preload-era zombie residue,
// AppImage package manifest integrity, and side-effect-free module imports.

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";

const OMP_DIR = dirname(fileURLToPath(import.meta.url));
const SKIP_DIRS = new Set(["node_modules", "vendor", "forge", "bin", "plugins", "__pycache__"]);

const EXPECTED_LIB_MODULES = Object.freeze([
  "decode-frame.mjs",
  "errors.mjs",
  "gemini-variants.mjs",
  "headers.mjs",
  "media.mjs",
  "prefix-trie.mjs",
  "pug-replay.mjs",
  "sse.mjs",
  "streams.mjs",
  "usage.mjs",
  "worker-process.mjs",
  "xml-dialect.mjs",
]);

const FORBIDDEN_ZOMBIE_FILES = Object.freeze([
  "router/admin-token.mjs",
  "shim/telemetry.mjs",
]);

const ZOMBIE_IDENTIFIERS = Object.freeze([
  "addInboundMiddleware",
  "addFetchHandler",
  "installHostBridge",
  "getHostBridge",
  "resetInboundForTests",
  "resetOutboundForTests",
  "__OMP_SHIMS_HOST__",
  "isGatewayProcess",
  "isBrokerProcess",
  "isServiceProcess",
  "syncKiroCredential",
  "registerCustomProviderMeta",
  "resolveCommandKey",
]);

const ZOMBIE_LITERALS = Object.freeze([
  "scripts/migrate-v2.mjs",
  "auth-broker.token",
  "auth-gateway.token",
]);

const ROOT_NO_ROUTER_FILES = new Set([
  "remote-handoff.mjs",
  "remote-passthrough.mjs",
  "remote-gemini-web.mjs",
  "remote-gemini-remote.mjs",
]);

const RUNTIME_ENTRYPOINTS = Object.freeze([
  "local.mjs",
  "remote.mjs",
  "gemini-web-login.mjs",
  "gemini-remote-login.mjs",
]);

const transpiler = new Bun.Transpiler({ loader: "js" });

/** Enumerate all non-test production .mjs files under rootDir. */
function collectProductionFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith(".mjs") || entry.name.endsWith(".test.mjs")) continue;
      out.push(relative(rootDir, join(dir, entry.name)).replaceAll("\\", "/"));
    }
  };
  walk(rootDir);
  return out.sort();
}

/**
 * Strip comments and string/template contents while preserving quotes,
 * so non-literal `import(...)` checks cannot false-positive on prose.
 */
function stripCommentsAndStringBodies(source) {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i++;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (quote === "`" && c === "$" && source[i + 1] === "{") {
          out += "${";
          i += 2;
          let depth = 1;
          while (i < len && depth > 0) {
            if (source[i] === "{") depth++;
            else if (source[i] === "}") depth--;
            out += source[i++];
          }
          continue;
        }
        if (c === quote) {
          out += quote;
          i++;
          break;
        }
        if (c === "\n") out += "\n";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Parse static imports, re-exports, dynamic imports, and require calls from one module. */
function scanModuleImports(source) {
  const withoutShebang = source.replace(/^#![^\r\n]*/, "");
  const imports = transpiler.scanImports(withoutShebang);
  const cleaned = stripCommentsAndStringBodies(withoutShebang);
  // Any `import(` whose argument is not a plain string/template literal is dynamic-expr.
  const dynamicCallRe = /(?:^|[^.\w$])import\s*\(([^)]*)\)/g;
  const dynamicExpressions = [];
  for (const match of cleaned.matchAll(dynamicCallRe)) {
    const arg = match[1].trim();
    if (arg !== '""' && arg !== "''" && arg !== "``") {
      dynamicExpressions.push(arg);
    }
  }
  return { imports, dynamicExpressions };
}

/** Classify one specifier relative to its owning module path. */
function classifySpecifier(fromRel, specifier) {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:")) {
    return { category: "builtin", specifier };
  }
  if (specifier.startsWith(".")) {
    const dir = posix.dirname(fromRel);
    const resolved = posix.normalize(dir === "." ? specifier : posix.join(dir, specifier));
    const escapesRoot = resolved === ".." || resolved.startsWith("../");
    return { category: "relative", specifier, resolved, escapesRoot };
  }
  return { category: "external", specifier };
}

/** Build a module graph from a Map<relPath, sourceText>. */
function buildGraphFromSources(sourceMap) {
  const nodes = new Map();
  for (const [relPath, source] of [...sourceMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { imports, dynamicExpressions } = scanModuleImports(source);
    const edges = imports.map((entry) => ({
      kind: entry.kind,
      ...classifySpecifier(relPath, entry.path),
    }));
    nodes.set(relPath, { relPath, source, edges, dynamicExpressions });
  }
  return nodes;
}

/** Evaluate all layered dependency rules against a module graph. */
function checkLayerRules(graph) {
  const violations = [];
  const push = (code, from, detail) => violations.push({ code, from, detail });

  for (const [relPath, node] of graph) {
    const isLib = relPath.startsWith("lib/");
    const isRoot = !relPath.includes("/");
    const isRouter = relPath.startsWith("router/");
    const isAgyFix = relPath.startsWith("agy-fix/");

    if (isLib && node.dynamicExpressions.length > 0) {
      for (const expr of node.dynamicExpressions) {
        push("LIB_DYNAMIC_EXPR", relPath, `non-literal dynamic import(${expr})`);
      }
    }

    for (const edge of node.edges) {
      // Rule A: plugins/omp/lib/*.mjs must stay pure (node:*, bun:*, or sibling ./ inside lib/).
      if (isLib) {
        if (edge.kind === "require-call" || edge.kind === "require-resolve") {
          push("LIB_IMPURE", relPath, `disallowed ${edge.kind}("${edge.specifier}")`);
          continue;
        }
        if (edge.category === "builtin") continue;
        if (edge.category === "external") {
          push("LIB_IMPURE", relPath, `disallowed external import "${edge.specifier}"`);
          continue;
        }
        if (edge.escapesRoot || !edge.resolved.startsWith("lib/") || !edge.resolved.endsWith(".mjs")) {
          push("LIB_ESCAPE", relPath, `relative import "${edge.specifier}" resolves outside lib/: "${edge.resolved}"`);
        }
        continue;
      }

      if (edge.category !== "relative") continue;
      const target = edge.resolved;

      // Rule B: Only composition root remote.mjs -> agy-fix/src/main.mjs may cross into agy-fix/.
      if (!isAgyFix && target.startsWith("agy-fix/")) {
        const allowedEntry = relPath === "remote.mjs" && target === "agy-fix/src/main.mjs";
        if (!allowedEntry) {
          push("ROOT_TO_AGY_FIX", relPath, `forbidden import of "${target}" (raw: "${edge.specifier}")`);
        }
      }

      // Rule C: Core remote modules must never reach into router internals.
      if (ROOT_NO_ROUTER_FILES.has(relPath) && target.startsWith("router/")) {
        push("ROOT_TO_ROUTER_HELPER", relPath, `forbidden import of "${target}" (raw: "${edge.specifier}")`);
      }

      // Rule D: router/**/*.mjs must never reach back into root-level modules.
      if (isRouter && !edge.escapesRoot && !target.includes("/")) {
        push("ROUTER_TO_ROOT", relPath, `forbidden root import "${target}" (raw: "${edge.specifier}")`);
      }

      // SSE consolidation: production consumers must import lib/sse.mjs, not shim/sse.mjs.
      if (relPath !== "shim/sse.mjs" && target === "shim/sse.mjs") {
        push("LEGACY_SHIM_SSE", relPath, `still imports shim/sse.mjs (raw: "${edge.specifier}")`);
      }
    }

    // Thin compatibility shims must forward rather than keep duplicate implementations.
    if (relPath === "shim/sse.mjs") {
      const targets = node.edges.filter((e) => e.category === "relative").map((e) => e.resolved);
      if (!targets.includes("lib/sse.mjs") || /\bfunction\s+(?:createSseScanner|transformSseStream|parseSseFrame)\b/.test(node.source)) {
        push("THIN_SHIM_DUPLICATED", relPath, "shim/sse.mjs must only forward ../lib/sse.mjs without inline SSE implementation");
      }
    }
    if (relPath === "error-redact.mjs") {
      const targets = node.edges.filter((e) => e.category === "relative").map((e) => e.resolved);
      if (!targets.includes("lib/errors.mjs") || /\bfunction\s+(?:redactErrorText|extractErrorText)\b/.test(node.source)) {
        push("THIN_SHIM_DUPLICATED", relPath, "error-redact.mjs must forward ./lib/errors.mjs without duplicate redaction logic");
      }
    }
    void isRoot;
  }

  return violations;
}

/** Detect all directed cycles in the local module graph (including self-loops). */
function findImportCycles(graph) {
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];
  const seenSignatures = new Set();
  const cycles = [];

  const canonicalize = (loop) => {
    const body = loop.slice(0, -1);
    let best = body.join(" -> ");
    for (let i = 1; i < body.length; i++) {
      const rotated = [...body.slice(i), ...body.slice(0, i)].join(" -> ");
      if (rotated < best) best = rotated;
    }
    return best;
  };

  const dfs = (nodeId) => {
    color.set(nodeId, 1);
    stack.push(nodeId);
    const node = graph.get(nodeId);
    if (node) {
      for (const edge of node.edges) {
        if (edge.category !== "relative" || edge.escapesRoot) continue;
        const next = edge.resolved;
        if (!graph.has(next)) continue;
        const state = color.get(next) ?? 0;
        if (state === 1) {
          const idx = stack.indexOf(next);
          const loop = [...stack.slice(idx), next];
          const sig = canonicalize(loop);
          if (!seenSignatures.has(sig)) {
            seenSignatures.add(sig);
            cycles.push(loop.join(" -> "));
          }
        } else if (state === 0) {
          dfs(next);
        }
      }
    }
    stack.pop();
    color.set(nodeId, 2);
  };

  for (const relPath of graph.keys()) {
    if ((color.get(relPath) ?? 0) === 0) dfs(relPath);
  }
  return cycles;
}

/** Scan production sources for preload/auth-broker zombie symbols and stale paths. */
function scanZombieSymbols(sourceMap) {
  const hits = [];
  const identifierChecks = ZOMBIE_IDENTIFIERS.map((name) => ({
    name,
    regex: new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`),
  }));
  for (const [relPath, source] of sourceMap) {
    for (const { name, regex } of identifierChecks) {
      if (regex.test(source)) hits.push({ file: relPath, symbol: name });
    }
    for (const literal of ZOMBIE_LITERALS) {
      if (source.includes(literal)) hits.push({ file: relPath, symbol: literal });
    }
  }
  return hits;
}

/**
 * Validate plugins/omp/package.json `files` against scripts/build-appimage.py rules
 * plus reachability from all runtime entrypoints.
 */
function validatePackageFiles(pkg, { existsFn, graph, entrypoints = RUNTIME_ENTRYPOINTS }) {
  const errors = [];
  const files = pkg?.files;
  if (!Array.isArray(files) || files.length === 0) {
    return ["PACKAGE_FILES_EMPTY"];
  }
  const seen = new Set();
  for (const entry of files) {
    if (typeof entry !== "string" || entry.trim() === "") {
      errors.push(`INVALID_ENTRY:${String(entry)}`);
      continue;
    }
    if (seen.has(entry)) errors.push(`DUPLICATE_ENTRY:${entry}`);
    seen.add(entry);
    if (entry.includes("/") || entry.includes("\\") || entry === "." || entry === "..") {
      errors.push(`NON_TOPLEVEL_ENTRY:${entry}`);
      continue;
    }
    if (!existsFn(entry)) {
      errors.push(`MISSING_ON_DISK:${entry}`);
    }
  }
  if (!seen.has("lib")) {
    errors.push("MISSING_LIB_ENTRY");
  }

  // Every local file reachable from runtime entrypoints must have its top-level segment in `files`.
  if (graph) {
    const visited = new Set();
    const queue = entrypoints.filter((entry) => graph.has(entry));
    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current)) continue;
      visited.add(current);
      const topSegment = current.includes("/") ? current.split("/")[0] : current;
      if (!seen.has(topSegment)) {
        errors.push(`UNPACKAGED_REACHABLE:${current} (top: ${topSegment})`);
      }
      const node = graph.get(current);
      for (const edge of node?.edges ?? []) {
        if (edge.category !== "relative" || edge.escapesRoot) continue;
        const target = edge.resolved;
        const targetTop = target.includes("/") ? target.split("/")[0] : target;
        if (!seen.has(targetTop)) {
          errors.push(`UNPACKAGED_DEPENDENCY:${current}->${target} (top: ${targetTop})`);
        }
        if (graph.has(target) && !visited.has(target)) queue.push(target);
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// 1. Self-falsifying witness table: prove the guard logic catches bypasses
//    and never false-positives on comments, strings, or legal DAG diamonds.
// ---------------------------------------------------------------------------
describe("architecture guard self-checks (adversarial witness matrix)", () => {
  const layerWitnesses = [
    {
      name: "comments and string literals mentioning forbidden imports produce zero violations",
      sources: {
        "lib/clean.mjs": [
          '#!/usr/bin/env bun',
          '// import x from "../shim/contracts.mjs";',
          '/* export * from "../router/router.mjs"; */',
          'const doc = "import y from \\"@oh-my-pi/pi-ai\\"; import(bad)";',
          'import { readFile } from "node:fs/promises";',
          'import { Database } from "bun:sqlite";',
          'import { helper } from "./other.mjs";',
          "export const ok = [readFile, Database, helper, doc];",
        ].join("\n"),
        "lib/other.mjs": "export const helper = 1;\n",
      },
      expectedCodes: [],
    },
    {
      name: "lib/ path traversal escape via ./../shim/ is caught as LIB_ESCAPE",
      sources: {
        "lib/sneaky.mjs": 'import { report } from "./../shim/contracts.mjs";\nexport default report;\n',
      },
      expectedCodes: ["LIB_ESCAPE"],
    },
    {
      name: "lib/ importing @oh-my-pi/* via multiline re-export is caught as LIB_IMPURE",
      sources: {
        "lib/reexport.mjs": "export {\n  encodeStream,\n} from \"@oh-my-pi/pi-ai/providers/openai-chat-server\";\n",
      },
      expectedCodes: ["LIB_IMPURE"],
    },
    {
      name: "lib/ dynamic import(variable) bypass is caught as LIB_DYNAMIC_EXPR",
      sources: {
        "lib/dyn.mjs": "export const load = (p) => import(p);\n",
      },
      expectedCodes: ["LIB_DYNAMIC_EXPR"],
    },
    {
      name: "remote.mjs importing agy-fix/src/main.mjs is allowed, but bypassing to internal xml-bridge is blocked",
      sources: {
        "remote.mjs": [
          'import activate from "./agy-fix/src/main.mjs";',
          'const leaked = await import("./agy-fix/src/xml-bridge.mjs");',
          "export { activate, leaked };",
        ].join("\n"),
      },
      expectedCodes: ["ROOT_TO_AGY_FIX"],
    },
    {
      name: "remote-gemini-web.mjs -> agy-fix and remote-handoff/passthrough -> router are caught across static & dynamic forms",
      sources: {
        "remote-gemini-web.mjs": 'import { buildXmlDialectContext } from "./agy-fix/src/xml-bridge.mjs";\nexport { buildXmlDialectContext };\n',
        "remote-handoff.mjs": 'export { quotaWording } from "./router/attempt.mjs";\n',
        "remote-passthrough.mjs": 'export const load = () => import("./router/router.mjs");\n',
      },
      expectedCodes: ["ROOT_TO_AGY_FIX", "ROOT_TO_ROUTER_HELPER", "ROOT_TO_ROUTER_HELPER"],
    },
    {
      name: "nested router/ file reaching back to root error-redact.mjs or shim/sse.mjs is caught",
      sources: {
        "router/sub/deep.mjs": [
          'import { redactErrorText } from "../../error-redact.mjs";',
          'import { parseSseFrame } from "../../shim/sse.mjs";',
          "export { redactErrorText, parseSseFrame };",
        ].join("\n"),
      },
      expectedCodes: ["ROUTER_TO_ROOT", "LEGACY_SHIM_SSE"],
    },
    {
      name: "shim/sse.mjs or error-redact.mjs keeping duplicate inline implementations is caught",
      sources: {
        "shim/sse.mjs": 'export * from "../lib/sse.mjs";\nexport function createSseScanner() {}\n',
        "error-redact.mjs": 'export function redactErrorText(x) { return x; }\n',
      },
      expectedCodes: ["THIN_SHIM_DUPLICATED", "THIN_SHIM_DUPLICATED"],
    },
  ];

  test.each(layerWitnesses)("$name", ({ sources, expectedCodes }) => {
    const graph = buildGraphFromSources(new Map(Object.entries(sources)));
    const actualCodes = checkLayerRules(graph).map((v) => v.code).sort();
    expect(actualCodes).toEqual([...expectedCodes].sort());
  });

  const cycleWitnesses = [
    {
      name: "diamond DAG without cycle reports zero cycles",
      sources: {
        "a.mjs": 'import "./b.mjs"; import "./c.mjs";',
        "b.mjs": 'import "./d.mjs";',
        "c.mjs": 'import "./d.mjs";',
        "d.mjs": "export const d = 1;",
      },
      expectedCount: 0,
    },
    {
      name: "self-loop, 2-node cycle, and 3-node cycle are all detected",
      sources: {
        "self.mjs": 'import "./self.mjs";',
        "p.mjs": 'import "./q.mjs";',
        "q.mjs": 'export * from "./p.mjs";',
        "x.mjs": 'import "./y.mjs";',
        "y.mjs": 'const z = () => import("./z.mjs"); export { z };',
        "z.mjs": 'import "./x.mjs";',
      },
      expectedCount: 3,
    },
  ];

  test.each(cycleWitnesses)("$name", ({ sources, expectedCount }) => {
    const graph = buildGraphFromSources(new Map(Object.entries(sources)));
    expect(findImportCycles(graph)).toHaveLength(expectedCount);
  });

  test("package.json files validator catches missing lib, nested paths, duplicates, missing disk files, and unpackaged dependencies", () => {
    const graph = buildGraphFromSources(new Map([
      ["remote.mjs", 'import "./lib/headers.mjs";\nimport "./extra-unlisted.mjs";\n'],
      ["lib/headers.mjs", "export const x = 1;\n"],
      ["extra-unlisted.mjs", "export const y = 2;\n"],
    ]));
    const errors = validatePackageFiles(
      { files: ["remote.mjs", "remote.mjs", "lib/headers.mjs", "..", "ghost.mjs"] },
      {
        existsFn: (entry) => entry === "remote.mjs",
        graph,
        entrypoints: ["remote.mjs"],
      },
    );
    expect(errors).toContain("DUPLICATE_ENTRY:remote.mjs");
    expect(errors).toContain("NON_TOPLEVEL_ENTRY:lib/headers.mjs");
    expect(errors).toContain("NON_TOPLEVEL_ENTRY:..");
    expect(errors).toContain("MISSING_ON_DISK:ghost.mjs");
    expect(errors).toContain("MISSING_LIB_ENTRY");
    expect(errors.some((e) => e.startsWith("UNPACKAGED_REACHABLE:extra-unlisted.mjs"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Real repository static architecture guards
// ---------------------------------------------------------------------------
describe("plugins/omp layered architecture and cleanliness guards", () => {
  const productionFiles = collectProductionFiles(OMP_DIR);
  const sourceMap = new Map(
    productionFiles.map((relPath) => [relPath, readFileSync(join(OMP_DIR, relPath), "utf8")]),
  );
  const graph = buildGraphFromSources(sourceMap);

  test("all relative production imports resolve to existing files inside plugins/omp", () => {
    const dangling = [];
    for (const [relPath, node] of graph) {
      for (const edge of node.edges) {
        if (edge.category !== "relative") continue;
        if (edge.escapesRoot || !existsSync(join(OMP_DIR, edge.resolved))) {
          dangling.push(`${relPath} -> ${edge.specifier} (resolved: ${edge.resolved})`);
        }
      }
    }
    expect(dangling).toEqual([]);
  });

  test("Rule A: plugins/omp/lib/ exists with all 9 shared primitives and imports only node:*, bun:*, or sibling lib/*.mjs", () => {
    const libFiles = productionFiles
      .filter((relPath) => relPath.startsWith("lib/"))
      .map((relPath) => relPath.slice("lib/".length));
    for (const required of EXPECTED_LIB_MODULES) {
      expect(libFiles).toContain(required);
    }
    const libViolations = checkLayerRules(graph).filter(
      (v) => v.code === "LIB_IMPURE" || v.code === "LIB_ESCAPE" || v.code === "LIB_DYNAMIC_EXPR",
    );
    expect(libViolations).toEqual([]);
  });

  test("Rule B: no root or sibling module imports agy-fix/* except composition root remote.mjs -> agy-fix/src/main.mjs", () => {
    const violations = checkLayerRules(graph).filter((v) => v.code === "ROOT_TO_AGY_FIX");
    expect(violations).toEqual([]);
  });

  test("Rule C: remote-handoff, remote-passthrough, and remote-gemini-web do not import router internals", () => {
    const violations = checkLayerRules(graph).filter((v) => v.code === "ROOT_TO_ROUTER_HELPER");
    expect(violations).toEqual([]);
  });

  test("Rule D: router/**/*.mjs never reaches back into root-level modules such as error-redact.mjs", () => {
    const violations = checkLayerRules(graph).filter((v) => v.code === "ROUTER_TO_ROOT");
    expect(violations).toEqual([]);
  });

  test("Rule E: the entire plugins/omp production module graph is a strict DAG with zero cycles", () => {
    expect(findImportCycles(graph)).toEqual([]);
  });

  test("zombie preload files are deleted from disk", () => {
    const survivingFiles = FORBIDDEN_ZOMBIE_FILES.filter((relPath) => existsSync(join(OMP_DIR, relPath)));
    expect(survivingFiles).toEqual([]);
  });

  test("zero preload/auth-broker zombie identifiers or stale migration hints remain in production files", () => {
    expect(scanZombieSymbols(sourceMap)).toEqual([]);
  });

  test("all production SSE consumers import lib/sse.mjs directly and compatibility shims carry no duplicate bodies", () => {
    const violations = checkLayerRules(graph).filter(
      (v) => v.code === "LEGACY_SHIM_SSE" || v.code === "THIN_SHIM_DUPLICATED",
    );
    expect(violations).toEqual([]);
  });

  test("package.json files manifest includes lib, matches build-appimage.py top-level rules, and covers all reachable runtime modules", () => {
    const pkg = JSON.parse(readFileSync(join(OMP_DIR, "package.json"), "utf8"));
    const errors = validatePackageFiles(pkg, {
      existsFn: (entry) => existsSync(join(OMP_DIR, entry)),
      graph,
    });
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Runtime side-effect guard: importing forge-worker.mjs must stay lazy
// ---------------------------------------------------------------------------
describe("module import side-effect guards", () => {
  test("importing forge-worker.mjs (and calling closeForge before start) registers zero process exit listeners", () => {
    const script = [
      'const before = process.listenerCount("exit");',
      'const mod = await import("./forge-worker.mjs");',
      'const afterImport = process.listenerCount("exit");',
      "await mod.closeForge();",
      'const afterClose = process.listenerCount("exit");',
      'await import("./forge-worker.mjs?guard=" + Date.now());',
      'const afterSecondImport = process.listenerCount("exit");',
      "console.log(JSON.stringify({",
      "  before,",
      "  afterImport,",
      "  afterClose,",
      "  afterSecondImport,",
      "  hasCreate: typeof mod.createForgeWorker === 'function',",
      "  hasRun: typeof mod.runForge === 'function',",
      "  hasClose: typeof mod.closeForge === 'function',",
      "}));",
    ].join("\n");

    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: OMP_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });

    const stderr = new TextDecoder().decode(result.stderr).trim();
    const stdout = new TextDecoder().decode(result.stdout).trim();
    expect(result.exitCode, `subprocess failed: ${stderr}`).toBe(0);

    const observed = JSON.parse(stdout);
    expect(observed.hasCreate).toBe(true);
    expect(observed.hasRun).toBe(true);
    expect(observed.hasClose).toBe(true);
    expect(observed.afterImport).toBe(observed.before);
    expect(observed.afterClose).toBe(observed.before);
    expect(observed.afterSecondImport).toBe(observed.before);
  });
});
