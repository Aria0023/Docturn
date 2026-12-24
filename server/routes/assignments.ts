import type { Express, Response } from "express";
import { ASSIGNMENT_VIA, createAssignmentSchema, createPatientSchema, patientValidationMessage, requestKeySchema } from "@shared/schema";
import { z } from "zod";
import { logPhiAccess } from "../audit.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import {
  AssignmentError,
  acceptAssignment,
  cancelAssignment,
  createAssignment,
  reassignAssignment,
  rejectAssignment,
  withdrawAssignment,
  withdrawHeldPatient,
} from "../services/assignments.js";
import { storage } from "../storage.js";
import { isModuleEnabled } from "../modules.js";
import { newPatientFromIntake, patientOut } from "./patients.js";

// "Create and route" in ONE call (the ER intake's Send): the patient and their
// first request are made together, so a refused or lost send never leaves a
// patient nobody routed, and a resend with the same key finds the first one
// instead of entering the patient twice.
const sendAdmissionSchema = z.object({
  patient: createPatientSchema,
  mode: z.enum(ASSIGNMENT_VIA),
  hospitalistId: z.number().int().positive().max(2_147_483_647).optional(),
  requestKey: requestKeySchema,
});

function handleError(res: Response, err: unknown) {
  if (err instanceof AssignmentError) {
    const status =
      err.code === "not_found"
        ? 404
        : err.code === "forbidden"
          ? 403
          : err.code === "no_provider"
            ? 409
            : 409;
    if (err.code === "all_at_cap") {
      return res.status(409).json({ error: "all_at_cap", message: err.message, held: true, directorsAlerted: err.directorsAlerted });
    }
    return res.status(status).json({ error: err.message });
  }
  console.error("[assignments] unexpected", err);
  return res.status(500).json({ error: "internal_error" });
}

// The state the caller's screen showed. Required: a Cancel or Reassign made
// on a screen that is a moment out of date must not undo what happened since
// (an acceptance, a decline) — it is refused with a plain message instead.
const SEEN_STATUS = z.enum(["pending", "accepted", "rejected", "expired", "cancelled"]);
const reassignSchema = z.object({
  hospitalistId: z.number().int().positive().max(2_147_483_647).optional(),
  expectedStatus: SEEN_STATUS,
});
const cancelSchema = z.object({ expectedStatus: SEEN_STATUS });

/** Display names of the org's users, by id (for "on behalf of" labels). */
async function ownerNames(orgId: number): Promise<Map<number, string>> {
  const users = await storage().listUsers(orgId);
  return new Map(users.map((u) => [u.id, u.displayName]));
}

export function registerAssignmentRoutes(app: Express) {
  // ER intake routing — and a director's manual admission from the Patient
  // board (A.CON clinical #14): the director becomes the patient's admitting
  // clinician of record, exactly like an ER physician.
  app.post(
    "/api/assignments",
    requireAuth,
    requireRole("er_doctor", "er_director", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "assignments");
      const parsed = createAssignmentSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      try {
        const a = await createAssignment(storage(), {
          orgId: me.organizationId,
          patientId: parsed.data.patientId,
          erDoctorId: me.id,
          mode: parsed.data.mode,
          hospitalistId: parsed.data.hospitalistId,
        });
        res.status(201).json(a);
      } catch (err) {
        handleError(res, err);
      }
    },
  );

  app.post(
    "/api/admissions/send",
    requireAuth,
    requireRole("er_doctor", "er_director", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "assignments");
      const parsed = sendAdmissionSchema.safeParse(req.body);
      if (!parsed.success) {
        const patientIssues = parsed.error.issues.filter((i) => i.path[0] === "patient");
        return res.status(400).json({
          error: "validation_error",
          message: patientIssues.length ? patientValidationMessage(patientIssues) : "Something in this request isn't valid. Reload and try again.",
        });
      }
      const data = parsed.data;
      if (data.patient.consultOnly) return res.status(400).json({ error: "validation_error", message: "A consult-only patient is not routed for admission." });
      const db = storage();
      const identityOn = await isModuleEnabled(me.organizationId, "patients.identity");
      const route = (patientId: number) =>
        createAssignment(db, { orgId: me.organizationId, patientId, erDoctorId: me.id, mode: data.mode, hospitalistId: data.hospitalistId });

      // A resend of a send whose answer was lost: the same patient, not a second.
      const earlier = await db.findPatientByRequestKey(me.organizationId, data.requestKey);
      if (earlier) {
        if (earlier.erDoctorId !== me.id) return res.status(409).json({ error: "conflict", message: "Reload and try again." });
        const live = await db.activeAssignmentForPatient(me.organizationId, earlier.id);
        if (live) return res.status(200).json({ patient: patientOut(earlier, identityOn), assignment: live, duplicate: true });
        if (earlier.noRoomAt && earlier.status !== "discharged") {
          return res.status(202).json({ patient: patientOut(earlier, identityOn), assignment: null, held: "all_at_cap", directorsAlerted: !!earlier.escalatedAt, duplicate: true });
        }
        return res.status(409).json({ error: "conflict", message: "This patient was already sent and is no longer waiting. Check your patient board." });
      }

      const built = await newPatientFromIntake(me, data.patient);
      if (!built.ok) return res.status(built.status).json(built.body);
      let patient;
      try {
        patient = await db.createPatient({ ...built.values, requestKey: data.requestKey });
      } catch (err) {
        // Two copies of the same send racing: the other one made the patient.
        const again = await db.findPatientByRequestKey(me.organizationId, data.requestKey);
        const live = again ? await db.activeAssignmentForPatient(me.organizationId, again.id) : undefined;
        if (again && live) return res.status(200).json({ patient: patientOut(again, identityOn), assignment: live, duplicate: true });
        console.error("[admissions] create failed", (err as Error)?.name ?? "error");
        return res.status(409).json({ error: "conflict", message: "Reload and try again." });
      }
      try {
        const assignment = await route(patient.id);
        res.status(201).json({ patient: patientOut(patient, identityOn), assignment });
      } catch (err) {
        // Everyone is at their cap: the patient is real and waiting — kept on
        // the boards, with the directors alerted to raise a cap or pick someone.
        if (err instanceof AssignmentError && err.code === "all_at_cap") {
          return res.status(202).json({ patient: patientOut(patient, identityOn), assignment: null, held: "all_at_cap", directorsAlerted: err.directorsAlerted });
        }
        // Not routed: the patient is not left behind as an orphan nobody sees.
        try {
          await db.deletePatient(me.organizationId, patient.id);
        } catch (e) {
          console.error("[admissions] cleanup failed", (e as Error)?.name ?? "error");
        }
        handleError(res, err);
      }
    },
  );

  // Org-wide assignment list for oversight roles (reassign/cancel UI).
  app.get(
    "/api/assignments",
    requireAuth,
    requireRole("director", "er_director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "assignments");
      res.json(await storage().listAssignments(me.organizationId));
    },
  );

  // The caller's incoming requests: those routed to their own rotation
  // profile, AND — for a care-team member marked On call — those routed to
  // each unit owner (the fan-out already alerts them and PATCH …/accept
  // already lets them take it; A.CON clinical #4). A shared row names the
  // owner it is for (`onBehalfOf`); the caller's own rows carry null. A
  // member cannot decline the owner's request (…/reject is the owner's).
  app.get(
    "/api/assignments/pending",
    requireAuth,
    requireRole("hospitalist", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "assignments");
      const db = storage();
      const h = await db.getHospitalistByUser(me.organizationId, me.id);
      const own = h ? await db.listPendingForHospitalist(me.organizationId, h.id) : [];
      const shared = await db.listPendingForUnitMember(me.organizationId, me.id);
      // Every user's name, not only the hospitalists': the card names the ER
      // physician who sent the request, so the hospitalist knows whom to call.
      const names = own.length || shared.length ? await ownerNames(me.organizationId) : new Map<number, string>();
      const sender = (a: { erDoctorId: number | null }) => (a.erDoctorId != null ? names.get(a.erDoctorId) ?? null : null);
      const seen = new Set(own.map((a) => a.id));
      const rows = [
        ...own.map((a) => ({ ...a, onBehalfOf: null, erDoctorName: sender(a) })),
        ...shared
          .filter((a) => !seen.has(a.id))
          .map(({ ownerUserId, ...a }) => ({ ...a, onBehalfOf: { userId: ownerUserId, displayName: names.get(ownerUserId) ?? null }, erDoctorName: sender(a) })),
      ].sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime());
      res.json(rows);
    },
  );

  // The caller's accepted patients: their own census, plus any request they
  // accepted for a unit owner (on the owner's census, `onBehalfOf` names them).
  app.get(
    "/api/assignments/my",
    requireAuth,
    requireRole("hospitalist", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "assignments");
      const db = storage();
      const h = await db.getHospitalistByUser(me.organizationId, me.id);
      const own = h ? await db.listAcceptedForHospitalist(me.organizationId, h.id) : [];
      const seen = new Set(own.map((a) => a.id));
      const forOthers = (await db.listAcceptedByUser(me.organizationId, me.id)).filter((a) => !seen.has(a.id));
      let extra: Array<(typeof own)[number] & { onBehalfOf: { userId: number; displayName: string | null } | null }> = [];
      if (forOthers.length) {
        const [hosps, names] = await Promise.all([db.listHospitalists(me.organizationId), ownerNames(me.organizationId)]);
        const ownerOf = new Map(hosps.map((x) => [x.id, x.userId]));
        extra = forOthers.map((a) => {
          const ownerUserId = ownerOf.get(a.hospitalistId);
          return { ...a, onBehalfOf: ownerUserId != null ? { userId: ownerUserId, displayName: names.get(ownerUserId) ?? null } : null };
        });
      }
      res.json(
        [...own.map((a) => ({ ...a, onBehalfOf: null })), ...extra]
          .sort((x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime()),
      );
    },
  );

  // What the ER sent: every assignment THIS ER physician routed (er_director /
  // developer see the whole org), enriched with patient + current provider +
  // live status, newest first. Drives the ER's "Patient board" so declines,
  // re-routes and accepts are visible — not just the optimistic local copy.
  app.get(
    "/api/assignments/sent",
    requireAuth,
    requireRole("er_doctor", "er_director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "assignments");
      const [all, patients, hospitalists, users] = await Promise.all([
        storage().listAssignments(me.organizationId),
        storage().listPatients(me.organizationId),
        storage().listHospitalists(me.organizationId),
        storage().listUsers(me.organizationId),
      ]);
      const pById = new Map(patients.map((p) => [p.id, p]));
      const hById = new Map(hospitalists.map((h) => [h.id, h]));
      const uById = new Map(users.map((u) => [u.id, u]));
      const mine = me.role === "er_doctor"
        ? all.filter((a) => a.erDoctorId === me.id)
        : all;
      // Held: every hospitalist was at their cap, so nobody is being asked.
      const live = new Set(all.filter((a) => a.status === "pending" || a.status === "accepted").map((a) => a.patientId));
      const held = patients
        .filter((p) => p.noRoomAt && p.status !== "discharged" && !live.has(p.id) && (me.role !== "er_doctor" || p.erDoctorId === me.id))
        .map((p) => ({
          id: null, patientId: p.id, initials: p.initials, room: p.roomNumber ?? "", complaint: p.issueSummary ?? "", acuity: p.acuity ?? null,
          provider: null, hospitalistId: null, status: "held", endReason: null, via: "round_robin", createdAt: p.noRoomAt!, directorsAlerted: !!p.escalatedAt,
        }));
      const rows = mine.slice(0, 60).map((a) => {
        const p = pById.get(a.patientId);
        const h = hById.get(a.hospitalistId);
        const provider = h ? uById.get(h.userId) : undefined;
        return {
          id: a.id,
          patientId: a.patientId,
          initials: p?.initials ?? "??",
          room: p?.roomNumber ?? "",
          complaint: p?.issueSummary ?? "",
          acuity: p?.acuity ?? null,
          provider: provider?.displayName ?? "Unassigned",
          hospitalistId: a.hospitalistId,
          status: a.status,
          // Why it ended when the doctor did not answer it (discharged,
          // withdrawn, handed on, moved…) — so the board says what happened.
          endReason: a.endReason ?? null,
          via: a.via,
          createdAt: a.createdAt,
        };
      });
      res.json([...held, ...rows]);
    },
  );

  // Take back a held patient (nobody is being asked): the sending ER
  // physician's own, or any for the ER director / a director.
  app.post(
    "/api/patients/:id/withdraw-held",
    requireAuth,
    requireRole("er_doctor", "er_director", "director"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      const p = id === null ? undefined : await storage().getPatient(me.organizationId, id);
      if (!p) return res.status(404).json({ error: "not_found" });
      if (me.role === "er_doctor" && p.erDoctorId !== me.id) return res.status(403).json({ error: "not_your_patient" });
      try {
        await withdrawHeldPatient(storage(), me.organizationId, p.id, me.id);
        res.json({ id: p.id });
      } catch (err) {
        handleError(res, err);
      }
    },
  );

  app.patch(
    "/api/assignments/:id/accept",
    requireAuth,
    requireRole("hospitalist", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      const a = await storage().getAssignment(me.organizationId, id);
      if (!a) return res.status(404).json({ error: "not_found" });
      // v2: the targeted attending OR any on-call member of their unit may accept.
      const attending = await storage().getHospitalist(
        me.organizationId,
        a.hospitalistId,
      );
      const unit = attending
        ? await storage().unitUserIds(me.organizationId, attending.userId)
        : [];
      if (me.role !== "developer" && !unit.includes(me.id)) {
        return res.status(403).json({ error: "forbidden" });
      }
      try {
        res.json(await acceptAssignment(storage(), me.organizationId, id, me.id));
      } catch (err) {
        handleError(res, err);
      }
    },
  );

  app.patch(
    "/api/assignments/:id/reject",
    requireAuth,
    requireRole("hospitalist", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      const a = await storage().getAssignment(me.organizationId, id);
      if (!a) return res.status(404).json({ error: "not_found" });
      const h = await storage().getHospitalistByUser(me.organizationId, me.id);
      if (me.role !== "developer" && (!h || h.id !== a.hospitalistId)) {
        return res.status(403).json({ error: "forbidden" });
      }
      try {
        const result = await rejectAssignment(
          storage(),
          me.organizationId,
          id,
          me.id,
        );
        res.json(result);
      } catch (err) {
        handleError(res, err);
      }
    },
  );

  app.patch(
    "/api/assignments/:id/reassign",
    requireAuth,
    requireRole("director", "er_director", "er_doctor", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      const parsed = reassignSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "validation_error", message: "Reload the board and try again." });
      // An ER physician may re-route only the patients THEY admitted.
      if (me.role === "er_doctor") {
        const a = await storage().getAssignment(me.organizationId, id);
        if (!a) return res.status(404).json({ error: "not_found" });
        if (a.erDoctorId !== me.id) return res.status(403).json({ error: "forbidden" });
      }
      try {
        const result = await reassignAssignment(
          storage(),
          me.organizationId,
          id,
          me.id,
          parsed.data.hospitalistId,
          {
            expectedStatus: parsed.data.expectedStatus,
            // Moving an ACCEPTED patient onto another census: hospitalist
            // director (or the operator) only.
            mayMoveAccepted: me.role === "director" || me.role === "developer",
          },
        );
        res.json(result);
      } catch (err) {
        handleError(res, err);
      }
    },
  );

  app.patch(
    "/api/assignments/:id/cancel",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      const parsed = cancelSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "validation_error", message: "Reload the board and try again." });
      try {
        res.json(await cancelAssignment(storage(), me.organizationId, id, me.id, parsed.data.expectedStatus));
      } catch (err) {
        handleError(res, err);
      }
    },
  );

  // Withdraw a request still waiting for an answer: the patient is not coming
  // (went home, left the ER, entered by mistake). The ER physician who sent
  // it, the ER director or a director. The hospitalist it waited on is told.
  app.patch(
    "/api/assignments/:id/withdraw",
    requireAuth,
    requireRole("er_doctor", "er_director", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: "not_found" });
      const a = await storage().getAssignment(me.organizationId, id);
      if (!a) return res.status(404).json({ error: "not_found" });
      if (me.role === "er_doctor" && a.erDoctorId !== me.id) return res.status(403).json({ error: "forbidden" });
      await logPhiAccess(req, "assignments", { resourceId: id, patientId: a.patientId });
      try {
        res.json(await withdrawAssignment(storage(), me.organizationId, id, me.id));
      } catch (err) {
        handleError(res, err);
      }
    },
  );
}
