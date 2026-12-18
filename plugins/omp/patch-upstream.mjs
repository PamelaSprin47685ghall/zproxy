#!/usr/bin/env bun
// Apply the reviewed source edits to whatever OMP revision the snapshot holds.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

// A marker proves the edit is already present, so a newer OMP that carries it
// needs no change. Otherwise the anchor must occur exactly once in the file.
const patches = [
  {
    "path": "packages/ai/src/auth-gateway/dispatch.ts",
    "marker": "rawResponseHandoff?: (",
    "anchor": "\t/** Upstream transport for every provider call; defaults to global `fetch`. Test seam. */\n\tfetch?: FetchImpl;",
    "position": "after",
    "insert": "\n\t/** zproxy: server-only raw-response handoff before provider response parsing. */\n\trawResponseHandoff?: (turn: {\n\t\trequest: Request;\n\t\tmodel: Model<Api>;\n\t\tparsed: import(\"./types\").AuthGatewayParsedRequest;\n\t\toptions: import(\"../types\").SimpleStreamOptions;\n\t\tcontroller: AbortController;\n\t\tstream: () => import(\"../types\").AssistantMessageEventStream;\n\t\tsettle: () => void;\n\t\tobserveUsage: (usage: Usage) => void;\n\t}) => Promise<Response | undefined>;"
  },
  {
    "path": "packages/ai/src/auth-gateway/server.ts",
    "marker": "bootOpts.rawResponseHandoff",
    "anchor": "\t\troute.label,\n\t\tpeer,\n\t\tresolved => lease.updateAccount(resolveGatewayAccount(resolved)),\n\t);\n",
    "position": "after",
    "insert": "\t// zproxy owns only the successful raw body. OMP still shapes requests and resolves credentials.\n\tif (bootOpts.rawResponseHandoff) {\n\t\tconst clientHold = bootOpts.client?.retain();\n\t\tlet released = false;\n\t\tconst settle = (): void => {\n\t\t\tif (released) return;\n\t\t\treleased = true;\n\t\t\tlease.release();\n\t\t\tclientHold?.();\n\t\t};\n\t\ttry {\n\t\t\tconst raw = await bootOpts.rawResponseHandoff({\n\t\t\t\trequest: req, model, parsed, options: streamOpts, controller,\n\t\t\t\tstream: () => streamSimple(model, parsed.context, streamOpts),\n\t\t\t\tsettle,\n\t\t\t\tobserveUsage: usage => recordGatewayUsage(bootOpts.storage, model, client, usage),\n\t\t\t});\n\t\t\tif (raw !== undefined) return raw;\n\t\t\t// A transport with no fetch seam keeps the complete official gateway path.\n\t\t\tclientHold?.();\n\t\t} catch (error) {\n\t\t\tsettle();\n\t\t\tthrow error;\n\t\t}\n\t}\n\n"
  },
  {
    "path": "packages/ai/src/auth-gateway/server.ts",
    "marker": "!(bootOpts.client as { trustedGateway?: boolean }).trustedGateway",
    "anchor": "\t\tif (speed !== null && bootOpts.client !== undefined) {",
    "position": "replace",
    "insert": "\t\tif (speed !== null && bootOpts.client !== undefined && !(bootOpts.client as { trustedGateway?: boolean }).trustedGateway) {"
  },
  {
    "path": "packages/ai/src/auth-gateway/server.ts",
    "marker": "applyCallerTrust(streamOpts, req, bootOpts.client !== undefined && !(bootOpts.client as { trustedGateway?: boolean }).trustedGateway);\n\tif (bootOpts.fetch)",
    "anchor": "\tapplyCallerTrust(streamOpts, req, bootOpts.client !== undefined);\n\tif (bootOpts.fetch) streamOpts.fetch = bootOpts.fetch;",
    "position": "replace",
    "insert": "\tapplyCallerTrust(streamOpts, req, bootOpts.client !== undefined && !(bootOpts.client as { trustedGateway?: boolean }).trustedGateway);\n\tif (bootOpts.fetch) streamOpts.fetch = bootOpts.fetch;"
  },
  {
    "path": "packages/ai/src/auth-gateway/server.ts",
    "marker": "applyCallerTrust(streamOpts, req, bootOpts.client !== undefined && !(bootOpts.client as { trustedGateway?: boolean }).trustedGateway);\n\tstreamOpts.sessionId = sessionId;",
    "anchor": "\tapplyCallerTrust(streamOpts, req, bootOpts.client !== undefined);\n\tstreamOpts.sessionId = sessionId;",
    "position": "replace",
    "insert": "\tapplyCallerTrust(streamOpts, req, bootOpts.client !== undefined && !(bootOpts.client as { trustedGateway?: boolean }).trustedGateway);\n\tstreamOpts.sessionId = sessionId;"
  }
];

export async function patchUpstream(root) {
  const pending = new Map();
  for (const patch of patches) {
    const path = resolve(root, patch.path);
    let text = pending.get(path);
    if (text === undefined) {
      try {
        text = await readFile(path, "utf8");
      } catch {
        throw new Error(`The OMP source has no ${patch.path}.`);
      }
    }
    if (text.includes(patch.marker)) continue;
    const matches = text.split(patch.anchor).length - 1;
    if (matches !== 1) {
      throw new Error(
        `${patch.path} has ${matches} matches for ${JSON.stringify(patch.anchor)}; expected exactly one. Update patch-upstream.mjs for the current OMP source.`,
      );
    }
    const changed = patch.position === "replace"
      ? text.replace(patch.anchor, () => patch.insert)
      : patch.position === "before"
        ? text.replace(patch.anchor, () => patch.insert + patch.anchor)
        : text.replace(patch.anchor, () => patch.anchor + patch.insert);
    pending.set(path, changed);
  }
  for (const [path, text] of pending) await writeFile(path, text);
  return pending.size;
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Usage: bun patch-upstream.mjs OMP_SOURCE_ROOT");
  const count = await patchUpstream(process.argv[2]);
  process.stdout.write(`OMP raw handoff patch: ${count} changed files.\n`);
}
