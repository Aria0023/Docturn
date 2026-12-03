import type { Express } from "express";
import { createConsultSchema, updateConsultSchema, type PatientConsult } from "@shared/schema";
import { appendAudit, logPhiAccess } from "../audit.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { isModuleEnabled } from "../modules.js";
import { notificationDeps } from "../services/notifications.js";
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
      const consultDetailByPatient = new Map<
        number,
        Array<{ id: number; specialty: string; consultantUserId: number | null; name: string | null; credential: string | null; status: string; respondedAt: Date | null; requestedAt: Date | null }>
      >();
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
          respondedAt: c.respondedAt ?? null,
          requestedAt: c.createdAt ?? null,
        });
        consultDetailByPatient.set(c.patientId, det);
      }

      const rows = [];
      for (const p of patients) {
        if (department && p.department !== department) continue;
        // Someone who has left is not on the board (the EHR feed keeps their
        // record until auto-clean so a re-admission can be matched).
        if (p.status === "discharged") continue;
        const a = latest.get(p.id);
        let responsible = null;
        let status = a?.status ?? "waiting";

        if (a && a.status === "accepted") {
          const h = hById.get(a.hospitalistId);
          const attendingUser = h ? userById.get(h.userId) : undefined;
          const unitIds = h
            ? await storage().unitUserIds(me.organizationId, h.userId)
            : [];
          responsible = {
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
            escalatedAt: p.escalatedAt,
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
      const patientId = Number(req.params.id);
      const parsed = createConsultSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const patient = await storage().getPatient(me.organizationId, patientId);
      if (!patient) return res.status(404).json({ error: "not_found" });

      // A named consultant must be an ACTIVE account of THIS org: a userId
      // from another tenant (or a deactivated one) is refused, never stored
      // or alerted (A.CON clinical #19/#20).
      const namedIds = new Set<number>();
      if (parsed.data.consultantUserId != null) namedIds.add(parsed.data.consultantUserId);
      for (const t of parsed.data.consultants ?? []) if (t.userId != null) namedIds.add(t.userId);
      // Nobody consults themselves: an accepted consultant joins the patient's
      // care-team thread, so a self-addressed consult would be a way to read
      // a thread the caller was never added to.
      if (namedIds.has(me.id)) return res.status(400).json({ error: "cannot_consult_self" });
      for (const id of namedIds) {
        const u = await storage().getUser(me.organizationId, id);
        if (!u || u.disabledAt) return res.status(400).json({ error: "unknown_consultant" });
      }

      // Record WHO is being consulted, each as its own row, so we can track who
      // accepts and who doesn't. Priority: an explicit team (the consult service's
      // on-call + members, by name); then a single pinned user; then a fan-out to
      // hospitalists sharing the specialty; finally a named placeholder.
      const spec = parsed.data.specialty.trim().toLowerCase();
      const existing = await storage().listConsultsForPatient(me.organizationId, patientId);
      const sameSpec = (c: PatientConsult) => (c.specialty || "").trim().toLowerCase() === spec;
      const haveUid = new Set(existing.filter(sameSpec).map((c) => c.consultantUserId).filter(Boolean));
      const haveName = new Set(existing.filter(sameSpec).map((c) => (c.consultantName || "").toLowerCase()).filter(Boolean));

      let created: PatientConsult[];
      if (Array.isArray(parsed.data.consultants) && parsed.data.consultants.length) {
        const targets = parsed.data.consultants.filter(
          (t) => !(t.userId && haveUid.has(t.userId)) && !haveName.has(t.name.trim().toLowerCase()),
        );
        created = await Promise.all(
          targets.map((t) =>
            storage().createConsult({
              organizationId: me.organizationId, patientId,
              specialty: parsed.data.specialty,
              consultantUserId: t.userId ?? null,
              consultantName: t.name,
              status: "requested",
            }),
          ),
        );
      } else if (parsed.data.consultantUserId != null) {
        created = haveUid.has(parsed.data.consultantUserId) ? [] : [
          await storage().createConsult({
            organizationId: me.organizationId, patientId,
            specialty: parsed.data.specialty,
            consultantUserId: parsed.data.consultantUserId,
            status: "requested",
          }),
        ];
      } else {
        const hosps = await storage().listHospitalists(me.organizationId);
        const users = await storage().listUsers(me.organizationId);
        const nameById = new Map(users.map((u) => [u.id, u.displayName]));
        const targets = hosps
          .filter((h) => (h.specialty || "").trim().toLowerCase() === spec)
          .filter((h) => !haveUid.has(h.userId));
        if (targets.length) {
          created = await Promise.all(
            targets.map((h) =>
              storage().createConsult({
                organizationId: me.organizationId, patientId,
                specialty: parsed.data.specialty,
                consultantUserId: h.userId,
                consultantName: nameById.get(h.userId) ?? null,
                status: "requested",
              }),
            ),
          );
        } else if (!existing.some(sameSpec)) {
          created = [
            await storage().createConsult({
              organizationId: me.organizationId, patientId,
              specialty: parsed.data.specialty, consultantUserId: null,
              consultantName: parsed.data.specialty + " on-call", status: "requested",
            }),
          ];
        } else {
          created = [];
        }
      }
      // A NAMED consultant replaces that specialty's unassigned on-call
      // placeholder ("<Specialty> on-call", no account, not yet answered) —
      // the specific provider is the consult, not a second line beside it.
      const namedNow = created.some((c) => c.consultantUserId != null || (c.consultantName && !/ on-call$/i.test(c.consultantName)));
      if (namedNow) {
        for (const c of existing) {
          if (sameSpec(c) && c.consultantUserId == null && c.status === "requested" && (!c.consultantName || /on-call$/i.test(c.consultantName))) {
            await storage().deleteConsult(me.organizationId, c.id);
          }
        }
      }
      notificationDeps().ws.broadcast(me.organizationId, {
        type: "CONSULT_UPDATED",
        patientId,
      });
      // Alert every consultant who HAS an account (A.CON clinical #23): a
      // live in-app frame plus a content-free push wake-up (the push
      // transport honours the org's integration.push switch). Ids only — no
      // specialty, initials or room leave in either. A placeholder ("<Spec>
      // on-call", or a name with no account) alerts nobody; the requester's
      // screen says so from these rows (consultantUserId null).
      const alerted = [...new Set(created.map((c) => c.consultantUserId).filter((id): id is number => id != null && id !== me.id))];
      if (alerted.length) {
        try {
          notificationDeps().ws.sendToUsers(alerted, {
            type: "CONSULT_REQUESTED",
            patientId,
            consultIds: created.map((c) => c.id),
          });
        } catch (err) {
          console.error("[consult] ws alert failed", err);
        }
        for (const userId of alerted) {
          try {
            await notificationDeps().push.send(userId, { title: "New consult request" });
          } catch (err) {
            console.error("[consult] push failed", err);
          }
        }
      }
      if (created.length) {
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "consult.request",
          resourceType: "patient",
          resourceId: patientId,
          details: { created: created.length, alerted: alerted.length },
          riskLevel: "low",
        });
      }
      res.status(201).json(created);
    },
  );

  // Recording a consult's answer. Same audience as reading and requesting
  // one — the clinical roles; a consultant without an account can't answer in
  // the app, so the requester's side records it for them, and the audit row
  // says whether the person recording it was the named consultant. A
  // re-pointed consultant must be an ACTIVE account of this org, exactly as
  // at request time (never another tenant's id, never a deactivated one).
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
    const before = await storage().getConsult(me.organizationId, id);
    if (!before) return res.status(404).json({ error: "not_found" });
    const repoint = parsed.data.consultantUserId !== undefined && parsed.data.consultantUserId !== before.consultantUserId;
    if (parsed.data.consultantUserId !== undefined) {
      if (repoint && parsed.data.consultantUserId === me.id) return res.status(400).json({ error: "cannot_consult_self" });
      const u = await storage().getUser(me.organizationId, parsed.data.consultantUserId);
      if (!u || u.disabledAt) return res.status(400).json({ error: "unknown_consultant" });
      // Re-pointing and answering are different acts by different people.
      if (repoint && parsed.data.status !== undefined) return res.status(400).json({ error: "validation_error" });
    }
    const responded = parsed.data.status === "accepted" || parsed.data.status === "declined";
    // Every status change is the consultant's (or, to close out a consult,
    // a director's): nobody else may mark a consult active or closed.
    if (parsed.data.status !== undefined && !responded && before.consultantUserId !== me.id && me.role !== "director") {
      return res.status(403).json({ error: "only_consultant_can_answer" });
    }
    // The ANSWER is the consultant's alone. Whoever requested a consult — an
    // ER physician, a director, anyone — can add, re-point or remove one,
    // but accepting or declining for the consultant would put an answer on
    // the chart that nobody gave. Only the account the consult is addressed
    // to may accept or decline it (they answer from "Consult requests for
    // you"); a consult with no account behind it stays requested until it is
    // removed or re-pointed at someone who can answer.
    if (responded && before.consultantUserId !== me.id) {
      return res.status(403).json({ error: "only_consultant_can_answer" });
    }
    const updated = await storage().updateConsult(me.organizationId, id, {
      ...(parsed.data.status ? { status: parsed.data.status } : {}),
      ...(responded ? { respondedAt: new Date() } : {}),
      ...(parsed.data.consultantUserId !== undefined
        ? { consultantUserId: parsed.data.consultantUserId }
        : {}),
      // A re-pointed consult is a NEW request to a different person: the
      // previous consultant's answer does not carry over to them.
      ...(repoint ? { status: "requested" as const, respondedAt: null } : {}),
    });
    if (!updated) return res.status(404).json({ error: "not_found" });
    if (parsed.data.status !== undefined || parsed.data.consultantUserId !== undefined) {
      // Ids and states only — no specialty, no patient text.
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "consult.update",
        resourceType: "patient",
        resourceId: before.patientId,
        details: {
          consultId: id,
          ...(parsed.data.status !== undefined ? { from: before.status, to: parsed.data.status } : {}),
          ...(parsed.data.consultantUserId !== undefined ? { consultantUserId: parsed.data.consultantUserId } : {}),
          byNamedConsultant: before.consultantUserId != null && before.consultantUserId === me.id,
        },
        riskLevel: "low",
      });
    }
    notificationDeps().ws.broadcast(me.organizationId, {
      type: "CONSULT_UPDATED",
      consult: updated,
    });
    res.json(updated);
    },
  );

  // The caller's own open consult requests — what they are being asked to
  // answer, on any patient (they need not be on that patient's care team, so
  // the board alone would not show it to them). PHI read: logged.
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
      res.json(rows.map((r) => ({ ...r, admittedBy: r.erDoctorId != null ? nameOf.get(r.erDoctorId) ?? null : null })));
    },
  );

  // Cancel one consult request (the wrong service or person was picked, or it
  // is no longer needed). Every clinical role may cancel — the ER physician
  // and the hospitalist who asked for it included — but nobody accepts or
  // declines for the consultant (PATCH above). Audited with ids and states,
  // never the specialty or any patient text.
  app.delete(
    "/api/consults/:id",
    requireAuth,
    requireRole("director", "er_director", "er_doctor", "hospitalist"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const removed = await storage().deleteConsult(me.organizationId, id);
      if (!removed) return res.status(404).json({ error: "not_found" });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "consult.remove",
        resourceType: "patient",
        resourceId: removed.patientId,
        details: { consultId: id, status: removed.status, hadAccount: removed.consultantUserId != null },
        riskLevel: "medium",
      });
      notificationDeps().ws.broadcast(me.organizationId, { type: "CONSULT_UPDATED", patientId: removed.patientId });
      res.json({ ok: true, id });
    },
  );
}
