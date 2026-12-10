/**
 * Per-organization role restrictions (shared/permissions.ts).
 *
 * The role guards in the routes are the ceiling. For the capabilities marked
 * `restrictable`, an organization may REMOVE one from a role; the routes that
 * carry `requireCapability(id)` then answer
 * 403 { error: "capability_removed", capability } for that role in that
 * organization. Nothing here can grant anything: a role the route guard
 * refuses never reaches this check, and locked roles (developer, hospitalist
 * director) are dropped when the stored map is read.
 */
import type { NextFunction, Request, Response } from "express";
import {
  capabilityDef,
  normalizeRestrictions,
  type CapabilityRestrictions,
} from "@shared/permissions";
import type { Role, User } from "@shared/schema";
import { storage } from "./storage.js";

export const RESTRICTIONS_SETTING_KEY = "capabilityRestrictions";

// Read on every guarded request: cached briefly per process, like the module map.
const cache = new Map<number, { at: number; value: CapabilityRestrictions }>();
const TTL_MS = 5_000;

export async function getRestrictions(orgId: number): Promise<CapabilityRestrictions> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = normalizeRestrictions(await storage().getOrgSetting(orgId, RESTRICTIONS_SETTING_KEY));
  cache.set(orgId, { at: Date.now(), value });
  return value;
}

export async function saveRestrictions(
  orgId: number,
  next: CapabilityRestrictions,
  updatedBy: number | null,
): Promise<CapabilityRestrictions> {
  const clean = normalizeRestrictions(next);
  await storage().setOrgSetting(orgId, RESTRICTIONS_SETTING_KEY, clean, updatedBy);
  cache.delete(orgId);
  return clean;
}

export function invalidateRestrictions(orgId?: number): void {
  if (orgId == null) cache.clear();
  else cache.delete(orgId);
}

/** Has this user's organization removed the capability from their role? */
export async function capabilityRemoved(
  user: Pick<User, "organizationId" | "role">,
  capabilityId: string,
): Promise<boolean> {
  const def = capabilityDef(capabilityId);
  if (!def || !def.restrictable) return false;
  const removed = (await getRestrictions(user.organizationId))[capabilityId];
  return !!removed && removed.includes(user.role as Role);
}

/** Express guard, placed AFTER requireRole on a restrictable capability's routes. */
export function requireCapability(capabilityId: string) {
  if (!capabilityDef(capabilityId)?.restrictable) throw new Error(`not a restrictable capability: ${capabilityId}`);
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const me = req.user as unknown as User | undefined;
      if (me && (await capabilityRemoved(me, capabilityId))) {
        return res.status(403).json({ error: "capability_removed", capability: capabilityId });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
