import { isCompiledBinary } from "./worker-path.mjs";

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function hasGuiDisplay(env = process.env, platform = process.platform) {
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function shouldRelaunchInTerminal({
  argv = process.argv.slice(2),
  env = process.env,
  isStdoutTTY = Boolean(process.stdout.isTTY),
  isStdinTTY = Boolean(process.stdin.isTTY),
  platform = process.platform,
  compiled = isCompiledBinary(),
} = {}) {
  if (!compiled) return false;
  if (platform === "win32") return false; // Windows uses default console subsystem
  if (isStdoutTTY || isStdinTTY) return false;
  if (env.ZLITE_IN_TERMINAL === "1" || env.ZLITE_NO_TERMINAL === "1") return false;
  if (argv.includes("--no-terminal") || argv.includes("--help") || argv.includes("-h") || argv.includes("help")) return false;
  if (!hasGuiDisplay(env, platform)) return false;
  return true;
}

export function maybeRelaunchInTerminal(argv = process.argv.slice(2)) {
  if (!shouldRelaunchInTerminal({ argv })) return false;
  const cmdArgs = [process.execPath, ...argv];
  const env = { ...process.env, ZLITE_IN_TERMINAL: "1" };
  const shellLine = "env ZLITE_IN_TERMINAL=1 " + cmdArgs.map(shQuote).join(" ");
  const candidates = process.platform === "darwin"
    ? [
        ["osascript", "-e", 'tell application "Terminal" to do script ' + JSON.stringify(shellLine), "-e", 'tell application "Terminal" to activate'],
      ]
    : [
        ["xdg-terminal-exec", "--", "env", "ZLITE_IN_TERMINAL=1", ...cmdArgs],
        ["x-terminal-emulator", "-e", "env", "ZLITE_IN_TERMINAL=1", ...cmdArgs],
        ["gnome-terminal", "--", "env", "ZLITE_IN_TERMINAL=1", ...cmdArgs],
        ["konsole", "-e", "env", "ZLITE_IN_TERMINAL=1", ...cmdArgs],
        ["xfce4-terminal", "-e", shellLine],
        ["xterm", "-e", "env", "ZLITE_IN_TERMINAL=1", ...cmdArgs],
      ];
  for (const cmd of candidates) {
    if (!Bun.which(cmd[0])) continue;
    try {
      const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env });
      proc.unref?.();
      return true;
    } catch {}
  }
  return false;
}
