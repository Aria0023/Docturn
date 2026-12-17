import { eq } from "drizzle-orm";
import supertest from "supertest";
import { billingInvoices } from "@shared/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateModules, setModule } from "../server/modules.js";
import { _resetOrgSuspensionCache } from "../server/org-suspension.js";
import { issueDemoToken } from "../server/demoAuth.js";
import { DEV_PASSWORD } from "../server/seed.js";
import { createTestApp, login, type TestContext } from "./helpers.js";

/**
 * Developer console → Organizations & users: every control is the SERVER's.
 *
 *   suspend / reactivate   sign-in refused (password, demo token), sessions
 *                          ended and refused, SCIM + ADT tokens refused, the
 *                          platform org protected, the operator's own portal
 *                          still opens; audited in both trails
 *   edit organization      zod-validated PATCH (400 / 409, never 500), the
 *                          platform org's code locked
 *   new tenant + director  one transaction, one-time password once
 *   delete organization    type-the-name enforced by the server; refused
 *                          while an issued or paid invoice exists
 *   users                  edit profile (username unique in the org), delete
 *                          audited as what happened (F8)
 *   module gate            an operator's action on a tenant is governed by
 *                          the TENANT's switch (F10)
 *   usage                  counts only, from the database
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
  invalidateModules(); // the module cache is per process; org ids repeat across test databases
});
afterEach(async () => {
  await ctx.handle.close();
});

const devLogin = async () => (await login(ctx.app, { orgCode: "DOCTURN", username: "dev" })).agent;
const as = async (username: string, orgCode = "ISPN") => (await login(ctx.app, { username, orgCode })).agent;
const actions = async (orgId: number) => (await ctx.storage.listAuditLogs(orgId, 500)).map((r) => r.action);

async function newOrg(dev: Awaited<ReturnType<typeof devLogin>>, body: Record<string, unknown>) {
  const res = await dev.post("/api/dev/organizations").send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: number; code: string; name: string; director?: { id: number; username: string; temporaryPassword: string } };
}

// ── 1. suspend / reactivate ─────────────────────────────────────────────────
describe("suspending an organization", () => {
  it("is the developer's alone, never the platform org, and 404s for an org that does not exist", async () => {
    const dev = await devLogin();
    const director = await as("director");
    const orgId = ctx.seedResult.orgId;
    expect((await director.post(`/api/dev/organizations/${orgId}/suspend`).send({})).status).toBe(403);
    expect((await director.post(`/api/dev/organizations/${orgId}/reactivate`).send({})).status).toBe(403);
    expect((await supertest(ctx.app).post(`/api/dev/organizations/${orgId}/suspend`).send({})).status).toBe(401);
    const own = await dev.post(`/api/dev/organizations/${ctx.seedResult.platformOrgId}/suspend`).send({ reason: "x" });
    expect(own.status).toBe(409);
    expect(own.body).toEqual({ error: "cannot_suspend_platform_org" });
    expect((await ctx.storage.getOrganization(ctx.seedResult.platformOrgId))!.suspendedAt).toBeNull();
    expect((await dev.post("/api/dev/organizations/999999/suspend").send({})).status).toBe(404);
    expect((await dev.post("/api/dev/organizations/abc/suspend").send({})).status).toBe(404);
    expect((await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: "x".repeat(201) })).status).toBe(400);
    expect((await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: 7 })).status).toBe(400);
    expect((await ctx.storage.getOrganization(orgId))!.suspendedAt).toBeNull();
  });

  it("ends the org's sessions at once, refuses sign-in in words, and gives both back on reactivation", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    const chen = await as("chen");
    await chen.get("/api/user").expect(200);
    const demoToken = issueDemoToken((await ctx.storage.getUserByUsername(orgId, "chen"))!);
    expect((await supertest(ctx.app).get("/api/session").set("Authorization", "Bearer " + demoToken)).body.authenticated).toBe(true);

    const res = await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: "Contract ended" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, id: orgId, changed: true, suspended: true, suspendedReason: "Contract ended" });
    expect(typeof res.body.suspendedAt).toBe("string");

    // The session that was live a moment ago is over — on this instance, now.
    expect((await chen.get("/api/user")).status).toBe(401);
    expect((await chen.get("/api/patients")).status).toBe(401);
    expect((await supertest(ctx.app).get("/api/session").set("Authorization", "Bearer " + demoToken)).body.authenticated).not.toBe(true);

    // A correct password is refused with the reason; a wrong one learns nothing.
    const denied = await supertest(ctx.app).post("/api/login").send({ orgCode: "ISPN", username: "chen", password: DEV_PASSWORD });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe("organization_suspended");
    expect(typeof denied.body.message).toBe("string");
    const wrong = await supertest(ctx.app).post("/api/login").send({ orgCode: "ISPN", username: "chen", password: "not-the-password" });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: "invalid_credentials" });
    const demo = await supertest(ctx.app).post("/api/demo/login").send({ orgCode: "ISPN", username: "chen", password: DEV_PASSWORD });
    expect([403, 404]).toContain(demo.status); // 404 when the demo route is not mounted in this build
    if (demo.status === 403) expect(demo.body.error).toBe("organization_suspended");

    // Another tenant and the operator are untouched.
    await dev.get("/api/dev/organizations").expect(200);

    // The list says so.
    const listed = ((await dev.get("/api/dev/organizations").expect(200)).body as any[]).find((o) => o.id === orgId);
    expect(listed.suspendedAt).toBeTruthy();
    expect(listed.suspendedReason).toBe("Contract ended");

    // Suspending again changes nothing and files nothing twice.
    const again = await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: "other" });
    expect(again.body).toMatchObject({ changed: false, suspended: true, suspendedReason: "Contract ended" });

    // Both trails carry it, at high risk, with no PHI.
    for (const id of [orgId, ctx.seedResult.platformOrgId]) {
      const rows = (await ctx.storage.listAuditLogs(id, 500)).filter((r) => r.action === "dev.org_suspend");
      expect(rows, "trail of org " + id).toHaveLength(1);
      expect(rows[0]!.riskLevel).toBe("high");
      expect(rows[0]!.resourceId).toBe(orgId);
      expect(rows[0]!.details).toMatchObject({ code: "ISPN", reason: "Contract ended" });
    }
    expect(await actions(orgId)).toContain("auth.login_denied_org_suspended");

    // Reactivate: sign-in works again, but the OLD cookie never comes back.
    const back = await dev.post(`/api/dev/organizations/${orgId}/reactivate`).send({});
    expect(back.body).toMatchObject({ ok: true, changed: true, suspended: false, suspendedAt: null, suspendedReason: null });
    expect((await chen.get("/api/user")).status).toBe(401);
    const fresh = await as("chen");
    await fresh.get("/api/user").expect(200);
    expect(await actions(orgId)).toContain("dev.org_reactivate");
    expect(await actions(ctx.seedResult.platformOrgId)).toContain("dev.org_reactivate");
    expect((await dev.post(`/api/dev/organizations/${orgId}/reactivate`).send({})).body.changed).toBe(false);
  });

  it("holds on an instance that did not handle the suspend (the row is the truth, re-read within the cache TTL)", async () => {
    const orgId = ctx.seedResult.orgId;
    const chen = await as("chen");
    await chen.get("/api/user").expect(200);
    // Another instance wrote the row; this one has a cached "not suspended".
    await ctx.storage.updateOrganization(orgId, { suspendedAt: new Date(), suspendedReason: null });
    _resetOrgSuspensionCache(); // = the TTL elapsing
    expect((await chen.get("/api/user")).status).toBe(401);
    expect((await supertest(ctx.app).post("/api/login").send({ orgCode: "ISPN", username: "chen", password: DEV_PASSWORD })).status).toBe(403);
  });

  it("a pending second factor cannot complete into a session once the org is suspended", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    const chenRow = (await ctx.storage.getUserByUsername(orgId, "chen"))!;
    await ctx.storage.updateUser(chenRow.id, { twoFactorEnabled: true });
    const agent = supertest.agent(ctx.app);
    const step1 = await agent.post("/api/login").send({ orgCode: "ISPN", username: "chen", password: DEV_PASSWORD });
    expect(step1.status).toBe(202);
    await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({}).expect(200);
    const step2 = await agent.post("/api/2fa/complete-login").send({ code: "123456" });
    expect(step2.status).toBe(403);
    expect(step2.body.error).toBe("organization_suspended");
    expect((await agent.get("/api/user")).status).toBe(401);
  });

  it("refuses the org's SCIM token and its ADT feed token while suspended", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    await setModule(orgId, "enterprise.scim", true);
    await setModule(orgId, "ehr.adtFeed", true);
    const director = await as("director");
    const scimToken = (await director.post("/api/org/scim-tokens").send({ label: "idp" }).expect(201)).body.token as string;
    const adtToken = (await director.post("/api/ehr/adt/token").expect(201)).body.token as string;
    const scim = () => supertest(ctx.app).get("/scim/v2/Users").set("Authorization", "Bearer " + scimToken);
    const adt = () =>
      supertest(ctx.app).post("/api/ehr/adt").set("Authorization", "Bearer " + adtToken).set("Content-Type", "x-application/hl7-v2+er7").send("not hl7");
    expect((await scim()).status).toBe(200);
    expect((await adt()).status).toBe(400); // authorized; the body is simply not HL7

    await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: "Non-payment" }).expect(200);
    const s = await scim();
    expect(s.status).toBe(403);
    expect(s.headers["content-type"]).toMatch(/application\/scim\+json/);
    expect((await adt()).status).toBe(403);
    const before = (await ctx.storage.listUsers(orgId)).length;
    const create = await supertest(ctx.app)
      .post("/scim/v2/Users")
      .set("Authorization", "Bearer " + scimToken)
      .set("Content-Type", "application/scim+json")
      .send({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "ghost.user", active: true });
    expect(create.status).toBe(403);
    expect((await ctx.storage.listUsers(orgId)).length).toBe(before);

    await dev.post(`/api/dev/organizations/${orgId}/reactivate`).send({}).expect(200);
    expect((await scim()).status).toBe(200);
    expect((await adt()).status).toBe(400);
  });

  it("the operator can still enter a suspended org (Manage, impersonate) to inspect it — and leave", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: "Review" }).expect(200);

    const managed = await dev.post("/api/dev/manage-org").send({ reason: "Support request (test)", orgId });
    expect(managed.status).toBe(200);
    expect(managed.body).toMatchObject({ orgCode: "ISPN", orgSuspended: true });
    // The borrowed session resolves and reads the tenant.
    const me = await dev.get("/api/user").expect(200);
    expect(me.body.organizationId).toBe(orgId);
    await dev.get("/api/accounts").expect(200);
    const stop = await dev.post("/api/dev/impersonate/stop").send({});
    expect(stop.status).toBe(200);
    expect(stop.body.role).toBe("developer");

    const chenId = ctx.seedResult.userIds.chen;
    expect((await dev.post("/api/dev/impersonate").send({ reason: "Support request (test)", userId: chenId })).status).toBe(200);
    expect((await dev.get("/api/user").expect(200)).body.id).toBe(chenId);
    await dev.post("/api/dev/impersonate/stop").send({}).expect(200);

    const rows = (await ctx.storage.listAuditLogs(orgId, 500)).filter((r) => r.action === "dev.manage_org" || r.action === "dev.impersonate");
    expect(rows.length).toBe(2);
    for (const r of rows) expect(r.details).toMatchObject({ orgSuspended: true });
    // The tenant's own people are still out.
    expect((await supertest(ctx.app).post("/api/login").send({ orgCode: "ISPN", username: "director", password: DEV_PASSWORD })).status).toBe(403);
  });
});

// ── 2. edit organization ────────────────────────────────────────────────────
describe("PATCH /api/dev/organizations/:id", () => {
  it("edits name, code, time zone, city and state; audited with the previous code", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Edit Me Hospital", code: "EDITME" });
    const res = await dev
      .patch(`/api/dev/organizations/${org.id}`)
      .send({ name: "  Edited General  ", code: "edited", timezone: "America/Chicago", city: "Springfield", state: "IL" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: "Edited General", code: "EDITED", timezone: "America/Chicago", city: "Springfield", state: "IL" });
    expect(await ctx.storage.getOrganizationByCode("EDITME")).toBeUndefined();
    const row = (await ctx.storage.listAuditLogs(org.id, 50)).find((r) => r.action === "dev.org_update")!;
    expect(row.details).toMatchObject({ code: "EDITED", previousCode: "EDITME", name: "Edited General" });
    // "" clears the place.
    const cleared = await dev.patch(`/api/dev/organizations/${org.id}`).send({ city: "", state: null });
    expect(cleared.body).toMatchObject({ city: null, state: null });
  });

  it("answers 400 for each bad field, an empty patch and an unknown-only patch — never 500 — and changes nothing", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Strict Hospital", code: "STRICT" });
    const bad: Array<[Record<string, unknown>, string]> = [
      [{}, ""],
      [{ nonsense: true }, ""],
      [{ name: "" }, "name"],
      [{ name: "   " }, "name"],
      [{ name: "x".repeat(161) }, "name"],
      [{ name: 42 }, "name"],
      [{ name: "Bad\u0007Name" }, "name"],
      [{ code: "A" }, "code"],
      [{ code: "TOOLONGCODE" }, "code"],
      [{ code: "AB-CD" }, "code"],
      [{ code: "" }, "code"],
      [{ code: null }, "code"],
      [{ timezone: "Mars/Olympus" }, "timezone"],
      [{ timezone: "" }, "timezone"],
      [{ timezone: "EST5EDT; DROP" }, "timezone"],
      [{ timezone: 5 }, "timezone"],
      [{ city: "x".repeat(81) }, "city"],
      [{ state: 9 }, "state"],
      [{ assignmentTimeoutMin: 0 }, "assignmentTimeoutMin"],
      [{ assignmentTimeoutMin: 1.5 }, "assignmentTimeoutMin"],
      [{ rotationMode: "random" }, "rotationMode"],
      [{ roundRobinShiftTypes: ["weekend"] }, "roundRobinShiftTypes"],
      // One bad field refuses the whole patch.
      [{ name: "Fine Name", timezone: "Nowhere/Land" }, "timezone"],
    ];
    for (const [body, field] of bad) {
      const res = await dev.patch(`/api/dev/organizations/${org.id}`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body, JSON.stringify(body)).toEqual({ error: "validation_error", field });
    }
    const after = (await ctx.storage.getOrganization(org.id))!;
    expect(after).toMatchObject({ name: "Strict Hospital", code: "STRICT" });
    expect(await actions(org.id)).not.toContain("dev.org_update");
    expect((await dev.patch("/api/dev/organizations/999999").send({ name: "Nobody" })).status).toBe(404);
    expect((await dev.patch("/api/dev/organizations/abc").send({ name: "Nobody" })).status).toBe(404);
  });

  it("409 code_taken for another org's code (any case); keeping your own code is fine", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Dup Hospital", code: "DUPE" });
    const dup = await dev.patch(`/api/dev/organizations/${org.id}`).send({ code: "ispn" });
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({ error: "code_taken" });
    expect((await ctx.storage.getOrganization(org.id))!.code).toBe("DUPE");
    expect((await dev.patch(`/api/dev/organizations/${org.id}`).send({ code: "DUPE", name: "Dup Hospital 2" })).status).toBe(200);
  });

  it("the platform org can be renamed but never re-coded", async () => {
    const dev = await devLogin();
    const id = ctx.seedResult.platformOrgId;
    const res = await dev.patch(`/api/dev/organizations/${id}`).send({ code: "OTHER" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "platform_org_code_locked" });
    expect((await ctx.storage.getOrganization(id))!.code).toBe("DOCTURN");
    expect((await dev.patch(`/api/dev/organizations/${id}`).send({ code: "docturn", timezone: "UTC" })).status).toBe(200);
    // …and the operator can still sign in.
    expect((await login(ctx.app, { orgCode: "DOCTURN", username: "dev" })).res.status).toBe(200);
  });

  it("a director gets 403 and nothing changes", async () => {
    const director = await as("director");
    const res = await director.patch(`/api/dev/organizations/${ctx.seedResult.orgId}`).send({ name: "Mine Now" });
    expect(res.status).toBe(403);
    expect((await ctx.storage.getOrganization(ctx.seedResult.orgId))!.name).not.toBe("Mine Now");
  });
});

// ── 3. new tenant (+ first director) ────────────────────────────────────────
describe("POST /api/dev/organizations", () => {
  it("validates like the edit: bad name / code / time zone → 400, duplicate code → 409", async () => {
    const dev = await devLogin();
    for (const body of [{}, { name: "" }, { name: "Ok Hospital", code: "A" }, { name: "Ok Hospital", code: "WAY-TOO-LONG" }, { name: "Ok Hospital", timezone: "Not/AZone" }, { name: "x".repeat(161) }]) {
      const res = await dev.post("/api/dev/organizations").send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error).toBe("validation_error");
    }
    const dup = await dev.post("/api/dev/organizations").send({ name: "Another", code: "ISPN" });
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({ error: "code_taken" });
    const director = await as("director");
    expect((await director.post("/api/dev/organizations").send({ name: "Sneaky" })).status).toBe(403);
  });

  it("creates the organization and its first director together; the one-time password works once and must be changed", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, {
      name: "Lakeside Medical",
      code: "LAKESD",
      timezone: "America/Denver",
      director: { displayName: "Dr. Ada First", username: "ada.first" },
    });
    expect(org.director).toMatchObject({ username: "ada.first", role: "director", organizationId: org.id, mustChangePassword: true });
    expect(org.director!.temporaryPassword).toMatch(/^[A-Za-z2-9]{4}(-[A-Za-z2-9]{4}){3}$/);
    expect(JSON.stringify(org)).not.toMatch(/passwordHash/);
    const users = await ctx.storage.listUsers(org.id);
    expect(users).toHaveLength(1);
    expect(users[0]!.passwordHash).not.toContain(org.director!.temporaryPassword);

    const signIn = await login(ctx.app, { orgCode: "LAKESD", username: "ada.first", password: org.director!.temporaryPassword });
    expect(signIn.res.status).toBe(200);
    expect(signIn.res.body.mustChangePassword).toBe(true);
    expect((await signIn.agent.get("/api/accounts")).status).toBe(403); // held at the forced change

    const audit = await ctx.storage.listAuditLogs(org.id, 50);
    expect(audit.find((r) => r.action === "dev.org_create")!.details).toMatchObject({ code: "LAKESD", firstDirectorId: org.director!.id });
    const made = audit.find((r) => r.action === "dev.user_create")!;
    expect(made.resourceId).toBe(org.director!.id);
    expect(JSON.stringify(audit)).not.toContain(org.director!.temporaryPassword);
  });

  it("a bad director refuses the WHOLE request: no organization is left behind", async () => {
    const dev = await devLogin();
    for (const director of [{ displayName: "", username: "ok.name" }, { displayName: "Dr. Ok", username: "ab" }, { displayName: "Dr. Ok", username: "has space" }, { username: "no.name" }]) {
      const res = await dev.post("/api/dev/organizations").send({ name: "Half Made", code: "HALF", director });
      expect(res.status, JSON.stringify(director)).toBe(400);
      expect(res.body).toEqual({ error: "validation_error", field: "director" });
    }
    expect(await ctx.storage.getOrganizationByCode("HALF")).toBeUndefined();
  });

  it("without a director it creates only the organization (as before)", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Empty Clinic" });
    expect(org.director).toBeUndefined();
    expect(org.code).toBe("EMPTYCLI");
    expect(await ctx.storage.listUsers(org.id)).toHaveLength(0);
  });
});

// ── 4. delete organization ──────────────────────────────────────────────────
describe("DELETE /api/dev/organizations/:id", () => {
  it("requires the organization's name, typed — the server's rule, not only the dialog's", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Doomed Hospital", code: "DOOMED" });
    const none = await dev.delete(`/api/dev/organizations/${org.id}?force=true`);
    expect(none.status).toBe(400);
    expect(none.body).toEqual({ error: "confirm_name_required" });
    const wrong = await dev.delete(`/api/dev/organizations/${org.id}?force=true`).send({ confirmName: "Doomed" });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual({ error: "confirm_name_mismatch" });
    expect((await dev.delete(`/api/dev/organizations/${org.id}`).send({ confirmName: org.code })).status).toBe(400);
    expect(await ctx.storage.getOrganization(org.id)).toBeTruthy();
    // Case and surrounding space are forgiven; the name is not.
    await dev.delete(`/api/dev/organizations/${org.id}`).send({ confirmName: "  doomed hospital " }).expect(204);
    expect(await ctx.storage.getOrganization(org.id)).toBeUndefined();
  });

  it("keeps the force semantics: a non-empty org needs ?force=true as well as the name", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Peopled Hospital", code: "PEOPLE", director: { displayName: "Dr. One", username: "dr.one" } });
    const res = await dev.delete(`/api/dev/organizations/${org.id}`).send({ confirmName: "Peopled Hospital" });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: "org_not_empty", users: 1 });
    await dev.delete(`/api/dev/organizations/${org.id}?force=true&confirmName=${encodeURIComponent("Peopled Hospital")}`).expect(204);
    expect(await ctx.storage.getOrganization(org.id)).toBeUndefined();
  });

  it("refuses (409 org_has_invoices) while an issued or paid invoice exists — forced or not; a void one does not hold it", async () => {
    const dev = await devLogin();
    const org = await newOrg(dev, { name: "Billed Hospital", code: "BILLED" });
    // The invoice row itself, in each state (the billing console's own flow
    // is covered by tests/billing-invoices.test.ts).
    const [inv] = await ctx.handle.db
      .insert(billingInvoices)
      .values({
        organizationId: org.id,
        number: "DT-T-0001",
        periodStart: "2026-03-01",
        periodEnd: "2026-03-31",
        currency: "USD",
        lines: [],
        subtotalCents: 5000,
        totalCents: 5000,
        status: "draft",
      })
      .returning();
    const setStatus = (status: "draft" | "issued" | "paid" | "void") =>
      ctx.handle.db.update(billingInvoices).set({ status }).where(eq(billingInvoices.id, inv!.id));
    const del = () => dev.delete(`/api/dev/organizations/${org.id}?force=true`).send({ confirmName: "Billed Hospital" });

    await setStatus("issued");
    const issued = await del();
    expect(issued.status).toBe(409);
    expect(issued.body).toEqual({ error: "org_has_invoices", invoices: 1 });
    expect(await ctx.storage.getOrganization(org.id)).toBeTruthy();
    expect(await ctx.storage.listOrgInvoices(org.id, 10)).toHaveLength(1);
    const failed = (await ctx.storage.listAuditLogs(ctx.seedResult.platformOrgId, 500)).find((r) => r.action === "dev.org_delete_failed")!;
    expect(failed.details).toMatchObject({ code: "BILLED", reason: "org_has_invoices", invoices: 1 });

    await setStatus("paid");
    expect((await del()).status).toBe(409);
    expect(await ctx.storage.countFinalInvoices(org.id)).toBe(1);

    // A voided invoice (or a draft) is not a live financial record: the
    // delete goes through, and the row is still archived, not erased.
    await setStatus("void");
    expect(await ctx.storage.countFinalInvoices(org.id)).toBe(0);
    await del().expect(204);
    expect(await ctx.storage.getOrganization(org.id)).toBeUndefined();
    const retained = await ctx.storage.listRetainedInvoices(org.id);
    expect(retained.map((r) => [r.number, r.status])).toEqual([["DT-T-0001", "void"]]);
  });

  it("a director gets 403", async () => {
    const director = await as("director");
    expect((await director.delete(`/api/dev/organizations/${ctx.seedResult.orgId}?force=true`).send({ confirmName: "anything" })).status).toBe(403);
  });
});

// ── 5/6. users ──────────────────────────────────────────────────────────────
describe("PATCH /api/accounts/:id/profile", () => {
  it("the operator edits any tenant's person; the list shows it; audited with the old and new username", async () => {
    const dev = await devLogin();
    const chenId = ctx.seedResult.userIds.chen;
    const res = await dev.patch(`/api/accounts/${chenId}/profile`).send({ displayName: " Dr. Sarah Chen-Wu ", username: "Chen.Wu", credential: "DO", jobTitle: "Nocturnist" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, changed: true, user: { id: chenId, name: "Dr. Sarah Chen-Wu", username: "Chen.Wu", credential: "DO", jobTitle: "Nocturnist" } });
    const listed = ((await dev.get("/api/dev/users").expect(200)).body as any[]).find((u) => u.id === chenId);
    expect(listed).toMatchObject({ name: "Dr. Sarah Chen-Wu", username: "Chen.Wu", credential: "DO", jobTitle: "Nocturnist", organizationId: ctx.seedResult.orgId });
    // They sign in with the new username (case-insensitively), not the old.
    expect((await login(ctx.app, { username: "chen.wu" })).res.status).toBe(200);
    expect((await login(ctx.app, { username: "chen" })).res.status).toBe(401);
    const row = (await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 200)).find((r) => r.action === "account.profile_update")!;
    expect(row.riskLevel).toBe("medium");
    expect(row.details).toEqual({ fields: ["credential", "displayName", "jobTitle", "username"], previousUsername: "chen", username: "Chen.Wu" });
    // Clearing; the same values again are "unchanged" and file nothing more.
    expect((await dev.patch(`/api/accounts/${chenId}/profile`).send({ credential: "", jobTitle: null })).body.user).toMatchObject({ credential: null, jobTitle: null });
    const before = (await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 500)).filter((r) => r.action === "account.profile_update").length;
    expect((await dev.patch(`/api/accounts/${chenId}/profile`).send({ username: "Chen.Wu" })).body).toMatchObject({ changed: false });
    expect((await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 500)).filter((r) => r.action === "account.profile_update").length).toBe(before);
  });

  it("username stays unique within the org (409), free across orgs; bad input is 400", async () => {
    const dev = await devLogin();
    const chenId = ctx.seedResult.userIds.chen;
    const taken = await dev.patch(`/api/accounts/${chenId}/profile`).send({ username: "DIRECTOR" });
    expect(taken.status).toBe(409);
    expect(taken.body).toEqual({ error: "username_taken" });
    expect((await ctx.storage.getUserById(chenId!))!.username).toBe("chen");
    const other = await newOrg(dev, { name: "Other Place", code: "OTHERP", director: { displayName: "Dr. Two", username: "dr.two" } });
    expect((await dev.patch(`/api/accounts/${other.director!.id}/profile`).send({ username: "chen" })).status).toBe(200);
    for (const [body, field] of [
      [{}, ""],
      [{ nope: 1 }, ""],
      [{ displayName: "" }, "displayName"],
      [{ displayName: "x".repeat(121) }, "displayName"],
      [{ username: "ab" }, "username"],
      [{ username: "has space" }, "username"],
      [{ credential: "WIZARD" }, "credential"],
      [{ jobTitle: "x".repeat(61) }, "jobTitle"],
      [{ jobTitle: 3 }, "jobTitle"],
    ] as Array<[Record<string, unknown>, string]>) {
      const res = await dev.patch(`/api/accounts/${chenId}/profile`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body, JSON.stringify(body)).toEqual({ error: "validation_error", field });
    }
  });

  it("a director edits their own org only; a hospitalist and an ER director cannot; nobody edits themselves here", async () => {
    const dev = await devLogin();
    const director = await as("director");
    const chenId = ctx.seedResult.userIds.chen;
    expect((await director.patch(`/api/accounts/${chenId}/profile`).send({ jobTitle: "Lead" })).status).toBe(200);
    const other = await newOrg(dev, { name: "Far Away", code: "FARAWY", director: { displayName: "Dr. Far", username: "dr.far" } });
    expect((await director.patch(`/api/accounts/${other.director!.id}/profile`).send({ jobTitle: "Mine" })).status).toBe(404);
    expect((await ctx.storage.getUserById(other.director!.id))!.jobTitle ?? null).toBeNull();
    const devId = (await dev.get("/api/user")).body.id;
    expect((await director.patch(`/api/accounts/${devId}/profile`).send({ displayName: "Owned" })).status).toBe(404);
    expect((await (await as("lopez")).patch(`/api/accounts/${chenId}/profile`).send({ jobTitle: "x" })).status).toBe(403);
    expect((await (await as("er.director")).patch(`/api/accounts/${chenId}/profile`).send({ jobTitle: "x" })).status).toBe(403);
    expect((await dev.patch(`/api/accounts/${devId}/profile`).send({ displayName: "Me" })).status).toBe(409);
    expect((await supertest(ctx.app).patch(`/api/accounts/${chenId}/profile`).send({ jobTitle: "x" })).status).toBe(401);
  });
});

describe("DELETE /api/dev/users/:id (F8)", () => {
  it("a completed delete is dev.user_delete; a refused one is dev.user_delete_failed — never both", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    const made = await dev.post("/api/dev/users").send({ organizationId: orgId, role: "staff", displayName: "Temp Person", username: "temp.person" });
    expect(made.status).toBe(201);
    await dev.delete(`/api/dev/users/${made.body.id}`).expect(204);
    expect(await ctx.storage.getUserById(made.body.id)).toBeUndefined();
    let rows = (await ctx.storage.listAuditLogs(orgId, 500)).filter((r) => r.resourceId === made.body.id && r.action.startsWith("dev.user_delete"));
    expect(rows.map((r) => r.action)).toEqual(["dev.user_delete"]);
    expect(rows[0]!.riskLevel).toBe("high");

    // Someone with history (their own sign-in is in the trail) cannot be deleted.
    await as("chen");
    const chenId = ctx.seedResult.userIds.chen;
    const refused = await dev.delete(`/api/dev/users/${chenId}`);
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: "user_has_activity" });
    expect(await ctx.storage.getUserById(chenId!)).toBeTruthy();
    rows = (await ctx.storage.listAuditLogs(orgId, 500)).filter((r) => r.resourceId === chenId && r.action.startsWith("dev.user_delete"));
    expect(rows.map((r) => r.action)).toEqual(["dev.user_delete_failed"]);
    expect(rows[0]!.details).toMatchObject({ username: "chen", reason: "user_has_activity" });

    expect((await dev.delete("/api/dev/users/999999")).status).toBe(404);
    expect((await dev.delete(`/api/dev/users/${(await dev.get("/api/user")).body.id}`)).status).toBe(409);
    expect((await (await as("director")).delete(`/api/dev/users/${chenId}`)).status).toBe(403);
  });
});

// ── 7. F10: the TENANT's module governs an operator's action on that tenant ──
describe("module gate on operator actions (F10)", () => {
  // Changed by the owner's console package (finding 30): the OPERATOR's
  // "sign out everywhere" for a person works whatever the hospital's switch
  // says (it used to answer 404 module_disabled for a default-configured
  // hospital); a director's still follows their own hospital's switch.
  it("sign-out-everywhere for a tenant's person: the operator's always works; a director's follows the tenant's switch", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    const platformId = ctx.seedResult.platformOrgId;
    const chenId = ctx.seedResult.userIds.chen;

    // Tenant OFF, platform ON → the operator is still allowed; the director is not.
    await setModule(orgId, "enterprise.sessionPolicy", false);
    await setModule(platformId, "enterprise.sessionPolicy", true);
    const off = await dev.post(`/api/accounts/${chenId}/sessions/revoke-all`).send({});
    expect(off.status).toBe(200);
    const dirOff = await (await as("director")).post(`/api/accounts/${chenId}/sessions/revoke-all`).send({});
    expect(dirOff.status).toBe(404);
    expect(dirOff.body).toEqual({ error: "module_disabled", module: "enterprise.sessionPolicy" });

    // Tenant ON, platform OFF → allowed (it used to be refused).
    await setModule(orgId, "enterprise.sessionPolicy", true);
    await setModule(platformId, "enterprise.sessionPolicy", false);
    const chen = await as("chen");
    await chen.get("/api/user").expect(200);
    const on = await dev.post(`/api/accounts/${chenId}/sessions/revoke-all`).send({});
    expect(on.status).toBe(200);
    expect((await chen.get("/api/user")).status).toBe(401);
    // A director's own org is unchanged by any of this.
    expect((await (await as("director")).post(`/api/accounts/${chenId}/sessions/revoke-all`).send({})).status).toBe(200);
    // An id that names nobody is the route's 404, not a module answer.
    expect((await dev.post("/api/accounts/999999/sessions/revoke-all").send({})).body.error).not.toBe("internal_error");
  });

  it("a cross-tenant audit export follows the tenant's switch, not the platform org's", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    const platformId = ctx.seedResult.platformOrgId;
    await setModule(orgId, "enterprise.auditExport", true);
    await setModule(platformId, "enterprise.auditExport", false);
    const ok = await dev.get(`/api/audit/export?orgId=${orgId}&format=json&trail=audit`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    await setModule(orgId, "enterprise.auditExport", false);
    await setModule(platformId, "enterprise.auditExport", true);
    const off = await dev.get(`/api/audit/export?orgId=${orgId}&format=json&trail=audit`);
    expect(off.status).toBe(404);
    expect(off.body).toEqual({ error: "module_disabled", module: "enterprise.auditExport" });
    // The operator's OWN trail still follows the operator's own switch.
    expect((await dev.get("/api/audit/export?format=json&trail=audit")).status).toBe(200);
  });
});

// ── 8. usage ────────────────────────────────────────────────────────────────
describe("GET /api/dev/org-usage", () => {
  it("counts from the database: accounts, the last completed sign-in, messages in the window — and no content", async () => {
    const dev = await devLogin();
    const orgId = ctx.seedResult.orgId;
    const before = (await dev.get("/api/dev/org-usage").expect(200)).body;
    expect(before.windowDays).toBe(30);
    const row0 = before.organizations.find((o: any) => o.id === orgId);
    const total = (await ctx.storage.listUsers(orgId)).length;
    expect(row0).toMatchObject({ code: "ISPN", totalUsers: total, activeUsers: total, suspendedAt: null });

    const t0 = Date.now();
    const chen = await as("chen");
    const director = await as("director");
    await director.post(`/api/accounts/${ctx.seedResult.userIds.lopez}/deactivate`).expect(200);
    const convo = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [ctx.seedResult.userIds.director] });
    expect(convo.status, JSON.stringify(convo.body)).toBe(201);
    const sent = await chen.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "usage probe text" });
    expect([200, 201], JSON.stringify(sent.body)).toContain(sent.status);

    const after = (await dev.get("/api/dev/org-usage").expect(200)).body;
    const row = after.organizations.find((o: any) => o.id === orgId);
    expect(row.totalUsers).toBe(total);
    expect(row.activeUsers).toBe(total - 1);
    expect(row.messagesInWindow).toBe(row0.messagesInWindow + 1);
    expect(Date.parse(row.lastSignInAt)).toBeGreaterThanOrEqual(t0 - 1000);
    expect(Object.keys(row).sort()).toEqual(["activeUsers", "code", "id", "lastSignInAt", "messagesInWindow", "suspendedAt", "suspendedReason", "totalUsers"]);
    expect(JSON.stringify(after)).not.toContain("usage probe text");
    // An org nobody signed in to has no sign-in to report — null, not a guess.
    const empty = await newOrg(dev, { name: "Quiet Hospital", code: "QUIET" });
    const quiet = (await dev.get("/api/dev/org-usage").expect(200)).body.organizations.find((o: any) => o.id === empty.id);
    expect(quiet).toMatchObject({ totalUsers: 0, activeUsers: 0, lastSignInAt: null, messagesInWindow: 0 });

    expect(await actions(ctx.seedResult.platformOrgId)).toContain("dev.org_usage_read");
    expect((await director.get("/api/dev/org-usage")).status).toBe(403);
  });
});
