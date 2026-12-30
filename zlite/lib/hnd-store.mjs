import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

function nowIso() {
  return new Date().toISOString();
}

function cloneUser(user) {
  if (!user) return null;
  return {
    ...user,
    google: user.google && typeof user.google === "object" ? { ...user.google } : null,
  };
}

export function createHndStore({ dataDir }) {
  if (!dataDir) throw new Error("HND dataDir is required.");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { chmodSync(dataDir, 0o700); } catch {}

  const file = join(dataDir, "users.json");
  let data = { version: 1, users: {}, byOpenId: {}, byEmail: {}, invites: {}, coAdmins: {} };
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      throw new Error("HND user store has unsupported format.");
    }
    data = {
      version: 1,
      users: parsed.users && typeof parsed.users === "object" ? parsed.users : {},
      byOpenId: {},
      byEmail: {},
      invites: parsed.invites && typeof parsed.invites === "object" ? parsed.invites : {},
      coAdmins: parsed.coAdmins && typeof parsed.coAdmins === "object" ? parsed.coAdmins : {},
    };
  }

  function rebuildIndexes() {
    const byOpenId = {};
    const byEmail = {};
    for (const user of Object.values(data.users)) {
      if (!user || typeof user !== "object" || !user.uuid) continue;
      if (user.openId) byOpenId[String(user.openId)] = user.uuid;
      if (user.email) byEmail[normalizeEmail(user.email)] = user.uuid;
    }
    data.byOpenId = byOpenId;
    data.byEmail = byEmail;
  }

  function save() {
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch {}
  }

  rebuildIndexes();

  function findUser(uuid) {
    const key = String(uuid ?? "").trim().toLowerCase();
    return key ? cloneUser(data.users[key]) : null;
  }

  function findUserByEmail(email) {
    const key = normalizeEmail(email);
    const id = key ? data.byEmail[key] : "";
    return id ? cloneUser(data.users[id]) : null;
  }

  function findUserByOpenId(openId) {
    const id = String(openId ?? "").trim() ? data.byOpenId[String(openId).trim()] : "";
    return id ? cloneUser(data.users[id]) : null;
  }

  function listUsers() {
    return Object.values(data.users)
      .map(cloneUser)
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }

  function listInvites() {
    return Object.values(data.invites)
      .map((item) => ({ ...item }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  }

  function listCoAdmins() {
    return Object.values(data.coAdmins)
      .map((item) => ({ ...item }))
      .sort((a, b) => String(b.addedAt || "").localeCompare(String(a.addedAt || "")));
  }

  function isCoAdmin(email) {
    const key = normalizeEmail(email);
    return Boolean(key && data.coAdmins[key]);
  }

  function addCoAdmin(email, { addedBy = "" } = {}) {
    const normalized = normalizeEmail(email);
    if (!normalized) throw new Error("邮箱不能为空");
    const existing = data.coAdmins[normalized];
    if (existing) return { ok: true, already: true, coAdmin: { ...existing } };
    const entry = { email: normalized, addedBy: String(addedBy || ""), addedAt: nowIso() };
    data.coAdmins[normalized] = entry;
    save();
    return { ok: true, already: false, coAdmin: { ...entry } };
  }

  function removeCoAdmin(email) {
    const normalized = normalizeEmail(email);
    if (!normalized || !data.coAdmins[normalized]) return { ok: false, reason: "not_found" };
    delete data.coAdmins[normalized];
    save();
    return { ok: true };
  }

  function invite(email, { invitedBy = "", note = "" } = {}) {
    const normalized = normalizeEmail(email);
    if (!normalized) throw new Error("邮箱不能为空");
    const existing = findUserByEmail(normalized);
    if (existing && existing.active) {
      return { ok: true, alreadyActive: true, invite: { email: normalized, status: "already_active" } };
    }
    const entry = {
      email: normalized,
      status: "pending",
      invitedBy: String(invitedBy || ""),
      note: String(note || "").trim().slice(0, 200),
      createdAt: nowIso(),
      acceptedAt: null,
    };
    data.invites[normalized] = entry;
    save();
    return { ok: true, alreadyActive: false, invite: { ...entry } };
  }

  function activateOnLogin(identity) {
    const email = normalizeEmail(identity?.email);
    const openId = String(identity?.openId || "").trim();
    if (!email || !openId) return { ok: false, reason: "invalid_identity" };

    const isAdmin = identity.isTenantAdmin === true || identity.isTenantManager === true;
    const pending = data.invites[email] && data.invites[email].status === "pending";
    const existingId = data.byOpenId[openId] || data.byEmail[email] || "";
    let user = existingId ? data.users[existingId] : null;

    if (!isAdmin) {
      const allowedExisting = Boolean(user && user.active && user.invited === true);
      if (!allowedExisting && !pending) {
        return { ok: false, reason: user ? (user.active ? "not_invited" : "revoked") : "not_invited" };
      }
    }

    const ts = nowIso();
    if (!user) {
      const uuid = randomUUID().toLowerCase();
      user = {
        uuid,
        openId,
        email,
        name: String(identity.name || email),
        tenantKey: String(identity.tenantKey || ""),
        active: true,
        invited: isAdmin ? false : true,
        isTenantAdmin: isAdmin,
        createdAt: ts,
        lastLoginAt: ts,
        google: null,
      };
      data.users[uuid] = user;
    } else {
      user.openId = openId;
      user.email = email;
      if (identity.name) user.name = String(identity.name);
      if (identity.tenantKey) user.tenantKey = String(identity.tenantKey);
      user.lastLoginAt = ts;
      user.isTenantAdmin = isAdmin;
      if (isAdmin || pending) {
        user.active = true;
        if (pending) user.invited = true;
      }
    }

    if (pending) {
      data.invites[email] = { ...data.invites[email], status: "accepted", acceptedAt: ts };
    }
    rebuildIndexes();
    save();
    return { ok: true, user: cloneUser(user), isAdmin };
  }

  function updateIdentity(uuid, patch = {}) {
    const key = String(uuid ?? "").trim().toLowerCase();
    const user = key ? data.users[key] : null;
    if (!user) return null;
    if (patch.email) user.email = normalizeEmail(patch.email);
    if (patch.name) user.name = String(patch.name);
    if (patch.tenantKey) user.tenantKey = String(patch.tenantKey);
    rebuildIndexes();
    save();
    return cloneUser(user);
  }

  function setGoogle(uuid, google) {
    const key = String(uuid ?? "").trim().toLowerCase();
    const user = key ? data.users[key] : null;
    if (!user) return null;
    user.google = {
      sub: String(google.sub || ""),
      email: normalizeEmail(google.email),
      boundAt: google.boundAt || nowIso(),
    };
    save();
    return cloneUser(user);
  }

  function clearGoogle(uuid) {
    const key = String(uuid ?? "").trim().toLowerCase();
    const user = key ? data.users[key] : null;
    if (!user) return null;
    user.google = null;
    save();
    return cloneUser(user);
  }

  function revokeUser({ uuid = "", email = "" } = {}) {
    let user = null;
    if (uuid) {
      user = data.users[String(uuid).trim().toLowerCase()] || null;
    } else if (email) {
      const id = data.byEmail[normalizeEmail(email)];
      user = id ? data.users[id] : null;
    }
    if (!user) return { ok: false, reason: "not_found" };
    user.active = false;
    user.revokedAt = nowIso();
    user.google = null;
    const coAdminKey = normalizeEmail(user.email);
    if (coAdminKey && data.coAdmins[coAdminKey]) delete data.coAdmins[coAdminKey];
    const em = normalizeEmail(user.email);
    if (em && data.invites[em]) {
      data.invites[em] = { ...data.invites[em], status: "revoked", revokedAt: nowIso() };
    }
    rebuildIndexes();
    save();
    return { ok: true, user: cloneUser(user) };
  }

  return {
    file,
    findUser,
    findUserByEmail,
    findUserByOpenId,
    listUsers,
    listInvites,
    listCoAdmins,
    isCoAdmin,
    addCoAdmin,
    removeCoAdmin,
    invite,
    activateOnLogin,
    updateIdentity,
    setGoogle,
    clearGoogle,
    revokeUser,
    save,
  };
}
