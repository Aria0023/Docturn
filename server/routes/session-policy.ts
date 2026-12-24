import type { Express } from "express";
import { sessionPolicySchema, type User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { restampSession, revokeOneSession } from "../auth.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import {
  effectiveFrom,
  invalidateSessionPolicy,
  SESSION_POLICY_BOUNDS,
  sidHashOf,
  storedSessionPolicy,
} from "../session-policy.js";
import { storage } from "../storage.js";
import { targetOrg } from "../org-target.js";

/**
 * The director's session-policy card and "sign out everywhere"
 * (E2 — module `enterprise.sessionPolicy`; GATE_TABLE answers 404 while it is
 * off). The enforcement itself is server/session-policy.ts (every `/api`
 * request and the WebSocket upgrade) and server/auth.ts
 * (`resolveSessionUser`, for the per-user epoch).
 *
 * The three card routes take `?orgId=` (server/org-target.ts): a developer
 * may set a hospital's policy on its behalf — the module is then measured
 * against THAT hospital and the audit row lands in its trail naming the
 * operator; anyone else naming another organization gets 404.
 */
const MODULE = "enterprise.sessionPolicy";
/**
 * The card is served on two paths. The central module gate (server/modules.ts
 * GATE_TABLE) measures /api/org/session-policy against the CALLER's
 * organization — for the operator that is the platform organization, which
 * says nothing about the hospital being configured. /api/dev/org/… is the
 * operator's path: outside that table, so the only module check is the one
 * each handler makes against the TARGET (targetOrg { module }), which both
 * paths run.
 */
const CARD_PATHS = ["/api/org/session-policy", "/api/dev/org/session-policy"];

const POLICY_ROLES = ["director", "developer"] as const;

/**
 * End every session of `userId` except, optionally, the one making the
 * request. Two mechanisms on purpose:
 *   • users.sessions_revoked_at — the DURABLE one: every session issued
 *     before this moment stops resolving on its next HTTP request and at the
 *     socket upgrade, on every instance, and keeps doing so even if the
 *     module is switched off afterwards;
 *   • the live transports are closed NOW (revokeOneSession), so a socket does
 *     not sit open until its next reconnect.
 * The `user_sessions` rows are marked too, so the registry does not count a
 * dead session towards the person's maximum.
 */
async function signOutEverywhere(
  target: Pick<User, "id" | "organizationId">,
  opts: {
    keepSessionId?: string;
    /**
     * The revocation reason recorded on the registry rows and sent to the live
     * sockets. Defaults to "sign_out_everywhere"; a remote device wipe
     * (server/routes/accounts.ts) REUSES this same durable+live path with
     * "remote_wipe" so the lost device's sign-in screen can say it was remote.
     */
    reason?: "sign_out_everywhere" | "remote_wipe";
  },
): Promise<number> {
  const at = new Date();
  const reason = opts.reason ?? "sign_out_everywhere";
  const keepHash = opts.keepSessionId ? sidHashOf(opts.keepSessionId) : undefined;
  // The DURABLE epoch first: if anything fails after this, the sessions are
  // still over. Marking the registry rows is only bookkeeping for the
  // maximum-concurrent count AND so the "My devices" list drops them.
  await storage().setUserSessionsRevokedAt(target.id, at);
  const ended = await storage().revokeUserSessions(target.id, reason, keepHash);
  revokeOneSession({
    userId: target.id,
    ...(opts.keepSessionId ? { exceptSessionId: opts.keepSessionId } : {}),
    reason,
  });
  return ended;
}

export function registerSessionPolicyRoutes(app: Express) {
  // The card: what is stored, what is in force, and the bounds it may choose
  // inside — all from the server, so the card can never offer a value the
  // server would clamp.
  app.get(CARD_PATHS, requireAuth, requireRole(...POLICY_ROLES), async (req, res) => {
    const t = await targetOrg(req, res, { module: MODULE });
    if (!t) return;
    const stored = await storedSessionPolicy(t.org.id);
    res.json({
      orgId: t.org.id,
      stored: !!stored,
      policy: stored ?? { idleMinutes: null, maxConcurrent: null, absoluteHours: null },
      effective: effectiveFrom(stored),
      limits: SESSION_POLICY_BOUNDS,
    });
  });

  app.put(CARD_PATHS, requireAuth, requireRole(...POLICY_ROLES), async (req, res) => {
    const parsed = sessionPolicySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const t = await targetOrg(req, res, { module: MODULE });
    if (!t) return;
    const { me } = t;
    const orgId = t.org.id;
    const current = await storedSessionPolicy(orgId);
    const next = {
      idleMinutes: parsed.data.idleMinutes !== undefined ? parsed.data.idleMinutes : current?.idleMinutes ?? null,
      maxConcurrent: parsed.data.maxConcurrent !== undefined ? parsed.data.maxConcurrent : current?.maxConcurrent ?? null,
      absoluteHours: parsed.data.absoluteHours !== undefined ? parsed.data.absoluteHours : current?.absoluteHours ?? null,
    };
    await storage().upsertOrgSessionPolicy({
      organizationId: orgId,
      idleMinutes: next.idleMinutes,
      maxConcurrent: next.maxConcurrent,
      absoluteHours: next.absoluteHours,
      updatedBy: me.id,
    });
    invalidateSessionPolicy(orgId);
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "org.session_policy_set",
      resourceType: "organization",
      resourceId: orgId,
      details: { ...next, ...(t.cross ? { byOperator: true } : {}) },
      riskLevel: "medium",
    });
    res.json({ orgId, stored: true, policy: next, effective: effectiveFrom(next), limits: SESSION_POLICY_BOUNDS });
  });

  // Back to the platform default (today's 15-minute idle timeout, no session
  // cap, no absolute maximum).
  app.delete(CARD_PATHS, requireAuth, requireRole(...POLICY_ROLES), async (req, res) => {
    const t = await targetOrg(req, res, { module: MODULE });
    if (!t) return;
    const { me } = t;
    const orgId = t.org.id;
    const existed = await storage().deleteOrgSessionPolicy(orgId);
    invalidateSessionPolicy(orgId);
    if (existed) {
      await appendAudit({
        organizationId: orgId,
        userId: me.id,
        action: "org.session_policy_cleared",
        resourceType: "organization",
        resourceId: orgId,
        details: t.cross ? { byOperator: true } : {},
        riskLevel: "medium",
      });
    }
    res.json({ orgId, stored: false, policy: { idleMinutes: null, maxConcurrent: null, absoluteHours: null }, effective: effectiveFrom(null), limits: SESSION_POLICY_BOUNDS });
  });

  // Self-service: "sign out everywhere else". THIS session continues — it is
  // re-stamped with an issue time after the epoch, exactly as a self-service
  // password change re-stamps it.
  app.post("/api/account/sessions/revoke-all", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const ended = await signOutEverywhere(me, { keepSessionId: req.sessionID });
    const fresh = (await storage().getUserById(me.id)) ?? me;
    await restampSession(req, fresh as User);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "auth.sign_out_everywhere",
      resourceType: "user",
      resourceId: me.id,
      details: { self: true, sessionsEnded: ended },
      riskLevel: "medium",
    });
    res.json({ ok: true, sessionsEnded: ended });
  });
}

export { signOutEverywhere };
