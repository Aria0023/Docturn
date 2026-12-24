import type { Express } from "express";
import type { CriticalResult } from "@shared/schema";
import { criticalResultEventSchema } from "@shared/schema";
import { appendAudit, logPhiAccess } from "../audit.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { storage } from "../storage.js";
import {
  acknowledgeCriticalResult,
  canReadResult,
  injectSimulatedResult,
} from "../services/critical-results.js";

/**
 * Critical-results alert routing (module results.critical, default off; the
 * central gate in server/modules.ts answers 404 for the whole surface when the
 * org has it switched off).
 *
 *   POST /api/results/critical/simulate   director/developer — the LABELED
 *       simulated injector. Clearly marked "simulated — not a live feed".
 *       A real HL7v2/FHIR feed is connected per deployment behind credentials
 *       and a BAA; it is NOT shipped here.
 *   GET  /api/results/critical/inbox      the signed-in clinician's outstanding
 *       critical results they must acknowledge (coded fields + initials only).
 *   GET  /api/results/critical/board      oversight (director/ER director):
 *       every outstanding critical result and who has / has not acknowledged.
 *   GET  /api/results/critical/:id        the detail — the result VALUE (PHI),
 *       read over TLS and logged as a PHI access.
 *   POST /api/results/critical/:id/ack    acknowledge; stops the chase.
 */
const OVERSIGHT = new Set<string>(["director", "er_director"]);

export function registerResultsRoutes(app: Express) {
  // ── the labeled simulated injector ──
  app.post(
    "/api/results/critical/simulate",
    requireAuth,
    requireRole("director", "er_director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = criticalResultEventSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const out = await injectSimulatedResult(storage(), me.organizationId, parsed.data);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "result.critical_simulated",
        resourceType: "patient",
        resourceId: out.result.patientId,
        details: {
          resultId: out.result.id,
          outcome: out.outcome,
          routing: out.result.routing,
          criticality: out.result.criticality,
          modality: out.result.modality,
        },
        riskLevel: "medium",
      });
      // The caller is told it was simulated — never that a live feed delivered it.
      res.status(201).json({
        simulated: true,
        note: "simulated — not a live feed",
        outcome: out.outcome,
        result: publicSummary(out.result),
      });
    },
  );

  // ── the clinician's must-acknowledge list ──
  app.get("/api/results/critical/inbox", requireAuth, async (req, res) => {
    const me = currentUser(req);
    if (me.role === "developer") return res.json({ results: [] });
    const rows = await storage().listCriticalResultsSummary(me.organizationId, ["pending"]);
    const oversight = OVERSIGHT.has(me.role);
    const mine = rows.filter(
      (r) =>
        r.responsibleUserId === me.id ||
        r.escalatedToUserId === me.id ||
        (r.responsibleUserId == null && oversight),
    );
    res.json({ results: mine });
  });

  // ── oversight board ──
  app.get("/api/results/critical/board", requireAuth, requireRole("director", "er_director"), async (req, res) => {
    const me = currentUser(req);
    const rows = await storage().listCriticalResultsSummary(me.organizationId, ["pending", "acknowledged"]);
    res.json({
      outstanding: rows.filter((r) => r.status === "pending"),
      acknowledged: rows.filter((r) => r.status === "acknowledged"),
    });
  });

  // ── the detail read (PHI: the value) ──
  app.get("/api/results/critical/:id", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id == null) return res.status(400).json({ error: "validation_error" });
    // Platform operators never read tenant PHI (same rule as the patient board).
    if (me.role === "developer") return res.status(403).json({ error: "forbidden" });
    const result = await storage().getCriticalResult(me.organizationId, id);
    if (!result) return res.status(404).json({ error: "not_found" });
    if (!(await canReadResult(storage(), result, me))) return res.status(403).json({ error: "forbidden" });

    // §164.528 accounting: who opened which critical result (and its patient).
    await logPhiAccess(req, "critical-result", { resourceId: id, patientId: result.patientId });
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "result.critical_read",
      resourceType: "patient",
      resourceId: result.patientId,
      details: { resultId: id, criticality: result.criticality, modality: result.modality, role: me.role },
      riskLevel: "medium",
    });
    res.json(detailView(result));
  });

  // ── acknowledge ──
  app.post("/api/results/critical/:id/ack", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id == null) return res.status(400).json({ error: "validation_error" });
    const out = await acknowledgeCriticalResult(storage(), me, id);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    res.json(publicSummary(out.value));
  });
}

/** The coded fields safe to echo on write (no value/note). */
function publicSummary(r: CriticalResult) {
  return {
    id: r.id,
    patientId: r.patientId,
    initials: r.initials,
    modality: r.modality,
    criticality: r.criticality,
    testName: r.testName,
    abnormalFlag: r.abnormalFlag,
    status: r.status,
    routing: r.routing,
    responsibleUserId: r.responsibleUserId,
    escalatedToUserId: r.escalatedToUserId,
    acknowledgedByUserId: r.acknowledgedByUserId,
    acknowledgedAt: r.acknowledgedAt,
    source: r.source,
    createdAt: r.createdAt,
  };
}

/** The full detail, incl. the PHI value — returned ONLY by the audited read. */
function detailView(r: CriticalResult) {
  return {
    ...publicSummary(r),
    mrn: r.mrn,
    testCode: r.testCode,
    value: r.value,
    unit: r.unit,
    referenceRange: r.referenceRange,
    note: r.note,
    realertedAt: r.realertedAt,
    escalatedAt: r.escalatedAt,
    coverForUserId: r.coverForUserId,
  };
}
