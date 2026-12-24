import type { Express } from "express";
import { PATIENT_IDENTITY_KEYS, createPatientSchema, requestKeySchema, extractNoteSchema, patientPatchSchema, patientValidationMessage, type Patient } from "@shared/schema";
import type { z } from "zod";
import type { NewPatient } from "../storage.js";
import { isModuleEnabled } from "../modules.js";
import { logPhiAccess } from "../audit.js";
import { appendAudit } from "../audit.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { requireCapability } from "../capabilities.js";
import { extractorForOrg, MockAIExtractor, OpenAIExtractor } from "../services/ai-intake.js";
import { broadcastAssignmentChange, broadcastRotationChange } from "../services/notifications.js";
import { AssignmentError, endRoutingForDischarge, undoDischarge } from "../services/assignments.js";
import { coveredBy, responsibilityFor, type Responsibility } from "../services/cover.js";
import { storage } from "../storage.js";

/**
 * Who may edit / remove a patient on the hospital-wide Patient board: the
 * oversight roles that see every patient (A.CON clinical #13-#15). The board's
 * routing status is DERIVED from the patient's assignments, so it is not
 * editable here — only room, issue and unit are.
 */
const BOARD_EDIT_ROLES = ["director", "er_director"] as const;

/** Name, date of birth and MRN leave the server only while patients.identity is on. */
export function withoutIdentity<T extends Partial<Patient>>(p: T): T {
  return { ...p, fullName: null, dateOfBirth: null, mrn: null };
}
/**
 * A patient as it leaves the server. The EHR id never does (it is resolved
 * only by the audited /api/patients/:id/ehr-link route); name, date of birth
 * and MRN do only while patients.identity is on.
 */
export function patientOut<T extends Partial<Patient>>(p: T, identityOn: boolean): T {
  const safe = { ...p, ehrId: null };
  return identityOn ? safe : withoutIdentity(safe);
}
/**
 * Whether another patient who is still here already has this MRN. Two live
 * records with one number would make the EHR feed update the wrong one.
 */
async function mrnTaken(orgId: number, mrn: string, exceptId: number | null): Promise<boolean> {
  const other = await storage().findPatientByMrn(orgId, mrn);
  return !!other && other.id !== exceptId && other.status !== "discharged";
}
const hasIdentity = (o: Record<string, unknown>) => PATIENT_IDENTITY_KEYS.some((k) => o[k] !== undefined);

/**
 * A new patient from a validated intake body, for POST /api/patients and the
 * one-call "create and route" (POST /api/admissions/send): the identity
 * module and MRN rules, then the row to insert — or the refusal to answer.
 */
export async function newPatientFromIntake(
  me: { id: number; organizationId: number },
  data: z.infer<typeof createPatientSchema>,
): Promise<{ ok: true; values: NewPatient } | { ok: false; status: number; body: Record<string, unknown> }> {
  if (hasIdentity(data) && !(await isModuleEnabled(me.organizationId, "patients.identity"))) {
    return { ok: false, status: 404, body: { error: "module_disabled", module: "patients.identity" } };
  }
  if (data.mrn && (await mrnTaken(me.organizationId, data.mrn, null))) {
    return { ok: false, status: 409, body: { error: "mrn_in_use", message: "Another patient who is still here already has that MRN." } };
  }
  return {
    ok: true,
    values: {
      fullName: data.fullName ?? null,
      dateOfBirth: data.dateOfBirth ?? null,
      mrn: data.mrn ?? null,
      organizationId: me.organizationId,
      initials: data.initials.toUpperCase(),
      roomNumber: data.roomNumber ?? null,
      issueSummary: data.issueSummary,
      specialty: data.specialty ?? null,
      department: data.department ?? null,
      acuity: data.acuity ?? null,
      status: "waiting",
      erDoctorId: me.id,
      assignedHospitalistId: null,
      consultOnly: data.consultOnly === true,
      // EHR id (MRN/CSN) is PHI: stored here, resolved only by the audited
      // /api/patients/:id/ehr-link route — never echoed into notifications.
      ehrId: data.ehrId ?? null,
    },
  };
}
/** Who may say a bed is ready: staff (the charge nurse) and the roles that run the board. */
const BED_ROLES = ["staff", "director", "er_director", "er_doctor"] as const;

export function registerPatientRoutes(app: Express) {
  app.post(
    "/api/patients/extract",
    requireAuth,
    requireRole("er_doctor", "er_director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = extractNoteSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      // Per-org switch: with OpenAI off for this org the note never leaves DocTurn.
      const extractor = await extractorForOrg(me.organizationId);
      const extracted = await extractor.extract(parsed.data.note);
      // Which engine produced these fields, so the intake screen labels them
      // honestly: "local" = DocTurn's built-in keyword rules (no AI; also the
      // OpenAI extractor's fallback when the vendor call fails), "openai" = the
      // org's OpenAI integration answered.
      const engine = extracted.engine
        ?? (extractor instanceof MockAIExtractor ? "local" : extractor instanceof OpenAIExtractor ? "openai" : "external");
      res.json({ ...extracted, engine });
    },
  );

  // ER intake — and a director's / ER director's manual admission from the
  // Patient board ("Add admission", routed with POST /api/assignments).
  app.post(
    "/api/patients",
    requireAuth,
    requireRole("er_doctor", "er_director", "director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      await logPhiAccess(req, "patients");
      const parsed = createPatientSchema.extend({ requestKey: requestKeySchema.optional() }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error", message: patientValidationMessage(parsed.error.issues) });
      // A resend of a send whose answer was lost: the same patient, not a second.
      const requestKey = parsed.data.requestKey;
      const earlier = requestKey ? await storage().findPatientByRequestKey(me.organizationId, requestKey) : undefined;
      if (earlier) {
        if (earlier.erDoctorId !== me.id) return res.status(409).json({ error: "conflict", message: "Reload and try again." });
        return res.status(200).json(patientOut(earlier, await isModuleEnabled(me.organizationId, "patients.identity")));
      }
      const built = await newPatientFromIntake(me, parsed.data);
      if (!built.ok) return res.status(built.status).json(built.body);
      const identityOn = await isModuleEnabled(me.organizationId, "patients.identity");
      if (!requestKey) return res.status(201).json(patientOut(await storage().createPatient(built.values), identityOn));
      try {
        res.status(201).json(patientOut(await storage().createPatient({ ...built.values, requestKey }), identityOn));
      } catch (err) {
        // Two copies of the same send racing: the other one made the patient.
        const twin = await storage().findPatientByRequestKey(me.organizationId, requestKey);
        if (!twin || twin.erDoctorId !== me.id) throw err;
        res.status(200).json(patientOut(twin, identityOn));
      }
    },
  );

  // The board's inline room / issue / unit edits (director, ER director).
  // Validated (no status — it is derived from routing), tenant-scoped (a
  // foreign or unknown id is 404), PHI-logged, audited with the FIELD NAMES
  // only (never the values), and announced so every open board re-reads.
  // The sending ER physician may also correct THEIR OWN patient's room,
  // complaint and ESI while the request is still waiting for an answer —
  // nothing else, and not once it is accepted.
  app.patch(
    "/api/patients/:id",
    requireAuth,
    requireRole(...BOARD_EDIT_ROLES, "er_doctor"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const parsed = patientPatchSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error", message: patientValidationMessage(parsed.error.issues) });
      const existing = await storage().getPatient(me.organizationId, id);
      if (!existing) return res.status(404).json({ error: "not_found" });
      if (me.role === "er_doctor") {
        if (existing.erDoctorId !== me.id) return res.status(403).json({ error: "not_your_patient" });
        const live = await storage().activeAssignmentForPatient(me.organizationId, id);
        if (!live || live.status !== "pending") {
          return res.status(409).json({ error: "not_pending", message: "You can change the details only while the request is waiting for an answer. Ask a director to change it now." });
        }
        const allowed = new Set(["roomNumber", "issueSummary", "acuity"]);
        if (Object.keys(parsed.data).some((k) => !allowed.has(k))) return res.status(403).json({ error: "forbidden" });
      }
      if (hasIdentity(parsed.data) && !(await isModuleEnabled(me.organizationId, "patients.identity"))) {
        return res.status(404).json({ error: "module_disabled", module: "patients.identity" });
      }
      if (parsed.data.mrn && (await mrnTaken(me.organizationId, parsed.data.mrn, id))) {
        return res.status(409).json({ error: "mrn_in_use" });
      }
      const patch = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
      const updated = await storage().updatePatient(me.organizationId, id, patch);
      await logPhiAccess(req, "patients", { resourceId: id, patientId: id });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "patient.update",
        resourceType: "patient",
        resourceId: id,
        details: { fields: Object.keys(patch) },
        riskLevel: "low",
      });
      broadcastAssignmentChange(me.organizationId);
      res.json(updated ? patientOut(updated, await isModuleEnabled(me.organizationId, "patients.identity")) : updated);
    },
  );

  // The board's "Remove admission": ONE patient and everything linked to it,
  // in one transaction (storage.deletePatient — the purge's own path).
  // Irreversible PHI deletion: PHI-logged and audited at high risk.
  app.delete(
    "/api/patients/:id",
    requireAuth,
    requireRole(...BOARD_EDIT_ROLES),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      if (!(await storage().getPatient(me.organizationId, id))) return res.status(404).json({ error: "not_found" });
      let removed;
      try {
        removed = await storage().deletePatient(me.organizationId, id);
      } catch (err) {
        console.error("[patients] delete failed", (err as Error)?.name ?? "error");
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "patient.delete_failed",
          resourceType: "patient",
          resourceId: id,
          details: {},
          riskLevel: "high",
        });
        return res.status(500).json({ error: "delete_failed" });
      }
      if (!removed) return res.status(404).json({ error: "not_found" });
      await logPhiAccess(req, "patients", { resourceId: id, patientId: id });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "patient.delete",
        resourceType: "patient",
        resourceId: id,
        details: { ...removed },
        riskLevel: "high",
      });
      broadcastAssignmentChange(me.organizationId);
      // An accepted patient's provider just lost one from their census.
      if (removed.assignments) broadcastRotationChange(me.organizationId);
      res.json({ removed });
    },
  );

  app.get("/api/patients", requireAuth, async (req, res) => {
    const me = currentUser(req);
    await logPhiAccess(req, "patients");
    const rows = await storage().listPatients(me.organizationId);
    const identityOn = await isModuleEnabled(me.organizationId, "patients.identity");
    res.json(rows.map((r) => patientOut(r, identityOn)));
  });

  // A bed is ready (or no longer is) for a patient, and on which unit. The
  // charge nurse's one action on an admission; everyone's board follows.
  app.post("/api/patients/:id/bed", requireAuth, requireRole(...BED_ROLES), async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    const b = (req.body ?? {}) as { ready?: unknown; unit?: unknown };
    const unit = typeof b.unit === "string" ? b.unit.trim() : "";
    const unitOk = b.unit === undefined || b.unit === null || typeof b.unit === "string";
    if (id === null || typeof b.ready !== "boolean" || !unitOk || unit.length > 30 || /[\u0000-\u001f\u007f-\u009f]/.test(unit)) {
      return res.status(id === null ? 404 : 400).json({ error: id === null ? "not_found" : "validation_error" });
    }
    const existing = await storage().getPatient(me.organizationId, id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    if (existing.status === "discharged") return res.status(409).json({ error: "patient_discharged" });
    const updated = await storage().updatePatient(me.organizationId, id, {
      // A unit belongs to a bed that is ready; "not ready" clears it.
      bedUnit: b.ready ? unit || existing.bedUnit : null,
      bedReadyAt: b.ready ? new Date() : null,
      bedReadyBy: b.ready ? me.id : null,
    });
    await logPhiAccess(req, "patients", { resourceId: id, patientId: id });
    await appendAudit({
      organizationId: me.organizationId, userId: me.id, action: b.ready ? "patient.bed_ready" : "patient.bed_not_ready",
      resourceType: "patient", resourceId: id, details: { unitSet: !!unit }, riskLevel: "low",
    });
    broadcastAssignmentChange(me.organizationId);
    res.json({ id, bedUnit: updated?.bedUnit ?? null, bedReadyAt: updated?.bedReadyAt ?? null });
  });

  // The patient has gone home (or elsewhere): off the boards and off their
  // provider's census, with the record kept until auto-clean. The provider
  // whose patient it is, the colleague covering them while they are off shift, or a director / ER director. Where the EHR feed is
  // connected the EHR's own discharge does the same thing.
  app.post("/api/patients/:id/discharge", requireAuth, requireRole("hospitalist", "director", "er_director"), requireCapability("patient.discharge"), async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const existing = await storage().getPatient(me.organizationId, id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    let standing: Responsibility | null = null;
    if (me.role === "hospitalist") {
      standing = await responsibilityFor(storage(), me.organizationId, me.id, existing);
      if (!standing) return res.status(403).json({ error: "not_your_patient" });
    }
    if (existing.status === "discharged") return res.status(409).json({ error: "already_discharged" });
    await storage().updatePatient(me.organizationId, id, { status: "discharged", dischargedAt: new Date() });
    const ended = await endRoutingForDischarge(storage(), me.organizationId, id);
    await logPhiAccess(req, "patients", { resourceId: id, patientId: id });
    await appendAudit({
      organizationId: me.organizationId, userId: me.id, action: "patient.discharge", resourceType: "patient",
      resourceId: id,
      // Done by the covering doctor: under their own name, and for whom.
      details: { routingEnded: ended, ...(standing?.as === "covering" ? { coveringForUserId: standing.coveringForUserId } : {}) },
      riskLevel: standing?.as === "covering" ? "medium" : "low",
    });
    broadcastAssignmentChange(me.organizationId);
    broadcastRotationChange(me.organizationId);
    res.json({ id, status: "discharged" });
  });

  // Discharged in the last 24 hours, for the people who could have done it:
  // a hospitalist sees their own (and those they are covering), a director or ER director sees everyone's.
  // This is where a mistaken discharge is found again to be undone.
  app.get("/api/discharged-patients", requireAuth, requireRole("hospitalist", "director", "er_director"), async (req, res) => {
    const me = currentUser(req);
    const profile = me.role === "hospitalist" ? await storage().getHospitalistByUser(me.organizationId, me.id) : null;
    const covered = me.role === "hospitalist" ? await coveredBy(storage(), me.organizationId, me.id) : null;
    const since = Date.now() - 24 * 3600_000;
    const identityOn = await isModuleEnabled(me.organizationId, "patients.identity");
    const rows = (await storage().listPatients(me.organizationId))
      .filter((p) => p.status === "discharged" && p.dischargedAt && new Date(p.dischargedAt).getTime() >= since)
      .filter((p) => me.role !== "hospitalist" || (p.assignedHospitalistId != null && (p.assignedHospitalistId === profile?.id || !!covered?.has(p.assignedHospitalistId))))
      .sort((a, b) => new Date(b.dischargedAt!).getTime() - new Date(a.dischargedAt!).getTime())
      .slice(0, 30)
      .map((p) => patientOut(p, identityOn))
      .map((p) => ({ id: p.id, initials: p.initials, roomNumber: p.roomNumber, dischargedAt: p.dischargedAt, fullName: p.fullName, dateOfBirth: p.dateOfBirth, mrn: p.mrn }));
    if (rows.length) await logPhiAccess(req, "patients");
    res.setHeader("Cache-Control", "no-store");
    res.json({ patients: rows });
  });

  app.post("/api/patients/:id/undo-discharge", requireAuth, requireRole("hospitalist", "director", "er_director"), requireCapability("patient.discharge"), async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const existing = await storage().getPatient(me.organizationId, id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    if (me.role === "hospitalist" && !(await responsibilityFor(storage(), me.organizationId, me.id, existing))) {
      return res.status(403).json({ error: "not_your_patient" });
    }
    try {
      const backAs = await undoDischarge(storage(), me.organizationId, id, me.id);
      await logPhiAccess(req, "patients", { resourceId: id, patientId: id });
      res.json({ id, status: backAs });
    } catch (err) {
      if (err instanceof AssignmentError) return res.status(err.code === "not_found" ? 404 : 409).json({ error: "not_discharged" });
      throw err;
    }
  });

  // Clear out old patients (and their assignments/consults). Default removes
  // anything older than 24h; { olderThanHours: 0 } clears ALL. Director / ER
  // director / developer only. The same call powers the daily auto-clean sweep.
  app.post(
    "/api/maintenance/purge",
    requireAuth,
    requireRole("director", "er_director", "developer"),
    requireCapability("patient.purge"),
    async (req, res) => {
      const me = currentUser(req);
      const hours = Number((req.body ?? {}).olderThanHours);
      const olderThanMs = Number.isFinite(hours) ? Math.max(0, hours) * 3600_000 : 24 * 3600_000;
      // The purge is a single transaction (storage.purgeOldPatients); a failure
      // rolls everything back and is answered, never left to hang the request.
      let result;
      try {
        result = await storage().purgeOldPatients(me.organizationId, olderThanMs);
      } catch (err) {
        console.error("[purge] failed", err);
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "maintenance.purge_failed",
          resourceType: "patient",
          resourceId: null,
          details: { olderThanHours: olderThanMs / 3600_000, error: String((err as Error)?.message ?? err).slice(0, 200) },
          riskLevel: "high",
        });
        return res.status(500).json({ error: "purge_failed" });
      }
      // Audit exactly what left the system, per table — not just a patient count.
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "maintenance.purge_patients",
        resourceType: "patient",
        resourceId: null,
        details: { removed: result.patients, ...result, olderThanHours: olderThanMs / 3600_000 },
        riskLevel: "medium",
      });
      broadcastAssignmentChange(me.organizationId);
      res.json({ removed: result.patients, ...result });
    },
  );
}
