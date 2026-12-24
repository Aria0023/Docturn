/**
 * The operator's OWN business details — who is billing, and how to pay —
 * printed on every invoice (docs/BILLING.md §5, "Who to pay"). Typed by the
 * owner in Developer console → Billing → Your business details; stored as one
 * setting on the platform organization. Nothing is invented: a field left
 * empty is simply not printed, and there is no placeholder text anywhere.
 */
import { PLATFORM_ORG_CODE } from "@shared/schema";
import type { DatabaseStorage } from "../storage.js";

export const BUSINESS_SETTING_KEY = "billingBusinessDetails";

export interface BusinessDetails {
  businessName: string | null;
  address: string | null;
  taxId: string | null;
  paymentInstructions: string | null;
  billingEmail: string | null;
}

export const EMPTY_BUSINESS: BusinessDetails = {
  businessName: null,
  address: null,
  taxId: null,
  paymentInstructions: null,
  billingEmail: null,
};

const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t ? t : null;
};

export function normalizeBusiness(raw: unknown): BusinessDetails {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    businessName: clean(r.businessName, 160),
    address: clean(r.address, 600),
    taxId: clean(r.taxId, 60),
    paymentInstructions: clean(r.paymentInstructions, 1500),
    billingEmail: clean(r.billingEmail, 200),
  };
}

export async function platformOrgId(db: DatabaseStorage): Promise<number | null> {
  const org = await db.getOrganizationByCode(PLATFORM_ORG_CODE);
  return org?.id ?? null;
}

/** Never throws: an unreadable setting prints no seller block rather than failing a download. */
export async function loadBusinessDetails(db: DatabaseStorage): Promise<BusinessDetails> {
  try {
    const id = await platformOrgId(db);
    if (id == null) return { ...EMPTY_BUSINESS };
    return normalizeBusiness(await db.getOrgSetting(id, BUSINESS_SETTING_KEY));
  } catch {
    return { ...EMPTY_BUSINESS };
  }
}
