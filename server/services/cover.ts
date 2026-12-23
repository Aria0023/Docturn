import type { Hospitalist, Patient, User } from "@shared/schema";
import type { IStorage } from "../storage.js";
import { resolveCovering } from "./escalation.js";

/**
 * Who is caring for a patient RIGHT NOW.
 *
 * An accepted patient belongs to their hospitalist. While that doctor is off
 * shift, the colleague they named as covering (End shift, or My settings)
 * stands in: they may discharge the patient (and undo it), write the hand-off
 * note and open the care-team thread. The patient stays on the doctor's own
 * census, everything is recorded under the covering doctor's name, and the
 * cover ends by itself the moment the doctor is back on shift, names someone
 * else, or the covering account is switched off.
 */
export async function coveringUserFor(storage: IStorage, orgId: number, h: Pick<Hospitalist, "userId" | "working">): Promise<User | null> {
  if (h.working) return null;
  const id = await resolveCovering(storage, orgId, h.userId);
  if (id == null) return null;
  const u = await storage.getUser(orgId, id);
  // Only a physician covers a physician.
  return u && !u.disabledAt && (u.role === "hospitalist" || u.role === "director") ? u : null;
}

export interface Responsibility {
  as: "own" | "covering";
  /** The patient's own hospitalist, when the caller is covering for them. */
  coveringForUserId: number | null;
}

/** The caller's standing on this patient: their own, covering for a colleague, or neither (null). */
export async function responsibilityFor(storage: IStorage, orgId: number, userId: number, patient: Pick<Patient, "assignedHospitalistId">): Promise<Responsibility | null> {
  if (patient.assignedHospitalistId == null) return null;
  const h = await storage.getHospitalist(orgId, patient.assignedHospitalistId);
  if (!h) return null;
  if (h.userId === userId) return { as: "own", coveringForUserId: null };
  const cover = await coveringUserFor(storage, orgId, h);
  return cover && cover.id === userId ? { as: "covering", coveringForUserId: h.userId } : null;
}

/** The off-shift hospitalists this person is covering right now, by hospitalist id. */
export async function coveredBy(storage: IStorage, orgId: number, userId: number): Promise<Map<number, Hospitalist>> {
  const out = new Map<number, Hospitalist>();
  for (const h of await storage.listHospitalists(orgId)) {
    if (h.working || h.userId === userId) continue;
    const cover = await coveringUserFor(storage, orgId, h);
    if (cover && cover.id === userId) out.set(h.id, h);
  }
  return out;
}
