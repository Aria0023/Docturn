import type { Express } from "express";
import { createConsultSchema, updateConsultSchema, type User } from "@shared/schema";
import { appendAudit, logPhiAccess } from "../audit.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { isModuleEnabled } from "../modules.js";
import { cancelConsult, consultTimings, markConsultSeen, requestConsults, servicePhones, updateConsult } from "../services/consults.js";
import { coveringUserFor } from "../services/cover.js";
import { storage } from "../storage.js";

/**
 * v2 patient distribution board: a hospital-wide view of every distributed
 * patient with the responsible attending + on-call unit, consultants, and the
 * admitting ER physician. Org-scoped and PHI-logged on every load; NOT available
 * to the developer (platform operators don't read tenant PHI).
 */
export function registerBoardRoutes(app: Express) {
  app.get(
    "/api/patient-board",
    requireAuth,
    // Staff read the board (who has accepted, who has not); they change nothing.
    requireRole("hospitalist", "er_doctor", "er_director", "director", "staff"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "patient-board");

      const department = req.query.department as string | undefined;
      const identityOn = await isModuleEnabled(me.organizationId, "patients.identity");
      const [patients, hospitalists, users, latest, consults] =
        await Promise.all([
          storage().listPatients(me.organizationId),
          storage().listHospitalists(me.organizationId),
          storage().listUsers(me.organizationId),
          storage().latestAssignmentByPatient(me.organizationId),
          storage().listActiveConsults(me.organizationId),
        ]);

      const userById = new Map(users.map((u) => [u.id, u]));
      const hById = new Map(hospitalists.map((h) => [h.id, h]));
      // Specialty pills (deduped) for the column, plus per-consultant detail rows
      // so the UI can show WHO was consulted and who accepted / declined.
      const consultsByPatient = new Map<number, string[]>();
      const phones = await servicePhones(storage(), me.organizationId);
      const consultDetailByPatient = new Map<number, Array<Record<string, unknown>>>();
      for (const c of consults) {
        const arr = consultsByPatient.get(c.patientId) ?? [];
        if (arr.indexOf(c.specialty) < 0) arr.push(c.specialty);
        consultsByPatient.set(c.patientId, arr);
        const u = c.consultantUserId != null ? userById.get(c.consultantUserId) : undefined;
        const det = consultDetailByPatient.get(c.patientId) ?? [];
        det.push({
          id: c.id,
          specialty: c.specialty,
          consultantUserId: c.consultantUserId ?? null,
          name: u?.displayName ?? c.consultantName ?? null,
          credential: u?.credential ?? null,
          status: c.status,
          // Was anybody actually told? A consult nobody was alerted for is a
          // different thing from one waiting on a consultant.
          delivery: c.consultantUserId == null ? "not_alerted" : c.delivery,
          servicePhone: (c.serviceId && phones.byId.get(c.serviceId)) || phones.byName.get(c.specialty.trim().toLowerCase()) || null,
          urgency: c.urgency,
          requestedByUserId: c.requestedByUserId ?? null,
          requestedBy: c.requestedByUserId != null ? userById.get(c.requestedByUserId)?.displayName ?? null : null,
          // Set when it went to a covering provider: who they cover.
          coverFor: c.coverForUserId != null ? userById.get(c.coverForUserId)?.displayName ?? null : null,
          declineReason: c.declineReason ?? null,
          acknowledgedAt: c.acknowledgedAt ?? null,
          respondedAt: c.respondedAt ?? null,
          requestedAt: c.createdAt ?? null,
          realertedAt: c.realertedAt ?? null,
          escalatedAt: c.escalatedAt ?? null,
        });
        consultDetailByPatient.set(c.patientId, det);
      }

      const rows = [];
      const coverOf = new Map<number, User | null>();
      for (const p of patients) {
        if (department && p.department !== department) continue;
        // Someone who has left is not on the board (the EHR feed keeps their
        // record until auto-clean so a re-admission can be matched).
        if (p.status === "discharged") continue;
        const a = latest.get(p.id);
        let responsible = null;
        // A consult without an admission is not an admission waiting for a hospitalist.
        let status: string = a?.status ?? (p.consultOnly ? "consult_only" : "waiting");

        if (a && a.status === "accepted") {
          const h = hById.get(a.hospitalistId);
          const attendingUser = h ? userById.get(h.userId) : undefined;
          const unitIds = h
            ? await storage().unitUserIds(me.organizationId, h.userId)
            : [];
          // Off shift with a named colleague: who is actually caring for them now.
          if (h && !coverOf.has(h.id)) coverOf.set(h.id, await coveringUserFor(storage(), me.organizationId, h));
          const cover = h ? coverOf.get(h.id) : null;
          responsible = {
            covering: cover ? { userId: cover.id, displayName: cover.displayName } : null,
            attending: attendingUser
              ? { userId: attendingUser.id, displayName: attendingUser.displayName }
              : null,
            unit: unitIds
              .filter((id) => id !== attendingUser?.id)
              .map((id) => {
                const u = userById.get(id);
                return {
                  userId: id,
                  credential: u?.credential ?? null,
                  displayName: u?.displayName ?? "Unknown",
                };
              }),
          };
          status = "assigned";
        } else if (a && a.status === "pending") {
          status = "pending";
        }

        const admittedByUser = p.erDoctorId
          ? userById.get(p.erDoctorId)
          : undefined;

        rows.push({
          patient: {
            id: p.id,
            initials: p.initials,
            room: p.roomNumber,
            department: p.department,
            issue: p.issueSummary,
            acuity: p.acuity,
            specialty: p.specialty,
            status: p.status,
            fullName: identityOn ? p.fullName : null,
            dateOfBirth: identityOn ? p.dateOfBirth : null,
            mrn: identityOn ? p.mrn : null,
            source: p.source,
            consultOnly: p.consultOnly === true,
            escalatedAt: p.escalatedAt,
            // Every hospitalist was at their cap: nobody is being asked.
            noRoomAt: p.noRoomAt,
            bedUnit: p.bedUnit,
            bedReadyAt: p.bedReadyAt,
            bedReadyBy: p.bedReadyBy != null ? userById.get(p.bedReadyBy)?.displayName ?? null : null,
          },
          // Current assignment id (if any), so director/ER reassign can target it.
          assignmentId: a?.id ?? null,
          responsible,
          consultants: consultsByPatient.get(p.id) ?? [],
          consultDetails: consultDetailByPatient.get(p.id) ?? [],
          // The latest request, whatever became of it: who was asked, when,
          // and (while it waits) when it lapses. This is what lets a charge
          // nurse see who has and has not accepted.
          request: a
            ? {
                status: a.status,
                hospitalist: (() => {
                  const h = hById.get(a.hospitalistId);
                  const u = h ? userById.get(h.userId) : undefined;
                  return u ? { userId: u.id, displayName: u.displayName } : null;
                })(),
                sentAt: a.createdAt,
                resolvedAt: a.resolvedAt ?? null,
                expiresAt: a.status === "pending" ? a.expiresAt : null,
              }
            : null,
          enteredAt: p.createdAt,
          admittedBy: admittedByUser
            ? { userId: admittedByUser.id, displayName: admittedByUser.displayName }
            : null,
          status,
        });
      }
      res.json(rows);
    },
  );

  // Consults feed the board's Consultants column. Same audience as the board
  // itself: clinical roles only — platform operators don't read tenant PHI.
  app.get(
    "/api/patients/:id/consults",
    requireAuth,
    requireRole("hospitalist", "er_doctor", "er_director", "director"),
    async (req, res) => {
      const me = currentUser(req);
      // Validate, then prove ownership, and only THEN account the read: a
      // malformed, foreign or unknown id discloses nothing, so it must not
      // leave a §164.528 row behind (and NaN must never reach the database,
      // where it used to throw and hang the request). The app-wide :id guard
      // (server/params.ts) answers a malformed id with 404 before this runs;
      // re-checked here so the handler is safe on its own.
      const patientId = parseId(req.params.id);
      if (patientId === null) return res.status(404).json({ error: "not_found" });
      const patient = await storage().getPatient(me.organizationId, patientId);
      // Cross-tenant and nonexistent look identical — no existence oracle.
      if (!patient) return res.status(404).json({ error: "not_found" });
      // Consults are clinical content about a named patient — audited per read,
      // with the patient identified so §164.528 accounting can be answered.
      await logPhiAccess(req, "patient-consults", {
        resourceId: patientId,
        patientId,
      });
      res.json(await storage().listConsultsForPatient(me.organizationId, patientId));
    },
  );

  app.post(
    "/api/patients/:id/consults",
    requireAuth,
    requireRole("er_doctor", "er_director", "hospitalist", "director"),
    async (req, res) => {
      const me = currentUser(req);
      const patientId = parseId(req.params.id);
      if (patientId === null) return res.status(404).json({ error: "not_found" });
      const parsed = createConsultSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      // The SERVER decides who is alerted (services/consults.ts): the
      // service's on-call consultant as of now, or the physician the caller
      // chose — redirected to a named cover when that person is off shift.
      // The answer is what happened: one row per person, each saying whether
      // anybody was actually alerted ("delivery"). Nothing new to send is a
      // 409, never a 201 with an empty list.
      const out = await requestConsults(storage(), me, patientId, parsed.data);
      if (!out.ok) return res.status(out.status).json({ error: out.error, ...(out.extra ?? {}) });
      res.status(out.repeat ? 200 : 201).json(out.value);
    },
  );

  // Recording a consult's answer — acknowledged ("will call / see"), accepted
  // or declined (optionally with a short reason) — is the addressed
  // consultant's alone. Re-pointing one at another person is the requester's
  // or a director's; the new consultant is alerted and the previous one told.
  // The requester is told of every change (services/consults.ts).
  app.patch(
    "/api/consults/:id",
    requireAuth,
    requireRole("hospitalist", "er_doctor", "er_director", "director"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const parsed = updateConsultSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const out = await updateConsult(storage(), me, id, parsed.data);
      if (!out.ok) return res.status(out.status).json({ error: out.error, ...(out.extra ?? {}) });
      res.json(out.value);
    },
  );

  // The caller's own open consult requests — what they are being asked to
  // answer, on any patient (they need not be on that patient's care team, so
  // the board alone would not show it to them): who asked, how urgent, why,
  // the number to call back and since when it has waited. PHI read: logged.
  app.get(
    "/api/consults/mine",
    requireAuth,
    requireRole("hospitalist", "er_doctor", "er_director", "director"),
    async (req, res) => {
      const me = currentUser(req);
      const rows = await storage().listConsultRequestsFor(me.organizationId, me.id);
      if (rows.length) await logPhiAccess(req, "consult-requests");
      const users = rows.length ? await storage().listUsers(me.organizationId) : [];
      const nameOf = new Map(users.map((u) => [u.id, u.displayName]));
      res.json(rows.map((r) => ({
        ...r,
        admittedBy: r.erDoctorId != null ? nameOf.get(r.erDoctorId) ?? null : null,
        requestedBy: r.requestedByUserId != null ? nameOf.get(r.requestedByUserId) ?? null : null,
        coverFor: r.coverForUserId != null ? nameOf.get(r.coverForUserId) ?? null : null,
      })));
    },
  );

  // The consults the caller ASKED for that are still open or carry a change
  // they have not yet seen (answered, declined, cancelled, re-pointed, no
  // answer, nobody alerted) — the lasting marker on the requester's screen.
  app.get(
    "/api/consults/sent",
    requireAuth,
    requireRole("hospitalist", "er_doctor", "er_director", "director"),
    async (req, res) => {
      const me = currentUser(req);
      const rows = await storage().listConsultsRequestedBy(me.organizationId, me.id);
      if (rows.length) await logPhiAccess(req, "consult-requests-sent");
      const users = rows.length ? await storage().listUsers(me.organizationId) : [];
      const nameOf = new Map(users.map((u) => [u.id, u.displayName]));
      const phones = rows.length ? await servicePhones(storage(), me.organizationId) : null;
      const timings = await consultTimings(storage(), me.organizationId);
      res.json({
        timings,
        consults: rows.map(({ consult: c, initials, roomNumber }) => ({
          id: c.id,
          patientId: c.patientId,
          initials,
          roomNumber,
          specialty: c.specialty,
          status: c.status,
          delivery: c.delivery,
          urgency: c.urgency,
          consultantUserId: c.consultantUserId,
          consultant: (c.consultantUserId != null ? nameOf.get(c.consultantUserId) : null) ?? c.consultantName ?? null,
          coverFor: c.coverForUserId != null ? nameOf.get(c.coverForUserId) ?? null : null,
          declineReason: c.declineReason,
          createdAt: c.createdAt,
          acknowledgedAt: c.acknowledgedAt,
          respondedAt: c.respondedAt,
          realertedAt: c.realertedAt,
          escalatedAt: c.escalatedAt,
          closedBy: c.closedByUserId != null ? nameOf.get(c.closedByUserId) ?? null : null,
          notice: c.requesterNotice,
          servicePhone: (c.serviceId && phones?.byId.get(c.serviceId)) || phones?.byName.get(c.specialty.trim().toLowerCase()) || null,
        })),
      });
    },
  );

  // "I've seen it": clears the lasting marker on one of the caller's own requests.
  app.post(
    "/api/consults/:id/seen",
    requireAuth,
    requireRole("hospitalist", "er_doctor", "er_director", "director"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const out = await markConsultSeen(storage(), me, id);
      if (!out.ok) return res.status(out.status).json({ error: out.error });
      res.json(out.value);
    },
  );

  // Withdraw one consult request (the wrong service or person was picked, or
  // it is no longer needed): whoever asked for it, or a director / ER
  // director — not a bystander, and not the consultant (who declines, so the
  // requester gets an answer). The consultant is told it was withdrawn; the
  // row is kept as "cancelled". Audited with ids and states only.
  app.delete(
    "/api/consults/:id",
    requireAuth,
    requireRole("director", "er_director", "er_doctor", "hospitalist"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const out = await cancelConsult(storage(), me, id);
      if (!out.ok) return res.status(out.status).json({ error: out.error });
      res.json(out.value);
    },
  );
}
