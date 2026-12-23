import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { invalidateModules } from "../server/modules.js";
import { runAutoClean } from "../server/services/expiry.js";

/**
 * Three patient-care rules:
 *  1. Caps belong to the director. When every hospitalist is full an admission
 *     is held where everyone can see it and the directors are alerted; no cap
 *     is ever raised by the software.
 *  2. While a doctor is off shift, the colleague they named can look after
 *     their patients — and only then, only that colleague, on the record.
 *  3. A consult whose answer was lost can be sent again: one request, one alert.
 */
let ctx: TestContext;
beforeEach(async () => { invalidateModules(); ctx = await createTestApp(); });
afterEach(async () => { await ctx.handle.close(); });

const org = () => ctx.seedResult.orgId;
const hid = (k: string) => ctx.seedResult.hospitalistIds[k]!;
const uid = (k: string) => ctx.seedResult.userIds[k]!;
const as = async (username: string) => (await login(ctx.app, { username })).agent;
type Agent = Awaited<ReturnType<typeof as>>;
const framesTo = (userId: number, type: string) =>
  ctx.ws.delivered.filter((d) => d.userIds.includes(userId) && (d.message as { type?: string }).type === type);
const audits = async (action: string) => (await ctx.storage.listAuditLogs(org(), 1000)).filter((r) => r.action === action);

async function fillEveryone() {
  const caps = new Map<number, number>();
  for (const h of await ctx.storage.listHospitalists(org())) {
    caps.set(h.id, h.patientCap);
    await ctx.storage.updateHospitalist(org(), h.id, { currentPatientCount: h.patientCap });
  }
  return caps;
}
const admission = (requestKey: string, initials = "FL") => ({ patient: { initials, roomNumber: "3", issueSummary: "sob" }, mode: "round_robin", requestKey });
async function accepted(er: Agent, by: string, initials: string) {
  const p = (await er.post("/api/patients").send({ initials, roomNumber: "12", issueSummary: "sob" }).expect(201)).body.id as number;
  const a = await er.post("/api/assignments").send({ patientId: p, mode: "manual", hospitalistId: hid(by) }).expect(201);
  await (await as(by)).patch(`/api/assignments/${a.body.id}/accept`).expect(200);
  return p;
}
async function offShiftCoveredBy(who: string, cover: string | null) {
  await ctx.storage.updateHospitalist(org(), hid(who), { working: false });
  await ctx.storage.setUserPreference(org(), uid(who), "coveringUserId", cover ? uid(cover) : null);
}

describe("everyone at cap", () => {
  it("holds the patient, alerts the directors once, raises no cap, and a resend finds the same patient", async () => {
    const caps = await fillEveryone();
    const er = await as("er.doc");
    const sent = await er.post("/api/admissions/send").send(admission("cap-key-0001"));
    expect(sent.status).toBe(202);
    expect(sent.body).toMatchObject({ assignment: null, held: "all_at_cap", directorsAlerted: true });
    const pid = sent.body.patient.id as number;
    for (const [id, cap] of caps) expect((await ctx.storage.getHospitalist(org(), id))!.patientCap).toBe(cap);
    expect(framesTo(uid("director"), "ADMISSION_ESCALATED")).toHaveLength(1);
    expect(framesTo(uid("director"), "ADMISSION_ESCALATED")[0]!.message).toMatchObject({ patientId: pid, reason: "all_at_cap" });
    expect(await audits("assignment.held")).toHaveLength(1);

    const again = await er.post("/api/admissions/send").send(admission("cap-key-0001"));
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ duplicate: true, patient: { id: pid } });
    expect(framesTo(uid("director"), "ADMISSION_ESCALATED")).toHaveLength(1);

    // The ER physician and the director both see who is waiting.
    const row = (await er.get("/api/assignments/sent").expect(200)).body.find((r: { patientId: number }) => r.patientId === pid);
    expect(row).toMatchObject({ id: null, status: "held", directorsAlerted: true });
    const director = await as("director");
    const board = (await director.get("/api/patient-board").expect(200)).body.find((r: { patient: { id: number } }) => r.patient.id === pid);
    expect(board.status).toBe("waiting");
    expect(board.patient.noRoomAt).toBeTruthy();

    // Still waiting after a day: the hourly clean-up leaves them.
    await ctx.storage.updatePatient(org(), pid, { createdAt: new Date(Date.now() - 48 * 3600_000) });
    await runAutoClean(24);
    expect(await ctx.storage.getPatient(org(), pid)).toBeTruthy();

    // The director decides: over the cap, by name. Nobody is held any more.
    await director.post("/api/assignments").send({ patientId: pid, mode: "manual", hospitalistId: hid("chen") }).expect(201);
    const p = (await ctx.storage.getPatient(org(), pid))!;
    expect(p.noRoomAt).toBeNull();
    // It is still the ER physician's admission: on their board, answered to them.
    expect((await er.get("/api/assignments/sent")).body.find((r: { patientId: number }) => r.patientId === pid)).toMatchObject({ status: "pending" });
    expect(p.escalatedAt).toBeNull();
    expect((await er.get("/api/assignments/sent")).body.filter((r: { status: string }) => r.status === "held")).toHaveLength(0);
  });

  it("the sending ER physician can take a held patient back; another one cannot", async () => {
    await fillEveryone();
    const er = await as("er.doc");
    const pid = (await er.post("/api/admissions/send").send(admission("cap-key-0002"))).body.patient.id as number;
    await (await as("chen")).post(`/api/patients/${pid}/withdraw-held`).expect(403);
    await er.post(`/api/patients/${pid}/withdraw-held`).expect(200);
    expect((await ctx.storage.getPatient(org(), pid))!.status).toBe("discharged");
    await er.post(`/api/patients/${pid}/withdraw-held`).expect(409);
  });

  it("does not claim a director was alerted when the stuck-admission alert is switched off", async () => {
    await fillEveryone();
    const dev = (await login(ctx.app, { username: "dev", orgCode: "DOCTURN" })).agent;
    await dev.patch(`/api/dev/modules/${org()}`).send({ id: "routing.escalation", enabled: false }).expect(200);
    const er = await as("er.doc");
    const sent = await er.post("/api/admissions/send").send(admission("cap-key-0003"));
    expect(sent.status).toBe(202);
    expect(sent.body.directorsAlerted).toBe(false);
    expect(framesTo(uid("director"), "ADMISSION_ESCALATED")).toHaveLength(0);
  });

  it("a waiting request whose doctor goes off shift, with nobody else free, is held and the directors are told", async () => {
    const er = await as("er.doc");
    const pid = (await er.post("/api/patients").send({ initials: "OS", roomNumber: "2", issueSummary: "x" })).body.id as number;
    await er.post("/api/assignments").send({ patientId: pid, mode: "manual", hospitalistId: hid("patel") }).expect(201);
    await fillEveryone();
    const director = await as("director");
    await director.patch(`/api/hospitalists/${hid("patel")}/working-status`).send({ working: false }).expect(200);
    expect((await ctx.storage.getPatient(org(), pid))!.noRoomAt).toBeTruthy();
    expect(framesTo(uid("director"), "ADMISSION_ESCALATED").some((f) => (f.message as { patientId: number }).patientId === pid)).toBe(true);
  });
});

describe("covering an off-shift colleague's patients", () => {
  it("the named colleague can discharge, undo, write the note and open the thread — recorded under their name", async () => {
    const er = await as("er.doc");
    const pid = await accepted(er, "chen", "CV");
    const patel = await as("patel");
    // On shift: chen's alone.
    await patel.post(`/api/patients/${pid}/discharge`).expect(403);
    await patel.put(`/api/handoffs/${pid}`).send({ severity: "watcher", summary: "s" }).expect(403);
    await patel.post("/api/messaging/patient-thread").send({ patientId: pid }).expect(403);

    await offShiftCoveredBy("chen", "patel");
    const row = (await patel.get("/api/patient-board")).body.find((r: { patient: { id: number } }) => r.patient.id === pid);
    expect(row.responsible.attending.userId).toBe(uid("chen"));
    expect(row.responsible.covering.userId).toBe(uid("patel"));

    await patel.put(`/api/handoffs/${pid}`).send({ severity: "unstable", summary: "K 6.1 at 02:00", todo: "repeat at 06:00" }).expect(201);
    const mine = (await patel.get("/api/handoffs")).body;
    expect(mine.covering.map((c: { patient: { id: number } }) => c.patient.id)).toContain(pid);
    expect(mine.mine.map((c: { patient: { id: number } }) => c.patient.id)).not.toContain(pid);
    // Chen, back in the morning, sees who wrote it.
    const chens = (await (await as("chen")).get("/api/handoffs")).body.mine.find((c: { patient: { id: number } }) => c.patient.id === pid);
    expect(chens.note).toMatchObject({ summary: "K 6.1 at 02:00", byMe: false });

    await patel.post("/api/messaging/patient-thread").send({ patientId: pid }).expect((r) => { if (![200, 201].includes(r.status)) throw new Error(String(r.status)); });

    const census = (await ctx.storage.getHospitalist(org(), hid("chen")))!.currentPatientCount;
    await patel.post(`/api/patients/${pid}/discharge`).expect(200);
    expect((await ctx.storage.getHospitalist(org(), hid("chen")))!.currentPatientCount).toBe(census - 1);
    const log = (await audits("patient.discharge"))[0]!;
    expect(log.userId).toBe(uid("patel"));
    expect(log.details).toMatchObject({ coveringForUserId: uid("chen") });
    expect((await patel.get("/api/discharged-patients")).body.patients.map((p: { id: number }) => p.id)).toContain(pid);
    await patel.post(`/api/patients/${pid}/undo-discharge`).expect(200);
    expect((await ctx.storage.getPatient(org(), pid))!.assignedHospitalistId).toBe(hid("chen"));
  });

  it("nobody else can, and it ends when the doctor is back or names someone else", async () => {
    const er = await as("er.doc");
    const pid = await accepted(er, "chen", "CW");
    await offShiftCoveredBy("chen", "patel");
    await (await as("lopez")).post(`/api/patients/${pid}/discharge`).expect(403);
    const patel = await as("patel");
    await offShiftCoveredBy("chen", "lopez");
    await patel.post(`/api/patients/${pid}/discharge`).expect(403);
    await offShiftCoveredBy("chen", null);
    await patel.post(`/api/patients/${pid}/discharge`).expect(403);
    await offShiftCoveredBy("chen", "patel");
    await ctx.storage.updateHospitalist(org(), hid("chen"), { working: true });
    await patel.post(`/api/patients/${pid}/discharge`).expect(403);
    // Off shift with an ER physician named: not a hospitalist, so no cover.
    await offShiftCoveredBy("chen", "er.doc");
    expect((await er.get("/api/patient-board")).body.find((r: { patient: { id: number } }) => r.patient.id === pid).responsible.covering).toBeNull();
  });

  it("a note the covering doctor wrote is handed on when the patient's own doctor next ends a shift", async () => {
    const er = await as("er.doc");
    const pid = await accepted(er, "chen", "CX");
    await offShiftCoveredBy("chen", "patel");
    await (await as("patel")).put(`/api/handoffs/${pid}`).send({ severity: "watcher", summary: "overnight", toUserId: uid("chen") }).expect(201);
    await ctx.storage.updateHospitalist(org(), hid("chen"), { working: true });
    const sc = await ctx.storage.activeAssignmentForPatient(org(), ctx.seedResult.patientIds.sc!);
    if (sc && sc.status === "pending") await ctx.storage.updateAssignment(org(), sc.id, { status: "cancelled", endReason: "cancelled" });
    const end = await (await as("chen")).post("/api/shift/end").send({ coveringUserId: uid("lopez") });
    expect(end.status).toBe(200);
    expect(end.body.notesHandedOver).toBe(1);
    const lopez = (await (await as("lopez")).get("/api/handoffs")).body;
    expect(lopez.incoming.map((c: { patient: { id: number } }) => c.patient.id)).toContain(pid);
  });
});

describe("a consult sent again after a lost answer", () => {
  it("answers with the first request and alerts nobody twice", async () => {
    const er = await as("er.doc");
    const pid = (await er.post("/api/patients").send({ initials: "RC", roomNumber: "4", issueSummary: "x" })).body.id as number;
    const body = { specialty: "Cardiology", consultantUserId: uid("liu"), urgency: "stat", requestKey: "con-key-0001" };
    const first = await er.post(`/api/patients/${pid}/consults`).send(body).expect(201);
    const again = await er.post(`/api/patients/${pid}/consults`).send(body).expect(200);
    expect(again.body.map((c: { id: number }) => c.id)).toEqual(first.body.map((c: { id: number }) => c.id));
    expect(framesTo(uid("liu"), "CONSULT_REQUESTED")).toHaveLength(1);
    expect(await ctx.storage.listConsultsForPatient(org(), pid)).toHaveLength(1);
    // Someone else's key, or another patient's, gives nothing away.
    await (await as("er.director")).post(`/api/patients/${pid}/consults`).send(body).expect(409);
  });

  it("two copies of one send arriving together make one request", async () => {
    const er = await as("er.doc");
    const pid = (await er.post("/api/patients").send({ initials: "RD", roomNumber: "4", issueSummary: "x" })).body.id as number;
    const body = { specialty: "Cardiology", consultantUserId: uid("liu"), requestKey: "con-key-0002" };
    const rs = await Promise.all([1, 2, 3].map(() => er.post(`/api/patients/${pid}/consults`).send(body)));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(await ctx.storage.listConsultsForPatient(org(), pid)).toHaveLength(1);
    expect(framesTo(uid("liu"), "CONSULT_REQUESTED")).toHaveLength(1);
  });

  it("a consult-only patient sent twice is one patient", async () => {
    const er = await as("er.doc");
    const before = (await ctx.storage.listPatients(org())).length;
    const body = { initials: "RE", roomNumber: "4", issueSummary: "x", consultOnly: true, requestKey: "cop-key-0001" };
    const a = await er.post("/api/patients").send(body).expect(201);
    const b = await er.post("/api/patients").send(body).expect(200);
    expect(b.body.id).toBe(a.body.id);
    expect((await ctx.storage.listPatients(org())).length).toBe(before + 1);
  });
});
