import type { Express } from "express";
import { z } from "zod";
import { appendAudit } from "../audit.js";
import { requireAuth, requireRole } from "../rbac.js";
import { newScimToken, scimBaseUrl, scimTokenHash } from "../scim/auth.js";
import { SCIM_ASSIGNABLE_ROLES } from "../scim/schemas.js";
import { storage } from "../storage.js";
import { targetOrg } from "../org-target.js";

/**
 * SCIM token management (E2.2, module `enterprise.scim` — the GATE_TABLE
 * answers 404 while it is off). A director creates the bearer token their
 * identity provider will use, sees it ONCE, and can revoke it; the row keeps
 * `created_at`, `last_used_at` and `revoked_at` so they can tell whether the
 * connector is alive.
 *
 * Every route takes `?orgId=` (server/org-target.ts): a developer may manage
 * a hospital's tokens on its behalf — the module is measured against THAT
 * hospital and the audit rows land in its trail naming the operator; anyone
 * else naming another organization gets 404.
 */
const MODULE = "enterprise.scim";
// Each route is also served under /api/dev/org/…: the operator's path, outside
// the central module gate (which measures the CALLER's organization — the
// platform organization for an operator). Both paths run the same handler,
// whose own check measures the TARGET organization's module.

const labelSchema = z.object({ label: z.string().trim().min(1).max(80) }).strict();
const TOKEN_ROLES = ["director", "developer"] as const;

export function registerScimTokenRoutes(app: Express) {
  app.get(["/api/org/scim-tokens", "/api/dev/org/scim-tokens"], requireAuth, requireRole(...TOKEN_ROLES), async (req, res) => {
    const t = await targetOrg(req, res, { module: MODULE });
    if (!t) return;
    const rows = await storage().listScimTokens(t.org.id);
    res.json({
      orgId: t.org.id,
      // What the identity provider is pointed at. Derived from this request
      // (or PUBLIC_BASE_URL) — a display value, never a security decision.
      baseUrl: scimBaseUrl(req),
      assignableRoles: SCIM_ASSIGNABLE_ROLES,
      tokens: rows.map((t) => ({
        id: t.id,
        label: t.label,
        createdAt: t.createdAt,
        createdBy: t.createdBy,
        lastUsedAt: t.lastUsedAt,
        revokedAt: t.revokedAt,
        active: !t.revokedAt,
      })),
    });
  });

  // Created ONCE: the token is in this response and nowhere else, ever.
  app.post(["/api/org/scim-tokens", "/api/dev/org/scim-tokens"], requireAuth, requireRole(...TOKEN_ROLES), async (req, res) => {
    const parsed = labelSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const t = await targetOrg(req, res, { module: MODULE });
    if (!t) return;
    const { me } = t;
    const orgId = t.org.id;
    const existing = await storage().listScimTokens(orgId);
    if (existing.filter((t) => !t.revokedAt).length >= 5) {
      return res.status(409).json({ error: "too_many_tokens" });
    }
    const token = newScimToken();
    const row = await storage().createScimToken({
      organizationId: orgId,
      tokenHash: scimTokenHash(token),
      label: parsed.data.label,
      createdBy: me.id,
    });
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "scim.token_create",
      resourceType: "scim_token",
      resourceId: row.id,
      // The label is the director's own free text — never exported, and not
      // put in the audit row either (ids and actions only).
      details: t.cross ? { byOperator: true } : {},
      riskLevel: "high",
    });
    res.status(201).json({
      // Shown once. The server keeps only a SHA-256 of it.
      token,
      id: row.id,
      label: row.label,
      createdAt: row.createdAt,
      baseUrl: scimBaseUrl(req),
    });
  });

  app.delete(["/api/org/scim-tokens/:id", "/api/dev/org/scim-tokens/:id"], requireAuth, requireRole(...TOKEN_ROLES), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: "not_found" });
    const t = await targetOrg(req, res, { module: MODULE });
    if (!t) return;
    const { me } = t;
    const orgId = t.org.id;
    const revoked = await storage().revokeScimToken(orgId, id);
    if (!revoked) {
      // Already revoked, or another tenant's id: one answer either way.
      const mine = (await storage().listScimTokens(orgId)).find((row) => row.id === id);
      if (!mine) return res.status(404).json({ error: "not_found" });
      return res.json({ ok: true, id, alreadyRevoked: true });
    }
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "scim.token_revoke",
      resourceType: "scim_token",
      resourceId: id,
      details: t.cross ? { byOperator: true } : {},
      riskLevel: "high",
    });
    res.json({ ok: true, id });
  });
}
