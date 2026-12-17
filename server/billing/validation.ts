/**
 * A refused billing form says WHICH field and what is wrong with it, in plain
 * words — "Start date: use a date such as 2026-12-01" rather than "check the
 * values". The answer keeps the shape every route already uses
 * (`{ error: "validation_error" }`) and adds `field` and `message`.
 */
import type { Response } from "express";
import type { ZodError } from "zod";

const LABELS: Record<string, string> = {
  planId: "Plan",
  term: "Term",
  status: "Status",
  startDate: "Start date",
  endDate: "End date",
  committedSeats: "Committed accounts",
  priceOverrideCents: "This hospital's price",
  trialPriceCents: "Trial price",
  rolePriceOverrides: "Role prices",
  discountPercent: "Discount",
  taxRatePercent: "Tax rate",
  daysUntilDue: "Net terms",
  poNumber: "PO number",
  billingContactName: "Billing contact",
  billingContactEmail: "Billing email",
  orgId: "Hospital",
  periodStart: "Period start",
  periodEnd: "Period end",
  amountCents: "Amount",
  receivedOn: "Payment date",
  on: "Date",
  reference: "Payment reference",
  reason: "Reason",
  description: "Description",
  code: "Code",
  name: "Name",
  perSeatPriceCents: "Price",
  currency: "Currency",
  businessName: "Business name",
  address: "Address",
  taxId: "Tax ID",
  paymentInstructions: "Payment instructions",
  billingEmail: "Billing email",
  from: "From",
  to: "To",
};

const DATE_FIELDS = new Set(["startDate", "endDate", "periodStart", "periodEnd", "receivedOn", "on", "from", "to"]);

export function describeZodError(error: ZodError): { field: string | null; message: string } {
  const issue = error.issues[0];
  if (!issue) return { field: null, message: "Check the values — nothing was changed." };
  const field = typeof issue.path[0] === "string" ? issue.path[0] : null;
  const label = (field && LABELS[field]) || "A value";
  if (field && DATE_FIELDS.has(field)) {
    if (issue.code === "custom" && /precede|before/.test(issue.message)) {
      return { field, message: `${label} must not be before the start.` };
    }
    if (issue.code === "custom" && /year/.test(issue.message)) return { field, message: `${label}: ${issue.message}.` };
    return { field, message: `${label}: use a real date such as 2026-12-01 (year-month-day), or pick it from the calendar.` };
  }
  if (issue.code === "too_big") return { field, message: `${label} is larger than DocTurn accepts.` };
  if (issue.code === "too_small") {
    return { field, message: issue.origin === "string" ? `${label} is required.` : `${label} is too small.` };
  }
  if (issue.code === "invalid_type" && /undefined/.test(issue.message)) return { field, message: `${label} is required.` };
  if (issue.code === "invalid_format" && issue.format === "email") return { field, message: `${label} is not an email address.` };
  return { field, message: `${label} is not valid.` };
}

/** Answer 400 for a refused body, naming the field. */
export function refuseInvalid(res: Response, error: ZodError) {
  const { field, message } = describeZodError(error);
  return res.status(400).json({ error: "validation_error", field, message });
}
