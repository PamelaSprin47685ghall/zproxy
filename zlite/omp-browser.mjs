import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasDesktopDisplay } from "./gemini-remote-auth.mjs";

let activeSession = null;

export function canOpenOmpBrowser() { return hasDesktopDisplay(); }

export async function fallbackOpenBrowser(url) {
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
  const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  proc.unref?.();
}

export async function closeOmpBrowser(session = activeSession) {
  if (!session) return;
  if (activeSession === session) activeSession = null;
  try { await session.browser?.close?.(); } catch {}
  if (session.userDataDir) {
    try {
      const { removeUserDataDir } = await import("@oh-my-pi/pi-coding-agent/tools/browser/launch");
      await removeUserDataDir(session.userDataDir);
    } catch {}
  }
}

export async function openWithOmpBrowser(url, opts = {}) {
  console.log("[zlite] Login URL: " + url);
  if (opts.noBrowser) return { mode: "none", url };
  if (!canOpenOmpBrowser()) {
    console.warn("[zlite] No desktop display detected (headless); open the Login URL above manually.");
    return { mode: "manual", url, reason: "headless" };
  }
  const signal = opts.signal;
  try {
    const { DISABLE_AUTOMATION_CONTROLLED_ARG, ensureSignInChromiumExecutable, loadPuppeteer, removeUserDataDir, stealthIgnoreDefaultArgs } = await import("@oh-my-pi/pi-coding-agent/tools/browser/launch");
    const userDataDir = await mkdtemp(join(tmpdir(), "zlite-omp-login-"));
    let browser = null;
    try {
      const [puppeteer, executablePath] = await Promise.all([loadPuppeteer(), ensureSignInChromiumExecutable()]);
      browser = await puppeteer.launch({
        executablePath,
        headless: false,
        defaultViewport: null,
        pipe: true,
        ignoreDefaultArgs: [...stealthIgnoreDefaultArgs(executablePath), "--no-sandbox", "--disable-setuid-sandbox", "--ignore-certificate-errors"],
        args: [DISABLE_AUTOMATION_CONTROLLED_ARG, "--user-data-dir=" + userDataDir],
        signal,
        timeout: 30_000,
      });
      const pages = await browser.pages();
      const page = pages[0] ?? (await browser.newPage());
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.bringToFront?.();
      const session = { mode: "omp-chromium", url, browser, userDataDir };
      activeSession = session;
      if (signal) {
        const onAbort = () => { void closeOmpBrowser(session); };
        if (signal.aborted) await closeOmpBrowser(session);
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      return session;
    } catch (launchErr) {
      try { await browser?.close?.(); } catch {}
      try { await removeUserDataDir(userDataDir); } catch {}
      throw launchErr;
    }
  } catch (err) {
    console.warn("[zlite] omp built-in browser unavailable (" + (err?.message ?? err) + "); falling back to system browser.");
    try {
      await fallbackOpenBrowser(url);
      return { mode: "system-browser", url };
    } catch (fallbackErr) {
      console.warn("[zlite] Failed to open system browser (" + (fallbackErr?.message ?? fallbackErr) + "). Open the Login URL above manually.");
      return { mode: "manual", url, error: String(fallbackErr?.message ?? fallbackErr) };
    }
  }
}
