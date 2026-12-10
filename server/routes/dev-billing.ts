import type { Express, Request, Response } from "express";
import {
  billingPlanCreateSchema,
  billingPlanPatchSchema,
  invoiceAdjustmentSchema,
  invoiceGenerateSchema,
  invoicePaidSchema,
  invoiceVoidSchema,
  orgContractPutSchema,
  type BillingInvoice,
  type Organization,
} from "@shared/schema";
import { INVOICE_STATUSES, addDays, percentToBps } from "@shared/billing";
import { MODULES } from "@shared/modules";
import { appendAudit } from "../audit.js";
import { effectivePerSeatCents, resolveContract } from "../billing/contracts.js";
import { seatEntitlementFor } from "../billing/entitlements.js";
import { generateInvoiceLines, recomputeInvoice, type InvoiceLine } from "../billing/invoices.js";
import { buildCard, integrationForModule } from "../integrations/registry.js";
import { seatUsageFor } from "../billing/seats.js";
import { stripePlatformConfig } from "../billing/stripe-config.js";
import {
  createStripeCustomer,
  createStripeInvoice,
  createStripeInvoiceItem,
  finalizeStripeInvoice,
  sendStripeInvoice,
} from "../billing/stripe.js";
import { getModules, isModuleEnabled, setModule } from "../modules.js";
import { isPlatformOrg } from "../billing/seats.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { InvoicePeriodTakenError, storage } from "../storage.js";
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
 * Console roll-ups. Only ISSUED invoices are money the operator is owed.
 * `byCurrency` is the one to show: a sum across currencies means nothing
 * (`issuedCents` / `paidCents` are kept for older callers).
 */
function invoiceTotals(invoices: readonly BillingInvoice[]) {
  let issuedCents = 0;
  let paidCents = 0;
  const byCurrency: Record<string, { outstandingCents: number; paidCents: number; draftCents: number }> = {};
  for (const i of invoices) {
    const c = (byCurrency[i.currency] ??= { outstandingCents: 0, paidCents: 0, draftCents: 0 });
    if (i.status === "issued") {
      issuedCents += i.totalCents;
      c.outstandingCents += i.totalCents;
    }
    if (i.status === "paid") {
      paidCents += i.totalCents;
      c.paidCents += i.totalCents;
    }
    if (i.status === "draft") c.draftCents += i.totalCents;
  }
  return { count: invoices.length, issuedCents, paidCents, byCurrency };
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
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const existing = await storage().getBillingPlan(id);
    if (!existing) return res.status(404).json({ error: "not_found" });
    const d = parsed.data;
    if (d.code && d.code !== existing.code && (await storage().getBillingPlanByCode(d.code))) {
      return res.status(409).json({ error: "code_taken" });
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
        changedKeys: Object.keys(d).sort(),
        ...(d.archived != null ? { archived: d.archived } : {}),
      },
      riskLevel: "medium",
    });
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
      if (monthlyCents != null && plan && (view.status === "active" || view.status === "trial" || view.status === "past_due")) {
        committedByCurrency[plan.currency] = (committedByCurrency[plan.currency] ?? 0) + monthlyCents;
      }
      rows.push({
        orgId: org.id,
        orgCode: org.code,
        orgName: org.name,
        timezone: org.timezone,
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
      totals: { tenants: rows.length, committedByCurrency },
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
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const d = parsed.data;
    const plan = await storage().getBillingPlan(d.planId);
    if (!plan) return res.status(400).json({ error: "unknown_plan" });

    const existing = await storage().getOrgContract(org.id);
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
      trialFree: d.trialFree ?? existing?.trialFree ?? false,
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
        trialFree: contract.trialFree,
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
    await storage().deleteOrgContract(org.id);
    await appendAudit({
      organizationId: org.id,
      userId: me.id,
      action: "billing.contract_clear",
      resourceType: "organization",
      resourceId: org.id,
      details: { planId: existing.planId, previousStatus: existing.status },
      riskLevel: "medium",
    });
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
      if (!Number.isInteger(orgId) || orgId <= 0) return res.status(400).json({ error: "validation_error" });
      invoices = await db.listOrgInvoices(orgId, 200);
    } else {
      invoices = await db.listAllInvoices(500);
    }
    const statusRaw = String(req.query.status ?? "");
    if (statusRaw) {
      if (!(INVOICE_STATUSES as readonly string[]).includes(statusRaw)) {
        return res.status(400).json({ error: "validation_error" });
      }
      invoices = invoices.filter((i) => i.status === statusRaw);
    }
    res.json({
      invoices: invoices.map((i) => ({
        ...publicInvoice(i),
        orgId: i.organizationId,
        orgCode: orgs.get(i.organizationId)?.code ?? "—",
        orgName: orgs.get(i.organizationId)?.name ?? "—",
      })),
      totals: invoiceTotals(invoices),
    });
  });

  /** Generate a DRAFT from the contract and the period's seat snapshots. */
  app.post("/api/dev/billing/invoices", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = invoiceGenerateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const d = parsed.data;
    const db = storage();
    const org = await db.getOrganization(d.orgId);
    if (!org) return res.status(404).json({ error: "not_found" });
    if (isPlatformOrg(org)) return res.status(409).json({ error: "platform_org_not_billable" });
    const contract = await db.getOrgContract(d.orgId);
    if (!contract) return res.status(409).json({ error: "no_contract" });
    const plan = await db.getBillingPlan(contract.planId);
    if (!plan) return res.status(409).json({ error: "no_plan" });

    // One invoice per day of service. A second invoice whose period overlaps
    // a draft, issued or paid one would bill the hospital twice for the same
    // seats; a VOIDED invoice does not block (voiding is how a period is
    // re-billed). The refusal names the invoice in the way.
    const overlapping = (await db.listOrgInvoices(d.orgId, 1000)).find(
      (i) => i.status !== "void" && i.periodStart <= d.periodEnd && i.periodEnd >= d.periodStart,
    );
    if (overlapping) {
      return res.status(409).json({
        error: "period_already_invoiced",
        message:
          `Invoice ${overlapping.number} (${overlapping.status}) already covers ${overlapping.periodStart} to ${overlapping.periodEnd}. ` +
          "Void it first to bill that period again.",
        invoice: { id: overlapping.id, number: overlapping.number, status: overlapping.status },
      });
    }

    const snapshots = await db.listSeatSnapshotsInRange(d.orgId, d.periodStart, d.periodEnd);
    if (snapshots.length === 0) {
      // Never invent a count. Without a snapshot there is nothing to cite.
      return res.status(409).json({ error: "no_snapshots", message: "No seat snapshot exists in that period, so there is nothing an invoice line could cite." });
    }
    const generated = generateInvoiceLines(contract, plan, snapshots, { periodStart: d.periodStart, periodEnd: d.periodEnd });
    let invoice;
    try {
      invoice = await db.createInvoiceWithNumber({
        organizationId: d.orgId,
        contractId: contract.id,
        periodStart: d.periodStart,
        periodEnd: d.periodEnd,
        currency: generated.currency,
        lines: generated.lines,
        subtotalCents: generated.subtotalCents,
        totalCents: generated.totalCents,
        status: "draft",
        createdBy: me.id,
      });
    } catch (err) {
      // A second request for the same period got in between the check above
      // and the write: same refusal, nothing created.
      if (!(err instanceof InvoicePeriodTakenError)) throw err;
      const other = await db.getInvoice(err.invoiceId);
      return res.status(409).json({
        error: "period_already_invoiced",
        message: `Invoice ${other?.number ?? ""} already covers part of ${d.periodStart} to ${d.periodEnd}. Void it first to bill that period again.`.replace("  ", " "),
        invoice: other ? { id: other.id, number: other.number, status: other.status } : null,
      });
    }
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
        totalCents: invoice.totalCents,
        taxCents: generated.taxCents,
        currency: invoice.currency,
        peakSeats: generated.peakSeats,
        snapshotDays: generated.snapshotDays,
      },
      riskLevel: "medium",
    });
    res.status(201).json({ invoice: publicInvoice(invoice), generated });
  });

  /**
   * A one-off CREDIT (negative) or CHARGE (positive) on a DRAFT. The browser
   * sends a description and a signed amount; the discount stays on the seat
   * charges, and the tax line and both totals are recomputed here. An issued
   * invoice is immutable — void and reissue it instead. A credit larger than
   * what the invoice charges is refused rather than producing a negative
   * invoice (a refund is not something this console can pay out).
   */
  app.post("/api/dev/billing/invoices/:id/adjustments", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoiceAdjustmentSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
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
    const saved = await storage().updateInvoice(inv.id, { lines: next.lines, subtotalCents: next.subtotalCents, totalCents: next.totalCents });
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
    res.status(201).json({ invoice: publicInvoice(saved!) });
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
    const saved = await storage().updateInvoice(inv.id, { lines: next.lines, subtotalCents: next.subtotalCents, totalCents: next.totalCents });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_adjust",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, op: "remove", amountCents: line.amountCents, totalCents: next.totalCents, previousTotalCents: inv.totalCents, currency: inv.currency },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved!) });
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
    sendInvoiceDownload(res, inv, { orgName: org?.name ?? "", orgCode: org?.code ?? null, contract: contract ?? null }, format);
  });

  /**
   * ISSUE. The number is already fixed (allocated with the row); issuing sets
   * the issue time and the due date from the contract's net terms. An issued
   * invoice is immutable except for its status.
   */
  app.post("/api/dev/billing/invoices/:id/issue", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    if (inv.status !== "draft") return res.status(409).json({ error: "not_draft", status: inv.status });
    const contract = await storage().getOrgContract(inv.organizationId);
    const issuedAt = new Date();
    const dueOn = addDays(issuedAt.toISOString().slice(0, 10), contract?.daysUntilDue ?? 30);
    const saved = await storage().updateInvoice(inv.id, { status: "issued", issuedAt, dueOn });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_issue",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, totalCents: inv.totalCents, currency: inv.currency, dueOn },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved!) });
  });

  /**
   * VOID. The only correction path — an issued invoice is never recomputed.
   * The NUMBER IS KEPT FOREVER and is never reused, so the sequence stays
   * gap-free and a hospital's records still line up.
   */
  app.post("/api/dev/billing/invoices/:id/void", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoiceVoidSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    if (inv.status === "paid") return res.status(409).json({ error: "already_paid" });
    if (inv.status === "void") return res.json({ invoice: publicInvoice(inv) });
    const saved = await storage().updateInvoice(inv.id, { status: "void", voidReason: parsed.data.reason });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_void",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, reason: parsed.data.reason, previousStatus: inv.status },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved!) });
  });

  /**
   * MARK PAID — the operator's own action. "Paid" is never a guess: the row
   * records WHO (their user id), WHEN, the source (`operator`) and their
   * reference. The only other source is a Stripe webhook event id.
   */
  app.post("/api/dev/billing/invoices/:id/mark-paid", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const inv = await invoiceOr404(req, res);
    if (!inv) return;
    const parsed = invoicePaidSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    if (inv.status === "void") return res.status(409).json({ error: "is_void" });
    if (inv.status === "draft") return res.status(409).json({ error: "not_issued" });
    if (inv.status === "paid") return res.json({ invoice: publicInvoice(inv) });
    const paidAt = new Date();
    const saved = await storage().updateInvoice(inv.id, {
      status: "paid",
      paidAt,
      paidSource: "operator",
      paidByUserId: me.id,
      paidReference: parsed.data.reference ?? null,
    });
    await appendAudit({
      organizationId: inv.organizationId,
      userId: me.id,
      action: "billing.invoice_paid",
      resourceType: "billing_invoice",
      resourceId: inv.id,
      details: { number: inv.number, totalCents: inv.totalCents, currency: inv.currency, source: "operator" },
      riskLevel: "medium",
    });
    res.json({ invoice: publicInvoice(saved!) });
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
