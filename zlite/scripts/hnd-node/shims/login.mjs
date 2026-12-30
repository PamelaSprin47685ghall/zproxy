// HND Node bundle stub: the local desktop login CLI is unused in hosted mode.
export async function runLoginCli() {
  throw new Error("Local desktop login CLI is disabled in HND hosted mode; use Feishu OAuth + cloud Google binding.");
}
