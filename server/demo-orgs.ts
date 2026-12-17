import { PLATFORM_ORG_CODE } from "@shared/schema";
import { isRealPhiMode } from "./phi-preflight.js";

/**
 * The demonstration hospitals the seed creates on a synthetic-data instance
 * (server/seed.ts), plus the platform organization whose developer account
 * the demo role switcher signs into. Only these carry the demo controls
 * ("Go live", "Demo as", the phone preview — finding 53) and never get the
 * new-hospital set-up checklist (finding 43). A hospital the operator creates
 * is a real tenant even on a synthetic instance; on a real-patient instance
 * there are no demo organizations at all.
 */
export const DEMO_ORG_CODES: readonly string[] = ["ISPN", "HOSP", "ER", PLATFORM_ORG_CODE];

export function isDemoOrganization(org: { code: string } | null | undefined): boolean {
  return !!org && !isRealPhiMode() && DEMO_ORG_CODES.includes(org.code.toUpperCase());
}
