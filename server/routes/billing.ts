import type { Express, Response } from "express";
import { billingContactPatchSchema, type BillingInvoice, type OrgContract } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { INVOICE_HTML_CSP, renderInvoiceHtml } from "../billing/invoice-html.js";
import { invoiceCsvLines, invoiceTaxCents } from "../billing/invoices.js";
import { effectivePerSeatCents, resolveContract } from "../billing/contracts.js";
import { seatEntitlementFor } from "../billing/entitlements.js";
import { BILLABLE_SEAT_RULE, seatUsageFor } from "../billing/seats.js";
import { loadBusinessDetails, type BusinessDetails } from "../billing/business.js";
import { daysLate, isOverdue } from "../billing/cycle.js";
import { stripeConfiguredForOrg } from "../billing/stripe-config.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { storage } from "../storage.js";

/**
 * The HOSPITAL's own billing screen — Settings → Billing (module `billing`,
 * default OFF, so no existing tenant's screens change until the operator
 * turns it on). Directors only; nobody else in a hospital sees billing at all.
 *
 *   GET   /api/billing            the director's own organization's billing
 *
 * Everything here is REAL or absent. There is no demo plan, no sample
 * invoice, and no "Paid" that is not a record of either the operator's own
 * action or a Stripe webhook event. A hospital with no contract — which is
 * every hospital until the operator puts it on one — is told exactly that,
 * and nothing is billed.
 *
 * THE SAFETY INVARIANT: this file reads billing state and nothing else. The
 * only billing refusal in the product is a NEW SEAT (server/billing/
 * entitlements.ts, called from the account-creation routes) and a new
 * organization. Nothing here can refuse a message, a STAT, an escalation, a
 * broadcast, an assignment, the on-call board, the schedule or a sign-in.
 */

const BILLING_ROLES = ["director", "developer"] as const;

export function registerBillingRoutes(app: Express) {
  app.get("/api/billing", requireAuth, requireRole(...BILLING_ROLES), async (req, res) => {
    const me = currentUser(req);
    const db = storage();
    const orgId = me.organizationId;
    const [{ contract, plan, view }, seats, entitlement, invoices] = await Promise.all([
      resolveContract(db, orgId),
      seatUsageFor(db, orgId),
      // The SAME computation the account-creation routes use, so the screen
      // can never say "you have room" while the server refuses the account.
      seatEntitlementFor(db, orgId),
      db.listOrgInvoices(orgId, 100),
    ]);
    const stripe = await stripeConfiguredForOrg(db, orgId);
    const issued = invoices.filter((i) => i.status !== "draft");
    res.json({
      orgId,
      /** Null means exactly that: no contract is on file, nothing is billed. */
      contract: contract ? publicContract(contract) : null,
      plan: plan ? publicPlan(plan) : null,
      view,
      billed: !!contract,
      perSeatCents: contract && plan ? effectivePerSeatCents(contract, plan) : null,
      currency: plan?.currency ?? null,
      seats,
      entitlement,
      /**
       * The hospital's OWN invoices, drafts excluded: a draft is the
       * operator's working copy and has been issued to nobody.
       */
      invoices: issued.map(publicInvoice),
      /**
       * Never "Nothing is billed" beside an invoice that was issued: with no
       * contract but earlier invoices, the sentence says exactly that.
       */
      notice: contract
        ? null
        : issued.length > 0
          ? "No current contract is on file for this organization. The invoices below were issued under an earlier contract and stand as shown."
          : "No billing contract is on file for this organization. Nothing is billed. " +
            "DocTurn will tell you before that changes.",
      /** Who is counted — the same rule the server applies (server/billing/seats.ts). */
      seatRule: BILLABLE_SEAT_RULE,
      /**
       * When Stripe is not configured, the screen says in plain words who
       * issues an invoice and who marks it paid — because that is the truth.
       */
      collection: stripe.configured
        ? { via: "stripe" as const, note: "Invoices are issued through Stripe and marked paid by Stripe when payment settles." }
        : {
            via: "manual" as const,
            note: "Invoices are issued and marked paid by the DocTurn operator by hand. Nothing is charged automatically.",
          },
      prorationNote:
        "Prices are per account per month. An invoice charges its whole months plus 1/30 of a month for each remaining day. " +
        "Each invoice uses the price in effect when it is made, for its whole period. Invoices already issued are never changed.",
    });
  });

  /**
   * The hospital edits its own BILLING CONTACT — the only contract field a
   * director may change, because it is their own staff's name and email, not a
   * commercial term. Everything else is the operator's.
   */
  app.patch("/api/billing/contact", requireAuth, requireRole(...BILLING_ROLES), async (req, res) => {
    const me = currentUser(req);
    const parsed = billingContactPatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const contract = await storage().getOrgContract(me.organizationId);
    if (!contract) return res.status(409).json({ error: "no_contract" });
    const d = parsed.data;
    const saved = await storage().updateOrgContract(me.organizationId, {
      ...(d.billingContactName !== undefined ? { billingContactName: d.billingContactName } : {}),
      ...(d.billingContactEmail !== undefined ? { billingContactEmail: d.billingContactEmail } : {}),
    });
    // The CHANGED KEYS are audited, never the values: a billing contact's name
    // and email are personal data the trail does not need to copy.
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "billing.contact_update",
      resourceType: "organization",
      resourceId: me.organizationId,
      details: { changedKeys: Object.keys(d).sort() },
      riskLevel: "low",
    });
    res.json({ contract: publicContract(saved!) });
  });

  /**
   * The hospital downloads one of its own invoices as CSV. Streamed in the
   * audit-export shape (server/compliance/audit-export.ts): the rows are
   * written as they are produced, every cell goes through `csvCell` so nothing
   * a spreadsheet would run as a formula escapes, and the file carries no PHI
   * — an invoice number, a status, the hospital's own name, dates, counts and
   * cents. Rate-limited in server/app.ts on its own budget.
   *
   * A DRAFT is never downloadable: it is the operator's working copy and has
   * not been issued to anybody.
   */
  app.get("/api/billing/invoices/:id/download", requireAuth, requireRole(...BILLING_ROLES), async (req, res) => {
    const me = currentUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "validation_error" });
    // Scoped read: another tenant's invoice is simply not found.
    const invoice = await storage().getOrgInvoice(me.organizationId, id);
    if (!invoice) return res.status(404).json({ error: "not_found" });
    if (invoice.status === "draft") return res.status(404).json({ error: "not_found" });
    const format = invoiceDownloadFormat(req.query.format);
    if (!format) return res.status(400).json({ error: "validation_error" });
    const org = await storage().getOrganization(me.organizationId);
    const contract = await storage().getOrgContract(me.organizationId);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "billing.invoice_download",
      resourceType: "billing_invoice",
      resourceId: invoice.id,
      details: { number: invoice.number, format },
      riskLevel: "low",
    });
    const seller = await loadBusinessDetails(storage());
    sendInvoiceDownload(res, invoice, { orgName: org?.name ?? "", orgCode: org?.code ?? null, contract: contract ?? null, seller }, format);
  });
}

export type InvoiceDownloadFormat = "csv" | "html";

/** `?format=` — absent means CSV (the original download); anything else is refused. */
export function invoiceDownloadFormat(raw: unknown): InvoiceDownloadFormat | null {
  if (raw === undefined || raw === "" || raw === "csv") return "csv";
  if (raw === "html") return "html";
  return null;
}

/**
 * Write one invoice as a CSV attachment or as the printable HTML page. Shared
 * by the hospital's download and the operator's, so both get the same file.
 * The HTML page replaces the app's own Content-Security-Policy with one that
 * allows nothing but its stylesheet — no script can run on it.
 */
export function sendInvoiceDownload(
  res: Response,
  invoice: BillingInvoice,
  ctx: {
    orgName: string;
    orgCode: string | null;
    contract: Pick<OrgContract, "poNumber" | "billingContactName" | "billingContactEmail"> | null;
    seller?: BusinessDetails | null;
  },
  format: InvoiceDownloadFormat,
) {
  res.setHeader("Cache-Control", "no-store");
  if (format === "html") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", INVOICE_HTML_CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `inline; filename="docturn-invoice-${invoice.number}.html"`);
    res.end(
      renderInvoiceHtml(invoice, {
        orgName: ctx.orgName,
        orgCode: ctx.orgCode,
        poNumber: ctx.contract?.poNumber ?? null,
        billingContactName: ctx.contract?.billingContactName ?? null,
        billingContactEmail: ctx.contract?.billingContactEmail ?? null,
        seller: ctx.seller ?? null,
      }),
    );
    return;
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="docturn-invoice-${invoice.number}.csv"`);
  for (const line of invoiceCsvLines(invoice, { orgName: ctx.orgName })) res.write(line);
  res.end();
}

/** The contract as the HOSPITAL may see it. No operator-only fields. */
export function publicContract(c: {
  id: number;
  planId: number;
  term: string;
  startDate: string;
  endDate: string | null;
  committedSeats: number;
  priceOverrideCents?: number | null;
  rolePriceOverrides?: Record<string, number> | null;
  trialPriceCents?: number | null;
  discountBps?: number;
  taxRateBps?: number;
  poNumber: string | null;
  billingContactName: string | null;
  billingContactEmail: string | null;
  status: string;
  pastDueAt: Date | null;
  daysUntilDue: number;
  updatedAt?: Date | null;
}) {
  return {
    id: c.id,
    planId: c.planId,
    term: c.term,
    startDate: c.startDate,
    endDate: c.endDate,
    committedSeats: c.committedSeats,
    /** This hospital's own prices and terms — what its invoices are computed from. */
    priceOverrideCents: c.priceOverrideCents ?? null,
    rolePriceOverrides: c.rolePriceOverrides ?? null,
    /** Per account per month during the trial; null = the trial is free. */
    trialPriceCents: c.trialPriceCents ?? null,
    discountPercent: (c.discountBps ?? 0) / 100,
    taxRatePercent: (c.taxRateBps ?? 0) / 100,
    poNumber: c.poNumber,
    billingContactName: c.billingContactName,
    billingContactEmail: c.billingContactEmail,
    status: c.status,
    /** When the past-due clock started, so the grace period is auditable. */
    pastDueAt: c.pastDueAt ? c.pastDueAt.toISOString() : null,
    daysUntilDue: c.daysUntilDue,
    /** Sent back with an edit, so a save over someone else's newer change is refused. */
    updatedAt: c.updatedAt ? c.updatedAt.toISOString() : null,
  };
}

/** One invoice as either side may see it. Nothing here is PHI. */
export function publicInvoice(i: {
  id: number;
  organizationId: number;
  number: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  lines: Array<{
    description: string;
    quantity: number;
    unitCents: number;
    amountCents: number;
    citedDates: string[];
    kind?: string;
    rateBps?: number;
  }>;
  subtotalCents: number;
  totalCents: number;
  status: string;
  issuedAt: Date | null;
  dueOn: string | null;
  paidAt: Date | null;
  paidSource: string | null;
  paidByUserId: number | null;
  paidReference: string | null;
  stripeInvoiceId: string | null;
  voidReason: string | null;
  paidCents?: number;
  refundedCents?: number;
  autoGenerated?: boolean;
}) {
  const paidCents = i.paidCents ?? 0;
  return {
    id: i.id,
    number: i.number,
    periodStart: i.periodStart,
    periodEnd: i.periodEnd,
    currency: i.currency,
    lines: i.lines,
    subtotalCents: i.subtotalCents,
    /** The tax line's amount (0 when the contract has no tax rate). */
    taxCents: invoiceTaxCents(i.lines),
    totalCents: i.totalCents,
    status: i.status,
    issuedAt: i.issuedAt ? i.issuedAt.toISOString() : null,
    dueOn: i.dueOn,
    paidAt: i.paidAt ? i.paidAt.toISOString() : null,
    /**
     * WHERE a "Paid" came from, always shown: 'operator' (a named person's own
     * action) or 'stripe' (a webhook event id). Never a guess.
     */
    paidSource: i.paidSource,
    paidReference: i.paidReference,
    stripeInvoiceId: i.stripeInvoiceId,
    voidReason: i.voidReason,
    /** Money received so far (partial payments add up), and what is still owed. */
    paidCents,
    balanceCents: i.status === "void" ? 0 : Math.max(0, i.totalCents - paidCents),
    refundedCents: i.refundedCents ?? 0,
    /** Issued and past its due date. Computed on every read, so never stale. */
    overdue: isOverdue(i),
    daysLate: isOverdue(i) ? daysLate(i) : 0,
    /** Drafted by the server's monthly cycle rather than by hand. */
    autoGenerated: !!i.autoGenerated,
  };
}

export function publicPlan(p: {
  id: number;
  code: string;
  name: string;
  moduleIds: string[];
  perSeatPriceCents: number;
  rolePrices?: Record<string, number> | null;
  currency: string;
}) {
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    moduleIds: p.moduleIds,
    perSeatPriceCents: p.perSeatPriceCents,
    /** role → cents per seat per month; a role not listed pays the plan price. */
    rolePrices: p.rolePrices ?? {},
    currency: p.currency,
  };
}
