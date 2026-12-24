import { beforeEach, afterEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createTestApp, login, DEV_PASSWORD, type TestContext } from "./helpers.js";

/**
 * Remote wipe / lockout of a lost or stolen device, and the self-service "My
 * devices" view it builds on.
 *
 *   • a person sees their own sessions + push devices and can sign one (or all
 *     other) device(s) out — a revoked session is actually rejected on its next
 *     request, on every instance, independent of the enterprise module;
 *   • a director (within their hospital) and the operator (people.support
 *     capability) can remote-wipe a named person: every session revoked AND
 *     every push/device token deleted, so nothing further reaches the device;
 *   • tenant isolation: a director reaches only their own org and never a
 *     developer; the operator path is gated by the operator role;
 *   • a non-administrator cannot wipe anyone.
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
});
afterEach(async () => {
  await ctx.handle.close();
});

const sub = (n: string) =>
  JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/" + n, expirationTime: null, keys: { p256dh: "BKey" + n, auth: "auth" + n } });

/** A fresh signed-in agent that has already registered its session row. */
async function signedInAndRegistered(username: string, orgCode = "ISPN") {
  const agent = supertest.agent(ctx.app);
  const res = await agent.post("/api/login").send({ orgCode, username, password: DEV_PASSWORD });
  expect(res.status).toBe(200);
  // The session row is written by the policy gate on the first /api request.
  const devices = await agent.get("/api/account/devices");
  expect(devices.status).toBe(200);
  return { agent, devices };
}

describe("My devices (self-service)", () => {
  it("lists the caller's own sessions with a current marker, and a second sign-in appears", async () => {
    const a = await signedInAndRegistered("chen");
    // One session so far, and it is the current one.
    expect(a.devices.body.sessions).toHaveLength(1);
    expect(a.devices.body.sessions[0].current).toBe(true);
    expect(a.devices.body.currentSidHash).toBe(a.devices.body.sessions[0].sidHash);

    // A second browser of the same person.
    const b = await signedInAndRegistered("chen");
    const after = await a.agent.get("/api/account/devices");
    expect(after.body.sessions).toHaveLength(2);
    // Exactly one is marked current for agent A.
    expect(after.body.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    // Never leaks the raw session id or user-agent string.
    for (const s of after.body.sessions) {
      expect(typeof s.sidHash).toBe("string");
      expect(s).not.toHaveProperty("userAgent");
      expect(typeof s.label).toBe("string");
    }
    void b;
  });

  it("shows push devices (ids + platform + reachability only; never the token)", async () => {
    const { agent } = await signedInAndRegistered("chen");
    expect((await agent.post("/api/mobile/device-tokens").send({ token: sub("chen-phone"), platform: "webpush" })).status).toBe(201);
    const body = (await agent.get("/api/account/devices")).body;
    expect(body.pushDevices).toHaveLength(1);
    expect(body.pushDevices[0].platform).toBe("webpush");
    expect(body.pushDevices[0]).not.toHaveProperty("token");
  });

  it("sign out ONE device: the other session is rejected on its next request; the caller keeps working", async () => {
    const a = await signedInAndRegistered("chen");
    const b = await signedInAndRegistered("chen");
    const list = (await a.agent.get("/api/account/devices")).body;
    const other = list.sessions.find((s: { current: boolean }) => !s.current);
    expect(other).toBeTruthy();

    const revoked = await a.agent.post("/api/account/devices/revoke").send({ sidHash: other.sidHash });
    expect(revoked.status).toBe(200);

    // The revoked (B) session is now rejected; A continues.
    const bAfter = await b.agent.get("/api/account/devices");
    expect(bAfter.status).toBe(401);
    expect(bAfter.body).toMatchObject({ error: "session_ended", reason: "signed_out" });
    expect((await a.agent.get("/api/account/devices")).status).toBe(200);

    // The registry row carries the real reason.
    const chenId = ctx.seedResult.userIds.chen!;
    const rows = await ctx.storage.listUserSessionsForDisplay(chenId);
    // Only A's live row remains in the display list.
    expect(rows).toHaveLength(1);
  });

  it("another person's sidHash cannot be revoked (404, no cross-session leak)", async () => {
    const chen = await signedInAndRegistered("chen");
    const patel = await signedInAndRegistered("patel");
    const patelSid = patel.devices.body.sessions[0].sidHash;
    const res = await chen.agent.post("/api/account/devices/revoke").send({ sidHash: patelSid });
    expect(res.status).toBe(404);
    // patel is untouched.
    expect((await patel.agent.get("/api/account/devices")).status).toBe(200);
  });

  it("sign out all OTHER devices: this session survives (re-stamped), others end, durable epoch set", async () => {
    const a = await signedInAndRegistered("chen");
    const b = await signedInAndRegistered("chen");
    const res = await a.agent.post("/api/account/devices/revoke-all").send({});
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    expect((await a.agent.get("/api/account/devices")).status).toBe(200); // kept
    expect((await b.agent.get("/api/account/devices")).status).toBe(401); // ended

    const chen = await ctx.storage.getUserById(ctx.seedResult.userIds.chen!);
    expect(chen?.sessionsRevokedAt).toBeTruthy();
  });
});

describe("remote wipe (administrator)", () => {
  it("a director wipes a person in their own hospital: sessions rejected, push tokens deleted, audited", async () => {
    // chen signs in on two devices and registers a push subscription.
    const chenA = await signedInAndRegistered("chen");
    const chenB = await signedInAndRegistered("chen");
    expect((await chenA.agent.post("/api/mobile/device-tokens").send({ token: sub("chen-lost"), platform: "webpush" })).status).toBe(201);
    const chenId = ctx.seedResult.userIds.chen!;
    expect(await ctx.storage.listDeviceTokens(chenId)).toHaveLength(1);

    const { agent: director } = await login(ctx.app, { username: "director" });
    const res = await director.post(`/api/accounts/${chenId}/devices/wipe`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, id: chenId });
    expect(res.body.pushDevicesRemoved).toBe(1);
    expect(res.body.sessionsEnded).toBeGreaterThanOrEqual(2);

    // Both of chen's sessions are rejected now (durable, on next request).
    expect((await chenA.agent.get("/api/account/devices")).status).toBe(401);
    expect((await chenB.agent.get("/api/account/devices")).status).toBe(401);
    // Every push/device token is gone — no further alert or cached wake.
    expect(await ctx.storage.listDeviceTokens(chenId)).toHaveLength(0);
    // Durable epoch set so a cached cookie never comes back.
    expect((await ctx.storage.getUserById(chenId))?.sessionsRevokedAt).toBeTruthy();

    const audit = await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 50);
    const row = audit.find((a) => a.action === "account.devices_wiped" && a.resourceId === chenId);
    expect(row).toBeTruthy();
    expect(row!.riskLevel).toBe("high");
    expect(row!.userId).toBe(ctx.seedResult.userIds.director!);
    // ids/enums only — no PHI, no token.
    expect(JSON.stringify(row!.details)).not.toMatch(/fcm\.googleapis/);
  });

  it("a director cannot wipe across tenants or a developer (404)", async () => {
    const { agent: director } = await login(ctx.app, { username: "director" });
    const devId = ctx.seedResult.userIds.dev!; // developer, DOCTURN org
    const res = await director.post(`/api/accounts/${devId}/devices/wipe`).send({});
    expect(res.status).toBe(404);
    // The developer's sessions/tokens are untouched (nothing revoked).
    expect((await ctx.storage.getUserById(devId))?.sessionsRevokedAt).toBeFalsy();
  });

  it("an ER director reaches ER doctors / staff but not a hospitalist (404)", async () => {
    const { agent: erdir } = await login(ctx.app, { username: "er.director" });
    const chenId = ctx.seedResult.userIds.chen!; // hospitalist — out of reach
    expect((await erdir.post(`/api/accounts/${chenId}/devices/wipe`).send({})).status).toBe(404);
    const erDocId = ctx.seedResult.userIds["er.doc"]!;
    expect((await erdir.post(`/api/accounts/${erDocId}/devices/wipe`).send({})).status).toBe(200);
  });

  it("a hospitalist cannot wipe anyone (role refused)", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const patelId = ctx.seedResult.userIds.patel!;
    const res = await chen.post(`/api/accounts/${patelId}/devices/wipe`).send({});
    expect(res.status).toBe(403);
    expect((await ctx.storage.getUserById(patelId))?.sessionsRevokedAt).toBeFalsy();
  });
});

describe("remote wipe — operator capability gate", () => {
  const devId = () => ctx.seedResult.userIds.dev!;
  const chenId = () => ctx.seedResult.userIds.chen!;

  async function opWipeAs(role: "owner" | "support" | "billing" | "readonly") {
    await ctx.storage.updateUser(devId(), { operatorRole: role });
    const agent = supertest.agent(ctx.app);
    const r = await agent.post("/api/login").send({ orgCode: "DOCTURN", username: "dev", password: DEV_PASSWORD });
    expect(r.status).toBe(200);
    return agent.post(`/api/accounts/${chenId()}/devices/wipe`).send({});
  }

  it("owner and support may wipe; billing and read-only are refused", async () => {
    expect((await opWipeAs("owner")).status).toBe(200);
    // fresh DB state per assertion is not needed — wipe is idempotent — but
    // re-seed-free: chen's tokens already gone, revoke-all still returns ok.
    expect((await opWipeAs("support")).status).toBe(200);

    const billing = await opWipeAs("billing");
    expect(billing.status).toBe(403);
    expect(billing.body.error).toBe("operator_forbidden");

    const ro = await opWipeAs("readonly");
    expect(ro.status).toBe(403);
    expect(ro.body.error).toBe("operator_forbidden");
  });
});
