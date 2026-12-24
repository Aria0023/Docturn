/**
 * Billing — the server's own MONTHLY CYCLE (docs/BILLING.md §5, "The monthly
 * cycle"). One job lease ("billing-cycle"), ticking hourly; each tick:
 *
 *   1. DRAFTS. For every contract, a DRAFT invoice for the calendar month
 *      that has just ended (UTC), clamped to the contract's dates, through the
 *      same createDraftInvoice the operator's button uses. It is never issued
 *      and never sent: the operator reviews and issues it. A month that
 *      already has any invoice — even a voided one — is left alone, so a
 *      draft the operator voided is not made again behind their back. A
 *      month that would charge nothing (a free trial, a hospital suspended
 *      all month) makes no draft. A cancelled or expired contract makes none.
 *   2. OVERDUE. Every issued invoice whose due date (the contract's net
 *      terms, set when it was issued) has passed is noted as overdue once,
 *      in the hospital's own audit trail. "Overdue" on the screens is
 *      computed from the due date on every read, so it is never stale.
 *
 * Nothing here emails anybody and nothing here can refuse anything clinical.
 */
import { appendAudit } from "../audit.js";
import { addDays } from "@shared/billing";
import { startLeasedInterval, type LeasedTimer } from "../services/job-leases.js";
import { storage, type DatabaseStorage } from "../storage.js";
import { createDraftInvoice } from "./generate.js";
import { billingToday } from "./contracts.js";

/** The calendar month before `at` (UTC), as inclusive days. */
export function previousMonth(at: Date = new Date()): { periodStart: string; periodEnd: string } {
  const firstOfThis = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const periodEnd = addDays(firstOfThis.toISOString().slice(0, 10), -1);
  return { periodStart: periodEnd.slice(0, 8) + "01", periodEnd };
}

/** An issued invoice is overdue the day after its due date, until it is paid or voided. */
export function isOverdue(inv: { status: string; dueOn: string | null }, today: string = billingToday()): boolean {
  return inv.status === "issued" && !!inv.dueOn && inv.dueOn < today;
}
export function daysLate(inv: { dueOn: string | null }, today: string = billingToday()): number {
  if (!inv.dueOn) return 0;
  return Math.max(0, Math.round((Date.parse(today) - Date.parse(inv.dueOn)) / 86_400_000));
}

export interface BillingCycleResult {
  drafted: number;
  skipped: number;
  overdueNoted: number;
  failed: number;
}

export async function runBillingCycle(at: Date = new Date(), db: DatabaseStorage = storage()): Promise<BillingCycleResult> {
  const out: BillingCycleResult = { drafted: 0, skipped: 0, overdueNoted: 0, failed: 0 };
  const { periodStart, periodEnd } = previousMonth(at);
  for (const contract of await db.listOrgContracts()) {
    try {
      const made = await createDraftInvoice(db, {
        orgId: contract.organizationId,
        periodStart,
        periodEnd,
        createdBy: null,
        auto: true,
        skipIfAnyOverlap: true,
      });
      if (!made.ok) {
        out.skipped += 1;
        continue;
      }
      out.drafted += 1;
      await appendAudit({
        organizationId: made.org.id,
        userId: null,
        action: "billing.invoice_create",
        resourceType: "billing_invoice",
        resourceId: made.invoice.id,
        details: {
          number: made.invoice.number,
          periodStart: made.invoice.periodStart,
          periodEnd: made.invoice.periodEnd,
          totalCents: made.invoice.totalCents,
          currency: made.invoice.currency,
          source: "billing_cycle",
        },
        riskLevel: "medium",
      });
    } catch (err) {
      out.failed += 1;
      // Ids only.
      console.error(`[billing] monthly draft failed for org ${contract.organizationId}:`, (err as Error)?.name ?? "error");
    }
  }

  const today = billingToday(at);
  for (const inv of await db.listAllInvoices(5000)) {
    if (!isOverdue(inv, today) || inv.overdueNotedAt) continue;
    try {
      const noted = await db.transitionInvoice(inv.id, ["issued"], { overdueNotedAt: at });
      if (!noted) continue;
      out.overdueNoted += 1;
      await appendAudit({
        organizationId: inv.organizationId,
        userId: null,
        action: "billing.invoice_overdue",
        resourceType: "billing_invoice",
        resourceId: inv.id,
        details: { number: inv.number, dueOn: inv.dueOn, balanceCents: inv.totalCents - inv.paidCents, currency: inv.currency },
        riskLevel: "medium",
      });
    } catch (err) {
      out.failed += 1;
      console.error(`[billing] overdue note failed for invoice ${inv.id}:`, (err as Error)?.name ?? "error");
    }
  }
  return out;
}

let timer: LeasedTimer | null = null;

/** Hourly, lease-guarded: with N instances exactly one runs each tick. */
export function startBillingCycleLoop(intervalMs = 3_600_000) {
  if (timer) return;
  timer = startLeasedInterval("billing-cycle", intervalMs, () => runBillingCycle(), { bootDelayMs: 60_000 });
}
export function stopBillingCycleLoop() {
  if (timer) {
    timer.stop();
    timer = null;
  }
}
