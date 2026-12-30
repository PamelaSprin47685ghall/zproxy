import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readPublicAccountConfig,
  findPublicAccountOwner,
  resolveUpstreamBinding,
  describeGoogleForUser,
  DEFAULT_PUBLIC_ACCOUNT,
  DEFAULT_PUBLIC_ACCOUNT_LABEL,
} from "../lib/hnd-public-account.mjs";

const admin = { uuid: "3de45695-07fb-4023-bf4f-ca599898d396", email: "admin@example.test", active: true, isTenantAdmin: true, google: { email: "public@example.test" } };
const bound = { uuid: "5ed5a03c-f3fd-4b9e-8197-205d97e9dded", email: "b@example.test", active: true, google: { email: "own@example.test" } };
const unbound = { uuid: "11111111-2222-4333-8444-555555555555", email: "u@example.test", active: true, google: null };
const usable = new Set([admin.uuid, bound.uuid]);
const ownBindingUsable = (u) => Boolean(u?.google?.email) && usable.has(u.uuid);

test("defaults: admin Google account and label, enabled", () => {
  const c = readPublicAccountConfig({});
  assert.equal(c.enabled, true);
  assert.equal(c.account, DEFAULT_PUBLIC_ACCOUNT);
  assert.equal(c.account, "kunweiz.260903@gmail.com");
  assert.equal(c.label, "公共账号限时内测");
  assert.equal(DEFAULT_PUBLIC_ACCOUNT_LABEL, "公共账号限时内测");
});

test("settings override account, label, and can disable", () => {
  const c = readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT: "Other@Example.Test", ZLITE_HND_PUBLIC_ACCOUNT_LABEL: "别的标签" });
  assert.equal(c.account, "other@example.test");
  assert.equal(c.label, "别的标签");
  assert.equal(readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT_ENABLED: "0" }).enabled, false);
  assert.equal(readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT: "off" }).enabled, false);
});

test("unbound user routes to public account; bound user keeps own", () => {
  const users = [admin, bound, unbound];
  const config = readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT: "public@example.test" });
  const r1 = resolveUpstreamBinding(unbound, { ownBindingUsable, users, config });
  assert.equal(r1.kind, "public");
  assert.equal(r1.owner.uuid, admin.uuid);
  const r2 = resolveUpstreamBinding(bound, { ownBindingUsable, users, config });
  assert.equal(r2.kind, "own");
  assert.equal(r2.owner.uuid, bound.uuid);
  const r3 = resolveUpstreamBinding(admin, { ownBindingUsable, users, config });
  assert.equal(r3.kind, "own");
});

test("disabled fallback leaves unbound user without upstream", () => {
  const config = readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT_ENABLED: "false" });
  assert.equal(resolveUpstreamBinding(unbound, { ownBindingUsable, users: [admin, unbound], config }).kind, "none");
});

test("owner can be selected by user UUID; inactive owner is ignored", () => {
  const config = readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT: admin.uuid });
  assert.equal(findPublicAccountOwner([admin, bound], config).uuid, admin.uuid);
  assert.equal(findPublicAccountOwner([{ ...admin, active: false }], config), null);
});

test("user whose binding record exists but credential DB is missing falls back to public", () => {
  const broken = { ...bound, uuid: "99999999-2222-4333-8444-555555555555" };
  const config = readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT: "public@example.test" });
  const r = resolveUpstreamBinding(broken, { ownBindingUsable, users: [admin, broken], config });
  assert.equal(r.kind, "public");
});

test("descriptor never exposes the public account identity", () => {
  const users = [admin, bound, unbound];
  const config = readPublicAccountConfig({ ZLITE_HND_PUBLIC_ACCOUNT: "public@example.test" });
  const pub = describeGoogleForUser(unbound, resolveUpstreamBinding(unbound, { ownBindingUsable, users, config }), config);
  assert.deepEqual(pub, { bound: false, email: null, public: true, label: "公共账号限时内测", canBindOwn: true });
  assert.ok(!JSON.stringify(pub).includes("public@example.test"));
  assert.ok(!JSON.stringify(pub).includes(admin.uuid));
  const own = describeGoogleForUser(bound, resolveUpstreamBinding(bound, { ownBindingUsable, users, config }), config);
  assert.equal(own.bound, true);
  assert.equal(own.email, "own@example.test");
  assert.equal(own.public, false);
});
