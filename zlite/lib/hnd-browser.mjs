import { spawn } from "node:child_process";

function runProcess(command, args, { input = "", timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(new Error(`Browser control command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (code === 0) {
        let parsed = null;
        try { parsed = stdout.trim() ? JSON.parse(stdout.trim()) : null; } catch {}
        finish(null, { stdout, stderr, parsed });
        return;
      }
      const detail = (stderr || stdout || "").trim().replace(/\s+/g, " ").slice(0, 300);
      finish(new Error(`Browser control failed (code=${code}${signal ? ` signal=${signal}` : ""}): ${detail || "no output"}`));
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function createBrowserLauncher({ ctlPath = "/usr/local/sbin/zlite-browser-ctl", timeoutMs = 45000 } = {}) {
  if (!ctlPath) throw new Error("Browser control path is required.");

  async function run(action, payload) {
    const input = JSON.stringify(payload);
    const result = await runProcess("sudo", ["-n", ctlPath, action], { input, timeoutMs });
    if (result.parsed && result.parsed.ok === false) {
      throw new Error(result.parsed.error || `Browser control ${action} failed`);
    }
    return result.parsed || { ok: true };
  }

  return {
    start({ sessionId, port, url, token }) {
      return run("start", { sessionId, port, url, token });
    },
    stop({ sessionId }) {
      return run("stop", { sessionId });
    },
  };
}
