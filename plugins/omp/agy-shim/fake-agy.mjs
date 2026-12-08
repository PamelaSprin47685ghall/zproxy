// Test double for the real agy binary: an NDJSON line processor.
// Behavior is driven entirely by the input frames so tests stay deterministic:
//   - a request frame whose method is session/new|load|resume|fork and that
//     carries an id is answered with a response frame instead of being echoed;
//     the response shape depends on the id suffix:
//       id ends with ":nosess"  -> result has no sessionId
//       otherwise               -> result.sessionId = "sess-" + id
//     (session/load|resume|fork are echoed back verbatim AFTER the injected
//     response would be meaningless; the shim only arms on session/new, so a
//     plain echo exercises the no-arm path without any extra logic here.)
//   - every other line (requests without a session method, notifications,
//     malformed JSON, blank lines) is echoed verbatim.
// The shim under test must forward the echo byte-identically on its stdout,
// which lets one process exercise both pipe directions at once.
import { createInterface } from "node:readline";

const SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);

const rl = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim().length === 0) {
    process.stdout.write("\n");
    return;
  }
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    process.stdout.write(line + "\n");
    return;
  }
  if (frame && typeof frame === "object" && typeof frame.method === "string"
      && SESSION_METHODS.has(frame.method) && frame.id !== undefined) {
    const id = frame.id;
    if (String(id).endsWith(":nosess")) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\n");
    } else if (String(id).endsWith(":flip")) {
      // Answer with the id in the wrong type (number <-> string). A shim with
      // loose id matching (== or String coercion) would still bind; a correct
      // one never does, because JSON-RPC ids are type-significant.
      const bare = String(id).slice(0, -":flip".length);
      const flipped = typeof id === "number" ? String(bare) : /^-?\d+$/.test(bare) ? Number(bare) : `${bare}-x`;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: flipped, result: { sessionId: `sess-${bare}` } }) + "\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: `sess-${id}` } }) + "\n");
    }
    return;
  }
  process.stdout.write(line + "\n");
});
