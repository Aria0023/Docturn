import type { CriticalResult, Patient, User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { isModuleEnabled } from "../modules.js";
import { isOrgSuspended } from "../org-suspension.js";
import { patientCareTeam } from "../routes/oncall.js";
import type { DatabaseStorage } from "../storage.js";
import { deliveryFor } from "./consults.js";
import { resolveCovering } from "./escalation.js";
import { notificationDeps, pushInBackground } from "./notifications.js";

/**
 * Critical-results alert routing — the TigerConnect / PerfectServe "critical
 * value" loop, built on the existing escalation + expiry-sweep seams.
 *
 *   ingest   → a normalized, PHI-safe result event is matched to a patient by
 *              MRN and routed to that patient's responsible clinician (the
 *              accepted hospitalist, else the admitting ER physician, else
 *              anyone on the care team), redirected to a covering provider when
 *              that person is away, and NEVER dropped: with nobody resolvable
 *              it falls back to the directors.
 *   chase    → an unacknowledged critical result re-alerts the responsible
 *              clinician, then escalates to their covering provider and the
 *              directors, on a DURABLE timer (held in the database, so a
 *              restart never loses it; each step fires exactly once).
 *   acknowledge → the responsible clinician (or the covering provider it
 *              escalated to, or a director) acknowledges; the chase stops.
 *
 * No PHI leaves in a push, a realtime frame, a log line or an audit detail —
 * ids and coded fields (modality / criticality) only. The RESULT VALUE and any
 * note are PHI: the clinician opens the app to read them over TLS, which is an
 * audited PHI access (services/critical-results.ts has no such read — the route
 * does, with logPhiAccess).
 *
 * A real HL7v2/FHIR feed stays GATED behind credentials/BAA and is NOT shipped
 * here. The only ingress is the labeled SIMULATED injector (an authenticated
 * director/operator route) and the console stub below — exactly as the SMS and
 * telephony stubs are labeled "recorded, not delivered".
 */

export const CRITICAL_RESULTS_MODULE = "results.critical";
export const RESULT_REALERT_KEY = "resultRealertMin";
export const RESULT_ESCALATE_KEY = "resultEscalateMin";
export const RESULT_REALERT_DEFAULT_MIN = 5;
export const RESULT_ESCALATE_DEFAULT_MIN = 10;

type Storage = DatabaseStorage;
type Actor = Pick<User, "id" | "organizationId" | "role">;

export interface CriticalResultEvent {
  mrn?: string | null;
  initials?: string | null;
  modality: CriticalResult["modality"];
  criticality?: CriticalResult["criticality"];
  testName: string;
  testCode?: string | null;
  abnormalFlag?: string | null;
  value?: string | null;
  unit?: string | null;
  referenceRange?: string | null;
  note?: string | null;
  controlId?: string | null;
}

export interface ResultRouting {
  /** The clinician to alert, or null when it falls back to the directors. */
  userId: number | null;
  path: CriticalResult["routing"];
  coverForUserId: number | null;
  directorIds: number[];
}

export type IngestOutcome = "created" | "duplicate";
export interface IngestResult {
  outcome: IngestOutcome;
  result: CriticalResult;
  routing: ResultRouting;
}

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const fail = (status: number, error: string) => ({ ok: false as const, status, error });

// ── timings ─────────────────────────────────────────────────────────────────
/** The org's re-alert / escalate intervals (minutes), with defaults. */
export async function resultTimings(storage: Storage, orgId: number): Promise<{ realertMin: number; escalateMin: number }> {
  const [r, e] = await Promise.all([
    storage.getOrgSetting(orgId, RESULT_REALERT_KEY),
    storage.getOrgSetting(orgId, RESULT_ESCALATE_KEY),
  ]);
  const realertMin = typeof r === "number" && r >= 1 ? r : RESULT_REALERT_DEFAULT_MIN;
  const escalateMin = typeof e === "number" && e >= 1 ? e : RESULT_ESCALATE_DEFAULT_MIN;
  return { realertMin, escalateMin: Math.max(escalateMin, realertMin) };
}

// ── routing ─────────────────────────────────────────────────────────────────
async function directorsOf(storage: Storage, orgId: number): Promise<number[]> {
  const users = await storage.listUsers(orgId);
  return users
    .filter((u) => !u.disabledAt && (u.role === "director" || u.role === "er_director"))
    .map((u) => u.id);
}

/**
 * The single responsible clinician a critical result is routed to, decided on
 * the server: the accepted hospitalist, else the patient's assigned
 * hospitalist, else the admitting ER physician, else anyone on the care team —
 * redirected to a covering provider when that person is off shift / on DND
 * (the same deliveryFor seam the consult routing uses). With nobody resolvable
 * (or no patient at all) it falls back to the directors; a result is never
 * dropped silently.
 */
export async function resolveResultRouting(storage: Storage, orgId: number, patient: Patient | null): Promise<ResultRouting> {
  const directorIds = await directorsOf(storage, orgId);
  const fallback = (): ResultRouting => ({
    userId: null,
    path: directorIds.length ? "director_fallback" : "none",
    coverForUserId: null,
    directorIds,
  });
  if (!patient) return fallback();

  const users = await storage.listUsers(orgId);
  const activeId = (id: number | null | undefined): number | null => {
    if (id == null) return null;
    const u = users.find((x) => x.id === id);
    return u && !u.disabledAt ? u.id : null;
  };

  let primary: number | null = null;
  const forPatient = (await storage.listAssignments(orgId)).filter((a) => a.patientId === patient.id);
  const accepted = forPatient.find((a) => a.status === "accepted");
  if (accepted) {
    primary = activeId(accepted.acceptedByUserId);
    if (primary == null) {
      const h = await storage.getHospitalist(orgId, accepted.hospitalistId);
      primary = activeId(h?.userId);
    }
  }
  if (primary == null && patient.assignedHospitalistId) {
    const h = await storage.getHospitalist(orgId, patient.assignedHospitalistId);
    primary = activeId(h?.userId);
  }
  if (primary == null) primary = activeId(patient.erDoctorId);
  if (primary == null) {
    // Anyone with a treatment relationship (pending-assignment hospitalist,
    // accepted consultant, patient-thread member) — the same set the EHR
    // deep-link access check uses.
    for (const id of await patientCareTeam(storage, orgId, patient)) {
      const a = activeId(id);
      if (a != null) { primary = a; break; }
    }
  }
  if (primary == null) return fallback();

  // Off shift / DND with a named cover → the cover is the real target.
  const d = await deliveryFor(storage, orgId, primary, null);
  if (d.coverForUserId != null && d.userId !== primary) {
    return { userId: d.userId, path: "covering", coverForUserId: d.coverForUserId, directorIds };
  }
  return { userId: primary, path: "care_team", coverForUserId: null, directorIds };
}

// ── content-free alerting ─────────────────────────────────────────────────────
type Phase = "new" | "realert";
function frame(result: Pick<CriticalResult, "id" | "patientId" | "criticality" | "modality">, type: string, extra: Record<string, unknown> = {}) {
  // Ids + coded fields ONLY. Never the value, the test name or any note.
  return { type, resultId: result.id, patientId: result.patientId, criticality: result.criticality, modality: result.modality, ...extra };
}
function notify(userIds: Array<number | null | undefined>, message: Record<string, unknown>, pushTitle?: string) {
  const ids = [...new Set(userIds.filter((n): n is number => typeof n === "number"))];
  if (!ids.length) return;
  try {
    notificationDeps().ws.sendToUsers(ids, message);
  } catch (err) {
    console.error("[results] ws alert failed", (err as Error).message);
  }
  if (pushTitle) for (const id of ids) pushInBackground(id, { title: pushTitle }, "results");
}
function newTitle(c: CriticalResult["criticality"]): string {
  return c === "critical" ? "Critical result needs your acknowledgement" : "Significant result needs your acknowledgement";
}

/** Who the oversight board belongs to — alerted content-free so it re-reads. */
function announceBoard(directorIds: number[], result: Pick<CriticalResult, "id" | "patientId" | "criticality" | "modality">, except: number[] = []) {
  const ids = directorIds.filter((id) => !except.includes(id));
  if (ids.length) {
    try {
      notificationDeps().ws.sendToUsers(ids, frame(result, "CRITICAL_RESULTS_UPDATED"));
    } catch (err) {
      console.error("[results] board frame failed", (err as Error).message);
    }
  }
}

// ── ingest ──────────────────────────────────────────────────────────────────
function routingOf(r: CriticalResult): ResultRouting {
  return { userId: r.responsibleUserId, path: r.routing, coverForUserId: r.coverForUserId, directorIds: [] };
}

/**
 * The ONE path every ingress drives (the simulated injector today, a real
 * HL7v2/FHIR feed once one is connected). Idempotent on the feed's control id.
 */
export async function ingestCriticalResult(
  storage: Storage,
  orgId: number,
  event: CriticalResultEvent,
  opts: { source?: CriticalResult["source"] } = {},
): Promise<IngestResult> {
  const source = opts.source ?? "simulated";
  if (event.controlId) {
    const existing = await storage.findCriticalResultByControlId(orgId, event.controlId);
    if (existing) return { outcome: "duplicate", result: existing, routing: routingOf(existing) };
  }

  const mrn = event.mrn?.trim() || null;
  const patient = mrn ? (await storage.findPatientByMrn(orgId, mrn)) ?? null : null;
  const routing = await resolveResultRouting(storage, orgId, patient);
  const { realertMin, escalateMin } = await resultTimings(storage, orgId);
  const now = Date.now();

  let result: CriticalResult;
  try {
    result = await storage.createCriticalResult({
      organizationId: orgId,
      patientId: patient?.id ?? null,
      mrn,
      initials: patient?.initials ?? (event.initials?.trim() || null),
      modality: event.modality,
      criticality: event.criticality ?? "critical",
      testName: event.testName,
      testCode: event.testCode ?? null,
      abnormalFlag: event.abnormalFlag ?? null,
      value: event.value ?? null,
      unit: event.unit ?? null,
      referenceRange: event.referenceRange ?? null,
      note: event.note ?? null,
      status: "pending",
      responsibleUserId: routing.userId,
      routing: routing.path,
      coverForUserId: routing.coverForUserId,
      realertAt: new Date(now + realertMin * 60_000),
      escalateAt: new Date(now + escalateMin * 60_000),
      source,
      controlId: event.controlId ?? null,
    });
  } catch (err) {
    // A racing duplicate send (unique control id): return what the first made.
    if (event.controlId) {
      const existing = await storage.findCriticalResultByControlId(orgId, event.controlId);
      if (existing) return { outcome: "duplicate", result: existing, routing: routingOf(existing) };
    }
    throw err;
  }

  // Alert the responsible clinician, or every director on fallback. Content-free.
  const targets = routing.userId != null ? [routing.userId] : routing.directorIds;
  notify(targets, frame(result, "CRITICAL_RESULT_NEW"), newTitle(result.criticality));
  announceBoard(routing.directorIds, result, targets);

  await appendAudit({
    organizationId: orgId,
    userId: null,
    action: "result.critical_ingested",
    resourceType: "patient",
    resourceId: result.patientId,
    details: {
      resultId: result.id,
      patientMatched: result.patientId != null,
      routing: routing.path,
      responsibleUserId: routing.userId,
      directorsAlerted: routing.userId == null ? routing.directorIds.length : 0,
      criticality: result.criticality,
      modality: result.modality,
      source,
    },
    riskLevel: "medium",
  });
  return { outcome: "created", result, routing };
}

/**
 * The console stub: a labeled wrapper around the ingest path, so an operator
 * can drive a critical result from the server console without a live feed. It
 * logs one content-free line — "simulated — not a live feed" — exactly as the
 * SMS stub logs "recorded, not delivered".
 */
export async function injectSimulatedResult(storage: Storage, orgId: number, event: CriticalResultEvent): Promise<IngestResult> {
  const out = await ingestCriticalResult(storage, orgId, event, { source: "simulated" });
  console.log(
    `[results:sim] simulated — not a live feed (org=${orgId}, modality=${event.modality}, criticality=${event.criticality ?? "critical"}, outcome=${out.outcome})`,
  );
  return out;
}

// ── who may act on / read one ─────────────────────────────────────────────────
const OVERSIGHT = new Set<string>(["director", "er_director"]);

/** Who may acknowledge: the responsible clinician, the covering provider it
 * escalated to, or an oversight director. Platform operators never can. */
export function canActOnResult(result: CriticalResult, me: Actor): boolean {
  if (me.role === "developer") return false;
  if (OVERSIGHT.has(me.role)) return true;
  if (result.responsibleUserId != null && result.responsibleUserId === me.id) return true;
  if (result.escalatedToUserId != null && result.escalatedToUserId === me.id) return true;
  return false;
}

/** Who may READ the detail (the PHI value): the above, plus the patient's care team. */
export async function canReadResult(storage: Storage, result: CriticalResult, me: Actor): Promise<boolean> {
  if (canActOnResult(result, me)) return true;
  if (me.role === "developer") return false;
  if (result.patientId != null) {
    const patient = await storage.getPatient(me.organizationId, result.patientId);
    if (patient) {
      const team = await patientCareTeam(storage, me.organizationId, patient);
      if (team.has(me.id)) return true;
    }
  }
  return false;
}

// ── acknowledge ───────────────────────────────────────────────────────────────
export async function acknowledgeCriticalResult(storage: Storage, me: Actor, id: number): Promise<Result<CriticalResult>> {
  const before = await storage.getCriticalResult(me.organizationId, id);
  if (!before) return fail(404, "not_found");
  if (!canActOnResult(before, me)) return fail(403, "forbidden");
  if (before.status === "acknowledged") return { ok: true, value: before };

  const row = await storage.acknowledgeCriticalResultRow(me.organizationId, id, me.id, new Date());
  if (!row) {
    const latest = await storage.getCriticalResult(me.organizationId, id);
    return latest ? { ok: true, value: latest } : fail(404, "not_found");
  }

  const directorIds = await directorsOf(storage, me.organizationId);
  notify(
    [row.responsibleUserId, row.escalatedToUserId, ...directorIds].filter((n) => n !== me.id),
    frame(row, "CRITICAL_RESULT_ACK", { acknowledgedByUserId: me.id }),
  );
  await appendAudit({
    organizationId: me.organizationId,
    userId: me.id,
    action: "result.critical_ack",
    resourceType: "patient",
    resourceId: row.patientId,
    details: {
      resultId: row.id,
      criticality: row.criticality,
      modality: row.modality,
      byResponsible: before.responsibleUserId === me.id,
      byEscalatedTo: before.escalatedToUserId === me.id,
      byOversight: OVERSIGHT.has(me.role),
    },
    riskLevel: "medium",
  });
  return { ok: true, value: row };
}

// ── the chase (unacknowledged critical results) ───────────────────────────────
export interface CriticalResultSweepResult {
  realerted: number;
  escalated: number;
  /** Due rows left alone because their org has the module off (or is suspended). */
  skippedModuleOff: number;
}

export async function runCriticalResultSweep(storage: Storage, now: Date = new Date(), limit = 100): Promise<CriticalResultSweepResult> {
  let realerted = 0;
  let escalated = 0;
  let skippedModuleOff = 0;
  const nowMs = now.getTime();
  const rows = await storage.listCriticalResultsDue(now, limit);
  const enabledByOrg = new Map<number, boolean>();

  for (const row of rows) {
    try {
      let on = enabledByOrg.get(row.organizationId);
      if (on === undefined) {
        // A suspended org's chase pauses (nobody there can sign in to answer);
        // a module switched off skips every row — the switch the HTTP gate
        // cannot reach from a background timer, so it is checked here.
        on = !(await isOrgSuspended(row.organizationId)) && (await isModuleEnabled(row.organizationId, CRITICAL_RESULTS_MODULE));
        enabledByOrg.set(row.organizationId, on);
      }
      if (!on) { skippedModuleOff++; continue; }
      const orgId = row.organizationId;

      // Step 1 — re-alert the current target (claimed in the DB: fires once).
      if (row.realertedAt == null && row.realertAt != null && row.realertAt.getTime() <= nowMs) {
        const claimed = await storage.claimCriticalResultStep(orgId, row.id, "realert", now);
        if (claimed) {
          realerted++;
          const targets = row.responsibleUserId != null ? [row.responsibleUserId] : await directorsOf(storage, orgId);
          notify(targets, frame(row, "CRITICAL_RESULT_REALERT"),
            row.criticality === "critical" ? "Critical result still awaiting your acknowledgement" : "Significant result still awaiting acknowledgement");
          await appendAudit({
            organizationId: orgId, userId: null, action: "result.critical_realert", resourceType: "patient", resourceId: row.patientId,
            details: { resultId: row.id, responsibleUserId: row.responsibleUserId, criticality: row.criticality, modality: row.modality }, riskLevel: "low",
          });
        }
      }

      // Step 2 — escalate to the covering provider, then the directors.
      if (row.escalatedAt == null && row.escalateAt != null && row.escalateAt.getTime() <= nowMs) {
        const claimed = await storage.claimCriticalResultStep(orgId, row.id, "escalate", now);
        if (claimed) {
          escalated++;
          const directorIds = await directorsOf(storage, orgId);
          let escalatedTo: number | null = null;
          if (row.responsibleUserId != null) {
            const cover = await resolveCovering(storage, orgId, row.responsibleUserId);
            if (cover != null) escalatedTo = cover;
          }
          if (escalatedTo != null) {
            await storage.setCriticalResultEscalatedTo(orgId, row.id, escalatedTo);
            notify([escalatedTo], frame(row, "CRITICAL_RESULT_ESCALATED", { escalatedToUserId: escalatedTo, forUserId: row.responsibleUserId }), "Escalated critical result needs attention");
          }
          // The directors ALWAYS hear about an unacknowledged critical result —
          // whether or not anybody was covering (never dropped).
          const tellDirectors = directorIds.filter((id) => id !== escalatedTo);
          notify(tellDirectors, frame(row, "CRITICAL_RESULT_ESCALATED", { escalatedToUserId: escalatedTo, forUserId: row.responsibleUserId }), "A critical result has gone unacknowledged");
          await appendAudit({
            organizationId: orgId, userId: null, action: "result.critical_escalated", resourceType: "patient", resourceId: row.patientId,
            details: {
              resultId: row.id,
              responsibleUserId: row.responsibleUserId,
              escalatedToUserId: escalatedTo,
              directorsAlerted: tellDirectors.length,
              criticality: row.criticality,
              modality: row.modality,
            },
            riskLevel: "high",
          });
        }
      }
    } catch (err) {
      // One failing row never stops the rest.
      console.error(`[results] chase of result ${row.id} failed; continuing`, (err as Error).message);
    }
  }
  return { realerted, escalated, skippedModuleOff };
}
