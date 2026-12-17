/**
 * Billing — making a DRAFT invoice (docs/BILLING.md §5).
 *
 * One function, used by the operator's "Generate draft" and by the server's
 * own monthly billing cycle (server/billing/cycle.ts), so the two can never
 * disagree about what may be charged:
 *
 *   1. only days the hospital was under an active contract — the period is
 *      clamped to the contract's dates, and a cancelled or expired contract is
 *      refused (contracts.ts contractBillingWindow);
 *   2. never a period another live invoice already covers;
 *   3. never without a seat snapshot to cite — but a hospital that has none
 *      yet for today gets one taken now, instead of waiting for the hourly
 *      sweep;
 *   4. never a total larger than an invoice can hold: a plain refusal, never
 *      a database error.
 *
 * No PHI anywhere: ids, dates, counts and cents.
 */
import type { BillingInvoice, BillingPlan, OrgContract, Organization } from "@shared/schema";
import { MAX_INVOICE_CENTS } from "@shared/schema";
import { contractBillingWindow } from "./contracts.js";
import { generateInvoiceLines, type GeneratedInvoice } from "./invoices.js";
import { isPlatformOrg, orgDateFor, snapshotOrg } from "./seats.js";
import { InvoicePeriodTakenError, type DatabaseStorage } from "../storage.js";

export type DraftResult =
  | {
      ok: true;
      invoice: BillingInvoice;
      generated: GeneratedInvoice;
      org: Organization;
      contract: OrgContract;
      plan: BillingPlan;
      /** The days actually charged, after clamping to the contract. */
      window: { periodStart: string; periodEnd: string; clamped: boolean };
    }
  | { ok: false; status: number; body: Record<string, unknown> };

const refuse = (status: number, error: string, message: string, extra: Record<string, unknown> = {}): DraftResult => ({
  ok: false,
  status,
  body: { error, message, ...extra },
});

export async function createDraftInvoice(
  db: DatabaseStorage,
  args: {
    orgId: number;
    periodStart: string;
    periodEnd: string;
    createdBy: number | null;
    /** The billing cycle: a draft that would charge nothing is not made. */
    auto?: boolean;
    /** The billing cycle: any earlier invoice for the period, even a void one, means it was dealt with. */
    skipIfAnyOverlap?: boolean;
  },
): Promise<DraftResult> {
  const org = await db.getOrganization(args.orgId);
  if (!org) return refuse(404, "not_found", "That hospital does not exist.");
  if (isPlatformOrg(org)) return refuse(409, "platform_org_not_billable", "DocTurn does not invoice itself.");
  const contract = await db.getOrgContract(org.id);
  if (!contract) return refuse(409, "no_contract", "This hospital is not on a contract, so there is nothing to invoice.");
  const plan = await db.getBillingPlan(contract.planId);
  if (!plan) return refuse(409, "no_plan", "This hospital's contract names a plan that no longer exists.");

  const window = contractBillingWindow(contract, args.periodStart, args.periodEnd);
  if (!window.ok) return refuse(409, window.code, window.message);
  const { periodStart, periodEnd } = window;

  const existing = await db.listOrgInvoices(org.id, 1000);
  if (args.skipIfAnyOverlap && existing.some((i) => i.periodStart <= periodEnd && i.periodEnd >= periodStart)) {
    return refuse(409, "period_already_invoiced", "An invoice for this period already exists.");
  }
  // One invoice per day of service. A VOIDED invoice does not block (voiding
  // is how a period is re-billed). The refusal names the invoice in the way,
  // and says what to do — which is not "void it" when it has been paid.
  const overlapping = existing.find((i) => i.status !== "void" && i.periodStart <= periodEnd && i.periodEnd >= periodStart);
  if (overlapping) return overlapRefusal(overlapping);

  let snapshots = await db.listSeatSnapshotsInRange(org.id, periodStart, periodEnd);
  if (snapshots.length === 0) {
    // A brand-new hospital has no snapshot until the hourly sweep reaches it.
    // When today (in the hospital's own timezone) is inside the period, take
    // today's now — it is exactly what the sweep would write.
    const today = orgDateFor(org.timezone);
    if (today >= periodStart && today <= periodEnd) {
      await snapshotOrg(db, org);
      snapshots = await db.listSeatSnapshotsInRange(org.id, periodStart, periodEnd);
    }
  }
  if (snapshots.length === 0) {
    // Never invent a count. Without a snapshot there is nothing to cite.
    return refuse(
      409,
      "no_snapshots",
      `No daily account count exists between ${periodStart} and ${periodEnd}, so there is nothing an invoice line could cite. ` +
        "Counts are taken every hour for every hospital; a period entirely before this hospital's first count cannot be invoiced.",
    );
  }
  const generated = generateInvoiceLines(contract, plan, snapshots, { periodStart, periodEnd });
  if (Math.abs(generated.totalCents) > MAX_INVOICE_CENTS || Math.abs(generated.subtotalCents) > MAX_INVOICE_CENTS) {
    return refuse(
      400,
      "amount_too_large",
      "That invoice would come to more than $21,474,836.47, the most one invoice can hold. Check the committed accounts and the price, or invoice a shorter period.",
    );
  }
  if (args.auto && generated.totalCents <= 0) {
    return refuse(409, "nothing_to_charge", "Nothing would be charged for this period.");
  }
  try {
    const invoice = await db.createInvoiceWithNumber({
      organizationId: org.id,
      contractId: contract.id,
      periodStart,
      periodEnd,
      currency: generated.currency,
      lines: generated.lines,
      subtotalCents: generated.subtotalCents,
      totalCents: generated.totalCents,
      status: "draft",
      autoGenerated: !!args.auto,
      createdBy: args.createdBy,
    });
    return { ok: true, invoice, generated, org, contract, plan, window };
  } catch (err) {
    // A second request for the same period got in between the check above
    // and the write: same refusal, nothing created.
    if (!(err instanceof InvoicePeriodTakenError)) throw err;
    const other = await db.getInvoice(err.invoiceId);
    if (other) return overlapRefusal(other);
    return refuse(409, "period_already_invoiced", "Another invoice already covers part of this period.");
  }
}

function overlapRefusal(i: BillingInvoice): DraftResult {
  const what = `Invoice ${i.number} (${i.status === "issued" && i.paidCents > 0 ? "partly paid" : i.status}) already covers ${i.periodStart} to ${i.periodEnd}.`;
  const next =
    i.status === "paid" || i.paidCents > 0
      ? " It has been paid, so that period is settled. To correct it, record a refund or credit note against it."
      : " Void it first to bill that period again.";
  return refuse(409, "period_already_invoiced", what + next, { invoice: { id: i.id, number: i.number, status: i.status } });
}
