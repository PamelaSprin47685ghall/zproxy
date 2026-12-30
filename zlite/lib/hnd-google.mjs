import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
  GEMINI_REMOTE_AUTH_URL,
  GEMINI_REMOTE_PROVIDER,
  GEMINI_REMOTE_SCOPES,
  encodeGeminiRemoteCredential,
  generatePkcePair,
  normalizeDeviceId,
} from "../gemini-remote-auth.mjs";

const DEVICE_DOMAIN = "zlite-hnd-browser";

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function writeHtmlResponse(res, status, title, bodyHtml) {
  if (res.writableEnded || res.destroyed) return;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:2rem;line-height:1.7;color:#1f2937}p{margin:.6rem 0}</style></head><body><h2>${escapeHtml(title)}</h2>${bodyHtml || ""}</body></html>`;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "connection": "close",
  });
  res.end(html);
}

export function buildGoogleAuthorizeUrl({ clientId, redirectUri, challenge, state, loginHint = "" }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GEMINI_REMOTE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  if (loginHint) params.set("login_hint", loginHint);
  return `${GEMINI_REMOTE_AUTH_URL}?${params.toString()}`;
}

/**
 * One temporary loopback OAuth callback listener for a single user's Google binding.
 * The browser running on HND0 hits 127.0.0.1:<port> directly; no loopback port is exposed publicly.
 */
export function createGoogleOAuthSession({
  user,
  clientId,
  clientSecret,
  timeoutMs = 20 * 60_000,
} = {}) {
  if (!clientId || !clientSecret) throw new Error("Google OAuth client is not configured.");
  if (!user?.uuid || !user?.email) throw new Error("Google OAuth requires a user.");
  const { verifier, challenge, state } = generatePkcePair();
  let codeHandler = null;
  let handled = false;
  let closed = false;
  let timer = null;

  const server = createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      const errorParam = requestUrl.searchParams.get("error");
      if (errorParam) {
        writeHtmlResponse(res, 400, "Google 授权未完成", `<p>Google 返回错误：${escapeHtml(errorParam)}</p><p>请返回 AI 服务中心重新开始绑定。</p>`);
        return;
      }
      if (requestUrl.searchParams.get("state") !== state) {
        writeHtmlResponse(res, 400, "授权状态无效", "<p>请返回 AI 服务中心重新开始绑定。</p>");
        return;
      }
      const code = requestUrl.searchParams.get("code");
      if (!code) {
        writeHtmlResponse(res, 400, "缺少授权码", "<p>请返回 AI 服务中心重新开始绑定。</p>");
        return;
      }
      if (handled) {
        writeHtmlResponse(res, 409, "授权已处理", "<p>请返回 AI 服务中心查看绑定结果。</p>");
        return;
      }
      if (typeof codeHandler !== "function") {
        writeHtmlResponse(res, 503, "服务尚未就绪", "<p>请稍后重试。</p>");
        return;
      }
      handled = true;
      await codeHandler(code, res);
    } catch (error) {
      if (!res.writableEnded) {
        writeHtmlResponse(res, 500, "授权处理失败", "<p>服务处理 Google 授权时出错，请返回重试。</p>");
      }
    }
  });

  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("无法创建 Google OAuth 本地回调监听。"));
        return;
      }
      resolve(address.port);
    });
  });

  return ready.then((port) => {
    const redirectUri = `http://127.0.0.1:${port}`;
    const authUrl = buildGoogleAuthorizeUrl({
      clientId,
      redirectUri,
      challenge,
      state,
      loginHint: String(user.google?.email || "").toLowerCase(),
    });
    timer = setTimeout(() => {
      close();
    }, timeoutMs);
    timer.unref?.();

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try { server.close(); } catch {}
      try { server.closeAllConnections?.(); } catch {}
    }

    return {
      authUrl,
      redirectUri,
      state,
      verifier,
      port,
      closed: () => closed,
      setCodeHandler(fn) {
        codeHandler = fn;
      },
      close,
    };
  });
}

export async function fetchGoogleUserInfo(accessToken, { timeoutMs = 12000 } = {}) {
  if (!accessToken) throw new Error("Google 授权未返回 access token。");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Google userinfo timed out")), timeoutMs);
  try {
    const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`Google userinfo returned non-JSON (HTTP ${response.status})`); }
    if (!response.ok) throw new Error(`Google userinfo HTTP ${response.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export function verifyGoogleIdentity(user, googleUserInfo, workerImported = null) {
  const actualEmail = String(googleUserInfo?.email || "").trim().toLowerCase();
  const sub = String(googleUserInfo?.sub || "").trim();
  const verified = googleUserInfo?.email_verified === true || googleUserInfo?.email_verified === "true";
  if (!actualEmail) throw new Error("Google 授权未返回邮箱地址。");
  if (!verified) {
    throw new Error("Google 账号邮箱尚未验证，请先在 Google 完成邮箱验证后再授权。");
  }
  if (!sub) throw new Error("Google 授权未返回稳定的账号标识（sub）。");
  if (workerImported?.email) {
    const workerEmail = String(workerImported.email).trim().toLowerCase();
    if (workerEmail && workerEmail !== actualEmail) {
      throw new Error("Google 上游返回的账号邮箱与授权邮箱不一致");
    }
  }
  return { sub, email: actualEmail };
}

export function userCredentialDir(dataDir, uuid) {
  const key = String(uuid || "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key)) {
    throw new Error("Invalid user UUID for credential storage.");
  }
  return join(dataDir, "users", key);
}

export function userCredentialDbPath(dataDir, uuid) {
  return join(userCredentialDir(dataDir, uuid), "agent.db");
}

export async function persistUserGoogleCredential({
  dataDir,
  user,
  imported,
  clientId,
  clientSecret,
  googleSub,
  googleEmail = "",
  locale = "zh-CN",
  timeZone = "Asia/Shanghai",
} = {}) {
  if (!dataDir || !user?.uuid || !user?.email) throw new Error("Missing credential persistence context.");
  if (!imported?.accessToken && !imported?.refreshToken) throw new Error("Google 授权未返回可用凭证。");
  const dir = userCredentialDir(dataDir, user.uuid);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const dbPath = join(dir, "agent.db");
  const deviceId = normalizeDeviceId("", `${DEVICE_DOMAIN}:${user.uuid}`);
  const encoded = encodeGeminiRemoteCredential({
    accessToken: imported.accessToken,
    refreshToken: imported.refreshToken,
    expiryMs: imported.expiryMs,
    clientId,
    clientSecret,
    deviceId,
    email: googleEmail || user.email,
    accountId: imported.accountId || googleSub || googleEmail || user.email,
    tier: imported.tier,
    locale,
    timeZone,
    contextWindow: imported.contextWindow,
    models: imported.models,
    expires: imported.expires,
  });
  const storage = await AuthStorage.create(dbPath, {});
  try {
    await chmod(dbPath, 0o600).catch(() => {});
    await storage.credentials.reload();
    await storage.credentials.upsertOAuth(GEMINI_REMOTE_PROVIDER, { type: "oauth", ...encoded });
    const rows = storage.credentials.list(GEMINI_REMOTE_PROVIDER);
    const active = rows.find((row) => !row.disabledCause && row.credential?.type === "oauth");
    if (!active) throw new Error("Google 凭证写入后校验失败。");
    return { dbPath, rowId: active.id };
  } finally {
    storage.close();
  }
}

export async function removeUserGoogleCredential(dataDir, uuid) {
  const dir = userCredentialDir(dataDir, uuid);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

// Kept as a small helper for tests/diagnostics; never returns token bytes.
export function credentialFingerprint(accessToken) {
  return createHash("sha256").update(String(accessToken || "")).digest("hex").slice(0, 12);
}
