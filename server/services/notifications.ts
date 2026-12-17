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
 * after the live WS + content-free push; escalation runs on timers and is
 * cancelled the moment the assignment is acknowledged.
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
  const profile = await getNotificationProfile(assignment.organizationId);
  scheduleEscalation(assignment, targetUserIds, profile);
}

function scheduleEscalation(
  assignment: Assignment,
  targetUserIds: number[],
  profile: {
    mode: string;
    smsCarrier: string;
    ackTimeoutSec: number;
    escalationTimeoutSec: number;
  },
) {
  // Re-push after ackTimeout if still unacknowledged.
  // "Still waiting" is read from the database when the timer fires: an
  // accepted, declined, cancelled, reassigned or expired request alerts nobody.
  const stillPending = async () => {
    if (isAcknowledged(assignment.id)) return false;
    try {
      const cur = await storage().getAssignment(assignment.organizationId, assignment.id);
      return !!cur && cur.status === "pending";
    } catch {
      return false;
    }
  };
  const t1 = setTimeout(async () => {
    if (!(await stillPending())) return;
    for (const userId of targetUserIds) {
      deps.push
        .send(userId, { title: "New assignment" })
        .catch((e) => console.error("[notify] re-push failed", e));
    }
  }, profile.ackTimeoutSec * 1000);
  t1.unref?.();

  // SMS after escalationTimeout, only if mode includes SMS and still unacked.
  if (profile.mode === "push") return;
  const t2 = setTimeout(async () => {
    if (!(await stillPending())) return;
    void escalateSms(assignment, targetUserIds, profile.smsCarrier);
  }, profile.escalationTimeoutSec * 1000);
  t2.unref?.();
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
