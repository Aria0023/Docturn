import { broadcastModulesChange } from "../services/notifications.js";
import type { Express } from "express";
import { MODULES, MODULE_IDS } from "@shared/modules";
import { PLATFORM_ORG_CODE, type Organization } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { getModules, setModule } from "../modules.js";
import { buildCard, integrationForModule } from "../integrations/registry.js";
import { notReadyBody } from "./integrations.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { storage } from "../storage.js";

/**
 * Feature modules — "add and remove functions with a click" from the developer
 * console. Enforcement lives in server/modules.ts (moduleGate); these routes
 * only READ the effective map and let a developer flip one switch per org.
 *
 *   GET   /api/modules                 any signed-in user → own org's map + registry
 *   GET   /api/dev/modules/:orgId      developer, or a director for THEIR org
 *   PATCH /api/dev/modules/:orgId      developer only  { id, enabled }
 *   GET   /api/dev/modules-all         developer only  → hospitals + how many have each module on
 *   POST  /api/dev/modules-all         developer only  { id, enabled } → every hospital
 */
export function registerModuleRoutes(app: Express) {
  app.get("/api/modules", requireAuth, async (req, res) => {
    const me = currentUser(req);
    res.json({
      orgId: me.organizationId,
      modules: await getModules(me.organizationId),
      registry: MODULES,
    });
  });

  app.get("/api/dev/modules/:orgId", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const orgId = Number(req.params.orgId);
    if (!Number.isFinite(orgId)) return res.status(400).json({ error: "validation_error" });
    // Directors may read their own org's switches; only developers see others.
    const canRead =
      me.role === "developer" ||
      ((me.role === "director" || me.role === "er_director") && me.organizationId === orgId);
    if (!canRead) return res.status(403).json({ error: "forbidden" });
    const org = await storage().getOrganization(orgId);
    if (!org) return res.status(404).json({ error: "not_found" });
    // A developer reading a tenant's switches is a cross-tenant read: one
    // ids-only row in that tenant's trail, before the read. A director's
    // own-org read is not.
    if (me.role === "developer") {
      await appendAudit({
        organizationId: orgId,
        userId: me.id,
        action: "dev.modules_read",
        resourceType: "organization",
        resourceId: orgId,
        details: { orgId },
        riskLevel: "low",
      });
    }
    res.json({ orgId, modules: await getModules(orgId), registry: MODULES });
  });

  app.patch(
    "/api/dev/modules/:orgId",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const orgId = Number(req.params.orgId);
      if (!Number.isFinite(orgId)) return res.status(400).json({ error: "validation_error" });
      const b = (req.body ?? {}) as { id?: unknown; enabled?: unknown };
      const id = typeof b.id === "string" ? b.id : "";
      if (!MODULE_IDS.includes(id)) return res.status(400).json({ error: "unknown_module" });
      if (typeof b.enabled !== "boolean") return res.status(400).json({ error: "validation_error" });
      const org = await storage().getOrganization(orgId);
      if (!org) return res.status(404).json({ error: "not_found" });
      const outcome = await applyModuleSwitch(org, id, b.enabled, me.id);
      if (!outcome.ok) return res.status(409).json(outcome.body);
      const modules = outcome.modules;
      res.json({ orgId, modules, registry: MODULES });
    },
  );

  // "Apply to all organizations": what the confirm dialog shows — every
  // hospital and, per module, in how many of them it is on right now.
  app.get("/api/dev/modules-all", requireAuth, requireRole("developer"), async (_req, res) => {
    const orgs = await tenantOrgs();
    const on: Record<string, number> = {};
    for (const id of MODULE_IDS) on[id] = 0;
    for (const org of orgs) {
      const map = await getModules(org.id);
      for (const id of MODULE_IDS) if (map[id] !== false) on[id] = (on[id] ?? 0) + 1;
    }
    res.json({
      organizations: orgs.map((o) => ({ id: o.id, code: o.code, name: o.name })),
      on,
      registry: MODULES,
    });
  });

  // One switch for EVERY hospital (never the platform organization): the same
  // rule as the single-organization PATCH above, applied organization by
  // organization. An organization the rule refuses (an integration that is
  // not configured there) is skipped and reported with its reason — the rest
  // still change. One audit row per organization changed, in its own trail.
  app.post("/api/dev/modules-all", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const b = (req.body ?? {}) as { id?: unknown; enabled?: unknown };
    const id = typeof b.id === "string" ? b.id : "";
    if (!MODULE_IDS.includes(id)) return res.status(400).json({ error: "unknown_module" });
    if (typeof b.enabled !== "boolean") return res.status(400).json({ error: "validation_error" });
    const applied: Array<{ orgId: number; code: string; changed: boolean }> = [];
    const skipped: Array<{ orgId: number; code: string; reason: string }> = [];
    for (const org of await tenantOrgs()) {
      const before = (await getModules(org.id))[id] !== false;
      const outcome = await applyModuleSwitch(org, id, b.enabled, me.id, { all: true });
      if (outcome.ok) applied.push({ orgId: org.id, code: org.code, changed: before !== b.enabled });
      else skipped.push({ orgId: org.id, code: org.code, reason: String(outcome.body.error) });
    }
    res.json({ id, enabled: b.enabled, applied, skipped });
  });
}

/** Every hospital — the platform organization is never part of "all". */
async function tenantOrgs(): Promise<Organization[]> {
  return (await storage().listOrganizations()).filter((o) => o.code.toUpperCase() !== PLATFORM_ORG_CODE);
}

/**
 * Flip ONE module for ONE organization under the developer console's rule,
 * and audit it there. The single place both the per-organization PATCH and
 * "apply to all" go through, so they cannot disagree.
 */
async function applyModuleSwitch(
  org: Organization,
  id: string,
  enabled: boolean,
  actorId: number,
  extra: Record<string, unknown> = {},
): Promise<{ ok: true; modules: Record<string, boolean> } | { ok: false; body: Record<string, unknown> }> {
  // An integration's gating module follows the same rule as Settings →
  // Integrations: it cannot be switched ON while the integration is not
  // configured (or, for OpenAI, has no BAA attestation).
  const integration = integrationForModule(id);
  if (integration && enabled) {
    const card = await buildCard(storage(), integration, org);
    if (!card.canEnable) return { ok: false, body: notReadyBody(card) };
  }
  const modules = await setModule(org.id, id, enabled, actorId);
  broadcastModulesChange(org.id);
  await appendAudit({
    organizationId: org.id,
    userId: actorId,
    action: "module.toggle",
    resourceType: "organization",
    resourceId: org.id,
    details: { orgId: org.id, id, enabled, ...extra },
    riskLevel: "medium",
  });
  return { ok: true, modules };
}
