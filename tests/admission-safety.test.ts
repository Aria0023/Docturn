import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { runAutoClean } from "../server/services/expiry.js";

/**
 * Admission routing and patient safety (audit package 2): the hourly
 * auto-clean, who may move or withdraw an admission, caps, the reports'
 * accepted / unanswered numbers, off shift, one-call create-and-route,
 * stale-screen cancels, consultants, the sender's name and field limits.
 */
let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
});
afterEach(async () => {
  await ctx.handle.close();
});

const org = () => ctx.seedResult.orgId;
const hid = (k: string) => ctx.seedResult.hospitalistIds[k]!;
const uid = (k: string) => ctx.seedResult.userIds[k]!;
const as = async (username: string) => (await login(ctx.app, { username })).agent;

async function newPatient(er: Awaited<ReturnType<typeof as>>, initials: string) {
  const res = await er.post("/api/patients").send({ initials, roomNumber: "12", issueSummary: "sob" });
  expect(res.status).toBe(201);
  return res.body.id as number;
}
async function sendTo(er: Awaited<ReturnType<typeof as>>, patientId: number, hospitalistKey?: string) {
  const res = await er.post("/api/assignments").send(
    hospitalistKey ? { patientId, mode: "manual", hospitalistId: hid(hospitalistKey) } : { patientId, mode: "round_robin" },
  );
  return res;
}
/** Only these providers on shift (everyone else off), so routing is predictable. */
async function onlyOnShift(keys: string[]) {
  for (const h of await ctx.storage.listHospitalists(org())) {
    await ctx.storage.updateHospitalist(org(), h.id, { working: keys.some((k) => hid(k) === h.id) });
  }
  // The seed's pending SC request sits on chen: clear it so counts are ours.
  const sc = await ctx.storage.activeAssignmentForPatient(org(), ctx.seedResult.patientIds.sc!);
  if (sc) await ctx.storage.updateAssignment(org(), sc.id, { status: "cancelled", endReason: "cancelled" });
}
const framesTo = (userId: number, type: string) =>
  ctx.ws.delivered.filter((d) => d.userIds.includes(userId) && (d.message as { type?: string }).type === type);

describe("auto-clean never removes a patient still being cared for (findings 1, 91, 145)", () => {
  it("keeps an admitted patient with hand-off notes and a care-team thread; removes never-accepted and long-discharged ones", async () => {
    const er = await as("er.doc");
    const chen = await as("chen");
    // Admitted 2 days ago, with notes and a thread.
    const admitted = await newPatient(er, "AD");
    const a = await sendTo(er, admitted, "chen");
    expect((await chen.patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(200);
    await ctx.storage.createHandoff({ organizationId: org(), patientId: admitted, fromUserId: uid("chen"), summary: "watch K", todo: "" });
    const convo = await ctx.storage.createConversation({ organizationId: org(), type: "group", name: "Care team", participantIds: [uid("chen"), uid("er.doc")], patientId: admitted });
    // Never accepted (declined, nothing live), 2 days old.
    const declined = await newPatient(er, "DE");
    const d = await sendTo(er, declined, "patel");
    expect((await (await as("patel")).patch(`/api/assignments/${d.body.id}/reject`)).status).toBe(200);
    // A consult still open, 2 days old, consult only.
    const consultOnly = await newPatient(er, "CO");
    await ctx.storage.updatePatient(org(), consultOnly, { consultOnly: true });
    await ctx.storage.createConsult({ organizationId: org(), patientId: consultOnly, specialty: "Cardiology", consultantUserId: null, status: "requested" });
    // Discharged 2 days ago / discharged an hour ago.
    const goneLong = await newPatient(er, "GL");
    const goneNow = await newPatient(er, "GN");
    const old = new Date(Date.now() - 48 * 3600_000);
    for (const id of [admitted, declined, consultOnly, goneLong, goneNow]) await ctx.storage.updatePatient(org(), id, { createdAt: old });
    await ctx.storage.updatePatient(org(), goneLong, { status: "discharged", dischargedAt: old });
    await ctx.storage.updatePatient(org(), goneNow, { status: "discharged", dischargedAt: new Date(Date.now() - 3600_000) });
    const censusBefore = (await ctx.storage.getHospitalist(org(), hid("chen")))!.currentPatientCount;

    await runAutoClean(24);

    const left = new Set((await ctx.storage.listPatients(org())).map((p) => p.id));
    expect(left.has(admitted)).toBe(true);
    expect(left.has(consultOnly)).toBe(true);
    expect(left.has(goneNow)).toBe(true);
    expect(left.has(declined)).toBe(false);
    expect(left.has(goneLong)).toBe(false);
    expect(await ctx.storage.getConversation(org(), convo.id)).toBeTruthy();
    expect((await ctx.storage.listHandoffs(org())).some((h) => h.patientId === admitted)).toBe(true);
    expect((await ctx.storage.getHospitalist(org(), hid("chen")))!.currentPatientCount).toBe(censusBefore);
  });
});

describe("moving an accepted patient is a director's decision (finding 2)", () => {
  it("refuses the ER physician; a director's move tells both hospitalists", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "RA");
    const a = await sendTo(er, p, "chen");
    expect((await (await as("chen")).patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(200);
    const patelBefore = (await ctx.storage.getHospitalist(org(), hid("patel")))!.currentPatientCount;

    const byEr = await er.patch(`/api/assignments/${a.body.id}/reassign`).send({ hospitalistId: hid("patel"), expectedStatus: "accepted" });
    expect(byEr.status).toBe(403);
    expect((await ctx.storage.getHospitalist(org(), hid("patel")))!.currentPatientCount).toBe(patelBefore);
    // The ER director is not a hospitalist director either.
    const byErDir = await (await as("er.director")).patch(`/api/assignments/${a.body.id}/reassign`).send({ hospitalistId: hid("patel"), expectedStatus: "accepted" });
    expect(byErDir.status).toBe(403);

    ctx.ws.delivered.length = 0;
    ctx.push.sent.length = 0;
    const byDir = await (await as("director")).patch(`/api/assignments/${a.body.id}/reassign`).send({ hospitalistId: hid("patel"), expectedStatus: "accepted" });
    expect(byDir.status).toBe(200);
    expect(byDir.body.reroute.status).toBe("accepted");
    expect((await ctx.storage.getHospitalist(org(), hid("patel")))!.currentPatientCount).toBe(patelBefore + 1);
    const toPatel = framesTo(uid("patel"), "ADMISSION_MOVED");
    const toChen = framesTo(uid("chen"), "ADMISSION_MOVED");
    expect(toPatel.map((f) => (f.message as { direction: string }).direction)).toEqual(["to"]);
    expect(toChen.map((f) => (f.message as { direction: string }).direction)).toEqual(["from"]);
    // Ids only in the frames; content-free pushes to both.
    expect(JSON.stringify(toPatel[0]!.message)).not.toMatch(/RA|sob|"12"/);
    expect(ctx.push.sent.some((x) => x.userId === uid("patel") && x.title === "A patient was transferred to you")).toBe(true);
    expect(ctx.push.sent.some((x) => x.userId === uid("chen") && /moved to another hospitalist/.test(x.title))).toBe(true);
  });

  it("the ER physician may still re-route their own request while it is waiting", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "RP");
    const a = await sendTo(er, p, "chen");
    const re = await er.patch(`/api/assignments/${a.body.id}/reassign`).send({ hospitalistId: hid("patel"), expectedStatus: "pending" });
    expect(re.status).toBe(200);
    expect(re.body.reroute.status).toBe("pending");
  });
});

describe("caps (findings 3, 4)", () => {
  it("requests still waiting count toward the cap; the doctor may still accept over it", async () => {
    await onlyOnShift(["chen", "patel"]);
    // Chen has 1 of 2 and the lowest load; Grant has 8 of 12.
    await ctx.storage.updateHospitalist(org(), hid("chen"), { currentPatientCount: 1, patientCap: 2 });
    await ctx.storage.updateHospitalist(org(), hid("patel"), { currentPatientCount: 8, patientCap: 12 });
    const er = await as("er.doc");
    const to: number[] = [];
    for (const i of [1, 2, 3, 4]) {
      const r = await sendTo(er, await newPatient(er, "C" + i));
      expect(r.status).toBe(201);
      to.push(r.body.hospitalistId);
    }
    // One request fills chen's cap (1 accepted + 1 waiting); the rest go on.
    expect(to.filter((h) => h === hid("chen")).length).toBe(1);
    expect(to.filter((h) => h === hid("patel")).length).toBe(3);
    expect((await ctx.storage.getHospitalist(org(), hid("chen")))!.patientCap).toBe(2);
    // Accepting over the cap is the doctor's own choice: send chen two more by name.
    for (const i of [5, 6]) expect((await sendTo(er, await newPatient(er, "C" + i), "chen")).status).toBe(201);
    const chenIds = (await ctx.storage.listPendingForHospitalist(org(), hid("chen"))).map((a) => a.id);
    expect(chenIds.length).toBe(3);
    const chen = await as("chen");
    for (const id of chenIds) expect((await chen.patch(`/api/assignments/${id}/accept`)).status).toBe(200);
  });

  it("cap relief raises no cap when the send still fails", async () => {
    await onlyOnShift(["chen"]);
    await ctx.storage.updateHospitalist(org(), hid("chen"), { currentPatientCount: 5, patientCap: 2 });
    const er = await as("er.doc");
    for (const i of [1, 2]) {
      const r = await sendTo(er, await newPatient(er, "F" + i));
      expect(r.status).toBe(409);
    }
    expect((await ctx.storage.getHospitalist(org(), hid("chen")))!.patientCap).toBe(2);
    const relief = (await ctx.storage.listAuditLogs(org(), 1000)).filter((r) => r.action === "rotation.cap_relief");
    expect(relief.length).toBe(0);
  });
});

describe("reports (findings 5, 6)", () => {
  async function review() {
    const res = await (await as("director")).get("/api/reports/review?hours=24");
    expect(res.status).toBe(200);
    return res.body as { totals: { accepted: number; unanswered: number }; byHospitalist: Array<{ hospitalist: string; unanswered: number; accepted: number }> };
  }

  it("a discharged patient still counts as accepted", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "DC");
    const a = await sendTo(er, p, "chen");
    const chen = await as("chen");
    expect((await chen.patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(200);
    const before = (await review()).totals.accepted;
    expect((await chen.post(`/api/patients/${p}/discharge`)).status).toBe(200);
    expect((await review()).totals.accepted).toBe(before);
    const er2 = await (await as("er.director")).get("/api/reports/er");
    expect(er2.body.assignments.accepted).toBeGreaterThanOrEqual(1);
  });

  it("handover, a director's re-route, off shift and deactivation are not 'Unanswered'", async () => {
    const er = await as("er.doc");
    const dir = await as("director");
    // Director re-routes a waiting request.
    const r1 = await sendTo(er, await newPatient(er, "U1"), "patel");
    expect((await dir.patch(`/api/assignments/${r1.body.id}/reassign`).send({ hospitalistId: hid("lopez"), expectedStatus: "pending" })).status).toBe(200);
    // Patel ends their shift handing a waiting request to lopez.
    await sendTo(er, await newPatient(er, "U2"), "patel");
    const patel = await as("patel");
    expect((await patel.post("/api/shift/end").send({ coveringUserId: uid("lopez") })).status).toBe(200);
    // Director takes liu off shift with a request waiting.
    await sendTo(er, await newPatient(er, "U3"), "liu");
    expect((await dir.patch(`/api/hospitalists/${hid("liu")}/working-status`).send({ working: false })).status).toBe(200);
    // Gideon is deactivated with a request waiting.
    await sendTo(er, await newPatient(er, "U4"), "gideon");
    expect((await dir.post(`/api/accounts/${uid("gideon")}/deactivate`)).status).toBe(200);

    const rep = await review();
    for (const name of ["Dr. Sara Grant", "Dr. Julia Dawson", "Dr. Dean Gibson"]) {
      const row = rep.byHospitalist.find((x) => x.hospitalist === name);
      expect(row, name).toBeTruthy();
      expect(row!.unanswered, name).toBe(0);
    }
    expect(rep.totals.unanswered).toBe(0);
  });
});

describe("withdraw and correct a waiting request (finding 7)", () => {
  it("the sending ER physician withdraws their own request; the hospitalist is told", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "WD");
    const a = await sendTo(er, p, "chen");
    ctx.ws.delivered.length = 0;
    const w = await er.patch(`/api/assignments/${a.body.id}/withdraw`);
    expect(w.status).toBe(200);
    expect(w.body.status).toBe("cancelled");
    expect(w.body.endReason).toBe("withdrawn");
    expect(framesTo(uid("chen"), "ADMISSION_WITHDRAWN").length).toBe(1);
    expect((await ctx.storage.getPatient(org(), p))!.status).toBe("discharged");
    // Nothing left waiting on chen for it; a second withdraw is refused.
    expect((await ctx.storage.listPendingForHospitalist(org(), hid("chen"))).some((x) => x.patientId === p)).toBe(false);
    expect((await er.patch(`/api/assignments/${a.body.id}/withdraw`)).status).toBe(409);
  });

  it("another ER physician's request is refused; a director may withdraw", async () => {
    const dir = await as("director");
    const p = await newPatient(dir, "DW");
    const a = await sendTo(dir, p, "chen");
    expect((await (await as("er.doc")).patch(`/api/assignments/${a.body.id}/withdraw`)).status).toBe(403);
    expect((await dir.patch(`/api/assignments/${a.body.id}/withdraw`)).status).toBe(200);
  });

  it("the ER physician corrects their own patient's room, complaint and ESI while it waits — not after", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "ED");
    const a = await sendTo(er, p, "chen");
    const fix = await er.patch(`/api/patients/${p}`).send({ roomNumber: "14B", issueSummary: "dyspnea", acuity: 2 });
    expect(fix.status).toBe(200);
    expect(fix.body.roomNumber).toBe("14B");
    expect(fix.body.acuity).toBe(2);
    // Not another field, not another doctor's patient.
    expect((await er.patch(`/api/patients/${p}`).send({ department: "ICU" })).status).toBe(403);
    expect((await er.patch(`/api/patients/${ctx.seedResult.patientIds.sc!}`).send({ roomNumber: "1" })).status).toBe(200); // the seed SC request was sent by er.doc and still waits
    const dirP = await newPatient(await as("director"), "OT");
    expect((await er.patch(`/api/patients/${dirP}`).send({ roomNumber: "1" })).status).toBe(403);
    // Once accepted, a director changes it.
    expect((await (await as("chen")).patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(200);
    const late = await er.patch(`/api/patients/${p}`).send({ roomNumber: "15" });
    expect(late.status).toBe(409);
    expect(late.body.message).toMatch(/director/);
  });
});

describe("off shift releases waiting requests (finding 9)", () => {
  it("a director taking a doctor off shift sends their waiting request to the next eligible doctor", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "OS");
    const a = await sendTo(er, p, "patel");
    const off = await (await as("director")).patch(`/api/hospitalists/${hid("patel")}/working-status`).send({ working: false });
    expect(off.status).toBe(200);
    expect(off.body.releasedRequests).toBe(1);
    const old = await ctx.storage.getAssignment(org(), a.body.id);
    expect(old!.status).toBe("expired");
    expect(old!.endReason).toBe("off_shift");
    const live = await ctx.storage.activeAssignmentForPatient(org(), p);
    expect(live && live.status).toBe("pending");
    expect(live!.hospitalistId).not.toBe(hid("patel"));
    // Patel can no longer accept the old one.
    expect((await (await as("patel")).patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(409);
  });
});

describe("create and route in one call (finding 10)", () => {
  it("a refused send leaves no orphan patient; a resend with the same key does not duplicate", async () => {
    await onlyOnShift([]);
    const er = await as("er.doc");
    const before = (await ctx.storage.listPatients(org())).length;
    const body = { patient: { initials: "XA", roomNumber: "3", issueSummary: "x" }, mode: "round_robin", requestKey: "key-aaaaaaaa-1" };
    const refused = await er.post("/api/admissions/send").send(body);
    expect(refused.status).toBe(409);
    expect((await ctx.storage.listPatients(org())).length).toBe(before);

    await ctx.storage.updateHospitalist(org(), hid("chen"), { working: true });
    const ok = await er.post("/api/admissions/send").send({ ...body, requestKey: "key-bbbbbbbb-2" });
    expect(ok.status).toBe(201);
    expect(ok.body.assignment.status).toBe("pending");
    const again = await er.post("/api/admissions/send").send({ ...body, requestKey: "key-bbbbbbbb-2" });
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(again.body.patient.id).toBe(ok.body.patient.id);
    expect((await ctx.storage.listPatients(org())).length).toBe(before + 1);
  });
});

describe("cap changes (finding 11)", () => {
  it("are audited, and a hospitalist cannot lower their own", async () => {
    const chen = await as("chen");
    const low = await chen.patch(`/api/physicians/${hid("chen")}/capacity`).send({ patientCap: 1 });
    expect(low.status).toBe(403);
    expect(low.body.message).toMatch(/director/);
    expect((await chen.patch(`/api/physicians/${hid("chen")}/capacity`).send({ patientCap: 14 })).status).toBe(200);
    expect((await (await as("director")).patch(`/api/physicians/${hid("chen")}/capacity`).send({ patientCap: 30 })).status).toBe(200);
    const rows = (await ctx.storage.listAuditLogs(org(), 1000)).filter((r) => r.action === "hospitalist.cap");
    expect(rows.map((r) => (r.details as { to: number }).to).sort()).toEqual([14, 30]);
  });
});

describe("a stale screen cannot undo an acceptance (finding 139)", () => {
  it("Cancel and Reassign answer 409 when the request was accepted since; the acceptance stands", async () => {
    const er = await as("er.doc");
    const dir = await as("director");
    const p = await newPatient(er, "ST");
    const a = await sendTo(er, p, "chen");
    expect((await (await as("chen")).patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(200);
    const cancel = await dir.patch(`/api/assignments/${a.body.id}/cancel`).send({ expectedStatus: "pending" });
    expect(cancel.status).toBe(409);
    expect(cancel.body.error).toMatch(/changed a moment ago/);
    const move = await dir.patch(`/api/assignments/${a.body.id}/reassign`).send({ hospitalistId: hid("patel"), expectedStatus: "pending" });
    expect(move.status).toBe(409);
    expect((await ctx.storage.getAssignment(org(), a.body.id))!.status).toBe("accepted");
    expect((await ctx.storage.getPatient(org(), p))!.assignedHospitalistId).toBe(hid("chen"));
    // Without the state it saw, the write is refused outright.
    expect((await dir.patch(`/api/assignments/${a.body.id}/cancel`).send({})).status).toBe(400);
    // With the right state, the cancel works and chen is told.
    ctx.ws.delivered.length = 0;
    expect((await dir.patch(`/api/assignments/${a.body.id}/cancel`).send({ expectedStatus: "accepted" })).status).toBe(200);
    expect(framesTo(uid("chen"), "ADMISSION_MOVED").length).toBe(1);
  });
});

describe("consultants are never offered admissions (finding 42)", () => {
  it("a director adds a consultant; rotation, manual send and 'Next' all leave them out", async () => {
    const dir = await as("director");
    const made = await dir.post("/api/director/hospitalists").send({ username: "carl.cardio", displayName: "Dr. Carl Cardio", role: "consultant", specialty: "Cardiology" });
    expect(made.status).toBe(201);
    expect(made.body.hospitalist.consultantOnly).toBe(true);
    const carlH = made.body.hospitalist.id as number;
    // "All on shift" and a cap with room: still never routed.
    expect((await dir.patch("/api/hospitalists/working-status").send({ all: true })).status).toBe(200);
    await onlyOnShift([]);
    await ctx.storage.updateHospitalist(org(), carlH, { working: true, currentPatientCount: 0 });
    const er = await as("er.doc");
    expect((await sendTo(er, await newPatient(er, "Q1"))).status).toBe(409);
    const manual = await er.post("/api/assignments").send({ patientId: await newPatient(er, "Q2"), mode: "manual", hospitalistId: carlH });
    expect(manual.status).toBe(409);
    expect(manual.body.error).toMatch(/consultant/);
    const next = await dir.get("/api/rotation/next");
    expect(next.body.next == null || next.body.next.id !== carlH).toBe(true);
    // Rotation switch refuses; the People list says consultant.
    expect((await dir.patch(`/api/hospitalists/${carlH}/rotation`).send({ inRotation: true })).status).toBe(409);
    const people = await dir.get("/api/accounts");
    expect(people.body.find((u: { username: string }) => u.username === "carl.cardio").consultantOnly).toBe(true);
    // The directory flags them for the admission pickers.
    const directory = await er.get("/api/physicians/directory");
    expect(directory.body.find((d: { id: number }) => d.id === carlH).consultantOnly).toBe(true);
  });

  it("a director can turn an existing hospitalist into a consultant; waiting requests move on", async () => {
    const er = await as("er.doc");
    const p = await newPatient(er, "TC");
    await sendTo(er, p, "liu");
    const dir = await as("director");
    expect((await dir.patch(`/api/hospitalists/${hid("liu")}/consultant`).send({ consultantOnly: true })).status).toBe(200);
    const live = await ctx.storage.activeAssignmentForPatient(org(), p);
    expect(live!.hospitalistId).not.toBe(hid("liu"));
    // The ER director cannot.
    expect((await (await as("er.director")).patch(`/api/hospitalists/${hid("liu")}/consultant`).send({ consultantOnly: false })).status).toBe(403);
  });
});

describe("the request card names the ER physician who sent it (finding 98)", () => {
  it("GET /api/assignments/pending carries the sender's name", async () => {
    const rows = (await (await as("chen")).get("/api/assignments/pending")).body as Array<{ erDoctorName: string | null }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.erDoctorName).toBe("Dr. Erin Reyes");
    // A care-team member's shared row names the sender too.
    const wu = (await (await as("wu")).get("/api/assignments/pending")).body as Array<{ erDoctorName: string | null }>;
    expect(wu[0]!.erDoctorName).toBe("Dr. Erin Reyes");
  });
});

describe("patient text limits (finding 144)", () => {
  it("a huge field is a 400 with a plain message, on create, create-and-route and edit", async () => {
    const er = await as("er.doc");
    const big = "x".repeat(900_000);
    const r1 = await er.post("/api/patients").send({ initials: "BG", issueSummary: big });
    expect(r1.status).toBe(400);
    expect(r1.body.message).toBe("Chief complaint is too long — 500 characters at most.");
    expect(JSON.stringify(r1.body)).not.toContain("xxxx");
    const r2 = await er.post("/api/patients").send({ initials: "BG", roomNumber: "y".repeat(41) });
    expect(r2.body.message).toMatch(/^Room is too long/);
    const r3 = await er.post("/api/admissions/send").send({ patient: { initials: "BG", specialty: "z".repeat(81) }, mode: "round_robin", requestKey: "key-cccccccc-3" });
    expect(r3.status).toBe(400);
    expect(r3.body.message).toMatch(/^Specialty is too long/);
    const p = await newPatient(er, "OK");
    const r4 = await (await as("director")).patch(`/api/patients/${p}`).send({ department: "d".repeat(41) });
    expect(r4.status).toBe(400);
    expect(r4.body.message).toMatch(/^Unit is too long/);
  });
});
