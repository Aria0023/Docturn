import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestApp, type TestContext } from "./helpers.js";
import {
  acknowledgeAssignment,
  notifyAssignment,
  runAdmissionAlertSweep,
} from "../server/services/notifications.js";
import { getNotificationProfile, invalidateConfig } from "../server/config.js";
import type { Assignment } from "@shared/schema";

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestApp();
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx.handle.close();
});

function fakeAssignment(): Assignment {
  return {
    id: 9999,
    organizationId: ctx.seedResult.orgId,
    patientId: ctx.seedResult.patientIds.sc!,
    hospitalistId: ctx.seedResult.hospitalistIds.chen!,
    erDoctorId: ctx.seedResult.userIds["er.doc"]!,
    status: "pending",
    via: "round_robin",
    acceptedByUserId: null,
    expiresAt: new Date(Date.now() + 600000),
    createdAt: new Date(),
    resolvedAt: null,
    acceptedAt: null,
    endReason: null,
    repushDueAt: null,
    smsDueAt: null,
  };
}

/** The expiry sweep's alert step, as if the clock were `sec` seconds later. */
const sweepAfter = (sec: number) => runAdmissionAlertSweep(new Date(Date.now() + sec * 1000));

async function realPending(initials: string) {
  const p = await ctx.storage.createPatient({
    organizationId: ctx.seedResult.orgId, initials, roomNumber: null, issueSummary: "", specialty: null,
    department: null, acuity: null, status: "waiting", erDoctorId: ctx.seedResult.userIds["er.doc"]!, assignedHospitalistId: null, ehrId: null,
  });
  return ctx.storage.createAssignment({
    organizationId: ctx.seedResult.orgId, patientId: p.id, hospitalistId: ctx.seedResult.hospitalistIds.chen!,
    erDoctorId: ctx.seedResult.userIds["er.doc"]!, status: "pending", via: "round_robin", acceptedByUserId: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
}

async function setProfile(mode: string, carrier = "console") {
  await ctx.storage.setOrgSetting(
    ctx.seedResult.orgId,
    "notification_profile",
    { mode, smsCarrier: carrier, ackTimeoutSec: 90, escalationTimeoutSec: 180 },
    ctx.seedResult.userIds.director!,
  );
  // Warm the config cache with real timers so the DB read doesn't run under
  // fake timers later, and reflects this test's profile (not a stale one).
  invalidateConfig(ctx.seedResult.orgId);
  await getNotificationProfile(ctx.seedResult.orgId);
}

describe("notification delivery & escalation", () => {
  it("push-first: WS + one content-free push, no SMS in push mode", async () => {
    await setProfile("push");
    const chenUserId = ctx.seedResult.userIds.chen!;
    await ctx.storage.updateUser(chenUserId, { phone: "+15551234567" });
    const real = await realPending("PF");
    await notifyAssignment(real, [chenUserId]);

    // WS got the assignment; push fired; no PHI in the push title.
    expect(ctx.ws.delivered.some((d) => (d.message as any).type === "ASSIGNMENT_CREATED")).toBe(true);
    expect(ctx.push.sent.length).toBeGreaterThanOrEqual(1);
    expect(ctx.push.sent[0]!.title).toBe("New assignment");

    // Well past escalation; push mode re-pushes but must NOT send SMS.
    const r = await sweepAfter(200);
    expect(r.repushed).toBe(1);
    expect(ctx.sms.sent.length).toBe(0);
  });

  it("escalates to SMS when unacknowledged past the timeout (push_sms)", async () => {
    await setProfile("push_sms");
    const chenUserId = ctx.seedResult.userIds.chen!;
    // Give Chen a phone so SMS escalation has a destination.
    await ctx.storage.updateUser(chenUserId, { phone: "+15551234567" });

    // A REAL pending request: escalation re-reads it and only fires while it
    // is still waiting.
    const real = await realPending("NT");
    await notifyAssignment(real, [chenUserId]);
    // Not yet due: nothing.
    expect((await sweepAfter(30)).texted).toBe(0);
    await sweepAfter(200);

    expect(ctx.sms.sent.length).toBe(1);
    // Claimed once: a second sweep (or a second server) sends nothing more.
    await sweepAfter(400);
    expect(ctx.sms.sent.length).toBe(1);
    // No PHI in the SMS body.
    expect(ctx.sms.sent[0]!.body).not.toMatch(/SC|204|chest/i);
  });

  it("an accepted request sends no re-push and no SMS", async () => {
    await setProfile("push_sms");
    const chenUserId = ctx.seedResult.userIds.chen!;
    await ctx.storage.updateUser(chenUserId, { phone: "+15551234567" });
    const real = await realPending("NA");
    await notifyAssignment(real, [chenUserId]);
    const pushesBefore = ctx.push.sent.length;
    await ctx.storage.updateAssignment(ctx.seedResult.orgId, real.id, { status: "accepted", resolvedAt: new Date() });
    await sweepAfter(200);
    expect(ctx.push.sent.length).toBe(pushesBefore);
    expect(ctx.sms.sent.length).toBe(0);
  });

  it("acknowledging before the timeout sends zero SMS", async () => {
    await setProfile("push_sms");
    const chenUserId = ctx.seedResult.userIds.chen!;
    await ctx.storage.updateUser(chenUserId, { phone: "+15551234567" });

    const a = await realPending("AK");
    await notifyAssignment(a, [chenUserId]);
    acknowledgeAssignment(a.id);
    await sweepAfter(200);

    expect(ctx.sms.sent.length).toBe(0);
  });

  it("survives a restart: the chase lives in the database, not in a timer (finding 143)", async () => {
    await setProfile("push_sms");
    const chenUserId = ctx.seedResult.userIds.chen!;
    await ctx.storage.updateUser(chenUserId, { phone: "+15551234567" });
    const a = await realPending("RS");
    await notifyAssignment(a, [chenUserId]);
    // What a restarted server finds: due times on the row itself.
    const row = await ctx.storage.getAssignment(ctx.seedResult.orgId, a.id);
    expect(row!.repushDueAt).not.toBeNull();
    expect(row!.smsDueAt).not.toBeNull();
    // No in-process timer is needed: the sweep alone re-pushes and texts.
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ctx.sms.sent.length).toBe(0);
    vi.useRealTimers();
    const pushesBefore = ctx.push.sent.length;
    const r = await sweepAfter(200);
    expect(r).toEqual({ repushed: 1, texted: 1 });
    expect(ctx.push.sent.length).toBeGreaterThan(pushesBefore);
    expect(ctx.sms.sent.length).toBe(1);
  });

  it("a fake (unsaved) request schedules nothing and never throws", async () => {
    await setProfile("push_sms");
    await notifyAssignment(fakeAssignment(), [ctx.seedResult.userIds.chen!]);
    expect(await sweepAfter(200)).toEqual({ repushed: 0, texted: 0 });
  });
});
