// HND Node bundle stub: desktop browser login is not used in hosted HND mode.
export function canOpenOmpBrowser() { return false; }
export async function fallbackOpenBrowser(url) { console.log("[zlite] URL: " + url); }
export async function closeOmpBrowser() {}
export async function openWithOmpBrowser(url) {
  console.log("[zlite] Login URL: " + url);
  return { mode: "manual", url };
}
