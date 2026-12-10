/**
 * Organization suspension — the operator's switch that takes ONE hospital off
 * the platform without deleting anything (developer console → Organizations).
 *
 * The state is two columns on the organization row (suspended_at,
 * suspended_reason). While suspended_at is set:
 *   • nobody in the org can sign in — password, second factor, single sign-on
 *     or a demo token (server/auth.ts, routes/mfa.ts, the serializeUser
 *     chokepoint every req.login passes through);
 *   • its existing sessions stop resolving on their next request and at the
 *     WebSocket upgrade (server/auth.ts resolveSessionUser), and were ended
 *     durably at the moment of suspension (users.sessions_revoked_at), so a
 *     cookie that was live then never comes back after reactivation;
 *   • its SCIM tokens (server/scim/auth.ts) and its ADT feed token
 *     (server/routes/adt.ts) are refused.
 * The ONE way in is the operator's own audited portal (POST
 * /api/dev/impersonate, /api/dev/manage-org): a borrowed session resolves in a
 * suspended org so the operator can inspect it. The platform org is never
 * suspended (routes/dev.ts refuses it).
 *
 * Cost: one cached boolean per org. The instance that handles the suspend /
 * reactivate writes the cache directly, so it takes effect there at once;
 * every other instance re-reads the row within TTL_MS.
 */
import type { Request } from "express";
import { storage } from "./storage.js";

const TTL_MS = 5_000;
const cache = new Map<number, { at: number; suspended: boolean }>();

export const ORG_SUSPENDED_ERROR = "organization_suspended";
export const ORG_SUSPENDED_MESSAGE =
  "This organization's access to DocTurn is suspended. Contact your DocTurn administrator.";

export async function isOrgSuspended(orgId: number): Promise<boolean> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.suspended;
  const org = await storage().getOrganization(orgId);
  const suspended = !!org?.suspendedAt;
  cache.set(orgId, { at: Date.now(), suspended });
  return suspended;
}

/** The instance that just changed the row records it: no TTL wait here. */
export function noteOrgSuspension(orgId: number, suspended: boolean): void {
  cache.set(orgId, { at: Date.now(), suspended });
}

/** Tests build a fresh database per file; an org id means nothing across them. */
export function _resetOrgSuspensionCache(): void {
  cache.clear();
}

/* ── the operator's way in ───────────────────────────────────────────────────
 * req.login() for an account of a suspended org is refused in ONE place
 * (passport.serializeUser, server/auth.ts) so no sign-in path, present or
 * future, can issue such a session. The developer portal routes mark their
 * request first; nothing else does.
 */
const operatorEntries = new WeakSet<object>();

export function permitSuspendedOrgEntry(req: Request): void {
  operatorEntries.add(req);
}

export function suspendedOrgEntryPermitted(req: Request): boolean {
  return operatorEntries.has(req);
}

/** What serializeUser fails with; the app's error handler answers 403. */
export class OrganizationSuspendedError extends Error {
  readonly status = 403;
  readonly type = "organization.suspended";
  constructor() {
    super(ORG_SUSPENDED_ERROR);
    this.name = "OrganizationSuspendedError";
  }
}
