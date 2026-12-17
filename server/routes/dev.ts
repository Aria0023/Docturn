import { isIanaTimeZone } from "@shared/schema";
import type { Express } from "express";
import { z } from "zod";
import {
  devCreateUserSchema,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_USERNAME_LENGTH,
  SHIFT_TYPE,
  toSafeUser,
  USERNAME_PATTERN,
  type User,
} from "@shared/schema";
import {
  auditRevokedImpersonation,
  bearerCredentialOf,
  beginImpersonation,
  clearImpersonation,
  hashPassword,
  isPlatformOrg,
  isUniqueViolation,
  issueTemporaryPassword,
  mfaEnrollmentRequired,
  resolveImpersonator,
  restampSession,
  revokeAllSessions,
  setOrganizationSuspended,
} from "../auth.js";
import { isOrgSuspended, permitSuspendedOrgEntry } from "../org-suspension.js";
import { normalizeUsername } from "../usernames.js";
import { loggableError } from "../log-safe.js";
import { appendAudit } from "../audit.js";
import { checkOrgCreationAllowed, checkSeatAvailability } from "../billing/entitlements.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { operatorRoleOf } from "@shared/operator-roles";
import { refusedBody } from "../operator-gate.js";
import { activeOwnerCount } from "./owner-console.js";
import { externalExtractorActive, getExtractor } from "../services/ai-intake.js";
import { codeFromName, lookupHospitals, timeZoneForState } from "../services/hospital-lookup.js";
import { parseId } from "../params.js";
import { broadcastRotationChange } from "../services/notifications.js";
import {
  apiLatencySummary,
  assessHealth,
  PROCESS_STARTED_AT,
  type PoolStats,
} from "../services/request-metrics.js";
import { getDb, getHandle, lastDbRecovery } from "../db.js";
import { liveHubBus, liveSocketStats } from "../ws/index.js";
import { ssoRequiredForOrg } from "./sso.js";
import { storage } from "../storage.js";
import { setModule } from "../modules.js";
import { MFA_REQUIRED_MODULE } from "../auth.js";
import { isRealPhiMode } from "../phi-preflight.js";
import { sql } from "drizzle-orm";
import { INSTANCE_ID } from "../instance.js";
import { getRateLimitState, getSessionStoreState } from "../config.js";
import { getBus } from "../services/bus.js";
import { JOB_NAMES, jobHealth, leasedTimers } from "../services/job-leases.js";
import { isShuttingDown } from "../shutdown.js";

/**
 * The answer to a session swap (impersonate / manage-org / stop): the new
 * identity's safe user body plus the gate flag GET /api/user would report, so
 * the client routes the swapped session correctly at once — a privileged
 * account in an org that requires MFA and has not enrolled is held at
 * enrolment (`mustChangePassword` is already in the safe body). Live state,
 * never the session.
 */
async function swappedUserBody(u: User) {
  return (await mfaEnrollmentRequired(u)) ? { ...toSafeUser(u), mfaEnrollmentRequired: true } : toSafeUser(u);
}

/**
 * Developer console: cross-tenant administration. The developer role bypasses
 * org-scoping deliberately; EVERY cross-tenant action is audited before/with it
 * — READS included. A read of ONE tenant is filed in that tenant's trail (so
 * its director can see the platform looked); a cross-tenant list is filed in
 * the developer's own (platform) org, never with organization_id NULL, where no
 * view, archive or compliance count could ever show it. Audit details carry
 * ids and counts only. Developer reads served OUTSIDE this file follow the same
 * rule: GET /api/dev/modules/:orgId (routes/modules.ts), a developer's
 * GET /api/accounts (routes/accounts.ts, every tenant's workforce) and a
 * developer's GET /api/amion/status served from another org's feed — with no
 * feed of their own, the env AMION_ORG_CODE org's (routes/amion.ts, that
 * tenant's provider schedule → dev.amion_status_read in that org).
 * POST /api/amion/sync-now answers with the same snapshot; its amion.sync row
 * is filed in that org naming the developer.
 */
/**
 * E2.1 break-glass: the operator entered a tenant whose own staff cannot use
 * a password ("SSO required"). Nothing changes about the portal — this only
 * files the fact, at HIGH risk, in that tenant's trail.
 */
async function auditSsoBreakGlass(orgId: number, developerId: number, details: Record<string, unknown>) {
  if (!(await ssoRequiredForOrg(orgId))) return;
  await appendAudit({
    organizationId: orgId,
    userId: developerId,
    action: "auth.sso_break_glass",
    resourceType: "organization",
    resourceId: orgId,
    details,
    riskLevel: "high",
  });
}

/* ── organization details: ONE set of rules for create and edit ──────────────
 * name 1–160 characters; code 2–8 of A–Z / 0–9 (what codeFromName produces and
 * what people type at sign-in); a real IANA time zone; city / state short free
 * text. Control characters are refused everywhere.
 */
const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f]*$/;
export const ORG_CODE_RE = /^[A-Z0-9]{2,8}$/;

// One rule for a real IANA time zone, shared with a director's own change
// (PATCH /api/org/config — shared/schema.ts).
export { isIanaTimeZone } from "@shared/schema";

const orgName = z.string().trim().min(1).max(160).regex(NO_CONTROL);
const orgCode = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().regex(ORG_CODE_RE));
const orgTimezone = z.string().trim().refine(isIanaTimeZone);
const orgPlace = z.string().trim().max(80).regex(NO_CONTROL);
const rotationFields = {
  // The same 1–120 whole minutes a director's PATCH /api/org/config accepts.
  assignmentTimeoutMin: z.number().int().min(1).max(120).optional(),
  roundRobinShiftTypes: z.array(z.enum(SHIFT_TYPE)).max(SHIFT_TYPE.length).optional(),
  rotationMode: z.enum(["sequential", "lowest_census"]).optional(),
};

const orgPatchSchema = z.object({
  name: orgName.optional(),
  code: orgCode.optional(),
  timezone: orgTimezone.optional(),
  // "" clears the value.
  city: orgPlace.nullable().optional(),
  state: orgPlace.nullable().optional(),
  ...rotationFields,
});

const orgCreateSchema = z.object({
  name: orgName,
  code: orgCode.optional(),
  timezone: orgTimezone.optional(),
  city: orgPlace.nullable().optional(),
  state: orgPlace.nullable().optional(),
  ...rotationFields,
  // The tenant's first account, created WITH it (one transaction): a
  // director, who then adds everybody else.
  director: z
    .object({
      displayName: z.string().trim().min(1).max(MAX_DISPLAY_NAME_LENGTH).regex(NO_CONTROL),
      username: z.string().trim().min(3).max(MAX_USERNAME_LENGTH).regex(USERNAME_PATTERN),
    })
    .optional(),
});

const suspendSchema = z.object({
  // The operator's own note (shown on the Organizations list and filed in the
  // trail). Free text about the ORGANIZATION — never about a patient.
  reason: z.string().trim().max(200).regex(NO_CONTROL).optional(),
});

/**
 * Why an operator opens a person's screens (read-only view-as): a short note
 * about the support case, filed in that hospital's audit trail. Never patient
 * details — the console says so where it is typed.
 */
const viewAsReasonSchema = z.string().trim().min(4).max(200).regex(NO_CONTROL);
const REASON_MESSAGE = "Type a short reason (for example the support request you are helping with). It is recorded in the hospital's audit trail.";

/** Does the hospital hold any patient or message? (Then deletion is scheduled, never immediate.) */
async function hasClinicalRecords(orgId: number): Promise<boolean> {
  const r = (await getDb().execute(
    sql`select (exists(select 1 from patients where organization_id = ${orgId}) or exists(select 1 from messages where organization_id = ${orgId})) as has`,
  )) as unknown as { rows: Array<{ has: boolean }> };
  return !!r.rows?.[0]?.has;
}

/** The confirmation a tenant delete must carry: the organization's own name, typed. */
function confirmNameMatches(given: unknown, name: string): boolean {
  return typeof given === "string" && given.trim().toLowerCase() === name.trim().toLowerCase();
}

export function registerDevRoutes(app: Express) {
  // Platform → Security → "Sign out all": the operator's incident-response
  // switch. Every session on every tenant issued before now stops resolving
  // (server/auth.ts revokeAllSessions — HTTP on its next request, live sockets
  // and demo tokens at once); the operator's own session is re-issued and
  // stays. Audited high in the platform org.
  app.post(
    "/api/dev/sessions/revoke-all",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const bearer = bearerCredentialOf(res);
      const at = await revokeAllSessions({
        byUserId: me.id,
        keepSessionId: bearer ? bearer.connectionId : req.sessionID,
      });
      const fresh = (await storage().getUserById(me.id)) ?? me;
      if (bearer) bearer.restamp(fresh);
      else await restampSession(req, fresh);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.sessions_revoke_all",
        resourceType: "session",
        resourceId: null,
        details: { at },
        riskLevel: "high",
      });
      res.json({ ok: true, at });
    },
  );

  // Web-powered hospital autocomplete: "Cedars Sinai" -> official name + city +
  // state + timezone + a suggested code (NPI registry, curated fallback).
  app.get(
    "/api/dev/org-lookup",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const q = String(req.query.q ?? "");
      res.json(await lookupHospitals(q));
    },
  );

  // The six-year compliance archive (§164.316(b)(2)(i)): audit / PHI-access /
  // security rows preserved from tenants that have since been deleted. Read-only
  // and developer-only; carries ids, actions and actor identity — never PHI.
  app.get(
    "/api/dev/compliance-archive",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const raw = req.query.orgId;
      const orgId = raw != null && raw !== "" ? parseId(raw) : undefined;
      if (orgId === null) {
        return res.status(400).json({ error: "validation_error" });
      }
      // Audited BEFORE the read. The archived org usually no longer exists, so
      // the row cannot be filed under it (FK); it goes in the operator's org
      // with the target id in details.
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.archive_read",
        resourceType: "organization",
        resourceId: orgId ?? null,
        details: { orgId: orgId ?? null },
        riskLevel: "low",
      });
      res.json(await storage().listRetainedComplianceRecords(orgId));
    },
  );

  app.get(
    "/api/dev/organizations",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.orgs_list",
        resourceType: "organization",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      const orgs = await storage().listOrganizations();
      // Assignments CREATED in the last 24 h (the dashboard's
      // "Assignments / 24h" tile sums these) — counted, never assumed.
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const withCounts = await Promise.all(
        orgs.map(async (o) => ({
          ...o,
          userCount: await storage().countOrgUsers(o.id),
          assignments24h: await storage().countAssignmentsSince(o.id, since),
        })),
      );
      res.json(withCounts);
    },
  );

  app.post(
    "/api/dev/organizations",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = orgCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: "validation_error", field: String(parsed.error.issues[0]?.path[0] ?? "") });
      }
      const b = parsed.data;
      // ── BILLING: the SECOND and last place billing can refuse anything ───
      // Creating an ORGANIZATION (docs/BILLING.md). Only the platform operator
      // can, and the operator is not billed, so nothing is refused here today;
      // the check is defence in depth behind requireRole("developer") and the
      // one designated seam if a contract ever caps how many hospitals a
      // customer may create. A new organization starts with NO CONTRACT —
      // unlimited and unbilled — until the operator puts it on a plan.
      const orgDecision = checkOrgCreationAllowed(me, await storage().getOrganization(me.organizationId) ?? null);
      if (!orgDecision.allowed) {
        return res.status(403).json({ error: orgDecision.reason, message: orgDecision.message });
      }
      const code = b.code ?? codeFromName(b.name).toUpperCase();
      // A name that yields no usable code ("A") needs one typed.
      if (!ORG_CODE_RE.test(code)) return res.status(400).json({ error: "validation_error", field: "code" });
      const existing = await storage().getOrganizationByCode(code);
      if (existing) return res.status(409).json({ error: "code_taken" });
      const fields = {
        name: b.name,
        code,
        city: b.city || null,
        state: b.state || null,
        // The hospital's own time zone: as chosen, else its state's, never UTC.
        timezone: b.timezone ?? timeZoneForState(b.state) ?? "America/New_York",
        assignmentTimeoutMin: b.assignmentTimeoutMin ?? 15,
        roundRobinShiftTypes: b.roundRobinShiftTypes ?? ["day", "night"],
        rotationMode: b.rotationMode ?? ("lowest_census" as const),
        rotationIndex: 0,
      };
      // With a first director: organization AND account in one transaction,
      // so a refused account never leaves an organization nobody can enter.
      // The one-time password is returned ONCE, here, and never stored clear.
      let org;
      let director: User | null = null;
      let temporaryPassword: string | null = null;
      if (b.director) {
        temporaryPassword = issueTemporaryPassword();
        const made = await storage().createOrganizationWithFirstUser(fields, {
          username: normalizeUsername(b.director.username),
          passwordHash: await hashPassword(temporaryPassword),
          role: "director",
          displayName: b.director.displayName,
        });
        org = made.organization;
        director = made.user;
      } else {
        org = await storage().createOrganization(fields);
      }
      // Secure by default (finding 44): on a real-patient instance a new
      // hospital starts with two-step sign-in REQUIRED for its directors and
      // ER directors (the "privileged" scope — the default scope). Synthetic
      // instances are unchanged. The operator can still switch it off.
      const mfaByDefault = isRealPhiMode();
      if (mfaByDefault) await setModule(org.id, MFA_REQUIRED_MODULE, true, me.id);
      await appendAudit({
        organizationId: org.id,
        userId: me.id,
        action: "dev.org_create",
        resourceType: "organization",
        resourceId: org.id,
        details: { code: org.code, name: org.name, ...(director ? { firstDirectorId: director.id } : {}), ...(mfaByDefault ? { mfaRequired: true } : {}) },
        riskLevel: "medium",
      });
      if (director) {
        await appendAudit({
          organizationId: org.id,
          userId: me.id,
          action: "dev.user_create",
          resourceType: "user",
          resourceId: director.id,
          details: { role: "director", via: "org_create" },
          riskLevel: "medium",
        });
      }
      res.status(201).json(
        director ? { ...org, director: { ...toSafeUser(director), temporaryPassword } } : org,
      );
    },
  );

  app.delete(
    "/api/dev/organizations/:id",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      // The app-wide :id guard (server/params.ts) already answered 404 for a
      // malformed id; re-checked here so the handler is safe on its own.
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const org = await storage().getOrganization(id);
      if (!org) return res.status(404).json({ error: "not_found" });
      // Never let a developer delete the org their own account lives in — it
      // would destroy the session they're acting with.
      if (id === me.organizationId) {
        return res.status(409).json({ error: "cannot_delete_own_org" });
      }
      // `force` (Danger Zone, type-to-confirm) cascades users + all tenant data.
      // Without it, deleting a non-empty org is refused.
      const force = req.query.force === "true" || req.body?.force === true;
      // Type-to-confirm is the SERVER's rule, not only the dialog's: the
      // request must carry the organization's own name (case-insensitive),
      // in the body or the query string. Nothing is deleted without it.
      const confirmName = req.body?.confirmName ?? req.query.confirmName;
      if (!confirmNameMatches(confirmName, org.name)) {
        return res.status(400).json({
          error: confirmName == null || confirmName === "" ? "confirm_name_required" : "confirm_name_mismatch",
        });
      }
      const userCount = await storage().countOrgUsers(id);
      // A hospital with clinical records is never erased in one step: the
      // console offers the hand-back export and schedules the deletion with a
      // grace period (routes/owner-console.ts, services/hospital-deletion.ts).
      // This immediate path is only for a hospital holding no patients and no
      // messages — one created by mistake — or one whose grace period is over.
      const graceOver = !!org.deletionDueAt && new Date(org.deletionDueAt).getTime() <= Date.now();
      if (!graceOver && (await hasClinicalRecords(id))) {
        return res.status(409).json({
          error: "schedule_deletion_instead",
          message: "This hospital has patients or messages. Download its data, then schedule the deletion (7-day grace period).",
        });
      }
      if (userCount > 0 && !force) {
        return res
          .status(409)
          .json({ error: "org_not_empty", users: userCount });
      }
      // Financial records are not erased with a click: while the tenant has
      // an ISSUED or PAID invoice it cannot be deleted, forced or not. (A
      // draft or a voided invoice does not hold it; suspend the tenant
      // instead to take it off the platform and keep its books.)
      const finalInvoices = await storage().countFinalInvoices(id);
      if (finalInvoices > 0) {
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "dev.org_delete_failed",
          resourceType: "organization",
          resourceId: id,
          details: { code: org.code, reason: "org_has_invoices", invoices: finalInvoices },
          riskLevel: "high",
        });
        return res.status(409).json({ error: "org_has_invoices", invoices: finalInvoices });
      }
      try {
        // One transaction (storage.deleteOrganization): a failure here means
        // NOTHING was deleted and the tenant is exactly as it was.
        await storage().deleteOrganization(id);
      } catch (err) {
        console.error("[dev] org delete failed", err);
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "dev.org_delete_failed",
          resourceType: "organization",
          resourceId: id,
          details: { code: org.code, users: userCount },
          riskLevel: "high",
        });
        return res.status(409).json({ error: "org_has_linked_records" });
      }
      // The tenant is gone, so the deletion is recorded where it CAN be read:
      // (1) in the operator's own (platform) org trail — never organization_id
      // NULL, which no view, count or archive would ever surface — and (2) as a
      // retained record under the deleted tenant's id, alongside the six-year
      // archive of everything else that happened in it.
      const stored = await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.org_delete",
        resourceType: "organization",
        resourceId: id,
        details: { code: org.code, deletedOrganizationId: id, users: userCount, force },
        riskLevel: "high",
      });
      try {
        await storage().appendRetainedComplianceRecord({
          sourceTable: "audit_logs",
          sourceId: stored?.id ?? 0,
          organizationId: id,
          organizationCode: org.code,
          organizationName: org.name,
          userId: me.id,
          userUsername: me.username,
          userDisplayName: me.displayName,
          action: "dev.org_delete",
          resourceType: "organization",
          resourceId: id,
          patientId: null,
          method: null,
          ip: null,
          details: { code: org.code, users: userCount, force, operatorOrganizationId: me.organizationId },
          riskLevel: "high",
          occurredAt: stored?.createdAt ?? new Date(),
          archivedReason: "organization_deleted",
        });
      } catch (err) {
        console.error("[dev] failed to retain org delete record", err);
      }
      res.status(204).end();
    },
  );

  // Edit / rename a tenant.
  app.patch(
    "/api/dev/organizations/:id",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const org = await storage().getOrganization(id);
      if (!org) return res.status(404).json({ error: "not_found" });
      const parsed = orgPatchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: "validation_error", field: String(parsed.error.issues[0]?.path[0] ?? "") });
      }
      const b = parsed.data;
      const patch: Partial<typeof org> = {};
      if (b.name !== undefined) patch.name = b.name;
      if (b.code !== undefined) patch.code = b.code;
      if (b.timezone !== undefined) patch.timezone = b.timezone;
      if (b.city !== undefined) patch.city = b.city || null;
      if (b.state !== undefined) patch.state = b.state || null;
      if (b.assignmentTimeoutMin !== undefined) patch.assignmentTimeoutMin = b.assignmentTimeoutMin;
      if (b.roundRobinShiftTypes !== undefined) patch.roundRobinShiftTypes = b.roundRobinShiftTypes;
      if (b.rotationMode !== undefined) patch.rotationMode = b.rotationMode;
      // Nothing this route knows how to change (an empty body, or only
      // unknown keys): the caller's mistake, not a silent 200.
      if (Object.keys(patch).length === 0) return res.status(400).json({ error: "validation_error", field: "" });
      if (patch.code !== undefined && patch.code !== org.code) {
        // The platform org IS its code (isPlatformOrg, the sign-in default,
        // the sessions-revoked epoch): it can be renamed, never re-coded.
        if (isPlatformOrg(org)) return res.status(409).json({ error: "platform_org_code_locked" });
        const taken = await storage().getOrganizationByCode(patch.code);
        if (taken && taken.id !== id) return res.status(409).json({ error: "code_taken" });
      }
      let updated;
      try {
        updated = await storage().updateOrganization(id, patch);
      } catch (err) {
        // Two operators picking the same code at once: the unique index decides.
        if (isUniqueViolation(err)) return res.status(409).json({ error: "code_taken" });
        throw err;
      }
      if (!updated) return res.status(404).json({ error: "not_found" });
      await appendAudit({
        organizationId: id,
        userId: me.id,
        action: "dev.org_update",
        resourceType: "organization",
        resourceId: id,
        details: { ...patch, ...(patch.code !== undefined && patch.code !== org.code ? { previousCode: org.code } : {}) },
        riskLevel: "medium",
      });
      // That tenant's sessions re-read "Next up" (its rotation config moved).
      if (patch.rotationMode !== undefined || patch.roundRobinShiftTypes !== undefined) {
        broadcastRotationChange(id);
      }
      res.json(updated);
    },
  );

  /**
   * Suspend / reactivate a tenant (server/org-suspension.ts states exactly
   * what suspension does). Developer only. Never the platform org — that would
   * lock out every operator, this one included. Filed HIGH in the tenant's own
   * trail (its director can read why access stopped, once it is back) and in
   * the platform trail (the operator's record of what they did).
   */
  const suspension = (suspend: boolean) =>
    async (req: import("express").Request, res: import("express").Response) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const org = await storage().getOrganization(id);
      if (!org) return res.status(404).json({ error: "not_found" });
      if (isPlatformOrg(org) || id === me.organizationId) {
        return res.status(409).json({ error: "cannot_suspend_platform_org" });
      }
      let reason: string | null = null;
      if (suspend) {
        const parsed = suspendSchema.safeParse(req.body ?? {});
        if (!parsed.success) return res.status(400).json({ error: "validation_error", field: "reason" });
        reason = parsed.data.reason || null;
      }
      const changed = suspend ? !org.suspendedAt : !!org.suspendedAt;
      const updated = changed ? await setOrganizationSuspended(id, suspend ? { reason } : null) : org;
      if (!updated) return res.status(404).json({ error: "not_found" });
      if (changed) {
        const action = suspend ? "dev.org_suspend" : "dev.org_reactivate";
        const details = { code: org.code, ...(suspend ? { reason } : { suspendedAt: org.suspendedAt, previousReason: org.suspendedReason }) };
        for (const organizationId of [id, me.organizationId]) {
          await appendAudit({
            organizationId,
            userId: me.id,
            action,
            resourceType: "organization",
            resourceId: id,
            details,
            riskLevel: "high",
          });
        }
      }
      res.json({
        ok: true,
        id,
        changed,
        suspended: !!updated.suspendedAt,
        suspendedAt: updated.suspendedAt,
        suspendedReason: updated.suspendedReason,
      });
    };
  app.post("/api/dev/organizations/:id/suspend", requireAuth, requireRole("developer"), suspension(true));
  app.post("/api/dev/organizations/:id/reactivate", requireAuth, requireRole("developer"), suspension(false));

  // Per-organization usage for the Organizations list: accounts (active /
  // all), the last completed sign-in and messages sent in the last 30 days.
  // COUNTS and one timestamp per org — never a row, a name or any content —
  // from three grouped, indexed queries (storage.orgUsageSummary). A
  // cross-tenant read: filed in the operator's trail like the list itself.
  app.get(
    "/api/dev/org-usage",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.org_usage_read",
        resourceType: "organization",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      const DAYS = 30;
      const since = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000);
      const [orgs, usage] = await Promise.all([storage().listOrganizations(), storage().orgUsageSummary(since)]);
      const byOrg = new Map(usage.map((u) => [u.organizationId, u]));
      res.json({
        windowDays: DAYS,
        since: since.toISOString(),
        organizations: orgs.map((o) => {
          const u = byOrg.get(o.id);
          return {
            id: o.id,
            code: o.code,
            suspendedAt: o.suspendedAt,
            suspendedReason: o.suspendedReason,
            totalUsers: u?.totalUsers ?? 0,
            activeUsers: u?.activeUsers ?? 0,
            lastSignInAt: u?.lastSignInAt ?? null,
            messagesInWindow: u?.messagesSince ?? 0,
          };
        }),
      });
    },
  );

  // Per-organization rule settings (individualized), read by the developer's
  // org-detail page. Combines the organization columns (timeout, rotation) with
  // org-scoped key/value settings (auto-reassign, retention) and a compliance
  // summary, so each tenant carries its own preferences.
  const ORG_SETTING_KEYS = ["autoReassignOnDecline", "autoCleanHours"] as const;
  app.get(
    "/api/dev/organizations/:id/settings",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      // The app-wide :id guard (server/params.ts) already answered 404 for a
      // malformed id; re-checked here so the handler is safe on its own.
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const org = await storage().getOrganization(id);
      if (!org) return res.status(404).json({ error: "not_found" });
      await appendAudit({
        organizationId: id,
        userId: me.id,
        action: "dev.org_read",
        resourceType: "organization",
        resourceId: id,
        details: { orgId: id },
        riskLevel: "low",
      });
      const settings: Record<string, unknown> = {};
      for (const k of ORG_SETTING_KEYS) {
        const v = await storage().getOrgSetting(id, k);
        settings[k] = v === undefined ? null : v;
      }
      // The TRUE trail size (a 100-row page length is not a count).
      const [auditCount, phi] = await Promise.all([
        storage().countAuditLogs(id),
        storage().countPhiAccess(id),
      ]);
      res.json({
        org: {
          id: org.id,
          code: org.code,
          name: org.name,
          assignmentTimeoutMin: org.assignmentTimeoutMin,
          rotationMode: org.rotationMode,
          roundRobinShiftTypes: org.roundRobinShiftTypes,
        },
        settings,
        compliance: { auditCount, phiCount: phi },
      });
    },
  );

  // Cross-tenant compliance overview: per-organization audit/PHI/high-risk
  // counts + a few recent events, so the developer sees compliance separated by
  // organization at a glance (drill into one org for the full trail).
  app.get(
    "/api/dev/compliance-overview",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.compliance_overview",
        resourceType: "organization",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      const orgs = await storage().listOrganizations();
      const rows = await Promise.all(
        orgs.map(async (o) => {
          const [recent, auditCount, phiCount] = await Promise.all([
            storage().listAuditLogs(o.id, 6),
            storage().countAuditLogs(o.id),
            storage().countPhiAccess(o.id),
          ]);
          return {
            id: o.id,
            code: o.code,
            name: o.name,
            auditCount,
            phiCount,
            highRisk: recent.filter((a) => a.riskLevel === "high").length,
            recent: recent.map((a) => ({
              action: a.action,
              resourceType: a.resourceType,
              riskLevel: a.riskLevel,
              createdAt: a.createdAt,
              userId: a.userId,
            })),
          };
        }),
      );
      res.json(rows);
    },
  );

  // A tenant's real audit + PHI trail (developer views ANY org's compliance).
  app.get(
    "/api/dev/organizations/:id/audit",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      // The app-wide :id guard (server/params.ts) already answered 404 for a
      // malformed id; re-checked here so the handler is safe on its own.
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      const org = await storage().getOrganization(id);
      if (!org) return res.status(404).json({ error: "not_found" });
      // Medium risk, written BEFORE the read: this exposes the tenant's
      // PHI-ACCESS accounting (who read which patient), itself sensitive
      // metadata. The row is therefore part of the trail it returns.
      await appendAudit({
        organizationId: id,
        userId: me.id,
        action: "dev.audit_read",
        resourceType: "organization",
        resourceId: id,
        details: { orgId: id },
        riskLevel: "medium",
      });
      // The latest page of each trail, plus each trail's TRUE size (counted
      // after this read's own row was written, so it includes it).
      const [audit, phi, auditCount, phiAccessCount] = await Promise.all([
        storage().listAuditLogs(id, 100),
        storage().listPhiAccess(id, 50),
        storage().countAuditLogs(id),
        storage().countPhiAccess(id),
      ]);
      res.json({ org: { code: org.code }, audit, phiAccess: phi, auditCount, phiAccessCount });
    },
  );

  // Persist a per-organization rule setting (developer edits ANY tenant).
  app.patch(
    "/api/dev/organizations/:id/settings",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = Number(req.params.id);
      const org = await storage().getOrganization(id);
      if (!org) return res.status(404).json({ error: "not_found" });
      const b = req.body ?? {};
      if (typeof b.key !== "string" || !ORG_SETTING_KEYS.includes(b.key)) {
        return res.status(400).json({ error: "validation_error" });
      }
      // null clears the org's value (the platform default applies again).
      // autoCleanHours: whole hours 0–8760 (0 = keep patients indefinitely —
      // the auto-clean sweep skips the org); autoReassignOnDecline: boolean.
      const v = b.value;
      const valid =
        v === null ||
        (b.key === "autoCleanHours" && typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 8760) ||
        (b.key === "autoReassignOnDecline" && typeof v === "boolean");
      if (!valid) return res.status(400).json({ error: "validation_error" });
      await storage().setOrgSetting(id, b.key, b.value, me.id);
      await appendAudit({
        organizationId: id,
        userId: me.id,
        action: "dev.org_setting",
        resourceType: "organization",
        resourceId: id,
        details: { key: b.key, value: b.value },
        riskLevel: "medium",
      });
      res.json({ ok: true, key: b.key, value: b.value });
    },
  );

  // Cross-tenant user/specialist creation (v2).
  app.get(
    "/api/dev/users",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.users_list",
        resourceType: "user",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      const [allUsers, orgs, hosps] = await Promise.all([
        storage().listAllUsers(),
        storage().listOrganizations(),
        storage().listAllHospitalists(),
      ]);
      const orgCode = new Map(orgs.map((o) => [o.id, o.code]));
      const specByUser = new Map(hosps.map((h) => [h.userId, h.specialty]));
      res.json(
        allUsers.map((u) => ({
          id: u.id,
          name: u.displayName,
          username: u.username,
          role: u.role,
          org: orgCode.get(u.organizationId) ?? "—",
          organizationId: u.organizationId,
          specialty: specByUser.get(u.id) ?? "",
          credential: u.credential,
          jobTitle: u.jobTitle ?? null,
          twoFactorEnabled: !!u.twoFactorEnabled,
          disabled: !!u.disabledAt,
          mustChangePassword: !!u.mustChangePassword,
        })),
      );
    },
  );

  app.delete(
    "/api/dev/users/:id",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = parseId(req.params.id);
      if (id === null) return res.status(404).json({ error: "not_found" });
      if (id === me.id) return res.status(409).json({ error: "cannot_delete_self" });
      const target = await storage().getUserById(id);
      if (!target) return res.status(404).json({ error: "not_found" });
      if (operatorRoleOf(target) === "owner" && !target.disabledAt && (await activeOwnerCount()) <= 1) {
        return res.status(409).json({ error: "last_owner", message: "This is the only active Owner. Make someone else an Owner first." });
      }
      // The trail says what HAPPENED (audit finding F8): `dev.user_delete`
      // only once the account is gone; a refused delete — the person authored
      // assignments or messages, which a foreign key keeps — is filed as
      // `dev.user_delete_failed`, never as a deletion that did not occur.
      try {
        await storage().deleteUser(id);
      } catch (err) {
        console.error("[dev] user delete failed", loggableError(err));
        await appendAudit({
          organizationId: target.organizationId,
          userId: me.id,
          action: "dev.user_delete_failed",
          resourceType: "user",
          resourceId: id,
          details: { username: target.username, role: target.role, reason: "user_has_activity" },
          riskLevel: "high",
        });
        return res.status(409).json({ error: "user_has_activity" });
      }
      await appendAudit({
        organizationId: target.organizationId,
        userId: me.id,
        action: "dev.user_delete",
        resourceType: "user",
        resourceId: id,
        details: { username: target.username, role: target.role },
        riskLevel: "high",
      });
      res.status(204).end();
    },
  );

  app.post(
    "/api/dev/users",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = devCreateUserSchema.safeParse(req.body);
      // The schema only says "positive integer"; an id past Postgres `integer`
      // range would fail in the database as a 500, so it is refused here.
      if (!parsed.success || parseId(parsed.data.organizationId) === null) {
        return res.status(400).json({ error: "validation_error" });
      }
      const d = parsed.data;
      try {
        const org = await storage().getOrganization(d.organizationId);
        if (!org) return res.status(404).json({ error: "organization_not_found" });
        // There is no single-tenant ("local") developer: every developer
        // passes requireRole("developer") on every /api/dev route, with no org
        // check — cross-tenant root. So a developer account lives in the
        // platform org, never inside a tenant where it would look scoped to
        // it; and the platform org holds operators only (A.CON developer #1).
        const platform = isPlatformOrg(org);
        // A new operator is a new console account: only an Owner may add one
        // (shared/operator-roles.ts), and it gets the role chosen for it —
        // Read-only when none was.
        if (d.role === "developer" && operatorRoleOf(me) !== "owner") {
          return res.status(403).json(refusedBody(operatorRoleOf(me) ?? "readonly"));
        }
        if (d.role !== "developer" && d.operatorRole) {
          return res.status(400).json({ error: "validation_error", field: "operatorRole" });
        }
        if (d.role === "developer" && !platform) {
          return res.status(400).json({ error: "developer_platform_org_only" });
        }
        if (d.role !== "developer" && platform) {
          return res.status(400).json({ error: "platform_org_operators_only" });
        }

        // Username must be unique within the org — return a clean 409 instead of
        // letting the DB unique constraint throw (which would otherwise hang the
        // request, since an unhandled async error never sends a response).
        const dup = await storage().getUserByUsername(d.organizationId, d.username);
        if (dup) return res.status(409).json({ error: "username_taken" });

        // ── BILLING: creating a SEAT (docs/BILLING.md) ───────────────────────
        // The OPERATOR is never refused — they are the party doing the billing
        // — but an add that takes a tenant past its committed seats is recorded
        // in THAT TENANT's trail, so the overage line on the next invoice is
        // not a surprise to anybody. A developer account in the platform org is
        // not a seat at all and never reaches this.
        if (!platform) {
          const seat = await checkSeatAvailability(storage(), d.organizationId, "operator");
          if (seat.override) {
            await appendAudit({
              organizationId: d.organizationId,
              userId: me.id,
              action: "billing.seat_override",
              resourceType: "organization",
              resourceId: d.organizationId,
              details: {
                reason: seat.reason,
                seatsInUse: seat.seatsInUse,
                committedSeats: seat.committedSeats,
                role: d.role,
                via: "developer_console",
              },
              riskLevel: "medium",
            });
          }
        }

        // Audit the cross-tenant write before performing it. A new developer
        // is a new cross-tenant root account: high risk.
        await appendAudit({
          organizationId: d.organizationId,
          userId: me.id,
          action: "dev.user_create",
          resourceType: "user",
          resourceId: null,
          details: { role: d.role, displayName: d.displayName, ...(d.role === "developer" ? { operatorRole: d.operatorRole ?? "readonly" } : {}) },
          riskLevel: d.role === "developer" ? "high" : "medium",
        });

        // One-time credential: crypto-random, returned ONCE in this response for
        // the developer to relay out-of-band, and forced to change on first use.
        const temporaryPassword = issueTemporaryPassword();
        const user = await storage().createUser({
          organizationId: d.organizationId,
          username: d.username,
          passwordHash: await hashPassword(temporaryPassword),
          role: d.role,
          displayName: d.displayName,
          credential: d.credential ?? null,
          phone: d.phone ?? null,
          twoFactorEnabled: false,
          mustChangePassword: true,
          jobTitle: d.jobTitle || null,
          operatorRole: d.role === "developer" ? (d.operatorRole ?? "readonly") : null,
        });

        if (d.role === "hospitalist") {
          const existing = await storage().listHospitalists(d.organizationId);
          await storage().createHospitalist({
            organizationId: d.organizationId,
            userId: user.id,
            specialty: d.specialty ?? "General",
            currentPatientCount: 0,
            patientCap: d.patientCap ?? 12,
            rotationOrder: existing.length,
            working: d.working ?? false,
            shiftType: d.shiftType ?? "day",
          });
          if (d.working) broadcastRotationChange(d.organizationId);
        }
        res.status(201).json({ ...toSafeUser(user), temporaryPassword });
      } catch (err) {
        console.error("[dev] create user failed", err);
        if (!res.headersSent) res.status(500).json({ error: "create_failed" });
      }
    },
  );

  // Audited impersonation (session swap).
  app.post(
    "/api/dev/impersonate",
    requireAuth,
    requireRole("developer"),
    async (req, res, next) => {
      const me = currentUser(req);
      // A body id never reaches the database unvalidated: NaN / 1.5 / an
      // out-of-range integer is the caller's 400, not a DrizzleQueryError 500.
      const targetId = parseId(req.body?.userId);
      if (targetId === null) return res.status(400).json({ error: "validation_error" });
      const target = await storage().getUserById(targetId);
      if (!target) return res.status(404).json({ error: "not_found" });
      // Read-only view-as needs a stated reason, filed in the hospital's trail.
      const why = viewAsReasonSchema.safeParse(req.body?.reason);
      if (!why.success) return res.status(400).json({ error: "reason_required", message: REASON_MESSAGE });
      // A deactivated account cannot be entered either: its sessions never
      // deserialise, so impersonating it would only yield a dead session.
      if (target.disabledAt) return res.status(409).json({ error: "account_disabled" });
      await appendAudit({
        organizationId: target.organizationId,
        userId: me.id,
        action: "dev.impersonate",
        resourceType: "user",
        resourceId: target.id,
        details: { from: me.id, to: target.id, reason: why.data, readOnly: true, ...((await isOrgSuspended(target.organizationId)) ? { orgSuspended: true } : {}) },
        riskLevel: "high",
      });
      // E2.1: this tenant's own staff cannot sign in with a password, so this
      // portal IS the operator's break-glass. Filed as such, on top of the
      // dev.impersonate row, so the hospital can see it in their trail.
      await auditSsoBreakGlass(target.organizationId, me.id, { via: "impersonate", as: target.id });
      // A SUSPENDED tenant can still be entered by the operator — and only by
      // the operator (server/org-suspension.ts) — to inspect it.
      permitSuspendedOrgEntry(req);
      const body = await swappedUserBody(target);
      req.login(target as unknown as Express.User, (err) => {
        if (err) return next(err);
        // Remember who is really here so /api/dev/impersonate/stop can restore
        // the developer WITHOUT a password (the client never holds one) — bound
        // to the developer's password generation, so the developer's password
        // change, reset or deactivation ends this borrowed session too
        // (server/auth.ts resolveImpersonator).
        beginImpersonation(req.session, me);
        res.json(body);
      });
    },
  );

  // Leave an impersonated / managed-org portal: swap the session back to the
  // developer recorded at entry. Reachable while the session is the impersonated
  // user (no developer role check — the session isn't a developer right now);
  // the recorded developer must still exist, still be a developer and be active.
  // Exempt from the borrowed account's forced-password-change and MFA-enrolment
  // gates (server/auth.ts IMPERSONATION_EXIT): a freshly provisioned or
  // unenrolled account must never trap the developer inside its portal.
  //
  // The way back is only as good as the developer's credential at entry: if
  // the developer's password has changed (or been reset) since, or they were
  // deactivated or are no longer a developer, the session is ended (401) —
  // a portal entered with an OLD password must never turn into a developer
  // session stamped with the NEW one. (deserializeUser already ends such a
  // session on its first request; this is the same rule at the swap itself.)
  app.post("/api/dev/impersonate/stop", requireAuth, async (req, res, next) => {
    const imp = await resolveImpersonator(req.session);
    if (imp.state === "none") return res.status(400).json({ error: "not_impersonating" });
    const current = currentUser(req);
    if (imp.state === "revoked") {
      await auditRevokedImpersonation(current, imp);
      return req.logout((err) => {
        if (err) return next(err);
        req.session.destroy(() => res.status(401).json({ error: "session_revoked" }));
      });
    }
    const orig = imp.developer;
    await appendAudit({
      organizationId: current.organizationId,
      userId: orig.id,
      action: "dev.impersonate_stop",
      resourceType: "user",
      resourceId: current.id,
      details: { from: current.id, to: orig.id },
      riskLevel: "high",
    });
    // The developer's OWN gates apply again from the next request; the answer
    // already says whether one holds them (e.g. the platform org began
    // requiring MFA while they were inside the portal).
    const body = await swappedUserBody(orig);
    req.login(orig as unknown as Express.User, (err) => {
      if (err) return next(err);
      // req.login regenerated the session; clear explicitly all the same so no
      // impersonator binding can ever ride into the developer's own session.
      clearImpersonation(req.session);
      res.json(body);
    });
  });

  // Enter an organization's context as its senior admin (audited session swap)
  // so the developer gets that tenant's FULL portal — board, compliance,
  // directory, approvals, settings — all individualized to that org.
  app.post(
    "/api/dev/manage-org",
    requireAuth,
    requireRole("developer"),
    async (req, res, next) => {
      const me = currentUser(req);
      const orgId = parseId(req.body?.orgId);
      if (orgId === null) return res.status(400).json({ error: "validation_error" });
      const org = await storage().getOrganization(orgId);
      if (!org) return res.status(404).json({ error: "not_found" });
      const why = viewAsReasonSchema.safeParse(req.body?.reason);
      if (!why.success) return res.status(400).json({ error: "reason_required", message: REASON_MESSAGE });
      // The platform's own people are operators: nobody views as them from here.
      if (isPlatformOrg(org)) return res.status(409).json({ error: "cannot_view_platform_org" });
      // Only ACTIVE accounts can be entered — a deactivated one never
      // deserialises, so the portal would be a dead session.
      const users = (await storage().listUsers(orgId)).filter((u) => !u.disabledAt);
      // Prefer the broadest admin surface available in the tenant.
      const order = ["director", "er_director", "er_doctor", "hospitalist", "staff"];
      let admin = null;
      for (const role of order) {
        admin = users.find((u) => u.role === role) || null;
        if (admin) break;
      }
      if (!admin) admin = users[0] || null;
      if (!admin) return res.status(409).json({ error: "no_admin", message: "This organization has no users to manage as." });
      await appendAudit({
        organizationId: orgId,
        userId: me.id,
        action: "dev.manage_org",
        resourceType: "organization",
        resourceId: orgId,
        details: { as: admin.id, role: admin.role, reason: why.data, readOnly: true, ...(org.suspendedAt ? { orgSuspended: true } : {}) },
        riskLevel: "high",
      });
      await auditSsoBreakGlass(orgId, me.id, { via: "manage-org", as: admin.id });
      // The operator may inspect a tenant they suspended (server/org-suspension.ts).
      permitSuspendedOrgEntry(req);
      const body = await swappedUserBody(admin);
      req.login(admin as unknown as Express.User, (err) => {
        if (err) return next(err);
        beginImpersonation(req.session, me); // /api/dev/impersonate/stop returns here (bound to me's password generation)
        res.json({ ...body, orgCode: org.code, orgName: org.name, orgSuspended: !!org.suspendedAt });
      });
    },
  );

  // Developer console → System health and the instance-uptime tile (A.CON
  // developer #15/#16): MEASURED numbers for THIS server instance — the
  // database round trip (and pool use on real Postgres), percentiles of the
  // real /api requests of the last 5 minutes, live authenticated WebSocket
  // connections, process uptime. Nothing here is a constant; what cannot be
  // measured (a socket count with no hub, a pool on embedded PGlite) is null.
  // Carries no tenant data; filed in the operator's trail like every
  // developer read (ids only — no details).
  app.get(
    "/api/dev/platform-health",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.platform_health",
        resourceType: "platform",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      const h = getHandle();
      let dbOk = true;
      const t0 = process.hrtime.bigint();
      try {
        await getDb().execute(sql`SELECT 1`);
      } catch {
        dbOk = false;
      }
      const roundTripMs = Math.round((Number(process.hrtime.bigint() - t0) / 1e6) * 10) / 10;
      const pool: PoolStats | null = h.pool
        ? {
            total: h.pool.totalCount,
            idle: h.pool.idleCount,
            waiting: h.pool.waitingCount,
            max: Number(h.pool.options.max ?? 10),
          }
        : null;
      const api = apiLatencySummary();
      const jobs = jobHealth();
      const { status, issues } = assessHealth({ dbOk, api, pool, jobs, dbRecovery: lastDbRecovery() });
      res.json({
        status,
        issues,
        checkedAt: new Date().toISOString(),
        instance: {
          startedAt: PROCESS_STARTED_AT.toISOString(),
          uptimeSec: Math.floor(process.uptime()),
        },
        database: { ok: dbOk, roundTripMs: dbOk ? roundTripMs : null, storage: h.storage, pool },
        api,
        websocket: liveSocketStats(),
        jobs,
      });
    },
  );

  /**
   * Cluster view (module enterprise.multiInstance, E1 — docs/ENTERPRISE_READINESS.md):
   * what THIS instance is, how it reaches the others and which job leases the
   * cluster holds. Every value is read from live state — the bus's own
   * counters, the job_leases table, the recorded limiter / session store —
   * never from an env var's promise. Ids and counts only.
   */
  app.get(
    "/api/dev/cluster",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.cluster_read",
        resourceType: "platform",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      const bus = liveHubBus() ?? getBus();
      const now = Date.now();
      const leases = (await storage().listJobLeases()).map((l) => ({
        name: l.name,
        holder: l.holder,
        leaseUntil: l.leaseUntil,
        held: new Date(l.leaseUntil).getTime() > now,
        heldByThisInstance: l.holder === INSTANCE_ID && new Date(l.leaseUntil).getTime() > now,
      }));
      const limiter = getRateLimitState();
      const sessions = getSessionStoreState();
      const h = getHandle();
      res.json({
        instance: { id: INSTANCE_ID, draining: isShuttingDown(), timers: leasedTimers(), jobs: [...JOB_NAMES] },
        bus: bus.status(),
        leases,
        rateLimit: { enabled: limiter.enabled, store: limiter.store, reason: limiter.reason },
        sessions: { store: sessions.kind },
        database: { storage: h.storage },
        // The one honest summary: can a second instance be added safely?
        multiInstanceSafe: h.storage === "postgres" && bus.kind === "postgres" && sessions.kind === "postgres",
      });
    },
  );

  app.get(
    "/api/dev/ai-diagnostics",
    requireAuth,
    requireRole("developer"),
    async (_req, res) => {
      const sample = await getExtractor().extract(
        "Patient J.D. in room 204 with chest pain",
      );
      res.json({
        extractor: getExtractor().constructor.name,
        // True only when notes really go to the external LLM (key AND the
        // BAA attestation AI_EXTERNAL_PHI_OK) — a key alone sends nothing.
        liveAi: externalExtractorActive(),
        sample,
      });
    },
  );
}
