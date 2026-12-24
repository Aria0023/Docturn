import type { Assignment, AssignmentEndReason, AssignmentStatus, Hospitalist } from "@shared/schema";
import type { DatabaseStorage } from "../storage.js";
import { appendAudit } from "../audit.js";
import { isModuleEnabled } from "../modules.js";
import { broadcastAssignmentChange, broadcastRotationChange, notificationDeps, notifyAssignment } from "./notifications.js";
import { previewRotation, selectNext } from "./rotation.js";

// Assignment routing always uses the full storage surface (unit fan-out etc.).
type IStorage = DatabaseStorage;

/**
 * The assignment state machine. Census moves ONLY on accept (++) and
 * cancel-of-accepted (−−) — never on create/reject/expire. Reject and expire
 * always reroute to exactly one new pending assignment when an eligible provider
 * exists, and to none when none do (the patient stays `waiting`).
 */

export class AssignmentError extends Error {
  constructor(
    public code: "not_found" | "conflict" | "no_provider" | "all_at_cap" | "forbidden",
    message: string,
    /** all_at_cap only: whether a director was alerted about this patient. */
    public directorsAlerted = false,
  ) {
    super(message);
  }
}

async function targetUserIds(
  storage: IStorage,
  orgId: number,
  hospitalist: Hospitalist,
): Promise<number[]> {
  // v2 fan-out: the attending AND every on-call unit member.
  return storage.unitUserIds(orgId, hospitalist.userId);
}

/**
 * A provider who can never answer must never be offered a patient: a
 * deactivated account cannot sign in, so a request sent to it would sit until
 * it timed out. (Off-shift is NOT refused here — a director or ER physician
 * may deliberately hand a patient to a named provider who is not on the
 * round-robin right now.)
 */
async function assertCanReceive(storage: IStorage, orgId: number, h: Hospitalist): Promise<void> {
  const u = await storage.getUser(orgId, h.userId);
  if (!u || u.disabledAt) {
    throw new AssignmentError("conflict", "provider account is deactivated");
  }
  // A consultant answers consults only: never an admission, by any route.
  if (h.consultantOnly) {
    throw new AssignmentError("conflict", "That doctor is a consultant and does not take admissions.");
  }
}

/**
 * A provider's access ended (deactivation, by a director or by the identity
 * provider): every request still waiting on them is released at once and
 * re-offered to the next eligible provider, instead of waiting out the
 * timeout in front of someone who can no longer sign in. Patients they had
 * already ACCEPTED stay on their census for a director to reassign — moving
 * an attending is a clinical decision, not an account-lifecycle side effect.
 */
export async function releasePendingForHospitalist(
  storage: IStorage,
  orgId: number,
  hospitalistId: number,
  reason: Extract<AssignmentEndReason, "deactivated" | "off_shift" | "rerouted"> = "deactivated",
  actingUserId: number | null = null,
): Promise<{ released: number; rerouted: number }> {
  const pending = await storage.listPendingForHospitalist(orgId, hospitalistId);
  let released = 0;
  let rerouted = 0;
  for (const a of pending) {
    // Released, not timed out: the end reason keeps it out of the doctor's
    // "Unanswered" count in the reports.
    const moved = await storage.transitionAssignment(orgId, a.id, ["pending"], {
      status: "expired",
      resolvedAt: new Date(),
      endReason: reason,
    });
    if (!moved) continue;
    released++;
    await appendAudit({
      organizationId: orgId,
      userId: actingUserId,
      action: "assignment.expire",
      resourceType: "assignment",
      resourceId: a.id,
      details: { reason: reason === "deactivated" ? "provider_deactivated" : reason === "off_shift" ? "provider_off_shift" : "provider_no_longer_takes_admissions" },
      riskLevel: "medium",
    });
    if (await rerouteToNext(storage, orgId, a)) rerouted++;
    // Nobody else has room (or is on shift): the patient is held where the ER
    // and the directors can see them, and the directors are told now.
    else await holdPatient(storage, orgId, a.patientId, "no_room").catch((e) => console.error("[routing] hold alert failed", (e as Error).message));
  }
  if (released) broadcastAssignmentChange(orgId);
  return { released, rerouted };
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string }; message?: string } | null;
  return e?.code === "23505" || e?.cause?.code === "23505" || /assignments_one_live_per_patient/.test(String(e?.message ?? ""));
}

/** Create the patient's first routing request. */
export async function createAssignment(
  storage: IStorage,
  params: {
    orgId: number;
    patientId: number;
    erDoctorId: number;
    mode: "round_robin" | "manual";
    hospitalistId?: number;
  },
): Promise<Assignment> {
  const { orgId, patientId, erDoctorId, mode } = params;
  const patient = await storage.getPatient(orgId, patientId);
  if (!patient) throw new AssignmentError("not_found", "patient not found");
  // One live request per patient. A second "Assign" (a double tap, two ER
  // physicians working the same board) must not put the patient in front of
  // two providers or count twice on a census — reassign moves a live request.
  if (await storage.activeAssignmentForPatient(orgId, patientId)) {
    throw new AssignmentError("conflict", "patient already has an active assignment");
  }
  if (patient.status === "discharged") {
    throw new AssignmentError("conflict", "patient is discharged");
  }

  let hospitalist: Hospitalist | null = null;
  if (mode === "manual") {
    if (!params.hospitalistId) {
      throw new AssignmentError("conflict", "hospitalistId required for manual");
    }
    hospitalist =
      (await storage.getHospitalist(orgId, params.hospitalistId)) ?? null;
    if (!hospitalist) {
      throw new AssignmentError("not_found", "hospitalist not found");
    }
    await assertCanReceive(storage, orgId, hospitalist);
  } else {
    hospitalist = await selectNext(storage, orgId, {
      specialty: patient.specialty ?? undefined,
    });
    if (!hospitalist) {
      // Everyone is full: a cap is the director's to raise, never ours. The
      // patient waits, and the directors are alerted to decide.
      if ((await previewRotation(storage, orgId))?.allAtCap) {
        const alerted = await holdPatient(storage, orgId, patientId, "all_at_cap", erDoctorId);
        broadcastAssignmentChange(orgId);
        throw new AssignmentError("all_at_cap", ALL_AT_CAP_MESSAGE, alerted);
      }
      throw new AssignmentError("no_provider", "no eligible provider");
    }
  }

  const org = await storage.getOrganization(orgId);
  const timeoutMin = org?.assignmentTimeoutMin ?? 10;
  const expiresAt = new Date(Date.now() + timeoutMin * 60_000);

  let assignment: Assignment;
  try {
    assignment = await storage.createAssignment({
      organizationId: orgId,
      patientId,
      hospitalistId: hospitalist.id,
      // A held patient stays the sending ER physician's, whoever picks the
      // hospitalist: it is on their board and they are told the answer.
      erDoctorId: patient.noRoomAt ? patient.erDoctorId ?? erDoctorId : erDoctorId,
      status: "pending",
      via: mode,
      acceptedByUserId: null,
      expiresAt,
    });
  } catch (err) {
    // Lost the race to another "Assign" for the same patient (unique index).
    if (isUniqueViolation(err)) throw new AssignmentError("conflict", "patient already has an active assignment");
    throw err;
  }

  // They were held for want of room and somebody is being asked now: if this
  // request goes unanswered, that is a new problem and the directors hear of
  // it. (A stuck admission's own alert stays once per patient.)
  if (patient.noRoomAt && patient.escalatedAt) await storage.updatePatient(orgId, patientId, { escalatedAt: null });
  await appendAudit({
    organizationId: orgId,
    userId: erDoctorId,
    action: "assignment.create",
    resourceType: "assignment",
    resourceId: assignment.id,
    details: { via: mode, hospitalistId: hospitalist.id },
    riskLevel: "low",
  });

  await notifyAssignment(
    assignment,
    await targetUserIds(storage, orgId, hospitalist),
  );
  broadcastAssignmentChange(orgId);
  return assignment;
}

/** Provider accepts → accepted; census++, patient assigned. First accept wins. */
export async function acceptAssignment(
  storage: IStorage,
  orgId: number,
  assignmentId: number,
  acceptingUserId: number,
): Promise<Assignment> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");
  const forPatient = await storage.getPatient(orgId, a.patientId);
  if (forPatient && forPatient.status === "discharged") throw new AssignmentError("conflict", "patient is discharged");
  if (a.status !== "pending") {
    throw new AssignmentError("conflict", "assignment is not pending");
  }

  const hospitalist = await storage.getHospitalist(orgId, a.hospitalistId);
  if (!hospitalist) throw new AssignmentError("not_found", "provider not found");

  // First accept wins — decided by the database, not by the read above.
  const now = new Date();
  const updated = await storage.transitionAssignment(orgId, assignmentId, ["pending"], {
    status: "accepted",
    acceptedByUserId: acceptingUserId,
    resolvedAt: now,
    acceptedAt: now,
    repushDueAt: null,
    smsDueAt: null,
  });
  if (!updated) throw new AssignmentError("conflict", "assignment is not pending");

  await storage.adjustCensus(orgId, hospitalist.id, +1);
  await storage.updatePatient(orgId, a.patientId, {
    status: "assigned",
    assignedHospitalistId: hospitalist.id,
  });

  await appendAudit({
    organizationId: orgId,
    userId: acceptingUserId,
    action: "assignment.accept",
    resourceType: "assignment",
    resourceId: assignmentId,
    details: {},
    riskLevel: "low",
  });
  tellSender(a, "accepted", acceptingUserId);
  broadcastAssignmentChange(orgId);
  return updated!;
}

/**
 * The ER physician who sent an admission is told — by name, to them alone —
 * when it is accepted or declined, instead of having to notice a board
 * refresh. Ids and the state only; no patient detail in the frame or push.
 */
function tellSender(a: Assignment, status: "accepted" | "declined", byUserId: number) {
  if (a.erDoctorId == null || a.erDoctorId === byUserId) return;
  const { ws, push } = notificationDeps();
  try {
    ws.sendToUsers([a.erDoctorId], { type: "ADMISSION_ANSWERED", assignmentId: a.id, patientId: a.patientId, status, byUserId });
  } catch { /* the board is the record */ }
  void push.send(a.erDoctorId, { title: status === "accepted" ? "An admission you sent was accepted" : "An admission you sent was declined" }).catch(() => {});
}

/**
 * Provider rejects → rejected. By default the patient is left UNROUTED so the ER
 * physician / hospitalist director decides where it goes (manual reassignment).
 * If the org has opted into auto-reassign-on-decline, it reroutes to the next
 * eligible provider as before.
 */
export async function rejectAssignment(
  storage: IStorage,
  orgId: number,
  assignmentId: number,
  rejectingUserId: number,
): Promise<{ rejected: Assignment; reroute: Assignment | null }> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");
  if (a.status !== "pending") {
    throw new AssignmentError("conflict", "assignment is not pending");
  }

  const rejected = await storage.transitionAssignment(orgId, assignmentId, ["pending"], {
    status: "rejected",
    resolvedAt: new Date(),
    repushDueAt: null,
    smsDueAt: null,
  });
  if (!rejected) throw new AssignmentError("conflict", "assignment is not pending");
  await appendAudit({
    organizationId: orgId,
    userId: rejectingUserId,
    action: "assignment.reject",
    resourceType: "assignment",
    resourceId: assignmentId,
    details: {},
    riskLevel: "low",
  });

  const autoReassign = (await storage.getOrgSetting(orgId, "autoReassignOnDecline")) === true;
  let next: Assignment | null = null;
  if (autoReassign) {
    next = await rerouteToNext(storage, orgId, a);
  } else {
    // Leave the patient waiting; the ER / director will reassign manually.
    await storage.updatePatient(orgId, a.patientId, {
      status: "waiting",
      assignedHospitalistId: null,
    });
  }
  await escalateIfStuck(storage, orgId, a.patientId, next).catch((e) => console.error("[routing] escalation failed", (e as Error).message));
  tellSender(a, "declined", rejectingUserId);
  broadcastAssignmentChange(orgId);
  return { rejected: rejected!, reroute: next };
}

export const ALL_AT_CAP_MESSAGE = "Every hospitalist on shift is at their cap.";

/**
 * Nobody can be asked about this patient right now. They are held (noRoomAt)
 * on the boards until someone sends them again, and the directors are alerted
 * — live and by push, no patient detail — unless they already were. No cap is
 * changed. Returns whether a director other than the sender was alerted.
 */
export async function holdPatient(storage: IStorage, orgId: number, patientId: number, reason: "all_at_cap" | "no_room", senderUserId: number | null = null): Promise<boolean> {
  const patient = await storage.getPatient(orgId, patientId);
  if (!patient || patient.status === "discharged") return false;
  const alertsOn = await isModuleEnabled(orgId, "routing.escalation");
  const directors = alertsOn
    ? (await storage.listUsers(orgId)).filter((u) => !u.disabledAt && u.id !== senderUserId && (u.role === "director" || u.role === "er_director")).map((u) => u.id)
    : [];
  const first = !patient.escalatedAt && directors.length > 0;
  await storage.updatePatient(orgId, patientId, { noRoomAt: patient.noRoomAt ?? new Date(), ...(first ? { escalatedAt: new Date() } : {}) });
  if (first) {
    const { ws, push } = notificationDeps();
    try {
      ws.sendToUsers(directors, { type: "ADMISSION_ESCALATED", patientId, reason });
    } catch { /* the board is the record */ }
    for (const id of directors) void push.send(id, { title: "An admission needs a hospitalist" }).catch(() => {});
  }
  await appendAudit({
    organizationId: orgId, userId: senderUserId, action: "assignment.held", resourceType: "patient", resourceId: patientId,
    details: { reason, directorsAlerted: first ? directors.length : 0 }, riskLevel: "medium",
  });
  return directors.length > 0;
}

/**
 * The ER takes back a held patient (nobody is being asked): off the boards,
 * exactly like a withdrawn request.
 */
export async function withdrawHeldPatient(storage: IStorage, orgId: number, patientId: number, byUserId: number): Promise<void> {
  const patient = await storage.getPatient(orgId, patientId);
  if (!patient) throw new AssignmentError("not_found", "patient not found");
  if (!patient.noRoomAt || patient.status === "discharged" || (await storage.activeAssignmentForPatient(orgId, patientId))) {
    throw new AssignmentError("conflict", CHANGED_MESSAGE);
  }
  const open = (await storage.listConsultsForPatient(orgId, patientId)).some((c) => OPEN_CONSULT.has(c.status));
  await storage.updatePatient(orgId, patientId, open
    ? { status: "waiting", assignedHospitalistId: null, consultOnly: true, noRoomAt: null }
    : { status: "discharged", assignedHospitalistId: null, dischargedAt: new Date(), noRoomAt: null });
  await appendAudit({
    organizationId: orgId, userId: byUserId, action: "assignment.withdraw", resourceType: "patient", resourceId: patientId,
    details: { held: true, keptForConsults: open }, riskLevel: "medium",
  });
  broadcastAssignmentChange(orgId);
}

/** How many declined or unanswered requests make an admission "stuck". */
export const STUCK_AFTER = 2;

/**
 * An admission nobody is taking: declined or left unanswered STUCK_AFTER
 * times, or just declined / lapsed with nobody else being asked. The
 * directors (hospitalist and ER) are alerted ONCE per patient — live and by
 * push, with no patient detail — and the board says they were. Returns
 * whether it alerted.
 */
export async function escalateIfStuck(storage: IStorage, orgId: number, patientId: number, reroute: Assignment | null): Promise<boolean> {
  if (!(await isModuleEnabled(orgId, "routing.escalation"))) return false;
  const patient = await storage.getPatient(orgId, patientId);
  if (!patient || patient.escalatedAt || patient.status === "discharged") return false;
  const mine = (await storage.listAssignments(orgId)).filter((x) => x.patientId === patientId);
  if (mine.some((x) => x.status === "accepted")) return false;
  // A request handed on, moved or released by someone else is not a failure:
  // only a decline or a real timeout (no end reason) counts.
  const failed = mine.filter((x) => x.status === "rejected" || (x.status === "expired" && !x.endReason)).length;
  if (failed < STUCK_AFTER && reroute) return false;
  if (failed === 0) return false;
  await storage.updatePatient(orgId, patientId, { escalatedAt: new Date() });
  const directors = (await storage.listUsers(orgId)).filter((u) => !u.disabledAt && (u.role === "director" || u.role === "er_director")).map((u) => u.id);
  const { ws, push } = notificationDeps();
  try {
    ws.sendToUsers(directors, { type: "ADMISSION_ESCALATED", patientId });
  } catch { /* the board is the record */ }
  for (const id of directors) void push.send(id, { title: "An admission needs a hospitalist" }).catch(() => {});
  await appendAudit({
    organizationId: orgId, userId: null, action: "assignment.escalated", resourceType: "patient", resourceId: patientId,
    details: { failedRequests: failed, stillBeingAsked: !!reroute, directorsAlerted: directors.length }, riskLevel: "medium",
  });
  return true;
}

/**
 * The patient has left (the EHR discharged them): whatever routing was live
 * ends with them. A request nobody answered is withdrawn; an accepted
 * admission comes off its provider's census. The patient's own status is the
 * caller's to set.
 */
export async function endRoutingForDischarge(storage: IStorage, orgId: number, patientId: number): Promise<number> {
  let ended = 0;
  for (let i = 0; i < 5; i++) {
    const a = await storage.activeAssignmentForPatient(orgId, patientId);
    if (!a) break;
    const updated = await storage.transitionAssignment(orgId, a.id, [a.status], { status: "cancelled", resolvedAt: new Date(), endReason: "discharged", repushDueAt: null, smsDueAt: null });
    if (!updated) continue;
    ended++;
    const wasAccepted = a.status === "accepted";
    if (wasAccepted) await storage.adjustCensus(orgId, a.hospitalistId, -1);
    await appendAudit({
      organizationId: orgId, userId: null, action: "assignment.cancel", resourceType: "assignment", resourceId: a.id,
      details: { wasAccepted, reason: "discharged" }, riskLevel: "low",
    });
  }
  if (ended) {
    broadcastAssignmentChange(orgId);
    broadcastRotationChange(orgId);
  }
  return ended;
}

/**
 * A discharge made by mistake is taken back. If the patient was on a
 * provider's census when they were discharged, they return to it; if they
 * were still waiting, they wait again (a request that had been sent is not
 * re-sent — the ER sends it again). Returns what the patient came back as.
 */
export async function undoDischarge(storage: IStorage, orgId: number, patientId: number, byUserId: number): Promise<"assigned" | "waiting"> {
  const patient = await storage.getPatient(orgId, patientId);
  if (!patient) throw new AssignmentError("not_found", "patient not found");
  if (patient.status !== "discharged") throw new AssignmentError("conflict", "patient is not discharged");
  if (await storage.activeAssignmentForPatient(orgId, patientId)) throw new AssignmentError("conflict", "patient already has an active assignment");
  const last = (await storage.listAssignments(orgId)).filter((a) => a.patientId === patientId).sort((a, b) => b.id - a.id)[0];
  let back: "assigned" | "waiting" = "waiting";
  if (last && last.status === "cancelled" && last.acceptedByUserId != null && patient.assignedHospitalistId === last.hospitalistId
      && (await storage.getHospitalist(orgId, last.hospitalistId))) {
    const restored = await storage.transitionAssignment(orgId, last.id, ["cancelled"], { status: "accepted", endReason: null });
    if (restored) {
      await storage.adjustCensus(orgId, last.hospitalistId, +1);
      back = "assigned";
    }
  }
  await storage.updatePatient(orgId, patientId, back === "assigned"
    ? { status: "assigned", dischargedAt: null }
    : { status: "waiting", assignedHospitalistId: null, dischargedAt: null });
  await appendAudit({
    organizationId: orgId, userId: byUserId, action: "patient.discharge_undo", resourceType: "patient", resourceId: patientId,
    details: { backAs: back }, riskLevel: "low",
  });
  broadcastAssignmentChange(orgId);
  broadcastRotationChange(orgId);
  return back;
}

/** The plain refusal when a request moved after the screen last showed it. */
export const CHANGED_MESSAGE = "This admission changed a moment ago (it may have just been accepted, declined or moved). Nothing was changed. Reload and try again.";

/** The states a screen may say it saw when it cancels or moves a request. */
export type SeenStatus = AssignmentStatus;

/**
 * Director cancels → cancelled; decrement census if it had been accepted.
 * `expectedStatus` is the state the director's screen showed: the write
 * happens only from that state, so a Cancel pressed on a screen that still
 * showed "Awaiting accept" can never undo an acceptance made a moment
 * earlier (it answers CHANGED_MESSAGE instead). A hospitalist who loses a
 * patient they had accepted is told, by name, to them alone.
 */
export async function cancelAssignment(
  storage: IStorage,
  orgId: number,
  assignmentId: number,
  cancellingUserId: number,
  expectedStatus: SeenStatus,
): Promise<Assignment> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");
  if (a.status !== expectedStatus) throw new AssignmentError("conflict", CHANGED_MESSAGE);

  // Only a live request can be cancelled: cancelling a declined / expired /
  // already-cancelled record would rewrite history and change nothing real.
  if (a.status !== "pending" && a.status !== "accepted") {
    throw new AssignmentError("conflict", "assignment is not active");
  }
  const wasAccepted = a.status === "accepted";
  const updated = await storage.transitionAssignment(orgId, assignmentId, [expectedStatus], {
    status: "cancelled",
    resolvedAt: new Date(),
    endReason: "cancelled",
    repushDueAt: null,
    smsDueAt: null,
  });
  if (!updated) throw new AssignmentError("conflict", CHANGED_MESSAGE);

  if (wasAccepted) {
    await storage.adjustCensus(orgId, a.hospitalistId, -1);
    await storage.updatePatient(orgId, a.patientId, {
      status: "waiting",
      assignedHospitalistId: null,
    });
  }

  await appendAudit({
    organizationId: orgId,
    userId: cancellingUserId,
    action: "assignment.cancel",
    resourceType: "assignment",
    resourceId: assignmentId,
    details: { wasAccepted },
    riskLevel: "medium",
  });
  if (wasAccepted) {
    await tellHospitalist(storage, orgId, a.hospitalistId, { type: "ADMISSION_MOVED", direction: "cancelled", assignmentId, patientId: a.patientId, byUserId: cancellingUserId },
      "An admission you accepted was cancelled by a director");
    broadcastRotationChange(orgId);
  }
  broadcastAssignmentChange(orgId);
  return updated!;
}

/**
 * A hospitalist is told — to them alone, ids only, a content-free push — that
 * a patient was moved onto or off their census by someone else.
 */
async function tellHospitalist(storage: IStorage, orgId: number, hospitalistId: number, frame: Record<string, unknown>, pushTitle: string) {
  const h = await storage.getHospitalist(orgId, hospitalistId);
  if (!h) return;
  const { ws, push } = notificationDeps();
  try {
    ws.sendToUsers([h.userId], frame);
  } catch { /* the board is the record */ }
  void push.send(h.userId, { title: pushTitle }).catch(() => {});
}

/**
 * The ER physician who sent a request (or the ER director, or a director)
 * withdraws it while it is still waiting: the patient is not coming (went
 * home, left, or was entered by mistake). The request ends as 'withdrawn',
 * the hospitalist it was waiting on is told, and the patient leaves the
 * boards — as discharged (a director can undo it from "Discharged"), or as
 * consult-only when a consult about them is still open.
 */
export async function withdrawAssignment(
  storage: IStorage,
  orgId: number,
  assignmentId: number,
  byUserId: number,
): Promise<Assignment> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");
  if (a.status !== "pending") throw new AssignmentError("conflict", "Only a request still waiting for an answer can be withdrawn. Reload to see where it stands.");
  const updated = await storage.transitionAssignment(orgId, assignmentId, ["pending"], {
    status: "cancelled",
    resolvedAt: new Date(),
    endReason: "withdrawn",
    repushDueAt: null,
    smsDueAt: null,
  });
  if (!updated) throw new AssignmentError("conflict", CHANGED_MESSAGE);
  const open = (await storage.listConsultsForPatient(orgId, a.patientId)).filter((c) => OPEN_CONSULT.has(c.status));
  await storage.updatePatient(orgId, a.patientId, open.length
    ? { status: "waiting", assignedHospitalistId: null, consultOnly: true }
    : { status: "discharged", assignedHospitalistId: null, dischargedAt: new Date() });
  await appendAudit({
    organizationId: orgId, userId: byUserId, action: "assignment.withdraw", resourceType: "assignment", resourceId: assignmentId,
    details: { keptForConsults: open.length > 0 }, riskLevel: "medium",
  });
  const h = await storage.getHospitalist(orgId, a.hospitalistId);
  if (h) {
    const ids = await targetUserIds(storage, orgId, h);
    const { ws, push } = notificationDeps();
    try {
      ws.sendToUsers(ids, { type: "ADMISSION_WITHDRAWN", assignmentId, patientId: a.patientId, byUserId });
    } catch { /* the board is the record */ }
    for (const id of ids) void push.send(id, { title: "An admission request was withdrawn" }).catch(() => {});
  }
  broadcastAssignmentChange(orgId);
  return updated;
}

/** Consult states that still need someone (shared with the auto-clean rule). */
export const OPEN_CONSULT = new Set(["requested", "acknowledged", "accepted", "active"]);

/**
 * Director / ER reassign. Works whether the patient is still routing (pending),
 * already accepted, OR was declined and left unrouted:
 *   • pending  → release it and re-offer to the named provider (they accept) or
 *     the next eligible provider.
 *   • accepted → release the current attending (census −−) and, when a provider
 *     is named, hand the patient straight to them (census ++, already accepted);
 *     with no name, send the patient back into routing.
 *   • declined/expired (resolved, unrouted) → no release needed; route the
 *     patient afresh to the named provider (or the next eligible one). Refuses
 *     if the patient already has another active assignment.
 */
export async function reassignAssignment(
  storage: IStorage,
  orgId: number,
  assignmentId: number,
  actingUserId: number,
  toHospitalistId: number | undefined,
  opts: { expectedStatus: SeenStatus; mayMoveAccepted: boolean },
): Promise<{ previous: Assignment; reroute: Assignment | null }> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");
  // Only from the state the screen showed (see cancelAssignment).
  if (a.status !== opts.expectedStatus) throw new AssignmentError("conflict", CHANGED_MESSAGE);
  const wasAccepted = a.status === "accepted";
  // Moving a patient a hospitalist has ACCEPTED onto someone else's census is
  // a hospitalist director's decision, never the sending ER physician's.
  if (wasAccepted && !opts.mayMoveAccepted) {
    throw new AssignmentError("forbidden", "Only a hospitalist director can move a patient who has already been accepted.");
  }
  const wasActive = a.status === "pending" || a.status === "accepted";

  // Re-routing from a resolved (declined/expired) record: only if the patient
  // isn't already being handled by a newer assignment.
  if (!wasActive) {
    const latest = await storage.latestAssignmentByPatient(orgId);
    const cur = latest.get(a.patientId);
    if (cur && (cur.status === "pending" || cur.status === "accepted") && cur.id !== a.id) {
      throw new AssignmentError("conflict", "patient already has an active assignment");
    }
  }

  // Resolve and vet the named provider BEFORE releasing anything, so a
  // refused target leaves the patient exactly where they were.
  let target: Hospitalist | null = null;
  if (toHospitalistId) {
    target = (await storage.getHospitalist(orgId, toHospitalistId)) ?? null;
    if (!target) throw new AssignmentError("not_found", "target not found");
    await assertCanReceive(storage, orgId, target);
  }

  // Release the current assignment; an accepted one frees the old attending's census.
  let previous = a;
  if (wasActive) {
    const released = await storage.transitionAssignment(orgId, assignmentId, [opts.expectedStatus], {
      status: wasAccepted ? "cancelled" : "expired",
      resolvedAt: new Date(),
      endReason: "rerouted",
      repushDueAt: null,
      smsDueAt: null,
    });
    // It moved under us (accepted, declined or timed out a moment ago).
    if (!released) throw new AssignmentError("conflict", CHANGED_MESSAGE);
    previous = released;
    if (wasAccepted) await storage.adjustCensus(orgId, a.hospitalistId, -1);
  }

  let next: Assignment | null = null;
  if (target) {
    next = wasAccepted
      ? await transferTo(storage, orgId, a, target, actingUserId) // direct handoff
      : await createReroute(storage, orgId, a, target, "manual"); // re-offer
  } else {
    if (wasAccepted) {
      await storage.updatePatient(orgId, a.patientId, {
        status: "waiting",
        assignedHospitalistId: null,
      });
    }
    next = await rerouteToNext(storage, orgId, a);
    if (!next) await holdPatient(storage, orgId, a.patientId, "no_room", actingUserId);
  }

  await appendAudit({
    organizationId: orgId,
    userId: actingUserId,
    action: "assignment.reassign",
    resourceType: "assignment",
    resourceId: assignmentId,
    details: { toHospitalistId: next?.hospitalistId ?? null, fromAccepted: wasAccepted },
    riskLevel: "medium",
  });
  if (wasAccepted) {
    // Both doctors are told, by name: the one who now has the patient and the
    // one who no longer does. Ids only in the frames; content-free pushes.
    if (next && next.status === "accepted") {
      await tellHospitalist(storage, orgId, next.hospitalistId, { type: "ADMISSION_MOVED", direction: "to", assignmentId: next.id, patientId: a.patientId, byUserId: actingUserId },
        "A patient was transferred to you");
    }
    if (!next || next.hospitalistId !== a.hospitalistId) {
      await tellHospitalist(storage, orgId, a.hospitalistId, { type: "ADMISSION_MOVED", direction: "from", assignmentId, patientId: a.patientId, byUserId: actingUserId },
        "A patient you accepted was moved to another hospitalist");
    }
    broadcastRotationChange(orgId);
  }
  broadcastAssignmentChange(orgId);
  return { previous: previous!, reroute: next };
}

/** Hand an already-accepted patient directly to a new attending (no re-accept). */
async function transferTo(
  storage: IStorage,
  orgId: number,
  previous: Assignment,
  target: Hospitalist,
  actingUserId: number,
): Promise<Assignment> {
  const org = await storage.getOrganization(orgId);
  const timeoutMin = org?.assignmentTimeoutMin ?? 10;
  // The director's direct transfer: on the new attending's census at once.
  // acceptedAt stays empty — nobody answered a request, so it is not a
  // time-to-accept — while acceptedByUserId records who moved it.
  const created = await storage.createAssignment({
    organizationId: orgId,
    patientId: previous.patientId,
    hospitalistId: target.id,
    erDoctorId: previous.erDoctorId,
    status: "accepted",
    via: "manual",
    acceptedByUserId: actingUserId,
    expiresAt: new Date(Date.now() + timeoutMin * 60_000),
  });
  const resolved = (await storage.updateAssignment(orgId, created.id, { resolvedAt: new Date() })) ?? created;
  await storage.adjustCensus(orgId, target.id, +1);
  await storage.updatePatient(orgId, previous.patientId, {
    status: "assigned",
    assignedHospitalistId: target.id,
  });
  return resolved;
}

/** Mark expired pending assignments and reroute each. Capped per tick. */
export async function runExpirySweep(
  storage: IStorage,
  now: Date = new Date(),
  limit = 50,
): Promise<{ expired: number; rerouted: number }> {
  const due = await storage.listPendingExpired(now, limit);
  let rerouted = 0;
  const touched = new Set<number>();
  for (const a of due) {
   try {
    // Accepted or declined in the instant before the sweep reached it: theirs.
    const moved = await storage.transitionAssignment(a.organizationId, a.id, ["pending"], {
      status: "expired",
      resolvedAt: now,
    });
    if (!moved) continue;
    touched.add(a.organizationId);
    await appendAudit({
      organizationId: a.organizationId,
      userId: null,
      action: "assignment.expire",
      resourceType: "assignment",
      resourceId: a.id,
      details: {},
      riskLevel: "low",
    });
    const next = await rerouteToNext(storage, a.organizationId, a);
    if (next) rerouted++;
    await escalateIfStuck(storage, a.organizationId, a.patientId, next).catch((e) => console.error("[routing] escalation failed", (e as Error).message));
   } catch (err) {
    // One failing row never stops the rest; the patient shows as unrouted on
    // the board for the ER physician / director to re-send.
    console.error(`[expiry] assignment ${a.id} failed; continuing`, (err as Error).message);
   }
  }
  // One announcement per hospital per sweep, not one per expired row.
  for (const orgId of touched) broadcastAssignmentChange(orgId);
  return { expired: due.length, rerouted };
}

// ── reroute helpers ────────────────────────────────────────────────────────────

async function rerouteToNext(
  storage: IStorage,
  orgId: number,
  previous: Assignment,
): Promise<Assignment | null> {
  const patient = await storage.getPatient(orgId, previous.patientId);
  // Everyone who already declined or let this request lapse is skipped until
  // the pool is exhausted — it must not bounce between the same two people.
  const asked = (await storage.listAssignments(orgId))
    .filter((x) => x.patientId === previous.patientId && (x.status === "rejected" || x.status === "expired"))
    .map((x) => x.hospitalistId);
  const next = await selectNext(storage, orgId, {
    specialty: patient?.specialty ?? undefined,
    excludeHospitalistId: previous.hospitalistId,
    excludeHospitalistIds: [...new Set(asked)],
  });
  if (!next) {
    // Nobody is on shift with room under their cap — leave the patient waiting.
    await appendAudit({
      organizationId: orgId,
      userId: null,
      action: "assignment.unrouted",
      resourceType: "patient",
      resourceId: previous.patientId,
      details: {},
      riskLevel: "medium",
    });
    return null;
  }
  return createReroute(storage, orgId, previous, next, "round_robin");
}

async function createReroute(
  storage: IStorage,
  orgId: number,
  previous: Assignment,
  target: Hospitalist,
  via: "round_robin" | "manual",
): Promise<Assignment> {
  const org = await storage.getOrganization(orgId);
  const timeoutMin = org?.assignmentTimeoutMin ?? 10;
  const created = await storage.createAssignment({
    organizationId: orgId,
    patientId: previous.patientId,
    hospitalistId: target.id,
    erDoctorId: previous.erDoctorId,
    status: "pending",
    via,
    acceptedByUserId: null,
    expiresAt: new Date(Date.now() + timeoutMin * 60_000),
  });
  await notifyAssignment(created, await targetUserIds(storage, orgId, target));
  return created;
}
