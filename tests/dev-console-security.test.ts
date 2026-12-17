import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { WebSocket } from "ws";
import type { RequestHandler } from "express";
import { attachWebSocket } from "../server/ws/index.js";
import { sql } from "drizzle-orm";
import { createApp } from "../server/app.js";
import { hashPassword } from "../server/auth.js";
import { invalidateRestrictions } from "../server/capabilities.js";
import { invalidateModules, setModule } from "../server/modules.js";
import { invalidateOrgSecurity, ipAllowed, normalizeCidr, saveOrgSecurity, DEFAULT_SECURITY } from "../server/org-security.js";
import { invalidateSessionPolicy } from "../server/session-policy.js";
import { createTestApp, login, DEV_PASSWORD, type TestContext } from "./helpers.js";

/**
 * The operator console's security controls (track C). Every rule here is the
 * SERVER's: a control that only changed the screen would fail these.
 *
 *   • `?orgId=` targeting — a developer configures a hospital's session
 *     policy / SSO / SCIM tokens / ADT token / retention on its behalf; the
 *     module is measured against the TARGET; the audit row lands in the
 *     target's trail naming the operator; a director naming another
 *     organization gets 404; a clinician gets 403.
 *   • sign everyone in ONE organization out.
 *   • password policy on every path a person chooses a password, and maximum
 *     age at sign-in.
 *   • MFA scope (privileged roles / everyone) through the existing gate.
 *   • network allow-list at sign-in and on authenticated requests.
 *   • capability removal blocks the route — and can never grant.
 *   • apply a module to every hospital; audit search; platform notice.
 */

let ctx: TestContext;
let ispn: number;
let platform: number;
let otherOrg: number;

const STRONG = "Correct-Horse-9-Battery";

beforeEach(async () => {
  ctx = await createTestApp();
  invalidateModules();
  invalidateSessionPolicy();
  invalidateOrgSecurity();
  invalidateRestrictions();
  ispn = ctx.seedResult.orgId;
  platform = ctx.seedResult.platformOrgId;
  // A second hospital with its own director, for the cross-tenant cases.
  const org = await ctx.storage.createOrganization({
    name: "Second Hospital", code: "SECOND", city: null, state: null, timezone: "America/New_York",
    assignmentTimeoutMin: 15, roundRobinShiftTypes: ["day", "night"], rotationMode: "lowest_census", rotationIndex: 0,
  } as never);
  otherOrg = org.id;
  await ctx.storage.createUser({
    organizationId: org.id, username: "boss", role: "director", displayName: "Dr. Other Boss",
    passwordHash: await hashPassword(DEV_PASSWORD), credential: null, twoFactorEnabled: false,
  } as never);
  // seed() creates no staff account (the demo nurse is added at server start).
  await ctx.storage.createUser({
    organizationId: ispn, username: "nurse", role: "staff", displayName: "Riley Morgan",
    passwordHash: await hashPassword(DEV_PASSWORD), credential: "RN", twoFactorEnabled: false,
  } as never);
});

afterEach(async () => {
  await ctx.handle.close();
});

const dev = async () => (await login(ctx.app, { orgCode: "DOCTURN", username: "dev" })).agent;
const as = async (username: string, orgCode = "ISPN") => {
  const { agent, res } = await login(ctx.app, { orgCode, username });
  expect(res.status).toBe(200);
  return agent;
};
const on = async (orgId: number, id: string, enabled = true) => {
  await setModule(orgId, id, enabled);
  invalidateModules();
};
const auditOf = async (orgId: number, action: string) =>
  (await ctx.storage.listAuditLogs(orgId, 500)).filter((r) => r.action === action);
const devId = async () => (await ctx.storage.getUserByUsername(platform, "dev"))!.id;

describe("?orgId= targeting — the operator configures a hospital's sign-in controls", () => {
  it("session policy: target module decides, audit lands in the target's trail naming the operator", async () => {
    const d = await dev();
    // Module off for the hospital → 404, whatever the platform org has.
    const off = await d.get(`/api/dev/org/session-policy?orgId=${ispn}`);
    expect(off.status).toBe(404);
    expect(off.body).toEqual({ error: "module_disabled", module: "enterprise.sessionPolicy" });
    await on(ispn, "enterprise.sessionPolicy");
    const put = await d.put(`/api/dev/org/session-policy?orgId=${ispn}`).send({ idleMinutes: 10, maxConcurrent: 2, absoluteHours: 12 });
    expect(put.status).toBe(200);
    expect(put.body.orgId).toBe(ispn);
    expect(put.body.policy).toEqual({ idleMinutes: 10, maxConcurrent: 2, absoluteHours: 12 });
    // The hospital's own director reads what the operator set.
    const director = await as("director");
    const mine = await director.get("/api/org/session-policy");
    expect(mine.body.policy).toEqual({ idleMinutes: 10, maxConcurrent: 2, absoluteHours: 12 });
    // Audited in the TARGET organization, by the operator; nothing in the platform org.
    const rows = await auditOf(ispn, "org.session_policy_set");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).toBe(await devId());
    expect(rows[0]!.details).toMatchObject({ byOperator: true });
    expect(await auditOf(platform, "org.session_policy_set")).toHaveLength(0);
    // The platform org's own policy is untouched.
    expect(await ctx.storage.getOrgSessionPolicy(platform)).toBeFalsy();
    // Clearing works the same way.
    expect((await d.delete(`/api/dev/org/session-policy?orgId=${ispn}`)).status).toBe(200);
    expect(await auditOf(ispn, "org.session_policy_cleared")).toHaveLength(1);
  });

  it("a director naming another organization gets 404 on every targeted route; a clinician 403", async () => {
    for (const id of ["enterprise.sessionPolicy", "enterprise.sso", "enterprise.scim", "ehr.adtFeed"]) {
      await on(ispn, id);
      await on(otherOrg, id);
    }
    const boss = await as("boss", "SECOND");
    const calls: Array<[string, string, unknown?]> = [
      ["get", "/api/org/session-policy"], ["put", "/api/org/session-policy", { idleMinutes: 5 }], ["delete", "/api/org/session-policy"],
      ["get", "/api/dev/org/session-policy"],
      ["get", "/api/org/sso"], ["delete", "/api/org/sso"], ["post", "/api/org/sso/test"],
      ["put", "/api/org/sso", { issuer: "https://idp.example.com", clientId: "abc", clientSecret: "s3cret-value" }],
      ["get", "/api/org/scim-tokens"], ["post", "/api/org/scim-tokens", { label: "x" }], ["delete", "/api/org/scim-tokens/1"],
      ["get", "/api/ehr/adt/token"], ["post", "/api/ehr/adt/token"], ["delete", "/api/ehr/adt/token"],
      ["patch", "/api/settings/org", { key: "messageRetentionDays", value: 30 }],
      ["get", "/api/org/security"], ["put", "/api/org/security", { ipAllowList: [] }],
      ["get", "/api/permissions"], ["put", "/api/permissions/restrictions", { capability: "broadcast.send", role: "er_director", removed: true }],
      ["get", "/api/compliance/status"],
    ];
    for (const [method, path, body] of calls) {
      const res = await (boss as unknown as Record<string, (p: string) => supertest.Test>)[method]!(`${path}?orgId=${ispn}`).send(body as object);
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    // Nothing was written to the other hospital.
    expect(await ctx.storage.getOrgSessionPolicy(ispn)).toBeFalsy();
    expect(await ctx.storage.listScimTokens(ispn)).toHaveLength(0);
    expect(await ctx.storage.getOrgSetting(ispn, "capabilityRestrictions")).toBeFalsy();
    // Their OWN id is fine.
    expect((await boss.get(`/api/org/session-policy?orgId=${otherOrg}`)).status).toBe(200);
    // A clinician is refused by role before anything else.
    const doc = await as("chen");
    for (const path of ["/api/org/session-policy", "/api/dev/org/session-policy", "/api/org/sso", "/api/org/scim-tokens", "/api/ehr/adt/token", "/api/org/security"]) {
      expect([path, (await doc.get(`${path}?orgId=${ispn}`)).status]).toEqual([path, 403]);
    }
    expect((await doc.post(`/api/dev/organizations/${ispn}/sessions/revoke-all`)).status).toBe(403);
    expect((await doc.get(`/api/dev/audit?orgId=${ispn}`)).status).toBe(403);
    expect((await doc.post("/api/dev/broadcasts").send({ message: "x" })).status).toBe(403);
    expect((await doc.post("/api/dev/modules-all").send({ id: "broadcasts", enabled: false })).status).toBe(403);
  });

  it("SCIM tokens: created once for the hospital, listed, revoked — audited there", async () => {
    const d = await dev();
    expect((await d.get(`/api/dev/org/scim-tokens?orgId=${ispn}`)).status).toBe(404);
    await on(ispn, "enterprise.scim");
    const made = await d.post(`/api/dev/org/scim-tokens?orgId=${ispn}`).send({ label: "Okta" });
    expect(made.status).toBe(201);
    expect(typeof made.body.token).toBe("string");
    const list = await d.get(`/api/dev/org/scim-tokens?orgId=${ispn}`);
    expect(list.body.orgId).toBe(ispn);
    expect(list.body.tokens).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(made.body.token);
    // It is the HOSPITAL's token: nothing was created for the platform org.
    expect(await ctx.storage.listScimTokens(platform)).toHaveLength(0);
    expect((await ctx.storage.listScimTokens(ispn))[0]!.organizationId).toBe(ispn);
    const gone = await d.delete(`/api/dev/org/scim-tokens/${made.body.id}?orgId=${ispn}`);
    expect(gone.status).toBe(200);
    // Another hospital's id is not revocable through the wrong org.
    expect((await d.delete(`/api/dev/org/scim-tokens/${made.body.id}?orgId=${otherOrg}`)).status).toBe(404);
    expect((await auditOf(ispn, "scim.token_create"))[0]!.userId).toBe(await devId());
    expect(await auditOf(ispn, "scim.token_revoke")).toHaveLength(1);
  });

  it("SSO, the ADT token and retention follow the same rule", async () => {
    const d = await dev();
    expect((await d.get(`/api/dev/org/sso?orgId=${ispn}`)).status).toBe(404);
    await on(ispn, "enterprise.sso");
    const sso = await d.get(`/api/dev/org/sso?orgId=${ispn}`);
    expect(sso.status).toBe(200);
    expect(sso.body.orgId).toBe(ispn);
    expect(sso.body.configured).toBe(false);
    // "Test" with nothing configured says so (and reaches no network).
    expect((await d.post(`/api/dev/org/sso/test?orgId=${ispn}`)).status).toBe(404);

    expect((await d.get(`/api/dev/ehr/adt-token?orgId=${ispn}`)).status).toBe(404);
    await on(ispn, "ehr.adtFeed");
    const tok = await d.post(`/api/dev/ehr/adt-token?orgId=${ispn}`);
    expect(tok.status).toBe(201);
    expect(typeof tok.body.token).toBe("string");
    const state = await d.get(`/api/dev/ehr/adt-token?orgId=${ispn}`);
    expect(state.body).toMatchObject({ orgId: ispn, connected: true });
    expect((await auditOf(ispn, "ehr.adt_token_issue"))[0]!.userId).toBe(await devId());
    expect((await d.delete(`/api/dev/ehr/adt-token?orgId=${ispn}`)).status).toBe(204);
    expect((await d.get(`/api/dev/ehr/adt-token?orgId=${ispn}`)).body.connected).toBe(false);

    const ret = await d.patch(`/api/settings/org?orgId=${ispn}`).send({ key: "messageRetentionDays", value: 45 });
    expect(ret.status).toBe(200);
    expect(ret.body.retention.days).toBe(45);
    expect(await ctx.storage.getOrgSetting(ispn, "messageRetentionDays")).toBe(45);
    expect(await ctx.storage.getOrgSetting(platform, "messageRetentionDays")).toBeFalsy();
    const sec = await d.get(`/api/org/security?orgId=${ispn}`);
    expect(sec.body.retention.days).toBe(45);
    // The module rule is the TARGET's: off there → refused.
    await on(ispn, "ops.retention", false);
    const no = await d.patch(`/api/settings/org?orgId=${ispn}`).send({ key: "messageRetentionDays", value: 60 });
    expect(no.status).toBe(404);
    expect(no.body.module).toBe("ops.retention");
    expect(await ctx.storage.getOrgSetting(ispn, "messageRetentionDays")).toBe(45);
    // An unknown organization is 404, not a crash.
    expect((await d.get("/api/org/security?orgId=999999")).status).toBe(404);
  });

  it("the operator reads a hospital's compliance status; a director cannot read another's", async () => {
    const d = await dev();
    const res = await d.get(`/api/compliance/status?orgId=${ispn}`);
    expect(res.status).toBe(200);
    expect(await auditOf(ispn, "dev.compliance_status_read")).toHaveLength(1);
  });
});

describe("sign everyone in one organization out", () => {
  it("ends that organization's sessions and nobody else's", async () => {
    const director = await as("director");
    const doc = await as("chen");
    const boss = await as("boss", "SECOND");
    const d = await dev();
    const res = await d.post(`/api/dev/organizations/${ispn}/sessions/revoke-all`);
    expect(res.status).toBe(200);
    expect(res.body.accounts).toBeGreaterThan(2);
    expect((await director.get("/api/patients")).status).toBe(401);
    expect((await doc.get("/api/patients")).status).toBe(401);
    // Another hospital and the operator carry on.
    expect((await boss.get("/api/patients")).status).toBe(200);
    expect((await d.get("/api/dev/users")).status).toBe(200);
    // People can sign in again straight away.
    expect((await login(ctx.app, { username: "director" })).res.status).toBe(200);
    const rows = await auditOf(ispn, "dev.org_sessions_revoke_all");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.riskLevel).toBe("high");
    expect((await d.post("/api/dev/organizations/999999/sessions/revoke-all")).status).toBe(404);
    // A director cannot use the operator's route on their own organization either.
    const again = await as("director");
    expect((await again.post(`/api/dev/organizations/${ispn}/sessions/revoke-all`)).status).toBe(403);
  });

  it("the operator's own session survives signing out the platform organization", async () => {
    const d = await dev();
    expect((await d.post(`/api/dev/organizations/${platform}/sessions/revoke-all`)).status).toBe(200);
    expect((await d.get("/api/dev/users")).status).toBe(200);
  });
});

describe("password policy", () => {
  it("defaults to today's behaviour and validates its bounds", async () => {
    const d = await dev();
    const got = await d.get(`/api/org/security?orgId=${ispn}`);
    expect(got.status).toBe(200);
    expect(got.body.password).toEqual(DEFAULT_SECURITY.password);
    expect(got.body.mfa.value).toBe("off");
    expect(got.body.ipAllowList).toEqual([]);
    for (const bad of [
      { minLength: 7, requireMixed: false, maxAgeDays: 0, history: 0 }, // never weaker than 8
      { minLength: 65, requireMixed: false, maxAgeDays: 0, history: 0 },
      { minLength: 12, requireMixed: false, maxAgeDays: -1, history: 0 },
      { minLength: 12, requireMixed: false, maxAgeDays: 0, history: 11 },
      { minLength: 12, requireMixed: "yes", maxAgeDays: 0, history: 0 },
      { minLength: 12 },
    ]) {
      expect((await d.put(`/api/org/security?orgId=${ispn}`).send({ password: bad })).status).toBe(400);
    }
    // A stored row below the floor can never be read as a weaker policy.
    await ctx.storage.setOrgSetting(ispn, "security", { password: { minLength: 3, requireMixed: false, maxAgeDays: 0, history: 0 } }, null);
    invalidateOrgSecurity();
    expect((await d.get(`/api/org/security?orgId=${ispn}`)).body.password.minLength).toBe(8);
  });

  it("is enforced on a password change: length, character classes, reuse", async () => {
    const d = await dev();
    const set = await d.put(`/api/org/security?orgId=${ispn}`).send({ password: { minLength: 12, requireMixed: true, maxAgeDays: 0, history: 2 } });
    expect(set.status).toBe(200);
    expect((await auditOf(ispn, "org.security_set"))[0]!.details).toMatchObject({ changed: ["password"], byOperator: true });
    const doc = await as("chen");
    const change = (currentPassword: string, newPassword: string) => doc.patch("/api/account/password").send({ currentPassword, newPassword });
    const short = await change(DEV_PASSWORD, "Short-1a");
    expect(short.status).toBe(400);
    expect(short.body).toMatchObject({ error: "weak_password", reason: "too_short" });
    const flat = await change(DEV_PASSWORD, "alllowercaseletters");
    expect(flat.body).toMatchObject({ error: "weak_password", reason: "needs_mixed" });
    // Still the old password: nothing was changed by a refused attempt.
    expect((await change(DEV_PASSWORD, STRONG)).status).toBe(200);
    const second = "Another-Strong-Pass-22";
    expect((await change(STRONG, second)).status).toBe(200);
    // The last two are remembered: the original demo one is forbidden anyway,
    // STRONG is in the history.
    const reused = await change(second, STRONG);
    expect(reused.status).toBe(400);
    expect(reused.body).toMatchObject({ error: "weak_password", reason: "reused" });
    // Only hashes are remembered.
    const hist = await ctx.handle.db.execute(sql`SELECT password_hash FROM password_history`);
    expect(hist.rows.length).toBe(2);
    expect(JSON.stringify(hist.rows)).not.toContain(STRONG);
    // Another hospital is not affected by this hospital's policy.
    const boss = await as("boss", "SECOND");
    expect((await boss.patch("/api/account/password").send({ currentPassword: DEV_PASSWORD, newPassword: "plain-enough" })).status).toBe(200);
  });

  it("is enforced on self-registration", async () => {
    const d = await dev();
    await d.put(`/api/org/security?orgId=${ispn}`).send({ password: { minLength: 14, requireMixed: true, maxAgeDays: 0, history: 0 } });
    const anon = supertest(ctx.app);
    const weak = await anon.post("/api/register").send({ orgCode: "ISPN", username: "newdoc", displayName: "New Doc", password: "tenletters" });
    expect(weak.status).toBe(400);
    expect(weak.body).toMatchObject({ error: "weak_password", reason: "too_short" });
    const ok = await anon.post("/api/register").send({ orgCode: "ISPN", username: "newdoc", displayName: "New Doc", password: "Long-Enough-Passw0rd" });
    expect(ok.status).toBe(201);
  });

  it("the director sets their own organization's policy; maximum age forces a change at sign-in", async () => {
    const director = await as("director");
    expect((await director.put("/api/org/security").send({ password: { minLength: 8, requireMixed: false, maxAgeDays: 30, history: 0 } })).status).toBe(200);
    // A fresh password is not expired.
    const fresh = await login(ctx.app, { username: "patel" });
    expect(fresh.res.body.mustChangePassword).toBe(false);
    // Make chen's password 31 days old.
    const chen = (await ctx.storage.getUserByUsername(ispn, "chen"))!;
    await ctx.storage.updateUser(chen.id, { passwordChangedAt: new Date(Date.now() - 31 * 86_400_000) });
    const { agent, res } = await login(ctx.app, { username: "chen" });
    expect(res.status).toBe(200);
    expect(res.body.mustChangePassword).toBe(true);
    // The session is only good for choosing a new password.
    const blocked = await agent.get("/api/patients");
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toBe("password_change_required");
    expect((await agent.patch("/api/account/password").send({ currentPassword: DEV_PASSWORD, newPassword: STRONG })).status).toBe(200);
    expect((await agent.get("/api/patients")).status).toBe(200);
    expect(await auditOf(ispn, "auth.password_expired")).toHaveLength(1);
    // And not flagged again at the next sign-in.
    const again = await login(ctx.app, { username: "chen", password: STRONG });
    expect(again.res.body.mustChangePassword).toBe(false);
  });
});

describe("MFA scope", () => {
  it("off → privileged → everyone, through the existing enrolment gate", async () => {
    const d = await dev();
    // Off (default): nobody is held.
    expect((await (await as("director")).get("/api/patients")).status).toBe(200);
    // A director cannot switch the requirement itself on.
    const director = await as("director");
    const no = await director.put("/api/org/security").send({ mfa: "privileged" });
    expect(no.status).toBe(403);
    expect(no.body.error).toBe("developer_only");
    // The operator switches it on for privileged roles (the existing behaviour).
    const set = await d.put(`/api/org/security?orgId=${ispn}`).send({ mfa: "privileged" });
    expect(set.status).toBe(200);
    expect(set.body.mfa).toMatchObject({ value: "privileged", moduleOn: true });
    const held = await director.get("/api/patients");
    expect(held.status).toBe(403);
    expect(held.body.error).toBe("mfa_enrollment_required");
    const doc = await as("chen");
    expect((await doc.get("/api/patients")).status).toBe(200);
    // Everyone: a clinician is now held too, and sign-in says so.
    expect((await d.put(`/api/org/security?orgId=${ispn}`).send({ mfa: "everyone" })).status).toBe(200);
    invalidateOrgSecurity();
    const docHeld = await doc.get("/api/patients");
    expect(docHeld.status).toBe(403);
    expect(docHeld.body.error).toBe("mfa_enrollment_required");
    const signIn = await login(ctx.app, { username: "patel" });
    expect(signIn.res.body.mfaEnrollmentRequired).toBe(true);
    // They can still reach enrolment.
    expect((await doc.post("/api/mfa/enroll")).status).not.toBe(403);
    // Another hospital is untouched.
    expect((await (await as("boss", "SECOND")).get("/api/patients")).status).toBe(200);
    // Off again releases everyone; the scope is remembered for next time.
    const off = await d.put(`/api/org/security?orgId=${ispn}`).send({ mfa: "off" });
    expect(off.body.mfa).toMatchObject({ value: "off", moduleOn: false, scope: "everyone" });
    invalidateModules();
    expect((await doc.get("/api/patients")).status).toBe(200);
    expect((await director.get("/api/patients")).status).toBe(200);
    expect((await auditOf(ispn, "module.toggle")).length).toBe(2);
  });

  it("a director chooses the scope while the requirement is on", async () => {
    await on(ispn, "security.mfaRequired");
    await saveOrgSecurity(ispn, DEFAULT_SECURITY, null);
    // The director must be enrolled to get past the gate at all.
    const director = (await ctx.storage.getUserByUsername(ispn, "director"))!;
    await ctx.storage.updateUser(director.id, { twoFactorEnabled: false });
    await on(ispn, "security.mfaRequired", false);
    const agent = await as("director");
    await on(ispn, "security.mfaRequired");
    await ctx.storage.updateUser(director.id, { twoFactorEnabled: true });
    const res = await agent.put("/api/org/security").send({ mfa: "everyone" });
    expect(res.status).toBe(200);
    expect(res.body.mfa.value).toBe("everyone");
  });
});

describe("network allow-list", () => {
  it("normalises and matches CIDR blocks, IPv4 and IPv6", () => {
    expect(normalizeCidr("203.0.113.7")).toBe("203.0.113.7/32");
    expect(normalizeCidr(" 10.0.0.0/8 ")).toBe("10.0.0.0/8");
    expect(normalizeCidr("2001:DB8::/32")).toBe("2001:db8::/32");
    for (const bad of ["", "10.0.0.0/33", "10.0.0/8", "0.0.0.0/0", "::/0", "example.com", "10.0.0.1/8/8", "2001:db8::/129", "::ffff:10.0.0.1", 7]) {
      expect([bad, normalizeCidr(bad)]).toEqual([bad, null]);
    }
    expect(ipAllowed("198.51.100.9", [])).toBe(true);
    expect(ipAllowed("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(ipAllowed("11.1.2.3", ["10.0.0.0/8"])).toBe(false);
    expect(ipAllowed("2001:db8:1::5", ["10.0.0.0/8", "2001:db8::/32"])).toBe(true);
    expect(ipAllowed("2001:db9::5", ["2001:db8::/32"])).toBe(false);
    expect(ipAllowed("not-an-ip", ["10.0.0.0/8"])).toBe(false);
  });

  it("refuses sign-in and authenticated requests from outside the list; other organizations are unaffected", async () => {
    // An app that trusts the loopback proxy, so X-Forwarded-For is the client.
    const app = createApp({ sessionSecret: "test-secret", rateLimiting: false, trustProxy: true });
    const from = (ip: string) => {
      const agent = supertest.agent(app);
      return {
        agent,
        get: (p: string) => agent.get(p).set("X-Forwarded-For", ip),
        post: (p: string, body?: object) => agent.post(p).set("X-Forwarded-For", ip).send(body),
        put: (p: string, body?: object) => agent.put(p).set("X-Forwarded-For", ip).send(body),
        login: (username: string, orgCode = "ISPN") =>
          agent.post("/api/login").set("X-Forwarded-For", ip).send({ orgCode, username, password: DEV_PASSWORD }),
      };
    };
    const inside = from("203.0.113.10");
    expect((await inside.login("director")).status).toBe(200);
    // Invalid entries are refused with the entry named.
    const bad = await inside.put("/api/org/security", { ipAllowList: ["203.0.113.0/24", "nonsense"] });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "invalid_cidr", entry: "nonsense" });
    // A list that would shut the director out of their own session is refused.
    const lockout = await inside.put("/api/org/security", { ipAllowList: ["198.51.100.0/24"] });
    expect(lockout.status).toBe(409);
    expect(lockout.body).toEqual({ error: "would_lock_you_out", yourIp: "203.0.113.10" });
    expect((await inside.get("/api/org/security")).body.ipAllowList).toEqual([]);
    // A list that contains their address saves.
    const saved = await inside.put("/api/org/security", { ipAllowList: ["203.0.113.0/24", "2001:db8::/32", "203.0.113.0/24"] });
    expect(saved.status).toBe(200);
    expect(saved.body.ipAllowList).toEqual(["203.0.113.0/24", "2001:db8::/32"]);
    expect(saved.body.yourIpAllowed).toBe(true);
    const audit = (await auditOf(ispn, "org.security_set"))[0]!;
    expect(audit.riskLevel).toBe("high");
    expect(audit.details).toMatchObject({ ipEntries: 2 });
    expect(JSON.stringify(audit.details)).not.toContain("203.0.113");

    // Inside: works (IPv4 and IPv6).
    expect((await inside.get("/api/patients")).status).toBe(200);
    const v6 = from("2001:db8:aa::1");
    expect((await v6.login("chen")).status).toBe(200);
    expect((await v6.get("/api/patients")).status).toBe(200);
    // Outside: a correct password signs nobody in.
    const outside = from("198.51.100.77");
    const refused = await outside.login("patel");
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ error: "network_not_allowed" });
    expect((await outside.get("/api/patients")).status).toBe(401);
    expect(await auditOf(ispn, "auth.login_denied_network")).toHaveLength(1);
    // A wrong password from outside learns nothing about the list.
    const wrong = await outside.agent.post("/api/login").set("X-Forwarded-For", "198.51.100.77").send({ orgCode: "ISPN", username: "patel", password: "wrong-password" });
    expect(wrong.status).toBe(401);
    // A session that moves outside is refused on its next request…
    const moved = await inside.agent.get("/api/patients").set("X-Forwarded-For", "198.51.100.77");
    expect(moved.status).toBe(403);
    expect(moved.body).toEqual({ error: "network_not_allowed" });
    // …but can still sign out.
    expect((await inside.agent.get("/api/user").set("X-Forwarded-For", "198.51.100.77")).status).toBe(200);
    // Another hospital, and the operator, are not restricted by this list.
    expect((await outside.login("boss", "SECOND")).status).toBe(200);
    const op = from("198.51.100.200");
    expect((await op.login("dev", "DOCTURN")).status).toBe(200);
    // The operator may save a list for a hospital from outside it…
    const byOp = await op.put(`/api/org/security?orgId=${ispn}`, { ipAllowList: ["192.0.2.0/24"] });
    expect(byOp.status).toBe(200);
    invalidateOrgSecurity();
    expect((await inside.get("/api/patients")).status).toBe(403);
    // …and is exempt inside the hospital's portal (a borrowed session).
    const target = (await ctx.storage.getUserByUsername(ispn, "director"))!;
    const imp = await op.post("/api/dev/impersonate", { userId: target.id, reason: "Support request (test)" });
    expect(imp.status).toBe(200);
    expect((await op.get("/api/patients")).status).toBe(200);
    await op.post("/api/dev/impersonate/stop");
    // …but not for the operator's OWN organization's list.
    const own = await op.put("/api/org/security", { ipAllowList: ["192.0.2.0/24"] });
    expect(own.status).toBe(409);
    // An empty list lifts the restriction.
    expect((await op.put(`/api/org/security?orgId=${ispn}`, { ipAllowList: [] })).status).toBe(200);
    invalidateOrgSecurity();
    expect((await inside.get("/api/patients")).status).toBe(200);
  });
});

describe("network allow-list — the realtime socket", () => {
  it("refuses the WebSocket upgrade from outside the list and accepts it from inside", async () => {
    const app = createApp({ sessionSecret: "test-secret", rateLimiting: false, trustProxy: true });
    const server = createServer(app);
    const hub = attachWebSocket(server, app.locals.sessionMiddleware as RequestHandler);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await saveOrgSecurity(ispn, { ...DEFAULT_SECURITY, ipAllowList: ["203.0.113.0/24"] }, null);
      const agent = supertest.agent(app);
      const signIn = await agent.post("/api/login").set("X-Forwarded-For", "203.0.113.5").send({ orgCode: "ISPN", username: "chen", password: DEV_PASSWORD });
      expect(signIn.status).toBe(200);
      const raw = signIn.headers["set-cookie"];
      const cookie = String(Array.isArray(raw) ? raw[0] : raw).split(";")[0]!;
      const connect = (ip: string) =>
        new Promise<"open" | "refused">((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie, "X-Forwarded-For": ip } });
          ws.on("message", () => { ws.close(); resolve("open"); });
          ws.on("close", () => resolve("refused"));
          ws.on("error", () => resolve("refused"));
        });
      expect(await connect("203.0.113.5")).toBe("open");
      expect(await connect("198.51.100.5")).toBe("refused");
      // No list → any address.
      await saveOrgSecurity(ispn, DEFAULT_SECURITY, null);
      expect(await connect("198.51.100.5")).toBe("open");
    } finally {
      hub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("role restrictions", () => {
  it("removing a capability blocks the route for that role in that organization only", async () => {
    const d = await dev();
    const erd = await as("er.director");
    const send = () => erd.post("/api/broadcasts").send({ message: "Drill at noon", severity: "info" });
    expect((await send()).status).toBe(201);
    const put = await d.put(`/api/permissions/restrictions?orgId=${ispn}`).send({ capability: "broadcast.send", role: "er_director", removed: true });
    expect(put.status).toBe(200);
    expect(put.body.removed).toEqual(["er_director"]);
    expect(put.body.effective).toEqual(["director", "developer"]);
    invalidateRestrictions();
    const blocked = await send();
    expect(blocked.status).toBe(403);
    expect(blocked.body).toEqual({ error: "capability_removed", capability: "broadcast.send" });
    // The director keeps it; the matrix shows what was taken away.
    const director = await as("director");
    expect((await director.post("/api/broadcasts").send({ message: "Drill at noon", severity: "info" })).status).toBe(201);
    const matrix = await director.get("/api/permissions");
    const cap = matrix.body.capabilities.find((c: { id: string }) => c.id === "broadcast.send");
    expect(cap).toMatchObject({ removed: ["er_director"], effective: ["director", "developer"], removable: ["er_director"] });
    const audit = await auditOf(ispn, "org.capability_removed");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toMatchObject({ capability: "broadcast.send", role: "er_director", byOperator: true });
    // The audit-trail export, in-handler: organization scope blocked, own rows not.
    await director.put("/api/permissions/restrictions").send({ capability: "audit.export", role: "er_director", removed: true });
    invalidateRestrictions();
    expect((await erd.get("/api/audit/export?trail=audit&scope=org")).status).toBe(403);
    expect((await erd.get("/api/audit/export?trail=audit&scope=mine")).status).toBe(200);
    expect((await director.get("/api/audit/export?trail=audit&scope=org")).status).toBe(200);
    // Restoring gives it back.
    await d.put(`/api/permissions/restrictions?orgId=${ispn}`).send({ capability: "broadcast.send", role: "er_director", removed: false });
    invalidateRestrictions();
    expect((await send()).status).toBe(201);
    expect(await auditOf(ispn, "org.capability_restored")).toHaveLength(1);
  });

  it("can never grant, and never removes a locked role", async () => {
    const d = await dev();
    const put = (body: object) => d.put(`/api/permissions/restrictions?orgId=${ispn}`).send(body);
    // Locked: the director and the developer.
    expect((await put({ capability: "broadcast.send", role: "director", removed: true })).status).toBe(400);
    expect((await put({ capability: "broadcast.send", role: "developer", removed: true })).status).toBe(400);
    // A role that does not hold it by default: nothing to remove, nothing to "restore".
    expect((await put({ capability: "broadcast.send", role: "staff", removed: false })).status).toBe(400);
    // Not a restrictable capability.
    expect((await put({ capability: "admission.cancel", role: "director", removed: true })).status).toBe(400);
    expect((await put({ capability: "no.such", role: "staff", removed: true })).status).toBe(404);
    expect((await put({ capability: "broadcast.send", role: "nobody", removed: true })).status).toBe(400);
    // A hand-written stored row cannot widen access or lock out an administrator.
    await ctx.storage.setOrgSetting(ispn, "capabilityRestrictions", { "broadcast.send": ["director", "developer", "staff"], "admission.cancel": ["director"], bogus: ["staff"] }, null);
    invalidateRestrictions();
    const director = await as("director");
    expect((await director.post("/api/broadcasts").send({ message: "Still mine", severity: "info" })).status).toBe(201);
    const staff = await as("nurse");
    expect((await staff.post("/api/broadcasts").send({ message: "x", severity: "info" })).status).toBe(403);
    const matrix = await d.get(`/api/permissions?orgId=${ispn}`);
    for (const c of matrix.body.capabilities as Array<{ roles: string[]; effective: string[]; removed: string[] }>) {
      expect(c.removed).toEqual([]);
      expect(c.effective).toEqual(c.roles);
    }
  });

  it("the other restrictable routes honour it too", async () => {
    const d = await dev();
    const remove = async (capability: string, role: string) => {
      expect((await d.put(`/api/permissions/restrictions?orgId=${ispn}`).send({ capability, role, removed: true })).status).toBe(200);
    };
    await remove("codes.activate", "staff");
    await remove("patient.discharge", "hospitalist");
    await remove("reports.export", "hospitalist");
    await remove("patient.purge", "er_director");
    await remove("compliance.evidence", "er_director");
    await remove("staff.add", "er_director");
    invalidateRestrictions();
    const gone = { error: "capability_removed" };
    expect((await (await as("nurse")).post("/api/codes/activate").send({})).body).toMatchObject(gone);
    const doc = await as("chen");
    expect((await doc.post("/api/patients/1/discharge")).body).toMatchObject(gone);
    expect((await doc.post("/api/patients/1/undo-discharge")).body).toMatchObject(gone);
    expect((await doc.post("/api/reporting/export").send({})).body).toMatchObject(gone);
    // Running a report on screen is a different capability and still works.
    expect((await doc.post("/api/reporting/run").send({})).status).not.toBe(403);
    const erd = await as("er.director");
    expect((await erd.post("/api/maintenance/purge").send({ olderThanHours: 100000 })).body).toMatchObject(gone);
    expect((await erd.get("/api/compliance/evidence")).body).toMatchObject(gone);
    expect((await erd.post("/api/director/hospitalists").send({})).body).toMatchObject(gone);
    // The second hospital's ER… its director is unaffected by ISPN's choices.
    expect((await (await as("boss", "SECOND")).get("/api/compliance/evidence")).status).toBe(200);
  });
});

describe("modules for every hospital", () => {
  it("applies one switch to every hospital, skips what the rule refuses, audits each", async () => {
    const d = await dev();
    const before = await d.get("/api/dev/modules-all");
    expect(before.status).toBe(200);
    const codes = before.body.organizations.map((o: { code: string }) => o.code);
    expect(codes).toContain("ISPN");
    expect(codes).toContain("SECOND");
    expect(codes).not.toContain("DOCTURN");
    expect(before.body.on["broadcasts"]).toBe(codes.length);
    const off = await d.post("/api/dev/modules-all").send({ id: "broadcasts", enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.applied.map((a: { code: string }) => a.code).sort()).toEqual([...codes].sort());
    expect(off.body.skipped).toEqual([]);
    invalidateModules();
    expect((await (await as("director")).get("/api/broadcasts")).status).toBe(404);
    expect((await (await as("boss", "SECOND")).get("/api/broadcasts")).status).toBe(404);
    for (const orgId of [ispn, otherOrg]) {
      const rows = (await auditOf(orgId, "module.toggle")).filter((r) => (r.details as { id?: string }).id === "broadcasts");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({ enabled: false, all: true });
    }
    // The platform organization is never part of "all".
    expect(await auditOf(platform, "module.toggle")).toHaveLength(0);
    expect((await d.get("/api/dev/modules-all")).body.on["broadcasts"]).toBe(0);
    // An integration that is not configured is skipped with the reason — the same 409 rule as one organization.
    await d.post("/api/dev/modules-all").send({ id: "schedule.epic", enabled: false });
    const single = await d.patch(`/api/dev/modules/${ispn}`).send({ id: "schedule.epic", enabled: true });
    const epic = await d.post("/api/dev/modules-all").send({ id: "schedule.epic", enabled: true });
    if (single.status === 409) {
      expect(epic.body.applied).toEqual([]);
      expect(epic.body.skipped.every((s: { reason: string }) => s.reason === "integration_not_ready")).toBe(true);
      expect(epic.body.skipped).toHaveLength(codes.length);
    } else {
      expect(epic.body.skipped).toEqual([]);
    }
    expect((await d.post("/api/dev/modules-all").send({ id: "nope", enabled: true })).status).toBe(400);
    expect((await d.post("/api/dev/modules-all").send({ id: "broadcasts" })).status).toBe(400);
  });
});

describe("audit search", () => {
  it("filters, pages by id and counts the true number of matching rows", async () => {
    const d = await dev();
    const director = await as("director");
    for (let i = 0; i < 5; i++) await director.post("/api/broadcasts").send({ message: `Notice ${i}`, severity: "info" });
    const all = await d.get(`/api/dev/audit?orgId=${ispn}&limit=3`);
    expect(all.status).toBe(200);
    expect(all.body.rows).toHaveLength(3);
    expect(all.body.total).toBeGreaterThanOrEqual(6);
    expect(all.body.org.code).toBe("ISPN");
    // Newest first, and the read itself is the newest row.
    expect(all.body.rows[0].action).toBe("dev.audit_read");
    expect(all.body.rows[0].actorRole).toBe("developer");
    const ids = all.body.rows.map((r: { id: number }) => r.id);
    expect([...ids].sort((a, b) => b - a)).toEqual(ids);
    const page2 = await d.get(`/api/dev/audit?orgId=${ispn}&limit=3&beforeId=${all.body.nextBeforeId}`);
    expect(page2.body.rows.every((r: { id: number }) => r.id < ids[2])).toBe(true);
    // Turning the page is not a new read.
    expect(await auditOf(ispn, "dev.audit_read")).toHaveLength(1);
    // Action contains.
    const bc = await d.get(`/api/dev/audit?orgId=${ispn}&action=BROADCAST.cre`);
    expect(bc.body.total).toBe(5);
    expect(bc.body.rows.every((r: { action: string }) => r.action === "broadcast.create")).toBe(true);
    // "%" is text, not a wildcard.
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&action=${encodeURIComponent("%")}`)).body.total).toBe(0);
    // User, risk, date range.
    const dirId = (await ctx.storage.getUserByUsername(ispn, "director"))!.id;
    const byUser = await d.get(`/api/dev/audit?orgId=${ispn}&userId=${dirId}&action=broadcast`);
    expect(byUser.body.total).toBe(5);
    expect(byUser.body.rows[0].actorUsername).toBe("director");
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&userId=${await devId()}&action=broadcast`)).body.total).toBe(0);
    const medium = await d.get(`/api/dev/audit?orgId=${ispn}&risk=medium&action=broadcast`);
    expect(medium.body.total).toBe(5);
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&risk=high&action=broadcast`)).body.total).toBe(0);
    const today = new Date().toISOString().slice(0, 10);
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&action=broadcast&from=${today}&to=${today}`)).body.total).toBe(5);
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&action=broadcast&to=2020-01-01`)).body.total).toBe(0);
    // Only THIS organization's rows — never another's.
    const other = await d.get(`/api/dev/audit?orgId=${otherOrg}&action=broadcast`);
    expect(other.body.total).toBe(0);
    // The PHI-access log.
    await director.get("/api/patients");
    const phi = await d.get(`/api/dev/audit?orgId=${ispn}&trail=phi`);
    expect(phi.status).toBe(200);
    expect(phi.body.total).toBeGreaterThan(0);
    expect(phi.body.rows[0]).toHaveProperty("resource");
    // Validation.
    expect((await d.get("/api/dev/audit")).status).toBe(400);
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&risk=enormous`)).status).toBe(400);
    expect((await d.get(`/api/dev/audit?orgId=${ispn}&from=yesterday`)).status).toBe(400);
    expect((await d.get("/api/dev/audit?orgId=999999")).status).toBe(404);
    // A director cannot use it, even for their own organization.
    expect((await director.get(`/api/dev/audit?orgId=${ispn}`)).status).toBe(403);
  });
});

describe("platform notice", () => {
  it("reaches every hospital as its own broadcast, skips an organization with broadcasts off, audits each", async () => {
    const d = await dev();
    await on(otherOrg, "broadcasts", false);
    const res = await d.post("/api/dev/broadcasts").send({ message: "Maintenance tonight 02:00–02:15 UTC", severity: "info" });
    expect(res.status).toBe(201);
    expect(res.body.sent.map((s: { code: string }) => s.code)).toEqual(["ISPN"]);
    expect(res.body.skipped).toEqual([{ orgId: otherOrg, code: "SECOND", reason: "module_disabled" }]);
    expect(res.body.recipients).toBeGreaterThan(3);
    // A hospital clinician sees it in their catch-up list, from "DocTurn".
    const doc = await as("chen");
    const list = await doc.get("/api/broadcasts");
    expect(list.status).toBe(200);
    const mine = list.body.find((b: { message: string }) => b.message.startsWith("Maintenance tonight"));
    expect(mine).toMatchObject({ senderName: "DocTurn", recipient: true, severity: "info" });
    // The live frame went to the hospital, never to the platform organization.
    const frames = ctx.ws.broadcasts.filter((f) => (f.message as { type?: string }).type === "BROADCAST_CREATED");
    expect(frames.length).toBe(1);
    expect(frames[0]!.orgId).toBe(ispn);
    // Audited in the hospital's trail (no text) and summarised in the operator's.
    const row = (await auditOf(ispn, "broadcast.create")).at(-1)!;
    expect(row.userId).toBe(await devId());
    expect(row.details).toMatchObject({ platformNotice: true });
    expect(JSON.stringify(row.details)).not.toContain("Maintenance");
    const summary = (await auditOf(platform, "dev.platform_broadcast"))[0]!;
    expect(summary.details).toMatchObject({ organizations: 1, skipped: 1 });
    expect(JSON.stringify(summary.details)).not.toContain("Maintenance");
    // Chosen organizations only; an id that is not a hospital refuses the whole send.
    const one = await d.post("/api/dev/broadcasts").send({ message: "Just you", severity: "urgent", orgIds: [ispn] });
    expect(one.body.sent).toHaveLength(1);
    const before = (await ctx.storage.listRecentBroadcasts(ispn, 50)).length;
    expect((await d.post("/api/dev/broadcasts").send({ message: "x", orgIds: [ispn, platform] })).status).toBe(404);
    expect((await d.post("/api/dev/broadcasts").send({ message: "x", orgIds: [ispn, 999999] })).status).toBe(404);
    expect((await ctx.storage.listRecentBroadcasts(ispn, 50)).length).toBe(before);
    expect((await d.post("/api/dev/broadcasts").send({ message: "" })).status).toBe(400);
    expect((await d.post("/api/dev/broadcasts").send({ message: "x", severity: "loud" })).status).toBe(400);
    // The clinician can acknowledge an urgent platform notice like any other.
    const urgent = (await doc.get("/api/broadcasts")).body.find((b: { message: string }) => b.message === "Just you");
    expect((await doc.post(`/api/broadcasts/${urgent.id}/ack`)).status).toBeLessThan(300);
  });
});
