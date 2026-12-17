import type { Express, Request, Response } from "express";
import {
  MAX_INVOICE_CENTS,
  billingBusinessSchema,
  billingExportQuerySchema,
  billingPlanCreateSchema,
  billingPlanPatchSchema,
  invoiceAdjustmentSchema,
  invoiceGenerateSchema,
  invoicePaidSchema,
  invoiceRefundSchema,
  invoiceVoidSchema,
  orgContractPutSchema,
  paymentReverseSchema,
  type BillingInvoice,
  type BillingPayment,
  type BillingPlan,
  type OrgContract,
  type Organization,
} from "@shared/schema";
import { BILLABLE_SEAT_ROLES, INVOICE_STATUSES, addDays, percentToBps, seatPriceForRole } from "@shared/billing";
import { MODULES } from "@shared/modules";
import { appendAudit } from "../audit.js";
import { billingToday, contractBillingWindow, effectivePerSeatCents, resolveContract } from "../billing/contracts.js";
import { BUSINESS_SETTING_KEY, loadBusinessDetails, normalizeBusiness, platformOrgId } from "../billing/business.js";
import { createDraftInvoice } from "../billing/generate.js";
import { refuseInvalid } from "../billing/validation.js";
import { csvLine } from "../compliance/audit-export.js";
import { invoiceTaxCents } from "../billing/invoices.js";
import { seatEntitlementFor } from "../billing/entitlements.js";
import { generateInvoiceLines, recomputeInvoice, type InvoiceLine } from "../billing/invoices.js";
import { buildCard, integrationForModule } from "../integrations/registry.js";
import { BILLABLE_SEAT_RULE, seatUsageFor } from "../billing/seats.js";
import { stripePlatformConfig } from "../billing/stripe-config.js";
import {
  createStripeCustomer,
  createStripeInvoice,
  createStripeInvoiceItem,
  finalizeStripeInvoice,
  sendStripeInvoice,
  voidStripeInvoice,
} from "../billing/stripe.js";
import { getModules, isModuleEnabled, setModule } from "../modules.js";
import { isPlatformOrg } from "../billing/seats.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { InvoiceMoneyError, storage } from "../storage.js";
import { invoiceDownloadFormat, publicContract, publicInvoice, publicPlan, sendInvoiceDownload } from "./billing.js";

/**
 * The OPERATOR's billing console (developer console → Billing). Plans are
 * platform-wide; a contract belongs to one hospital.
 *
 *   GET    /api/dev/billing/plans
 *   POST   /api/dev/billing/plans
 *   PATCH  /api/dev/billing/plans/:id              edit, archive / unarchive
 *   GET    /api/dev/billing/contracts              every tenant, seats, status
 *   GET    /api/dev/billing/contracts/:orgId
 *   PUT    /api/dev/billing/contracts/:orgId       put a hospital on a plan
 *   DELETE /api/dev/billing/contracts/:orgId       back to unlimited/unbilled
 *   POST   /api/dev/billing/contracts/:orgId/apply-plan-features
 *                                                  switch the plan's features on
 *   GET    /api/dev/billing/invoices               every hospital; ?orgId= ?status=
 *   POST   /api/dev/billing/invoices               generate a draft
 *   POST   /api/dev/billing/invoices/:id/adjustments          credit / charge on a draft
 *   DELETE /api/dev/billing/invoices/:id/adjustments/:index   remove one
 *   GET    /api/dev/billing/invoices/:id/download  CSV, or ?format=html to print
 *   POST   /api/dev/billing/invoices/:id/issue | void | mark-paid | stripe
 *
 * MONEY IS COMPUTED HERE AND NOWHERE ELSE. A price is per seat per month; an
 * invoice's lines, discount, tax and totals come from server/billing/
 * invoices.ts. The browser sends a period, a description or a signed amount —
 * never a total.
 *
 * Developer role only. These routes are deliberately NOT gated by the
 * `billing` module: the console has to work in order to switch it on for a
 * hospital, and the operator's own view of their business is not a tenant
 * feature.
 *
 * Every write is audited IN THE TENANT'S OWN TRAIL at medium risk — a hospital
 * that exports its audit trail can see when its contract changed and who did
 * it. The details carry ids, a plan code and a status: never the billing
 * contact's name or email (that is personal data the trail does not need), and
 * never anything clinical.
 *
 * NOTHING IS SEEDED. A plan nobody typed would be a price shown as real.
 */

const NO_PHI = { /* marker: nothing in this file reads patient data */ };
void NO_PHI;

async function tenantOr404(req: Request, res: Response): Promise<Organization | null> {
  const orgId = Number(req.params.orgId);
  if (!Number.isInteger(orgId) || orgId <= 0) {
    res.status(400).json({ error: "validation_error" });
    return null;
  }
  const org = await storage().getOrganization(orgId);
  if (!org) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  if (isPlatformOrg(org)) {
    // DocTurn does not bill itself.
    res.status(409).json({ error: "platform_org_not_billable" });
    return null;
  }
  return org;
}

async function invoiceOr404(req: Request, res: Response): Promise<BillingInvoice | null> {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "validation_error" });
    return null;
  }
  const inv = await storage().getInvoice(id);
  if (!inv) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  return inv;
}

/**
 * Console roll-ups. Only ISSUED invoices are money the operator is owed, and
 * what is owed is the BALANCE (partial payments count). `byCurrency` is the
 * one to show: a sum across currencies means nothing (`issuedCents` /
 * `paidCents` are kept for older callers).
 */
function invoiceTotals(invoices: readonly BillingInvoice[], today: string = billingToday()) {
  let issuedCents = 0;
  let paidCents = 0;
  let overdueCount = 0;
  const byCurrency: Record<
    string,
    { outstandingCents: number; paidCents: number; draftCents: number; overdueCents: number; refundedCents: number }
  > = {};
  for (const i of invoices) {
    const c = (byCurrency[i.currency] ??= { outstandingCents: 0, paidCents: 0, draftCents: 0, overdueCents: 0, refundedCents: 0 });
    const received = i.paidCents ?? 0;
    if (i.status === "issued") {
      const balance = Math.max(0, i.totalCents - received);
      issuedCents += balance;
      c.outstandingCents += balance;
      if (i.dueOn && i.dueOn < today) {
        c.overdueCents += balance;
        overdueCount += 1;
      }
    }
    if (i.status !== "void") {
      paidCents += received;
      c.paidCents += received;
    }
    c.refundedCents += i.refundedCents ?? 0;
    if (i.status === "draft") c.draftCents += i.totalCents;
  }
  return { count: invoices.length, issuedCents, paidCents, overdueCount, byCurrency };
}

/** A money refusal from storage, in plain words. */
function moneyRefusal(res: Response, err: unknown) {
  if (!(err instanceof InvoiceMoneyError)) throw err;
  const fmt = (c: unknown) => (typeof c === "number" ? "$" + (c / 100).toFixed(2) : "");
  const words: Record<InvoiceMoneyError["code"], [number, string]> = {
    not_found: [404, "That invoice does not exist."],
    not_issued: [409, "A draft cannot be paid. Issue it first."],
    is_void: [409, "This invoice is void, so nothing is owed on it."],
    already_paid: [409, "This invoice is already paid in full."],
    more_than_balance: [409, `That is more than the balance still owed (${fmt(err.detail.balanceCents)}). Nothing was recorded.`],
    not_paid: [409, "No payment is recorded on this invoice, so there is nothing to refund or credit."],
    more_than_paid: [409, `That is more than was paid and not yet refunded (${fmt(err.detail.availableCents)}). Nothing was recorded.`],
    payment_not_found: [404, "That payment is not on this invoice."],
    already_reversed: [409, "That payment was already reversed."],
    too_large: [400, "That amount is larger than one invoice can hold."],
  };
  const [status, message] = words[err.code];
  return res.status(status).json({ error: err.code, message, ...err.detail });
}

/** A payment row as the console shows it. Amounts, dates, a reference — no PHI. */
function publicPayment(p: BillingPayment) {
  return {
    id: p.id,
    kind: p.kind,
    amountCents: p.amountCents,
    currency: p.currency,
    receivedOn: p.receivedOn,
    reference: p.reference,
    note: p.note,
    source: p.source,
    recordedAt: p.createdAt.toISOString(),
    reversed: !!p.reversedAt,
    reversedAt: p.reversedAt ? p.reversedAt.toISOString() : null,
    reversalReason: p.reversalReason,
  };
}

/** Every price a contract pays under a plan: the standard one and each role's. */
function pricesUnder(contract: OrgContract, plan: Pick<BillingPlan, "perSeatPriceCents" | "rolePrices">) {
  const out: Record<string, number> = { standard: effectivePerSeatCents(contract, plan) };
  for (const role of BILLABLE_SEAT_ROLES) out[role] = seatPriceForRole(role, contract, plan);
  return out;
}

/** An empty role-price map is stored as null: one price for everybody. */
function rolePricesOrNull(m: Record<string, number> | null | undefined): Record<string, number> | null {
  return m && Object.keys(m).length > 0 ? m : null;
}

export function registerDevBillingRoutes(app: Express) {
  /* ── plans ──────────────────────────────────────────────────────────────── */

  app.get("/api/dev/billing/plans", requireAuth, requireRole("developer"), async (req, res) => {
    const includeArchived = String(req.query.archived ?? "") === "true";
    const plans = await storage().listBillingPlans(includeArchived);
    const inUse = new Map<number, number>();
    for (const c of await storage().listOrgContracts()) {
      inUse.set(c.planId, (inUse.get(c.planId) ?? 0) + 1);
    }
    res.json({
      plans: plans.map((p) => ({
        ...publicPlan(p),
        showOnWebsite: !!p.showOnWebsite,
        archived: !!p.archivedAt,
        contracts: inUse.get(p.id) ?? 0,
      })),
    });
  });

  app.post("/api/dev/billing/plans", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = billingPlanCreateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const d = parsed.data;
    if (await storage().getBillingPlanByCode(d.code)) {
      return res.status(409).json({ error: "code_taken" });
    }
    const plan = await storage().createBillingPlan({
      code: d.code,
      name: d.name,
      moduleIds: d.moduleIds,
      perSeatPriceCents: d.perSeatPriceCents,
      rolePrices: rolePricesOrNull(d.rolePrices),
      currency: d.currency,
      showOnWebsite: d.showOnWebsite ?? false,
      createdBy: me.id,
    });
    // A plan is the operator's own record, so it is filed in the operator's org.
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "billing.plan_create",
      resourceType: "billing_plan",
      resourceId: plan.id,
      details: { code: plan.code, perSeatPriceCents: plan.perSeatPriceCents, currency: plan.currency },
      riskLevel: "medium",
    });
    res.status(201).json({ plan: { ...publicPlan(plan), showOnWebsite: !!plan.showOnWebsite, archived: false, contracts: 0 } });
  });

  app.patch("/api/dev/billing/plans/:id", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "validation_error" });
    const parsed = billingPlanPatchSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const existing = await storage().getBillingPlan(id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    const d = parsed.data;
    if (d.code && d.code !== existing.code && (await storage().getBillingPlanByCode(d.code))) {
      return res.status(409).json({ error: "code_taken" });
    }
    // A PRICE CHANGE REPRICES EVERY HOSPITAL ON THE PLAN whose contract does
    // not fix its own price. Say how many, and refuse until the request
    // repeats that number — the operator has then seen it.
    const nextPrices = {
      perSeatPriceCents: d.perSeatPriceCents ?? existing.perSeatPriceCents,
      rolePrices: d.rolePrices !== undefined ? rolePricesOrNull(d.rolePrices) : existing.rolePrices,
    };
    const orgNames = new Map((await storage().listOrganizations()).map((o) => [o.id, o.name]));
    const repriced = (await storage().listOrgContracts())
      .filter((c) => c.planId === id)
      .map((c) => ({ contract: c, before: pricesUnder(c, existing), after: pricesUnder(c, nextPrices) }))
      .filter((r) => JSON.stringify(r.before) !== JSON.stringify(r.after));
    if (repriced.length > 0 && d.confirmRepriceCount !== repriced.length) {
      const names = repriced.map((r) => orgNames.get(r.contract.organizationId) ?? "a hospital");
      return res.status(409).json({
        error: "confirm_reprice",
        count: repriced.length,
        hospitals: names,
        message:
          `This changes the price for ${repriced.length} hospital${repriced.length === 1 ? "" : "s"} on this plan (${names.join(", ")}). ` +
          "Their next invoice — including one for the current month — uses the new price for its whole period. " +
          "Confirm to go ahead, or create a new plan for new customers instead.",
      });
    }
    const plan = await storage().updateBillingPlan(id, {
      ...(d.code != null ? { code: d.code } : {}),
      ...(d.name != null ? { name: d.name } : {}),
      ...(d.moduleIds != null ? { moduleIds: d.moduleIds } : {}),
      ...(d.perSeatPriceCents != null ? { perSeatPriceCents: d.perSeatPriceCents } : {}),
      ...(d.rolePrices !== undefined ? { rolePrices: rolePricesOrNull(d.rolePrices) } : {}),
      ...(d.currency != null ? { currency: d.currency } : {}),
      ...(d.showOnWebsite != null ? { showOnWebsite: d.showOnWebsite } : {}),
      ...(d.archived != null ? { archivedAt: d.archived ? new Date() : null } : {}),
    });
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "billing.plan_update",
      resourceType: "billing_plan",
      resourceId: id,
      details: {
        code: plan?.code ?? existing.code,
        changedKeys: Object.keys(d).filter((k) => k !== "confirmRepriceCount").sort(),
        ...(d.archived != null ? { archived: d.archived } : {}),
        ...(d.perSeatPriceCents != null && d.perSeatPriceCents !== existing.perSeatPriceCents
          ? { previousPerSeatPriceCents: existing.perSeatPriceCents, perSeatPriceCents: d.perSeatPriceCents }
          : {}),
        ...(d.rolePrices !== undefined ? { previousRolePrices: existing.rolePrices ?? {}, rolePrices: rolePricesOrNull(d.rolePrices) ?? {} } : {}),
        repricedHospitals: repriced.length,
      },
      riskLevel: "medium",
    });
    // …and in EACH affected hospital's own trail, with the old and new price.
    for (const r of repriced) {
      await appendAudit({
        organizationId: r.contract.organizationId,
        userId: me.id,
        action: "billing.contract_repriced",
        resourceType: "organization",
        resourceId: r.contract.organizationId,
        details: {
          planId: id,
          code: plan?.code ?? existing.code,
          currency: plan?.currency ?? existing.currency,
          previousPerSeatCents: r.before.standard,
          perSeatCents: r.after.standard,
          previousPrices: r.before,
          prices: r.after,
        },
        riskLevel: "medium",
      });
    }
    res.json({
      plan: { ...publicPlan(plan!), showOnWebsite: !!plan!.showOnWebsite, archived: !!plan!.archivedAt, contracts: await storage().countContractsOnPlan(id) },
    });
  });

  /* ── contracts ──────────────────────────────────────────────────────────── */

  /** Every tenant: seats, contract status, what it is worth. The console list. */
  app.get("/api/dev/billing/contracts", requireAuth, requireRole("developer"), async (_req, res) => {
    const db = storage();
    const orgs = (await db.listOrganizations()).filter((o) => !isPlatformOrg(o));
    const plans = new Map((await db.listBillingPlans(true)).map((p) => [p.id, p]));
    const rows = [];
    /**
     * Per CURRENCY, never one number: a contract's currency is fixed per
     * contract, and adding USD cents to EUR cents would produce a total that
     * means nothing. The console shows one line per currency.
     */
    const committedByCurrency: Record<string, number> = {};
    for (const org of orgs) {
      const { contract, view } = await resolveContract(db, org.id);
      const plan = contract ? plans.get(contract.planId) ?? null : null;
      const seats = await seatUsageFor(db, org.id);
      const perSeatCents = contract && plan ? effectivePerSeatCents(contract, plan) : null;
      // ONE MONTH of this contract at today's head count, from the same
      // generator an invoice uses (role prices and the discount included; tax
      // is not revenue and is left out).
      const monthlyCents =
        contract && plan
          ? generateInvoiceLines(contract, plan, [
              { snapshotDate: "today", seatCount: seats.live.total, breakdown: seats.live.byRole },
            ]).subtotalCents
          : null;
      // A SUSPENDED hospital accrues nothing while suspended, so it is not
      // in the estimate (its row says Suspended instead).
      const suspended = !!org.suspendedAt;
      if (!suspended && monthlyCents != null && plan && (view.status === "active" || view.status === "trial" || view.status === "past_due")) {
        committedByCurrency[plan.currency] = (committedByCurrency[plan.currency] ?? 0) + monthlyCents;
      }
      rows.push({
        orgId: org.id,
        orgCode: org.code,
        orgName: org.name,
        timezone: org.timezone,
        suspended,
        contract: contract ? publicContract(contract) : null,
        plan: plan ? publicPlan(plan) : null,
        view,
        seats,
        perSeatCents,
        monthlyCents,
        /** Over the committed seat count — an invoice line, never a blocker. */
        overageSeats: contract ? Math.max(0, seats.live.total - contract.committedSeats) : 0,
      });
    }
    // Whether the operator has configured Stripe AT ALL, so the console can
    // say in plain words who issues invoices and who marks them paid. The
    // per-tenant switch is `billing.stripe`; this is the platform half.
    const { config, missing } = stripePlatformConfig();
    res.json({
      tenants: rows,
      totals: {
        tenants: rows.length,
        /**
         * What one month would bill at TODAY's account counts, per currency —
         * an estimate that moves with head count, not contracted revenue.
         * Suspended hospitals are left out. (`committedByCurrency` is the
         * same number under its older name.)
         */
        estimatedMonthlyByCurrency: committedByCurrency,
        committedByCurrency,
      },
      seatRule: BILLABLE_SEAT_RULE,
      stripe: { configured: !!config, missing },
    });
  });

  app.get("/api/dev/billing/contracts/:orgId", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const org = await tenantOr404(req, res);
    if (!org) return;
    const db = storage();
    // A developer reading a tenant's contract is a cross-tenant read, filed in
    // that tenant's trail before the read — the same rule as every other
    // cross-tenant read in the console.
    await appendAudit({
      organizationId: org.id,
      userId: me.id,
      action: "billing.contract_read",
      resourceType: "organization",
      resourceId: org.id,
      details: { orgId: org.id },
      riskLevel: "low",
    });
    const { contract, plan, view } = await resolveContract(db, org.id);
    res.json({
      orgId: org.id,
      orgCode: org.code,
      orgName: org.name,
      contract: contract ? publicContract(contract) : null,
      plan: plan ? publicPlan(plan) : null,
      view,
      seats: await seatUsageFor(db, org.id),
      entitlement: await seatEntitlementFor(db, org.id),
      stripeCustomerId: contract?.stripeCustomerId ?? null,
      stripeSendInvoiceEmail: contract?.stripeSendInvoiceEmail ?? false,
    });
  });

  app.put("/api/dev/billing/contracts/:orgId", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const org = await tenantOr404(req, res);
    if (!org) return;
    const parsed = orgContractPutSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const d = parsed.data;
    const plan = await storage().getBillingPlan(d.planId);
    if (!plan) return res.status(400).json({ error: "unknown_plan", field: "planId", message: "That plan does not exist." });

    const existing = await storage().getOrgContract(org.id);
    // Two operators on one contract: a save made from a screen opened before
    // someone else's save is refused, not silently laid over it.
    if (d.expectedUpdatedAt != null && (existing?.updatedAt?.toISOString() ?? null) !== d.expectedUpdatedAt) {
      return res.status(409).json({
        error: "contract_changed",
        message: existing
          ? "Someone else changed this contract after you opened it. Nothing was saved — close it, open it again to see their change, then make yours."
          : "This contract was removed after you opened it. Nothing was saved — close it and open it again.",
      });
    }
    // An ARCHIVED plan is no longer sold: it cannot be newly assigned. A
    // hospital already on it stays on it and its contract can still be edited.
    if (plan.archivedAt && existing?.planId !== plan.id) {
      return res.status(409).json({
        error: "plan_archived",
        message: `The plan "${plan.name}" is archived and cannot be assigned. Unarchive it, or choose another plan.`,
      });
    }
    // The past-due clock starts the moment the status is set, and is kept
    // across an unrelated edit so the 30-day grace cannot be reset by accident.
    const pastDueAt =
      d.status === "past_due" ? (existing?.status === "past_due" ? existing.pastDueAt ?? new Date() : new Date()) : null;

    const contract = await storage().upsertOrgContract({
      organizationId: org.id,
      planId: d.planId,
      term: d.term,
      startDate: d.startDate,
      endDate: d.endDate ?? null,
      committedSeats: d.committedSeats,
      priceOverrideCents: d.priceOverrideCents ?? null,
      // Pricing terms this request does not mention are KEPT, so a caller that
      // only knows the older fields cannot wipe a discount by saving.
      rolePriceOverrides:
        d.rolePriceOverrides !== undefined ? rolePricesOrNull(d.rolePriceOverrides) : existing?.rolePriceOverrides ?? null,
      trialFree: existing?.trialFree ?? false,
      trialPriceCents: d.trialPriceCents !== undefined ? d.trialPriceCents : existing?.trialPriceCents ?? null,
      discountBps: d.discountPercent != null ? percentToBps(d.discountPercent) : existing?.discountBps ?? 0,
      taxRateBps: d.taxRatePercent != null ? percentToBps(d.taxRatePercent) : existing?.taxRateBps ?? 0,
      poNumber: d.poNumber ?? null,
      billingContactName: d.billingContactName ?? null,
      billingContactEmail: d.billingContactEmail ?? null,
      status: d.status,
      pastDueAt,
      // Stripe fields are owned by the Stripe path, never overwritten here.
      stripeCustomerId: existing?.stripeCustomerId ?? null,
      stripeSendInvoiceEmail: d.stripeSendInvoiceEmail ?? existing?.stripeSendInvoiceEmail ?? false,
      daysUntilDue: d.daysUntilDue ?? existing?.daysUntilDue ?? 30,
      createdBy: existing?.createdBy ?? me.id,
    });
    await appendAudit({
      organizationId: org.id,
      userId: me.id,
      action: "billing.contract_set",
      resourceType: "organization",
      resourceId: org.id,
      details: {
        // Ids, a plan code, a term, a status and counts. No contact details.
        planId: contract.planId,
        code: plan.code,
        term: contract.term,
        status: contract.status,
        committedSeats: contract.committedSeats,
        perSeatPriceCents: effectivePerSeatCents(contract, plan),
        currency: plan.currency,
        trialPriceCents: contract.trialPriceCents ?? null,
        discountBps: contract.discountBps,
        taxRateBps: contract.taxRateBps,
        rolePricedRoles: Object.keys(contract.rolePriceOverrides ?? {}).sort(),
        previousStatus: existing?.status ?? null,
      },
      riskLevel: "medium",
    });
    const { view } = await resolveContract(storage(), org.id);
    res.json({ contract: publicContract(contract), plan: publicPlan(plan), view });
  });

  app.delete("/api/dev/billing/contracts/:orgId", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const org = await tenantOr404(req, res);
    if (!org) return;
    const existing = await storage().getOrgContract(org.id);
    if (!existing) return res.status(204).end();
    // Its open DRAFTS go with it: a draft can no longer be issued once there
    // is no contract to bill under. Issued and paid invoices stay as they are.
    const voided: string[] = [];
    for (const inv of await storage().listOrgInvoices(org.id, 1000)) {
      if (inv.status !== "draft") continue;
      const done = await storage().transitionInvoice(inv.id, ["draft"], {
        status: "void",
        voidReason: "The hospital was taken off its contract before this draft was issued.",
      });
      if (!done) continue;
      voided.push(inv.number);
      await appendAudit({
        organizationId: org.id,
        userId: me.id,
        action: "billing.invoice_void",
        resourceType: "billing_invoice",
        resourceId: inv.id,
        details: { number: inv.number, previousStatus: "draft", reason: "contract_removed" },
        riskLevel: "medium",
      });
    }
    await storage().deleteOrgContract(org.id);
    await appendAudit({
      organizationId: org.id,
      userId: me.id,
      action: "billing.contract_clear",
      resourceType: "organization",
      resourceId: org.id,
      details: { planId: existing.planId, previousStatus: existing.status, draftsVoided: voided.length },
      riskLevel: "medium",
    });
    res.setHeader("X-Drafts-Voided", String(voided.length));
    res.status(204).end();
  });

  /**
   * "Turn on this plan's features for the hospital." A plan only GRANTS: this
   * switches ON each module the plan lists and never switches anything off.
   *
   * The same rule as the module switch itself (server/routes/modules.ts): an
   * integration's module is NOT switched on while the integration is not
   * configured — it is skipped and reported, with the reason. A module whose
   * prerequisite is still off afterwards is reported too, so the console
   * never claims a feature is live when the server would still refuse it.
   */
  app.post(
    "/api/dev/billing/contracts/:orgId/apply-plan-features",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const org = await tenantOr404(req, res);
      if (!org) return;
      const db = storage();
      const contract = await db.getOrgContract(org.id);
      if (!contract) return res.status(409).json({ error: "no_contract" });
      const plan = await db.getBillingPlan(contract.planId);
      if (!plan) return res.status(409).json({ error: "no_plan" });

      const enabled: string[] = [];
      const alreadyOn: string[] = [];
      const skipped: Array<{ id: string; label: string; reason: string; detail: string }> = [];
      const label = (id: string) => MODULES.find((m) => m.id === id)?.label ?? id;
      let effective = await getModules(org.id);
      // Registry order, so a prerequisite is switched on before what needs it.
      for (const m of MODULES) {
        if (!plan.moduleIds.includes(m.id)) continue;
        if (effective[m.id]) {
          alreadyOn.push(m.id);
          continue;
        }
        const integration = integrationForModule(m.id);
        if (integration) {
          const card = await buildCard(db, integration, org);
          if (!card.canEnable) {
            skipped.push({ id: m.id, label: m.label, reason: "integration_not_ready", detail: card.statusText });
            continue;
          }
        }
        effective = await setModule(org.id, m.id, true, me.id);
        enabled.push(m.id);
        await appendAudit({
          organizationId: org.id,
          userId: me.id,
          action: "module.toggle",
          resourceType: "organization",
          resourceId: org.id,
          details: { orgId: org.id, id: m.id, enabled: true, via: "plan", planId: plan.id },
          riskLevel: "medium",
        });
      }
      // Switched on, but a prerequisite outside the plan is off: still not live.
      for (const id of [...enabled]) {
        if (effective[id]) continue;
        const needs = (MODULES.find((m) => m.id === id)?.requires ?? []).filter((r) => !effective[r]);
        skipped.push({
          id,
          label: label(id),
          reason: "prerequisite_off",
          detail: `Needs ${needs.map(label).join(", ")} switched on first.`,
        });
        enabled.splice(enabled.indexOf(id), 1);
      }
      await appendAudit({
        organizationId: org.id,
        userId: me.id,
        action: "billing.plan_features_apply",
        resourceType: "organization",
        resourceId: org.id,
        details: { planId: plan.id, code: plan.code, enabled, alreadyOn: alreadyOn.length, skipped: skipped.map((s) => s.id) },
        riskLevel: "medium",
      });
      res.json({
        orgId: org.id,
        plan: publicPlan(plan),
        enabled: enabled.map((id) => ({ id, label: label(id) })),
        alreadyOn: alreadyOn.map((id) => ({ id, label: label(id) })),
        skipped,
      });
    },
  );

  /* ── invoices (the manual path — complete and real on its own) ──────────── */

  app.get("/api/dev/billing/invoices", requireAuth, requireRole("developer"), async (req, res) => {
    const db = storage();
    const orgIdRaw = String(req.query.orgId ?? "");
    const orgs = new Map((await db.listOrganizations()).map((o) => [o.id, o]));
    let invoices;
    if (orgIdRaw) {
      const orgId = Number(orgIdRaw);
      if (!Number.isInteger(orgId) || orgId <= 0 || orgId > 2_147_483_647) return res.status(400).json({ error: "validation_error" });
      invoices = await db.listOrgInvoices(orgId, 200);
    } else {
      invoices = await db.listAllInvoices(500);
    }
    const statusRaw = String(req.query.status ?? "");
    if (statusRaw === "overdue") {
      const today = billingToday();
      invoices = invoices.filter((i) => i.status === "issued" && !!i.dueOn && i.dueOn < today);
    } else if (statusRaw) {
      if (!(INVOICE_STATUSES as readonly string[]).includes(statusRaw)) {
        return res.status(400).json({ error: "validation_error" });
      }
      invoices = invoices.filter((i) => i.status === statusRaw);
    }
    const payments = new Map<number, BillingPayment[]>();
    for (const p of await db.listInvoicePayments(invoices.map((i) => i.id))) {
      (payments.get(p.invoiceId) ?? payments.set(p.invoiceId, []).get(p.invoiceId)!).push(p);
    }
    const row = (i: BillingInvoice) => ({
      ...publicInvoice(i),
      orgId: i.organizationId,
      orgCode: orgs.get(i.organizationId)?.code ?? "—",
      orgName: orgs.get(i.organizationId)?.name ?? "—",
      payments: (payments.get(i.id) ?? []).map(publicPayment),
      /** Stripe reported money for this invoice after it was voided here. */
      paidAfterVoid: i.paidAfterVoidAt
        ? { at: i.paidAfterVoidAt.toISOString(), reference: i.paidAfterVoidReference }
        : null,
    });
    res.json({
      invoices: invoices.map(row),
      totals: invoiceTotals(invoices),
      /** Things only the owner can decide: money that arrived for a voided invoice. */
      attention: invoices.filter((i) => i.paidAfterVoidAt).map(row),
    });
  });

  /**
   * Generate a DRAFT from the contract and the period's seat snapshots —
   * only for days the hospital was under its contract (server/billing/
   * generate.ts). The answer says which days were charged, so the console can
   * tell the operator when the period was shortened to the contract's dates.
   */
  app.post("/api/dev/billing/invoices", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = invoiceGenerateSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const d = parsed.data;
    const made = await createDraftInvoice(storage(), { orgId: d.orgId, periodStart: d.periodStart, periodEnd: d.periodEnd, createdBy: me.id });
    if (!made.ok) return res.status(made.status).json(made.body);
    const { invoice, generated, window } = made;
    await appendAudit({
      organizationId: d.orgId,
      userId: me.id,
      action: "billing.invoice_create",
      resourceType: "billing_invoice",
      resourceId: invoice.id,
      details: {
        number: invoice.number,
        periodStart: invoice.periodStart,
        periodEnd: invoice.periodEnd,
        requestedPeriodStart: d.periodStart,
        requestedPeriodEnd: d.periodEnd,
        totalCents: invoice.totalCents,
        taxCents: generated.taxCents,
        currency: invoice.currency,
        peakSeats: generated.peakSeats,
        snapshotDays: generated.snapshotDays,
      },
      riskLevel: "medium",
    });
    res.status(201).json({ invoice: publicInvoice(invoice), generated, charged: window });
  });

  /**
   * A one-off CREDIT (negative) or CHARGE (positive) on a DRAFT. The browser
   * sends a description and a signed amount; the discount stays on the seat
   * charges, and the tax line and both totals are recomputed here. An issued
   * invoice is immutable — void and reissue it instead. A credit larger than
   * what the invoice charges is refused rather than producing a negative
   * invoice (money paid back is recorded as a refund on a paid invoice).
   */
  app.post("/api/dev/billing/invoices/:id/adjustments", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoiceAdjustmentSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    if (inv.status !== "draft") return res.status(409).json({ error: "not_draft", status: inv.status, message: "Only a draft can be changed. Void this invoice and generate a new one." });
    const d = parsed.data;
    if (inv.lines.filter((l) => l.kind === "adjustment").length >= 20) {
      return res.status(409).json({ error: "too_many_adjustments", message: "An invoice takes at most 20 adjustment lines." });
    }
    const next = recomputeInvoice([
      ...(inv.lines as InvoiceLine[]),
      { description: d.description, quantity: 1, unitCents: d.amountCents, amountCents: d.amountCents, citedDates: [], kind: "adjustment" },
    ]);
    if (next.subtotalCents < 0) {
      return res.status(409).json({
        error: "negative_total",
        message: "That credit is larger than what this invoice charges. Nothing was changed.",
      });
    }
    if (next.totalCents > MAX_INVOICE_CENTS) {
      return res.status(400).json({ error: "amount_too_large", message: "That would make the invoice larger than one invoice can hold. Nothing was changed." });
    }
    const saved = await storage().transitionInvoice(inv.id, ["draft"], { lines: next.lines, subtotalCents: next.subtotalCents, totalCents: next.totalCents });
    if (!saved) return res.status(409).json({ error: "not_draft", message: "This invoice changed while you were editing it. Nothing was changed." });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_adjust",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      // The amount and the new total — the description is free text and stays on the invoice.
      details: { number: inv.number, op: "add", amountCents: d.amountCents, totalCents: next.totalCents, previousTotalCents: inv.totalCents, currency: inv.currency },
      riskLevel: "medium",
    });
    res.status(201).json({ invoice: publicInvoice(saved) });
  });

  app.delete("/api/dev/billing/invoices/:id/adjustments/:index", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) return res.status(400).json({ error: "validation_error" });
    if (inv.status !== "draft") return res.status(409).json({ error: "not_draft", status: inv.status });
    const line = inv.lines[index];
    // Only an adjustment can be removed: seat, discount and tax lines are computed.
    if (!line || line.kind !== "adjustment") return res.status(404).json({ error: "not_found" });
    const next = recomputeInvoice((inv.lines as InvoiceLine[]).filter((_, i) => i !== index));
    if (next.subtotalCents < 0) {
      return res.status(409).json({ error: "negative_total", message: "Removing that line would leave a negative invoice. Remove the credit first." });
    }
    const saved = await storage().transitionInvoice(inv.id, ["draft"], { lines: next.lines, subtotalCents: next.subtotalCents, totalCents: next.totalCents });
    if (!saved) return res.status(409).json({ error: "not_draft", message: "This invoice changed while you were editing it. Nothing was changed." });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_adjust",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, op: "remove", amountCents: line.amountCents, totalCents: next.totalCents, previousTotalCents: inv.totalCents, currency: inv.currency },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved) });
  });

  /**
   * The OPERATOR downloads any hospital's invoice — a draft included, so it
   * can be checked before it is issued. CSV (the hospital's own file, from the
   * same generator) or `?format=html`, the printable page. A cross-tenant
   * read: audited in THAT hospital's trail before anything is sent.
   */
  app.get("/api/dev/billing/invoices/:id/download", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const format = invoiceDownloadFormat(req.query.format);
    if (!format) return res.status(400).json({ error: "validation_error" });
    const org = await storage().getOrganization(inv.organizationId);
    const contract = await storage().getOrgContract(inv.organizationId);
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_download",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, format, by: "operator", status: inv.status },
      riskLevel: "low",
    });
    const seller = await loadBusinessDetails(storage());
    sendInvoiceDownload(res, inv, { orgName: org?.name ?? "", orgCode: org?.code ?? null, contract: contract ?? null, seller }, format);
  });

  /**
   * ISSUE. The number is already fixed (allocated with the row); issuing sets
   * the issue time and the due date from the contract's net terms. An issued
   * invoice is immutable except for its status. Only while the hospital is
   * still on a contract that can be billed: a hospital taken off its contract,
   * or whose contract is cancelled or expired, is not sent a new invoice.
   */
  app.post("/api/dev/billing/invoices/:id/issue", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    if (inv.status !== "draft") return res.status(409).json({ error: "not_draft", status: inv.status, message: "Only a draft can be issued." });
    const contract = await storage().getOrgContract(inv.organizationId);
    if (!contract) {
      return res.status(409).json({
        error: "no_contract",
        message: "This hospital is no longer on a contract, so this draft cannot be issued. Void it, or put the hospital back on a contract first.",
      });
    }
    const window = contractBillingWindow(contract, inv.periodStart, inv.periodEnd);
    if (!window.ok && (window.code === "contract_cancelled" || window.code === "contract_expired")) {
      return res.status(409).json({ error: window.code, message: window.message });
    }
    const issuedAt = new Date();
    const dueOn = addDays(issuedAt.toISOString().slice(0, 10), contract.daysUntilDue ?? 30);
    const saved = await storage().transitionInvoice(inv.id, ["draft"], { status: "issued", issuedAt, dueOn });
    if (!saved) return res.status(409).json({ error: "not_draft", message: "Someone else changed this invoice first. Nothing was issued." });
    await storage().recordBillingTransition({
      organizationId: inv.organizationId,
      invoiceId: inv.id,
      stripeEventId: null,
      type: "status_transition",
      fromStatus: "draft",
      toStatus: "issued",
      actorUserId: me.id,
    });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_issue",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, totalCents: inv.totalCents, currency: inv.currency, dueOn },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved) });
  });

  /**
   * VOID. The only correction path for an invoice nothing has been paid on —
   * an issued invoice is never recomputed. The NUMBER IS KEPT FOREVER and is
   * never reused, so the sequence stays gap-free and a hospital's records
   * still line up.
   *
   * An invoice that was sent to STRIPE is voided there first, so the hospital
   * can no longer pay it; if Stripe refuses, nothing changes here. With
   * Stripe not configured on this server there is nothing to call.
   */
  app.post("/api/dev/billing/invoices/:id/void", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoiceVoidSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    if (inv.status === "paid") {
      return res.status(409).json({
        error: "already_paid",
        message: "This invoice is paid, so it cannot be voided. Reverse the payment if it was recorded by mistake, or record a refund or credit note.",
      });
    }
    if (inv.status === "void") return res.json({ invoice: publicInvoice(inv) });
    if ((inv.paidCents ?? 0) > 0) {
      return res.status(409).json({
        error: "has_payments",
        message: "A payment is recorded on this invoice. Reverse it first if it was a mistake, or record a refund or credit note.",
      });
    }
    let stripe: "voided" | "not_sent" | "not_configured" = "not_sent";
    if (inv.stripeInvoiceId) {
      const { config } = stripePlatformConfig();
      if (!config) stripe = "not_configured";
      else {
        const voided = await voidStripeInvoice(config, inv.stripeInvoiceId, `docturn-invoice-${inv.id}-void`);
        if (!voided.ok) {
          return res.status(502).json({
            error: "stripe_failed",
            stage: "void",
            detail: voided.error,
            message: "Stripe did not void its copy of this invoice, so nothing was changed here. The hospital could still pay it in Stripe. Try again.",
          });
        }
        stripe = "voided";
      }
    }
    const saved = await storage().transitionInvoice(inv.id, ["draft", "issued"], { status: "void", voidReason: parsed.data.reason });
    if (!saved) return res.status(409).json({ error: "changed", message: "Someone else changed this invoice first. Nothing was voided." });
    await storage().recordBillingTransition({
      organizationId: inv.organizationId,
      invoiceId: inv.id,
      stripeEventId: null,
      type: "status_transition",
      fromStatus: inv.status,
      toStatus: "void",
      actorUserId: me.id,
      detail: { stripe },
    });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_void",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, reason: parsed.data.reason, previousStatus: inv.status, stripe },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved), stripe });
  });

  /**
   * RECORD A PAYMENT — the operator's own action. "Paid" is never a guess:
   * the row records WHO (their user id), WHEN the money arrived, how much and
   * their reference. The amount defaults to the balance; less is a partial
   * payment and the invoice stays issued with the balance shown. The only
   * other source is a Stripe webhook event id.
   */
  app.post("/api/dev/billing/invoices/:id/mark-paid", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoicePaidSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const d = parsed.data;
    let out;
    try {
      out = await storage().recordInvoicePayment({
        invoiceId: inv.id,
        amountCents: d.amountCents,
        receivedOn: d.receivedOn ?? billingToday(),
        reference: d.reference,
        source: "operator",
        recordedBy: me.id,
      });
    } catch (err) {
      return moneyRefusal(res, err);
    }
    const { invoice, payment, previousStatus } = out;
    if (invoice.status !== previousStatus) {
      await storage().recordBillingTransition({
        organizationId: inv.organizationId,
        invoiceId: inv.id,
        stripeEventId: null,
        type: "status_transition",
        fromStatus: previousStatus,
        toStatus: invoice.status,
        actorUserId: me.id,
        detail: { source: "operator", paymentId: payment.id },
      });
    }
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: invoice.status === "paid" ? "billing.invoice_paid" : "billing.invoice_payment",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: {
        number: inv.number,
        paymentId: payment.id,
        amountCents: payment.amountCents,
        paidCents: invoice.paidCents,
        totalCents: inv.totalCents,
        currency: inv.currency,
        receivedOn: payment.receivedOn,
        source: "operator",
      },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(invoice), payment: publicPayment(payment) });
  });

  /**
   * REVERSE a payment recorded by mistake. Kept on record (who, when, why);
   * it stops counting and a paid invoice goes back to issued with its balance.
   */
  app.post(
    "/api/dev/billing/invoices/:id/payments/:paymentId/reverse",
    requireAuth,
    requireRole("developer"),
    async (req, res) => {
      const me = currentUser(req);
      const inv = await invoiceOr404(req, res);
      if (!inv) return;
      const paymentId = Number(req.params.paymentId);
      if (!Number.isInteger(paymentId) || paymentId <= 0 || paymentId > 2_147_483_647) return res.status(400).json({ error: "validation_error" });
      const parsed = paymentReverseSchema.safeParse(req.body);
      if (!parsed.success) return refuseInvalid(res, parsed.error);
      let out;
      try {
        out = await storage().reverseInvoicePayment({ invoiceId: inv.id, paymentId, reversedBy: me.id, reason: parsed.data.reason });
      } catch (err) {
        return moneyRefusal(res, err);
      }
      const { invoice, payment, previousStatus } = out;
      await storage().recordBillingTransition({
        organizationId: inv.organizationId,
        invoiceId: inv.id,
        stripeEventId: null,
        type: "payment_reversed",
        fromStatus: previousStatus,
        toStatus: invoice.status,
        actorUserId: me.id,
        detail: { paymentId: payment.id, kind: payment.kind, amountCents: payment.amountCents },
      });
      await appendAudit({
        organizationId: inv.organizationId,
        userId: me.id,
        action: "billing.payment_reversed",
        resourceType: "billing_invoice",
        resourceId: inv.id,
        details: {
          number: inv.number,
          paymentId: payment.id,
          kind: payment.kind,
          amountCents: payment.amountCents,
          currency: inv.currency,
          reason: parsed.data.reason,
          previousStatus,
          status: invoice.status,
        },
        riskLevel: "high",
      });
      res.json({ invoice: publicInvoice(invoice), payment: publicPayment(payment) });
    },
  );

  /** A REFUND paid back, or a CREDIT NOTE issued, against money received on this invoice. */
  app.post("/api/dev/billing/invoices/:id/refunds", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoiceRefundSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const d = parsed.data;
    let out;
    try {
      out = await storage().recordInvoiceRefund({
        invoiceId: inv.id,
        kind: d.kind,
        amountCents: d.amountCents,
        on: d.on ?? billingToday(),
        reference: d.reference ?? null,
        note: d.reason,
        recordedBy: me.id,
      });
    } catch (err) {
      return moneyRefusal(res, err);
    }
    await storage().recordBillingTransition({
      organizationId: inv.organizationId,
      invoiceId: inv.id,
      stripeEventId: null,
      type: d.kind,
      fromStatus: inv.status,
      toStatus: out.invoice.status,
      actorUserId: me.id,
      detail: { paymentId: out.payment.id, amountCents: d.amountCents },
    });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: d.kind === "refund" ? "billing.invoice_refund" : "billing.invoice_credit_note",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, paymentId: out.payment.id, amountCents: d.amountCents, currency: inv.currency, on: out.payment.receivedOn },
      riskLevel: "high",
    });
    res.status(201).json({ invoice: publicInvoice(out.invoice), payment: publicPayment(out.payment) });
  });

  /**
   * MONTH-END EXPORT for the accountant: one CSV of every invoice ISSUED
   * between two days (including invoices of hospitals since deleted, from
   * retained_invoices) and every payment, refund and credit note dated in the
   * same days. Streamed; every cell through csvCell; no PHI — hospital names,
   * numbers, dates and cents.
   */
  app.get("/api/dev/billing/export", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = billingExportQuerySchema.safeParse({ from: req.query.from, to: req.query.to });
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const { from, to } = parsed.data;
    const db = storage();
    const orgs = new Map((await db.listOrganizations()).map((o) => [o.id, o]));
    const inRange = (d: Date | null) => !!d && d.toISOString().slice(0, 10) >= from && d.toISOString().slice(0, 10) <= to;
    const all = await db.listAllInvoices(100_000);
    const byId = new Map(all.map((i) => [i.id, i]));
    const retained = await db.listAllRetainedInvoices(100_000);
    const payments = await db.listPaymentsBetween(from, to);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "billing.export",
      resourceType: "billing_invoice",
      resourceId: null,
      details: { from, to, payments: payments.length },
      riskLevel: "medium",
    });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="docturn-billing-${from}-to-${to}.csv"`);
    res.write(
      csvLine([
        "record",
        "hospital_code",
        "hospital",
        "invoice_number",
        "invoice_status",
        "period_start",
        "period_end",
        "issued_on",
        "due_on",
        "currency",
        "subtotal_cents",
        "tax_cents",
        "total_cents",
        "paid_to_date_cents",
        "balance_cents",
        "money_date",
        "money_kind",
        "money_cents",
        "money_reference",
        "money_source",
        "money_reversed",
      ]),
    );
    const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");
    for (const i of [...all].reverse()) {
      if (!inRange(i.issuedAt)) continue;
      const o = orgs.get(i.organizationId);
      res.write(
        csvLine([
          "invoice", o?.code ?? "", o?.name ?? "", i.number, i.status, i.periodStart, i.periodEnd, day(i.issuedAt), i.dueOn ?? "",
          i.currency, i.subtotalCents, invoiceTaxCents(i.lines), i.totalCents, i.paidCents,
          i.status === "void" ? 0 : Math.max(0, i.totalCents - i.paidCents), "", "", "", "", "", "",
        ]),
      );
    }
    for (const r of [...retained].reverse()) {
      if (!inRange(r.issuedAt)) continue;
      res.write(
        csvLine([
          "invoice (hospital deleted)", r.organizationCode ?? "", r.organizationName ?? "", r.number, r.status, r.periodStart, r.periodEnd,
          day(r.issuedAt), r.dueOn ?? "", r.currency, r.subtotalCents, invoiceTaxCents(r.lines as never), r.totalCents,
          r.status === "paid" ? r.totalCents : 0, r.status === "issued" ? r.totalCents : 0, "", "", "", "", "", "",
        ]),
      );
    }
    for (const p of payments) {
      const i = byId.get(p.invoiceId);
      const o = orgs.get(p.organizationId);
      res.write(
        csvLine([
          p.kind, o?.code ?? "", o?.name ?? "", i?.number ?? "", i?.status ?? "", i?.periodStart ?? "", i?.periodEnd ?? "",
          day(i?.issuedAt ?? null), i?.dueOn ?? "", p.currency, "", "", i?.totalCents ?? "", "", "",
          p.receivedOn, p.kind, p.kind === "payment" ? p.amountCents : -p.amountCents, p.reference ?? "", p.source,
          p.reversedAt ? "reversed " + day(p.reversedAt) : "",
        ]),
      );
    }
    res.end();
  });

  /* ── the operator's own business details (printed on every invoice) ────── */

  app.get("/api/dev/billing/business", requireAuth, requireRole("developer"), async (_req, res) => {
    res.json({ business: await loadBusinessDetails(storage()) });
  });

  app.put("/api/dev/billing/business", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = billingBusinessSchema.safeParse(req.body);
    if (!parsed.success) return refuseInvalid(res, parsed.error);
    const db = storage();
    const id = (await platformOrgId(db)) ?? me.organizationId;
    const before = await loadBusinessDetails(db);
    const next = normalizeBusiness({ ...before, ...parsed.data });
    await db.setOrgSetting(id, BUSINESS_SETTING_KEY, next, me.id);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "billing.business_update",
      resourceType: "organization",
      resourceId: id,
      details: { changedKeys: (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== before[k]).sort() },
      riskLevel: "medium",
    });
    res.json({ business: next });
  });

  /**
   * Push an ISSUED invoice to Stripe for collection (module `billing.stripe`).
   *
   * Stripe is the collection rail, so this changes nothing about OUR invoice
   * except remembering the Stripe id: the amount, the lines and the period are
   * already fixed. One Stripe Customer per hospital (remembered on the
   * contract), one Invoice Item per line of our invoice, then a Stripe Invoice
   * with collection_method "send_invoice" and the contract's net terms.
   *
   * No Stripe Subscription object is ever created — see server/billing/stripe.ts
   * for why.
   */
  app.post("/api/dev/billing/invoices/:id/stripe", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const { config, missing } = stripePlatformConfig();
    if (!config) return res.status(409).json({ error: "stripe_not_configured", missing });
    if (!(await isModuleEnabled(inv.organizationId, "billing.stripe"))) {
      return res.status(409).json({ error: "module_disabled", module: "billing.stripe" });
    }
    if (inv.status !== "issued") return res.status(409).json({ error: "not_issued", status: inv.status });
    if (inv.stripeInvoiceId) return res.status(409).json({ error: "already_pushed", stripeInvoiceId: inv.stripeInvoiceId });
    // Stripe would ask for the whole total; part of it has already arrived.
    if ((inv.paidCents ?? 0) > 0) {
      return res.status(409).json({ error: "has_payments", message: "A payment is already recorded on this invoice, so Stripe would ask for the whole amount again. Collect the balance by hand." });
    }

    const org = await storage().getOrganization(inv.organizationId);
    const contract = await storage().getOrgContract(inv.organizationId);
    if (!org || !contract) return res.status(409).json({ error: "no_contract" });
    const plan = await storage().getBillingPlan(contract.planId);
    if (!plan) return res.status(409).json({ error: "no_plan" });

    // One Customer per hospital, remembered on the contract.
    let customerId = contract.stripeCustomerId;
    if (!customerId) {
      const made = await createStripeCustomer(config, { org, contract }, `docturn-org-${org.id}-contract-${contract.id}-customer`);
      if (!made.ok || !made.body?.id) return res.status(502).json({ error: "stripe_failed", stage: "customer", detail: made.error });
      customerId = made.body.id;
      await storage().updateOrgContract(org.id, { stripeCustomerId: customerId });
    }

    // Every Stripe write carries a key derived from OUR invoice, so pressing
    // Push again after a failure part-way (or a lost response) makes Stripe
    // return what it already created instead of a second item or invoice.
    const key = (step: string) => `docturn-invoice-${inv.id}-${step}`;
    for (const [i, raw] of inv.lines.entries()) {
      // Stripe multiplies quantity × unit_amount. A prorated seat line, a
      // discount, a credit or tax is not that product, so it goes over as one
      // item of exactly our amount — Stripe's total always equals ours.
      const line =
        raw.amountCents === raw.quantity * raw.unitCents ? raw : { ...raw, quantity: 1, unitCents: raw.amountCents };
      const item = await createStripeInvoiceItem(config, customerId, inv, line, key(`item-${i}`));
      if (!item.ok) return res.status(502).json({ error: "stripe_failed", stage: "invoice_item", detail: item.error });
    }
    const peakSeats = Math.max(
      contract.committedSeats,
      ...inv.lines.filter((l) => !l.kind || l.kind === "seats" || l.kind === "trial").map((l) => l.quantity),
      0,
    );
    const made = await createStripeInvoice(config, customerId, inv, contract, plan.code, peakSeats, key("invoice"));
    if (!made.ok || !made.body?.id) return res.status(502).json({ error: "stripe_failed", stage: "invoice", detail: made.error });
    const finalized = await finalizeStripeInvoice(config, made.body.id, key("finalize"));
    if (!finalized.ok) return res.status(502).json({ error: "stripe_failed", stage: "finalize", detail: finalized.error });

    // OUTBOUND EMAIL: one explicit call, made only on this contract's opt-in.
    // With no opt-in there is no call at all, so `emailed` below can never
    // claim something the server did not do.
    let emailed = false;
    if (contract.stripeSendInvoiceEmail) {
      const sent = await sendStripeInvoice(config, made.body.id, key("send"));
      if (!sent.ok) return res.status(502).json({ error: "stripe_failed", stage: "send", detail: sent.error });
      emailed = true;
    }

    const saved = await storage().updateInvoice(inv.id, { stripeInvoiceId: made.body.id });
    await storage().recordBillingTransition({
      organizationId: org.id,
      invoiceId: inv.id,
      stripeEventId: null,
      type: "stripe_push",
      fromStatus: inv.status,
      toStatus: inv.status,
      actorUserId: me.id,
      detail: { stripeInvoiceId: made.body.id, emailOptIn: contract.stripeSendInvoiceEmail, emailed },
    });
    await appendAudit({
      organizationId: org.id,
      userId: me.id,
      action: "billing.stripe_push",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: {
        number: inv.number,
        totalCents: inv.totalCents,
        currency: inv.currency,
        // Whether STRIPE emailed the hospital — off unless this contract
        // opted in explicitly, and recorded as what actually happened.
        emailOptIn: contract.stripeSendInvoiceEmail,
        emailed,
      },
      riskLevel: "medium",
    });
    res.json({
      invoice: publicInvoice(saved!),
      stripeInvoiceId: made.body.id,
      /** Truthful: true only when the explicit `send` call was made and succeeded. */
      emailed,
    });
  });
}
