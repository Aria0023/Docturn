/**
 * Billing — INVOICES (docs/BILLING.md, feature 4).
 *
 * An invoice is generated from the CONTRACT and the SEAT SNAPSHOTS, and it
 * CITES the snapshot dates it counted, so a hospital can audit every line:
 * "you charged me for 47 accounts on 3 March" is answerable from
 * `seat_snapshots` plus the line's `citedDates`.
 *
 * Three rules this file exists to hold:
 *
 *  1. **Numbers are gap-free and never reused.** The number is allocated from
 *     `billing_counters` INSIDE THE SAME TRANSACTION as the invoice row
 *     (`UPDATE … RETURNING value`, which takes a row lock, so concurrent
 *     generations serialise). A transaction that rolls back gives the number
 *     back; a committed one can never be issued twice.
 *  2. **The billable count for a period is the period's DAILY MAXIMUM**, with
 *     the date(s) it occurred on cited. That is what a hospital means when it
 *     asks what it is paying for: the most people it had on the system.
 *  3. **Nothing is ever recomputed retroactively.** An issued invoice is
 *     immutable except for its status; generation reads the contract AS IT IS
 *     NOW, and the price in effect when an invoice is generated applies to
 *     its whole period (there is no split at the day a price changed). An
 *     invoice already issued is never changed by a later price change. The
 *     only correction path is void-and-reissue, and a void keeps its number
 *     forever.
 *
 * "Paid" is never a guess. It is either the operator's own action (their user
 * id, a timestamp, audited) or a Stripe webhook event id. There is no third
 * source and no mock invoice.
 */
import {
  addDays,
  bpsToPercentText,
  daysInclusive,
  formatCents,
  measurePeriod,
  percentOfCents,
  proratedCents,
  seatPriceForRole,
  seatRoleLabel,
  type InvoiceStatus,
} from "@shared/billing";
import type { BillingInvoice, BillingPlan, OrgContract, SeatSnapshot } from "@shared/schema";
import { csvCell, csvLine } from "../compliance/audit-export.js";
import { effectivePerSeatCents } from "./contracts.js";

export interface InvoiceLine {
  description: string;
  quantity: number;
  unitCents: number;
  amountCents: number;
  /** The seat-snapshot dates this line's quantity came from. */
  citedDates: string[];
  /** Absent (older invoices) = a seat charge. */
  kind?: "seats" | "trial" | "discount" | "adjustment" | "tax";
  /** The rate a `discount` / `tax` line was computed at, in basis points. */
  rateBps?: number;
}

export interface GeneratedInvoice {
  lines: InvoiceLine[];
  /** Everything except tax. */
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  currency: string;
  /** The peak billable seat count in the period, and when it occurred. */
  peakSeats: number;
  peakDates: string[];
  /** Snapshot days actually found in the period. */
  snapshotDays: number;
}

/** The highest seat count in the period, with every date that hit it. */
export function peakSeatsIn(snapshots: readonly SeatSnapshot[]): { peak: number; dates: string[] } {
  let peak = 0;
  for (const s of snapshots) if (s.seatCount > peak) peak = s.seatCount;
  return { peak, dates: snapshots.filter((s) => s.seatCount === peak).map((s) => s.snapshotDate) };
}

const isSeatLine = (l: InvoiceLine) => !l.kind || l.kind === "seats" || l.kind === "trial";

/**
 * THE ONE PLACE AN INVOICE'S TOTALS ARE COMPUTED — at generation, and again
 * whenever an adjustment is added to or removed from a draft. The order is
 * fixed and stated on the invoice:
 *
 *   1. seat charges (already prorated);
 *   2. the contract's percentage DISCOUNT, on the seat charges only;
 *   3. one-off ADJUSTMENTS (credits are negative), after the discount;
 *   4. TAX, on the subtotal of 1–3.
 *
 * `subtotalCents` is 1–3, `totalCents` adds the tax line. The discount and tax
 * lines carry their own rate, so a draft recomputes from itself and never
 * re-reads a contract that may have changed since.
 */
export function recomputeInvoice(input: readonly InvoiceLine[]): {
  lines: InvoiceLine[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
} {
  const seats = input.filter(isSeatLine);
  const adjustments = input.filter((l) => l.kind === "adjustment");
  const discountIn = input.find((l) => l.kind === "discount");
  const taxIn = input.find((l) => l.kind === "tax");
  const seatCents = seats.reduce((sum, l) => sum + l.amountCents, 0);
  const lines: InvoiceLine[] = [...seats];

  if (discountIn && (discountIn.rateBps ?? 0) > 0) {
    const off = 0 - percentOfCents(seatCents, discountIn.rateBps!);
    lines.push({
      description: `Discount ${bpsToPercentText(discountIn.rateBps!)}% on account charges`,
      quantity: 1,
      unitCents: off,
      amountCents: off,
      citedDates: [],
      kind: "discount",
      rateBps: discountIn.rateBps,
    });
  }
  lines.push(...adjustments);
  const subtotalCents = lines.reduce((sum, l) => sum + l.amountCents, 0);

  let taxCents = 0;
  if (taxIn && (taxIn.rateBps ?? 0) > 0) {
    taxCents = percentOfCents(Math.max(0, subtotalCents), taxIn.rateBps!);
    lines.push({
      description: `Tax ${bpsToPercentText(taxIn.rateBps!)}% on ${formatCentsPlain(Math.max(0, subtotalCents))}`,
      quantity: 1,
      unitCents: taxCents,
      amountCents: taxCents,
      citedDates: [],
      kind: "tax",
      rateBps: taxIn.rateBps,
    });
  }
  return { lines, subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

/** "1,234.50" — the tax line's base, without a currency symbol. */
function formatCentsPlain(cents: number): string {
  return formatCents(cents, "USD").replace("$", "");
}

/** The tax on an invoice: the sum of its tax lines (0 on an older invoice). */
export function invoiceTaxCents(lines: readonly { amountCents: number; kind?: string }[]): number {
  return lines.reduce((sum, l) => sum + (l.kind === "tax" ? l.amountCents : 0), 0);
}

type ContractForInvoice = Pick<OrgContract, "committedSeats" | "priceOverrideCents" | "term"> &
  Partial<Pick<OrgContract, "rolePriceOverrides" | "trialPriceCents" | "status" | "endDate" | "discountBps" | "taxRateBps">>;
type PlanForInvoice = Pick<BillingPlan, "name" | "perSeatPriceCents" | "currency"> &
  Partial<Pick<BillingPlan, "rolePrices">>;
type SnapshotForInvoice = Pick<SeatSnapshot, "snapshotDate" | "seatCount"> & Partial<Pick<SeatSnapshot, "breakdown" | "suspended">>;

/**
 * Build the lines for one period.
 *
 * PRICES ARE PER SEAT PER MONTH. With a `period`, every seat line is prorated
 * by the months it covers (shared/billing.ts `measurePeriod`: whole months
 * from the period's first day, leftover days at 1/30 of a month each) and the
 * line says so. Without one — the console's "what is this contract worth"
 * estimate — the lines are for exactly one month.
 *
 * ONE PRICE (no per-role prices in play) — two seat lines at most:
 *   • the committed accounts the contract says the hospital pays for, and
 *   • any accounts BEYOND the commitment, at the same price, citing the day(s)
 *     the peak occurred. An over-committed period is a LINE, never a refusal.
 *
 * PER-ROLE PRICES (the plan or the contract prices some role differently) —
 * the headcount is the peak day's own role breakdown:
 *   • one line per differently-priced role (a 0 price is a "no charge" line);
 *   • one line for everybody else at the standard price. If the peak is below
 *     the commitment, the unused committed accounts are on this line too: a
 *     commitment is a floor on the head count, at the standard price.
 *
 * TRIAL — while the contract's status is `trial`, days up to its end date
 * (every day, when it has none) are charged at the contract's TRIAL PRICE,
 * and with no trial price they are a 0 line that says so: a trial creates no
 * charge unless the operator typed a price for it. Only the days after the
 * end date are charged at the normal price.
 *
 * SUSPENDED DAYS — a day the snapshots record as suspended (the hospital was
 * suspended at every check that day) is not charged: each charged stretch is
 * reduced in proportion to its suspended days, and the line says how many.
 *
 * Then the discount, and the tax (see `recomputeInvoice`).
 */
export function generateInvoiceLines(
  contract: ContractForInvoice,
  plan: PlanForInvoice,
  snapshots: readonly SnapshotForInvoice[],
  period?: { periodStart: string; periodEnd: string },
): GeneratedInvoice {
  const unitCents = effectivePerSeatCents(contract, plan);
  const { peak, dates } = peakSeatsIn(snapshots as readonly SeatSnapshot[]);
  const lines: InvoiceLine[] = [];
  const termWord = contract.term === "annual" ? "annual" : "monthly";
  const billedSeats = Math.max(contract.committedSeats, peak);

  // Days the snapshots record as suspended are not charged.
  const suspendedDays = new Set(snapshots.filter((s) => s.suspended).map((s) => s.snapshotDate));
  const measure = (from: string, to: string) => {
    const m = measurePeriod(from, to);
    const total = daysInclusive(from, to);
    let off = 0;
    for (const d of suspendedDays) if (d >= from && d <= to) off++;
    if (off === 0 || total === 0) return { thirtieths: m.thirtieths, text: m.text };
    return {
      // In proportion: a month fully suspended charges nothing, whatever its length.
      thirtieths: (m.thirtieths * (total - off)) / total,
      text: `${m.text}, less ${off} suspended day${off === 1 ? "" : "s"} (${total - off} of ${total} days charged)`,
    };
  };

  // What part of the period is charged.
  let thirtieths = 30;
  let periodText = "";
  if (period) {
    let chargeFrom: string | null = period.periodStart;
    if (contract.status === "trial") {
      const trialThrough = contract.endDate && contract.endDate < period.periodEnd ? contract.endDate : period.periodEnd;
      if (trialThrough >= period.periodStart) {
        const trialCents = contract.trialPriceCents ?? 0;
        const tm = measure(period.periodStart, trialThrough);
        const amount = trialCents > 0 ? proratedCents(billedSeats, trialCents, tm.thirtieths) : 0;
        lines.push({
          description:
            trialCents > 0
              ? `${plan.name} — trial, ${period.periodStart} to ${trialThrough}: ${billedSeats} account${billedSeats === 1 ? "" : "s"} — ` +
                `${tm.text} at ${formatCents(trialCents, plan.currency)} per account per month (trial price)`
              : `${plan.name} — free trial, ${period.periodStart} to ${trialThrough}: ` +
                `${billedSeats} account${billedSeats === 1 ? "" : "s"}, no charge`,
          quantity: billedSeats,
          unitCents: trialCents,
          amountCents: amount,
          citedDates: [...dates],
          kind: "trial",
        });
        chargeFrom = trialThrough < period.periodEnd ? addDays(trialThrough, 1) : null;
      }
    }
    if (chargeFrom === null) thirtieths = 0;
    else {
      const m = measure(chargeFrom, period.periodEnd);
      thirtieths = m.thirtieths;
      periodText =
        ` — ${m.text}` + (chargeFrom !== period.periodStart ? ` after the trial (${chargeFrom} to ${period.periodEnd})` : "");
    }
  }
  const priceText = (cents: number) => (period ? ` at ${formatCents(cents, plan.currency)} per account per month` : "");
  const seatLine = (description: string, quantity: number, unit: number, citedDates: string[]): InvoiceLine => ({
    description,
    quantity,
    unitCents: unit,
    amountCents: proratedCents(quantity, unit, thirtieths),
    citedDates,
    kind: "seats",
  });

  if (thirtieths > 0) {
    // Roles priced differently from the standard price, per the peak day.
    const peakDay = snapshots.find((s) => s.seatCount === peak);
    const breakdown = (peakDay?.breakdown ?? {}) as Record<string, number>;
    const priced = new Set([...Object.keys(plan.rolePrices ?? {}), ...Object.keys(contract.rolePriceOverrides ?? {})]);
    const special = [...priced]
      .map((role) => ({ role, cents: seatPriceForRole(role, contract, plan), count: Math.max(0, Math.round(breakdown[role] ?? 0)) }))
      .filter((r) => r.cents !== unitCents)
      .sort((a, b) => a.role.localeCompare(b.role));

    if (special.length === 0) {
      lines.push(
        seatLine(
          `${plan.name} — committed accounts (${termWord})` + (periodText ? periodText + priceText(unitCents) : ""),
          contract.committedSeats,
          unitCents,
          [],
        ),
      );
      const overage = Math.max(0, peak - contract.committedSeats);
      if (overage > 0) {
        lines.push(
          seatLine(
            `Additional accounts above the committed ${contract.committedSeats} ` +
              `(peak ${peak} on ${dates.join(", ")})` +
              periodText,
            overage,
            unitCents,
            [...dates],
          ),
        );
      }
    } else {
      const specialCount = Math.min(peak, special.reduce((sum, r) => sum + r.count, 0));
      const unused = Math.max(0, contract.committedSeats - peak);
      const standard = peak - specialCount + unused;
      const cited = peakDay ? [peakDay.snapshotDate] : [];
      lines.push(
        seatLine(
          `${plan.name} — accounts at the standard price (${termWord})` +
            (unused > 0 ? `, including ${unused} committed but not in use` : "") +
            (peakDay ? ` (peak ${peak} on ${peakDay.snapshotDate})` : "") +
            (periodText ? periodText + priceText(unitCents) : ""),
          standard,
          unitCents,
          cited,
        ),
      );
      for (const r of special) {
        if (r.count === 0) continue;
        lines.push(
          seatLine(
            `${plan.name} — ${seatRoleLabel(r.role)} accounts` +
              (r.cents === 0 ? " — no charge" : periodText ? periodText + priceText(r.cents) : ""),
            r.count,
            r.cents,
            cited,
          ),
        );
      }
    }
  }

  if ((contract.discountBps ?? 0) > 0) {
    lines.push({ description: "", quantity: 1, unitCents: 0, amountCents: 0, citedDates: [], kind: "discount", rateBps: contract.discountBps });
  }
  if ((contract.taxRateBps ?? 0) > 0) {
    lines.push({ description: "", quantity: 1, unitCents: 0, amountCents: 0, citedDates: [], kind: "tax", rateBps: contract.taxRateBps });
  }
  const computed = recomputeInvoice(lines);
  return {
    ...computed,
    currency: plan.currency,
    peakSeats: peak,
    peakDates: dates,
    snapshotDays: snapshots.length,
  };
}

/** `DT-000042`. Zero-padded so a list sorts the way a human reads it. */
export function formatInvoiceNumber(value: number): string {
  return "DT-" + String(value).padStart(6, "0");
}

/* ── the hospital's download ──────────────────────────────────────────────── */

export const INVOICE_CSV_COLUMNS = [
  "invoice_number",
  "status",
  "organization",
  "period_start",
  "period_end",
  "issued_at_utc",
  "due_on",
  "paid_at_utc",
  "line_description",
  "quantity",
  "unit_cents",
  "amount_cents",
  "cited_snapshot_dates",
  "currency",
] as const;

export interface InvoiceCsvContext {
  orgName: string;
}

/**
 * One invoice as CSV rows — a header line, then one line per invoice line, then
 * a total line. Streamed by the route (the audit-export pattern), so a long
 * invoice never has to be held in memory, and every cell goes through
 * `csvCell` so nothing a spreadsheet would run as a formula escapes.
 *
 * PHI-free by construction: the only columns are an invoice number, a status,
 * the hospital's own name, dates, counts and cents.
 */
export function* invoiceCsvLines(
  invoice: Pick<
    BillingInvoice,
    | "number"
    | "status"
    | "periodStart"
    | "periodEnd"
    | "issuedAt"
    | "dueOn"
    | "paidAt"
    | "lines"
    | "totalCents"
    | "currency"
  >,
  ctx: InvoiceCsvContext,
): Generator<string> {
  yield csvLine([...INVOICE_CSV_COLUMNS]);
  const common = [
    invoice.number,
    invoice.status,
    ctx.orgName,
    invoice.periodStart,
    invoice.periodEnd,
    invoice.issuedAt ? invoice.issuedAt.toISOString() : "",
    invoice.dueOn ?? "",
    invoice.paidAt ? invoice.paidAt.toISOString() : "",
  ];
  for (const line of invoice.lines) {
    yield csvLine([
      ...common,
      line.description,
      line.quantity,
      line.unitCents,
      line.amountCents,
      line.citedDates.join("|"),
      invoice.currency,
    ]);
  }
  yield csvLine([...common, "TOTAL", "", "", invoice.totalCents, "", invoice.currency]);
}

/** A one-line human summary for a list row. Never a guess about payment. */
export function invoiceSummary(invoice: {
  number: string;
  status: InvoiceStatus | string;
  totalCents: number;
  currency: string;
}): string {
  return `${invoice.number} — ${formatCents(invoice.totalCents, invoice.currency)} (${invoice.status})`;
}

export const INVOICE_CSV_CELL = csvCell;
