// Stub for @oh-my-pi/pi-natives native addon used by pi-utils. On HND0's Node
// runtime these native helpers are either unavailable (Apple Foundation Models,
// mermaid) or not needed (SQLite OFD lock shim, file locks in single-service use).
import fs from "node:fs";
import path from "node:path";

export function installSqliteLockShim() { return false; }
export function expandWindowsLongPath(value) { return value; }
export function renderMermaidAscii() { return ""; }
export async function appleFmAvailability() { return { available: false, reason: "unavailable" }; }
export async function appleFmCancel() {}
export async function appleFmGenerate() { throw new Error("Apple Foundation Models are unavailable on Linux"); }

export class NativeOAuthCallback {
  constructor() { throw new Error("NativeOAuthCallback is unavailable under Node"); }
}

export class FileLock {
  constructor() { throw new Error("NativeFileLock unavailable under Node; use JavaScript file lock"); }
  static acquire() { throw new Error("NativeFileLock unavailable under Node"); }
  release() {}
  releaseSync() {}
}

export class Process {
  constructor(pid, name = "") { this.pid = pid; this.name = name; }
  static getByPid(pid) { return null; }
  static list() { return []; }
  static kill() { return false; }
  kill() { return false; }
  terminate() { return false; }
}

export default {
  installSqliteLockShim,
  expandWindowsLongPath,
  renderMermaidAscii,
  appleFmAvailability,
  appleFmCancel,
  appleFmGenerate,
  NativeOAuthCallback,
  FileLock,
  Process,
};
