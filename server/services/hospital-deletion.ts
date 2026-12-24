import { eq } from "drizzle-orm";
import { organizations, type Organization } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { isPlatformOrg, setOrganizationSuspended } from "../auth.js";
import { getDb } from "../db.js";
import { storage } from "../storage.js";
import { startLeasedInterval, type LeasedTimer } from "./job-leases.js";

/**
 * Deleting a hospital (owner's console → hospital → Danger zone).
 *
 * 1. The owner downloads the hand-back export (routes/owner-console.ts).
 * 2. scheduleDeletion: the hospital is suspended at once (nobody can sign in)
 *    and its erasure is due GRACE_DAYS later. Cancellable until then.
 * 3. At the due time the sweep below erases it: storage.deleteOrganization
 *    archives the audit trail, the PHI-access log and every invoice (paid and
 *    issued ones included, with the hospital's name and code frozen on them)
 *    BEFORE it removes the clinical data, so invoice numbers keep no gaps and
 *    the record of the deletion survives the hospital.
 */
export const GRACE_DAYS = 7;
const SUSPEND_NOTE = "Scheduled for deletion";

export async function scheduleDeletion(org: Organization, byUserId: number, now = new Date()): Promise<Organization> {
  const due = new Date(now.getTime() + GRACE_DAYS * 24 * 60 * 60 * 1000);
  if (!org.suspendedAt) await setOrganizationSuspended(org.id, { reason: SUSPEND_NOTE });
  const [row] = await getDb()
    .update(organizations)
    .set({ deletionScheduledAt: now, deletionDueAt: due, deletionRequestedBy: byUserId })
    .where(eq(organizations.id, org.id))
    .returning();
  return row ?? org;
}

export async function cancelDeletion(org: Organization): Promise<Organization | undefined> {
  const [row] = await getDb()
    .update(organizations)
    .set({ deletionScheduledAt: null, deletionDueAt: null, deletionRequestedBy: null })
    .where(eq(organizations.id, org.id))
    .returning();
  // Lift the suspension only when the deletion is what suspended it.
  if (org.suspendedAt && org.suspendedReason === SUSPEND_NOTE) await setOrganizationSuspended(org.id, null);
  return row ? await storage().getOrganization(org.id) : undefined;
}

/**
 * Erase one hospital now. Records the deletion in the operator's (platform)
 * trail and in the retained archive under the deleted hospital's id, with its
 * name and code frozen there. Returns false when the database refused it.
 */
export async function eraseHospital(
  org: Organization,
  operator: { id: number | null; username: string | null; displayName: string | null; organizationId: number },
  via: "scheduled" | "immediate",
): Promise<boolean> {
  const userCount = await storage().countOrgUsers(org.id);
  try {
    await storage().deleteOrganization(org.id);
  } catch (err) {
    console.error("[hospital-deletion] erase failed for org", org.id, (err as Error)?.message ?? err);
    await appendAudit({
      organizationId: operator.organizationId,
      userId: operator.id,
      action: "dev.org_delete_failed",
      resourceType: "organization",
      resourceId: org.id,
      details: { code: org.code, users: userCount, via },
      riskLevel: "high",
    });
    return false;
  }
  const stored = await appendAudit({
    organizationId: operator.organizationId,
    userId: operator.id,
    action: "dev.org_delete",
    resourceType: "organization",
    resourceId: org.id,
    details: { code: org.code, name: org.name, deletedOrganizationId: org.id, users: userCount, via },
    riskLevel: "high",
  });
  try {
    await storage().appendRetainedComplianceRecord({
      sourceTable: "audit_logs",
      sourceId: stored?.id ?? 0,
      organizationId: org.id,
      organizationCode: org.code,
      organizationName: org.name,
      userId: operator.id,
      userUsername: operator.username,
      userDisplayName: operator.displayName,
      action: "dev.org_delete",
      resourceType: "organization",
      resourceId: org.id,
      patientId: null,
      method: null,
      ip: null,
      details: { code: org.code, users: userCount, via, operatorOrganizationId: operator.organizationId },
      riskLevel: "high",
      occurredAt: stored?.createdAt ?? new Date(),
      archivedReason: "organization_deleted",
    });
  } catch (err) {
    console.error("[hospital-deletion] failed to retain the delete record", (err as Error)?.message ?? err);
  }
  return true;
}

/** Erase every hospital whose grace period has ended. Throws if any erase failed. */
export async function runHospitalDeletionSweep(now = new Date()): Promise<{ erased: number; failed: number }> {
  const due = (await storage().listOrganizations()).filter(
    (o) => o.deletionDueAt && new Date(o.deletionDueAt).getTime() <= now.getTime() && !isPlatformOrg(o),
  );
  let erased = 0;
  let failed = 0;
  for (const org of due) {
    const requester = org.deletionRequestedBy ? await storage().getUserById(org.deletionRequestedBy) : undefined;
    const platform = (await storage().listOrganizations()).find((o) => isPlatformOrg(o));
    if (!platform) break;
    const ok = await eraseHospital(
      org,
      {
        id: requester?.id ?? null,
        username: requester?.username ?? null,
        displayName: requester?.displayName ?? null,
        organizationId: platform.id,
      },
      "scheduled",
    );
    if (ok) erased += 1;
    else failed += 1;
  }
  if (failed) throw new Error(`hospital deletion failed for ${failed} hospital(s)`);
  return { erased, failed };
}

let timer: LeasedTimer | null = null;
/** Every 15 minutes; lease-guarded so one instance erases. */
export function startHospitalDeletionLoop(intervalMs = 15 * 60_000) {
  if (timer) return;
  timer = startLeasedInterval("hospital-deletion", intervalMs, () => runHospitalDeletionSweep(), { bootDelayMs: 60_000 });
}
export function stopHospitalDeletionLoop() {
  timer?.stop();
  timer = null;
}
