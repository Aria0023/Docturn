import type { ScheduleSwap, TimeOffRequest, User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { CONSULT_KEY, catalogOf } from "../routes/consult-services.js";
import type { DatabaseStorage } from "../storage.js";
import { normalizeName } from "./amion.js";
import { holderOf, onCallPinsFor } from "./consults.js";
import {
  broadcastRotationChange,
  broadcastScheduleChange,
  notificationDeps,
  pushInBackground,
} from "./notifications.js";
import { routableProviders } from "./rotation.js";
import { getSelectedSource } from "./schedule-sources/index.js";
import { listManualSlots, updateManualSlot, type ManualSlot } from "./schedule-sources/manual.js";

/**
 * Schedule self-service — shift/on-call SWAPS and TIME-OFF requests, both real
 * and audited, PHI-free (ids, enums, dates and slot NAMES only; the note /
 * reason free text is read through the API and never put in a push, a realtime
 * frame, a log line or an audit detail).
 *
 * SWAP — a clinician offers a director-maintained "manual" on-call slot they
 * currently hold to a named colleague, or leaves it open for any eligible
 * colleague to claim; the colleague accepts or declines. On acceptance the
 * slot's holder ACTUALLY MOVES (the manual on-call list is rewritten), both
 * parties and the directors are informed, and the board re-reads. Peer-to-peer:
 * there is no director approval step for a swap.
 *
 * Amion/Epic decision: a swap only ever touches DocTurn's own manual on-call
 * list, so it can never be overwritten by a sync. But on an org whose SELECTED
 * schedule source is Amion or Epic, that external grid is the authoritative
 * on-call and a DocTurn-side slot move would not reflect reality — so a swap is
 * REFUSED there with a clear message (make the change in Amion/Epic, or a
 * director can switch the board to the manual source). We refuse rather than
 * silently write a change the next sync would contradict.
 *
 * TIME OFF — a clinician asks to be unavailable for a date range; a director
 * approves or declines. While an approved window contains today the person is
 * out of admission routing (services/rotation.ts) and on-call delivery
 * (services/consults.ts deliveryFor) and shown off on the board. Before a
 * director approves one that would leave a round-robin shift or a consult
 * service with NOBODY, they are warned and must confirm (the same "who is left
 * on call" logic the access-removal flow uses — onCallPinsFor).
 */

/** Roles that can hold an on-call slot and take part in a swap. */
const SWAP_ROLES = new Set<string>(["hospitalist", "director", "er_director", "er_doctor"]);

type Result<T> = { ok: true; value: T } | { ok: false; error: string; status: number; extra?: Record<string, unknown> };
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const err = (error: string, status: number, extra?: Record<string, unknown>): Result<never> => ({ ok: false, error, status, extra });

function todayStr(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The in-org user who actually holds a manual slot now (pinned, else by name). */
function slotHolderUserId(slot: ManualSlot, users: User[]): number | null {
  const byId = new Map(users.map((u) => [u.id, u] as const));
  const byName = new Map(users.map((u) => [normalizeName(u.displayName), u.id] as const));
  const pinned = slot.providerUserId != null && byId.has(slot.providerUserId) ? slot.providerUserId : null;
  return pinned ?? byName.get(normalizeName(slot.providerName)) ?? null;
}

function eligibleToHold(u: User | undefined): u is User {
  return !!u && !u.disabledAt && SWAP_ROLES.has(u.role);
}

// ── swaps ──────────────────────────────────────────────────────────────────

export interface SwapRequestInput {
  slotId: string;
  toUserId?: number | null;
  note?: string;
}

/** A clinician offers a slot they hold to a named colleague or to anyone eligible. */
export async function requestSwap(
  storage: DatabaseStorage,
  me: User,
  input: SwapRequestInput,
): Promise<Result<{ swap: ScheduleSwap; notified: number[] }>> {
  const orgId = me.organizationId;
  // Synced org → refuse (the external schedule is authoritative).
  const sel = await getSelectedSource(storage, orgId);
  if (sel.id !== "manual") {
    return err("source_not_manual", 409, { source: sel.id });
  }
  const slots = await listManualSlots(storage, orgId);
  const slot = slots.find((s) => s.id === input.slotId);
  if (!slot) return err("slot_not_found", 404);
  const users = await storage.listUsers(orgId);
  const holder = slotHolderUserId(slot, users);
  if (holder !== me.id) return err("not_slot_holder", 403);

  let toUserId: number | null = null;
  if (input.toUserId != null) {
    if (input.toUserId === me.id) return err("target_is_self", 400);
    const target = users.find((u) => u.id === input.toUserId);
    if (!target) return err("target_not_found", 404);
    if (!eligibleToHold(target)) return err("target_ineligible", 409);
    toUserId = target.id;
  }

  // One live offer per slot per requester.
  const existing = (await storage.listScheduleSwaps(orgId)).find(
    (s) => s.status === "pending" && s.slotId === slot.id && s.fromUserId === me.id,
  );
  if (existing) return err("swap_exists", 409);

  const swap = await storage.createScheduleSwap({
    organizationId: orgId,
    slotId: slot.id,
    slotLabel: slot.slot,
    slotService: slot.service,
    fromUserId: me.id,
    toUserId,
    status: "pending",
    note: (input.note ?? "").trim().slice(0, 500),
  });

  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "schedule.swap_request",
    resourceType: "schedule_swap",
    resourceId: swap.id,
    details: { swapId: swap.id, slotId: slot.id, toUserId, open: toUserId == null },
    riskLevel: "low",
  });

  // Content-free notify: the named colleague, or every eligible colleague for
  // an open offer (never the requester, never the current holder).
  const recipients = toUserId != null
    ? [toUserId]
    : users.filter((u) => u.id !== me.id && u.id !== holder && eligibleToHold(u)).map((u) => u.id);
  notifyUsers(recipients, "Shift swap request");
  return ok({ swap, notified: recipients });
}

/** The named colleague (or any eligible colleague, for an open offer) answers. */
export async function respondSwap(
  storage: DatabaseStorage,
  me: User,
  swapId: number,
  decision: "accept" | "decline",
): Promise<Result<{ swap: ScheduleSwap; slotMoved: boolean }>> {
  const orgId = me.organizationId;
  const swap = await storage.getScheduleSwap(orgId, swapId);
  if (!swap) return err("not_found", 404);
  if (swap.status !== "pending") return err("not_pending", 409);
  // Authorization: named → only that colleague; open → any eligible colleague
  // who is not the requester.
  if (swap.toUserId != null) {
    if (swap.toUserId !== me.id) return err("forbidden", 403);
  } else {
    const meUser = (await storage.listUsers(orgId)).find((u) => u.id === me.id);
    if (me.id === swap.fromUserId || !eligibleToHold(meUser)) return err("forbidden", 403);
  }

  if (decision === "decline") {
    const updated = await storage.claimScheduleSwap(orgId, swapId, {
      status: "declined",
      respondedByUserId: me.id,
      respondedAt: new Date(),
    });
    if (!updated) return err("not_pending", 409);
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "schedule.swap_decline",
      resourceType: "schedule_swap",
      resourceId: swapId,
      details: { swapId, slotId: swap.slotId },
      riskLevel: "low",
    });
    notifyUsers([swap.fromUserId], "Shift swap declined");
    return ok({ swap: updated, slotMoved: false });
  }

  // accept: the schedule must still be manual-sourced and the slot must still
  // exist and still be held by the requester.
  const sel = await getSelectedSource(storage, orgId);
  if (sel.id !== "manual") {
    await storage.claimScheduleSwap(orgId, swapId, { status: "expired", respondedByUserId: me.id, respondedAt: new Date() });
    return err("source_not_manual", 409, { source: sel.id });
  }
  const slots = await listManualSlots(storage, orgId);
  const slot = slots.find((s) => s.id === swap.slotId);
  const users = await storage.listUsers(orgId);
  if (!slot || slotHolderUserId(slot, users) !== swap.fromUserId) {
    await storage.claimScheduleSwap(orgId, swapId, { status: "expired", respondedByUserId: me.id, respondedAt: new Date() });
    return err("slot_changed", 409);
  }

  const updated = await storage.claimScheduleSwap(orgId, swapId, {
    status: "accepted",
    toUserId: me.id,
    respondedByUserId: me.id,
    respondedAt: new Date(),
  });
  if (!updated) return err("not_pending", 409); // someone else won an open offer

  // The schedule actually changes: the slot's holder moves to the accepter.
  await updateManualSlot(storage, orgId, slot.id, { providerUserId: me.id, providerName: me.displayName }, me.id);

  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "schedule.swap_accept",
    resourceType: "schedule_swap",
    resourceId: swapId,
    details: { swapId, slotId: slot.id, fromUserId: swap.fromUserId, toUserId: me.id },
    riskLevel: "medium",
  });

  // Both parties + the directors hear it; every board re-reads.
  const directors = users.filter((u) => !u.disabledAt && (u.role === "director" || u.role === "er_director")).map((u) => u.id);
  notifyUsers([swap.fromUserId, ...directors], "Shift swap accepted");
  broadcastScheduleChange(orgId);
  return ok({ swap: updated, slotMoved: true });
}

/** The requester withdraws a pending offer. */
export async function cancelSwap(storage: DatabaseStorage, me: User, swapId: number): Promise<Result<{ swap: ScheduleSwap }>> {
  const orgId = me.organizationId;
  const swap = await storage.getScheduleSwap(orgId, swapId);
  if (!swap) return err("not_found", 404);
  if (swap.fromUserId !== me.id) return err("forbidden", 403);
  if (swap.status !== "pending") return err("not_pending", 409);
  const updated = await storage.claimScheduleSwap(orgId, swapId, { status: "cancelled", respondedByUserId: me.id, respondedAt: new Date() });
  if (!updated) return err("not_pending", 409);
  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "schedule.swap_cancel",
    resourceType: "schedule_swap",
    resourceId: swapId,
    details: { swapId, slotId: swap.slotId },
    riskLevel: "low",
  });
  if (swap.toUserId != null) notifyUsers([swap.toUserId], "Shift swap withdrawn");
  return ok({ swap: updated });
}

// ── time off ─────────────────────────────────────────────────────────────────

export interface TimeOffInput {
  startDate: string;
  endDate: string;
  reason?: string;
}

export async function requestTimeOff(
  storage: DatabaseStorage,
  me: User,
  input: TimeOffInput,
): Promise<Result<{ request: TimeOffRequest; notified: number[] }>> {
  const orgId = me.organizationId;
  // No overlapping live request for the same person.
  const overlap = (await storage.listTimeOff(orgId)).find(
    (r) => r.userId === me.id && (r.status === "pending" || r.status === "approved") && r.startDate <= input.endDate && r.endDate >= input.startDate,
  );
  if (overlap) return err("overlaps", 409);

  const request = await storage.createTimeOff({
    organizationId: orgId,
    userId: me.id,
    startDate: input.startDate,
    endDate: input.endDate,
    reason: (input.reason ?? "").trim().slice(0, 500),
    status: "pending",
  });
  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "schedule.timeoff_request",
    resourceType: "time_off",
    resourceId: request.id,
    // Dates are not PHI; the reason text is never recorded here.
    details: { timeOffId: request.id, startDate: input.startDate, endDate: input.endDate },
    riskLevel: "low",
  });
  const users = await storage.listUsers(orgId);
  const directors = users.filter((u) => !u.disabledAt && (u.role === "director" || u.role === "er_director")).map((u) => u.id);
  notifyUsers(directors, "Time off request");
  return ok({ request, notified: directors });
}

export interface CoverageWarning {
  any: boolean;
  /** Approving would leave the org's round-robin pool empty. */
  rotationLeftEmpty: boolean;
  /** Consult services this person is the on-call for that would have no cover. */
  uncoveredServices: Array<{ id: string; name: string }>;
}

/**
 * What approving this person's time-off would leave uncovered RIGHT NOW: an
 * empty round-robin pool, and any consult service where they are the on-call
 * with no active backup. Reuses onCallPinsFor — the exact logic the
 * access-removal confirmation uses.
 */
export async function coverageImpact(storage: DatabaseStorage, orgId: number, userId: number): Promise<CoverageWarning> {
  const user = await storage.getUser(orgId, userId);
  let rotationLeftEmpty = false;
  const pool = await routableProviders(storage, orgId);
  if (pool.some((h) => h.userId === userId)) {
    rotationLeftEmpty = pool.filter((h) => h.userId !== userId).length === 0;
  }
  const uncoveredServices: Array<{ id: string; name: string }> = [];
  if (user) {
    const pins = (await onCallPinsFor(storage, orgId, user)).filter((p) => p.as === "on_call");
    if (pins.length) {
      const list = catalogOf(await storage.getOrgSetting(orgId, CONSULT_KEY));
      // Resolve holders as the live screens do, but with this person counted
      // UNAVAILABLE: a service whose backup still resolves to another active
      // user is covered; otherwise it loses its on-call.
      const users = (await storage.listUsers(orgId)).map((u) => (u.id === userId ? { ...u, disabledAt: new Date() } : u));
      for (const pin of pins) {
        const svc = list.find((s) => s.id === pin.id);
        const backup = svc?.backup ? holderOf(svc.backup as never, users) : null;
        const covered = backup != null && backup.userId != null && backup.userId !== userId;
        if (!covered) uncoveredServices.push({ id: pin.id, name: pin.name });
      }
    }
  }
  return { any: rotationLeftEmpty || uncoveredServices.length > 0, rotationLeftEmpty, uncoveredServices };
}

export async function reviewTimeOff(
  storage: DatabaseStorage,
  me: User,
  id: number,
  input: { decision: "approve" | "decline"; reviewNote?: string; confirm?: boolean },
): Promise<Result<{ request: TimeOffRequest; warning: CoverageWarning | null }>> {
  const orgId = me.organizationId;
  const row = await storage.getTimeOff(orgId, id);
  if (!row) return err("not_found", 404);
  if (row.status !== "pending") return err("not_pending", 409);
  const reviewNote = (input.reviewNote ?? "").trim().slice(0, 500);

  if (input.decision === "decline") {
    const updated = await storage.updateTimeOff(orgId, id, {
      status: "declined",
      reviewedByUserId: me.id,
      reviewedAt: new Date(),
      reviewNote,
    });
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "schedule.timeoff_decline",
      resourceType: "time_off",
      resourceId: id,
      details: { timeOffId: id, userId: row.userId },
      riskLevel: "low",
    });
    notifyUsers([row.userId], "Time off declined");
    return ok({ request: updated!, warning: null });
  }

  // approve: warn (and require confirm) if it would leave anybody with nobody.
  const warning = await coverageImpact(storage, orgId, row.userId);
  if (warning.any && !input.confirm) {
    return err("coverage_warning", 409, { warning });
  }
  const updated = await storage.updateTimeOff(orgId, id, {
    status: "approved",
    reviewedByUserId: me.id,
    reviewedAt: new Date(),
    reviewNote,
  });
  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "schedule.timeoff_approve",
    resourceType: "time_off",
    resourceId: id,
    details: {
      timeOffId: id,
      userId: row.userId,
      startDate: row.startDate,
      endDate: row.endDate,
      overrodeWarning: warning.any,
    },
    riskLevel: warning.any ? "medium" : "low",
  });
  notifyUsers([row.userId], "Time off approved");
  // Routing + on-call change while the window is current.
  broadcastRotationChange(orgId);
  broadcastScheduleChange(orgId);
  return ok({ request: updated!, warning: warning.any ? warning : null });
}

/** The requester withdraws their own request (pending or an approved future/active one). */
export async function cancelTimeOff(storage: DatabaseStorage, me: User, id: number): Promise<Result<{ request: TimeOffRequest }>> {
  const orgId = me.organizationId;
  const row = await storage.getTimeOff(orgId, id);
  if (!row) return err("not_found", 404);
  if (row.userId !== me.id) return err("forbidden", 403);
  if (row.status !== "pending" && row.status !== "approved") return err("not_cancellable", 409);
  const wasApproved = row.status === "approved";
  const updated = await storage.updateTimeOff(orgId, id, { status: "cancelled", reviewedAt: new Date() });
  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "schedule.timeoff_cancel",
    resourceType: "time_off",
    resourceId: id,
    details: { timeOffId: id },
    riskLevel: "low",
  });
  if (wasApproved) {
    broadcastRotationChange(orgId);
    broadcastScheduleChange(orgId);
  }
  return ok({ request: updated! });
}

// ── views ────────────────────────────────────────────────────────────────────

export interface ScheduleSelfView {
  /** Whether swaps are writable here (false on an Amion/Epic-synced org). */
  source: { id: string; swappable: boolean };
  /** Manual on-call slots the signed-in clinician currently holds (offerable). */
  mySlots: Array<{ id: string; slot: string; service: string; hours: string; shift: string }>;
  /** Swaps I sent, swaps addressed to me, and open offers I could claim. */
  swaps: { outgoing: ScheduleSwap[]; incoming: ScheduleSwap[]; open: ScheduleSwap[] };
  /** My own time-off requests. */
  timeOff: TimeOffRequest[];
  /** Active colleagues who can take a swap (for the named-offer picker). */
  colleagues: Array<{ id: number; name: string }>;
}

/** The clinician-facing "Swaps & time off" view, scoped to the signed-in user. */
export async function buildSelfView(storage: DatabaseStorage, me: User): Promise<ScheduleSelfView> {
  const orgId = me.organizationId;
  const sel = await getSelectedSource(storage, orgId);
  const swappable = sel.id === "manual";
  const users = await storage.listUsers(orgId);
  const slots = await listManualSlots(storage, orgId);
  const mySlots = slots
    .filter((s) => slotHolderUserId(s, users) === me.id)
    .map((s) => ({ id: s.id, slot: s.slot, service: s.service, hours: s.hours, shift: s.shift }));

  const allSwaps = await storage.listScheduleSwaps(orgId);
  const meUser = users.find((u) => u.id === me.id);
  const swaps = {
    outgoing: allSwaps.filter((s) => s.fromUserId === me.id),
    incoming: allSwaps.filter((s) => s.toUserId === me.id),
    // Open offers (no named colleague) I am eligible to claim, not my own.
    open: allSwaps.filter((s) => s.status === "pending" && s.toUserId == null && s.fromUserId !== me.id && eligibleToHold(meUser)),
  };

  const allTimeOff = await storage.listTimeOff(orgId);
  const timeOff = allTimeOff.filter((r) => r.userId === me.id);
  const colleagues = users
    .filter((u) => u.id !== me.id && eligibleToHold(u))
    .map((u) => ({ id: u.id, name: u.displayName }));
  return { source: { id: sel.id, swappable }, mySlots, swaps, timeOff, colleagues };
}

export interface PendingTimeOff {
  request: TimeOffRequest;
  userName: string | null;
  warning: CoverageWarning;
}

/** The director approvals surface: every pending time-off with its coverage impact. */
export async function buildApprovals(storage: DatabaseStorage, orgId: number): Promise<{ pending: PendingTimeOff[] }> {
  const users = await storage.listUsers(orgId);
  const byId = new Map(users.map((u) => [u.id, u] as const));
  const pendingRows = (await storage.listTimeOff(orgId)).filter((r) => r.status === "pending");
  const pending: PendingTimeOff[] = [];
  for (const request of pendingRows) {
    pending.push({
      request,
      userName: byId.get(request.userId)?.displayName ?? null,
      warning: await coverageImpact(storage, orgId, request.userId),
    });
  }
  return { pending };
}

// ── notify helper ──────────────────────────────────────────────────────────

/** Content-free in-app frame + lock-screen push for each recipient. */
function notifyUsers(userIds: number[], title: string): void {
  const ids = [...new Set(userIds)].filter((id) => Number.isInteger(id) && id > 0);
  if (!ids.length) return;
  try {
    notificationDeps().ws.sendToUsers(ids, { type: "SCHEDULE_SELF_UPDATED" });
  } catch (e) {
    console.error("[schedule-self] ws notify failed", e);
  }
  for (const id of ids) pushInBackground(id, { title }, "schedule-self");
}

export { todayStr };
