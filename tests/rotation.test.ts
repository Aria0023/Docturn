import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { previewNext, selectNext } from "../server/services/rotation.js";
import { runExpirySweep } from "../server/services/assignments.js";

/**
 * Rotation invariants that the routing surfaces (assignment create / reroute,
 * on-call board "Next up", messaging "Next hospitalist") all depend on:
 *
 *  - A reroute with a single eligible provider re-offers them (A.CON-SHO-28).
 *  - Routing NEVER changes a cap: when everyone routable is full it picks
 *    nobody, and the directors decide.
 *  - previewNext applies the same eligibility (shift + census < cap) as
 *    selectNext, so "Next up" is the provider who actually gets the next
 *    patient (A.CON-SHO-29).
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
});
afterEach(async () => {
  await ctx.handle.close();
});

const orgId = () => ctx.seedResult.orgId;
const hid = (key: string) => ctx.seedResult.hospitalistIds[key]!;

async function hosp(id: number) {
  return (await ctx.storage.getHospitalist(orgId(), id))!;
}
async function setHosp(id: number, patch: Record<string, unknown>) {
  await ctx.storage.updateHospitalist(orgId(), id, patch);
}
/** Leave only `keys` working. */
async function onlyWorking(...keys: string[]) {
  const keep = new Set(keys.map(hid));
  for (const h of await ctx.storage.listHospitalists(orgId())) {
    await setHosp(h.id, { working: keep.has(h.id) });
  }
}
async function capReliefAudits() {
  return (await ctx.storage.listAuditLogs(orgId(), 500)).filter((r) => r.action === "rotation.cap_relief");
}

async function createPatient(initials = "RT") {
  const { agent } = await login(ctx.app, { username: "er.doc" });
  const res = await agent.post("/api/patients").send({ initials, roomNumber: "7", issueSummary: "rotation test" });
  expect(res.status).toBe(201);
  return { agent, patient: res.body as { id: number } };
}

describe("selectNext — reroute with a single eligible provider (A.CON-SHO-28)", () => {
  it("re-offers the excluded provider instead of raising caps", async () => {
    await onlyWorking("chen");
    const before = await hosp(hid("chen"));

    const pick = await selectNext(ctx.storage, orgId(), { excludeHospitalistId: hid("chen") });
    expect(pick?.id).toBe(hid("chen"));

    const after = await hosp(hid("chen"));
    expect(after.patientCap).toBe(before.patientCap); // not inflated
    expect(await capReliefAudits()).toHaveLength(0);
  });

  it("keeps the cap stable across repeated decline → reroute and expiry → reroute cycles", async () => {
    await onlyWorking("chen");
    await ctx.storage.setOrgSetting(orgId(), "autoReassignOnDecline", true, 1);
    const cap0 = (await hosp(hid("chen"))).patientCap;

    const { agent: er, patient } = await createPatient();
    const created = await er.post("/api/assignments").send({ patientId: patient.id, mode: "round_robin" });
    expect(created.status).toBe(201);
    expect(created.body.hospitalistId).toBe(hid("chen"));

    // Three declines in a row, each rerouting back to the only provider.
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    let current = created.body as { id: number; hospitalistId: number };
    for (let i = 0; i < 3; i++) {
      const rej = await chen.patch(`/api/assignments/${current.id}/reject`);
      expect(rej.status).toBe(200);
      expect(rej.body.reroute).toBeTruthy();
      expect(rej.body.reroute.hospitalistId).toBe(hid("chen"));
      current = rej.body.reroute;
      expect((await hosp(hid("chen"))).patientCap).toBe(cap0);
    }

    // Then an expiry → reroute, same story.
    await ctx.storage.updateAssignment(orgId(), current.id, { expiresAt: new Date(Date.now() - 60_000) });
    const sweep = await runExpirySweep(ctx.storage, new Date());
    expect(sweep).toEqual({ expired: 1, rerouted: 1 });
    expect((await hosp(hid("chen"))).patientCap).toBe(cap0);
    expect(await capReliefAudits()).toHaveLength(0);
  });

  it("still prefers an alternative with capacity over the excluded provider", async () => {
    await onlyWorking("chen", "liu");
    const pick = await selectNext(ctx.storage, orgId(), { excludeHospitalistId: hid("chen") });
    expect(pick?.id).toBe(hid("liu"));
  });

  it("picks nobody, and raises no cap, when everyone routable is full", async () => {
    await onlyWorking("chen", "liu");
    await setHosp(hid("chen"), { currentPatientCount: 12, patientCap: 12 });
    await setHosp(hid("liu"), { currentPatientCount: 12, patientCap: 12 });
    expect(await selectNext(ctx.storage, orgId(), { excludeHospitalistId: hid("chen") })).toBeNull();
    expect((await hosp(hid("chen"))).patientCap).toBe(12);
    expect((await hosp(hid("liu"))).patientCap).toBe(12);
    expect(await capReliefAudits()).toHaveLength(0);
  });
});

describe("selectNext — the swing shift is never drawn from (A.CON-MIN-4)", () => {
  it("does not fall back to a swing-shift provider with room when day and night are full", async () => {
    const working = await ctx.storage.listWorkingHospitalists(orgId());
    for (const h of working) if (h.shiftType !== "swing") await setHosp(h.id, { currentPatientCount: h.patientCap });
    expect(working.filter((h) => h.shiftType === "swing").map((h) => h.id)).toEqual([hid("manukian")]);
    expect(await selectNext(ctx.storage, orgId(), {})).toBeNull();
  });

  it("returns null when nobody is working a routable shift", async () => {
    await onlyWorking("manukian"); // swing only
    expect(await selectNext(ctx.storage, orgId(), {})).toBeNull();
  });
});

describe("previewNext — same eligibility as selectNext (A.CON-SHO-29)", () => {
  it("skips an at-cap provider even when they have the lowest census", async () => {
    // Chen: census 0 but cap 0 → ineligible. Old preview named him anyway.
    await setHosp(hid("chen"), { patientCap: 0 });
    const preview = await previewNext(ctx.storage, orgId());
    expect(preview?.id).not.toBe(hid("chen"));
    // Keane (night, census 1, lowest routable order) is who selectNext picks.
    expect(preview?.id).toBe(hid("kohan"));
    const live = await selectNext(ctx.storage, orgId(), {});
    expect(live?.id).toBe(preview?.id);
  });

  it("never previews an off-shift provider: everyone routable full, or nobody routable → null", async () => {
    await ctx.storage.updateOrganization(orgId(), { roundRobinShiftTypes: ["night"] });
    // Both night providers at cap → nobody, never a day provider with room.
    for (const key of ["kohan", "niculescu"]) await setHosp(hid(key), { currentPatientCount: 12, patientCap: 12 });
    expect(await previewNext(ctx.storage, orgId())).toBeNull();
    expect(await selectNext(ctx.storage, orgId(), {})).toBeNull();

    // Nobody working a routable shift → both answer "no provider".
    await onlyWorking("chen", "manukian");
    expect(await previewNext(ctx.storage, orgId())).toBeNull();
    expect(await selectNext(ctx.storage, orgId(), {})).toBeNull();
  });

  it("uses the same eligible set (same modulus) in sequential mode", async () => {
    await ctx.storage.updateOrganization(orgId(), { rotationMode: "sequential", rotationIndex: 0 });
    // Chen (rotationOrder 0) is at cap; sequential must step over him.
    await setHosp(hid("chen"), { currentPatientCount: 12, patientCap: 12 });
    for (let i = 0; i < 4; i++) {
      const preview = await previewNext(ctx.storage, orgId());
      const live = await selectNext(ctx.storage, orgId(), {});
      expect(live?.id).toBe(preview?.id);
      expect(live?.id).not.toBe(hid("chen"));
    }
  });

  it("is honoured by the board 'Next up' row and the messaging picker", async () => {
    await setHosp(hid("chen"), { patientCap: 0 });
    const { agent: director } = await login(ctx.app, { username: "director" });
    const board = await director.get("/api/oncall/board");
    expect(board.status).toBe(200);
    const next = (board.body.rows as Array<{ kind: string; holderUserId: number }>).find((r) => r.kind === "next_hospitalist");
    expect(next?.holderUserId).toBe(ctx.seedResult.userIds.kohan);

    const targets = await director.get("/api/messaging/on-call-targets");
    expect(targets.status).toBe(200);
    const target = (targets.body as Array<{ kind: string; userId: number }>).find((t) => t.kind === "next_hospitalist");
    expect(target?.userId).toBe(ctx.seedResult.userIds.kohan);

    // And the next round-robin patient really does go there.
    const { agent: er, patient } = await createPatient();
    const res = await er.post("/api/assignments").send({ patientId: patient.id, mode: "round_robin" });
    expect(res.status).toBe(201);
    expect(res.body.hospitalistId).toBe(hid("kohan"));
  });
});

/**
 * GET /api/rotation/next — the single source every client "Next up" surface
 * reads (Director "Next up" card, ER intake Quick hint, hospitalist position
 * chip). It must name exactly who the next round-robin patient goes to, so it
 * is built from the same planner as selectNext — never from a client-side
 * "lowest census among everyone working" guess (A.CON-SHO-29, client half).
 */
describe("GET /api/rotation/next — the client's 'Next up' source (A.CON-SHO-29)", () => {
  type Preview = {
    mode: string;
    shiftTypes: string[];
    allAtCap: boolean;
    next: { hospitalistId: number; userId: number; displayName: string | null; shiftType: string; census: number; cap: number } | null;
    order: number[];
  };

  it("skips the at-cap lowest-census provider and matches the board, the picker and the real pick", async () => {
    // The seed leaves one request waiting on chen; a waiting request counts
    // toward "lowest census", so settle it to test the census rule on its own.
    for (const a of await ctx.storage.listAssignments(ctx.seedResult.orgId)) {
      if (a.status === "pending") await ctx.storage.updateAssignment(ctx.seedResult.orgId, a.id, { status: "cancelled", resolvedAt: new Date() });
    }
    // The finding's repro: Dawson (liu) 2/2, everyone else 6/12.
    for (const h of await ctx.storage.listHospitalists(orgId())) {
      await setHosp(h.id, h.id === hid("liu") ? { currentPatientCount: 2, patientCap: 2 } : { currentPatientCount: 6, patientCap: 12 });
    }
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const res = await er.get("/api/rotation/next");
    expect(res.status).toBe(200);
    const body = res.body as Preview;
    expect(body.mode).toBe("lowest_census");
    expect(body.shiftTypes.sort()).toEqual(["day", "night"]);
    expect(body.allAtCap).toBe(false);
    expect(body.next?.hospitalistId).toBe(hid("chen"));
    expect(body.next?.userId).toBe(ctx.seedResult.userIds.chen);
    expect(body.next?.displayName).toBe("Dr. Nolan Avery");
    expect(body.next).toMatchObject({ census: 6, cap: 12, shiftType: "day" });
    // The ranking never contains the at-cap or the swing-shift provider.
    expect(body.order[0]).toBe(hid("chen"));
    expect(body.order).not.toContain(hid("liu"));
    expect(body.order).not.toContain(hid("manukian"));

    // Same answer as the director's board row and the messaging picker…
    const { agent: director } = await login(ctx.app, { username: "director" });
    const fromDirector = (await director.get("/api/rotation/next").expect(200)).body as Preview;
    expect(fromDirector.next?.hospitalistId).toBe(hid("chen"));
    const board = await director.get("/api/oncall/board").expect(200);
    const row = (board.body.rows as Array<{ kind: string; holderUserId: number }>).find((r) => r.kind === "next_hospitalist");
    expect(row?.holderUserId).toBe(body.next!.userId);

    // …and the patient really goes there.
    const { patient } = await createPatient();
    const created = await er.post("/api/assignments").send({ patientId: patient.id, mode: "round_robin" });
    expect(created.status).toBe(201);
    expect(created.body.hospitalistId).toBe(body.next!.hospitalistId);
  });

  it("counts waiting requests: a burst of admissions spreads out instead of landing on one provider", async () => {
    for (const h of await ctx.storage.listHospitalists(orgId())) await setHosp(h.id, { currentPatientCount: 3, patientCap: 12 });
    for (const a of await ctx.storage.listAssignments(orgId())) {
      if (a.status === "pending") await ctx.storage.updateAssignment(orgId(), a.id, { status: "cancelled", resolvedAt: new Date() });
    }
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const picked: number[] = [];
    for (let i = 0; i < 4; i++) {
      // The preview names who is next; the real pick agrees; nobody has accepted yet.
      const preview = (await er.get("/api/rotation/next").expect(200)).body as Preview;
      const { patient } = await createPatient("B" + i);
      const created = await er.post("/api/assignments").send({ patientId: patient.id, mode: "round_robin" });
      expect(created.status).toBe(201);
      expect(created.body.hospitalistId).toBe(preview.next!.hospitalistId);
      picked.push(created.body.hospitalistId);
    }
    // Four admissions, four different providers.
    expect(new Set(picked).size).toBe(4);
  });

  it("applies the patient's specialty preference exactly like selectNext when ?specialty= is given", async () => {
    await setHosp(hid("lopez"), { specialty: "Cardiology" }); // census 7 — never lowest
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const generic = (await er.get("/api/rotation/next").expect(200)).body as Preview;
    expect(generic.next?.hospitalistId).toBe(hid("chen"));
    const cardio = (await er.get("/api/rotation/next").query({ specialty: "Cardiology" }).expect(200)).body as Preview;
    expect(cardio.next?.hospitalistId).toBe(hid("lopez"));
    // An unmatched specialty is only a preference → falls back to the general pick.
    const other = (await er.get("/api/rotation/next").query({ specialty: "Dermatology" }).expect(200)).body as Preview;
    expect(other.next?.hospitalistId).toBe(hid("chen"));

    const res = await er.post("/api/patients").send({ initials: "CS", roomNumber: "9", issueSummary: "chest pain", specialty: "Cardiology" });
    expect(res.status).toBe(201);
    const created = await er.post("/api/assignments").send({ patientId: res.body.id, mode: "round_robin" });
    expect(created.status).toBe(201);
    expect(created.body.hospitalistId).toBe(hid("lopez"));
  });

  it("says everyone is at cap, names nobody, and agrees with the live pick", async () => {
    await onlyWorking("chen", "liu", "manukian");
    await setHosp(hid("chen"), { currentPatientCount: 12, patientCap: 12 });
    await setHosp(hid("liu"), { currentPatientCount: 11, patientCap: 11 });
    const { agent: director } = await login(ctx.app, { username: "director" });
    const body = (await director.get("/api/rotation/next").expect(200)).body as Preview;
    expect(body.allAtCap).toBe(true);
    expect(body.next).toBeNull();
    expect(body.order).toEqual([]);
    expect(await selectNext(ctx.storage, orgId(), {})).toBeNull();
    // The director raises one cap: that doctor is next.
    await setHosp(hid("liu"), { patientCap: 12 });
    const after = (await director.get("/api/rotation/next").expect(200)).body as Preview;
    expect(after.allAtCap).toBe(false);
    expect(after.next?.hospitalistId).toBe(hid("liu"));
  });

  it("answers next:null with an empty order when nobody works a round-robin shift", async () => {
    await onlyWorking("manukian"); // swing only
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const body = (await er.get("/api/rotation/next").expect(200)).body as Preview;
    expect(body.next).toBeNull();
    expect(body.order).toEqual([]);
    expect(body.allAtCap).toBe(false);
  });

  it("tracks the persisted cursor in sequential mode (order[0] is always the live pick)", async () => {
    await ctx.storage.updateOrganization(orgId(), { rotationMode: "sequential", rotationIndex: 0 });
    await setHosp(hid("chen"), { currentPatientCount: 12, patientCap: 12 });
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    for (let i = 0; i < 5; i++) {
      const body = (await er.get("/api/rotation/next").expect(200)).body as Preview;
      expect(body.mode).toBe("sequential");
      expect(body.order[0]).toBe(body.next?.hospitalistId);
      const live = await selectNext(ctx.storage, orgId(), {});
      expect(live?.id).toBe(body.next?.hospitalistId);
      expect(live?.id).not.toBe(hid("chen"));
    }
  });

  it("is switched off with routing.assignments (404 module_disabled)", async () => {
    const { agent: dev } = await login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
    await dev.patch(`/api/dev/modules/${orgId()}`).send({ id: "routing.assignments", enabled: false }).expect(200);
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const res = await er.get("/api/rotation/next");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "module_disabled", module: "routing.assignments" });
  });

  it("requires a session", async () => {
    const { default: supertest } = await import("supertest");
    const res = await supertest(ctx.app).get("/api/rotation/next");
    expect(res.status).toBe(401);
  });
});
