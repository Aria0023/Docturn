import type { Express } from "express";
import { z } from "zod";
import {
  CAPABILITIES,
  capabilityDef,
  effectiveRoles,
  removableRoles,
} from "@shared/permissions";
import { ROLES, type Role } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { MFA_REQUIRED_MODULE } from "../auth.js";
import { getRestrictions, saveRestrictions } from "../capabilities.js";
import { isModuleEnabled, setModule } from "../modules.js";
import {
  clientIp,
  describePasswordPolicy,
  getOrgSecurity,
  ipAllowed,
  MAX_ALLOW_LIST_ENTRIES,
  normalizeCidr,
  PASSWORD_POLICY_BOUNDS,
  passwordPolicySchema,
  saveOrgSecurity,
  type OrgSecurity,
} from "../org-security.js";
import { targetOrg } from "../org-target.js";
import { requireAuth, requireRole } from "../rbac.js";
import { getRetentionStatus, summarizeRetention } from "../services/retention.js";

/**
 * An organization's sign-in security and its role restrictions.
 *
 *   GET /api/org/security[?orgId=]                password policy, MFA scope, network allow-list, retention
 *   PUT /api/org/security[?orgId=]                any of { password, mfa, ipAllowList }
 *   GET /api/permissions[?orgId=]                 the capability matrix (shared/permissions.ts) + this org's removals
 *   PUT /api/permissions/restrictions[?orgId=]    { capability, role, removed }
 *
 * Director (own organization) and developer (any organization —
 * server/org-target.ts; anyone else naming another organization gets 404).
 * Every change is audited in the TARGET organization's trail, naming who made
 * it. Enforcement is elsewhere: server/org-security.ts (password policy,
 * network gate), server/auth.ts (MFA gate, sign-in) and
 * server/capabilities.ts (requireCapability on the routes).
 */
const SECURITY_ROLES = ["director", "developer"] as const;
const MATRIX_ROLES = ["director", "er_director", "developer"] as const;

const ROLE_LABELS: Record<Role, string> = {
  director: "Hospitalist director",
  er_director: "ER director",
  er_doctor: "ER physician",
  hospitalist: "Hospitalist",
  staff: "Nurse / staff",
  developer: "Developer (operator)",
};

const securityBody = z
  .object({
    password: passwordPolicySchema.optional(),
    mfa: z.enum(["off", "privileged", "everyone"]).optional(),
    ipAllowList: z.array(z.string().max(64)).max(MAX_ALLOW_LIST_ENTRIES).optional(),
  })
  .strict();

const restrictionBody = z
  .object({
    capability: z.string().min(1).max(64),
    role: z.enum(ROLES),
    removed: z.boolean(),
  })
  .strict();

export function registerOrgSecurityRoutes(app: Express) {
  async function securityView(req: Parameters<typeof clientIp>[0], orgId: number, sec: OrgSecurity, role: string) {
    const mfaOn = await isModuleEnabled(orgId, MFA_REQUIRED_MODULE);
    const ip = clientIp(req);
    return {
      orgId,
      password: sec.password,
      passwordLimits: PASSWORD_POLICY_BOUNDS,
      passwordDescription: describePasswordPolicy(sec.password),
      // The module is the on/off master; the scope says who it covers.
      mfa: {
        value: mfaOn ? sec.mfaScope : "off",
        moduleOn: mfaOn,
        scope: sec.mfaScope,
        // Switching the requirement itself on or off is the operator's.
        canSwitch: role === "developer",
      },
      ipAllowList: sec.ipAllowList,
      ipAllowListMax: MAX_ALLOW_LIST_ENTRIES,
      yourIp: ip,
      yourIpAllowed: ipAllowed(ip, sec.ipAllowList),
      // Read-only here; written through PATCH /api/settings/org[?orgId=].
      retention: {
        ...summarizeRetention(await getRetentionStatus(orgId)),
        moduleOn: await isModuleEnabled(orgId, "ops.retention"),
      },
    };
  }

  app.get("/api/org/security", requireAuth, requireRole(...SECURITY_ROLES), async (req, res) => {
    const t = await targetOrg(req, res);
    if (!t) return;
    res.setHeader("Cache-Control", "no-store");
    res.json(await securityView(req, t.org.id, await getOrgSecurity(t.org.id), t.me.role));
  });

  app.put("/api/org/security", requireAuth, requireRole(...SECURITY_ROLES), async (req, res) => {
    const parsed = securityBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const t = await targetOrg(req, res);
    if (!t) return;
    const { me } = t;
    const orgId = t.org.id;
    const current = await getOrgSecurity(orgId);
    const next: OrgSecurity = { password: { ...current.password }, mfaScope: current.mfaScope, ipAllowList: [...current.ipAllowList] };
    const changed: string[] = [];

    if (parsed.data.password) {
      next.password = parsed.data.password;
      changed.push("password");
    }

    let moduleTo: boolean | null = null;
    if (parsed.data.mfa !== undefined) {
      const mfaOn = await isModuleEnabled(orgId, MFA_REQUIRED_MODULE);
      const wantOn = parsed.data.mfa !== "off";
      if (wantOn !== mfaOn) {
        // The requirement itself is a feature module: only the operator
        // switches it. A director chooses who it covers while it is on.
        if (me.role !== "developer") return res.status(403).json({ error: "developer_only", field: "mfa" });
        moduleTo = wantOn;
      }
      if (wantOn) next.mfaScope = parsed.data.mfa as "privileged" | "everyone";
      changed.push("mfa");
    }

    if (parsed.data.ipAllowList !== undefined) {
      const list: string[] = [];
      for (const entry of parsed.data.ipAllowList) {
        if (!entry.trim()) continue;
        const cidr = normalizeCidr(entry);
        if (!cidr) return res.status(400).json({ error: "invalid_cidr", entry: entry.slice(0, 64) });
        if (!list.includes(cidr)) list.push(cidr);
      }
      // A director may not save a list that would shut out the address they
      // are saving it from. The operator may (their own access to a hospital
      // is the audited portal, which the network gate exempts) — unless it is
      // the operator's OWN organization's list.
      const borrowed = typeof (req.session as { impersonatorId?: unknown } | undefined)?.impersonatorId === "number";
      const operatorForTenant = (me.role === "developer" && t.cross) || borrowed;
      if (list.length > 0 && !operatorForTenant && !ipAllowed(clientIp(req), list)) {
        return res.status(409).json({ error: "would_lock_you_out", yourIp: clientIp(req) });
      }
      next.ipAllowList = list;
      changed.push("ipAllowList");
    }

    if (changed.length === 0) return res.status(400).json({ error: "validation_error" });
    const saved = await saveOrgSecurity(orgId, next, me.id);
    if (moduleTo !== null) {
      await setModule(orgId, MFA_REQUIRED_MODULE, moduleTo, me.id);
      await appendAudit({
        organizationId: orgId,
        userId: me.id,
        action: "module.toggle",
        resourceType: "organization",
        resourceId: orgId,
        details: { orgId, id: MFA_REQUIRED_MODULE, enabled: moduleTo },
        riskLevel: "medium",
      });
    }
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "org.security_set",
      resourceType: "organization",
      resourceId: orgId,
      // Settings only. The allow-list itself is not copied into the trail —
      // how many entries, never which networks.
      details: {
        changed,
        ...(changed.includes("password") ? { password: saved.password } : {}),
        ...(changed.includes("mfa") ? { mfa: parsed.data.mfa } : {}),
        ...(changed.includes("ipAllowList") ? { ipEntries: saved.ipAllowList.length } : {}),
        ...(t.cross ? { byOperator: true } : {}),
      },
      riskLevel: changed.includes("ipAllowList") || changed.includes("mfa") ? "high" : "medium",
    });
    res.json(await securityView(req, orgId, saved, me.role));
  });

  /* ── roles & permissions ─────────────────────────────────────────────── */

  app.get("/api/permissions", requireAuth, requireRole(...MATRIX_ROLES), async (req, res) => {
    const t = await targetOrg(req, res);
    if (!t) return;
    const restrictions = await getRestrictions(t.org.id);
    res.json({
      orgId: t.org.id,
      org: { id: t.org.id, code: t.org.code, name: t.org.name },
      canEdit: t.me.role === "director" || t.me.role === "developer",
      roles: ROLES.map((id) => ({ id, label: ROLE_LABELS[id] })),
      capabilities: CAPABILITIES.map((c) => ({
        id: c.id,
        group: c.group,
        label: c.label,
        does: c.does,
        // What the code allows — the ceiling.
        roles: c.roles,
        restrictable: !!c.restrictable,
        removable: removableRoles(c),
        // What THIS organization took away, and what is left.
        removed: restrictions[c.id] ?? [],
        effective: effectiveRoles(c, restrictions),
        routes: c.routes.map((r) => `${r.method} ${r.path.split("?")[0]}`),
      })),
    });
  });

  app.put("/api/permissions/restrictions", requireAuth, requireRole(...SECURITY_ROLES), async (req, res) => {
    const parsed = restrictionBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const t = await targetOrg(req, res);
    if (!t) return;
    const { me } = t;
    const orgId = t.org.id;
    const def = capabilityDef(parsed.data.capability);
    if (!def) return res.status(404).json({ error: "unknown_capability" });
    // Only ever narrower than the code: the role must hold the capability by
    // default and must not be one that can never lose it.
    if (!removableRoles(def).includes(parsed.data.role)) {
      return res.status(400).json({ error: "not_removable", capability: def.id, role: parsed.data.role });
    }
    const current = await getRestrictions(orgId);
    const set = new Set(current[def.id] ?? []);
    if (parsed.data.removed) set.add(parsed.data.role);
    else set.delete(parsed.data.role);
    const saved = await saveRestrictions(orgId, { ...current, [def.id]: [...set] }, me.id);
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: parsed.data.removed ? "org.capability_removed" : "org.capability_restored",
      resourceType: "organization",
      resourceId: orgId,
      details: { capability: def.id, role: parsed.data.role, ...(t.cross ? { byOperator: true } : {}) },
      riskLevel: "high",
    });
    res.json({ orgId, capability: def.id, removed: saved[def.id] ?? [], effective: effectiveRoles(def, saved) });
  });
}
