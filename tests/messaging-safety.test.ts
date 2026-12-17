import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { auditLogs } from "@shared/schema";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { runStatEscalationSweep } from "../server/services/escalation.js";
import { recordDelivered } from "../server/services/delivery.js";
import { ensureDemoStaff, ensureDemoTenants } from "../server/seed.js";

/**
 * Messaging safety — the server half of the defects a multi-user simulation
 * found (H2, H3, H6, M1, M2, M4, M6, M7, L1). Each test fails on the code as
 * it was. The browser half is scripts/messaging-safety-check.mjs.
 */
let ctx: TestContext;
let nurseId = 0;
beforeEach(async () => {
  ctx = await createTestApp();
  // The demo charge nurse (role "staff") and a second organization.
  await ensureDemoStaff(ctx.storage, ctx.seedResult.orgId);
  await ensureDemoTenants(ctx.storage);
  nurseId = (await ctx.storage.getUserByUsername(ctx.seedResult.orgId, "nurse"))!.id;
});
afterEach(async () => {
  await ctx.handle.close();
});

const uid = (name: string) => (name === "nurse" ? nurseId : ctx.seedResult.userIds[name]!);
const frames = (type: string) =>
  ctx.ws.delivered.filter((d) => (d.message as { type?: string }).type === type);
async function direct(agent: Awaited<ReturnType<typeof login>>["agent"], other: number) {
  const r = await agent.post("/api/messaging/conversations").send({ type: "direct", participantIds: [other] });
  expect([200, 201]).toContain(r.status);
  return r.body as { id: number; participantIds: number[] };
}

describe("H2 / M6 / M7 — conversation validation", () => {
  it("refuses a thread with only yourself, a 'direct' with more than two people, and an over-long name", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const self = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [uid("chen")] });
    expect(self.status).toBe(400);
    expect(self.body.error).toBe("no_recipients");

    const three = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [uid("patel"), uid("lopez")] });
    expect(three.status).toBe(400);
    expect(three.body.error).toBe("direct_needs_one_recipient");

    const long = await chen.post("/api/messaging/conversations").send({ type: "group", name: "x".repeat(81), participantIds: [uid("patel"), uid("lopez")] });
    expect(long.status).toBe(400);
    const unnamed = await chen.post("/api/messaging/conversations").send({ type: "group", participantIds: [uid("patel"), uid("lopez")] });
    expect(unnamed.status).toBe(400);
    expect(unnamed.body.error).toBe("group_name_required");
  });

  it("returns the existing direct thread instead of opening a duplicate", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const first = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [uid("patel")] });
    expect(first.status).toBe(201);
    const again = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [uid("patel")] });
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.existing).toBe(true);
    // …from the other side too.
    const other = await patel.post("/api/messaging/conversations").send({ type: "direct", participantIds: [uid("chen")] });
    expect(other.status).toBe(200);
    expect(other.body.id).toBe(first.body.id);
    const list = (await chen.get("/api/messaging/conversations")).body as Array<{ type: string; participantIds: number[] }>;
    expect(list.filter((c) => c.type === "direct" && c.participantIds.includes(uid("patel")))).toHaveLength(1);
  });

  it("answers ids beyond the integer range with 400, never 500", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const big = 2 ** 40;
    expect((await chen.post("/api/messaging/send").send({ conversationId: big, content: "x" })).status).toBe(400);
    expect((await chen.post("/api/messaging/messages/mark-read").send({ messageIds: [big] })).status).toBe(400);
    expect((await chen.post("/api/messaging/messages/ack").send({ messageIds: [big] })).status).toBe(400);
    expect((await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [big] })).status).toBe(400);
  });

  it("bounds a broadcast's length", async () => {
    const { agent: director } = await login(ctx.app, { username: "director" });
    const huge = await director.post("/api/broadcasts").send({ message: "x".repeat(20_001), severity: "info" });
    expect(huge.status).toBe(400);
    const ok = await director.post("/api/broadcasts").send({ message: "Downtime drill at 14:00", severity: "info" });
    expect(ok.status).toBe(201);
  });

  it("L1: refuses a message made only of zero-width / invisible characters", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const c = await direct(chen, uid("patel"));
    const r = await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "\u200B\u200D\uFEFF \u2060" });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("empty_message");
    expect((await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "ok\u200B" })).status).toBe(201);
  });
});

describe("H3 — the sender is told the REAL escalation outcome", () => {
  async function statTo(recipient: string) {
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const c = await direct(er, uid(recipient));
    const sent = await er.post("/api/messaging/send").send({ conversationId: c.id, content: "STAT bed 4", priority: "stat" });
    expect(sent.status).toBe(201);
    const row = async () =>
      ((await er.get(`/api/messaging/conversations/${c.id}/messages`)).body as Array<{ id: number; deliveries: any[] }>)
        .find((m) => m.id === sent.body.id)!.deliveries[0];
    return { er, c, messageId: sent.body.id as number, row };
  }

  it("no covering provider: 'no_covering', escalatedTo null — before AND after the step", async () => {
    const { row, messageId } = await statTo("chen");
    // Before: the thread row already says it will not escalate.
    expect((await row()).covering).toBeNull();
    ctx.ws.delivered = [];
    await runStatEscalationSweep(ctx.storage, { realertMs: 0, escalateMs: 0 });
    const d = await row();
    expect(d.escalatedAt).toBeTruthy();
    expect(d.escalatedTo).toBeNull();
    expect(d.escalationOutcome).toBe("no_covering");
    const frame = frames("STAT_ESCALATED").find((f) => (f.message as any).messageId === messageId)!;
    expect((frame.message as any).escalatedTo).toBeNull();
    expect((frame.message as any).coveringUserId).toBeNull();
    const audit = await ctx.handle.db.select().from(auditLogs).where(eq(auditLogs.action, "message.stat_escalation_no_covering"));
    expect(audit).toHaveLength(1);
  });

  it("covering provider set: escalatedTo names them, with the time", async () => {
    await ctx.storage.setUserPreference(ctx.seedResult.orgId, uid("chen"), "coveringUserId", uid("patel"));
    const { row, messageId } = await statTo("chen");
    expect((await row()).covering).toMatchObject({ userId: uid("patel"), displayName: "Dr. Sara Grant" });
    ctx.ws.delivered = [];
    await runStatEscalationSweep(ctx.storage, { realertMs: 0, escalateMs: 0 });
    const d = await row();
    expect(d.escalationOutcome).toBe("escalated");
    expect(d.escalatedTo).toMatchObject({ userId: uid("patel"), displayName: "Dr. Sara Grant" });
    expect(d.escalatedAt).toBeTruthy();
    const frame = frames("STAT_ESCALATED").find((f) => (f.message as any).messageId === messageId && (f.message as any).userId === uid("chen"))!;
    expect((frame.message as any).escalatedTo).toMatchObject({ userId: uid("patel"), displayName: "Dr. Sara Grant" });
  });
});

describe("H6 — everyone in the organization can be messaged; real groups", () => {
  it("lists every active member of MY organization (all roles), never me, never a deactivated account", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    let people = (await chen.get("/api/messaging/people").expect(200)).body as Array<{ userId: number; role: string; displayName: string }>;
    const roles = new Set(people.map((p) => p.role));
    for (const r of ["hospitalist", "er_doctor", "director", "er_director", "staff"]) expect(roles.has(r)).toBe(true);
    expect(people.some((p) => p.userId === uid("chen"))).toBe(false);
    expect(people.some((p) => p.userId === uid("nurse"))).toBe(true);
    // Org isolation: nobody from another organization.
    const mine = new Set((await ctx.storage.listUsers(ctx.seedResult.orgId)).map((u) => u.id));
    expect(people.every((p) => mine.has(p.userId))).toBe(true);
    // A nurse can be messaged by a hospitalist, and the other way round.
    const { agent: nurse } = await login(ctx.app, { username: "nurse" });
    const c = await direct(chen, uid("nurse"));
    expect((await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "hi" })).status).toBe(201);
    expect((await nurse.get(`/api/messaging/conversations/${c.id}/messages`)).status).toBe(200);

    const { agent: director } = await login(ctx.app, { username: "director" });
    expect((await director.post(`/api/accounts/${uid("wu")}/deactivate`)).status).toBeLessThan(300);
    people = (await chen.get("/api/messaging/people").expect(200)).body;
    expect(people.some((p) => p.userId === uid("wu"))).toBe(false);
    expect((await supertestAnon().get("/api/messaging/people")).status).toBe(401);
  });

  it("group: create, list members, add / remove by the creator or a director in it — enforced and audited", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const { agent: lopez } = await login(ctx.app, { username: "lopez" });
    const { agent: director } = await login(ctx.app, { username: "director" });
    const made = await chen.post("/api/messaging/conversations").send({ type: "group", name: "ED huddle", participantIds: [uid("patel"), uid("director")] });
    expect(made.status).toBe(201);
    const gid = made.body.id as number;
    expect(made.body.createdByUserId).toBe(uid("chen"));

    const members = (await patel.get(`/api/messaging/conversations/${gid}/members`).expect(200)).body;
    expect(members.members.map((m: any) => m.userId).sort()).toEqual([uid("chen"), uid("patel"), uid("director")].sort());
    expect(members.canManage).toBe(false);
    expect(members.members.find((m: any) => m.userId === uid("chen")).creator).toBe(true);
    expect((await chen.get(`/api/messaging/conversations/${gid}/members`)).body.canManage).toBe(true);
    // Not a member (and another organization): the same 404 as a missing thread.
    expect((await lopez.get(`/api/messaging/conversations/${gid}/members`)).status).toBe(404);
    const { agent: voss } = await login(ctx.app, { orgCode: "HOSP", username: "director" });
    expect((await voss.get(`/api/messaging/conversations/${gid}/members`)).status).toBe(404);
    expect((await voss.post(`/api/messaging/conversations/${gid}/members`).send({ userId: uid("lopez") })).status).toBe(404);

    // A plain member cannot add or remove.
    expect((await patel.post(`/api/messaging/conversations/${gid}/members`).send({ userId: uid("lopez") })).status).toBe(403);
    expect((await patel.delete(`/api/messaging/conversations/${gid}/members/${uid("director")}`)).status).toBe(403);
    // The creator can; so can a director who is in the group.
    expect((await chen.post(`/api/messaging/conversations/${gid}/members`).send({ userId: uid("lopez") })).status).toBe(201);
    expect((await lopez.get(`/api/messaging/conversations/${gid}/messages`)).status).toBe(200);
    expect((await director.post(`/api/messaging/conversations/${gid}/members`).send({ userId: uid("nurse") })).status).toBe(201);
    expect((await director.delete(`/api/messaging/conversations/${gid}/members/${uid("lopez")}`)).status).toBe(200);
    // Removed: the thread is gone for them at once.
    expect((await lopez.get(`/api/messaging/conversations/${gid}/messages`)).status).toBe(403);
    // Somebody from another organization can never be added.
    const hosp = await ctx.storage.getOrganizationByCode("HOSP");
    const outsider = (await ctx.storage.listUsers(hosp!.id))[0]!;
    expect((await chen.post(`/api/messaging/conversations/${gid}/members`).send({ userId: outsider.id })).status).toBe(400);
    // A member may leave.
    expect((await patel.delete(`/api/messaging/conversations/${gid}/members/${uid("patel")}`)).status).toBe(200);
    // A 1:1 thread has no member management.
    const d = await direct(chen, uid("patel"));
    expect((await chen.post(`/api/messaging/conversations/${d.id}/members`).send({ userId: uid("lopez") })).status).toBe(409);

    const audit = await ctx.handle.db.select().from(auditLogs).where(eq(auditLogs.resourceId, gid));
    const actions = audit.filter((a) => a.resourceType === "conversation").map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["conversation.group_created", "conversation.member_added", "conversation.member_removed", "conversation.member_left"]));
    // Ids only — the group's name never reaches the audit log.
    expect(JSON.stringify(audit.map((a) => a.details))).not.toContain("ED huddle");
    expect(frames("CONVERSATION_MEMBERS_CHANGED").length).toBeGreaterThan(0);
  });
});

describe("M1 / M2 — honest delivery", () => {
  it("refuses a direct message whose only recipient is deactivated; warns in a group", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const { agent: director } = await login(ctx.app, { username: "director" });
    const c = await direct(chen, uid("wu"));
    const g = await chen.post("/api/messaging/conversations").send({ type: "group", name: "Night team", participantIds: [uid("wu"), uid("patel")] });
    expect((await director.post(`/api/accounts/${uid("wu")}/deactivate`)).status).toBeLessThan(300);

    const refused = await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "are you there?" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("recipient_deactivated");
    expect(await ctx.storage.listMessagesPage(ctx.seedResult.orgId, c.id)).toMatchObject({ messages: [] });

    const warned = await chen.post("/api/messaging/send").send({ conversationId: g.body.id, content: "team update" });
    expect(warned.status).toBe(201);
    expect(warned.body.deactivatedRecipients).toEqual([uid("wu")]);
  });

  it("a message is 'sent' until one of the recipient's devices receives it, then 'delivered', then 'read'", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const c = await direct(chen, uid("patel"));
    const sent = await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "ping" });
    const mine = async () =>
      ((await chen.get(`/api/messaging/conversations/${c.id}/messages`)).body as Array<{ id: number; deliveries: any[] }>)
        .find((m) => m.id === sent.body.id)!.deliveries[0];
    // Stored, nobody's device has it: NOT delivered.
    let d = await mine();
    expect(d.deliveredAt).toBeNull();
    expect(d.status).toBe("sent");
    const live = frames("MESSAGE_RECEIVED").find((f) => (f.message as any).message.id === sent.body.id)!;
    expect((live.message as any).message.deliveries[0].status).toBe("sent");

    // The recipient's device fetches its messages: delivered, and the sender is told live.
    ctx.ws.delivered = [];
    await patel.get("/api/messaging/conversations").expect(200);
    d = await mine();
    expect(d.deliveredAt).toBeTruthy();
    expect(d.status).toBe("delivered");
    const told = frames("MESSAGE_DELIVERED");
    expect(told).toHaveLength(1);
    expect(told[0]!.userIds).toEqual([uid("chen")]);
    expect(told[0]!.message).toMatchObject({ conversationId: c.id, messageIds: [sent.body.id], userId: uid("patel") });
    // Once only.
    await patel.get("/api/messaging/conversations").expect(200);
    expect(frames("MESSAGE_DELIVERED")).toHaveLength(1);

    await patel.post("/api/messaging/messages/mark-read").send({ messageIds: [sent.body.id] }).expect(204);
    expect((await mine()).status).toBe("read");
  });

  it("a delivery confirmation only changes the confirming user's own rows", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const c = await direct(chen, uid("patel"));
    const sent = await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "ping" });
    // lopez is not in the thread: confirming changes nothing.
    expect(await recordDelivered(ctx.seedResult.orgId, uid("lopez"), [sent.body.id])).toBe(0);
    expect(await recordDelivered(ctx.seedResult.orgId, uid("patel"), [sent.body.id])).toBe(1);
    expect(await recordDelivered(ctx.seedResult.orgId, uid("patel"), [sent.body.id])).toBe(0);
  });
});

describe("M4 — reading on one device clears the reader's other devices", () => {
  it("MESSAGE_READ goes to the reader's own sessions as well as the sender", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const c = await direct(chen, uid("patel"));
    const sent = await chen.post("/api/messaging/send").send({ conversationId: c.id, content: "ping" });
    ctx.ws.delivered = [];
    await patel.post("/api/messaging/messages/mark-read").send({ messageIds: [sent.body.id] }).expect(204);
    const read = frames("MESSAGE_READ");
    expect(read).toHaveLength(1);
    expect(read[0]!.userIds).toEqual(expect.arrayContaining([uid("chen"), uid("patel")]));
    expect(JSON.stringify(read[0]!.message)).not.toContain("ping");
  });
});

describe("H4 — the STATs I still owe an acknowledgement travel with the list (ids + sender, no content)", () => {
  it("statPending names the sender and the message id until I acknowledge", async () => {
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const c = await direct(er, uid("chen"));
    const stat = await er.post("/api/messaging/send").send({ conversationId: c.id, content: "STAT bed 9 now", priority: "stat" });
    await er.post("/api/messaging/send").send({ conversationId: c.id, content: "routine follow-up" });
    let row = ((await chen.get("/api/messaging/conversations")).body as any[]).find((x) => x.id === c.id);
    expect(row.statPending).toHaveLength(1);
    expect(row.statPending[0]).toMatchObject({ messageId: stat.body.id, senderId: uid("er.doc"), senderName: "Dr. Erin Reyes" });
    expect(JSON.stringify(row.statPending)).not.toContain("bed 9");
    await chen.post("/api/messaging/messages/ack").send({ messageIds: [stat.body.id] }).expect(204);
    row = ((await chen.get("/api/messaging/conversations")).body as any[]).find((x) => x.id === c.id);
    expect(row.statPending).toEqual([]);
  });
});

import supertest from "supertest";
function supertestAnon() {
  return supertest(ctx.app);
}
