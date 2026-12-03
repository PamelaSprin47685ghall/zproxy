// Own a credential-free Python Forge library process and its private socket.
import { connect } from "node:net";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LIMIT = 16 * 1024 * 1024;
const MAX_REQUESTS = 32;
const pythonPath = fileURLToPath(new URL("./forge/venv/bin/python", import.meta.url));
const bridgePath = fileURLToPath(new URL("./forge-bridge/worker.py", import.meta.url));

export function createForgeWorker({ python = pythonPath, bridge = bridgePath, onExit } = {}) {
  let starting, closing, child, folder, socket, stopping = false, nextId = 0;
  const pending = new Map();
  const onProcessExit = () => { child?.kill("SIGKILL"); if (folder) rmSync(folder, { recursive: true, force: true }); };
  process.once("exit", onProcessExit);
  const failAll = error => { for (const entry of pending.values()) entry.reject(error); pending.clear(); };
  const send = message => {
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > LIMIT) throw new Error("Forge IPC message exceeds limit.");
    if (!socket || socket.destroyed) throw new Error("Forge worker is not connected.");
    socket.write(line);
  };
  const start = () => starting ??= (async () => {
    try {
      if (stopping) throw new Error("Forge worker is closed.");
      folder = await mkdtemp(join(tmpdir(), "zpf-"));
      await chmod(folder, 0o700);
      if (stopping) throw new Error("Forge worker is closed.");
      const address = join(folder, "forge.sock");
      const env = Object.fromEntries(["PATH", "LANG", "LC_ALL", "TZ", "LD_LIBRARY_PATH"].filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
      env.TMPDIR = folder;
      child = Bun.spawn([python, bridge, "--socket", address], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
      void (async () => { try { for await (const chunk of child.stderr) process.stderr.write(chunk); } catch {} })();
      void child.exited.then(() => { if (!stopping) { failAll(new Error("Forge worker exited.")); socket?.destroy(); onExit?.(); } });
      const reader = child.stdout.getReader();
      const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
      let text = "";
      try {
        while (!text.includes("\n")) {
          const part = await reader.read();
          if (part.done) throw new Error("Forge worker did not start.");
          text += new TextDecoder().decode(part.value);
          if (text.length > 1024) throw new Error("Invalid Forge startup response.");
        }
        if (text.trim() !== "READY") throw new Error("Forge worker did not become ready.");
      } finally { clearTimeout(timer); reader.releaseLock(); }
      if (stopping) throw new Error("Forge worker is closed.");
      socket = connect({ path: address });
      await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
      let buffer = Buffer.alloc(0);
      socket.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (true) {
          const index = buffer.indexOf(10);
          if (index < 0) break;
          if (index + 1 > LIMIT) { socket.destroy(new Error("Forge IPC message exceeds limit.")); return; }
          let message;
          try { message = JSON.parse(buffer.subarray(0, index).toString("utf8")); }
          catch { socket.destroy(new Error("Invalid Forge IPC message.")); return; }
          buffer = buffer.subarray(index + 1);
          const entry = pending.get(message.id);
          if (!entry) continue;
          if (message.type === "infer") {
            void (async () => {
              try {
                entry.onAttempt?.(message.attempt, message.body);
                const response = await entry.infer(message.body, { attempt: message.attempt, signal: entry.signal });
                if (pending.has(message.id)) send({ type: "infer_result", id: message.id, attempt: message.attempt, response });
              } catch (error) {
                if (pending.has(message.id)) {
                  try { send({ type: "infer_result", id: message.id, attempt: message.attempt, error: "Inference callback failed." }); }
                  catch (failure) { entry.reject(failure); pending.delete(message.id); }
                }
              }
            })();
          } else if (message.type === "result" || message.type === "error") {
            pending.delete(message.id);
            if (message.type === "error") entry.reject(new Error(message.error));
            else entry.resolve({ response: message.response, meta: message.meta });
          }
        }
        if (buffer.length > LIMIT) socket.destroy(new Error("Forge IPC message exceeds limit."));
      });
      socket.on("error", error => failAll(error));
      socket.on("close", () => failAll(new Error("Forge worker connection closed.")));
      return address;
    } catch (error) {
      stopping = true;
      child?.kill();
      if (child) await child.exited;
      if (folder) await rm(folder, { recursive: true, force: true });
      throw error;
    }
  })();
  return {
    get started() { return starting !== undefined; },
    async runForge({ request, options = {}, infer, signal, onAttempt }) {
      if (signal?.aborted) throw signal.reason ?? new Error("Forge request cancelled.");
      await start();
      if (stopping) throw new Error("Forge worker is closed.");
      if (signal?.aborted) throw signal.reason ?? new Error("Forge request cancelled.");
      if (pending.size >= MAX_REQUESTS) throw new Error("Forge request limit reached.");
      const id = String(++nextId);
      return new Promise((resolve, reject) => {
        const finish = fn => value => { signal?.removeEventListener("abort", abort); fn(value); };
        const abort = () => { pending.delete(id); try { send({ type: "cancel", id }); } catch {} finish(reject)(signal.reason ?? new Error("Forge request cancelled.")); };
        pending.set(id, { resolve: finish(resolve), reject: finish(reject), infer, signal, onAttempt });
        signal?.addEventListener("abort", abort, { once: true });
        try { send({ type: "run", id, request, options }); }
        catch (error) { pending.delete(id); finish(reject)(error); }
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      return closing = (async () => {
        process.removeListener("exit", onProcessExit);
        failAll(new Error("Forge worker is closed."));
        socket?.destroy();
        if (child && child.exitCode === null) {
          const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
          try { child.kill("SIGTERM"); await child.exited; } finally { clearTimeout(timer); }
        }
        if (starting) await starting.catch(() => {});
        if (folder) await rm(folder, { recursive: true, force: true });
      })();
    },
  };
}

const defaultWorker = createForgeWorker();
export const runForge = args => defaultWorker.runForge(args);
export const closeForge = () => defaultWorker.close();
