import type { Express } from "express";
import { z } from "zod";
import { censusOverrideSchema, providerProfilePatchSchema, SHIFT_TYPE, MAX_DISPLAY_NAME_LENGTH, MAX_USERNAME_LENGTH, USERNAME_PATTERN } from "@shared/schema";
import { hashPassword, issueTemporaryPassword } from "../auth.js";
import { appendAudit } from "../audit.js";
import { checkSeatAvailability, seatRefusalBody } from "../billing/entitlements.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { requireCapability } from "../capabilities.js";
import { broadcastAssignmentChange, broadcastRotationChange } from "../services/notifications.js";
import { releasePendingForHospitalist } from "../services/assignments.js";
import { storage } from "../storage.js";

const createProviderSchema = z.object({
  username: z.string().trim().min(3).max(MAX_USERNAME_LENGTH).regex(USERNAME_PATTERN),
  // Accepted for backwards compatibility but IGNORED: the server mints a
  // one-time credential and returns it once (see the handler). A director can
  // never choose — let alone reuse the demo — password for someone else.
  password: z.string().optional(),
  displayName: z.string().trim().min(1).max(MAX_DISPLAY_NAME_LENGTH),
  specialty: z.string().trim().max(80).default("General"),
  patientCap: z.number().int().min(1).max(50).default(12),
  shiftType: z.enum(["day", "night", "swing"]).default("day"),
  // "consultant": a specialist physician who answers consults for a service
  // and is NEVER offered an admission. Stored as a hospitalist account (it
  // messages and answers consults like one) whose rotation profile is marked
  // consultantOnly, which routing refuses everywhere.
  role: z
    .enum(["hospitalist", "consultant", "er_doctor", "er_director", "director", "staff"])
    .default("hospitalist"),
  credential: z.enum(["MD", "DO", "NP", "PA", "RN"]).optional(),
  // Staff accounts: what the person does ("Charge nurse, ED", "CT technologist").
  jobTitle: z.string().trim().max(60).regex(/^[^\u0000-\u001f\u007f-\u009f]*$/).optional(),
  // Imported-from-schedule providers come in on-shift (drives on-call roster).
  working: z.boolean().optional(),
});

const workingStatusSchema = z.object({
  working: z.boolean().optional(),
  all: z.boolean().optional(),
});

const capacitySchema = z.object({ patientCap: z.number().int().min(1).max(50) });
const bulkWorkingSchema = z.object({ all: z.boolean() });
const rotationMembershipSchema = z.object({ inRotation: z.boolean() });
const shiftSchema = z.object({ shiftType: z.enum(SHIFT_TYPE) });

const rotationOrderSchema = z.object({
  order: z.array(z.number().int().positive()).min(1),
});

/**
 * Every write below changes who the next round-robin patient goes to, so each
 * successful one ends with broadcastRotationChange(org): every open session of
 * that org (and no other) re-reads GET /api/rotation/next, so a Director card
 * or an ER Quick hint never keeps naming the pre-change provider
 * (A.CON-SHO-29). Refused / cross-tenant writes announce nothing.
 */
export function registerProviderRoutes(app: Express) {
  app.get("/api/hospitalists", requireAuth, async (req, res) => {
    const me = currentUser(req);
    res.json(await storage().listHospitalists(me.organizationId));
  });

  // A Hospitalist Director opts in to also take patients: give their account a
  // (working) rotation profile if it doesn't have one. Idempotent.
  app.post(
    "/api/director/become-hospitalist",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      let h = await storage().getHospitalistByUser(me.organizationId, me.id);
      if (!h) {
        const existing = await storage().listHospitalists(me.organizationId);
        h = await storage().createHospitalist({
          organizationId: me.organizationId,
          userId: me.id,
          specialty: "Hospital Medicine",
          currentPatientCount: 0,
          patientCap: 12,
          rotationOrder: existing.length,
          working: true,
          shiftType: "day",
        });
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "director.become_hospitalist",
          resourceType: "hospitalist",
          resourceId: h.id,
          details: {},
          riskLevel: "low",
        });
        broadcastRotationChange(me.organizationId);
      }
      res.status(201).json({ hospitalistId: h.id });
    },
  );

  app.get("/api/hospitalists/working", requireAuth, async (req, res) => {
    const me = currentUser(req);
    res.json(await storage().listWorkingHospitalists(me.organizationId));
  });

  app.get("/api/physicians/directory", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const hospitalists = await storage().listHospitalists(me.organizationId);
    const users = await storage().listUsers(me.organizationId);
    const byId = new Map(users.map((u) => [u.id, u]));
    // HIPAA-safe directory fields only.
    res.json(
      hospitalists.map((h) => ({
        id: h.id,
        userId: h.userId,
        displayName: byId.get(h.userId)?.displayName ?? "Unknown",
        credential: byId.get(h.userId)?.credential ?? null,
        specialty: h.specialty,
        // A consultant answers consults and is never offered an admission:
        // admission pickers leave them out, consult pickers keep them.
        consultantOnly: !!h.consultantOnly,
        // A deactivated account is never on shift and is flagged, so pickers
        // can leave it out while names on past records still resolve.
        working: h.working && !byId.get(h.userId)?.disabledAt,
        shiftType: h.shiftType,
        active: !byId.get(h.userId)?.disabledAt,
      })),
    );
  });

  app.post(
    "/api/director/hospitalists",
    requireAuth,
    requireRole("director", "er_director", "developer"),
    requireCapability("staff.add"),
    async (req, res) => {
      const me = currentUser(req);

      // Security boundary: only the dedicated developer route may mint developer
      // (super-admin) accounts. Enforced server-side regardless of the UI.
      if (req.body?.role === "developer" && me.role !== "developer") {
        return res.status(403).json({ error: "forbidden" });
      }

      const parsed = createProviderSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const data = parsed.data;

      // er_director may only create ER physician and staff accounts.
      if (me.role === "er_director" && data.role !== "er_doctor" && data.role !== "staff") {
        return res.status(403).json({ error: "forbidden" });
      }

      const existing = await storage().getUserByUsername(
        me.organizationId,
        data.username,
      );
      if (existing) return res.status(409).json({ error: "username_taken" });

      // ── BILLING, one of the only two places it can refuse anything ───────
      // Creating a SEAT. A hospital with no contract on file — every hospital
      // until the operator puts it on one — is unlimited and unbilled, so this
      // is a no-op for them. A director past the contract's committed seats
      // (or on a contract whose past-due grace has run out, or an expired one)
      // is refused with a plain reason; the operator can still add the account
      // from the developer console, audited. Nothing else about this
      // organization changes: messaging, STAT, escalation and routing are
      // untouched. See docs/BILLING.md and
      // tests/billing-safety-invariant.test.ts.
      const seat = await checkSeatAvailability(
        storage(),
        me.organizationId,
        me.role === "developer" ? "operator" : "director",
      );
      if (!seat.allowed) {
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "billing.seat_refused",
          resourceType: "organization",
          resourceId: me.organizationId,
          details: {
            reason: seat.reason,
            seatsInUse: seat.seatsInUse,
            committedSeats: seat.committedSeats,
            role: data.role,
          },
          riskLevel: "medium",
        });
        return res.status(402).json(seatRefusalBody(seat));
      }

      // One-time credential: crypto-random, returned ONCE below for the director
      // to hand over out-of-band, and forced to change at first sign-in.
      const temporaryPassword = issueTemporaryPassword();
      const consultant = data.role === "consultant";
      const user = await storage().createUser({
        organizationId: me.organizationId,
        username: data.username,
        passwordHash: await hashPassword(temporaryPassword),
        role: data.role === "consultant" ? "hospitalist" : data.role,
        displayName: data.displayName,
        credential: data.credential ?? null,
        jobTitle: data.role === "staff" ? data.jobTitle || null : null,
        phone: null,
        twoFactorEnabled: false,
        mustChangePassword: true,
      });

      let hospitalist = null;
      if (data.role === "hospitalist" || consultant) {
        const existingProviders = await storage().listHospitalists(
          me.organizationId,
        );
        hospitalist = await storage().createHospitalist({
          organizationId: me.organizationId,
          userId: user.id,
          specialty: data.specialty,
          currentPatientCount: 0,
          patientCap: data.patientCap,
          rotationOrder: existingProviders.length,
          working: data.working ?? false,
          shiftType: data.shiftType,
          // Never in the admission rotation, whatever else is switched on.
          inRotation: !consultant,
          consultantOnly: consultant,
        });
      }

      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "provider.create",
        resourceType: "user",
        resourceId: user.id,
        details: { role: data.role },
        riskLevel: "low",
      });
      if (hospitalist) broadcastRotationChange(me.organizationId);
      res.status(201).json({ user: { id: user.id, username: user.username }, hospitalist, temporaryPassword });
    },
  );

  // Bulk on/off shift for the whole org ("All on shift" / "All off shift").
  // Its own id-less path: the numeric `:id` guard (server/params.ts) answers
  // `/api/hospitalists/0/...` with 404, so the old "id 0 + all" form below was
  // unreachable from the Director dashboard.
  async function bulkWorking(me: { id: number; organizationId: number }, working: boolean) {
    const wasWorking = working ? [] : (await storage().listHospitalists(me.organizationId)).filter((h) => h.working);
    await storage().bulkSetWorking(me.organizationId, working);
    // Everybody off shift: what was waiting on them is released now (to
    // whoever is still eligible, else back to the board for a director).
    for (const h of wasWorking) await releasePendingForHospitalist(storage(), me.organizationId, h.id, "off_shift", me.id);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "hospitalist.working_bulk",
      resourceType: "organization",
      resourceId: me.organizationId,
      details: { working },
      riskLevel: "medium",
    });
    broadcastAssignmentChange(me.organizationId);
    broadcastRotationChange(me.organizationId);
  }
  app.patch(
    "/api/hospitalists/working-status",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = bulkWorkingSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      await bulkWorking(me, parsed.data.all);
      res.json({ ok: true, bulk: true, working: parsed.data.all });
    },
  );

  app.patch(
    "/api/hospitalists/:id/working-status",
    requireAuth,
    async (req, res) => {
      const me = currentUser(req);
      const parsed = workingStatusSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });

      // Bulk form (director/developer only; kept for older callers).
      if (parsed.data.all !== undefined) {
        if (me.role !== "director" && me.role !== "developer") {
          return res.status(403).json({ error: "forbidden" });
        }
        await bulkWorking(me, parsed.data.all);
        return res.json({ ok: true, bulk: true, working: parsed.data.all });
      }

      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });

      // self or director.
      const isSelf = h.userId === me.id;
      if (!isSelf && me.role !== "director" && me.role !== "developer") {
        return res.status(403).json({ error: "forbidden" });
      }
      if (parsed.data.working === undefined) {
        return res.status(400).json({ error: "validation_error" });
      }
      // Already so: nothing changes, nothing to announce or audit.
      if (h.working === parsed.data.working) return res.json(h);
      // A deactivated account cannot go on shift: it cannot sign in to answer.
      if (parsed.data.working) {
        const owner = await storage().getUser(me.organizationId, h.userId);
        if (!owner || owner.disabledAt) return res.status(409).json({ error: "user_deactivated" });
      }
      const updated = await storage().updateHospitalist(me.organizationId, id, {
        working: parsed.data.working,
      });
      // On/off shift decides who round-robin can draw (A.CON comms-account
      // #1: the hospitalist's own Settings switch is this route), so every
      // change is on the trail — the provider's own or a director's.
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "hospitalist.working_status",
        resourceType: "hospitalist",
        resourceId: id,
        details: { working: parsed.data.working, self: isSelf, providerUserId: h.userId },
        riskLevel: "low",
      });
      // Off shift: requests still waiting on them go to the next eligible
      // provider now, not after the timeout in front of someone who is gone.
      // Released, not timed out — it never counts as "Unanswered" for them.
      const released = parsed.data.working
        ? { released: 0, rerouted: 0 }
        : await releasePendingForHospitalist(storage(), me.organizationId, id, "off_shift", me.id);
      broadcastRotationChange(me.organizationId);
      broadcastAssignmentChange(me.organizationId); // who is covering whom may have changed
      res.json({ ...updated, releasedRequests: released.released });
    },
  );

  // The Director's inline name / specialty edit on a provider row (A.CON
  // clinical #11). The name is the account's display name (users.display_name,
  // what every screen and thread shows); the specialty is the rotation
  // profile's, which the routing planner reads as the patient-specialty
  // preference — so a change re-announces the rotation. Director decision;
  // audited (names and specialties are staff data, not PHI); org-scoped.
  app.patch(
    "/api/hospitalists/:id/profile",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = providerProfilePatchSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });
      const u = await storage().getUser(me.organizationId, h.userId);
      if (!u) return res.status(404).json({ error: "not_found" });
      const changed: string[] = [];
      const from: Record<string, string> = {};
      const to: Record<string, string> = {};
      let user = u;
      let hospitalist = h;
      if (parsed.data.displayName !== undefined && parsed.data.displayName !== u.displayName) {
        user = (await storage().updateUser(u.id, { displayName: parsed.data.displayName })) ?? u;
        changed.push("displayName");
        from.displayName = u.displayName;
        to.displayName = parsed.data.displayName;
      }
      if (parsed.data.specialty !== undefined && parsed.data.specialty !== h.specialty) {
        hospitalist = (await storage().updateHospitalist(me.organizationId, id, { specialty: parsed.data.specialty })) ?? h;
        changed.push("specialty");
        from.specialty = h.specialty;
        to.specialty = parsed.data.specialty;
      }
      if (changed.length) {
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "hospitalist.profile_update",
          resourceType: "hospitalist",
          resourceId: id,
          details: { changed, from, to },
          riskLevel: "low",
        });
        broadcastRotationChange(me.organizationId);
      }
      res.json({ hospitalist, user: { id: user.id, displayName: user.displayName } });
    },
  );

  // The Director's "Rotation / Off" switch: take an on-shift provider out of
  // round-robin (or put them back) without touching their shift. Director
  // decision, so not self-service; audited; org-scoped.
  app.patch(
    "/api/hospitalists/:id/rotation",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = rotationMembershipSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });
      if (h.consultantOnly && parsed.data.inRotation) {
        return res.status(409).json({ error: "consultant", message: "A consultant is never in the admission rotation. Change them to a hospitalist in People first." });
      }
      const updated = await storage().updateHospitalist(me.organizationId, id, {
        inRotation: parsed.data.inRotation,
      });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "hospitalist.rotation_membership",
        resourceType: "hospitalist",
        resourceId: id,
        details: { inRotation: parsed.data.inRotation, from: h.inRotation },
        riskLevel: "low",
      });
      broadcastRotationChange(me.organizationId);
      res.json(updated);
    },
  );

  // The Director's shift selector (Day / Swing / Night). Only shifts in
  // org.roundRobinShiftTypes are routable, so this moves a provider into or
  // out of round-robin. A schedule sync (Amion) may set it again later.
  app.patch(
    "/api/hospitalists/:id/shift",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = shiftSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });
      const updated = await storage().updateHospitalist(me.organizationId, id, {
        shiftType: parsed.data.shiftType,
      });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "hospitalist.shift_change",
        resourceType: "hospitalist",
        resourceId: id,
        details: { from: h.shiftType, to: parsed.data.shiftType },
        riskLevel: "low",
      });
      broadcastRotationChange(me.organizationId);
      res.json(updated);
    },
  );

  // "Mass set daily census limit → Apply to all": every provider in the org.
  app.patch(
    "/api/physicians/capacity",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = capacitySchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const all = await storage().listHospitalists(me.organizationId);
      for (const h of all) {
        if (h.patientCap !== parsed.data.patientCap) {
          await storage().updateHospitalist(me.organizationId, h.id, { patientCap: parsed.data.patientCap });
        }
      }
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "hospitalist.cap_bulk",
        resourceType: "organization",
        resourceId: me.organizationId,
        details: { patientCap: parsed.data.patientCap, providers: all.length },
        riskLevel: "low",
      });
      broadcastRotationChange(me.organizationId);
      res.json({ ok: true, bulk: true, patientCap: parsed.data.patientCap });
    },
  );

  // One provider's cap. A director sets anyone's; a hospitalist may RAISE
  // their own (take more patients) but never lower it — lowering a cap takes
  // a doctor out of the rotation, which is the director's decision. Every
  // change is audited with the old and new value and who made it.
  app.patch("/api/physicians/:id/capacity", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const parsed = capacitySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const id = Number(req.params.id);
    const h = await storage().getHospitalist(me.organizationId, id);
    if (!h) return res.status(404).json({ error: "not_found" });
    const isSelf = h.userId === me.id;
    const isDirector = me.role === "director" || me.role === "developer";
    if (!isSelf && !isDirector) {
      return res.status(403).json({ error: "forbidden" });
    }
    if (!isDirector && parsed.data.patientCap < h.patientCap) {
      return res.status(403).json({ error: "cap_lower_director_only", message: "Only a director can lower your patient cap." });
    }
    if (parsed.data.patientCap === h.patientCap) return res.json(h);
    const updated = await storage().updateHospitalist(me.organizationId, id, {
      patientCap: parsed.data.patientCap,
    });
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "hospitalist.cap",
      resourceType: "hospitalist",
      resourceId: id,
      details: { from: h.patientCap, to: parsed.data.patientCap, self: isSelf },
      riskLevel: "low",
    });
    broadcastRotationChange(me.organizationId);
    res.json(updated);
  });

  // Consultant (specialist) or hospitalist: a director's switch for a person
  // already added. A consultant answers consults and is never offered an
  // admission; anything still waiting on them goes to the next hospitalist
  // now. Patients they already accepted stay with them until moved.
  app.patch(
    "/api/hospitalists/:id/consultant",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = z.object({ consultantOnly: z.boolean() }).safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });
      if (h.consultantOnly === parsed.data.consultantOnly) return res.json(h);
      const updated = await storage().updateHospitalist(me.organizationId, id, {
        consultantOnly: parsed.data.consultantOnly,
        inRotation: !parsed.data.consultantOnly,
      });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "hospitalist.consultant",
        resourceType: "hospitalist",
        resourceId: id,
        details: { consultantOnly: parsed.data.consultantOnly },
        riskLevel: "medium",
      });
      if (parsed.data.consultantOnly) await releasePendingForHospitalist(storage(), me.organizationId, id, "rerouted", me.id);
      broadcastRotationChange(me.organizationId);
      res.json(updated);
    },
  );

  app.patch(
    "/api/hospitalists/rotation-order",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = rotationOrderSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      // Only this org's providers are reordered (updateHospitalist is
      // org-scoped, so a foreign id is a no-op).
      let i = 0;
      for (const hid of parsed.data.order) {
        await storage().updateHospitalist(me.organizationId, hid, {
          rotationOrder: i++,
        });
      }
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "rotation.reorder",
        resourceType: "organization",
        resourceId: me.organizationId,
        details: { order: parsed.data.order },
        riskLevel: "low",
      });
      broadcastRotationChange(me.organizationId);
      res.json(await storage().listHospitalists(me.organizationId));
    },
  );

  app.delete(
    "/api/physicians/:id",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });
      if (await storage().hasPendingForHospitalist(me.organizationId, id)) {
        return res.status(409).json({ error: "has_pending_assignments" });
      }
      await storage().deleteHospitalist(me.organizationId, id);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "provider.delete",
        resourceType: "hospitalist",
        resourceId: id,
        details: {},
        riskLevel: "medium",
      });
      broadcastRotationChange(me.organizationId);
      res.status(204).end();
    },
  );

  // v2: director census override — an audited manual correction (not an
  // automatic path). Clamped to [0, patient_cap]; reason required.
  app.patch(
    "/api/hospitalists/:id/census",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = censusOverrideSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const id = Number(req.params.id);
      const h = await storage().getHospitalist(me.organizationId, id);
      if (!h) return res.status(404).json({ error: "not_found" });
      const clamped = Math.max(
        0,
        Math.min(parsed.data.currentPatientCount, h.patientCap),
      );
      const updated = await storage().updateHospitalist(me.organizationId, id, {
        currentPatientCount: clamped,
      });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "hospitalist.census_override",
        resourceType: "hospitalist",
        resourceId: id,
        details: {
          from: h.currentPatientCount,
          to: clamped,
          reason: parsed.data.reason,
        },
        riskLevel: "medium",
      });
      broadcastRotationChange(me.organizationId);
      res.json(updated);
    },
  );

  app.post(
    "/api/round-robin/reset",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const org = await storage().getOrganization(me.organizationId);
      await storage().updateOrganization(me.organizationId, {
        rotationIndex: 0,
      });
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "rotation.reset",
        resourceType: "organization",
        resourceId: me.organizationId,
        details: { fromIndex: org?.rotationIndex ?? null },
        riskLevel: "low",
      });
      // The sequential "Next up" just changed for everyone in the org.
      broadcastRotationChange(me.organizationId);
      res.json({ ok: true });
    },
  );
}
