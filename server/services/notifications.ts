import type { Assignment } from "@shared/schema";
import { getNotificationProfile } from "../config.js";
import { storage } from "../storage.js";
import { smsFor, type SmsService } from "./sms.js";
import { smsAllowedForOrg } from "../integrations/gates.js";

/**
 * Out-of-app delivery. Push and SMS payloads carry NO PHI — only a generic
 * wake-up; the app fetches the body server-side over TLS. Every transport has a
 * stub default (no secrets); errors are swallowed and logged so the workflow
 * always continues (graceful degradation).
 *
 * Delivery model (05_WORKFLOWS.md §4): WebSocket → content-free push → after
 * ackTimeoutSec re-push → after escalationTimeoutSec, only if the org's mode
 * includes SMS, carrier SMS → optional voice → reroute. The escalation clock is
 * driven by ACKNOWLEDGEMENT, not send success.
 */
export interface PushTransport {
  send(userId: number, payload: { title: string }): Promise<void>;
}
export interface WsFanout {
  sendToUsers(userIds: number[], message: unknown): void;
  broadcast(orgId: number, message: unknown): void;
}

export class NoopPush implements PushTransport {
  sent: Array<{ userId: number; title: string }> = [];
  async send(userId: number, payload: { title: string }) {
    this.sent.push({ userId, title: payload.title });
  }
}

export class NoopWs implements WsFanout {
  delivered: Array<{ userIds: number[]; message: unknown }> = [];
  /** Org-wide fan-outs, recorded so tests can assert who was told what. */
  broadcasts: Array<{ orgId: number; message: unknown }> = [];
  sendToUsers(userIds: number[], message: unknown) {
    this.delivered.push({ userIds, message });
  }
  broadcast(orgId: number, message: unknown) {
    this.broadcasts.push({ orgId, message });
  }
}

export interface NotificationDeps {
  ws: WsFanout;
  push: PushTransport;
  /** Resolve an SMS adapter for a carrier (overridable in tests). */
  smsFor: (carrier: string) => SmsService;
}

let deps: NotificationDeps = {
  ws: new NoopWs(),
  push: new NoopPush(),
  smsFor,
};
export function configureNotifications(d: Partial<NotificationDeps>) {
  deps = { ...deps, ...d };
}
export function notificationDeps(): NotificationDeps {
  return deps;
}

/**
 * Send a content-free push WITHOUT waiting for it. Every alerting path (the
 * STAT sweep, an admission request, a code activation, the unread reminder)
 * uses this: a push service that never answers must never hold up the request
 * or the sweep that asked for it (finding 83). Failures are logged by kind
 * only (the transport bounds each send with its own timeout).
 */
export function pushInBackground(userId: number, payload: { title: string }, from = "notify"): void {
  let p: Promise<void>;
  try {
    p = Promise.resolve(deps.push.send(userId, payload));
  } catch (err) {
    p = Promise.reject(err);
  }
  p.catch((err) => console.error(`[${from}] push failed`, (err as Error)?.message ?? err));
}

/**
 * Tell every client in the org that assignment state changed (accept / reject /
 * reassign / cancel / expire / create), so the ER's sent board, the director's
 * board and hospitalists' pending lists all re-hydrate to the new truth. The
 * targeted ASSIGNMENT_CREATED push (notifyAssignment) still alerts the recipient.
 */
export function broadcastAssignmentChange(orgId: number) {
  try {
    deps.ws.broadcast(orgId, { type: "ASSIGNMENT_UPDATED" });
  } catch (err) {
    console.error("[notify] assignment broadcast failed", err);
  }
}

/**
 * Tell every signed-in session of ONE org that something round-robin depends
 * on changed — the sequential cursor (reset), on/off shift, caps, census,
 * rotation order, rotation membership, shift type, the roster or the org's
 * rotation config — so each client re-reads GET /api/rotation/next (and the
 * roster) instead of naming the pre-change provider as "Next up" in the
 * Director card, the ER Quick hint and the hospitalist chip (A.CON-SHO-29).
 * Content-free (no PHI, no ids): the client re-fetches what it may read.
 */
export function broadcastRotationChange(orgId: number) {
  try {
    deps.ws.broadcast(orgId, { type: "ROTATION_UPDATED" });
  } catch (err) {
    console.error("[notify] rotation broadcast failed", err);
  }
}

/**
 * A feature was switched on or off for ONE org (owner's console or "apply to
 * all"): every open app there re-reads GET /api/modules at once, so a menu
 * never keeps offering a feature the server now refuses. Content-free.
 */
export function broadcastModulesChange(orgId: number) {
  try {
    deps.ws.broadcast(orgId, { type: "MODULES_UPDATED" });
  } catch (err) {
    console.error("[notify] modules broadcast failed", err);
  }
}

/**
 * The org's admissions counter was reset (POST /api/admissions/reset): every
 * signed-in director re-reads GET /api/admissions. Content-free.
 */
export function broadcastAdmissionsChange(orgId: number) {
  try {
    deps.ws.broadcast(orgId, { type: "ADMISSIONS_UPDATED" });
  } catch (err) {
    console.error("[notify] admissions broadcast failed", err);
  }
}

/**
 * The org's shift names / hours changed (PATCH /api/org/shifts/:id): every
 * session re-reads GET /api/org/shifts. Content-free.
 */
export function broadcastShiftsChange(orgId: number) {
  try {
    deps.ws.broadcast(orgId, { type: "SHIFTS_UPDATED" });
  } catch (err) {
    console.error("[notify] shifts broadcast failed", err);
  }
}

/**
 * A clinician-driven schedule change landed for ONE org (a swap moved an
 * on-call slot's holder, or a time-off request changed state): every signed-in
 * session re-reads the on-call board and the Swaps & time off view. Content-free
 * (no PHI, no ids): the client re-fetches what it may read.
 */
export function broadcastScheduleChange(orgId: number) {
  try {
    deps.ws.broadcast(orgId, { type: "SCHEDULE_UPDATED" });
  } catch (err) {
    console.error("[notify] schedule broadcast failed", err);
  }
}

/** In-memory acknowledgement state, keyed by assignment id. */
const acked = new Set<number>();
export function acknowledgeAssignment(assignmentId: number) {
  acked.add(assignmentId);
}
export function isAcknowledged(assignmentId: number) {
  return acked.has(assignmentId);
}
export function _resetAcks() {
  acked.clear();
}

/**
 * Push-first delivery with timeout-gated SMS escalation. Returns immediately
 * after the live WS + content-free push. The re-push and the SMS step are
 * written onto the request in the DATABASE (repush_due_at / sms_due_at) and
 * carried out by the expiry sweep (runAdmissionAlertSweep), so a server
 * restart or a redeploy while an admission is waiting loses neither, and two
 * servers never both send them. Anything that ends the request (accept,
 * decline, cancel, move, timeout) clears them.
 */
export async function notifyAssignment(
  assignment: Assignment,
  targetUserIds: number[],
): Promise<void> {
  // 1. In-app, live (real).
  try {
    deps.ws.sendToUsers(targetUserIds, {
      type: "ASSIGNMENT_CREATED",
      assignment,
    });
  } catch (err) {
    console.error("[notify] ws failed", err);
  }

  // 2. Content-free push wake-up (no PHI).
  for (const userId of targetUserIds) pushInBackground(userId, { title: "New assignment" });

  // 3 & 4. Schedule ack-gated escalation per the org delivery profile.
  if (assignment.status !== "pending") return;
  try {
    const profile = await getNotificationProfile(assignment.organizationId);
    const now = Date.now();
    await storage().scheduleAssignmentAlerts(
      assignment.organizationId,
      assignment.id,
      new Date(now + profile.ackTimeoutSec * 1000),
      // SMS only where the org's mode includes it.
      profile.mode === "push" ? null : new Date(now + profile.escalationTimeoutSec * 1000),
    );
  } catch (err) {
    console.error("[notify] could not schedule the re-push", (err as Error).message);
  }
}

/**
 * The database-held alert chase (see notifyAssignment): re-push every request
 * still waiting whose re-push is due, and text those whose SMS step is due.
 * Each row is CLAIMED (its due time cleared) in the same statement that finds
 * it, so a second server or a re-run cannot send it twice. Run by the expiry
 * sweep; also safe to call directly.
 */
export async function runAdmissionAlertSweep(now: Date = new Date(), limit = 50): Promise<{ repushed: number; texted: number }> {
  const db = storage();
  let repushed = 0;
  let texted = 0;
  for (const a of await db.claimDueAssignmentRepush(now, limit)) {
    if (isAcknowledged(a.id)) continue;
    const ids = await alertTargets(a);
    for (const userId of ids) {
      deps.push.send(userId, { title: "New assignment" }).catch((e) => console.error("[notify] re-push failed", (e as Error).message));
    }
    repushed++;
  }
  for (const a of await db.claimDueAssignmentSms(now, limit)) {
    if (isAcknowledged(a.id)) continue;
    const profile = await getNotificationProfile(a.organizationId);
    if (profile.mode === "push") continue;
    await escalateSms(a, await alertTargets(a), profile.smsCarrier);
    texted++;
  }
  return { repushed, texted };
}

/** Who a waiting request alerts: the provider it waits on and their on-call unit. */
async function alertTargets(a: Assignment): Promise<number[]> {
  try {
    const h = await storage().getHospitalist(a.organizationId, a.hospitalistId);
    return h ? await storage().unitUserIds(a.organizationId, h.userId) : [];
  } catch {
    return [];
  }
}

async function escalateSms(
  assignment: Assignment,
  targetUserIds: number[],
  carrier: string,
) {
  // SMS switched off for the org (Settings → Integrations → Twilio): no text.
  if (!(await smsAllowedForOrg(assignment.organizationId))) return;
  const sms = deps.smsFor(carrier);
  for (const userId of targetUserIds) {
    try {
      const user = await storage().getUserById(userId);
      if (!user?.phone) continue;
      // No PHI — generic wake-up + deep link at most.
      const body = "New DocTurn assignment — open the app";
      await sms.send(user.phone, body);
      await storage().appendSmsHistory({
        organizationId: assignment.organizationId,
        userId,
        toPhone: user.phone,
        body,
        carrier: sms.carrier,
      });
    } catch (err) {
      console.error("[notify] sms escalation failed", err);
    }
  }
}
