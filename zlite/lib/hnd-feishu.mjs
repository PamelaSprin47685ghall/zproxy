import { createHash, randomBytes } from "node:crypto";

export class FeishuError extends Error {
  constructor(message, { code = null, status = 0, reason = "" } = {}) {
    super(message);
    this.name = "FeishuError";
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}

function cleanBase(value, fallback) {
  return String(value || fallback).replace(/\/+$/, "");
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function parseJsonOrThrow(raw, status, label) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new FeishuError(`${label} returned non-JSON (HTTP ${status})`, { status });
  }
  return data;
}

function tokenFromResponse(data) {
  const topCode = data?.code;
  const isOk = topCode === undefined || topCode === null || Number(topCode) === 0;
  if (!isOk) {
    throw new FeishuError(
      firstString(data?.error_description, data?.msg, data?.message, `Feishu API error ${topCode}`),
      { code: Number(topCode), reason: firstString(data?.error, "") },
    );
  }
  const body = data?.data && typeof data.data === "object" && !data?.access_token ? data.data : data;
  const accessToken = firstString(body?.access_token, data?.access_token);
  const expiresIn = Number(body?.expires_in ?? body?.expire ?? data?.expires_in ?? data?.expire ?? 7200);
  return { accessToken, expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200, data };
}

export function createFeishuClient({
  appId = "",
  appSecret = "",
  redirectUri = "",
  emailDomain = "kw92.edu.kg",
  tenantKey = "",
  apiBase = "https://open.feishu.cn",
  authBase = "https://accounts.feishu.cn",
  scopes = "",
} = {}) {
  const api = cleanBase(apiBase, "https://open.feishu.cn");
  const auth = cleanBase(authBase, "https://accounts.feishu.cn");
  const allowedDomain = String(emailDomain || "kw92.edu.kg").trim().toLowerCase().replace(/^@/, "");
  const expectedTenantKey = String(tenantKey || "").trim();

  let cachedTenantToken = null;
  let tenantTokenInFlight = null;
  let cachedTenantKey = expectedTenantKey;

  const configured = Boolean(appId && appSecret);

  function isAllowedEmail(email) {
    const normalized = String(email ?? "").trim().toLowerCase();
    const at = normalized.lastIndexOf("@");
    if (at <= 0 || at !== normalized.length - allowedDomain.length - 1) return false;
    if (!normalized.endsWith("@" + allowedDomain)) return false;
    return /^[a-z0-9._%+\-]+$/.test(normalized.slice(0, at));
  }

  async function fetchJson(url, options = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Feishu request timed out")), timeoutMs);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const text = await response.text();
      const data = parseJsonOrThrow(text, response.status, "Feishu API");
      return { response, data };
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestTenantToken() {
    if (!configured) throw new FeishuError("Feishu OAuth is not configured.", { reason: "not_configured" });
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: appId,
      client_secret: appSecret,
    });
    let firstError = null;
    try {
      const { response, data } = await fetchJson(`${auth}/oauth/v3/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      if (response.ok) {
        const parsed = tokenFromResponse(data);
        if (parsed.accessToken) return parsed;
      }
      firstError = new FeishuError("Feishu tenant token request failed", { status: response.status });
    } catch (error) {
      firstError = error;
    }

    // Compatibility fallback for older custom apps that only expose the internal endpoint.
    try {
      const { response, data } = await fetchJson(`${api}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      });
      if (!response.ok) throw new FeishuError("Feishu internal tenant token failed", { status: response.status });
      if (data?.code !== undefined && Number(data.code) !== 0) {
        throw new FeishuError(firstString(data.msg, `Feishu API error ${data.code}`), { code: Number(data.code) });
      }
      const accessToken = firstString(data?.tenant_access_token);
      if (!accessToken) throw new FeishuError("Feishu tenant token missing from response.");
      const expire = Number(data?.expire ?? 7200);
      return { accessToken, expiresIn: Number.isFinite(expire) && expire > 0 ? expire : 7200, data };
    } catch (fallbackError) {
      throw firstError || fallbackError;
    }
  }

  async function getTenantAccessToken({ force = false } = {}) {
    if (!configured) throw new FeishuError("Feishu OAuth is not configured.", { reason: "not_configured" });
    const now = Date.now();
    if (!force && cachedTenantToken && cachedTenantToken.expiresAt > now + 60_000) {
      return cachedTenantToken.token;
    }
    if (!force && tenantTokenInFlight) return tenantTokenInFlight;
    const pending = (async () => {
      const parsed = await requestTenantToken();
      cachedTenantToken = {
        token: parsed.accessToken,
        expiresAt: now + parsed.expiresIn * 1000,
      };
      return parsed.accessToken;
    })();
    tenantTokenInFlight = pending;
    try {
      return await pending;
    } finally {
      if (tenantTokenInFlight === pending) tenantTokenInFlight = null;
    }
  }

  async function resolveExpectedTenantKey() {
    if (expectedTenantKey) return expectedTenantKey;
    if (cachedTenantKey) return cachedTenantKey;
    try {
      const token = await getTenantAccessToken();
      const { response, data } = await fetchJson(`${api}/open-apis/tenant/v2/tenant/query`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok || (data?.code !== undefined && Number(data.code) !== 0)) return "";
      const key = firstString(data?.data?.tenant?.tenant_key, data?.tenant?.tenant_key);
      if (key) cachedTenantKey = key;
      return cachedTenantKey;
    } catch {
      return "";
    }
  }

  async function getUserInfo(accessToken) {
    if (!accessToken) throw new FeishuError("Missing Feishu user access token.");
    const { response, data } = await fetchJson(`${api}/open-apis/authen/v1/user_info`, {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) throw new FeishuError(`Feishu user_info HTTP ${response.status}`, { status: response.status });
    if (data?.code !== undefined && Number(data.code) !== 0) {
      throw new FeishuError(firstString(data.msg, `Feishu API error ${data.code}`), { code: Number(data.code) });
    }
    return data?.data && typeof data.data === "object" ? data.data : data;
  }

  async function getDirectoryUser(openId) {
    if (!openId) throw new FeishuError("Missing Feishu open_id.");
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const token = await getTenantAccessToken({ force: attempt > 0 });
        const { response, data } = await fetchJson(
          `${api}/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`,
          { method: "GET", headers: { authorization: `Bearer ${token}` } },
        );
        if (!response.ok) throw new FeishuError(`Feishu directory HTTP ${response.status}`, { status: response.status });
        if (data?.code !== undefined && Number(data.code) !== 0) {
          const code = Number(data.code);
          lastError = new FeishuError(firstString(data.msg, `Feishu API error ${code}`), { code });
          if (attempt === 0 && [99991661, 99991663, 99991664, 99991668].includes(code)) continue;
          throw lastError;
        }
        const user = data?.data?.user;
        if (!user || typeof user !== "object") throw new FeishuError("Feishu directory response missing user.");
        return user;
      } catch (error) {
        lastError = error;
        if (attempt === 1) throw error;
      }
    }
    throw lastError || new FeishuError("Feishu directory lookup failed.");
  }

  function directoryStatusActive(user) {
    const status = user?.status && typeof user.status === "object" ? user.status : {};
    return status.is_activated === true
      && status.is_frozen !== true
      && status.is_resigned !== true
      && status.is_exited !== true
      && status.is_unjoin !== true;
  }

  async function verifyIdentity({ openId, tenantKey: presentedTenantKey = "", fallbackEnterpriseEmail = "" } = {}) {
    if (!configured) throw new FeishuError("Feishu OAuth is not configured.", { reason: "not_configured" });
    if (!openId) return { ok: false, reason: "missing_open_id" };
    const directoryUser = await getDirectoryUser(openId);
    if (String(directoryUser.open_id || "") !== String(openId)) {
      return { ok: false, reason: "open_id_mismatch" };
    }
    if (!directoryStatusActive(directoryUser)) {
      return { ok: false, reason: "directory_status_inactive" };
    }
    const email = firstString(directoryUser.enterprise_email, fallbackEnterpriseEmail).toLowerCase();
    if (!email || !isAllowedEmail(email)) {
      return { ok: false, reason: "enterprise_email_not_allowed" };
    }
    const actualTenantKey = firstString(presentedTenantKey, directoryUser.tenant_key, "");
    const expected = await resolveExpectedTenantKey();
    if (expected && actualTenantKey && actualTenantKey !== expected) {
      return { ok: false, reason: "wrong_tenant" };
    }
    if (expected && !actualTenantKey) {
      return { ok: false, reason: "tenant_key_missing" };
    }
    return {
      ok: true,
      identity: {
        openId: String(openId),
        email,
        name: firstString(directoryUser.name, email),
        tenantKey: actualTenantKey || expected || "",
        isTenantManager: directoryUser.is_tenant_manager === true,
      },
    };
  }

  async function verifyLogin(accessToken) {
    if (!configured) throw new FeishuError("Feishu OAuth is not configured.", { reason: "not_configured" });
    const userInfo = await getUserInfo(accessToken);
    const openId = firstString(userInfo.open_id, userInfo.openid, userInfo.sub);
    if (!openId) throw new FeishuError("Feishu user_info did not return open_id.");
    const tenantKey = firstString(userInfo.tenant_key);
    if (expectedTenantKey && tenantKey && tenantKey !== expectedTenantKey) {
      return { ok: false, reason: "wrong_tenant", userInfo };
    }
    const verified = await verifyIdentity({
      openId,
      tenantKey,
      fallbackEnterpriseEmail: firstString(userInfo.enterprise_email),
    });
    if (!verified.ok) return { ok: false, reason: verified.reason, userInfo };
    return {
      ok: true,
      identity: {
        ...verified.identity,
        name: firstString(verified.identity.name, userInfo.name, userInfo.en_name, verified.identity.email),
      },
      userInfo,
    };
  }

  function buildAuthorizeUrl(state) {
    if (!configured) throw new FeishuError("Feishu OAuth is not configured.", { reason: "not_configured" });
    if (!redirectUri) throw new FeishuError("Feishu redirectUri is missing.");
    const params = new URLSearchParams({
      client_id: appId,
      response_type: "code",
      redirect_uri: redirectUri,
      state,
    });
    if (scopes) params.set("scope", scopes);
    return `${auth}/open-apis/authen/v1/authorize?${params.toString()}`;
  }

  async function exchangeCode({ code, redirectUri: callbackRedirectUri }) {
    if (!configured) throw new FeishuError("Feishu OAuth is not configured.", { reason: "not_configured" });
    if (!code) throw new FeishuError("Missing Feishu authorization code.");
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: appId,
      client_secret: appSecret,
      code,
      redirect_uri: callbackRedirectUri || redirectUri,
    });
    const { response, data } = await fetchJson(`${auth}/oauth/v3/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    if (!response.ok) {
      throw new FeishuError(
        firstString(data?.error_description, data?.msg, `Feishu token HTTP ${response.status}`),
        { code: data?.code != null ? Number(data.code) : null, status: response.status, reason: firstString(data?.error) },
      );
    }
    const parsed = tokenFromResponse(data);
    if (!parsed.accessToken) throw new FeishuError("Feishu token response missing access_token.");
    return {
      accessToken: parsed.accessToken,
      refreshToken: firstString(parsed.data?.refresh_token, parsed.data?.data?.refresh_token),
      expiresIn: parsed.expiresIn,
    };
  }

  return {
    configured,
    emailDomain: allowedDomain,
    redirectUri,
    isAllowedEmail,
    createAuthorizeUrl: buildAuthorizeUrl,
    exchangeCode,
    getUserInfo,
    getDirectoryUser,
    verifyIdentity,
    verifyLogin,
    getTenantAccessToken,
  };
}

export function createFeishuPkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  return { verifier, challenge, state };
}
