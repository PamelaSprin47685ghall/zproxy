import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import {
  GEMINI_REMOTE_PROVIDER,
  createGeminiRemoteOAuthProvider,
  normalizeDeviceId,
} from "../gemini-remote-auth.mjs";
import { createRemoteGeminiRemote } from "../remote-gemini-remote.mjs";
import { createGeminiRemoteWorker } from "../gemini-remote-worker.mjs";
import { isValidUuid, parseCnyToNano } from "./billing.mjs";
import { createHndStore, normalizeEmail } from "./hnd-store.mjs";
import {
  readPublicAccountConfig,
  resolveUpstreamBinding,
  findPublicAccountOwner,
  describeGoogleForUser,
} from "./hnd-public-account.mjs";
import { createFeishuClient, createFeishuPkce } from "./hnd-feishu.mjs";
import {
  createGoogleOAuthSession,
  escapeHtml,
  fetchGoogleUserInfo,
  persistUserGoogleCredential,
  removeUserGoogleCredential,
  userCredentialDbPath,
  verifyGoogleIdentity,
  writeHtmlResponse,
} from "./hnd-google.mjs";
import { createBrowserLauncher } from "./hnd-browser.mjs";
import { renderHndHtml } from "./hnd-ui.mjs";

class HndHttpError extends Error {
  constructor(status, message, code = "hnd_error") {
    super(message);
    this.name = "HndHttpError";
    this.status = status;
    this.code = code;
  }
}

function jsonHeaders(extra = {}) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders(headers) });
}

function errorJson(status, message, code = "error", type = "") {
  const defaultType = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 429 ? "rate_limit_error" : "invalid_request_error";
  return jsonResponse({ error: { message, type: type || defaultType, code } }, status);
}

function htmlResponse(status, title, bodyHtml) {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:2rem;line-height:1.7;color:#1f2937}p{margin:.6rem 0}a{color:#2563eb}</style></head><body><h2>${escapeHtml(title)}</h2>${bodyHtml || ""}<p><a href="/">返回公益 AI 服务中心</a></p></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    const raw = part.slice(idx + 1).trim();
    try { out[name] = decodeURIComponent(raw); } catch { out[name] = raw; }
  }
  return out;
}

function extractRequestApiKey(req) {
  const auth = req.headers.get("authorization") || "";
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  return (req.headers.get("x-api-key") || "").trim();
}

function makeCookie(name, value, { maxAge, path = "/", secure = true } = {}) {
  let cookie = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; SameSite=Lax`;
  if (Number.isFinite(maxAge)) cookie += `; Max-Age=${Math.max(0, Math.floor(maxAge))}`;
  if (secure) cookie += "; Secure";
  return cookie;
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FEISHU_STATE_TTL_MS = 10 * 60 * 1000;
const ADMIN_VISIBILITY_CACHE_MS = 30 * 1000;
const FEISHU_TOKEN_CACHE_MS = 60 * 1000;

function publicBalanceSubset(balance) {
  return {
    balanceNano: balance.balanceNano,
    balanceCny: balance.balanceCny,
    rechargedCny: balance.rechargedCny,
    spentCny: balance.spentCny,
    requestCount: balance.requestCount,
    status: balance.status,
    recentRecharges: balance.recentRecharges || [],
    recentUsages: balance.recentUsages || [],
  };
}

function publicPricingSubset(pricing) {
  return {
    tier: pricing.tier,
    isPeak: pricing.isPeak,
    rates: pricing.rates,
    schedule: pricing.schedule,
  };
}

export async function createHndRuntime({
  dataDir = process.env.ZLITE_HND_DATA_DIR || "/var/lib/zlite-hnd",
  publicUrl = process.env.ZLITE_PUBLIC_URL || "https://ai.kw92.edu.kg",
  browserOrigin = process.env.ZLITE_BROWSER_ORIGIN || "https://browser.ai.kw92.edu.kg",
  workerBin,
  workerExists = false,
  billing,
  limiter,
  resolveModel,
  logInfo = () => {},
  logWarn = () => {},
  logError = () => {},
} = {}) {
  if (!billing) throw new Error("HND runtime requires billing ledger.");
  const env = process.env;
  const normalizedPublicUrl = String(publicUrl).replace(/\/+$/, "");
  const normalizedBrowserOrigin = String(browserOrigin).replace(/\/+$/, "");
  const secureCookies = normalizedPublicUrl.startsWith("https://");
  const feishu = createFeishuClient({
    appId: env.FEISHU_APP_ID || env.LARK_APP_ID || "",
    appSecret: env.FEISHU_APP_SECRET || env.LARK_APP_SECRET || "",
    redirectUri: env.FEISHU_REDIRECT_URI || `${normalizedPublicUrl}/auth/feishu/callback`,
    emailDomain: env.FEISHU_EMAIL_DOMAIN || "kw92.edu.kg",
    tenantKey: env.FEISHU_TENANT_KEY || "",
    apiBase: env.FEISHU_API_BASE || "https://open.feishu.cn",
    authBase: env.FEISHU_AUTH_BASE || "https://accounts.feishu.cn",
    scopes: env.FEISHU_OAUTH_SCOPE || "",
  });
  const googleClientId = env.GEMINI_REMOTE_CLIENT_ID || env.GOOGLE_CLIENT_ID || "";
  const googleClientSecret = env.GEMINI_REMOTE_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || "";
  const googleConfigured = Boolean(googleClientId && googleClientSecret);
  const googleProxy = env.HTTPS_PROXY || env.HTTP_PROXY || "";
  const browserPort = Math.max(1024, Math.min(65535, Number(env.ZLITE_BROWSER_PORT || 39100) || 39100));
  const browserTtlMs = Math.max(60_000, Number(env.ZLITE_BROWSER_TTL_MS || 15 * 60 * 1000) || 15 * 60 * 1000);
  const browserCtlPath = env.ZLITE_BROWSER_CTL || "/usr/local/sbin/zlite-browser-ctl";
  const maxBridgeCache = Math.max(1, Number(env.ZLITE_HND_BRIDGE_CACHE || 16) || 16);

  const store = createHndStore({ dataDir });
  const publicAccount = readPublicAccountConfig(env);
  const launcher = createBrowserLauncher({ ctlPath: browserCtlPath, timeoutMs: 45_000 });
  const sharedWorker = workerExists ? createGeminiRemoteWorker({
    binary: workerBin,
    onExit: () => logWarn("Gemini Remote worker exited; it will be restarted on the next request."),
  }) : null;

  let oauthRegistered = false;
  if (sharedWorker) {
    try {
      const provider = createGeminiRemoteOAuthProvider({
        getWorker: () => sharedWorker,
        proxy: googleProxy,
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        autoAcceptTos: true,
      });
      registerOAuthProvider({ ...provider, sourceId: "zproxy-gemini-remote" });
      oauthRegistered = true;
    } catch (error) {
      logWarn("Failed to register Gemini Remote OAuth provider: " + (error?.message || error));
    }
  }

  const sessions = new Map();
  const pendingFeishu = new Map();
  const adminVisibilityCache = new Map();
  const feishuTokenCache = new Map();
  const bridgeCache = new Map();
  let activeBrowser = null;

  function createSession(user) {
    const sid = randomBytes(32).toString("base64url");
    const now = Date.now();
    sessions.set(sid, { uuid: user.uuid, createdAt: now, expiresAt: now + SESSION_TTL_MS });
    return sid;
  }

  function getSession(req) {
    const sid = parseCookies(req).zlite_hnd_sid;
    if (!sid) return null;
    const entry = sessions.get(sid);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      sessions.delete(sid);
      return null;
    }
    const user = store.findUser(entry.uuid);
    if (!user || !user.active) {
      sessions.delete(sid);
      return null;
    }
    return { sid, ...entry, user };
  }

  function logoutSession(req) {
    const sid = parseCookies(req).zlite_hnd_sid;
    if (sid) sessions.delete(sid);
  }

  async function readJsonBody(req) {
    let text;
    try { text = await req.text(); } catch { return { ok: false, response: errorJson(400, "无法读取请求体") }; }
    if (!text.trim()) return { ok: true, body: {} };
    try {
      const body = JSON.parse(text);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { ok: false, response: errorJson(400, "请求体必须是 JSON 对象") };
      }
      return { ok: true, body };
    } catch {
      return { ok: false, response: errorJson(400, "请求体不是有效 JSON") };
    }
  }

  async function getAdminRoleForDisplay(user) {
    const localCoAdmin = Boolean(user.active && store.isCoAdmin(user.email));
    const cached = adminVisibilityCache.get(user.openId);
    const now = Date.now();
    if (cached && now - cached.at < ADMIN_VISIBILITY_CACHE_MS) {
      return { isTenantAdmin: cached.isAdmin, isCoAdmin: localCoAdmin, isAdmin: cached.isAdmin || localCoAdmin };
    }
    if (!feishu.configured) return { isTenantAdmin: false, isCoAdmin: localCoAdmin, isAdmin: localCoAdmin };
    try {
      const verified = await feishu.verifyIdentity({ openId: user.openId, tenantKey: user.tenantKey });
      const isTenantAdmin = verified.ok && verified.identity.isTenantManager === true;
      adminVisibilityCache.set(user.openId, { isAdmin: isTenantAdmin, at: now });
      if (verified.ok && verified.identity.email !== user.email) {
        store.updateIdentity(user.uuid, {
          email: verified.identity.email,
          name: verified.identity.name,
          tenantKey: verified.identity.tenantKey,
        });
      }
      const email = verified.ok && verified.identity.email ? verified.identity.email : user.email;
      const isCoAdmin = Boolean(user.active && store.isCoAdmin(email));
      return { isTenantAdmin, isCoAdmin, isAdmin: isTenantAdmin || isCoAdmin };
    } catch {
      adminVisibilityCache.set(user.openId, { isAdmin: false, at: now });
      return { isTenantAdmin: false, isCoAdmin: localCoAdmin, isAdmin: localCoAdmin };
    }
  }

  async function verifyLiveAdmin(user, { tenantOnly = false } = {}) {
    if (!feishu.configured) throw new HndHttpError(503, "飞书 OAuth 尚未配置", "feishu_not_configured");
    let verified;
    try {
      verified = await feishu.verifyIdentity({ openId: user.openId, tenantKey: user.tenantKey });
    } catch (error) {
      logWarn("Feishu live admin check failed: " + (error?.message || error));
      throw new HndHttpError(503, "飞书目录校验暂时不可用，请稍后重试", "feishu_unavailable");
    }
    if (!verified.ok) throw new HndHttpError(403, "飞书账号状态无效或不在允许的租户/邮箱域", verified.reason);
    const effectiveEmail = normalizeEmail(verified.identity.email || user.email);
    const isTenantAdmin = verified.identity.isTenantManager === true;
    const isCoAdmin = !isTenantAdmin && Boolean(user.active && store.isCoAdmin(effectiveEmail));
    if (!isTenantAdmin && !isCoAdmin) {
      throw new HndHttpError(403, "仅飞书企业超级管理员或协管可执行此操作", "not_admin");
    }
    if (tenantOnly && !isTenantAdmin) {
      throw new HndHttpError(403, "仅飞书企业超级管理员可增删协管", "not_tenant_admin");
    }
    let updated = user;
    if (verified.identity.email !== user.email || verified.identity.name !== user.name || verified.identity.tenantKey !== user.tenantKey) {
      updated = store.updateIdentity(user.uuid, {
        email: verified.identity.email,
        name: verified.identity.name,
        tenantKey: verified.identity.tenantKey,
      }) || user;
    }
    // Cache only Feishu tenant-admin visibility; co-admin is checked live
    // against the store so revocation takes effect on the next request.
    adminVisibilityCache.set(user.openId, { isAdmin: isTenantAdmin, at: Date.now() });
    return { user: updated, identity: verified.identity, isTenantAdmin, isCoAdmin };
  }

  async function requireAdmin(req, { tenantOnly = false } = {}) {
    const session = getSession(req);
    if (!session) return { ok: false, response: errorJson(401, "请先使用飞书登录", "login_required") };
    try {
      const live = await verifyLiveAdmin(session.user, { tenantOnly });
      return { ok: true, user: live.user, session, isTenantAdmin: live.isTenantAdmin, isCoAdmin: live.isCoAdmin };
    } catch (error) {
      if (error instanceof HndHttpError) return { ok: false, response: errorJson(error.status, error.message, error.code) };
      logError("Admin auth failed: " + (error?.message || error));
      return { ok: false, response: errorJson(500, "管理员校验失败") };
    }
  }

  async function requireTenantAdmin(req) {
    return requireAdmin(req, { tenantOnly: true });
  }

  async function authenticateFeishuAccessToken(token) {
    const cacheKey = createHash("sha256").update(token).digest("hex");
    const cached = feishuTokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      if (!cached.uuid) return null;
      const user = store.findUser(cached.uuid);
      return user && user.active ? user : null;
    }
    try {
      const login = await feishu.verifyLogin(token);
      if (!login.ok) {
        feishuTokenCache.set(cacheKey, { uuid: null, expiresAt: Date.now() + 15_000 });
        return null;
      }
      const activated = store.activateOnLogin(login.identity);
      if (!activated.ok) {
        feishuTokenCache.set(cacheKey, { uuid: null, expiresAt: Date.now() + 15_000 });
        return null;
      }
      if (login.identity.isTenantManager) {
        adminVisibilityCache.set(login.identity.openId, { isAdmin: true, at: Date.now() });
      }
      feishuTokenCache.set(cacheKey, { uuid: activated.user.uuid, expiresAt: Date.now() + FEISHU_TOKEN_CACHE_MS });
      return activated.user;
    } catch (error) {
      logWarn("Feishu token authentication failed: " + (error?.message || error));
      feishuTokenCache.set(cacheKey, { uuid: null, expiresAt: Date.now() + 15_000 });
      return null;
    }
  }

  async function authenticateRequest(req) {
    const session = getSession(req);
    if (session) return { ok: true, user: session.user, via: "session" };
    const presented = extractRequestApiKey(req);
    if (!presented) {
      return {
        ok: false,
        response: errorJson(401, "缺少凭据：请使用个人 API Key（Authorization: Bearer <UUID> 或 x-api-key）或飞书 OAuth 登录", "invalid_api_key"),
      };
    }
    if (isValidUuid(presented)) {
      const user = store.findUser(presented);
      if (user && user.active) return { ok: true, user, via: "api_key" };
      return { ok: false, response: errorJson(401, "API Key 无效或账号已停用", "invalid_api_key") };
    }
    if (presented.startsWith("u-")) {
      const user = await authenticateFeishuAccessToken(presented);
      if (user) return { ok: true, user, via: "feishu_oauth" };
      return { ok: false, response: errorJson(401, "飞书 OAuth 令牌无效或账号未获邀请", "invalid_feishu_token") };
    }
    return { ok: false, response: errorJson(401, "无效的凭据", "invalid_api_key") };
  }

  function buildUserRegistry(userStorage) {
    return {
      getAll: () => [],
      registerProvider: () => {},
      unregisterProvider: () => {},
      getApiKeyWithCredentialForProvider: (provider, sessionId, options) =>
        userStorage.keys.getWithCredential(provider, sessionId, options),
      resolver: (credentialModel, sessionId) => async ({ lastChance, error, signal, previousKey, serviceTier } = {}) => {
        const baseOpts = { modelId: credentialModel.id, baseUrl: credentialModel.baseUrl, serviceTier, signal };
        if (error !== undefined && lastChance && typeof userStorage.limits?.rotate === "function") {
          const rotation = await userStorage.limits.rotate(credentialModel.provider, sessionId, { ...baseOpts, error, apiKey: previousKey });
          if (!rotation?.rotated) return undefined;
          return userStorage.keys.getWithCredential(credentialModel.provider, sessionId, baseOpts);
        }
        return userStorage.keys.getWithCredential(credentialModel.provider, sessionId, error !== undefined ? { ...baseOpts, forceRefresh: true } : baseOpts);
      },
    };
  }

  async function closeUserBridge(uuid) {
    const key = String(uuid || "").toLowerCase();
    const entry = bridgeCache.get(key);
    if (!entry) return;
    bridgeCache.delete(key);
    try { await entry.bridge.close(); } catch {}
    try { entry.storage.close(); } catch {}
  }

  function ownBindingUsable(user) {
    if (!user || !user.google || !user.google.email) return false;
    try {
      return existsSync(userCredentialDbPath(dataDir, user.uuid));
    } catch {
      return false;
    }
  }

  /**
   * Which Google binding serves this user: their own, or the configured public account.
   * Unbound users fall back to the public account; users with their own usable binding keep it.
   */
  function resolveUpstream(user) {
    return resolveUpstreamBinding(user, { ownBindingUsable, users: store.listUsers(), config: publicAccount });
  }

  function userCanCallModel(user) {
    return resolveUpstream(user).kind !== "none";
  }

  function googleDescriptorFor(user) {
    return describeGoogleForUser(user, resolveUpstream(user), publicAccount);
  }

  async function getUserBridge(user) {
    if (!workerExists || !sharedWorker) throw new HndHttpError(503, "模型 worker 不可用", "worker_missing");
    if (!user || !user.active) throw new HndHttpError(403, "账号未启用", "account_inactive");
    const route = resolveUpstream(user);
    if (route.kind === "none") {
      if (user.google && user.google.email) {
        throw new HndHttpError(403, "Google 授权资料不存在，请重新绑定 Google 账号", "google_binding_missing");
      }
      throw new HndHttpError(403, "请先在个人中心绑定 Google 账号", "google_binding_required");
    }
    // Public-account users share the owner's bridge and credential storage (one AuthStorage
    // per credential DB), so token refresh and any per-account state stay serialized there.
    const owner = route.owner;
    const cachedEntry = bridgeCache.get(owner.uuid);
    if (cachedEntry) {
      cachedEntry.lastUsed = Date.now();
      return cachedEntry.bridge;
    }
    const dbPath = userCredentialDbPath(dataDir, owner.uuid);
    if (!existsSync(dbPath)) {
      throw new HndHttpError(403, "Google 授权资料不存在，请重新绑定 Google 账号", "google_binding_missing");
    }
    const userStorage = await AuthStorage.create(dbPath, {});
    try {
      await chmod(dbPath, 0o600).catch(() => {});
      await userStorage.credentials.reload();
      const rows = userStorage.credentials.list(GEMINI_REMOTE_PROVIDER)
        .filter((row) => !row.disabledCause && row.credential?.type === "oauth");
      if (!rows.length) {
        userStorage.close();
        throw new HndHttpError(403, "Google 授权已失效，请重新绑定 Google 账号", "google_binding_expired");
      }
      const registry = buildUserRegistry(userStorage);
      const bridge = createRemoteGeminiRemote({
        config: {
          discovery: "offline",
          geminiRemote: {
            enabled: true,
            binary: workerBin,
            proxy: googleProxy,
            clientId: googleClientId,
            clientSecret: googleClientSecret,
            disableCardFollowUp: true,
            continueSession: true,
            autoAcceptTos: true,
          },
        },
        storage: userStorage,
        registry,
        resolveModel,
        worker: sharedWorker,
      });
      const entry = { bridge, storage: userStorage, lastUsed: Date.now() };
      bridgeCache.set(owner.uuid, entry);
      if (bridgeCache.size > maxBridgeCache) {
        const candidates = [...bridgeCache.entries()]
          .filter(([id]) => id !== owner.uuid)
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
        while (bridgeCache.size > maxBridgeCache && candidates.length) {
          const [id, old] = candidates.shift();
          bridgeCache.delete(id);
          try { await old.bridge.close(); } catch {}
          try { old.storage.close(); } catch {}
        }
      }
      return bridge;
    } catch (error) {
      if (!(error instanceof HndHttpError)) {
        try { userStorage.close(); } catch {}
      }
      throw error;
    }
  }

  async function completeGoogleBindingForUser(user, oauth, code) {
    const deviceId = normalizeDeviceId("", `zlite-hnd-browser:${user.uuid}`);
    let imported;
    try {
      imported = await sharedWorker.exchange({
        code,
        codeVerifier: oauth.verifier,
        redirectUri: oauth.redirectUri,
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        deviceId,
        proxy: googleProxy,
        autoAcceptTos: true,
      }, { signal: AbortSignal.timeout(60_000) });
    } catch (error) {
      throw new Error("Google 授权交换失败：" + (error?.message || error));
    }
    if (!imported?.accessToken && !imported?.refreshToken) throw new Error("Google 未返回可用授权凭证。");
    const googleUser = await fetchGoogleUserInfo(imported.accessToken);
    const identity = verifyGoogleIdentity(user, googleUser, imported);
    await closeUserBridge(user.uuid);
    await persistUserGoogleCredential({
      dataDir,
      user,
      imported,
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      googleSub: identity.sub,
      googleEmail: identity.email,
    });
    store.setGoogle(user.uuid, {
      sub: identity.sub,
      email: identity.email,
      boundAt: new Date().toISOString(),
    });
    logInfo("Google binding completed for user " + user.email);
    return identity;
  }

  function browserStatusFor(user) {
    if (!activeBrowser) return { active: false, busy: false };
    if (activeBrowser.userId !== user.uuid) return { active: false, busy: true };
    return {
      active: true,
      viewerUrl: activeBrowser.viewerUrl,
      expiresAt: activeBrowser.expiresAt,
      stage: activeBrowser.stage,
      lastError: activeBrowser.lastError,
    };
  }

  async function stopBrowser(reason = "stopped") {
    const current = activeBrowser;
    if (!current) return;
    activeBrowser = null;
    clearTimeout(current.timer);
    try { current.oauth.close(); } catch {}
    try { await launcher.stop({ sessionId: current.sessionId }); } catch (error) {
      logWarn("Cloud browser stop failed (" + reason + "): " + (error?.message || error));
    }
  }

  async function startBrowserForUser(user) {
    if (!googleConfigured) throw new HndHttpError(503, "Google OAuth 客户端尚未配置，请联系管理员", "google_oauth_not_configured");
    if (!workerExists || !sharedWorker) throw new HndHttpError(503, "模型 worker 不可用", "worker_missing");
    if (activeBrowser) {
      if (activeBrowser.userId === user.uuid) await stopBrowser("restart");
      else throw new HndHttpError(409, "云端浏览器正被其他用户使用，请稍后再试", "browser_busy");
    }
    let oauth;
    try {
      oauth = await createGoogleOAuthSession({
        user,
        clientId: googleClientId,
        clientSecret: googleClientSecret,
        timeoutMs: browserTtlMs + 60_000,
      });
    } catch (error) {
      throw new HndHttpError(500, "无法创建 Google 授权会话：" + (error?.message || error), "oauth_session_error");
    }
    const sessionId = randomBytes(16).toString("hex");
    const sessionToken = randomBytes(32).toString("base64url");
    const viewerUrl = `${normalizedBrowserOrigin}/#token=${encodeURIComponent(sessionToken)}`;
    try {
      await launcher.start({ sessionId, port: browserPort, url: oauth.authUrl, token: sessionToken });
    } catch (error) {
      oauth.close();
      logWarn("Cloud browser start failed: " + (error?.message || error));
      throw new HndHttpError(502, "启动云端浏览器失败：" + (error?.message || error), "browser_start_failed");
    }
    const session = {
      sessionId,
      userId: user.uuid,
      userEmail: user.email,
      startedAt: Date.now(),
      expiresAt: Date.now() + browserTtlMs,
      viewerUrl,
      oauth,
      stage: "awaiting_google",
      lastError: null,
      timer: null,
    };
    activeBrowser = session;
    session.timer = setTimeout(() => { void stopBrowser("expired"); }, browserTtlMs);
    session.timer.unref?.();
    oauth.setCodeHandler(async (code, res) => {
      if (activeBrowser !== session) {
        writeHtmlResponse(res, 409, "会话已结束", "<p>云端浏览器会话已结束，请返回 AI 服务中心重试。</p>");
        return;
      }
      session.stage = "verifying";
      try {
        await completeGoogleBindingForUser(user, oauth, code);
        session.stage = "bound";
        writeHtmlResponse(res, 200, "Google 授权成功", "<p>已完成 Google 账号绑定，正在关闭云端浏览器。</p><p>请返回 AI 服务中心查看。</p>");
        setTimeout(() => { if (activeBrowser === session) void stopBrowser("bound"); }, 1200).unref?.();
      } catch (error) {
        const message = error?.message || String(error);
        logWarn("Google binding failed for " + user.email + ": " + message);
        session.lastError = message;
        session.stage = "error";
        writeHtmlResponse(res, 400, "Google 授权失败", `<p>${escapeHtml(message)}</p><p>请返回 AI 服务中心重新开始绑定。</p>`);
        setTimeout(() => { if (activeBrowser === session) void stopBrowser("bind_failed"); }, 5000).unref?.();
      }
    });
    return {
      active: true,
      viewerUrl,
      expiresAt: session.expiresAt,
      stage: session.stage,
    };
  }

  async function revokeUserAccount(target) {
    if (activeBrowser && activeBrowser.userId === target.uuid) await stopBrowser("revoked");
    await closeUserBridge(target.uuid);
    await removeUserGoogleCredential(dataDir, target.uuid);
    store.revokeUser({ uuid: target.uuid });
    adminVisibilityCache.delete(target.openId);
    for (const [cacheKey, cached] of feishuTokenCache.entries()) {
      if (cached.uuid === target.uuid) feishuTokenCache.delete(cacheKey);
    }
  }

  function publicAccountAvailable() {
    const owner = findPublicAccountOwner(store.listUsers(), publicAccount);
    return Boolean(owner && ownBindingUsable(owner));
  }

  function adminOverviewPayload() {
    const overview = billing.getAdminOverview();
    const keyByUuid = new Map((overview.keys || []).map((key) => [key.uuid, key]));
    const users = store.listUsers().map((user) => {
      const key = keyByUuid.get(user.uuid);
      return {
        uuid: user.uuid,
        email: user.email,
        name: user.name,
        active: Boolean(user.active),
        invited: Boolean(user.invited),
        isTenantAdmin: Boolean(user.isTenantAdmin),
        isCoAdmin: Boolean(user.active && store.isCoAdmin(user.email)),
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        googleBound: Boolean(user.google),
        googleEmail: user.google?.email || null,
        upstream: resolveUpstream(user).kind,
        balanceNano: key?.balanceNano ?? 0,
        balanceCny: key?.balanceCny ?? "0.00",
        spentCny: key?.spentCny ?? "0.00",
        requestCount: key?.requestCount ?? 0,
      };
    });
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      config: {
        feishuConfigured: feishu.configured,
        googleConfigured,
        workerExists: Boolean(workerExists),
        publicUrl: normalizedPublicUrl,
        endpoint: normalizedPublicUrl + "/v1",
        publicAccount: {
          enabled: publicAccount.enabled,
          label: publicAccount.label,
          available: publicAccountAvailable(),
        },
      },
      users,
      invites: store.listInvites(),
      coAdmins: store.listCoAdmins().map((item) => {
        const member = store.findUserByEmail(item.email);
        return {
          email: item.email,
          addedBy: item.addedBy || "",
          addedAt: item.addedAt || "",
          name: member?.name || "",
          active: Boolean(member && member.active),
          isTenantAdmin: Boolean(member && member.isTenantAdmin),
        };
      }),
      billing: {
        totalRechargedCny: overview.totalRechargedCny,
        totalSpentCny: overview.totalSpentCny,
        totalBalanceCny: overview.totalBalanceCny,
        keyCount: overview.keyCount,
        eventCount: overview.eventCount,
        recentRecharges: overview.recentRecharges,
        recentUsages: overview.recentUsages,
      },
      concurrency: limiter?.getStats?.() || null,
      browser: {
        active: Boolean(activeBrowser),
        ownerEmail: activeBrowser?.userEmail || null,
        stage: activeBrowser?.stage || null,
        expiresAt: activeBrowser?.expiresAt || null,
      },
    };
  }

  async function handleAdminRecharge(adminUser, body) {
    const targetUuid = typeof body.targetUuid === "string" ? body.targetUuid.trim() : "";
    const email = normalizeEmail(body.email || body.targetEmail || "");
    let target = null;
    if (targetUuid) {
      if (!isValidUuid(targetUuid)) return errorJson(400, "目标 UUID 格式无效", "invalid_uuid");
      target = store.findUser(targetUuid);
    } else if (email) {
      target = store.findUserByEmail(email);
    } else {
      return errorJson(400, "请指定用户邮箱或目标 UUID", "missing_target");
    }
    if (!target) return errorJson(404, "未找到对应用户", "user_not_found");
    const amountNano = parseCnyToNano(body.amountCny, { allowNegative: true });
    if (!amountNano) return errorJson(400, "记账额度必须是非 0 的有效数字", "invalid_amount");
    try {
      const result = await billing.recharge({
        targetUuid: target.uuid,
        amountNano,
        note: typeof body.note === "string" ? body.note : "",
        by: "feishu:" + adminUser.email,
      });
      return jsonResponse({ ok: true, result });
    } catch (error) {
      return errorJson(400, String(error?.message || error), "recharge_failed");
    }
  }

  async function handleAuthRoute(req, url, method) {
    if (method === "GET" && url.pathname === "/auth/feishu/login") {
      if (!feishu.configured) {
        return htmlResponse(503, "飞书 OAuth 尚未配置", "<p>管理员尚未配置 FEISHU_APP_ID 与 FEISHU_APP_SECRET，请配置后重启服务。</p>");
      }
      const state = randomBytes(24).toString("base64url");
      pendingFeishu.set(state, { createdAt: Date.now() });
      const authUrl = feishu.createAuthorizeUrl(state);
      const headers = new Headers();
      headers.set("location", authUrl);
      headers.set("cache-control", "no-store");
      headers.append("set-cookie", makeCookie("zlite_hnd_feishu_state", state, {
        maxAge: Math.floor(FEISHU_STATE_TTL_MS / 1000),
        path: "/auth/feishu",
        secure: secureCookies,
      }));
      return new Response(null, { status: 302, headers });
    }

    if (method === "GET" && url.pathname === "/auth/feishu/callback") {
      if (!feishu.configured) {
        return htmlResponse(503, "飞书 OAuth 尚未配置", "<p>管理员尚未配置 FEISHU_APP_ID 与 FEISHU_APP_SECRET。</p>");
      }
      const state = url.searchParams.get("state") || "";
      const code = url.searchParams.get("code") || "";
      const errorParam = url.searchParams.get("error") || "";
      const cookies = parseCookies(req);
      const cookieState = cookies.zlite_hnd_feishu_state || "";
      const pending = state ? pendingFeishu.get(state) : null;
      if (state) pendingFeishu.delete(state);
      const clearState = makeCookie("zlite_hnd_feishu_state", "", {
        maxAge: 0,
        path: "/auth/feishu",
        secure: secureCookies,
      });
      const fail = (status, title, message) => {
        const res = htmlResponse(status, title, `<p>${escapeHtml(message)}</p>`);
        res.headers.append("set-cookie", clearState);
        return res;
      };
      if (errorParam) return fail(400, "飞书登录未完成", `飞书返回错误：${errorParam}`);
      if (!state || !cookieState || state !== cookieState || !pending || Date.now() - pending.createdAt > FEISHU_STATE_TTL_MS) {
        return fail(400, "登录状态无效", "请返回首页重新发起飞书登录。");
      }
      if (!code) return fail(400, "缺少授权码", "请返回首页重新发起飞书登录。");
      try {
        const token = await feishu.exchangeCode({
          code,
          redirectUri: feishu.redirectUri,
        });
        const login = await feishu.verifyLogin(token.accessToken);
        if (!login.ok) {
          const messages = {
            enterprise_email_not_allowed: "该飞书账号没有可用的 @kw92.edu.kg 企业邮箱，无法登录。",
            directory_status_inactive: "该飞书账号未激活或已冻结/离职，无法登录。",
            wrong_tenant: "该飞书账号不属于允许的租户。",
            tenant_key_missing: "无法确认飞书租户，请联系管理员检查应用配置。",
            open_id_mismatch: "飞书账号标识不一致，登录已拒绝。",
          };
          return fail(403, "无法登录", messages[login.reason] || `飞书身份校验未通过（${login.reason || "denied"}）。`);
        }
        const activated = store.activateOnLogin(login.identity);
        if (!activated.ok) {
          if (activated.reason === "not_invited") {
            return fail(403, "尚未被邀请", `当前账号 ${login.identity.email} 尚未被管理员邀请，请联系管理员。`);
          }
          if (activated.reason === "revoked") {
            return fail(403, "账号已停用", "当前账号已被管理员停用，请联系管理员。");
          }
          return fail(403, "登录被拒绝", "当前账号无法登录。");
        }
        adminVisibilityCache.set(login.identity.openId, {
          isAdmin: login.identity.isTenantManager === true,
          at: Date.now(),
        });
        const sid = createSession(activated.user);
        const headers = new Headers();
        headers.set("location", "/");
        headers.set("cache-control", "no-store");
        headers.append("set-cookie", makeCookie("zlite_hnd_sid", sid, {
          maxAge: Math.floor(SESSION_TTL_MS / 1000),
          path: "/",
          secure: secureCookies,
        }));
        headers.append("set-cookie", clearState);
        return new Response(null, { status: 302, headers });
      } catch (error) {
        logWarn("Feishu login callback failed: " + (error?.message || error));
        return fail(502, "飞书登录失败", "飞书 OAuth 校验失败，请稍后重试或联系管理员。");
      }
    }

    if ((method === "POST" || method === "GET") && (url.pathname === "/auth/logout" || url.pathname === "/auth/feishu/logout")) {
      logoutSession(req);
      const headers = new Headers();
      headers.set("location", "/");
      headers.set("cache-control", "no-store");
      headers.append("set-cookie", makeCookie("zlite_hnd_sid", "", {
        maxAge: 0,
        path: "/",
        secure: secureCookies,
      }));
      return new Response(method === "GET" ? null : JSON.stringify({ ok: true }), {
        status: method === "GET" ? 302 : 200,
        headers: method === "GET" ? headers : jsonHeaders({ "set-cookie": makeCookie("zlite_hnd_sid", "", { maxAge: 0, path: "/", secure: secureCookies }) }),
      });
    }

    return null;
  }

  async function handleApi(req, url, method) {
    if (method === "GET" && url.pathname === "/api/hnd/status") {
      return jsonResponse({
        ok: true,
        feishuConfigured: feishu.configured,
        googleConfigured,
        workerExists: Boolean(workerExists),
        endpoint: normalizedPublicUrl + "/v1",
        browserOrigin: normalizedBrowserOrigin,
        loginUrl: "/auth/feishu/login",
      });
    }

    if (method === "GET" && url.pathname === "/api/hnd/me") {
      const session = getSession(req);
      let user = session ? session.user : null;
      if (!user && extractRequestApiKey(req)) {
        const auth = await authenticateRequest(req);
        if (auth.ok) user = auth.user;
      }
      if (!user) return errorJson(401, "请先使用飞书登录", "login_required");
      const role = await getAdminRoleForDisplay(user);
      const balance = billing.getPublicBalance(user.uuid);
      const pricing = billing.getPricingInfo();
      return jsonResponse({
        ok: true,
        endpoint: normalizedPublicUrl + "/v1",
        user: {
          uuid: user.uuid,
          email: user.email,
          name: user.name,
          isAdmin: role.isAdmin,
          isTenantAdmin: role.isTenantAdmin,
          isCoAdmin: role.isCoAdmin,
          apiKey: user.uuid,
          google: googleDescriptorFor(user),
        },
        balance: publicBalanceSubset(balance),
        pricing: publicPricingSubset(pricing),
        browser: browserStatusFor(user),
        config: {
          feishuConfigured: feishu.configured,
          googleConfigured,
          workerExists: Boolean(workerExists),
        },
      });
    }

    if (method === "GET" && url.pathname === "/api/hnd/browser/status") {
      const session = getSession(req);
      if (!session) return errorJson(401, "请先使用飞书登录", "login_required");
      return jsonResponse({ ok: true, browser: browserStatusFor(session.user) });
    }

    if (method === "POST" && url.pathname === "/api/hnd/browser/start") {
      const session = getSession(req);
      if (!session) return errorJson(401, "请先使用飞书登录", "login_required");
      try {
        const browser = await startBrowserForUser(session.user);
        return jsonResponse({ ok: true, browser });
      } catch (error) {
        if (error instanceof HndHttpError) return errorJson(error.status, error.message, error.code);
        logError("Browser start failed: " + (error?.message || error));
        return errorJson(500, "启动云端浏览器失败");
      }
    }

    if (method === "POST" && url.pathname === "/api/hnd/browser/stop") {
      const session = getSession(req);
      if (!session) return errorJson(401, "请先使用飞书登录", "login_required");
      if (activeBrowser && activeBrowser.userId === session.user.uuid) await stopBrowser("user_stop");
      return jsonResponse({ ok: true, browser: browserStatusFor(session.user) });
    }

    if (method === "GET" && url.pathname === "/api/hnd/admin/overview") {
      const auth = await requireAdmin(req);
      if (!auth.ok) return auth.response;
      return jsonResponse(adminOverviewPayload());
    }

    if (method === "POST" && url.pathname === "/api/hnd/admin/invite") {
      const auth = await requireAdmin(req);
      if (!auth.ok) return auth.response;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const email = normalizeEmail(parsed.body.email);
      if (!email || !feishu.isAllowedEmail(email)) {
        return errorJson(400, `邮箱必须是 @${feishu.emailDomain} 域内的飞书企业邮箱`, "invalid_email");
      }
      const invited = store.invite(email, {
        invitedBy: auth.user.email,
        note: typeof parsed.body.note === "string" ? parsed.body.note : "",
      });
      return jsonResponse({ ok: true, invite: invited.invite, alreadyActive: Boolean(invited.alreadyActive) });
    }

    if (method === "POST" && url.pathname === "/api/hnd/admin/revoke") {
      const auth = await requireAdmin(req);
      if (!auth.ok) return auth.response;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const email = normalizeEmail(parsed.body.email);
      const targetUuid = typeof parsed.body.uuid === "string" ? parsed.body.uuid.trim() : "";
      let target = null;
      if (targetUuid) {
        if (!isValidUuid(targetUuid)) return errorJson(400, "目标 UUID 格式无效", "invalid_uuid");
        target = store.findUser(targetUuid);
      } else if (email) {
        target = store.findUserByEmail(email);
      } else {
        return errorJson(400, "请指定用户邮箱或 UUID", "missing_target");
      }
      if (!target) return errorJson(404, "未找到对应用户", "user_not_found");
      if (normalizeEmail(target.email) === normalizeEmail(auth.user.email)) {
        return errorJson(400, "不能移除当前管理员账号", "cannot_revoke_self");
      }
      if (!auth.isTenantAdmin && store.isCoAdmin(target.email)) {
        return errorJson(403, "协管不能停用其他协管", "coadmin_cannot_manage_coadmin");
      }
      if (!auth.isTenantAdmin && target.isTenantAdmin) {
        return errorJson(403, "协管不能停用飞书管理员", "coadmin_cannot_manage_admin");
      }
      await revokeUserAccount(target);
      return jsonResponse({ ok: true, revoked: { uuid: target.uuid, email: target.email } });
    }

    if (method === "POST" && url.pathname === "/api/hnd/admin/recharge") {
      const auth = await requireAdmin(req);
      if (!auth.ok) return auth.response;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.response;
      return handleAdminRecharge(auth.user, parsed.body);
    }

    if (method === "POST" && url.pathname === "/api/hnd/admin/co-admins/add") {
      const auth = await requireTenantAdmin(req);
      if (!auth.ok) return auth.response;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const email = normalizeEmail(parsed.body.email);
      if (!email || !feishu.isAllowedEmail(email)) {
        return errorJson(400, `邮箱必须是 @${feishu.emailDomain} 域内的飞书企业邮箱`, "invalid_email");
      }
      if (email === normalizeEmail(auth.user.email)) {
        return errorJson(400, "当前账号已是管理员，无需设为协管", "already_admin");
      }
      const existing = store.findUserByEmail(email);
      if (existing && existing.isTenantAdmin) {
        return errorJson(400, "飞书企业超级管理员无需设为协管", "already_admin");
      }
      if (existing && !existing.active) {
        return errorJson(400, "该账号已停用，请先重新邀请或恢复后再设为协管", "target_inactive");
      }
      let invited = false;
      if (!existing) {
        const pending = store.listInvites().some((item) => normalizeEmail(item.email) === email && item.status === "pending");
        if (!pending) {
          store.invite(email, { invitedBy: auth.user.email, note: "设为协管" });
          invited = true;
        }
      }
      const added = store.addCoAdmin(email, { addedBy: auth.user.email });
      return jsonResponse({ ok: true, coAdmin: added.coAdmin, already: Boolean(added.already), invited: invited || !existing });
    }

    if (method === "POST" && url.pathname === "/api/hnd/admin/co-admins/remove") {
      const auth = await requireTenantAdmin(req);
      if (!auth.ok) return auth.response;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const email = normalizeEmail(parsed.body.email);
      if (!email) return errorJson(400, "请指定协管邮箱", "missing_email");
      const removed = store.removeCoAdmin(email);
      if (!removed.ok) return errorJson(404, "未找到该协管", "coadmin_not_found");
      return jsonResponse({ ok: true, removed: { email } });
    }

    if (method === "POST" && url.pathname === "/api/hnd/admin/browser-stop") {
      const auth = await requireAdmin(req);
      if (!auth.ok) return auth.response;
      await stopBrowser("admin_stop");
      return jsonResponse({ ok: true });
    }

    if (url.pathname.startsWith("/api/hnd/")) {
      return errorJson(404, "Not found");
    }
    return null;
  }

  function renderPage() {
    const html = renderHndHtml();
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  }

  function statusPayload() {
    return {
      mode: "hnd",
      feishuConfigured: feishu.configured,
      googleConfigured,
      workerExists: Boolean(workerExists),
      browser: {
        active: Boolean(activeBrowser),
        stage: activeBrowser?.stage || null,
      },
    };
  }

  async function close() {
    await stopBrowser("shutdown");
    for (const [id, entry] of [...bridgeCache.entries()]) {
      bridgeCache.delete(id);
      try { await entry.bridge.close(); } catch {}
      try { entry.storage.close(); } catch {}
    }
    if (oauthRegistered) {
      try { unregisterOAuthProvider(GEMINI_REMOTE_PROVIDER); } catch {}
      oauthRegistered = false;
    }
    if (sharedWorker) {
      try { await sharedWorker.close(); } catch {}
    }
  }

  return {
    configured: () => feishu.configured && googleConfigured && Boolean(workerExists),
    isConfigured: () => feishu.configured && googleConfigured && Boolean(workerExists),
    statusPayload,
    renderPage,
    handleAuthRoute,
    handleApi,
    authenticateRequest,
    requireAdmin,
    requireTenantAdmin,
    handleAdminRecharge,
    adminOverviewPayload,
    getUserBridge,
    resolveUpstream,
    userCanCallModel,
    close,
  };
}
