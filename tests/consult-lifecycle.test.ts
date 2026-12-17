import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { invalidateModules } from "../server/modules.js";
import { runConsultSweep } from "../server/services/consults.js";
import { rejectAssignment, runExpirySweep } from "../server/services/assignments.js";

/**
 * The consult lifecycle (multi-user simulation, 2026-12): the website says
 * "ER consults go straight to the right doctor — the consultant on call, or
 * the physician you choose. They acknowledge the request, so no one loses
 * time tracking a doctor down or waiting to hear back." Each case below was a
 * way that was not true.
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
  invalidateModules();
});
afterEach(async () => {
  await ctx.handle.close();
});

const as = async (username: string) => (await login(ctx.app, { username })).agent;
const orgId = () => ctx.seedResult.orgId;
const uid = (u: string) => ctx.seedResult.userIds[u]!;
const frames = (type: string) => ctx.ws.delivered.filter((d) => (d.message as { type?: string }).type === type);
const framesTo = (type: string, userId: number) => frames(type).filter((d) => d.userIds.includes(userId));
const pushesTo = (userId: number) => ctx.push.sent.filter((p) => p.userId === userId).map((p) => p.title);

async function patient(initials = "QZ") {
  const er = await as("er.doc");
  const p = await er.post("/api/patients").send({ initials, roomNumber: "ER-9", issueSummary: "Secret complaint text" });
  expect(p.status).toBe(201);
  return { er, pid: p.body.id as number };
}
async function service(name: string, patch: Record<string, unknown>) {
  const director = await as("director");
  const made = await director.post("/api/org/consult-services").send({ name });
  expect(made.status).toBe(201);
  const id = made.body.service.id as string;
  if (Object.keys(patch).length) expect((await director.patch(`/api/org/consult-services/${id}`).send(patch)).status).toBe(200);
  return { director, id };
}
const user = async (u: string) => (await ctx.storage.getUser(orgId(), uid(u)))!;

describe("H2 — the SERVER decides who is on call, at send time", () => {
  it("a consult sent with only the service id alerts whoever is on call NOW, and says who", async () => {
    const { director, id } = await service("Cardiology", { onCall: { name: (await user("patel")).displayName, userId: uid("patel") } });
    const { er, pid } = await patient();
    // The schedule changes after the ER's screen loaded.
    expect((await director.patch(`/api/org/consult-services/${id}`).send({ onCall: { name: (await user("lopez")).displayName, userId: uid("lopez") } })).status).toBe(200);
    const r = await er.post(`/api/patients/${pid}/consults`).send({ serviceId: id });
    expect(r.status).toBe(201);
    expect(r.body).toHaveLength(1);
    expect(r.body[0]).toMatchObject({ consultantUserId: uid("lopez"), delivery: "alerted", specialty: "Cardiology", requestedByUserId: uid("er.doc"), serviceId: id });
    expect(r.body[0].consultantDisplayName).toBe((await user("lopez")).displayName);
    expect(framesTo("CONSULT_REQUESTED", uid("lopez"))).toHaveLength(1);
    expect(framesTo("CONSULT_REQUESTED", uid("patel"))).toHaveLength(0);
  });

  it("the service NAME alone resolves the same on-call (no client-supplied list needed)", async () => {
    await service("GI", { onCall: { name: (await user("patel")).displayName } }); // by display name, no id
    const { er, pid } = await patient();
    const r = await er.post(`/api/patients/${pid}/consults`).send({ specialty: "gi" });
    expect(r.status).toBe(201);
    expect(r.body[0]).toMatchObject({ consultantUserId: uid("patel"), delivery: "alerted" });
  });

  it("catalog edits broadcast a live update, and the catalog read says who is really on call", async () => {
    const { director, id } = await service("Neuro", { onCall: { name: (await user("patel")).displayName, userId: uid("patel") }, phone: "555-0100" });
    expect(ctx.ws.broadcasts.some((b) => (b.message as { type?: string }).type === "CONSULT_SERVICES_UPDATED")).toBe(true);
    const got = await (await as("er.doc")).get("/api/org/consult-services");
    const svc = got.body.services.find((s: { id: string }) => s.id === id);
    expect(svc.live).toMatchObject({ state: "covered", userId: uid("patel"), alert: { userId: uid("patel") } });
    expect(svc.phone).toBe("555-0100");
    // A client that sends the computed "live" back never gets it stored.
    await director.patch("/api/org/preferences").send({ consultServices: got.body.services, consultServicesVersion: got.body.version });
    const stored = (await ctx.storage.getOrgSetting(orgId(), "consultServices")) as Array<Record<string, unknown>>;
    expect(stored.every((s) => !("live" in s))).toBe(true);
  });

  it("an unknown service id is refused", async () => {
    const { er, pid } = await patient();
    expect((await er.post(`/api/patients/${pid}/consults`).send({ serviceId: "cs_nope" })).body.error).toBe("unknown_service");
  });
});

describe("H4 — a consult nobody was alerted for is never an ordinary pending one", () => {
  it("no one on call → delivery not_alerted, with the service's phone, on the board", async () => {
    const { id } = await service("Nephrology", { phone: "555-0142" });
    const { er, pid } = await patient();
    const r = await er.post(`/api/patients/${pid}/consults`).send({ serviceId: id });
    expect(r.status).toBe(201);
    expect(r.body[0]).toMatchObject({ consultantUserId: null, delivery: "not_alerted", servicePhone: "555-0142" });
    expect(r.body[0].realertAt).toBeNull();
    expect(frames("CONSULT_REQUESTED")).toHaveLength(0);
    const board = await (await as("director")).get("/api/patient-board");
    const row = board.body.find((x: { patient: { id: number } }) => x.patient.id === pid);
    expect(row.consultDetails[0]).toMatchObject({ delivery: "not_alerted", servicePhone: "555-0142", status: "requested" });
  });

  it("an on-call listed by name with no account is recorded as not alerted", async () => {
    const { id } = await service("Rheum", { onCall: { name: "Dr. No Account" } });
    const { er, pid } = await patient();
    const r = await er.post(`/api/patients/${pid}/consults`).send({ serviceId: id });
    expect(r.body[0]).toMatchObject({ consultantUserId: null, consultantName: "Dr. No Account", delivery: "not_alerted" });
  });

  it("rows from before the column existed read as not alerted when no account is behind them", async () => {
    const board = await (await as("chen")).get("/api/patient-board");
    const seeded = board.body.flatMap((r: { consultDetails: Array<{ consultantUserId: number | null; delivery: string }> }) => r.consultDetails).filter((c: { consultantUserId: number | null }) => c.consultantUserId == null);
    expect(seeded.length).toBeGreaterThan(0);
    expect(seeded.every((c: { delivery: string }) => c.delivery === "not_alerted")).toBe(true);
  });
});

describe("H3 — the requester is told, by name, when a consult or admission is answered", () => {
  it("accept, acknowledge and decline each send the requester a targeted event, a push and a lasting marker", async () => {
    const { er, pid } = await patient();
    const mk = async (who: string) => (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "S-" + who, consultantUserId: uid(who) })).body[0];
    const a = await mk("patel"), b = await mk("lopez"), c = await mk("liu");
    expect((await (await as("patel")).patch(`/api/consults/${a.id}`).send({ status: "accepted" })).status).toBe(200);
    expect((await (await as("lopez")).patch(`/api/consults/${b.id}`).send({ status: "declined", declineReason: "In the cath lab until 3" })).status).toBe(200);
    expect((await (await as("liu")).patch(`/api/consults/${c.id}`).send({ status: "acknowledged" })).status).toBe(200);
    const mine = framesTo("CONSULT_ANSWERED", uid("er.doc")).map((d) => d.message as { consultId: number; status: string; byUserId: number });
    expect(mine).toEqual(expect.arrayContaining([
      expect.objectContaining({ consultId: a.id, status: "accepted", byUserId: uid("patel") }),
      expect.objectContaining({ consultId: b.id, status: "declined" }),
      expect.objectContaining({ consultId: c.id, status: "acknowledged" }),
    ]));
    // Addressed to the requester alone.
    expect(frames("CONSULT_ANSWERED").every((d) => d.userIds.length === 1 && d.userIds[0] === uid("er.doc"))).toBe(true);
    expect(pushesTo(uid("er.doc"))).toEqual(expect.arrayContaining(["A consult request was accepted", "A consult request was declined", "A consult request was acknowledged"]));
    const sent = (await er.get("/api/consults/sent")).body;
    expect(sent.timings).toEqual({ realertMin: 5, escalateMin: 10 });
    const byId = new Map(sent.consults.map((x: { id: number }) => [x.id, x]));
    expect(byId.get(a.id)).toMatchObject({ notice: "accepted", status: "accepted" });
    expect(byId.get(b.id)).toMatchObject({ notice: "declined", declineReason: "In the cath lab until 3" });
    expect(byId.get(c.id)).toMatchObject({ notice: "acknowledged", status: "acknowledged" });
    // The marker lasts until the requester dismisses it — and only they can.
    expect((await (await as("patel")).post(`/api/consults/${a.id}/seen`)).status).toBe(404);
    expect((await er.post(`/api/consults/${a.id}/seen`)).status).toBe(200);
    expect((await er.get("/api/consults/sent")).body.consults.some((x: { id: number }) => x.id === a.id)).toBe(false);
  });

  it("no PHI in any consult frame, push or audit detail (reason, complaint, initials)", async () => {
    const { er, pid } = await patient("QZ");
    const r = await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel"), urgency: "stat", reason: "Crushing chest pain troponin 4.2", callbackNumber: "555-0199" });
    expect(r.status).toBe(201);
    await (await as("patel")).patch(`/api/consults/${r.body[0].id}`).send({ status: "declined", declineReason: "Patient too unstable for me" });
    const wire = JSON.stringify(ctx.ws.delivered) + JSON.stringify(ctx.ws.broadcasts) + JSON.stringify(ctx.push.sent);
    for (const secret of ["Crushing", "troponin", "Secret complaint", "unstable", "555-0199", "QZ"]) expect(wire).not.toContain(secret);
    const audit = JSON.stringify((await ctx.storage.listAuditLogs(orgId(), 200)).filter((x) => x.action.startsWith("consult.")));
    for (const secret of ["Crushing", "troponin", "unstable", "555-0199"]) expect(audit).not.toContain(secret);
    expect(pushesTo(uid("patel"))).toContain("STAT consult request");
    // The consultant reads who asked, how urgent, why and where to call back.
    const mine = (await (await as("lopez")).get("/api/consults/mine")).body;
    expect(mine).toHaveLength(0);
  });

  it("the consultant sees requested-by, urgency, reason, callback and since when", async () => {
    const { er, pid } = await patient();
    await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel"), urgency: "urgent", reason: "New AF with RVR", callbackNumber: "555-0199" }).expect(201);
    const mine = (await (await as("patel")).get("/api/consults/mine")).body;
    expect(mine[0]).toMatchObject({ urgency: "urgent", reason: "New AF with RVR", callbackNumber: "555-0199", requestedBy: (await user("er.doc")).displayName, status: "requested" });
    expect(typeof mine[0].createdAt).toBe("string");
  });

  it("the ER physician who sent an admission is told when it is accepted or declined", async () => {
    const er = await as("er.doc");
    const p = await er.post("/api/patients").send({ initials: "AD", roomNumber: "1", issueSummary: "x" });
    const a = await er.post("/api/assignments").send({ patientId: p.body.id, mode: "manual", hospitalistId: ctx.seedResult.hospitalistIds.patel });
    expect(a.status).toBe(201);
    expect((await (await as("patel")).patch(`/api/assignments/${a.body.id}/accept`)).status).toBe(200);
    const got = framesTo("ADMISSION_ANSWERED", uid("er.doc")).map((d) => d.message);
    expect(got).toEqual([expect.objectContaining({ assignmentId: a.body.id, status: "accepted", byUserId: uid("patel") })]);
    expect(pushesTo(uid("er.doc"))).toContain("An admission you sent was accepted");
    const p2 = await er.post("/api/patients").send({ initials: "AE", roomNumber: "2", issueSummary: "x" });
    const a2 = await er.post("/api/assignments").send({ patientId: p2.body.id, mode: "manual", hospitalistId: ctx.seedResult.hospitalistIds.lopez });
    await rejectAssignment(ctx.storage, orgId(), a2.body.id, uid("lopez"));
    expect(framesTo("ADMISSION_ANSWERED", uid("er.doc")).map((d) => (d.message as { status: string }).status)).toEqual(["accepted", "declined"]);
  });
});

describe("H1 — an unanswered consult is chased", () => {
  it("re-alerts the consultant, then tells the requester and the directors — each once, audited", async () => {
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel") })).body[0];
    const t0 = new Date(c.createdAt).getTime();
    expect(new Date(c.realertAt).getTime() - t0).toBeGreaterThan(4.9 * 60_000);
    expect(new Date(c.escalateAt).getTime() - t0).toBeGreaterThan(9.9 * 60_000);

    expect(await runConsultSweep(ctx.storage, new Date(t0 + 60_000))).toMatchObject({ realerted: 0, escalated: 0 });
    expect(await runConsultSweep(ctx.storage, new Date(t0 + 6 * 60_000))).toMatchObject({ realerted: 1, escalated: 0 });
    expect(await runConsultSweep(ctx.storage, new Date(t0 + 7 * 60_000))).toMatchObject({ realerted: 0, escalated: 0 }); // idempotent
    expect(framesTo("CONSULT_REALERT", uid("patel"))).toHaveLength(1);
    expect(pushesTo(uid("patel"))).toContain("A consult request is still waiting for you");

    expect(await runConsultSweep(ctx.storage, new Date(t0 + 11 * 60_000))).toMatchObject({ escalated: 1 });
    expect(await runConsultSweep(ctx.storage, new Date(t0 + 12 * 60_000))).toMatchObject({ realerted: 0, escalated: 0 });
    expect(framesTo("CONSULT_ANSWERED", uid("er.doc")).map((d) => (d.message as { status: string }).status)).toEqual(["no_answer"]);
    expect(framesTo("CONSULT_ESCALATED", uid("director"))).toHaveLength(1);
    expect(framesTo("CONSULT_ESCALATED", uid("er.director"))).toHaveLength(1);
    expect(pushesTo(uid("er.doc"))).toContain("No answer to a consult request");
    const sent = (await er.get("/api/consults/sent")).body.consults.find((x: { id: number }) => x.id === c.id);
    expect(sent.notice).toBe("no_answer");
    expect(sent.realertedAt).toBeTruthy();
    expect(sent.escalatedAt).toBeTruthy();
    const actions = (await ctx.storage.listAuditLogs(orgId(), 200)).map((x) => x.action);
    expect(actions.filter((x) => x === "consult.realert")).toHaveLength(1);
    expect(actions.filter((x) => x === "consult.escalate")).toHaveLength(1);
  });

  it("an answer (even 'acknowledged') stops the chase", async () => {
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel") })).body[0];
    await (await as("patel")).patch(`/api/consults/${c.id}`).send({ status: "acknowledged" }).expect(200);
    expect(await runConsultSweep(ctx.storage, new Date(Date.now() + 3600_000))).toMatchObject({ realerted: 0, escalated: 0 });
  });

  it("the service's backup is sent the request when the on-call does not answer", async () => {
    const { id } = await service("Cardiology", {
      onCall: { name: (await user("patel")).displayName, userId: uid("patel") },
      backup: { name: (await user("lopez")).displayName, userId: uid("lopez") },
    });
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ serviceId: id, urgency: "urgent" })).body[0];
    const out = await runConsultSweep(ctx.storage, new Date(Date.now() + 11 * 60_000));
    expect(out).toMatchObject({ escalated: 1, backups: 1 });
    const rows = await ctx.storage.listConsultsForPatient(orgId(), pid);
    const backup = rows.find((x) => x.consultantUserId === uid("lopez"))!;
    expect(backup).toMatchObject({ status: "requested", delivery: "alerted", requestedByUserId: uid("er.doc"), urgency: "urgent" });
    expect(framesTo("CONSULT_REQUESTED", uid("lopez"))).toHaveLength(1);
    expect((await er.get("/api/consults/sent")).body.consults.find((x: { id: number }) => x.id === c.id).notice).toBe("sent_to_backup");
  });

  it("the timings are an org setting a director edits (and an ER physician cannot)", async () => {
    const director = await as("director");
    expect((await (await as("er.doc")).patch("/api/org/config").send({ consultRealertMin: 1 })).status).toBe(403);
    expect((await director.patch("/api/org/config").send({ consultRealertMin: 9, consultEscalateMin: 3 })).body.error).toBe("escalate_before_realert");
    const saved = await director.patch("/api/org/config").send({ consultRealertMin: 2, consultEscalateMin: 4 });
    expect(saved.body).toMatchObject({ consultRealertMin: 2, consultEscalateMin: 4 });
    expect((await director.get("/api/org/config")).body).toMatchObject({ consultRealertMin: 2, consultEscalateMin: 4 });
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel") })).body[0];
    expect(Math.round((new Date(c.escalateAt).getTime() - new Date(c.createdAt).getTime()) / 60_000)).toBe(4);
  });
});

describe("H5 — a deactivated doctor holds nothing", () => {
  it("their open consults are released, the requester is told, and the service reads uncovered", async () => {
    const { director, id } = await service("Cardiology", { onCall: { name: (await user("patel")).displayName, userId: uid("patel") } });
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ serviceId: id })).body[0];
    expect((await director.post(`/api/accounts/${uid("patel")}/deactivate`)).status).toBe(200);
    const after = (await ctx.storage.getConsult(orgId(), c.id))!;
    expect(after).toMatchObject({ consultantUserId: null, delivery: "not_alerted", status: "requested", closedReason: "released", requesterNotice: "released" });
    expect(framesTo("CONSULT_ANSWERED", uid("er.doc")).map((d) => (d.message as { status: string }).status)).toEqual(["released"]);
    const svc = (await er.get("/api/org/consult-services")).body.services.find((s: { id: string }) => s.id === id);
    expect(svc.live).toMatchObject({ state: "inactive", userId: null, alert: null });
    const oncall = (await er.get("/api/oncall/board")).body.rows.find((r: { kind: string; service: string }) => r.kind === "consult_service" && r.service === "Cardiology");
    expect(oncall).toMatchObject({ uncovered: true, holderUserId: null, messageable: false });
    // A new consult to the service alerts nobody and says so.
    const { pid: pid2 } = await patient("ZZ");
    const again = await er.post(`/api/patients/${pid2}/consults`).send({ serviceId: id });
    expect(again.body[0]).toMatchObject({ delivery: "not_alerted", consultantUserId: null });
  });

  it("the sweep releases consults of an account disabled by another path", async () => {
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel") })).body[0];
    await ctx.storage.updateUser(uid("patel"), { disabledAt: new Date() });
    expect((await runConsultSweep(ctx.storage)).released).toBe(1);
    expect((await ctx.storage.getConsult(orgId(), c.id))!.delivery).toBe("not_alerted");
  });
});

describe("M1/M2/M3 — cancel, re-point, re-ask", () => {
  it("only the requester or a director cancels; the consultant is told; a bystander is refused", async () => {
    const { er, pid } = await patient();
    const mk = async (spec: string) => (await er.post(`/api/patients/${pid}/consults`).send({ specialty: spec, consultantUserId: uid("lopez") })).body[0];
    const c1 = await mk("A"), c2 = await mk("B"), c3 = await mk("C");
    expect((await (await as("patel")).delete(`/api/consults/${c1.id}`)).body.error).toBe("not_your_consult");
    expect((await (await as("lopez")).delete(`/api/consults/${c1.id}`)).body.error).toBe("decline_instead");
    expect((await er.delete(`/api/consults/${c1.id}`)).status).toBe(200);
    expect(framesTo("CONSULT_CLOSED", uid("lopez")).map((d) => d.message)).toEqual([expect.objectContaining({ consultIds: [c1.id], reason: "cancelled" })]);
    expect(pushesTo(uid("lopez"))).toContain("A consult request was withdrawn");
    // An ACCEPTED consult cancelled by a director: both sides are told.
    await (await as("lopez")).patch(`/api/consults/${c2.id}`).send({ status: "accepted" }).expect(200);
    expect((await (await as("director")).delete(`/api/consults/${c2.id}`)).status).toBe(200);
    expect(framesTo("CONSULT_CLOSED", uid("lopez"))).toHaveLength(2);
    expect(framesTo("CONSULT_ANSWERED", uid("er.doc")).map((d) => (d.message as { status: string }).status)).toEqual(["accepted", "cancelled"]);
    expect((await ctx.storage.getConsult(orgId(), c2.id))!.status).toBe("cancelled");
    // ER director too; and a cancelled consult is gone for further changes.
    expect((await (await as("er.director")).delete(`/api/consults/${c3.id}`)).status).toBe(200);
    expect((await er.delete(`/api/consults/${c3.id}`)).status).toBe(404);
    expect((await (await as("lopez")).patch(`/api/consults/${c3.id}`).send({ status: "accepted" })).status).toBe(404);
    // Off the board.
    const row = (await er.get("/api/patient-board")).body.find((x: { patient: { id: number } }) => x.patient.id === pid);
    expect(row.consultDetails).toHaveLength(0);
  });

  it("re-pointing alerts the new consultant, tells the old one and updates the stored name", async () => {
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel") })).body[0];
    expect((await (await as("liu")).patch(`/api/consults/${c.id}`).send({ consultantUserId: uid("lopez") })).body.error).toBe("not_your_consult");
    const r = await er.patch(`/api/consults/${c.id}`).send({ consultantUserId: uid("lopez") });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ consultantUserId: uid("lopez"), consultantName: (await user("lopez")).displayName, status: "requested", delivery: "alerted" });
    expect(framesTo("CONSULT_REQUESTED", uid("lopez"))).toHaveLength(1);
    expect(framesTo("CONSULT_CLOSED", uid("patel")).map((d) => d.message)).toEqual([expect.objectContaining({ reason: "repointed" })]);
    // A director re-pointing someone else's consult tells the requester.
    await (await as("director")).patch(`/api/consults/${c.id}`).send({ consultantUserId: uid("liu") }).expect(200);
    expect(framesTo("CONSULT_ANSWERED", uid("er.doc")).map((d) => (d.message as { status: string }).status)).toEqual(["repointed"]);
  });

  it("a declined consultant can be asked again; a duplicate is a 409, never a 201 with an empty list", async () => {
    const { er, pid } = await patient();
    const body = { specialty: "Cardiology", consultantUserId: uid("patel") };
    const c = (await er.post(`/api/patients/${pid}/consults`).send(body)).body[0];
    const dup = await er.post(`/api/patients/${pid}/consults`).send(body);
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ error: "already_requested", existing: [c.id] });
    await (await as("patel")).patch(`/api/consults/${c.id}`).send({ status: "declined" }).expect(200);
    const again = await er.post(`/api/patients/${pid}/consults`).send(body);
    expect(again.status).toBe(201);
    expect(again.body[0]).toMatchObject({ consultantUserId: uid("patel"), status: "requested" });
    // …and after a cancel.
    await er.delete(`/api/consults/${again.body[0].id}`).expect(200);
    expect((await er.post(`/api/patients/${pid}/consults`).send(body)).status).toBe(201);
  });

  it("L10: an answer never goes back to 'requested'; L3: no consult on a discharged patient", async () => {
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel") })).body[0];
    const patel = await as("patel");
    await patel.patch(`/api/consults/${c.id}`).send({ status: "accepted" }).expect(200);
    expect((await patel.patch(`/api/consults/${c.id}`).send({ status: "requested" })).status).toBe(400);
    expect((await (await as("director")).patch(`/api/consults/${c.id}`).send({ status: "requested" })).status).toBe(400);
    expect((await patel.patch(`/api/consults/${c.id}`).send({ status: "acknowledged" })).status).toBe(409);
    expect((await ctx.storage.getConsult(orgId(), c.id))!.status).toBe("accepted");
    await ctx.storage.updatePatient(orgId(), pid, { status: "discharged" });
    expect((await er.post(`/api/patients/${pid}/consults`).send({ specialty: "GI", consultantUserId: uid("lopez") })).body.error).toBe("patient_discharged");
  });
});

describe("M4 — a specialty fan-out closes when one accepts", () => {
  it("the others are closed and told who took it", async () => {
    const hosps = await ctx.storage.listHospitalists(orgId());
    for (const key of ["patel", "lopez", "liu"]) {
      await ctx.storage.updateHospitalist(orgId(), hosps.find((h) => h.userId === uid(key))!.id, { specialty: "Toxicology" });
    }
    const { er, pid } = await patient();
    const r = await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Toxicology" });
    expect(r.status).toBe(201);
    expect(r.body).toHaveLength(3);
    expect(r.body.every((c: { fanout: boolean }) => c.fanout)).toBe(true);
    const mine = r.body.find((c: { consultantUserId: number }) => c.consultantUserId === uid("lopez"));
    await (await as("lopez")).patch(`/api/consults/${mine.id}`).send({ status: "accepted" }).expect(200);
    const rows = await ctx.storage.listConsultsForPatient(orgId(), pid);
    expect(rows.filter((c) => c.status === "accepted")).toHaveLength(1);
    expect(rows.filter((c) => c.status === "closed" && c.closedReason === "taken" && c.closedByUserId === uid("lopez"))).toHaveLength(2);
    for (const key of ["patel", "liu"]) {
      expect(framesTo("CONSULT_CLOSED", uid(key)).map((d) => d.message)).toEqual([expect.objectContaining({ reason: "taken", byUserId: uid("lopez") })]);
      expect((await (await as(key)).get("/api/consults/mine")).body).toHaveLength(0);
    }
    const board = (await er.get("/api/patient-board")).body.find((x: { patient: { id: number } }) => x.patient.id === pid);
    expect(board.consultDetails).toHaveLength(1);
  });

  it("an unanswered fan-out tells the requester and the directors once, not once per person", async () => {
    const hosps = await ctx.storage.listHospitalists(orgId());
    for (const key of ["patel", "lopez", "liu"]) {
      await ctx.storage.updateHospitalist(orgId(), hosps.find((h) => h.userId === uid(key))!.id, { specialty: "Toxicology" });
    }
    const { er, pid } = await patient();
    expect((await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Toxicology" })).body).toHaveLength(3);
    const out = await runConsultSweep(ctx.storage, new Date(Date.now() + 11 * 60_000));
    expect(out).toMatchObject({ realerted: 3, escalated: 3 });
    expect(framesTo("CONSULT_REALERT", uid("patel"))).toHaveLength(1);
    expect(framesTo("CONSULT_ANSWERED", uid("er.doc"))).toHaveLength(1);
    expect(framesTo("CONSULT_ESCALATED", uid("director"))).toHaveLength(1);
  });
});

describe("M5 — re-routing never bounces between the same two doctors", () => {
  it("each provider already asked is skipped until the pool is exhausted", async () => {
    const hosps = await ctx.storage.listHospitalists(orgId());
    const keep = ["chen", "patel", "lopez"].map((k) => hosps.find((h) => h.userId === uid(k))!.id);
    for (const h of hosps) if (!keep.includes(h.id)) await ctx.storage.updateHospitalist(orgId(), h.id, { working: false });
    // Clear the seeded pending requests so only this patient is in play.
    for (const a of await ctx.storage.listAssignments(orgId())) if (a.status === "pending") await ctx.storage.updateAssignment(orgId(), a.id, { status: "cancelled" });
    await ctx.storage.setOrgSetting(orgId(), "autoReassignOnDecline", true, uid("director"));
    const er = await as("er.doc");
    const p = await er.post("/api/patients").send({ initials: "BB", roomNumber: "3", issueSummary: "x" });
    let a = (await er.post("/api/assignments").send({ patientId: p.body.id, mode: "round_robin" })).body;
    const asked = [a.hospitalistId];
    for (let i = 0; i < 2; i++) {
      const h = (await ctx.storage.getHospitalist(orgId(), a.hospitalistId))!;
      const out = await rejectAssignment(ctx.storage, orgId(), a.id, h.userId);
      expect(out.reroute).toBeTruthy();
      a = out.reroute!;
      asked.push(a.hospitalistId);
    }
    // Three different providers before anyone is asked twice (it used to go A → B → A).
    expect(new Set(asked).size).toBe(3);
    // Pool exhausted → it goes round again rather than stopping, and not to the last one asked.
    await ctx.storage.updateAssignment(orgId(), a.id, { expiresAt: new Date(Date.now() - 1000) });
    await runExpirySweep(ctx.storage);
    const live = (await ctx.storage.listAssignments(orgId())).find((x) => x.patientId === p.body.id && x.status === "pending")!;
    expect(live).toBeTruthy();
    expect(live.hospitalistId).not.toBe(a.hospitalistId);
  });
});

describe("M6 — off shift with a cover", () => {
  it("the consult goes to the named cover; the response and the board say who was really alerted", async () => {
    const lopezH = (await ctx.storage.listHospitalists(orgId())).find((h) => h.userId === uid("lopez"))!;
    await ctx.storage.updateHospitalist(orgId(), lopezH.id, { working: false });
    await ctx.storage.setUserPreference(orgId(), uid("lopez"), "coveringUserId", uid("liu"));
    const { id } = await service("GI", { onCall: { name: (await user("lopez")).displayName, userId: uid("lopez") } });
    const { er, pid } = await patient();
    const live = (await er.get("/api/org/consult-services")).body.services.find((s: { id: string }) => s.id === id).live;
    expect(live.alert).toMatchObject({ userId: uid("liu"), coveringFor: (await user("lopez")).displayName });
    const r = await er.post(`/api/patients/${pid}/consults`).send({ serviceId: id });
    expect(r.body[0]).toMatchObject({ consultantUserId: uid("liu"), coverForUserId: uid("lopez"), coverForName: (await user("lopez")).displayName, delivery: "alerted" });
    expect(framesTo("CONSULT_REQUESTED", uid("liu"))).toHaveLength(1);
    expect(framesTo("CONSULT_REQUESTED", uid("lopez"))).toHaveLength(0);
    const row = (await er.get("/api/patient-board")).body.find((x: { patient: { id: number } }) => x.patient.id === pid);
    expect(row.consultDetails[0]).toMatchObject({ consultantUserId: uid("liu"), coverFor: (await user("lopez")).displayName });
    expect((await (await as("liu")).get("/api/consults/mine")).body[0].coverFor).toBe((await user("lopez")).displayName);
    // A physician chosen by name who is off shift with a cover: same.
    const { pid: pid2 } = await patient("YY");
    const named = await er.post(`/api/patients/${pid2}/consults`).send({ specialty: "GI", consultantUserId: uid("lopez") });
    expect(named.body[0]).toMatchObject({ consultantUserId: uid("liu"), coverForUserId: uid("lopez") });
  });
});

describe("M7 — a service's on-call must be an active account of this organization", () => {
  it("a foreign or deactivated account id is refused", async () => {
    const { director, id } = await service("Cardiology", {});
    expect((await director.patch(`/api/org/consult-services/${id}`).send({ onCall: { name: "Dev", userId: uid("dev") } })).body.error).toBe("unknown_user");
    await ctx.storage.updateUser(uid("liu"), { disabledAt: new Date() });
    expect((await director.patch(`/api/org/consult-services/${id}`).send({ onCall: { name: "Liu", userId: uid("liu") } })).body.error).toBe("unknown_user");
    expect((await director.patch(`/api/org/consult-services/${id}`).send({ backup: { name: "Dev", userId: uid("dev") } })).body.error).toBe("unknown_user");
    expect((await director.patch(`/api/org/consult-services/${id}`).send({ onCall: { name: "Patel", userId: uid("patel") } })).status).toBe(200);
  });
});

describe("M9 — a consult without an admission", () => {
  it("the patient is on the board for the consult only, never as an admission awaiting a hospitalist", async () => {
    const er = await as("er.doc");
    const p = await er.post("/api/patients").send({ initials: "CO", roomNumber: "ER-4", issueSummary: "Advice only", consultOnly: true });
    expect(p.status).toBe(201);
    const r = await er.post(`/api/patients/${p.body.id}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel"), reason: "Going home — rhythm advice" });
    expect(r.status).toBe(201);
    const row = (await er.get("/api/patient-board")).body.find((x: { patient: { id: number } }) => x.patient.id === p.body.id);
    expect(row).toMatchObject({ status: "consult_only", assignmentId: null });
    expect(row.patient.consultOnly).toBe(true);
    expect(row.consultDetails[0]).toMatchObject({ status: "requested", delivery: "alerted", requestedBy: (await user("er.doc")).displayName });
    await (await as("patel")).patch(`/api/consults/${r.body[0].id}`).send({ status: "accepted" }).expect(200);
    expect((await ctx.storage.listAssignments(orgId())).some((a) => a.patientId === p.body.id)).toBe(false);
  });
});

describe("L5 — consult frames go to the people who can see the board, not the whole org", () => {
  it("CONSULT_UPDATED is addressed, carries ids only, and is never an org-wide broadcast", async () => {
    const { er, pid } = await patient();
    const c = (await er.post(`/api/patients/${pid}/consults`).send({ specialty: "Cardiology", consultantUserId: uid("patel"), reason: "Sensitive reason" })).body[0];
    await (await as("patel")).patch(`/api/consults/${c.id}`).send({ status: "accepted" }).expect(200);
    expect(ctx.ws.broadcasts.some((b) => (b.message as { type?: string }).type === "CONSULT_UPDATED")).toBe(false);
    const upd = frames("CONSULT_UPDATED");
    expect(upd.length).toBeGreaterThan(0);
    for (const f of upd) {
      expect(Object.keys(f.message as object).sort()).toEqual(["patientId", "type"]);
      expect(f.userIds).not.toContain(uid("dev"));
    }
  });
});
