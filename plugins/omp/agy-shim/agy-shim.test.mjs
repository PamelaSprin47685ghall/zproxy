// Adversarial behavioral tests for the vendored agy shim (agy-shim.mjs).
// The shim is a drop-in surrogate for the real agy binary: it must rewrite
// exactly one thing (the system-prompt transport slot) and pass every other
// byte through untouched, in both directions, without renumbering ids or
// eating traffic. These tests run it as a child process against a scripted
// fake agy and assert on the observable NDJSON stream only.
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUN = join(import.meta.dir, "..", "bin", "bun");
const SHIM = join(import.meta.dir, "agy-shim.mjs");
const FAKE_AGY = join(import.meta.dir, "fake-agy.mjs");

const SEP = "\u0000\uFEFF";
const wrapped = (system) => `<developer>\n${system}\n</developer>`;
const sysMeta = (system) => ({ antigravity: { systemPrompt: { append: system } } });

// ---------------------------------------------------------------------------
// Harness
//
// The shim is a pair of independent line pumps. ACP is a request/response
// protocol: omp only sends session/prompt AFTER the session/new response has
// come back. A harness that writes new+prompt back-to-back creates a race the
// real protocol never has (the prompt reaches agy before the binding response
// returns), so this harness is interactive: steps run in order and a step may
// wait for stdout frames before more input is sent.
//
// A step is one of:
//   string            — write this line to the shim stdin (+ "\n")
//   { send: string }  — same, explicit
//   { raw: string }   — write without adding any newline
//   { expect: n }     — wait until n further stdout lines have arrived
// ---------------------------------------------------------------------------

/**
 * Run the shim interactively. Returns { lines, code, stderr }.
 * AGY_SHIM_REAL points at bun itself and the shim argv starts with fake-agy,
 * so the spawned "real agy" is `bun fake-agy.mjs <rest>` — incidentally proving
 * verbatim argv forwarding, since the fake only works as the first arg.
 */
async function runShim(steps, { env = {}, argv = [FAKE_AGY, "acp", "--agent", "bridge"], useReal = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "agy-shim-test-"));
  try {
    const childEnv = { ...process.env, HOME: dir, XDG_DATA_HOME: join(dir, "xdg") };
    delete childEnv.AGY_SHIM_OFF;
    delete childEnv.AGY_SHIM_LOG;
    if (useReal) childEnv.AGY_SHIM_REAL = BUN;
    Object.assign(childEnv, env);
    const child = spawn(BUN, [SHIM, ...argv], { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    const stdoutLines = [];
    const stderrChunks = [];
    let pending = "";
    const waiters = [];
    const poke = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (stdoutLines.length >= waiters[i].n) {
          waiters[i].resolve();
          waiters.splice(i, 1);
        }
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      pending += chunk;
      let idx;
      while ((idx = pending.indexOf("\n")) !== -1) {
        stdoutLines.push(pending.slice(0, idx));
        pending = pending.slice(idx + 1);
      }
      poke();
    });
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    // A shim that exits early (missing implementation, crash) must not drown the
    // suite in EPIPE noise: swallow it so stdout assertions report the real diff.
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") throw error; });
    const waitForLines = (n) => {
      if (stdoutLines.length >= n) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`timed out waiting for stdout line ${n}; got ${stdoutLines.length}: ${JSON.stringify(stdoutLines.slice(0, 6))}; stderr: ${Buffer.concat(stderrChunks).toString().slice(0, 400)}`));
        }, 8000);
        waiters.push({ n, resolve: () => { clearTimeout(timer); resolve(); } });
        poke();
      });
    };
    let expected = 0;
    for (const step of steps) {
      if (typeof step === "string") child.stdin.write(step + "\n");
      else if (step.send !== undefined) child.stdin.write(step.send + "\n");
      else if (step.raw !== undefined) child.stdin.write(step.raw);
      else if (step.expect !== undefined) { expected += step.expect; await waitForLines(expected); }
    }
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    if (pending.length > 0) stdoutLines.push(pending);
    return { lines: stdoutLines, code, stderr: Buffer.concat(stderrChunks).toString() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Parse every stdout line that is valid JSON, keeping order. */
function frames(lines) {
  return lines.map((line) => {
    try { return JSON.parse(line); } catch { return undefined; }
  });
}

// Frame builders keep the tables compact.
const sessionNew = (id, system, extra = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "session/new", params: { ...extra, _meta: sysMeta(system) } });
const prompt = (id, sessionId, blocks) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: blocks } });
const text = (t) => ({ type: "text", text: t });
// Steps to open a session and wait for its response (binding complete).
const openSession = (id, system, extra) => [sessionNew(id, system, extra), { expect: 1 }];

// ---------------------------------------------------------------------------
// Requirement list (ordered; subsets exercised below):
//  R1  strip append from session/new + arm, inject into first prompt
//  R2  strip from session/load/resume/fork, never arm
//  R3  exact injection byte format (wrapped + NUL+BOM + original text)
//  R4  injection preserves block count; prepends a block when no text block
//  R5  inject once only per session
//  R6  empty-shell pruning (_meta/antigravity/systemPrompt)
//  R7  preserve sibling keys (systemPrompt.replace, other _meta keys)
//  R8  per-session isolation under interleaving
//  R9  session/close clears armed state
//  R10 inbound response without sessionId drops the text (no arm)
//  R11 ids never renumbered; type-significant id matching
//  R12 non-JSON / malformed lines forwarded verbatim
//  R13 notifications (no id) stripped but never armed
//  R14 AGY_SHIM_OFF passes everything through byte-identically
//  R15 response direction (agy->omp) is byte-identical
//  R16 framing: trailing buffer flushed at EOF; large frames; no eaten lines
// ---------------------------------------------------------------------------

describe("session/new strip + first-prompt injection", () => {
  test("R1+R3: strips append, injects exact bytes into first text block", async () => {
    const system = "You are a bridge agent.";
    const { lines } = await runShim([
      ...openSession(1, system),
      prompt(2, "sess-1", [text("hello user")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { sessionId: "sess-1" } });
    const echoed = out[1];
    expect(echoed.method).toBe("session/prompt");
    expect(echoed.params.prompt).toHaveLength(1); // R4: block count unchanged
    // R3 byte-exact: wrapped system + NUL+BOM + original text
    expect(echoed.params.prompt[0].text).toBe(`${wrapped(system)}${SEP}hello user`);
  });

  test("R3 adversarial: original text beginning with whitespace/empty string", async () => {
    for (const userText of ["", "  indented", "\nleading-newline"]) {
      const { lines } = await runShim([
        ...openSession(1, "SYS"),
        prompt(2, "sess-1", [text(userText)]),
        { expect: 1 },
      ]);
      expect(frames(lines)[1].params.prompt[0].text).toBe(`${wrapped("SYS")}${SEP}${userText}`);
    }
  });

  test("R4: prepends a new text block when prompt has no text block", async () => {
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      prompt(2, "sess-1", [{ type: "image", data: "zzz" }]),
      { expect: 1 },
    ]);
    const blocks = frames(lines)[1].params.prompt;
    expect(blocks).toHaveLength(2);
    // No NUL+BOM separator when there is no original text to join.
    expect(blocks[0]).toEqual({ type: "text", text: wrapped("SYS") });
    expect(blocks[1]).toEqual({ type: "image", data: "zzz" });
  });

  test("R4 adversarial: first text block is used, later text blocks untouched", async () => {
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      prompt(2, "sess-1", [{ type: "image", data: "img" }, text("first"), text("second")]),
      { expect: 1 },
    ]);
    const blocks = frames(lines)[1].params.prompt;
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({ type: "image", data: "img" });
    expect(blocks[1].text).toBe(`${wrapped("SYS")}${SEP}first`);
    expect(blocks[2]).toEqual(text("second"));
  });

  test("R4 edge: missing or non-array prompt still receives the injected block", async () => {
    // injectSystemPrompt treats a missing/non-array prompt as an empty array and
    // prepends the wrapped block — a shim that crashes or skips injection here
    // would silently drop the system text on malformed-but-forwardable input.
    for (const badPrompt of ["absent", null, "not-an-array", 42]) {
      const params = { sessionId: "sess-1" };
      if (badPrompt !== "absent") params.prompt = badPrompt;
      const badPromptFrame = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params });
      const { lines } = await runShim([
        ...openSession(1, "SYS"),
        badPromptFrame,
        { expect: 1 },
      ]);
      const blocks = frames(lines)[1].params.prompt;
      expect(Array.isArray(blocks)).toBe(true);
      expect(blocks[0]).toEqual({ type: "text", text: wrapped("SYS") });
    }
  });

  test("R5: second prompt for the same session is not injected", async () => {
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      prompt(2, "sess-1", [text("one")]),
      { expect: 1 },
      prompt(3, "sess-1", [text("two")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[1].params.prompt[0].text).toBe(`${wrapped("SYS")}${SEP}one`);
    expect(out[2].params.prompt[0].text).toBe("two"); // no injection second time
  });

  test("R8: interleaved sessions inject only their own system text", async () => {
    const { lines } = await runShim([
      sessionNew(1, "SYSTEM-A"),
      { expect: 1 },
      sessionNew(2, "SYSTEM-B"),
      { expect: 1 },
      prompt(3, "sess-2", [text("forB")]),
      { expect: 1 },
      prompt(4, "sess-1", [text("forA")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[2].params.prompt[0].text).toBe(`<developer>\nSYSTEM-B\n</developer>${SEP}forB`);
    expect(out[3].params.prompt[0].text).toBe(`<developer>\nSYSTEM-A\n</developer>${SEP}forA`);
  });

  test("R8 adversarial: sessions opened back-to-back before any response still bind correctly", async () => {
    // ACP pipelining is legal: two session/new frames may be in flight at once.
    // The shim keys pending by id, so each response binds its own session.
    const { lines } = await runShim([
      sessionNew(1, "SYSTEM-A"),
      sessionNew(2, "SYSTEM-B"),
      { expect: 2 },
      prompt(3, "sess-2", [text("forB")]),
      { expect: 1 },
      prompt(4, "sess-1", [text("forA")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[2].params.prompt[0].text).toBe(`<developer>\nSYSTEM-B\n</developer>${SEP}forB`);
    expect(out[3].params.prompt[0].text).toBe(`<developer>\nSYSTEM-A\n</developer>${SEP}forA`);
  });
});

describe("strip-only paths never inject", () => {
  test("R2: session/load never arms its session", async () => {
    const { lines } = await runShim([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "sess-1", _meta: sysMeta("SYS") } }),
      { expect: 1 },
      prompt(2, "sess-1", [text("hi")]),
      { expect: 1 },
    ]);
    expect(frames(lines)[1].params.prompt[0].text).toBe("hi");
  });

  test("R2 adversarial: resume and fork also strip without arming", async () => {
    for (const method of ["session/resume", "session/fork"]) {
      const { lines } = await runShim([
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { sessionId: "sess-1", _meta: sysMeta("SYS") } }),
        { expect: 1 },
        prompt(2, "sess-1", [text("hi")]),
        { expect: 1 },
      ]);
      expect(frames(lines)[1].params.prompt[0].text).toBe("hi");
    }
  });

  test("R10: session/new response without sessionId drops the text; prompt not injected", async () => {
    const { lines } = await runShim([
      sessionNew("1:nosess", "SYS"),
      { expect: 1 },
      prompt(2, "anything", [text("hi")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[0]).toEqual({ jsonrpc: "2.0", id: "1:nosess", result: {} });
    expect(out[1].params.prompt[0].text).toBe("hi");
  });

  test("R13: notification carrying append is stripped but never armed", async () => {
    const notif = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: sysMeta("SYS") } });
    const { lines } = await runShim([
      notif,
      { expect: 1 },
      prompt(2, "whatever", [text("hi")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    // the notification echo shows the append was stripped even without an id
    expect(out[0].method).toBe("session/new");
    expect("_meta" in out[0].params).toBe(false);
    expect(out[1].params.prompt[0].text).toBe("hi");
  });
});

describe("exact strip semantics", () => {
  test("R6: empty shells are pruned all the way up", async () => {
    // a notification copy of session/new echoes back, exposing the rewrite result
    const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { cwd: "/x", _meta: sysMeta("SYS") } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    const echo = frames(lines)[0];
    expect("_meta" in echo.params).toBe(false); // whole _meta key gone, not an empty object
    expect(echo.params.cwd).toBe("/x");
  });

  test("R6 adversarial: partial shells prune only what emptied", async () => {
    // systemPrompt has only append, but antigravity has a sibling key:
    // systemPrompt must vanish while antigravity and _meta survive.
    const meta = { antigravity: { systemPrompt: { append: "SYS" }, mode: "keep" } };
    const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: meta } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    const echo = frames(lines)[0];
    expect("systemPrompt" in echo.params._meta.antigravity).toBe(false);
    expect(echo.params._meta.antigravity.mode).toBe("keep");
  });

  test("R7: sibling keys survive — only append is removed", async () => {
    const meta = { antigravity: { systemPrompt: { append: "SYS", replace: "KEEP-ME" }, other: 42 }, extra: "yes" };
    const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: meta } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    const echo = frames(lines)[0];
    expect(echo.params._meta.antigravity.systemPrompt).toEqual({ replace: "KEEP-ME" });
    expect(echo.params._meta.antigravity.other).toBe(42);
    expect(echo.params._meta.extra).toBe("yes");
  });

  test("R7 adversarial: systemPrompt with only non-append keys is untouched", async () => {
    const meta = { antigravity: { systemPrompt: { replace: "KEEP" } } };
    const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: meta } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    expect(frames(lines)[0].params._meta).toEqual(meta);
  });

  test("R6 adversarial: empty-string append is NOT stripped (spec: length 0 is ignored)", async () => {
    const meta = { antigravity: { systemPrompt: { append: "" } } };
    const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: meta } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    expect(frames(lines)[0].params._meta.antigravity.systemPrompt.append).toBe("");
  });
});

describe("close semantics", () => {
  test("R9: session/close before the first prompt disarms the session", async () => {
    const close = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/close", params: { sessionId: "sess-1" } });
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      close,
      { expect: 1 }, // close echo
      prompt(3, "sess-1", [text("hi")]),
      { expect: 1 },
    ]);
    const last = frames(lines).at(-1);
    expect(last.method).toBe("session/prompt");
    expect(last.params.prompt[0].text).toBe("hi"); // not injected: close cleared the armed entry
  });

  test("R9 adversarial: close for a different session does not disarm", async () => {
    const close = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/close", params: { sessionId: "sess-OTHER" } });
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      close,
      { expect: 1 },
      prompt(3, "sess-1", [text("hi")]),
      { expect: 1 },
    ]);
    expect(frames(lines).at(-1).params.prompt[0].text).toBe(`${wrapped("SYS")}${SEP}hi`);
  });

  test("R9 edge: close after the first prompt is harmless (already injected)", async () => {
    const close = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: "sess-1" } });
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      prompt(2, "sess-1", [text("first")]),
      { expect: 1 },
      close,
      { expect: 1 },
    ]);
    expect(frames(lines)[1].params.prompt[0].text).toBe(`${wrapped("SYS")}${SEP}first`);
  });
});

describe("passthrough invariants", () => {
  test("R12: malformed JSON and non-JSON lines forwarded verbatim", async () => {
    const garbage = ["{not json at all", "/* comment-ish */", '{"unterminated": ', "plain text line"];
    const { lines } = await runShim(garbage);
    for (let i = 0; i < garbage.length; i++) expect(lines[i]).toBe(garbage[i]);
  });

  test("R12 adversarial: valid JSON non-object frames pass through unmodified", async () => {
    const weird = ["[1,2,3]", '"just a string"', "42", "null", "true"];
    const { lines } = await runShim(weird);
    for (let i = 0; i < weird.length; i++) expect(lines[i]).toBe(weird[i]);
  });

  test("R15: response direction is byte-identical (echo fidelity incl. key order)", async () => {
    const frame = { jsonrpc: "2.0", id: 99, method: "session/prompt", params: { sessionId: "s", prompt: [text("x")] }, extra: { nested: [1, "two", null] } };
    const probe = JSON.stringify(frame);
    const { lines } = await runShim([probe]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(probe); // byte-for-byte
  });

  test("R11: string ids bind their responses and are never renumbered", async () => {
    const { lines } = await runShim([
      ...openSession("abc-123", "SYS"),
      prompt("p-1", "sess-abc-123", [text("hi")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[0].id).toBe("abc-123");
    expect(out[1].id).toBe("p-1");
    expect(out[1].params.prompt[0].text).toBe(`${wrapped("SYS")}${SEP}hi`);
  });

  test("R11 adversarial: a response id of the wrong type never binds", async () => {
    // JSON-RPC ids are type-significant: string "5" and number 5 are different
    // ids. The fake answers a "5:flip" request with numeric 5. A shim that
    // coerces ids (loose equality, stringified keys) would still arm the
    // session; a correct shim drops the binding and the prompt is not injected.
    const { lines } = await runShim([
      sessionNew("5:flip", "SYS"),
      { expect: 1 },
      prompt(2, "sess-5", [text("hi")]),
      { expect: 1 },
    ]);
    const out = frames(lines);
    expect(out[0]).toEqual({ jsonrpc: "2.0", id: 5, result: { sessionId: "sess-5" } });
    expect(out[1].params.prompt[0].text).toBe("hi"); // no injection
  });

  test("empty lines pass through as empty lines", async () => {
    const probe = prompt(5, "s", [text("x")]);
    const { lines } = await runShim(["", probe, "", { expect: 3 }]);
    expect(lines[0]).toBe("");
    expect(lines[1]).toBe(probe);
    expect(lines[2]).toBe("");
  });

  test("argv forwarding: extra args reach the real binary verbatim", async () => {
    // fake-agy answers session methods only when it runs at all — the pipeline
    // working with extra argv present proves the shim forwarded argv untouched.
    const { lines, code } = await runShim([...openSession(1, "S")], {
      argv: [FAKE_AGY, "acp", "--agent", "bridge", "--extra-flag", "value with spaces"],
    });
    expect(code).toBe(0);
    expect(frames(lines)[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { sessionId: "sess-1" } });
  });
});

describe("kill switch", () => {
  test("R14: AGY_SHIM_OFF passes everything through byte-identically", async () => {
    const notif = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: sysMeta("SYS") } });
    const { lines } = await runShim([
      sessionNew(1, "SYS"),
      { expect: 1 },
      notif,
      { expect: 1 },
    ], { env: { AGY_SHIM_OFF: "1" } });
    const echo = frames(lines).find((f) => f && f.method === "session/new");
    expect(echo.params._meta.antigravity.systemPrompt.append).toBe("SYS");
  });
});

describe("stream framing edge cases", () => {
  test("R16: final frame without trailing newline is still processed", async () => {
    // pipeLines must flush its trailing buffer at EOF; a shim that only handles
    // newline-terminated lines silently drops the last frame.
    const probe = prompt(7, "s", [text("tail")]);
    const { lines } = await runShim([{ raw: probe }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(probe);
  });

  test("R16: trailing-buffer frames still go through the rewrite machinery", async () => {
    const trailingPrompt = prompt(2, "sess-1", [text("x")]);
    const { lines } = await runShim([
      ...openSession(1, "SYS"),
      { raw: trailingPrompt },
    ]);
    const out = frames(lines);
    expect(out[1].params.prompt[0].text).toBe(`${wrapped("SYS")}${SEP}x`);
  });

  test("R16: large frames survive intact (256 KiB single line)", async () => {
    const big = "A".repeat(256 * 1024);
    const probe = prompt(8, "s", [text(big)]);
    const { lines } = await runShim([probe, { expect: 1 }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(probe);
  }, 15000);

  test("R16: large system text is stripped and injected intact", async () => {
    const system = "S".repeat(100 * 1024);
    const { lines } = await runShim([
      ...openSession(1, system),
      prompt(2, "sess-1", [text("u")]),
      { expect: 1 },
    ]);
    expect(frames(lines)[1].params.prompt[0].text).toBe(`${wrapped(system)}${SEP}u`);
  }, 15000);

  test("R16: back-to-back frames produce no interleaved blank output", async () => {
    const probes = Array.from({ length: 20 }, (_, i) => prompt(i, "s", [text(`m${i}`)]));
    const { lines } = await runShim(probes);
    expect(lines).toHaveLength(20);
    for (let i = 0; i < 20; i++) expect(lines[i]).toBe(probes[i]);
  });

  test("system text with newlines, NUL and unicode survives byte-exact", async () => {
    const system = "line1\nline2 ✓ é  tail";
    const { lines } = await runShim([
      ...openSession(1, system),
      prompt(2, "sess-1", [text("u")]),
      { expect: 1 },
    ]);
    expect(frames(lines)[1].params.prompt[0].text).toBe(`${wrapped(system)}${SEP}u`);
  });

  test("clean shutdown: stdin EOF ends the shim with exit code 0", async () => {
    const { code } = await runShim([prompt(1, "s", [text("x")])]);
    expect(code).toBe(0);
  });
});

describe("shim never eats traffic it does not own", () => {
  test("requests for unknown methods lose the append too (strip is method-agnostic)", async () => {
    // The spec's stripSystemPrompt runs on ANY frame carrying the append shape,
    // before the method check: even unknown methods are stripped. This pins that
    // contract — a shim special-casing only the four session methods fails here.
    const probe = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { _meta: sysMeta("SYS"), key: "model", value: "x" } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    const echo = frames(lines)[0];
    expect(echo.method).toBe("session/set_config_option");
    expect(echo.params._meta).toBeUndefined();
    expect(echo.params.key).toBe("model");
  });

  test("frames without _meta pass through byte-identically regardless of method", async () => {
    for (const method of ["session/new", "session/load", "session/prompt", "session/cancel", "initialize"]) {
      const probe = JSON.stringify({ jsonrpc: "2.0", method, params: { whatever: [1, 2, { deep: true }] } });
      const { lines } = await runShim([probe, { expect: 1 }]);
      expect(lines[0]).toBe(probe);
    }
  });

  test("systemPrompt nested in non-antigravity keys is not touched", async () => {
    const meta = { other: { systemPrompt: { append: "NOT-OURS" } } };
    const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: meta } });
    const { lines } = await runShim([probe, { expect: 1 }]);
    expect(frames(lines)[0].params._meta.other.systemPrompt.append).toBe("NOT-OURS");
  });

  test("append that is not a string passes through untouched", async () => {
    for (const append of [42, { text: "x" }, null, true]) {
      const meta = { antigravity: { systemPrompt: { append } } };
      const probe = JSON.stringify({ jsonrpc: "2.0", method: "session/new", params: { _meta: meta } });
      const { lines } = await runShim([probe, { expect: 1 }]);
      expect(frames(lines)[0].params._meta.antigravity.systemPrompt.append).toEqual(append);
    }
  });
});

describe("binary resolution", () => {
  test("no resolvable real binary: stderr message and exit code 64", async () => {
    // HOME/XDG are fresh temp dirs with no managed agy and AGY_SHIM_REAL unset.
    const { code, stderr } = await runShim([], { useReal: false });
    expect(code).toBe(64);
    expect(stderr).toContain("AGY_SHIM_REAL");
  });

  test("a nonexistent AGY_SHIM_REAL exits instead of hanging the ACP pipe", async () => {
    const { code } = await runShim([], { env: { AGY_SHIM_REAL: "/nonexistent/agy-binary-zzz" } });
    expect(code).not.toBe(0);
  }, 15000);
});
