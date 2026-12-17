import type { Assignment, Hospitalist } from "@shared/schema";
import type { DatabaseStorage } from "../storage.js";
import { appendAudit } from "../audit.js";
import { isModuleEnabled } from "../modules.js";
import { broadcastAssignmentChange, broadcastRotationChange, notificationDeps, notifyAssignment } from "./notifications.js";
import { selectNext } from "./rotation.js";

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
    public code: "not_found" | "conflict" | "no_provider" | "forbidden",
    message: string,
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
): Promise<{ released: number; rerouted: number }> {
  const pending = await storage.listPendingForHospitalist(orgId, hospitalistId);
  let released = 0;
  let rerouted = 0;
  for (const a of pending) {
    const moved = await storage.transitionAssignment(orgId, a.id, ["pending"], {
      status: "expired",
      resolvedAt: new Date(),
    });
    if (!moved) continue;
    released++;
    await appendAudit({
      organizationId: orgId,
      userId: null,
      action: "assignment.expire",
      resourceType: "assignment",
      resourceId: a.id,
      details: { reason: "provider_deactivated" },
      riskLevel: "medium",
    });
    if (await rerouteToNext(storage, orgId, a)) rerouted++;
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
      erDoctorId,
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
  const updated = await storage.transitionAssignment(orgId, assignmentId, ["pending"], {
    status: "accepted",
    acceptedByUserId: acceptingUserId,
    resolvedAt: new Date(),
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
  const failed = mine.filter((x) => x.status === "rejected" || x.status === "expired").length;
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
    const updated = await storage.transitionAssignment(orgId, a.id, [a.status], { status: "cancelled", resolvedAt: new Date() });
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
    const restored = await storage.transitionAssignment(orgId, last.id, ["cancelled"], { status: "accepted" });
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

/** Director cancels → cancelled; decrement census if it had been accepted. */
export async function cancelAssignment(
  storage: IStorage,
  orgId: number,
  assignmentId: number,
  cancellingUserId: number,
): Promise<Assignment> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");

  // Only a live request can be cancelled: cancelling a declined / expired /
  // already-cancelled record would rewrite history and change nothing real.
  if (a.status !== "pending" && a.status !== "accepted") {
    throw new AssignmentError("conflict", "assignment is not active");
  }
  const wasAccepted = a.status === "accepted";
  const updated = await storage.transitionAssignment(orgId, assignmentId, [a.status], {
    status: "cancelled",
    resolvedAt: new Date(),
  });
  if (!updated) throw new AssignmentError("conflict", "assignment changed, reload and retry");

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
  broadcastAssignmentChange(orgId);
  return updated!;
}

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
  toHospitalistId?: number,
): Promise<{ previous: Assignment; reroute: Assignment | null }> {
  const a = await storage.getAssignment(orgId, assignmentId);
  if (!a) throw new AssignmentError("not_found", "assignment not found");
  const wasAccepted = a.status === "accepted";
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
    const released = await storage.transitionAssignment(orgId, assignmentId, [a.status], {
      status: wasAccepted ? "cancelled" : "expired",
      resolvedAt: new Date(),
    });
    // It moved under us (accepted, declined or timed out a moment ago).
    if (!released) throw new AssignmentError("conflict", "assignment changed, reload and retry");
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
  await storage.updateAssignment(orgId, created.id, { resolvedAt: new Date() });
  await storage.adjustCensus(orgId, target.id, +1);
  await storage.updatePatient(orgId, previous.patientId, {
    status: "assigned",
    assignedHospitalistId: target.id,
  });
  // Inform the new attending's unit (shows up in their census on rehydrate).
  await notifyAssignment(created, await targetUserIds(storage, orgId, target));
  return created;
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
    // No eligible provider even after cap relief — leave patient waiting.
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
