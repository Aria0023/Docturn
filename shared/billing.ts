/**
 * Organization billing — the shared vocabulary (server and web client).
 *
 * DocTurn (the PLATFORM operator, org code DOCTURN) bills each HOSPITAL (a
 * tenant organization). Money is INTEGER CENTS everywhere; currency is fixed
 * per contract. Nothing in this file touches patient data: a billing record
 * carries a hospital's name, a billing contact, a PO number and seat counts.
 *
 * THE SAFETY INVARIANT: a billing state can only ever refuse a NEW SEAT or a
 * NEW ORGANIZATION. It never touches messaging, STAT, escalation, broadcasts,
 * assignments, on-call, the schedule or sign-in. See docs/BILLING.md and
 * tests/billing-safety-invariant.test.ts.
 */
import {
  BILLING_CURRENCIES,
  CONTRACT_STATUSES,
  CONTRACT_TERMS,
  INVOICE_STATUSES,
  ROLES,
  type Role,
} from "./schema.js";

export { BILLING_CURRENCIES, CONTRACT_STATUSES, CONTRACT_TERMS, INVOICE_STATUSES };

/**
 * A BILLABLE SEAT is a user in a tenant organization who is not deactivated
 * and whose role is one of these — every role that has an account except
 * `developer`. Developers are the platform operator's own staff and the
 * platform organization is never billed.
 *
 * Derived from ROLES rather than written out, so a new clinical role becomes
 * billable the day it is added instead of silently escaping the count.
 */
export const BILLABLE_SEAT_ROLES: readonly Role[] = ROLES.filter((r) => r !== "developer");

export function isBillableSeatRole(role: string): boolean {
  return (BILLABLE_SEAT_ROLES as readonly string[]).includes(role);
}

/** Seat counts for one organization at one moment. */
export interface SeatCount {
  total: number;
  /** role → count; a role with nobody in it is absent. */
  byRole: Record<string, number>;
}

/* ── plans and contracts ──────────────────────────────────────────────────── */

export type ContractTerm = (typeof CONTRACT_TERMS)[number];
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

/** A contract in one of these states still bills and still grants seats. */
export const CONTRACT_STATUSES_IN_GOOD_STANDING: readonly ContractStatus[] = ["trial", "active"];

/**
 * How long a past-due contract keeps behaving exactly as an active one. The
 * hospital's directors and the operator are warned from the first day;
 * nothing changes at all until the grace period has run out, and the only
 * thing that changes then is that a new seat is refused.
 */
export const PAST_DUE_GRACE_DAYS = 30;

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];

/* ── money ────────────────────────────────────────────────────────────────── */

/** Integer cents → "$1,234.50". Never a float, never a locale surprise. */
export function formatCents(cents: number, currency: string = "USD"): string {
  const negative = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const symbol = currency === "USD" || currency === "CAD" ? "$" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : "";
  const body = symbol + grouped + "." + frac;
  const suffix = symbol ? (currency === "USD" ? "" : " " + currency) : " " + currency;
  return (negative ? "-" : "") + body + suffix;
}

/** quantity × unit cents, as integer cents. */
export function lineAmountCents(quantity: number, unitCents: number): number {
  return Math.round(quantity) * Math.round(unitCents);
}

/* ── dates ────────────────────────────────────────────────────────────────── */

export const BILLING_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Add whole days to a `YYYY-MM-DD` day, staying on the calendar. */
export function addDays(day: string, days: number): string {
  const d = new Date(day + "T00:00:00.000Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Inclusive number of days from `from` to `to` (both `YYYY-MM-DD`); 0 when `to` < `from`. */
export function daysInclusive(from: string, to: string): number {
  const n = Math.round((Date.parse(to + "T00:00:00.000Z") - Date.parse(from + "T00:00:00.000Z")) / 86_400_000) + 1;
  return Math.max(0, n);
}

/**
 * Add whole calendar months to a day, clamping to the month's last day
 * (31 Jan + 1 month = 28/29 Feb). Always computed from the original day, so
 * a long period does not drift.
 */
export function addMonthsClamped(day: string, months: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/* ── proration ────────────────────────────────────────────────────────────── */

/**
 * THE PRORATION RULE. A price is per seat PER MONTH. An invoice period
 * (inclusive days) is measured as:
 *
 *   • whole months, counted from the period's first day (1 Mar → 31 Mar is one
 *     month; 15 Mar → 14 Apr is one month; 1 Jan → 31 Dec is twelve), plus
 *   • the days left over, each charged as 1/30 of a month.
 *
 * So the charge is `seats × price × (30 × months + days) ÷ 30`, rounded to the
 * cent once per line. `thirtieths` is that numerator.
 */
export interface PeriodMeasure {
  wholeMonths: number;
  extraDays: number;
  thirtieths: number;
  /** "1 month", "12 months", "15 days (15/30 of a month)", "1 month + 10 days (10/30 of a month)". */
  text: string;
}

export function measurePeriod(periodStart: string, periodEnd: string): PeriodMeasure {
  if (periodEnd < periodStart) return { wholeMonths: 0, extraDays: 0, thirtieths: 0, text: "0 days" };
  const dayAfterEnd = addDays(periodEnd, 1);
  let wholeMonths = 0;
  while (addMonthsClamped(periodStart, wholeMonths + 1) <= dayAfterEnd) wholeMonths++;
  // The leftover is always shorter than a month; a 31-day month's tail can
  // still be 30 days, which is charged as (and never more than) 30/30.
  const extraDays = Math.min(30, daysInclusive(addMonthsClamped(periodStart, wholeMonths), periodEnd));
  const parts: string[] = [];
  if (wholeMonths > 0) parts.push(`${wholeMonths} month${wholeMonths === 1 ? "" : "s"}`);
  if (extraDays > 0) parts.push(`${extraDays} day${extraDays === 1 ? "" : "s"} (${extraDays}/30 of a month)`);
  return { wholeMonths, extraDays, thirtieths: wholeMonths * 30 + extraDays, text: parts.join(" + ") || "0 days" };
}

/** seats × monthly unit cents × thirtieths ÷ 30, rounded to the cent. */
export function proratedCents(quantity: number, unitCents: number, thirtieths: number): number {
  return Math.round((Math.round(quantity) * Math.round(unitCents) * thirtieths) / 30);
}

/** Basis points → "12.5" / "8.25" / "10" (for a line's text and the forms). */
export function bpsToPercentText(bps: number): string {
  return String(Math.round(bps) / 100);
}
/** A percentage with at most two decimals → basis points. */
export function percentToBps(percent: number): number {
  return Math.round(percent * 100);
}
/** `amount × bps ÷ 10 000`, rounded to the cent. */
export function percentOfCents(amountCents: number, bps: number): number {
  return Math.round((amountCents * bps) / 10_000);
}

/* ── per-role prices ──────────────────────────────────────────────────────── */

/**
 * The monthly price of one seat held by `role`. Most specific wins:
 * the contract's price for that role → the plan's price for that role →
 * the contract's price override → the plan's price.
 */
export function seatPriceForRole(
  role: string,
  contract: { priceOverrideCents?: number | null; rolePriceOverrides?: Record<string, number> | null },
  plan: { perSeatPriceCents: number; rolePrices?: Record<string, number> | null },
): number {
  const c = contract.rolePriceOverrides?.[role];
  if (typeof c === "number") return c;
  const p = plan.rolePrices?.[role];
  if (typeof p === "number") return p;
  return contract.priceOverrideCents ?? plan.perSeatPriceCents;
}

/** Human names for the billable roles, for invoice lines and forms. */
export const SEAT_ROLE_LABELS: Record<string, string> = {
  director: "Director",
  er_director: "ER director",
  er_doctor: "ER doctor",
  hospitalist: "Hospitalist",
  staff: "Staff (nurse / clerk)",
};
export function seatRoleLabel(role: string): string {
  return SEAT_ROLE_LABELS[role] ?? role.replace(/_/g, " ");
}
