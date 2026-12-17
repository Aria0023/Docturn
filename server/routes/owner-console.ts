import type { Express, NextFunction, Request, Response } from "express";
import { and, asc, desc, eq, gte, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  assignments,
  auditLogs,
  billingInvoices,
  conversations,
  hospitalists,
  messages,
  orgContracts,
  organizations,
  patientConsults,
  patients,
  phiAccessLogs,
  purchaseRequests,
  retainedInvoices,
  users,
  type Organization,
  type User,
} from "@shared/schema";
import {
  OPERATOR_GRANTS,
  OPERATOR_ROLE_LABEL,
  OPERATOR_ROLE_SUMMARY,
  OPERATOR_ROLES,
  isOperatorRole,
  operatorRoleOf,
} from "@shared/operator-roles";
import { auditSentence } from "@shared/audit-sentences";
import { appendAudit } from "../audit.js";
import { isPlatformOrg } from "../auth.js";
import { getDb } from "../db.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { buildComplianceReport } from "../compliance/report.js";
import { storage, SIGN_IN_AUDIT_ACTIONS, type DatabaseStorage } from "../storage.js";
import { cancelDeletion, GRACE_DAYS, scheduleDeletion } from "../services/hospital-deletion.js";
import { JOB_LABELS, listJobHealth } from "../services/job-health.js";
import { buildZip, toCsv } from "../services/zip.js";

/**
 * The owner's console (webapp/OwnerConsole.jsx): the business home page,
 * paged hospital and people lists with server-side search, plain-words audit
 * trails, operators and their roles, the hand-back export and scheduled
 * deletion, background-job health, and which hosting settings are in place.
 *
 * Every route here is a /api/dev route: requireRole("developer") plus the
 * operator gate (server/operator-gate.ts) decide who may call it. Reads of
 * personal data are audited in the operator's (platform) trail, ids and
 * counts only.
 */

const DAY = 24 * 60 * 60 * 1000;
const dev = requireRole("developer");

function todayIso(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}
function rowsOf<T = Record<string, unknown>>(r: unknown): T[] {
  return ((r as { rows?: T[] }).rows ?? []) as T[];
}
function pageParams(req: Request, maxSize = 100) {
  const page = Math.max(1, Math.min(100_000, Number.parseInt(String(req.query.page ?? "1"), 10) || 1));
  const size = Math.max(1, Math.min(maxSize, Number.parseInt(String(req.query.size ?? "25"), 10) || 25));
  return { page, size, offset: (page - 1) * size };
}
function searchTerm(req: Request): string {
  return String(req.query.q ?? "").trim().slice(0, 80);
}
/** ILIKE pattern with the user's % and _ taken literally. */
function likePattern(q: string): string {
  return "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
}

async function platformOrg(): Promise<Organization | undefined> {
  return (await storage().listOrganizations()).find((o) => isPlatformOrg(o));
}

/** Where people sign in: PUBLIC_BASE_URL, else the address this request came to. */
export function signInAddress(req: Request): string {
  const env = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\/[^\s]+$/i.test(env)) return env;
  const host = req.get("host") || "localhost";
  return `${req.protocol}://${host}`;
}

/** Hospital status in the owner's words. */
function hospitalStatus(o: Organization, contractStatus: string | null): "deleting" | "suspended" | "trial" | "active" {
  if (o.deletionDueAt) return "deleting";
  if (o.suspendedAt) return "suspended";
  if (contractStatus === "trial") return "trial";
  return "active";
}

async function signedInSince(since: Date): Promise<Map<number, number>> {
  const r = await getDb()
    .select({ org: auditLogs.organizationId, n: sql<number>`count(distinct ${auditLogs.userId})` })
    .from(auditLogs)
    .where(and(inArray(auditLogs.action, [...SIGN_IN_AUDIT_ACTIONS]), gte(auditLogs.createdAt, since)))
    .groupBy(auditLogs.organizationId);
  return new Map(r.filter((x) => x.org != null).map((x) => [x.org as number, Number(x.n)]));
}

export function registerOwnerConsoleRoutes(app: Express) {
  /* ── personal-data reads that wrote no audit row (finding 122) ────────── */
  // The website's purchase requests (buyers' names, e-mails, phones) and the
  // billing lists (billing contacts) are filed in the operator's trail before
  // they are read, ids and counts only. Mounted ahead of those routes.
  const AUDITED_READS: Array<[RegExp, string]> = [
    [/^\/api\/dev\/purchase-requests\/?$/i, "dev.purchase_requests_read"],
    [/^\/api\/dev\/billing\/invoices\/?$/i, "dev.invoices_read"],
    [/^\/api\/dev\/billing\/contracts\/?$/i, "dev.contracts_read"],
  ];
  app.use(async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (req.method !== "GET" || !req.isAuthenticated || !req.isAuthenticated()) return next();
      const hit = AUDITED_READS.find(([re]) => re.test(req.path));
      if (!hit) return next();
      const me = currentUser(req);
      if (me.role !== "developer") return next();
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: hit[1],
        resourceType: "platform",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
      next();
    } catch (e) {
      next(e);
    }
  });

  // The menu badge: how many website requests nobody has answered. A count only.
  app.get("/api/dev/website-requests/count", requireAuth, dev, async (_req, res) => {
    const [row] = await getDb().select({ n: sql<number>`count(*)` }).from(purchaseRequests).where(eq(purchaseRequests.status, "new"));
    res.json({ new: Number(row?.n ?? 0) });
  });

  /* ── who am I, and the operators ─────────────────────────────────────── */
  app.get("/api/dev/me", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const role = operatorRoleOf(me)!;
    res.json({
      id: me.id,
      displayName: me.displayName,
      operatorRole: role,
      label: OPERATOR_ROLE_LABEL[role],
      summary: OPERATOR_ROLE_SUMMARY[role],
      capabilities: OPERATOR_GRANTS[role],
    });
  });

  app.get("/api/dev/sign-in-address", requireAuth, dev, (req, res) => {
    res.json({ url: signInAddress(req), fromSetting: !!(process.env.PUBLIC_BASE_URL || "").trim() });
  });

  app.get("/api/dev/operators", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const rows = (await storage().listUsers(me.organizationId)).filter((u) => u.role === "developer");
    const signIns = await getDb()
      .select({ userId: auditLogs.userId, last: sql<string | null>`max(${auditLogs.createdAt})` })
      .from(auditLogs)
      .where(and(eq(auditLogs.organizationId, me.organizationId), inArray(auditLogs.action, [...SIGN_IN_AUDIT_ACTIONS])))
      .groupBy(auditLogs.userId);
    const last = new Map(signIns.map((s) => [s.userId, s.last]));
    res.json({
      roles: OPERATOR_ROLES.map((r) => ({ id: r, label: OPERATOR_ROLE_LABEL[r], summary: OPERATOR_ROLE_SUMMARY[r] })),
      operators: rows
        .map((u) => ({
          id: u.id,
          name: u.displayName,
          username: u.username,
          operatorRole: operatorRoleOf(u),
          disabled: !!u.disabledAt,
          twoFactorEnabled: !!u.twoFactorEnabled,
          lastSignInAt: last.get(u.id) ?? null,
          you: u.id === me.id,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  });

  // Change an operator's role. Owner only (operator gate); never your own;
  // the last active Owner can never be demoted.
  app.patch("/api/dev/operators/:id", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const next = (req.body ?? {}).operatorRole;
    if (!isOperatorRole(next)) return res.status(400).json({ error: "validation_error", field: "operatorRole" });
    if (id === me.id) return res.status(409).json({ error: "cannot_act_on_self", message: "Another Owner has to change your role." });
    const target = await storage().getUserById(id);
    if (!target || target.role !== "developer") return res.status(404).json({ error: "not_found" });
    const from = operatorRoleOf(target);
    if (from === "owner" && next !== "owner" && (await activeOwnerCount()) <= 1) {
      return res.status(409).json({ error: "last_owner", message: "This is the only active Owner. Make someone else an Owner first." });
    }
    await storage().updateUser(id, { operatorRole: next } as Partial<User>);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "dev.operator_role_change",
      resourceType: "user",
      resourceId: id,
      details: { from, to: next },
      riskLevel: "high",
    });
    res.json({ ok: true, id, operatorRole: next });
  });

  /* ── the business home page ──────────────────────────────────────────── */
  app.get("/api/dev/overview", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "dev.overview_read",
      resourceType: "platform",
      resourceId: null,
      details: {},
      riskLevel: "low",
    });
    const db = getDb();
    const now = new Date();
    const today = todayIso(now);
    const in60 = todayIso(new Date(now.getTime() + 60 * DAY));
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const allOrgs = await storage().listOrganizations();
    const hospitals = allOrgs.filter((o) => !isPlatformOrg(o));
    const hospitalIds = new Set(hospitals.map((o) => o.id));
    const contracts = await db.select().from(orgContracts);
    const contractByOrg = new Map(contracts.map((c) => [c.organizationId, c]));
    const counts = { total: hospitals.length, active: 0, suspended: 0, trial: 0, deleting: 0 };
    for (const o of hospitals) counts[hospitalStatus(o, contractByOrg.get(o.id)?.status ?? null)] += 1;

    const people = await db
      .select({ org: users.organizationId, total: sql<number>`count(*)`, enabled: sql<number>`count(*) filter (where ${users.disabledAt} is null)` })
      .from(users)
      .groupBy(users.organizationId);
    const signed = await signedInSince(new Date(now.getTime() - 30 * DAY));
    let peopleTotal = 0;
    let peopleEnabled = 0;
    let peopleActive = 0;
    for (const p of people) {
      if (!hospitalIds.has(p.org)) continue;
      peopleTotal += Number(p.total);
      peopleEnabled += Number(p.enabled);
      peopleActive += signed.get(p.org) ?? 0;
    }

    const invoices = await db.select().from(billingInvoices);
    const orgName = new Map(allOrgs.map((o) => [o.id, o.name]));
    const money: Record<string, { owedCents: number; overdueCents: number; paidThisMonthCents: number }> = {};
    const bucket = (c: string) => (money[c] ??= { owedCents: 0, overdueCents: 0, paidThisMonthCents: 0 });
    const overdue: Array<{ id: number; number: string; hospital: string; orgId: number; totalCents: number; currency: string; dueOn: string; daysLate: number }> = [];
    let issuedUnpaid = 0;
    for (const inv of invoices) {
      if (inv.status === "issued") {
        issuedUnpaid += 1;
        bucket(inv.currency).owedCents += inv.totalCents;
        if (inv.dueOn && inv.dueOn < today) {
          bucket(inv.currency).overdueCents += inv.totalCents;
          overdue.push({
            id: inv.id,
            number: inv.number,
            hospital: orgName.get(inv.organizationId) ?? "",
            orgId: inv.organizationId,
            totalCents: inv.totalCents,
            currency: inv.currency,
            dueOn: inv.dueOn,
            daysLate: Math.floor((Date.parse(today) - Date.parse(inv.dueOn)) / DAY),
          });
        }
      } else if (inv.status === "paid" && inv.paidAt && new Date(inv.paidAt) >= monthStart) {
        bucket(inv.currency).paidThisMonthCents += inv.totalCents;
      }
    }
    overdue.sort((a, b) => b.daysLate - a.daysLate);

    const renewals = contracts
      .filter((c) => c.endDate && c.endDate >= today && c.endDate <= in60 && hospitalIds.has(c.organizationId))
      .map((c) => ({ orgId: c.organizationId, hospital: orgName.get(c.organizationId) ?? "", endDate: c.endDate!, trial: c.status === "trial" }))
      .sort((a, b) => a.endDate.localeCompare(b.endDate));

    const [newReq] = await db.select({ n: sql<number>`count(*)` }).from(purchaseRequests).where(eq(purchaseRequests.status, "new"));

    // Needs attention today.
    const attention: Array<{ kind: string; text: string; nav: string; orgId?: number }> = [];
    const platform = allOrgs.find((o) => isPlatformOrg(o));
    let complianceFailed: string[] = [];
    if (platform) {
      try {
        const report = await buildComplianceReport(storage() as DatabaseStorage, platform);
        complianceFailed = report.controls.filter((c) => c.status === "fail").map((c) => c.title);
      } catch {
        complianceFailed = [];
      }
    }
    for (const t of complianceFailed) attention.push({ kind: "compliance", text: `Compliance check failing: ${t}`, nav: "compliance-monitor" });
    const jobs = await listJobHealth();
    for (const j of jobs) {
      if (j.failuresSinceSuccess > 0) {
        attention.push({
          kind: "job",
          text: `${JOB_LABELS[j.name] ?? "A background task"} has failed ${j.failuresSinceSuccess} time${j.failuresSinceSuccess === 1 ? "" : "s"} in a row`,
          nav: "system",
        });
      }
    }
    for (const o of hospitals) {
      if (o.deletionDueAt) {
        attention.push({ kind: "deletion", text: `${o.name} will be deleted on ${todayIso(new Date(o.deletionDueAt))} unless you cancel`, nav: "hospitals", orgId: o.id });
      } else if (o.suspendedAt) {
        attention.push({ kind: "suspended", text: `${o.name} is suspended${o.suspendedReason ? ` (${o.suspendedReason})` : ""}`, nav: "hospitals", orgId: o.id });
      }
    }
    for (const inv of overdue.slice(0, 10)) {
      attention.push({ kind: "overdue", text: `Invoice ${inv.number} for ${inv.hospital} is ${inv.daysLate} day${inv.daysLate === 1 ? "" : "s"} overdue`, nav: "dev-billing", orgId: inv.orgId });
    }
    if (Number(newReq?.n ?? 0) > 0) {
      attention.push({ kind: "website", text: `${newReq!.n} new website request${Number(newReq!.n) === 1 ? "" : "s"} to answer`, nav: "website-requests" });
    }

    res.json({
      at: now.toISOString(),
      hospitals: counts,
      people: { total: peopleTotal, notDeactivated: peopleEnabled, signedIn30Days: peopleActive },
      money,
      overdueBasis: "due date passed",
      issuedUnpaid,
      overdue: overdue.slice(0, 20),
      renewals,
      newWebsiteRequests: Number(newReq?.n ?? 0),
      attention,
      me: { operatorRole: operatorRoleOf(me), label: OPERATOR_ROLE_LABEL[operatorRoleOf(me)!] },
    });
  });

  /* ── hospitals, paged ────────────────────────────────────────────────── */
  const HOSPITAL_SORT: Record<string, SQL> = {
    name: sql`lower(${organizations.name})`,
    code: sql`${organizations.code}`,
    people: sql`people`,
    status: sql`status_rank`,
    signin: sql`last_sign_in`,
  };
  app.get("/api/dev/hospitals", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const { page, size, offset } = pageParams(req);
    const q = searchTerm(req);
    const sortKey = HOSPITAL_SORT[String(req.query.sort ?? "name")] ? String(req.query.sort ?? "name") : "name";
    const dir = String(req.query.dir ?? (sortKey === "people" || sortKey === "signin" ? "desc" : "asc")) === "desc" ? sql`desc` : sql`asc`;
    const status = String(req.query.status ?? "");
    const db = getDb();
    const platform = await platformOrg();
    const where: SQL[] = [];
    if (platform) where.push(sql`o.id <> ${platform.id}`);
    if (q) where.push(sql`(o.name ilike ${likePattern(q)} or o.code ilike ${likePattern(q)} or coalesce(o.city,'') ilike ${likePattern(q)})`);
    const statusExpr = sql`case when o.deletion_due_at is not null then 'deleting' when o.suspended_at is not null then 'suspended' when c.status = 'trial' then 'trial' else 'active' end`;
    if (["active", "suspended", "trial", "deleting"].includes(status)) where.push(sql`${statusExpr} = ${status}`);
    const whereSql = where.length ? sql`where ${sql.join(where, sql` and `)}` : sql``;
    const since = new Date(Date.now() - 30 * DAY);
    const base = sql`
      from organizations o
      left join org_contracts c on c.organization_id = o.id
      left join (select organization_id, count(*) as people, count(*) filter (where disabled_at is null) as enabled from users group by organization_id) u on u.organization_id = o.id
      left join (select organization_id, max(created_at) as last_sign_in, count(distinct user_id) filter (where created_at >= ${since}) as active from audit_logs where action in ('auth.login','auth.login_mfa','sso.login') group by organization_id) s on s.organization_id = o.id
      ${whereSql}`;
    const orderCol = sortKey === "name" ? sql`lower(o.name)` : sortKey === "code" ? sql`o.code` : sortKey === "people" ? sql`coalesce(u.people,0)` : sortKey === "status" ? statusExpr : sql`s.last_sign_in`;
    const [countRow] = rowsOf<{ n: string }>(await db.execute(sql`select count(*) as n ${base}`));
    const rows = rowsOf<Record<string, unknown>>(
      await db.execute(sql`
        select o.id, o.name, o.code, o.city, o.state, o.timezone, o.suspended_at, o.suspended_reason, o.deletion_due_at,
               ${statusExpr} as status, c.status as contract_status, c.end_date as contract_end,
               coalesce(u.people,0) as people, coalesce(u.enabled,0) as enabled, coalesce(s.active,0) as active, s.last_sign_in
        ${base}
        order by ${orderCol} ${dir} nulls last, o.id asc
        limit ${size} offset ${offset}`),
    );
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "dev.orgs_list",
      resourceType: "organization",
      resourceId: null,
      details: { page, size, searched: !!q },
      riskLevel: "low",
    });
    res.json({
      page,
      size,
      total: Number(countRow?.n ?? 0),
      hospitals: rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        code: r.code,
        city: r.city ?? null,
        state: r.state ?? null,
        timezone: r.timezone,
        status: r.status,
        suspendedAt: r.suspended_at ?? null,
        suspendedReason: r.suspended_reason ?? null,
        deletionDueAt: r.deletion_due_at ?? null,
        contractStatus: r.contract_status ?? null,
        contractEnd: r.contract_end ?? null,
        people: Number(r.people ?? 0),
        notDeactivated: Number(r.enabled ?? 0),
        signedIn30Days: Number(r.active ?? 0),
        lastSignInAt: r.last_sign_in ?? null,
      })),
    });
  });

  // One hospital's summary for its page.
  app.get("/api/dev/hospitals/:id", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const org = await storage().getOrganization(id);
    if (!org || isPlatformOrg(org)) return res.status(404).json({ error: "not_found" });
    await appendAudit({
      organizationId: id,
      userId: me.id,
      action: "dev.org_read",
      resourceType: "organization",
      resourceId: id,
      details: { orgId: id },
      riskLevel: "low",
    });
    const contract = await storage().getOrgContract(id);
    const [ppl] = await getDb()
      .select({ total: sql<number>`count(*)`, enabled: sql<number>`count(*) filter (where ${users.disabledAt} is null)` })
      .from(users)
      .where(eq(users.organizationId, id));
    const active = (await signedInSince(new Date(Date.now() - 30 * DAY))).get(id) ?? 0;
    const [inv] = await getDb().select({ n: sql<number>`count(*)` }).from(billingInvoices).where(eq(billingInvoices.organizationId, id));
    res.json({
      id: org.id,
      name: org.name,
      code: org.code,
      city: org.city,
      state: org.state,
      timezone: org.timezone,
      status: hospitalStatus(org, contract?.status ?? null),
      suspendedAt: org.suspendedAt,
      suspendedReason: org.suspendedReason,
      deletionScheduledAt: org.deletionScheduledAt,
      deletionDueAt: org.deletionDueAt,
      graceDays: GRACE_DAYS,
      contract: contract ? { status: contract.status, startDate: contract.startDate, endDate: contract.endDate, committedSeats: contract.committedSeats } : null,
      people: { total: Number(ppl?.total ?? 0), notDeactivated: Number(ppl?.enabled ?? 0), signedIn30Days: active },
      invoices: Number(inv?.n ?? 0),
      signInAddress: signInAddress(req),
    });
  });

  /* ── people across hospitals, paged ──────────────────────────────────── */
  app.get("/api/dev/people", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const { page, size, offset } = pageParams(req);
    const q = searchTerm(req);
    const orgId = req.query.orgId != null && req.query.orgId !== "" ? parseId(req.query.orgId) : null;
    const role = String(req.query.role ?? "");
    const state = String(req.query.state ?? "");
    const sort = String(req.query.sort ?? "name");
    const dir = String(req.query.dir ?? "asc") === "desc" ? desc : asc;
    const conds: SQL[] = [];
    if (q) {
      const p = likePattern(q);
      conds.push(or(ilike(users.displayName, p), ilike(users.username, p), ilike(organizations.name, p), ilike(organizations.code, p))!);
    }
    if (orgId != null) conds.push(eq(users.organizationId, orgId));
    if (role === "operator") conds.push(eq(users.role, "developer"));
    else if (role) conds.push(eq(users.role, role as User["role"]));
    else if (orgId == null) conds.push(ne(users.role, "developer"));
    if (state === "deactivated") conds.push(sql`${users.disabledAt} is not null`);
    if (state === "enabled") conds.push(isNull(users.disabledAt));
    const where = conds.length ? and(...conds) : undefined;
    const orderBy =
      sort === "hospital" ? [dir(organizations.name), asc(users.displayName)]
      : sort === "role" ? [dir(users.role), asc(users.displayName)]
      : sort === "created" ? [dir(users.createdAt)]
      : [dir(sql`lower(${users.displayName})`), asc(users.id)];
    const db = getDb();
    const [countRow] = await db
      .select({ n: sql<number>`count(*)` })
      .from(users)
      .innerJoin(organizations, eq(organizations.id, users.organizationId))
      .where(where);
    const rows = await db
      .select({
        id: users.id,
        name: users.displayName,
        username: users.username,
        role: users.role,
        operatorRole: users.operatorRole,
        credential: users.credential,
        jobTitle: users.jobTitle,
        disabledAt: users.disabledAt,
        mustChangePassword: users.mustChangePassword,
        twoFactorEnabled: users.twoFactorEnabled,
        organizationId: users.organizationId,
        org: organizations.code,
        orgName: organizations.name,
      })
      .from(users)
      .innerJoin(organizations, eq(organizations.id, users.organizationId))
      .where(where)
      .orderBy(...orderBy)
      .limit(size)
      .offset(offset);
    const ids = rows.map((r) => r.id);
    const specs = ids.length
      ? await db.select({ userId: hospitalists.userId, specialty: hospitalists.specialty }).from(hospitalists).where(inArray(hospitalists.userId, ids))
      : [];
    const spec = new Map(specs.map((s) => [s.userId, s.specialty]));
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "dev.users_list",
      resourceType: "user",
      resourceId: null,
      details: { page, size, searched: !!q, ...(orgId != null ? { orgId } : {}) },
      riskLevel: "low",
    });
    res.json({
      page,
      size,
      total: Number(countRow?.n ?? 0),
      people: rows.map((r) => ({
        id: r.id,
        name: r.name,
        username: r.username,
        role: r.role,
        operatorRole: r.role === "developer" ? operatorRoleOf(r) : null,
        credential: r.credential,
        jobTitle: r.jobTitle ?? null,
        specialty: spec.get(r.id) ?? "",
        disabled: !!r.disabledAt,
        mustChangePassword: !!r.mustChangePassword,
        twoFactorEnabled: !!r.twoFactorEnabled,
        organizationId: r.organizationId,
        org: r.org,
        orgName: r.orgName,
      })),
    });
  });

  /* ── one hospital's audit trail, paged, in plain words ───────────────── */
  app.get("/api/dev/organizations/:id/trail", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const org = await storage().getOrganization(id);
    if (!org) return res.status(404).json({ error: "not_found" });
    const { page, size, offset } = pageParams(req, 100);
    const kind = String(req.query.kind ?? "audit") === "phi" ? "phi" : "audit";
    if (page === 1) {
      await appendAudit({
        organizationId: id,
        userId: me.id,
        action: "dev.audit_read",
        resourceType: "organization",
        resourceId: id,
        details: { orgId: id, kind },
        riskLevel: "medium",
      });
    }
    const db = getDb();
    const who = async (idsIn: Array<number | null>) => {
      const ids = [...new Set(idsIn.filter((x): x is number => x != null))];
      const found = ids.length ? await db.select({ id: users.id, name: users.displayName, role: users.role }).from(users).where(inArray(users.id, ids)) : [];
      return new Map(found.map((u) => [u.id, u]));
    };
    if (kind === "audit") {
      const [n] = await db.select({ n: sql<number>`count(*)` }).from(auditLogs).where(eq(auditLogs.organizationId, id));
      const rows = await db.select().from(auditLogs).where(eq(auditLogs.organizationId, id)).orderBy(desc(auditLogs.id)).limit(size).offset(offset);
      const names = await who(rows.flatMap((r) => [r.userId, r.subjectUserId]));
      return res.json({
        kind,
        page,
        size,
        total: Number(n?.n ?? 0),
        rows: rows.map((r) => {
          const actor = r.userId != null ? names.get(r.userId) : undefined;
          const subject = r.subjectUserId != null ? names.get(r.subjectUserId) : undefined;
          return {
            id: r.id,
            at: r.createdAt,
            who: r.userId == null ? "DocTurn (automatic)" : actor ? (actor.role === "developer" ? `${actor.name} (DocTurn)` : actor.name) : "A person no longer listed",
            viewingAs: subject ? subject.name : null,
            what: auditSentence(r.action),
            risk: r.riskLevel,
          };
        }),
      });
    }
    const [n] = await db.select({ n: sql<number>`count(*)` }).from(phiAccessLogs).where(eq(phiAccessLogs.organizationId, id));
    const rows = await db.select().from(phiAccessLogs).where(eq(phiAccessLogs.organizationId, id)).orderBy(desc(phiAccessLogs.id)).limit(size).offset(offset);
    const names = await who(rows.flatMap((r) => [r.userId, r.subjectUserId]));
    res.json({
      kind,
      page,
      size,
      total: Number(n?.n ?? 0),
      rows: rows.map((r) => {
        const actor = names.get(r.userId ?? -1);
        const subject = r.subjectUserId != null ? names.get(r.subjectUserId) : undefined;
        return {
          id: r.id,
          at: r.createdAt,
          who: actor ? (actor.role === "developer" ? `${actor.name} (DocTurn)` : actor.name) : "A person no longer listed",
          viewingAs: subject ? subject.name : null,
          what: PHI_WORDS[r.resource] ?? "Opened patient information",
          patientLinked: r.patientId != null,
        };
      }),
    });
  });

  /* ── hand-back export ────────────────────────────────────────────────── */
  app.get("/api/dev/organizations/:id/export", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const org = await storage().getOrganization(id);
    if (!org || isPlatformOrg(org)) return res.status(404).json({ error: "not_found" });
    // Filed HIGH in both trails BEFORE the data leaves: this is every
    // patient record of the hospital.
    for (const organizationId of [id, me.organizationId]) {
      await appendAudit({
        organizationId,
        userId: me.id,
        action: "dev.org_export",
        resourceType: "organization",
        resourceId: id,
        details: { orgId: id, code: org.code },
        riskLevel: "high",
      });
    }
    const zip = await buildHospitalExport(org);
    const stamp = todayIso();
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="docturn-${org.code}-export-${stamp}.zip"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(zip);
  });

  /* ── scheduled deletion (Owner only, via the operator gate) ──────────── */
  app.post("/api/dev/organizations/:id/schedule-deletion", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const org = await storage().getOrganization(id);
    if (!org) return res.status(404).json({ error: "not_found" });
    if (isPlatformOrg(org) || id === me.organizationId) return res.status(409).json({ error: "cannot_delete_own_org" });
    const typed = String((req.body ?? {}).confirmCode ?? "").trim().toUpperCase();
    if (!typed) return res.status(400).json({ error: "confirm_code_required", message: "Type the hospital code to confirm." });
    if (typed !== org.code.toUpperCase()) return res.status(400).json({ error: "confirm_code_mismatch", message: "That is not this hospital's code. Nothing was scheduled." });
    if (org.deletionDueAt) return res.json({ ok: true, alreadyScheduled: true, deletionDueAt: org.deletionDueAt });
    const updated = await scheduleDeletion(org, me.id);
    for (const organizationId of [id, me.organizationId]) {
      await appendAudit({
        organizationId,
        userId: me.id,
        action: "dev.org_deletion_scheduled",
        resourceType: "organization",
        resourceId: id,
        details: { code: org.code, graceDays: GRACE_DAYS, dueAt: updated.deletionDueAt },
        riskLevel: "high",
      });
    }
    res.json({ ok: true, deletionDueAt: updated.deletionDueAt, graceDays: GRACE_DAYS });
  });

  app.post("/api/dev/organizations/:id/cancel-deletion", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.id);
    if (id === null) return res.status(404).json({ error: "not_found" });
    const org = await storage().getOrganization(id);
    if (!org) return res.status(404).json({ error: "not_found" });
    if (!org.deletionDueAt) return res.json({ ok: true, wasScheduled: false });
    const updated = await cancelDeletion(org);
    for (const organizationId of [id, me.organizationId]) {
      await appendAudit({
        organizationId,
        userId: me.id,
        action: "dev.org_deletion_cancelled",
        resourceType: "organization",
        resourceId: id,
        details: { code: org.code },
        riskLevel: "high",
      });
    }
    res.json({ ok: true, wasScheduled: true, suspended: !!updated?.suspendedAt });
  });

  /* ── deleted hospitals' invoices (kept, numbers without gaps) ────────── */
  app.get("/api/dev/billing/retained-invoices", requireAuth, dev, async (req, res) => {
    const me = currentUser(req);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "dev.retained_invoices_read",
      resourceType: "platform",
      resourceId: null,
      details: {},
      riskLevel: "low",
    });
    const rows = await getDb().select().from(retainedInvoices).orderBy(asc(retainedInvoices.number));
    res.json({
      invoices: rows.map((r) => ({
        id: r.id,
        number: r.number,
        hospital: r.organizationName,
        hospitalCode: r.organizationCode,
        status: r.status,
        totalCents: r.totalCents,
        currency: r.currency,
        periodStart: r.periodStart,
        periodEnd: r.periodEnd,
        issuedAt: r.issuedAt,
        paidAt: r.paidAt,
        dueOn: r.dueOn,
        archivedAt: r.archivedAt,
      })),
    });
  });

  /* ── background jobs ─────────────────────────────────────────────────── */
  app.get("/api/dev/jobs", requireAuth, dev, async (_req, res) => {
    const rows = await listJobHealth();
    res.json({
      jobs: rows.map((j) => ({
        name: j.name,
        label: JOB_LABELS[j.name] ?? "Background task",
        lastSuccessAt: j.lastSuccessAt,
        lastFailureAt: j.lastFailureAt,
        failuresInARow: j.failuresSinceSuccess,
        totalFailures: j.totalFailures,
        ok: j.failuresSinceSuccess === 0,
      })),
    });
  });

  /* ── settings that only the hosting dashboard can change ─────────────── */
  app.get("/api/dev/hosting-settings", requireAuth, dev, (_req, res) => {
    res.json({ where: HOSTING_WHERE, settings: hostingSettings() });
  });
}

const PHI_WORDS: Record<string, string> = {
  "conversation-messages": "Opened a conversation",
  conversations: "Looked at the conversation list",
  patients: "Looked at the patient list",
  patient: "Opened a patient",
  board: "Looked at the patient board",
};

async function activeOwnerCount(): Promise<number> {
  const rows = await getDb()
    .select({ id: users.id, operatorRole: users.operatorRole, role: users.role })
    .from(users)
    .where(and(eq(users.role, "developer"), isNull(users.disabledAt)));
  return rows.filter((r) => operatorRoleOf(r) === "owner").length;
}
export { activeOwnerCount };

/** The hand-back archive: one CSV per kind of record plus a short read-me. */
export async function buildHospitalExport(org: Organization): Promise<Buffer> {
  const db = getDb();
  const id = org.id;
  const ppl = await db.select().from(users).where(eq(users.organizationId, id)).orderBy(asc(users.id));
  const pts = await db.select().from(patients).where(eq(patients.organizationId, id)).orderBy(asc(patients.id));
  const convs = await db.select().from(conversations).where(eq(conversations.organizationId, id)).orderBy(asc(conversations.id));
  const msgs = await db.select().from(messages).where(eq(messages.organizationId, id)).orderBy(asc(messages.id));
  const cons = await db.select().from(patientConsults).where(eq(patientConsults.organizationId, id)).orderBy(asc(patientConsults.id));
  const asg = await db.select().from(assignments).where(eq(assignments.organizationId, id)).orderBy(asc(assignments.id));
  const aud = await db.select().from(auditLogs).where(eq(auditLogs.organizationId, id)).orderBy(asc(auditLogs.id));
  const phi = await db.select().from(phiAccessLogs).where(eq(phiAccessLogs.organizationId, id)).orderBy(asc(phiAccessLogs.id));
  const inv = await db.select().from(billingInvoices).where(eq(billingInvoices.organizationId, id)).orderBy(asc(billingInvoices.number));
  const files = [
    {
      name: "people.csv",
      data: toCsv(
        ppl.map((u) => ({ id: u.id, name: u.displayName, username: u.username, role: u.role, credential: u.credential, job_title: u.jobTitle, phone: u.phone, deactivated_at: u.disabledAt, created_at: u.createdAt })),
        ["id", "name", "username", "role", "credential", "job_title", "phone", "deactivated_at", "created_at"],
      ),
    },
    { name: "patients.csv", data: toCsv(pts as unknown as Array<Record<string, unknown>>) },
    {
      name: "conversations.csv",
      data: toCsv(convs.map((c) => ({ id: c.id, type: c.type, name: c.name, participant_ids: (c.participantIds ?? []).join(" "), patient_id: c.patientId, created_at: c.createdAt })), ["id", "type", "name", "participant_ids", "patient_id", "created_at"]),
    },
    {
      name: "messages.csv",
      data: toCsv(msgs.map((m) => ({ id: m.id, conversation_id: m.conversationId, sender_id: m.senderId, priority: m.priority, content: m.content, created_at: m.createdAt, recalled_at: m.deletedAt })), ["id", "conversation_id", "sender_id", "priority", "content", "created_at", "recalled_at"]),
    },
    { name: "consults.csv", data: toCsv(cons as unknown as Array<Record<string, unknown>>) },
    { name: "assignments.csv", data: toCsv(asg as unknown as Array<Record<string, unknown>>) },
    {
      name: "audit-trail.csv",
      data: toCsv(aud.map((a) => ({ id: a.id, at: a.createdAt, user_id: a.userId, viewing_as_user_id: a.subjectUserId, action: a.action, description: auditSentence(a.action), resource_type: a.resourceType, resource_id: a.resourceId, risk: a.riskLevel, details: a.details })), ["id", "at", "user_id", "viewing_as_user_id", "action", "description", "resource_type", "resource_id", "risk", "details"]),
    },
    {
      name: "patient-record-access.csv",
      data: toCsv(phi.map((p) => ({ id: p.id, at: p.createdAt, user_id: p.userId, viewing_as_user_id: p.subjectUserId, what: p.resource, record_id: p.resourceId, patient_id: p.patientId, method: p.method })), ["id", "at", "user_id", "viewing_as_user_id", "what", "record_id", "patient_id", "method"]),
    },
    {
      name: "invoices.csv",
      data: toCsv(inv.map((i) => ({ number: i.number, status: i.status, period_start: i.periodStart, period_end: i.periodEnd, currency: i.currency, total_cents: i.totalCents, issued_at: i.issuedAt, due_on: i.dueOn, paid_at: i.paidAt })), ["number", "status", "period_start", "period_end", "currency", "total_cents", "issued_at", "due_on", "paid_at"]),
    },
    {
      name: "README.txt",
      data: [
        `DocTurn data export for ${org.name} (hospital code ${org.code})`,
        `Made ${new Date().toISOString()}.`,
        "",
        "Each .csv file opens in Excel, Numbers or Google Sheets.",
        "people.csv: every account. patients.csv: every patient record. conversations.csv and messages.csv: secure messages.",
        "consults.csv and assignments.csv: consult requests and patient hand-offs. audit-trail.csv: who did what.",
        "patient-record-access.csv: who opened which patient record. invoices.csv: DocTurn's invoices to the hospital.",
        "The *_id columns refer to the id column of people.csv, patients.csv or conversations.csv.",
        "",
        "This file contains patient information. Store and send it only as your hospital's policy allows.",
        "",
      ].join("\r\n"),
    },
  ];
  return buildZip(files);
}

/* ── hosting settings ────────────────────────────────────────────────────── */
const HOSTING_WHERE =
  "These are set where DocTurn is hosted (for Render: dashboard.render.com, open the DocTurn service, then Environment). After saving, the service restarts by itself.";

interface HostingSetting {
  label: string;
  purpose: string;
  setting: string;
  set: boolean;
  needed: "required" | "recommended" | "optional";
}

function isSet(...names: string[]): boolean {
  return names.every((n) => !!(process.env[n] ?? "").trim());
}

export function hostingSettings(): HostingSetting[] {
  return [
    { label: "Web address people sign in at", purpose: "Used in welcome packs and links. Without it the console uses the address you are on.", setting: "PUBLIC_BASE_URL", set: isSet("PUBLIC_BASE_URL"), needed: "recommended" },
    { label: "Database", purpose: "Where all data is stored. Without it data lives on the server's own disk.", setting: "DATABASE_URL", set: isSet("DATABASE_URL"), needed: "required" },
    { label: "Owner account password", purpose: "The password of the 'dev' owner account on a live server.", setting: "PLATFORM_ADMIN_PASSWORD", set: isSet("PLATFORM_ADMIN_PASSWORD"), needed: "required" },
    { label: "Encryption key for hospital connections", purpose: "Protects saved sign-in secrets for single sign-on and other connections.", setting: "INTEGRATION_KEY", set: isSet("INTEGRATION_KEY"), needed: "required" },
    { label: "Card payments (Stripe)", purpose: "Lets hospitals pay invoices by card.", setting: "STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET", set: isSet("STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"), needed: "optional" },
    { label: "Text messages (Twilio)", purpose: "Sends text-message alerts and sign-in codes.", setting: "TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER", set: isSet("TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"), needed: "optional" },
    { label: "Phone notifications", purpose: "Lets the app notify phones when it is closed.", setting: "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY", set: isSet("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"), needed: "recommended" },
    { label: "Demo access key", purpose: "Closes the public demo to people without the key.", setting: "DEMO_ACCESS_KEY", set: isSet("DEMO_ACCESS_KEY"), needed: "optional" },
    { label: "Amion on-call schedules", purpose: "Reads on-call schedules from Amion.", setting: "AMION_OCS_URL", set: isSet("AMION_OCS_URL"), needed: "optional" },
    { label: "Real patient data switch", purpose: "Not set means demo mode with made-up patients, which must stay until real hospitals go live.", setting: "SYNTHETIC_DATA", set: isSet("SYNTHETIC_DATA"), needed: "optional" },
  ];
}
