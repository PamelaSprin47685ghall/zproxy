import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTrace, traceHeaders, traceUrl } from "./trace.mjs";

test("trace cleanup removes expired files and empty date folders only", async () => {
  const root = mkdtempSync(join(tmpdir(), "trace-expiry-"));
  const old = join(root, "2020-01-01"), fresh = join(root, "2020-01-02");
  mkdirSync(old); mkdirSync(fresh);
  const expired = join(old, "old.jsonl"), retained = join(fresh, "fresh.jsonl");
  writeFileSync(expired, "expired"); writeFileSync(retained, "fresh");
  const backdate = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(expired, backdate, backdate);
  const prior = process.env.ZPROXY_OMP_TRACE, priorDir = process.env.ZPROXY_OMP_TRACE_DIR;
  process.env.ZPROXY_OMP_TRACE = "1"; process.env.ZPROXY_OMP_TRACE_DIR = root;
  try {
    const trace = createTrace("local", "expiry"); trace.write("test"); trace.close();
    for (let i = 0; i < 100 && existsSync(old); i++) await Bun.sleep(10);
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(retained, "utf8")).toBe("fresh");
  } finally {
    if (prior === undefined) delete process.env.ZPROXY_OMP_TRACE; else process.env.ZPROXY_OMP_TRACE = prior;
    if (priorDir === undefined) delete process.env.ZPROXY_OMP_TRACE_DIR; else process.env.ZPROXY_OMP_TRACE_DIR = priorDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("disabled tracing does not create files", () => {
  const root = mkdtempSync(join(tmpdir(), "trace-disabled-"));
  const prior = process.env.ZPROXY_OMP_TRACE, priorDir = process.env.ZPROXY_OMP_TRACE_DIR;
  process.env.ZPROXY_OMP_TRACE = "0"; process.env.ZPROXY_OMP_TRACE_DIR = join(root, "never-created");
  try { expect(createTrace("local")).toBeNull(); expect(existsSync(process.env.ZPROXY_OMP_TRACE_DIR)).toBe(false); }
  finally {
    if (prior === undefined) delete process.env.ZPROXY_OMP_TRACE; else process.env.ZPROXY_OMP_TRACE = prior;
    if (priorDir === undefined) delete process.env.ZPROXY_OMP_TRACE_DIR; else process.env.ZPROXY_OMP_TRACE_DIR = priorDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("transport credential headers are excluded", () => {
  expect(traceHeaders({ authorization: "secret", cookie: "secret", "x-api-key": "secret", "proxy-authorization": "secret", "copilot-session-token": "secret", "content-type": "application/json" })).toEqual({ "content-type": "application/json" });
  expect(traceUrl("https://user:password@example.invalid/v1?key=api-secret&access_token=oauth-secret&mode=stream")).toBe("https://example.invalid/v1?mode=stream");
});
