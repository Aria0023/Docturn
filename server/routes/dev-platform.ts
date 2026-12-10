import type { Express } from "express";
import { and, desc, eq, gte, ilike, lt, lte, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  auditLogs,
  BROADCAST_SEVERITY,
  phiAccessLogs,
  RISK_LEVEL,
  type Organization,
  type User,
} from "@shared/schema";
import { appendAudit } from "../audit.js";
import { bearerCredentialOf, isPlatformOrg, restampSession } from "../auth.js";
import { getDb } from "../db.js";
import { isModuleEnabled } from "../modules.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { storage } from "../storage.js";
import { PLATFORM_NOTICE_SENDER, sendOrgBroadcast } from "./broadcasts.js";
import { signOutEverywhere } from "./session-policy.js";

/**
 * Operator (developer) routes that span organizations.
 *
 *   POST /api/dev/organizations/:id/sessions/revoke-all   sign everyone in ONE organization out
 *   GET  /api/dev/audit                                   one organization's trail, filtered and paged
 *   POST /api/dev/broadcasts                              a platform notice to every (or chosen) organization
 *
 * Developer only. Each action is filed in the trail of the organization it
 * touched, naming the operator; nothing here carries PHI.
 */

const PAGE_MAX = 200;

const auditQuery = z.object({
  orgId: z.coerce.number().int().positive(),
  trail: z.enum(["audit", "phi"]).default("audit"),
  action: z.string().trim().max(80).optional(),
  userId: z.coerce.number().int().positive().optional(),
  risk: z.enum(RISK_LEVEL).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(50),
  /** Keyset cursor: rows OLDER than this id (the last id of the previous page). */
  beforeId: z.coerce.number().int().positive().optional(),
});

function parseWhen(raw: string | undefined, endOfDay: boolean): Date | null | undefined {
  if (!raw) return undefined;
  // A bare date means the whole day, in UTC.
  const text = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + (endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z") : raw;
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d;
}

const broadcastBody = z
  .object({
    message: z.string().trim().min(1).max(2000),
    severity: z.enum(BROADCAST_SEVERITY).default("info"),
    orgIds: z.union([z.literal("all"), z.array(z.number().int().positive()).min(1).max(1000)]).default("all"),
  })
  .strict();

/** Every organization that is a hospital (never the platform organization). */
export async function tenantOrganizations(): Promise<Organization[]> {
  return (await storage().listOrganizations()).filter((o) => !isPlatformOrg(o));
}

export function registerDevPlatformRoutes(app: Express) {
  // Organization config → Security → "Sign everyone out of this organization".
  // Every session of every account in ONE organization ends: the durable
  // per-user epoch (so it holds on every instance and whatever the session
  // policy module says) plus the live sockets now. The operator's own session
  // is kept when the organization is their own.
  app.post("/api/dev/organizations/:id/sessions/revoke-all", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const org = await storage().getOrganization(id);
    if (!org) return res.status(404).json({ error: "not_found" });
    const users = await storage().listUsers(org.id);
    const bearer = bearerCredentialOf(res);
    let sessionsEnded = 0;
    for (const u of users) {
      const own = u.id === me.id;
      sessionsEnded += await signOutEverywhere(u, own ? { keepSessionId: bearer ? bearer.connectionId : req.sessionID } : {});
      if (own) {
        const fresh = ((await storage().getUserById(me.id)) ?? me) as User;
        if (bearer) bearer.restamp(fresh);
        else await restampSession(req, fresh);
      }
    }
    await appendAudit({
      organizationId: org.id,
      userId: me.id,
      action: "dev.org_sessions_revoke_all",
      resourceType: "organization",
      resourceId: org.id,
      details: { accounts: users.length, sessionsEnded },
      riskLevel: "high",
    });
    res.json({ ok: true, orgId: org.id, accounts: users.length, sessionsEnded });
  });

  // The operator's audit view: ONE organization's audit trail or PHI-access
  // log, filtered (action contains, user, risk, date range) and paged by id —
  // newest first, `beforeId` for the next page — with the TRUE number of
  // matching rows. Columns are the trail's own: ids, actions, risk; never
  // clinical content. Opening a view is itself a row in that organization's
  // trail (medium, like GET /api/dev/organizations/:id/audit); turning the
  // page of the same view is not a new read.
  app.get("/api/dev/audit", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = auditQuery.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const q = parsed.data;
    const from = parseWhen(q.from, false);
    const to = parseWhen(q.to, true);
    if (from === null || to === null) return res.status(400).json({ error: "validation_error" });
    const org = await storage().getOrganization(q.orgId);
    if (!org) return res.status(404).json({ error: "not_found" });
    if (q.beforeId == null) {
      await appendAudit({
        organizationId: org.id,
        userId: me.id,
        action: "dev.audit_read",
        resourceType: "organization",
        resourceId: org.id,
        details: { orgId: org.id, trail: q.trail, filtered: !!(q.action || q.userId || q.risk || from || to) },
        riskLevel: "medium",
      });
    }
    const db = getDb();
    // Escape LIKE wildcards: the filter is "contains this text", not a pattern.
    const like = q.action ? "%" + q.action.replace(/[\\%_]/g, (c) => "\\" + c) + "%" : null;
    let rows: Array<{ id: number; userId: number | null; impersonatorUserId: number | null }>;
    let total: number;
    if (q.trail === "audit") {
      const where: SQL[] = [eq(auditLogs.organizationId, org.id)];
      if (like) where.push(ilike(auditLogs.action, like));
      if (q.userId != null) where.push(eq(auditLogs.userId, q.userId));
      if (q.risk) where.push(eq(auditLogs.riskLevel, q.risk));
      if (from) where.push(gte(auditLogs.createdAt, from));
      if (to) where.push(lte(auditLogs.createdAt, to));
      const [c] = await db.select({ n: sql<number>`count(*)` }).from(auditLogs).where(and(...where));
      total = Number(c?.n ?? 0);
      if (q.beforeId != null) where.push(lt(auditLogs.id, q.beforeId));
      rows = await db.select().from(auditLogs).where(and(...where)).orderBy(desc(auditLogs.id)).limit(q.limit);
    } else {
      // The PHI-access log has no action or risk: "action contains" matches
      // the resource that was read.
      const where: SQL[] = [eq(phiAccessLogs.organizationId, org.id)];
      if (like) where.push(ilike(phiAccessLogs.resource, like));
      if (q.userId != null) where.push(eq(phiAccessLogs.userId, q.userId));
      if (from) where.push(gte(phiAccessLogs.createdAt, from));
      if (to) where.push(lte(phiAccessLogs.createdAt, to));
      const [c] = await db.select({ n: sql<number>`count(*)` }).from(phiAccessLogs).where(and(...where));
      total = Number(c?.n ?? 0);
      if (q.beforeId != null) where.push(lt(phiAccessLogs.id, q.beforeId));
      rows = await db.select().from(phiAccessLogs).where(and(...where)).orderBy(desc(phiAccessLogs.id)).limit(q.limit);
    }
    // Who each row's actor (and operator) is. Operators live in the platform
    // organization, so ids outside this one are looked up one by one.
    const byId = new Map<number, Pick<User, "displayName" | "username" | "role">>();
    for (const u of await storage().listUsers(org.id)) byId.set(u.id, u);
    for (const r of rows) {
      for (const id of [r.userId, r.impersonatorUserId]) {
        if (id != null && !byId.has(id)) {
          const u = await storage().getUserById(id);
          if (u) byId.set(id, u);
        }
      }
    }
    const who = (id: number | null) => (id == null ? null : byId.get(id) ?? null);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      org: { id: org.id, code: org.code, name: org.name },
      trail: q.trail,
      total,
      limit: q.limit,
      rows: rows.map((r) => ({
        ...r,
        actorName: r.userId == null ? "System" : who(r.userId)?.displayName ?? `User #${r.userId}`,
        actorUsername: who(r.userId)?.username ?? null,
        actorRole: who(r.userId)?.role ?? null,
        operatorName: r.impersonatorUserId == null ? null : who(r.impersonatorUserId)?.displayName ?? `User #${r.impersonatorUserId}`,
      })),
      // The cursor for the next (older) page, or null when this was the last.
      nextBeforeId: rows.length === q.limit ? rows[rows.length - 1]!.id : null,
    });
  });

  // Platform → Broadcast: one notice to every hospital, or to chosen ones.
  // Each organization gets an ordinary broadcast of its own (the same
  // machinery as POST /api/broadcasts: recipients frozen at send, live frame,
  // catch-up list, acknowledgements), sent in the operator's name and audited
  // in that organization's trail. An organization with the Broadcasts module
  // off is skipped and reported — never silently "sent". The text is the
  // operator's own notice: it must not contain patient information.
  app.post("/api/dev/broadcasts", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = broadcastBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const tenants = await tenantOrganizations();
    let targets = tenants;
    if (parsed.data.orgIds !== "all") {
      const wanted = new Set(parsed.data.orgIds);
      targets = tenants.filter((o) => wanted.has(o.id));
      // An id that is not a hospital (unknown, or the platform organization)
      // refuses the whole send: nothing goes out half-addressed.
      if (targets.length !== wanted.size) return res.status(404).json({ error: "unknown_organization" });
    }
    if (targets.length === 0) return res.status(422).json({ error: "no_recipients" });
    const sent: Array<{ orgId: number; code: string; recipients: number; broadcastId: number }> = [];
    const skipped: Array<{ orgId: number; code: string; reason: string }> = [];
    for (const org of targets) {
      if (!(await isModuleEnabled(org.id, "broadcasts"))) {
        skipped.push({ orgId: org.id, code: org.code, reason: "module_disabled" });
        continue;
      }
      const { broadcast, total } = await sendOrgBroadcast(
        { id: me.id, organizationId: org.id, displayName: PLATFORM_NOTICE_SENDER },
        parsed.data.message,
        parsed.data.severity,
        { platformNotice: true },
        null,
      );
      sent.push({ orgId: org.id, code: org.code, recipients: total, broadcastId: broadcast.id });
    }
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "dev.platform_broadcast",
      resourceType: "broadcast",
      resourceId: null,
      // Counts only — never the text.
      details: {
        severity: parsed.data.severity,
        organizations: sent.length,
        skipped: skipped.length,
        recipients: sent.reduce((n, s) => n + s.recipients, 0),
      },
      riskLevel: "medium",
    });
    res.status(201).json({ sent, skipped, recipients: sent.reduce((n, s) => n + s.recipients, 0) });
  });
}
