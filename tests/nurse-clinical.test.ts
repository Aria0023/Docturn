import { afterEach, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createTestApp, login, DEV_PASSWORD, type TestContext } from "./helpers.js";
import { hashPassword } from "../server/auth.js";
import { invalidateModules } from "../server/modules.js";
import { runStatEscalationSweep } from "../server/services/escalation.js";
import { patientCareTeam } from "../server/routes/oncall.js";

/**
 * PACKAGE 1 — nurses / unit staff as first-class clinical users.
 *
 * Pins, as authorization tests, exactly what a nurse (role "staff") CAN and
 * CANNOT do: full secure messaging (direct + group, STAT send/receive/ack),
 * legitimate membership of a patient's care-team thread (receive + ack a STAT
 * there), a real escalation + broadcast + push audience — and the forbidden
 * side: never a care-team admission-unit member, never offered an admission to
 * accept, and the platform operator never joins a tenant's patient thread.
 */
let ctx: TestContext;
beforeEach(async () => { ctx = await createTestApp(); });
afterEach(async () => { invalidateModules(); await ctx.handle.close(); });

const orgId = () => ctx.seedResult.orgId;
type Agent = Awaited<ReturnType<typeof login>>["agent"];

/** A real nurse account (role "staff") that can sign straight in. */
async function makeNurse(username = "rn.one", displayName = "RN One") {
  const u = await ctx.storage.createUser({
    organizationId: orgId(),
    username,
    passwordHash: await hashPassword(DEV_PASSWORD),
    role: "staff",
    displayName,
    credential: "RN",
    jobTitle: "Charge nurse, ED",
    phone: null,
    twoFactorEnabled: false,
    mustChangePassword: false,
  } as never);
  const { agent } = await login(ctx.app, { username, password: DEV_PASSWORD });
  return { agent, id: (u as { id: number }).id };
}

/** Admit a patient and have chen accept it — a real care team with a thread. */
async function admitAndAccept() {
  const { agent: er } = await login(ctx.app, { username: "er.doc" });
  const { agent: chen } = await login(ctx.app, { username: "chen" });
  const p = (await er.post("/api/patients").send({ initials: "NT", roomNumber: "7", issueSummary: "obs", acuity: 2 })).body;
  const a = (await er.post("/api/assignments").send({ patientId: p.id, mode: "manual", hospitalistId: ctx.seedResult.hospitalistIds.chen })).body;
  await chen.patch(`/api/assignments/${a.id}/accept`).expect(200);
  return { er, chen, patient: p };
}

describe("a nurse is a full secure-messaging participant", () => {
  it("is found in the directory, and can start AND hold a group thread with a STAT that a clinician acknowledges", async () => {
    const { agent: nurse, id: nurseId } = await makeNurse();
    const { agent: chen } = await login(ctx.app, { username: "chen" });

    // A clinician can find the nurse in the messaging directory.
    const people = (await chen.get("/api/messaging/people")).body as Array<{ userId: number; role: string }>;
    expect(people.find((p) => p.userId === nurseId)).toMatchObject({ role: "staff" });

    // The nurse STARTS a group thread with two clinicians.
    const chenId = ctx.seedResult.userIds.chen!;
    const patelId = ctx.seedResult.userIds.patel!;
    const convo = await nurse.post("/api/messaging/conversations").send({ type: "group", name: "Bed 7 huddle", participantIds: [chenId, patelId] });
    expect(convo.status).toBe(201);
    expect(convo.body.type).toBe("group");

    // …and HOLDS it: sends a STAT the clinician receives and acknowledges.
    const sent = await nurse.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "STAT: bed 7 crashing", priority: "stat" });
    expect(sent.status).toBe(201);
    const ack = await chen.post("/api/messaging/messages/ack").send({ messageIds: [sent.body.id] });
    expect(ack.status).toBe(204);
    const rows = (await chen.get(`/api/messaging/conversations/${convo.body.id}/messages`)).body;
    const msg = rows.find((m: { id: number }) => m.id === sent.body.id);
    expect(msg.acknowledgedByMe).toBe(true);
    expect(msg.ackCount).toBe(1);
  });

  it("RECEIVES a STAT with a content-free lock-screen push, and can acknowledge it", async () => {
    const { agent: nurse, id: nurseId } = await makeNurse();
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const convo = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [nurseId] });
    const before = ctx.push.sent.length;
    const sent = await chen.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "STAT please call", priority: "stat" });
    expect(sent.status).toBe(201);
    // A content-free wake-up reached the nurse's device — never any PHI.
    const pushes = ctx.push.sent.slice(before).filter((p) => p.userId === nurseId);
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.title).toBe("STAT secure message");
    expect(pushes[0]!.title).not.toMatch(/call|STAT please/);

    // The nurse owes an ack, and can give it.
    const list = (await nurse.get("/api/messaging/conversations")).body as Array<{ id: number; statAwaiting: number }>;
    expect(list.find((c) => c.id === convo.body.id)!.statAwaiting).toBe(1);
    expect((await nurse.post("/api/messaging/messages/ack").send({ messageIds: [sent.body.id] })).status).toBe(204);
  });

  it("is a real STAT-escalation audience: an unacknowledged STAT to a nurse re-alerts, then escalates to their covering provider", async () => {
    const { agent: nurse, id: nurseId } = await makeNurse();
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const patelId = ctx.seedResult.userIds.patel!;
    // The nurse designated a covering provider.
    await ctx.storage.setUserPreference(orgId(), nurseId, "coveringUserId", patelId);
    const convo = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [nurseId] });
    const sent = await chen.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "STAT", priority: "stat" });

    const sweep = await runStatEscalationSweep(ctx.storage, { realertMs: 0, escalateMs: 0 });
    expect(sweep.realerted).toBeGreaterThanOrEqual(1);
    expect(sweep.escalated).toBeGreaterThanOrEqual(1);
    // The nurse's own delivery row records both steps, and WHO it escalated to.
    const delivery = (await ctx.storage.listDeliveryForMessages([sent.body.id])).find((d) => d.userId === nurseId)!;
    expect(delivery.realertedAt).toBeTruthy();
    expect(delivery.escalatedAt).toBeTruthy();
    expect(delivery.escalatedToUserId).toBe(patelId);
  });
});

describe("a nurse and a patient's care-team thread", () => {
  it("can be added to a patient thread by a clinician on it, then receive + ACK a STAT there, and counts as care team", async () => {
    const { chen, patient } = await admitAndAccept();
    const { agent: nurse, id: nurseId } = await makeNurse();
    const thread = (await chen.post("/api/messaging/patient-thread").send({ patientId: patient.id })).body;

    // A clinician on the thread adds the nurse (an audited PHI grant).
    const add = await chen.post(`/api/messaging/patient-thread/${thread.id}/members`).send({ userId: nurseId });
    expect(add.status).toBe(201);
    expect(add.body.participantIds).toContain(nurseId);

    // The nurse can now read the thread and acknowledge a STAT in it.
    const stat = await chen.post("/api/messaging/send").send({ conversationId: thread.id, content: "STAT: new orders", priority: "stat" });
    const rows = (await nurse.get(`/api/messaging/conversations/${thread.id}/messages`)).body;
    expect(rows.some((m: { id: number }) => m.id === stat.body.id)).toBe(true);
    expect((await nurse.post("/api/messaging/messages/ack").send({ messageIds: [stat.body.id] })).status).toBe(204);

    // The nurse is now a legitimate member of the patient's care team.
    const fresh = (await ctx.storage.getPatient(orgId(), patient.id))!;
    const team = await patientCareTeam(ctx.storage, orgId(), fresh);
    expect(team.has(nurseId)).toBe(true);

    // The add is audited as a PHI grant with ids only (never patient data).
    const audit = await ctx.storage.listAuditLogs(orgId(), 50);
    const row = audit.find((r) => r.action === "message.patient_thread_joined" && (r.details as { addedUserId?: number })?.addedUserId === nurseId);
    expect(row).toBeTruthy();
    expect(JSON.stringify(row!.details)).not.toMatch(/NT/); // no patient initials in the detail
  });

  it("a nurse NOT on the thread cannot self-join, cannot read it, and cannot add themselves", async () => {
    const { chen, patient } = await admitAndAccept();
    const thread = (await chen.post("/api/messaging/patient-thread").send({ patientId: patient.id })).body;
    const { agent: outsider } = await makeNurse("rn.out", "RN Outsider");

    // Self-join of a patient thread is for the care team / oversight only.
    expect((await outsider.post("/api/messaging/patient-thread").send({ patientId: patient.id })).status).toBe(403);
    // Reading it is forbidden (participant-only).
    expect((await outsider.get(`/api/messaging/conversations/${thread.id}/messages`)).status).toBe(403);
    // And a non-participant non-oversight caller cannot add anyone (same 404 as missing).
    const other = await makeNurse("rn.two", "RN Two");
    expect((await outsider.post(`/api/messaging/patient-thread/${thread.id}/members`).send({ userId: other.id })).status).toBe(404);
  });

  it("the platform operator is never added to a tenant's patient thread", async () => {
    const { chen, patient } = await admitAndAccept();
    const thread = (await chen.post("/api/messaging/patient-thread").send({ patientId: patient.id })).body;
    const dev = (await ctx.storage.getUserByUsername((await ctx.storage.getOrganizationByCode("DOCTURN"))!.id, "dev"))!;
    expect((await chen.post(`/api/messaging/patient-thread/${thread.id}/members`).send({ userId: dev.id })).status).toBe(400); // not in this org
  });
});

describe("a nurse is never an admission unit member and never accepts an admission", () => {
  it("cannot be linked into a care-team admission unit, and the candidate list says so", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const { id: nurseId } = await makeNurse();
    const cands = (await chen.get("/api/care-team/candidates")).body as Array<{ userId: number; canJoinUnit: boolean }>;
    expect(cands.find((c) => c.userId === nurseId)!.canJoinUnit).toBe(false);
    const link = await chen.post("/api/care-team/members").send({ memberUserId: nurseId });
    expect(link.status).toBe(409);
    expect(link.body.error).toBe("member_cannot_accept");
  });

  it("cannot accept, decline, reassign or send an admission", async () => {
    const { agent: nurse } = await makeNurse();
    const pending = (await ctx.storage.listAssignments(orgId())).find((a) => a.status === "pending")!;
    expect((await nurse.patch(`/api/assignments/${pending.id}/accept`).send({})).status).toBe(403);
    expect((await nurse.patch(`/api/assignments/${pending.id}/reject`).send({})).status).toBe(403);
    expect((await nurse.post("/api/assignments").send({ patientId: pending.patientId, mode: "round_robin" })).status).toBe(403);
    expect((await ctx.storage.getAssignment(orgId(), pending.id))!.status).toBe("pending");
  });
});

describe("a nurse is a first-class broadcast and reachability audience", () => {
  it("a broadcast targeted to staff reaches the nurse (WS recipient), who can acknowledge it; the tally counts them", async () => {
    const { agent: director } = await login(ctx.app, { username: "director" });
    const { agent: nurse, id: nurseId } = await makeNurse();
    const before = ctx.ws.delivered.length;
    const b = await director.post("/api/broadcasts").send({ message: "Downtime at 02:00", severity: "urgent", audience: ["staff"] });
    expect(b.status).toBe(201);
    expect((await ctx.storage.getBroadcast(orgId(), b.body.id))!.recipientIds).toEqual([nurseId]);
    // The live frame went to the nurse as a RECIPIENT (Acknowledge button).
    const frame = ctx.ws.delivered.slice(before).find((d) =>
      (d.message as { type?: string }).type === "BROADCAST_CREATED" && d.userIds.includes(nurseId));
    expect(frame).toBeTruthy();
    expect((frame!.message as { broadcast: { recipient: boolean } }).broadcast.recipient).toBe(true);

    // The nurse sees it addressed to them and can acknowledge.
    const mine = (await nurse.get("/api/broadcasts")).body.find((x: { id: number }) => x.id === b.body.id);
    expect(mine).toMatchObject({ recipient: true, ackRequired: true });
    expect((await nurse.post(`/api/broadcasts/${b.body.id}/ack`)).status).toBe(204);
    const afterAck = (await director.get("/api/broadcasts")).body.find((x: { id: number }) => x.id === b.body.id);
    expect(afterAck).toMatchObject({ ackCount: 1, total: 1 });
  });

  it("the director's alert-reach list includes the nurse", async () => {
    const { agent: director } = await login(ctx.app, { username: "director" });
    const { id: nurseId } = await makeNurse();
    const reach = (await director.get("/api/org/alert-reach")).body.people as Array<{ userId: number; role: string }>;
    expect(reach.find((p) => p.userId === nurseId)).toMatchObject({ role: "staff" });
  });
});
