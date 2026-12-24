import { afterEach, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { invalidateModules, setModule } from "../server/modules.js";
import { previewRotation } from "../server/services/rotation.js";
import { coverageImpact } from "../server/services/schedule-self-service.js";
import { ensureDemoConsultServices, ensureDemoTenants } from "../server/seed.js";

type Agent = Awaited<ReturnType<typeof login>>["agent"];

/**
 * Schedule self-service — shift/on-call swaps and time-off requests.
 * Everything proved here is REAL: the slot holder actually moves on a swap,
 * an approved time-off actually drops the person from routing, the coverage
 * warning is enforced (not cosmetic), and a synced org refuses a swap.
 */

const TODAY = new Date().toISOString().slice(0, 10);

async function enable(ctx: TestContext, orgId: number) {
  await setModule(orgId, "schedule.selfService", true, null);
  invalidateModules(orgId);
}

/** Make `director` the manual source and add one manual slot pinned to a user. */
async function addPinnedSlot(ctx: TestContext, director: Agent, userId: number, name: string, label: string) {
  await director.patch("/api/oncall/source").send({ source: "manual" });
  const res = await director.post("/api/oncall/manual").send({
    slot: label,
    service: "Hospital Medicine",
    hours: "7a-7p",
    shift: "day",
    providerName: name,
    providerUserId: userId,
  });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

describe("schedule self-service — module gate", () => {
  let ctx: TestContext;
  beforeEach(async () => { ctx = await createTestApp(); });
  afterEach(async () => { await ctx.handle.close(); });

  it("is off by default — the whole surface answers 404 module_disabled", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const r = await chen.get("/api/schedule/self");
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("module_disabled");
    expect((await chen.post("/api/schedule/time-off").send({ startDate: TODAY, endDate: TODAY })).status).toBe(404);
  });
});

describe("schedule self-service — swaps", () => {
  let ctx: TestContext;
  beforeEach(async () => { ctx = await createTestApp(); await enable(ctx, ctx.seedResult.orgId); });
  afterEach(async () => { await ctx.handle.close(); });

  it("request → colleague notified → accept → the slot holder actually moves → audited", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const patelId = ctx.seedResult.userIds.patel!;
    const { agent: director } = await login(ctx.app, { username: "director" });
    const slotId = await addPinnedSlot(ctx, director, chenId, "Dr. Nolan Avery", "Westside 7");

    const { agent: chen } = await login(ctx.app, { username: "chen" });
    ctx.push.sent.length = 0;
    const req = await chen.post("/api/schedule/swaps").send({ slotId, toUserId: patelId, note: "family thing" });
    expect(req.status).toBe(201);
    const swapId = req.body.swap.id;
    expect(req.body.swap.status).toBe("pending");
    // The named colleague got a content-free push (no slot/patient detail).
    expect(ctx.push.sent.some((p) => p.userId === patelId && p.title === "Shift swap request")).toBe(true);
    expect(ctx.push.sent.every((p) => !/avery|nolan|westside|family/i.test(p.title))).toBe(true);

    // Only the named colleague may accept.
    const { agent: lopez } = await login(ctx.app, { username: "lopez" });
    expect((await lopez.post(`/api/schedule/swaps/${swapId}/respond`).send({ decision: "accept" })).status).toBe(403);

    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const acc = await patel.post(`/api/schedule/swaps/${swapId}/respond`).send({ decision: "accept" });
    expect(acc.status).toBe(200);
    expect(acc.body.slotMoved).toBe(true);

    // The schedule ACTUALLY changed: the manual slot and the board now name patel.
    const slots = (await director.get("/api/oncall/manual")).body;
    const moved = slots.find((s: any) => s.id === slotId);
    expect(moved.providerUserId).toBe(patelId);
    const board = await director.get("/api/oncall/board");
    const row = board.body.rows.find((r: any) => r.label === "Westside 7");
    expect(row.holderUserId).toBe(patelId);

    // Audited (ids only, no PHI/free-text).
    const audit = await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 200);
    const accept = audit.find((a) => a.action === "schedule.swap_accept");
    expect(accept).toBeTruthy();
    expect(JSON.stringify(accept!.details)).not.toMatch(/family|avery|nolan/i);
    expect(audit.some((a) => a.action === "schedule.swap_request")).toBe(true);
  });

  it("decline leaves the schedule unchanged and tells the requester", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const patelId = ctx.seedResult.userIds.patel!;
    const { agent: director } = await login(ctx.app, { username: "director" });
    const slotId = await addPinnedSlot(ctx, director, chenId, "Dr. Nolan Avery", "Westside 8");
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const swapId = (await chen.post("/api/schedule/swaps").send({ slotId, toUserId: patelId })).body.swap.id;

    const { agent: patel } = await login(ctx.app, { username: "patel" });
    ctx.push.sent.length = 0;
    const dec = await patel.post(`/api/schedule/swaps/${swapId}/respond`).send({ decision: "decline" });
    expect(dec.status).toBe(200);
    expect(dec.body.swap.status).toBe("declined");
    expect(ctx.push.sent.some((p) => p.userId === chenId && p.title === "Shift swap declined")).toBe(true);
    // Slot still chen's.
    const moved = (await director.get("/api/oncall/manual")).body.find((s: any) => s.id === slotId);
    expect(moved.providerUserId).toBe(chenId);
  });

  it("an open offer any eligible colleague can claim moves the slot to the first claimant", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const liuId = ctx.seedResult.userIds.liu!;
    const { agent: director } = await login(ctx.app, { username: "director" });
    const slotId = await addPinnedSlot(ctx, director, chenId, "Dr. Nolan Avery", "Westside 9");
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const swapId = (await chen.post("/api/schedule/swaps").send({ slotId })).body.swap.id; // open

    const { agent: liu } = await login(ctx.app, { username: "liu" });
    const acc = await liu.post(`/api/schedule/swaps/${swapId}/respond`).send({ decision: "accept" });
    expect(acc.status).toBe(200);
    expect(acc.body.swap.toUserId).toBe(liuId);
    const moved = (await director.get("/api/oncall/manual")).body.find((s: any) => s.id === slotId);
    expect(moved.providerUserId).toBe(liuId);
  });

  it("you can only offer a slot you actually hold", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: director } = await login(ctx.app, { username: "director" });
    const slotId = await addPinnedSlot(ctx, director, chenId, "Dr. Nolan Avery", "Westside 10");
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const r = await patel.post("/api/schedule/swaps").send({ slotId, toUserId: ctx.seedResult.userIds.liu });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("not_slot_holder");
  });

  it("refuses a swap on an Amion/Epic-synced org (external schedule is authoritative)", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: director } = await login(ctx.app, { username: "director" });
    const slotId = await addPinnedSlot(ctx, director, chenId, "Dr. Nolan Avery", "Westside 11");
    // Switch the board to Amion.
    expect((await director.patch("/api/oncall/source").send({ source: "amion" })).status).toBe(200);
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const r = await chen.post("/api/schedule/swaps").send({ slotId, toUserId: ctx.seedResult.userIds.patel });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("source_not_manual");
    expect(r.body.source).toBe("amion");
  });
});

describe("schedule self-service — time off", () => {
  let ctx: TestContext;
  beforeEach(async () => { ctx = await createTestApp(); await enable(ctx, ctx.seedResult.orgId); });
  afterEach(async () => { await ctx.handle.close(); });

  it("request → director approves → the person is dropped from admission routing", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const chenHosp = ctx.seedResult.hospitalistIds.chen!;
    // Before: chen is a routable provider.
    const before = await previewRotation(ctx.storage, ctx.seedResult.orgId);
    expect(before!.order.some((h) => h.id === chenHosp)).toBe(true);

    const { agent: chen } = await login(ctx.app, { username: "chen" });
    ctx.push.sent.length = 0;
    const req = await chen.post("/api/schedule/time-off").send({ startDate: TODAY, endDate: TODAY, reason: "PTO" });
    expect(req.status).toBe(201);
    const id = req.body.request.id;
    // The directors were told (content-free).
    const directorId = ctx.seedResult.userIds.director!;
    expect(ctx.push.sent.some((p) => p.userId === directorId && p.title === "Time off request")).toBe(true);

    const { agent: director } = await login(ctx.app, { username: "director" });
    const rev = await director.post(`/api/schedule/time-off/${id}/review`).send({ decision: "approve" });
    expect(rev.status).toBe(200);
    expect(rev.body.request.status).toBe("approved");

    // After: chen is no longer routable while the window is current.
    const after = await previewRotation(ctx.storage, ctx.seedResult.orgId);
    expect(after!.order.some((h) => h.id === chenHosp)).toBe(false);

    const audit = await ctx.storage.listAuditLogs(ctx.seedResult.orgId, 200);
    expect(audit.some((a) => a.action === "schedule.timeoff_approve")).toBe(true);
    // The reason never reached an audit detail.
    expect(audit.every((a) => !/PTO/i.test(JSON.stringify(a.details)))).toBe(true);
  });

  it("decline does not affect routing", async () => {
    const chenHosp = ctx.seedResult.hospitalistIds.chen!;
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const id = (await chen.post("/api/schedule/time-off").send({ startDate: TODAY, endDate: TODAY })).body.request.id;
    const { agent: director } = await login(ctx.app, { username: "director" });
    const rev = await director.post(`/api/schedule/time-off/${id}/review`).send({ decision: "decline" });
    expect(rev.status).toBe(200);
    expect(rev.body.request.status).toBe("declined");
    const after = await previewRotation(ctx.storage, ctx.seedResult.orgId);
    expect(after!.order.some((h) => h.id === chenHosp)).toBe(true);
  });

  it("a hospitalist cannot approve — only a director", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const id = (await chen.post("/api/schedule/time-off").send({ startDate: TODAY, endDate: TODAY })).body.request.id;
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    expect((await patel.post(`/api/schedule/time-off/${id}/review`).send({ decision: "approve" })).status).toBe(403);
    expect((await patel.get("/api/schedule/approvals")).status).toBe(403);
  });
});

describe("schedule self-service — coverage guardrail", () => {
  let ctx: TestContext;
  beforeEach(async () => { ctx = await createTestApp(); await enable(ctx, ctx.seedResult.orgId); });
  afterEach(async () => { await ctx.handle.close(); });

  it("warns (and blocks until confirmed) when approving would leave a consult service with nobody", async () => {
    // lopez is the on-call for GI with NO backup (seed): approving his time off
    // would leave GI uncovered.
    await ensureDemoConsultServices(ctx.storage, ctx.seedResult.orgId);
    const lopezId = ctx.seedResult.userIds.lopez!;
    const impact = await coverageImpact(ctx.storage, ctx.seedResult.orgId, lopezId);
    expect(impact.any).toBe(true);
    expect(impact.uncoveredServices.some((s) => /GI/i.test(s.name))).toBe(true);

    const { agent: lopez } = await login(ctx.app, { username: "lopez" });
    const id = (await lopez.post("/api/schedule/time-off").send({ startDate: TODAY, endDate: TODAY })).body.request.id;
    const { agent: director } = await login(ctx.app, { username: "director" });

    // The approvals surface carries the warning up front.
    const approvals = await director.get("/api/schedule/approvals");
    const row = approvals.body.pending.find((p: any) => p.request.id === id);
    expect(row.warning.any).toBe(true);
    expect(row.warning.uncoveredServices.length).toBeGreaterThan(0);

    // Approving without confirm is REFUSED with the warning.
    const blocked = await director.post(`/api/schedule/time-off/${id}/review`).send({ decision: "approve" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe("coverage_warning");
    expect(blocked.body.warning.uncoveredServices.length).toBeGreaterThan(0);
    // Still pending — nothing changed.
    expect((await ctx.storage.getTimeOff(ctx.seedResult.orgId, id))!.status).toBe("pending");

    // With confirm it goes through, audited as having overridden the warning.
    const okRev = await director.post(`/api/schedule/time-off/${id}/review`).send({ decision: "approve", confirm: true });
    expect(okRev.status).toBe(200);
    expect(okRev.body.request.status).toBe("approved");
    expect(okRev.body.warning.any).toBe(true);
  });

  it("warns when approving would leave the round-robin pool empty", async () => {
    const orgId = ctx.seedResult.orgId;
    const chenId = ctx.seedResult.userIds.chen!;
    const chenHosp = ctx.seedResult.hospitalistIds.chen!;
    // Take everyone off shift except chen → chen is the only routable provider.
    await ctx.storage.bulkSetWorking(orgId, false);
    await ctx.storage.updateHospitalist(orgId, chenHosp, { working: true });
    const impact = await coverageImpact(ctx.storage, orgId, chenId);
    expect(impact.rotationLeftEmpty).toBe(true);
    expect(impact.any).toBe(true);
  });
});

describe("schedule self-service — tenant isolation", () => {
  let ctx: TestContext;
  beforeEach(async () => { ctx = await createTestApp(); });
  afterEach(async () => { await ctx.handle.close(); });

  it("a swap of another tenant answers like one that does not exist", async () => {
    await enable(ctx, ctx.seedResult.orgId);
    await ensureDemoTenants(ctx.storage);
    const hospOrg = (await ctx.storage.getOrganizationByCode("HOSP"))!;
    await enable(ctx, hospOrg.id);

    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: director } = await login(ctx.app, { username: "director", orgCode: "ISPN" });
    const slotId = await addPinnedSlot(ctx, director, chenId, "Dr. Nolan Avery", "Westside 12");
    const { agent: chen } = await login(ctx.app, { username: "chen", orgCode: "ISPN" });
    const swapId = (await chen.post("/api/schedule/swaps").send({ slotId, toUserId: ctx.seedResult.userIds.patel })).body.swap.id;

    // A director of the OTHER tenant cannot see or act on it.
    const { agent: other } = await login(ctx.app, { username: "director", orgCode: "HOSP" });
    const resp = await other.post(`/api/schedule/swaps/${swapId}/respond`).send({ decision: "accept" });
    expect(resp.status).toBe(404);
    expect(resp.body.error).toBe("not_found");
    // Their self view never contains the ISPN swap.
    const self = await other.get("/api/schedule/self");
    const all = [...self.body.swaps.outgoing, ...self.body.swaps.incoming, ...self.body.swaps.open];
    expect(all.every((s: any) => s.id !== swapId)).toBe(true);
  });
});
