import { beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { eq } from "drizzle-orm";
import { organizations, users } from "@shared/schema";
import { getDb } from "../server/db.js";
import { readZip } from "../server/services/zip.js";
import { runHospitalDeletionSweep } from "../server/services/hospital-deletion.js";
import { runLeasedTick } from "../server/services/job-leases.js";
import { createTestApp, login, type TestContext } from "./helpers.js";

/**
 * The owner's console (audit package 4): operator roles enforced by the
 * server, read-only view-as, scheduled hospital deletion with a hand-back
 * export, the business home page, paged lists, job health, and the smaller
 * truths (sign-out for a person, active = signed in recently).
 */

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestApp();
});

const devLogin = () => login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
const as = async (username: string, orgCode = "ISPN") => (await login(ctx.app, { username, orgCode })).agent;
const platformId = async () => (await ctx.storage.getOrganizationByCode("DOCTURN"))!.id;

/** Create an operator with `operatorRole`, sign them in and replace the one-time password. */
async function operator(username: string, operatorRole?: string) {
  const { agent: owner } = await devLogin();
  const made = await owner
    .post("/api/dev/users")
    .send({ organizationId: await platformId(), role: "developer", displayName: "Op " + username, username, ...(operatorRole ? { operatorRole } : {}) });
  expect(made.status).toBe(201);
  const agent = supertest.agent(ctx.app);
  await agent.post("/api/login").send({ orgCode: "DOCTURN", username, password: made.body.temporaryPassword }).expect(200);
  await agent.patch("/api/account/password").send({ currentPassword: made.body.temporaryPassword, newPassword: "Op-Strong-Pass-" + username }).expect(200);
  return { agent, id: made.body.id as number };
}

describe("operator roles are enforced by the server (13, 32, 66, 121, 133)", () => {
  it("the seeded 'dev' account is an Owner; a new operator gets the role picked, Read-only if none", async () => {
    const { agent } = await devLogin();
    expect((await agent.get("/api/dev/me").expect(200)).body).toMatchObject({ operatorRole: "owner", label: "Owner" });
    const ro = await operator("ro.default");
    expect((await ro.agent.get("/api/dev/me").expect(200)).body.operatorRole).toBe("readonly");
  });

  it("Billing: invoices and website requests yes; hospital list read-only; people, view-as and features no", async () => {
    const { agent } = await operator("bill.one", "billing");
    await agent.get("/api/dev/billing/invoices").expect(200);
    await agent.get("/api/dev/purchase-requests").expect(200);
    await agent.get("/api/dev/hospitals").expect(200);
    const ispn = (await ctx.storage.getOrganizationByCode("ISPN"))!;
    const refused = await agent.patch(`/api/dev/organizations/${ispn.id}`).send({ name: "Renamed" });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("operator_forbidden");
    expect(refused.body.message).toMatch(/Billing/);
    expect((await agent.get("/api/dev/people")).status).toBe(403);
    expect((await agent.post("/api/dev/impersonate").send({ userId: ctx.seedResult.userIds.chen, reason: "checking a bill" })).status).toBe(403);
    expect((await agent.patch(`/api/dev/modules/${ispn.id}`).send({ id: "broadcasts", enabled: false })).status).toBe(403);
    expect((await agent.post(`/api/accounts/${ctx.seedResult.userIds.chen}/reset-password`).send({})).status).toBe(403);
  });

  it("Support: reset a clinician's password and sign them out; no deletes, no feature or billing changes", async () => {
    const { agent } = await operator("sup.one", "support");
    const chen = ctx.seedResult.userIds.chen!;
    const reset = await agent.post(`/api/accounts/${chen}/reset-password`).send({});
    expect(reset.status).toBe(200);
    await agent.post(`/api/accounts/${chen}/sessions/revoke-all`).send({}).expect(200);
    await agent.get("/api/dev/people?q=avery").expect(200);
    expect((await agent.post(`/api/accounts/${chen}/deactivate`).send({})).status).toBe(403);
    expect((await agent.delete(`/api/dev/users/${chen}`)).status).toBe(403);
    const ispn = (await ctx.storage.getOrganizationByCode("ISPN"))!;
    expect((await agent.patch(`/api/dev/modules/${ispn.id}`).send({ id: "broadcasts", enabled: false })).status).toBe(403);
    expect((await agent.post("/api/dev/billing/plans").send({ name: "x" })).status).toBe(403);
    expect((await agent.post(`/api/dev/organizations/${ispn.id}/schedule-deletion`).send({ confirmCode: "ISPN" })).status).toBe(403);
    // A refused attempt is on the record, ids only.
    const trail = await ctx.storage.listAuditLogs(await platformId(), 50);
    expect(trail.some((a) => a.action === "dev.operator_refused")).toBe(true);
  });

  it("Read-only: sees lists, changes nothing, and never receives contact details", async () => {
    const { agent } = await operator("ro.one", "readonly");
    await supertest(ctx.app).post("/api/public/purchase-request").send({
      organizationName: "Contact Test Hospital", contactName: "Pat Buyer", email: "pat@example.org", phone: "555-0100", seats: 10, term: "annual", agreeTerms: true,
    }).expect(201);
    const list = await agent.get("/api/dev/purchase-requests").expect(200);
    const row = list.body.requests.find((r: { organizationName: string }) => r.organizationName === "Contact Test Hospital");
    expect(row).toBeTruthy();
    expect(row.email).toBeNull();
    expect(row.phone).toBeNull();
    // The Owner does see them.
    const { agent: owner } = await devLogin();
    const full = (await owner.get("/api/dev/purchase-requests").expect(200)).body.requests.find((r: { organizationName: string }) => r.organizationName === "Contact Test Hospital");
    expect(full.email).toBe("pat@example.org");
    expect((await agent.patch(`/api/dev/purchase-requests/${row.id}`).send({ status: "contacted" })).status).toBe(403);
    // Batched reads are reads for every operator role, and stay redacted inside.
    const batch = await agent.post("/api/batch").send({ paths: ["/api/dev/purchase-requests", "/api/dev/hospitals"] });
    expect(batch.status).toBe(200);
    expect(batch.body.results.map((r: { status: number }) => r.status)).toEqual([200, 200]);
    const inner = batch.body.results[0].body.requests.find((r: { organizationName: string }) => r.organizationName === "Contact Test Hospital");
    expect(inner.email).toBeNull();
    expect((await agent.post("/api/dev/organizations").send({ name: "Nope Hospital" })).status).toBe(403);
  });

  it("only an Owner manages operators; nobody else can reset, sign out, deactivate or view as an Owner", async () => {
    const sup = await operator("sup.two", "support");
    const devId = ctx.seedResult.userIds.dev!;
    for (const path of ["reset-password", "reset-mfa", "sessions/revoke-all", "deactivate"]) {
      expect((await sup.agent.post(`/api/accounts/${devId}/${path}`).send({})).status, path).toBe(403);
    }
    expect((await sup.agent.post("/api/dev/impersonate").send({ userId: devId, reason: "looking around" })).status).toBe(403);
    expect((await sup.agent.patch(`/api/dev/operators/${devId}`).send({ operatorRole: "readonly" })).status).toBe(403);
    expect((await sup.agent.post("/api/dev/users").send({ organizationId: await platformId(), role: "developer", displayName: "X", username: "sneaky.op", operatorRole: "owner" })).status).toBe(403);
    // The owner is still fine.
    const { agent: owner } = await devLogin();
    await owner.get("/api/dev/me").expect(200);
  });

  it("the last active Owner can never be demoted or deactivated", async () => {
    const { agent: owner } = await devLogin();
    const second = await operator("owner.two", "owner");
    const devId = ctx.seedResult.userIds.dev!;
    // With two Owners, one may demote the other…
    await owner.patch(`/api/dev/operators/${second.id}`).send({ operatorRole: "billing" }).expect(200);
    // …and now 'dev' is the only Owner: a self-change is refused, and nobody else can.
    expect((await owner.patch(`/api/dev/operators/${devId}`).send({ operatorRole: "readonly" })).status).toBe(409);
    expect((await second.agent.post(`/api/accounts/${devId}/deactivate`).send({})).status).toBe(403);
    // Promote back; with two Owners one may deactivate the other…
    await owner.patch(`/api/dev/operators/${second.id}`).send({ operatorRole: "owner" }).expect(200);
    await second.agent.post(`/api/accounts/${devId}/deactivate`).send({}).expect(200);
    // …and now 'second' is the last active Owner: still an Owner, and the
    // only account that could change that is itself, which is refused.
    const row = (await getDb().select().from(users).where(eq(users.id, second.id)))[0]!;
    expect(row.operatorRole).toBe("owner");
    expect((await second.agent.patch(`/api/dev/operators/${second.id}`).send({ operatorRole: "billing" })).status).toBe(409);
    // Restore dev for the rest of the file.
    await second.agent.post(`/api/accounts/${devId}/reactivate`).send({}).expect(200);
  });
});

describe("view-as is read-only, needs a reason, and records the operator as the actor (14, 118, 121)", () => {
  it("refuses to start without a reason", async () => {
    const { agent } = await devLogin();
    const r = await agent.post("/api/dev/impersonate").send({ userId: ctx.seedResult.userIds.patel });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("reason_required");
    const ispn = (await ctx.storage.getOrganizationByCode("ISPN"))!;
    expect((await agent.post("/api/dev/manage-org").send({ orgId: ispn.id })).status).toBe(400);
  });

  it("refuses every write, marks nothing read, and files rows with operator = actor, clinician = subject", async () => {
    const devId = ctx.seedResult.userIds.dev!;
    const patelId = ctx.seedResult.userIds.patel!;
    const director = await as("director");
    const convo = await director.post("/api/messaging/conversations").send({ type: "direct", participantIds: [patelId] });
    expect(convo.status).toBeLessThan(300);
    const sent = await director.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "STAT check K+", priority: "stat" });
    expect(sent.status).toBe(201);

    const { agent } = await devLogin();
    await agent.post("/api/dev/impersonate").send({ userId: patelId, reason: "Support request: cannot see messages" }).expect(200);
    await agent.get(`/api/messaging/conversations/${convo.body.id}/messages`).expect(200);
    // A read receipt is answered but changes nothing.
    await agent.post("/api/messaging/messages/mark-read").send({ messageIds: [sent.body.id] }).expect(204);
    const ack = await agent.post("/api/messaging/messages/ack").send({ messageIds: [sent.body.id] });
    expect(ack.status).toBe(403);
    expect(ack.body.error).toBe("view_only");
    expect(ack.body.message).toMatch(/read-only/);
    const send = await agent.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "sent as patel" });
    expect(send.status).toBe(403);
    // Batched reads (how the app loads its screens) still work while viewing.
    const batch = await agent.post("/api/batch").send({ paths: ["/api/patients", "/api/messaging/conversations"] });
    expect(batch.status).toBe(200);
    expect(batch.body.results.map((r: { status: number }) => r.status)).toEqual([200, 200]);
    // The way back still works.
    const back = await agent.post("/api/dev/impersonate/stop").send({});
    expect(back.status).toBe(200);
    expect(back.body.id).toBe(devId);

    // Patel still has the message unread and unacknowledged.
    const patel = await as("patel");
    const list = (await patel.get("/api/messaging/conversations").expect(200)).body as Array<{ id: number; unreadCount?: number; unread?: number }>;
    const c = list.find((x) => x.id === convo.body.id)!;
    expect(c.unreadCount ?? c.unread).toBe(1);

    // Rows written while viewing: actor = operator, subject = patel.
    const audit = await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 50);
    const start = audit.find((a) => a.action === "dev.impersonate" && a.resourceId === patelId)!;
    expect(start.details).toMatchObject({ reason: "Support request: cannot see messages", readOnly: true });
    const phi = await ctx.storage.listPhiAccess(ctx.seedResult.orgId, 50);
    const read = phi.find((p) => p.resource === "conversation-messages" && p.subjectUserId === patelId);
    expect(read, "PHI read while viewing").toBeTruthy();
    expect(read!.userId).toBe(devId);
    expect(read!.impersonatorUserId).toBe(devId);
  });
});

describe("hospital deletion: export, 7-day grace, cancel, invoices kept (25, 120, 123, 73)", () => {
  async function makeHospitalWithData(code: string) {
    const { agent: owner } = await devLogin();
    const made = await owner.post("/api/dev/organizations").send({ name: code + " General", code, state: "TX", director: { displayName: "Dr. First", username: "first." + code.toLowerCase() } });
    expect(made.status).toBe(201);
    // Texas, not UTC and not New York (45).
    expect(made.body.timezone).toBe("America/Chicago");
    const orgId = made.body.id as number;
    await ctx.storage.createPatient({ organizationId: orgId, initials: "QQ", roomNumber: "9", issueSummary: "", status: "waiting" } as never);
    return { owner, orgId, director: made.body.director };
  }

  it("immediate delete is refused for a hospital with patients; the export carries its records", async () => {
    const { owner, orgId } = await makeHospitalWithData("DELA");
    const now = await owner.delete(`/api/dev/organizations/${orgId}`).send({ confirmName: "DELA General", force: true });
    expect(now.status).toBe(409);
    expect(now.body.error).toBe("schedule_deletion_instead");
    const exp = await owner.get(`/api/dev/organizations/${orgId}/export`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(exp.status).toBe(200);
    expect(exp.headers["content-type"]).toMatch(/zip/);
    const files = readZip(exp.body as Buffer);
    for (const f of ["people.csv", "patients.csv", "messages.csv", "consults.csv", "audit-trail.csv", "invoices.csv", "README.txt"]) {
      expect(files.has(f), f).toBe(true);
    }
    expect(files.get("people.csv")!.toString()).toMatch(/first\.dela/);
    expect(files.get("patients.csv")!.toString()).toMatch(/QQ/);
    const trail = await ctx.storage.listAuditLogs(orgId, 20);
    expect(trail.some((a) => a.action === "dev.org_export" && a.riskLevel === "high")).toBe(true);
  });

  it("scheduling needs the typed code, suspends at once, can be cancelled", async () => {
    const { owner, orgId, director } = await makeHospitalWithData("DELB");
    expect((await owner.post(`/api/dev/organizations/${orgId}/schedule-deletion`).send({ confirmCode: "WRONG" })).status).toBe(400);
    const s = await owner.post(`/api/dev/organizations/${orgId}/schedule-deletion`).send({ confirmCode: "delb" });
    expect(s.status).toBe(200);
    const due = new Date(s.body.deletionDueAt).getTime();
    expect(due - Date.now()).toBeGreaterThan(6.9 * 86400_000);
    // Suspended: the director cannot sign in.
    const r = await supertest(ctx.app).post("/api/login").send({ orgCode: "DELB", username: director.username, password: director.temporaryPassword });
    expect(r.status).toBe(403);
    const c = await owner.post(`/api/dev/organizations/${orgId}/cancel-deletion`).send({});
    expect(c.body).toMatchObject({ ok: true, wasScheduled: true, suspended: false });
    const org = (await getDb().select().from(organizations).where(eq(organizations.id, orgId)))[0]!;
    expect(org.deletionDueAt).toBeNull();
    expect(org.suspendedAt).toBeNull();
  });

  it("at the end of the grace period an invoiced hospital is erased; its invoices stay listed", async () => {
    const { owner, orgId } = await makeHospitalWithData("DELC");
    // An issued invoice, written directly (the billing flow has its own tests).
    await getDb().execute(
      `insert into billing_invoices (organization_id, number, period_start, period_end, currency, lines, subtotal_cents, total_cents, status, issued_at, due_on)
       values (${orgId}, 'DT-TEST-77', '2026-11-01', '2026-11-30', 'usd', '[]'::jsonb, 5000, 5000, 'issued', now(), '2026-12-01')` as never,
    );
    await owner.post(`/api/dev/organizations/${orgId}/schedule-deletion`).send({ confirmCode: "DELC" }).expect(200);
    // Not yet due: nothing happens.
    await runHospitalDeletionSweep(new Date());
    expect(await ctx.storage.getOrganization(orgId)).toBeTruthy();
    const r = await runHospitalDeletionSweep(new Date(Date.now() + 8 * 86400_000));
    expect(r.erased).toBe(1);
    expect(await ctx.storage.getOrganization(orgId)).toBeUndefined();
    const kept = (await owner.get("/api/dev/billing/retained-invoices").expect(200)).body.invoices;
    expect(kept.find((i: { number: string }) => i.number === "DT-TEST-77")).toMatchObject({ hospital: "DELC General", hospitalCode: "DELC", status: "issued" });
    const archive = await ctx.storage.listRetainedComplianceRecords(orgId);
    expect(archive.some((a) => a.action === "dev.org_delete" && a.organizationCode === "DELC")).toBe(true);
  });
});

describe("home page, lists, job health and the smaller truths", () => {
  it("overview: hospitals by status, people, money, renewals, website requests, needs attention", async () => {
    const { agent } = await devLogin();
    const o = (await agent.get("/api/dev/overview").expect(200)).body;
    expect(o.hospitals.total).toBeGreaterThanOrEqual(1);
    expect(o.hospitals).toHaveProperty("suspended");
    expect(o.people).toHaveProperty("signedIn30Days");
    expect(o.people).toHaveProperty("notDeactivated");
    expect(o).toHaveProperty("money");
    expect(Array.isArray(o.renewals)).toBe(true);
    expect(o.newWebsiteRequests).toBeGreaterThanOrEqual(1);
    expect(o.attention.some((a: { kind: string }) => a.kind === "website")).toBe(true);
    // No platform org in the counts, no raw ids or module names in the text.
    for (const a of o.attention) expect(a.text).not.toMatch(/organizationId|module_|\.[a-z]+[A-Z]/);
  });

  it("hospital and people lists are paged and searched on the server", async () => {
    const { agent } = await devLogin();
    const h = (await agent.get("/api/dev/hospitals?size=1&page=1&sort=name").expect(200)).body;
    expect(h.hospitals.length).toBe(1);
    expect(h.total).toBeGreaterThanOrEqual(1);
    expect(h.hospitals.every((x: { code: string }) => x.code !== "DOCTURN")).toBe(true);
    const p = (await agent.get("/api/dev/people?q=avery&size=5").expect(200)).body;
    expect(p.people.map((x: { username: string }) => x.username)).toContain("chen");
    expect(p.people.every((x: { role: string }) => x.role !== "developer")).toBe(true);
    const ispn = (await ctx.storage.getOrganizationByCode("ISPN"))!;
    const t = (await agent.get(`/api/dev/organizations/${ispn.id}/trail?size=5`).expect(200)).body;
    expect(t.rows.length).toBeLessThanOrEqual(5);
    for (const row of t.rows) expect(row.what).not.toMatch(/^[a-z_]+\.[a-z_]+$/);
  });

  it("a failed background run is recorded with time and count, and shows on the home page", async () => {
    await runLeasedTick("stat-escalation", 1, () => { throw new Error("boom"); }, "test-holder");
    const { agent } = await devLogin();
    const jobs = (await agent.get("/api/dev/jobs").expect(200)).body.jobs;
    const j = jobs.find((x: { name: string }) => x.name === "stat-escalation");
    expect(j.failuresInARow).toBe(1);
    expect(j.lastFailureAt).toBeTruthy();
    const o = (await agent.get("/api/dev/overview").expect(200)).body;
    expect(o.attention.some((a: { kind: string; text: string }) => a.kind === "job" && /STAT/.test(a.text))).toBe(true);
  });

  it("the operator can sign a person out even with the hospital's session-policy feature off (30)", async () => {
    const { agent } = await devLogin();
    const r = await agent.post(`/api/accounts/${ctx.seedResult.userIds.lopez}/sessions/revoke-all`).send({});
    expect(r.status).toBe(200);
  });

  it("a module change is announced to the hospital's open apps (17)", async () => {
    const { agent } = await devLogin();
    const ispn = (await ctx.storage.getOrganizationByCode("ISPN"))!;
    const before = (ctx.ws as unknown as { broadcasts?: unknown[] }).broadcasts?.length ?? 0;
    await agent.patch(`/api/dev/modules/${ispn.id}`).send({ id: "broadcasts", enabled: false }).expect(200);
    await agent.patch(`/api/dev/modules/${ispn.id}`).send({ id: "broadcasts", enabled: true }).expect(200);
    const sent = JSON.stringify((ctx.ws as unknown as { broadcasts?: unknown[] }).broadcasts?.slice(before) ?? ctx.ws);
    expect(sent).toMatch(/MODULES_UPDATED/);
  });

  it("console reads of purchase requests and invoices are audited (122)", async () => {
    const { agent } = await devLogin();
    await agent.get("/api/dev/purchase-requests").expect(200);
    await agent.get("/api/dev/billing/invoices").expect(200);
    const trail = await ctx.storage.listAuditLogs(await platformId(), 30);
    expect(trail.some((a) => a.action === "dev.purchase_requests_read")).toBe(true);
    expect(trail.some((a) => a.action === "dev.invoices_read")).toBe(true);
  });

  it("hosting settings say which, where and whether set, never the value (24, 41)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_should_never_be_shown";
    const { agent } = await devLogin();
    const r = (await agent.get("/api/dev/hosting-settings").expect(200)).body;
    expect(r.where).toMatch(/render/i);
    expect(JSON.stringify(r)).not.toMatch(/sk_test_should_never_be_shown/);
    expect(r.settings.find((s: { label: string }) => /Stripe/.test(s.label))).toHaveProperty("set");
    delete process.env.STRIPE_SECRET_KEY;
  });
});

describe("the console stays quick at 50 hospitals and 2,000 people (20, 38)", () => {
  it("server-side search, paging and sorting answer in under a second", async () => {
    const db = getDb();
    const made: number[] = [];
    for (let i = 0; i < 50; i++) {
      const org = await ctx.storage.createOrganization({
        name: `Scale ${["Regional", "Community", "Memorial", "General"][i % 4]} Hospital ${String(i).padStart(2, "0")}`,
        code: "SC" + String(i).padStart(3, "0"), city: "Austin", state: "TX", timezone: "America/Chicago",
        assignmentTimeoutMin: 10, roundRobinShiftTypes: ["day", "night"], rotationMode: "lowest_census", rotationIndex: 0,
      });
      made.push(org.id);
    }
    const rows = [];
    for (let k = 0; k < 2000; k++) {
      rows.push({ organizationId: made[k % 50]!, username: `scale.user${k}`, passwordHash: "x", role: (["hospitalist", "er_doctor", "staff", "director"] as const)[k % 4]!, displayName: `Dr. Scale Person ${k}` });
    }
    for (let i = 0; i < rows.length; i += 500) await db.insert(users).values(rows.slice(i, i + 500));
    const { agent } = await devLogin();
    const timed = async (path: string) => {
      const t0 = Date.now();
      const r = await agent.get(path).expect(200);
      return { ms: Date.now() - t0, body: r.body };
    };
    const search = await timed("/api/dev/people?q=person%201999&size=25");
    expect(search.body.people.map((p: { username: string }) => p.username)).toContain("scale.user1999");
    expect(search.ms).toBeLessThan(1000);
    const page = await timed("/api/dev/people?size=25&page=40&sort=hospital");
    expect(page.body.people.length).toBe(25);
    expect(page.body.total).toBeGreaterThanOrEqual(2000);
    expect(page.ms).toBeLessThan(1000);
    const hosp = await timed("/api/dev/hospitals?q=memorial&size=25&sort=people");
    expect(hosp.body.total).toBeGreaterThanOrEqual(12);
    expect(hosp.body.hospitals.length).toBeLessThanOrEqual(25);
    expect(hosp.ms).toBeLessThan(1000);
    const home = await timed("/api/dev/overview");
    expect(home.body.hospitals.total).toBeGreaterThanOrEqual(50);
    expect(home.ms).toBeLessThan(3000);
  });
});
