/**
 * "Which organization does this request act on?" — for the configuration
 * routes an operator must be able to use on a hospital's behalf (session
 * policy, SSO, SCIM tokens, the ADT token, security settings, retention).
 *
 * The rule is the one Settings → Integrations already uses
 * (server/routes/integrations.ts): without `?orgId` the caller's own
 * organization; a DEVELOPER may name any organization; anyone else naming
 * another organization gets 404 (no existence oracle). The caller's
 * organization always comes from the session — `orgId` only ever selects a
 * target for a developer.
 *
 * Module gates: server/modules.ts measures the CALLER's organization, which
 * for an operator is the platform organization. A cross-tenant request must be
 * measured against the TARGET, so `targetOrg(..., { module })` answers 404
 * module_disabled when the target has that module off.
 *
 * Audit: callers file their rows with `organizationId: target.org.id` and
 * `userId: me.id`, so the row lands in the hospital's own trail naming the
 * operator.
 */
import type { Request, Response } from "express";
import type { Organization, User } from "@shared/schema";
import { isModuleEnabled } from "./modules.js";
import { parseId } from "./params.js";
import { currentUser } from "./rbac.js";
import { storage } from "./storage.js";

export interface OrgTarget {
  me: User;
  org: Organization;
  /** A developer acting on an organization that is not their own. */
  cross: boolean;
}

/** Resolve the target, or answer 404 and return null. */
export async function targetOrg(
  req: Request,
  res: Response,
  opts: { module?: string } = {},
): Promise<OrgTarget | null> {
  const me = currentUser(req);
  const raw = req.query.orgId;
  let orgId = me.organizationId;
  if (raw !== undefined && raw !== "") {
    const id = parseId(raw);
    if (id === null || (me.role !== "developer" && id !== me.organizationId)) {
      res.status(404).json({ error: "not_found" });
      return null;
    }
    orgId = id;
  }
  const org = await storage().getOrganization(orgId);
  if (!org) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  const cross = org.id !== me.organizationId;
  if (opts.module && !(await isModuleEnabled(org.id, opts.module))) {
    res.status(404).json({ error: "module_disabled", module: opts.module });
    return null;
  }
  return { me, org, cross };
}
