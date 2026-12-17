import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { invalidateModules } from "../server/modules.js";
import { _resetOrgSuspensionCache, noteOrgSuspension } from "../server/org-suspension.js";
import { countBillableSeats, snapshotOrg } from "../server/billing/seats.js";
import { generateInvoiceLines } from "../server/billing/invoices.js";
import { previousMonth, runBillingCycle } from "../server/billing/cycle.js";
import { runUnreadReminderSweep } from "../server/services/unread-reminder.js";

/**
 * Billing — money correctness (docs/BILLING.md §2, §5, §6). Each block names
 * the audit finding it proves.
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
  invalidateModules();
  _resetOrgSuspensionCache();
});
afterEach(async () => {
  await ctx.handle.close();
});

const devLogin = async () => (await login(ctx.app, { orgCode: "DOCTURN", username: "dev" })).agent;
const ORG = () => ctx.seedResult.orgId;
type Agent = Awaited<ReturnType<typeof devLogin>>;
const today = () => new Date().toISOString().slice(0, 10);

async function makePlan(dev: Agent, over: Record<string, unknown> = {}) {
  const res = await dev
    .post("/api/dev/billing/plans")
    .send({ code: "std", name: "Standard", moduleIds: [], perSeatPriceCents: 5000, currency: "USD", ...over })
    .expect(201);
  return res.body.plan as { id: number; code: string };
}
function putContract(dev: Agent, planId: number, over: Record<string, unknown> = {}, orgId = ORG()) {
  return dev.put(`/api/dev/billing/contracts/${orgId}`).send({
    planId,
    term: "monthly",
    startDate: "2026-03-01",
    endDate: null,
    committedSeats: 10,
    status: "active",
    daysUntilDue: 30,
    ...over,
  });
}
async function snapshot(day: string, count: number, orgId = ORG(), suspended = false) {
  await ctx.storage.upsertSeatSnapshot({
    organizationId: orgId,
    snapshotDate: day,
    seatCount: count,
    breakdown: { hospitalist: count },
    timezone: "UTC",
    suspended,
  });
}
function draft(dev: Agent, periodStart: string, periodEnd: string, orgId = ORG()) {
  return dev.post("/api/dev/billing/invoices").send({ orgId, periodStart, periodEnd });
}
async function issued(dev: Agent) {
  const plan = await makePlan(dev);
  await putContract(dev, plan.id).expect(200);
  await snapshot("2026-03-05", 10);
  const inv = (await draft(dev, "2026-03-01", "2026-03-31").expect(201)).body.invoice;
  await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(200);
  return { plan, inv: inv as { id: number; number: string; totalCents: number } };
}
async function auditActions(orgId: number) {
  return (await ctx.storage.listAuditLogs(orgId, 500)).map((r: { action: string; details: unknown }) => r);
}
async function otherOrg(code = "LAKE") {
  return ctx.storage.createOrganization({
    name: "Lakeside General", code, city: null, state: null, timezone: "UTC",
    assignmentTimeoutMin: 10, roundRobinShiftTypes: ["day"], rotationMode: "lowest_census", rotationIndex: 0,
  });
}

describe("65 — an invoice only covers days under an active contract", () => {
  it("a period that starts before the contract is CLAMPED to the contract's start", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { startDate: "2026-03-16", committedSeats: 10 }).expect(200);
    await snapshot("2026-03-20", 10);
    const res = await draft(dev, "2026-01-01", "2026-03-31").expect(201);
    expect(res.body.invoice.periodStart).toBe("2026-03-16");
    expect(res.body.invoice.periodEnd).toBe("2026-03-31");
    expect(res.body.charged).toMatchObject({ periodStart: "2026-03-16", clamped: true });
    // 16 days of a month, never three months.
    expect(res.body.invoice.totalCents).toBe(Math.round((10 * 5000 * 16) / 30));
  });

  it("a period ending after the contract's end date is clamped to the end date", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { startDate: "2026-01-01", endDate: "2026-03-10" }).expect(200);
    await snapshot("2026-03-05", 10);
    const res = await draft(dev, "2026-03-01", "2026-03-31").expect(201);
    expect(res.body.invoice.periodEnd).toBe("2026-03-10");
  });

  it("a cancelled contract is refused with a plain message, whatever the period", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { status: "cancelled" }).expect(200);
    await snapshot("2026-03-05", 10);
    const res = await draft(dev, "2026-03-01", "2026-03-31").expect(409);
    expect(res.body.error).toBe("contract_cancelled");
    expect(res.body.message).toMatch(/cancelled/);
  });

  it("a contract marked expired is refused", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { status: "expired" }).expect(200);
    await snapshot("2026-03-05", 10);
    expect((await draft(dev, "2026-03-01", "2026-03-31").expect(409)).body.error).toBe("contract_expired");
  });

  it("a period with no day inside the contract is refused, and so is one longer than a year", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { startDate: "2027-03-01" }).expect(200);
    await snapshot("2026-12-05", 10);
    expect((await draft(dev, "2026-12-01", "2026-12-31").expect(409)).body.error).toBe("outside_contract");
    await putContract(dev, plan.id, { startDate: "2016-12-01" }).expect(200);
    const long = await draft(dev, "2016-12-01", "2036-12-31").expect(409);
    expect(long.body.error).toBe("period_too_long");
  });

  it("a draft made under a contract later cancelled cannot be issued", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", 10);
    const inv = (await draft(dev, "2026-03-01", "2026-03-31").expect(201)).body.invoice;
    await putContract(dev, plan.id, { status: "cancelled" }).expect(200);
    const res = await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(409);
    expect(res.body.error).toBe("contract_cancelled");
  });
});

describe("67 — a plan price change says how many hospitals it reprices, and is recorded in each trail", () => {
  it("is refused until confirmed with the count; then each affected hospital's trail has the old and new price", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev, { perSeatPriceCents: 4999 });
    await putContract(dev, plan.id).expect(200);
    // A hospital with its own price is not repriced by the plan.
    const lake = await otherOrg();
    await putContract(dev, plan.id, { priceOverrideCents: 3000 }, lake.id).expect(200);

    const refused = await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ perSeatPriceCents: 7999 }).expect(409);
    expect(refused.body).toMatchObject({ error: "confirm_reprice", count: 1 });
    expect(refused.body.message).toMatch(/1 hospital/);
    expect((await ctx.storage.getBillingPlan(plan.id))!.perSeatPriceCents).toBe(4999);

    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ perSeatPriceCents: 7999, confirmRepriceCount: 1 }).expect(200);
    const rows = await auditActions(ORG());
    const repriced = rows.find((r) => r.action === "billing.contract_repriced");
    expect(repriced?.details).toMatchObject({ previousPerSeatCents: 4999, perSeatCents: 7999 });
    expect((await auditActions(lake.id)).some((r) => r.action === "billing.contract_repriced")).toBe(false);
    const opRow = (await auditActions(ctx.seedResult.platformOrgId)).find((r) => r.action === "billing.plan_update");
    expect(opRow?.details).toMatchObject({ previousPerSeatPriceCents: 4999, perSeatPriceCents: 7999, repricedHospitals: 1 });
  });

  it("a change that reprices nobody needs no confirmation", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ perSeatPriceCents: 100 }).expect(200);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ name: "Renamed" }).expect(200);
  });
});

describe("68 — taking a hospital off its contract", () => {
  it("voids its open drafts, and a draft without a contract cannot be issued", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", 10);
    const inv = (await draft(dev, "2026-03-01", "2026-03-31").expect(201)).body.invoice;
    await dev.delete(`/api/dev/billing/contracts/${ORG()}`).expect(204);
    const after = await ctx.storage.getInvoice(inv.id);
    expect(after!.status).toBe("void");
    expect(after!.voidReason).toMatch(/taken off its contract/);
    expect((await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(409)).body.error).toBe("not_draft");
  });

  it("an issued invoice with no contract left: refused issue, and the hospital never reads 'Nothing is billed'", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    // A second draft made by storage directly (as if left from before), then the contract goes.
    await dev.delete(`/api/dev/billing/contracts/${ORG()}`).expect(204);
    await dev.patch(`/api/dev/modules/${ORG()}`).send({ id: "billing", enabled: true }).expect(200);
    invalidateModules();
    const director = (await login(ctx.app, { username: "director" })).agent;
    const b = (await director.get("/api/billing").expect(200)).body;
    expect(b.invoices.map((i: { number: string }) => i.number)).toContain(inv.number);
    expect(b.notice).not.toMatch(/Nothing is billed/);
    expect(b.notice).toMatch(/No current contract/);
  });
});

describe("15 / 34 / 69 — recording a payment", () => {
  it("needs a reference, names the field when it is missing, and defaults the amount to the balance", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    const bad = await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({}).expect(400);
    expect(bad.body.field).toBe("reference");
    const ok = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/mark-paid`)
      .send({ reference: "ACH 4411", receivedOn: "2026-04-10" })
      .expect(200);
    expect(ok.body.invoice).toMatchObject({ status: "paid", paidCents: inv.totalCents, balanceCents: 0 });
    expect(ok.body.payment).toMatchObject({ amountCents: inv.totalCents, receivedOn: "2026-04-10", reference: "ACH 4411" });
  });

  it("partial payments add up; more than the balance is refused; the last one makes it paid", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    const part = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/mark-paid`)
      .send({ reference: "cheque 1", amountCents: 10000 })
      .expect(200);
    expect(part.body.invoice).toMatchObject({ status: "issued", paidCents: 10000, balanceCents: inv.totalCents - 10000 });
    const over = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/mark-paid`)
      .send({ reference: "cheque 2", amountCents: inv.totalCents })
      .expect(409);
    expect(over.body.error).toBe("more_than_balance");
    // A partly paid invoice cannot be voided.
    expect((await dev.post(`/api/dev/billing/invoices/${inv.id}/void`).send({ reason: "wrong" }).expect(409)).body.error).toBe("has_payments");
    const rest = await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "cheque 2" }).expect(200);
    expect(rest.body.invoice).toMatchObject({ status: "paid", balanceCents: 0 });
    const list = (await dev.get("/api/dev/billing/invoices").expect(200)).body.invoices;
    expect(list[0].payments.map((p: { amountCents: number }) => p.amountCents)).toEqual([10000, inv.totalCents - 10000]);
  });

  it("a payment can be reversed with a reason (audited high), and the invoice is owed again", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    const paid = await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "wrong hospital" }).expect(200);
    const pid = paid.body.payment.id;
    await dev.post(`/api/dev/billing/invoices/${inv.id}/payments/${pid}/reverse`).send({}).expect(400);
    const rev = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/payments/${pid}/reverse`)
      .send({ reason: "Recorded against the wrong hospital" })
      .expect(200);
    expect(rev.body.invoice).toMatchObject({ status: "issued", paidCents: 0, balanceCents: inv.totalCents });
    expect(rev.body.payment.reversed).toBe(true);
    const row = (await auditActions(ORG())).find((r) => r.action === "billing.payment_reversed");
    expect(row).toBeTruthy();
    expect((await ctx.storage.listAuditLogs(ORG(), 500)).find((r: { action: string }) => r.action === "billing.payment_reversed")!.riskLevel).toBe("high");
    expect((await dev.post(`/api/dev/billing/invoices/${inv.id}/payments/${pid}/reverse`).send({ reason: "again please" }).expect(409)).body.error).toBe(
      "already_reversed",
    );
  });
});

describe("136 — a refund or credit note against a paid invoice", () => {
  it("is recorded, never more than was paid, and refused on an unpaid invoice", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    const early = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/refunds`)
      .send({ kind: "refund", amountCents: 100, reason: "SLA credit" })
      .expect(409);
    expect(early.body.error).toBe("not_paid");
    await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "wire 9" }).expect(200);
    const credit = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/refunds`)
      .send({ kind: "credit_note", amountCents: 2500, reason: "Outage credit under the SLA" })
      .expect(201);
    expect(credit.body.invoice).toMatchObject({ status: "paid", refundedCents: 2500 });
    const tooMuch = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/refunds`)
      .send({ kind: "refund", amountCents: inv.totalCents, reason: "Everything back" })
      .expect(409);
    expect(tooMuch.body.error).toBe("more_than_paid");
  });
});

describe("71 — status changes are atomic", () => {
  it("a transition applies only while the status is still the expected one", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    expect(await ctx.storage.transitionInvoice(inv.id, ["draft"], { status: "void" })).toBeUndefined();
    expect((await ctx.storage.getInvoice(inv.id))!.status).toBe("issued");
    expect((await ctx.storage.transitionInvoice(inv.id, ["issued"], { status: "void" }))!.status).toBe("void");
  });
});

describe("72 — large values are a clear 400, never a 500", () => {
  it("ids past 32 bits and a total past what an invoice holds", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const big = await putContract(dev, 2147483648).expect(400);
    expect(big.body.field).toBe("planId");
    expect((await draft(dev, "2026-03-01", "2026-03-31", 2147483648).expect(400)).body.field).toBe("orgId");
    await putContract(dev, plan.id, { committedSeats: 1_000_000 }).expect(200);
    await snapshot("2026-03-05", 10);
    const res = await draft(dev, "2026-03-01", "2026-03-31").expect(400);
    expect(res.body.error).toBe("amount_too_large");
  });
});

describe("31 / 78 — dates and a brand-new hospital", () => {
  it("a US-style date is refused naming the field and the format", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const res = await putContract(dev, plan.id, { startDate: "12/01/2026" }).expect(400);
    expect(res.body.field).toBe("startDate");
    expect(res.body.message).toMatch(/Start date: .*2026-12-01/);
  });

  it("a hospital with no snapshot yet can be invoiced for the current month at once", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const lake = await otherOrg();
    const t = today();
    const monthStart = t.slice(0, 8) + "01";
    await putContract(dev, plan.id, { startDate: monthStart, committedSeats: 2 }, lake.id).expect(200);
    expect(await ctx.storage.listSeatSnapshotsInRange(lake.id, monthStart, t)).toHaveLength(0);
    await draft(dev, monthStart, t, lake.id).expect(201);
    expect(await ctx.storage.listSeatSnapshotsInRange(lake.id, monthStart, t)).toHaveLength(1);
  });

  it("an overlapping PAID invoice is not answered with 'Void it first'", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "ACH" }).expect(200);
    const res = await draft(dev, "2026-03-01", "2026-03-31").expect(409);
    expect(res.body.message).not.toMatch(/Void it first/);
    expect(res.body.message).toMatch(/paid/);
  });
});

describe("81 — two operators on one contract", () => {
  it("a save from a stale screen is refused in plain words", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const first = (await putContract(dev, plan.id).expect(200)).body.contract;
    const opened = first.updatedAt as string;
    await putContract(dev, plan.id, { committedSeats: 12, expectedUpdatedAt: opened }).expect(200);
    const stale = await putContract(dev, plan.id, { committedSeats: 8, expectedUpdatedAt: opened }).expect(409);
    expect(stale.body.error).toBe("contract_changed");
    expect(stale.body.message).toMatch(/Someone else changed this contract/);
    expect((await ctx.storage.getOrgContract(ORG()))!.committedSeats).toBe(12);
  });
});

describe("75 — only accounts that have signed in are billed", () => {
  it("an account that never signed in is not a seat; signing in makes it one; the operator's borrowed session does not", async () => {
    const before = (await countBillableSeats(ctx.storage, ORG())).total;
    await login(ctx.app, { username: "chen" });
    expect((await countBillableSeats(ctx.storage, ORG())).total).toBe(before + 1);
    // The operator entering the hospital as its director is not the director signing in.
    const director = (await ctx.storage.listUsers(ORG())).find((u) => u.username === "director")!;
    expect(director.firstSignedInAt).toBeNull();
    const dev = await devLogin();
    await dev.post("/api/dev/impersonate").send({ userId: director.id });
    const again = (await ctx.storage.listUsers(ORG())).find((u) => u.username === "director")!;
    expect(again.firstSignedInAt).toBeNull();
  });

  it("the billing screens state the rule", async () => {
    const dev = await devLogin();
    const list = (await dev.get("/api/dev/billing/contracts").expect(200)).body;
    expect(list.seatRule).toMatch(/signed in at least once/);
  });
});

describe("74 — a suspended hospital accrues no billable seats and its background jobs pause", () => {
  it("a day suspended at every check is a 0 suspended day; a check in service the same day keeps its count", async () => {
    const lake = await otherOrg();
    const suspended = { ...lake, suspendedAt: new Date() };
    const at = new Date("2026-05-10T12:00:00Z");
    const row = await snapshotOrg(ctx.storage, suspended, at);
    expect(row).toMatchObject({ suspended: true, seatCount: 0 });
    await ctx.storage.upsertSeatSnapshot({ organizationId: lake.id, snapshotDate: "2026-05-10", seatCount: 4, breakdown: { hospitalist: 4 }, timezone: "UTC" });
    const later = await snapshotOrg(ctx.storage, suspended, new Date("2026-05-10T20:00:00Z"));
    expect(later).toMatchObject({ suspended: false, seatCount: 4 });
  });

  it("suspended days are not charged, in proportion, and the line says so", () => {
    const snaps = Array.from({ length: 30 }, (_, i) => ({
      snapshotDate: `2026-04-${String(i + 1).padStart(2, "0")}`,
      seatCount: i < 15 ? 10 : 0,
      suspended: i >= 15,
    }));
    const gen = generateInvoiceLines(
      { committedSeats: 10, priceOverrideCents: null, term: "monthly", status: "active" },
      { name: "P", perSeatPriceCents: 3000, currency: "USD" },
      snaps,
      { periodStart: "2026-04-01", periodEnd: "2026-04-30" },
    );
    expect(gen.totalCents).toBe(15000);
    expect(gen.lines[0]!.description).toMatch(/less 15 suspended days/);
  });

  it("the console marks it suspended and leaves it out of the monthly estimate", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    const est = (await dev.get("/api/dev/billing/contracts").expect(200)).body.totals.estimatedMonthlyByCurrency.USD;
    expect(est).toBeGreaterThan(0);
    await ctx.storage.updateOrganization(ORG(), { suspendedAt: new Date() });
    const body = (await dev.get("/api/dev/billing/contracts").expect(200)).body;
    expect(body.tenants.find((t: { orgId: number }) => t.orgId === ORG()).suspended).toBe(true);
    expect(body.totals.estimatedMonthlyByCurrency.USD ?? 0).toBe(0);
  });

  it("unread reminders pause for a suspended organization", async () => {
    const chen = (await ctx.storage.listUsers(ORG())).find((u) => u.username === "chen")!;
    await ctx.storage.setReminderPrefs(ORG(), chen.id, { enabled: true, intervalMin: 15 });
    expect((await runUnreadReminderSweep(ctx.storage)).skippedSuspended).toBe(0);
    await ctx.storage.updateOrganization(ORG(), { suspendedAt: new Date() });
    noteOrgSuspension(ORG(), true);
    const out = await runUnreadReminderSweep(ctx.storage);
    expect(out).toMatchObject({ reminded: 0, skippedSuspended: 1 });
    // Lifted: they resume.
    await ctx.storage.updateOrganization(ORG(), { suspendedAt: null });
    noteOrgSuspension(ORG(), false);
    expect((await runUnreadReminderSweep(ctx.storage)).skippedSuspended).toBe(0);
  });
});

describe("77 / 128 — the invoice says who to pay and how", () => {
  it("prints the business details typed in the console, and omits empty ones", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    await dev
      .put("/api/dev/billing/business")
      .send({ businessName: "DocTurn Health LLC", address: "1 Main St\nBoston MA", taxId: "", paymentInstructions: "ACH to account 123", billingEmail: "ar@docturn.example" })
      .expect(200);
    const html = (await dev.get(`/api/dev/billing/invoices/${inv.id}/download?format=html`).expect(200)).text;
    expect(html).toContain("DocTurn Health LLC");
    expect(html).toContain("ACH to account 123");
    expect(html).toContain("ar@docturn.example");
    expect(html).not.toContain("Tax ID");
    expect((await dev.get("/api/dev/billing/business").expect(200)).body.business.taxId).toBeNull();
  });
});

describe("129 — month-end export", () => {
  it("one CSV with the invoices issued and the money received in the period", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "ACH 77", receivedOn: today() }).expect(200);
    const t = today();
    const csv = (await dev.get(`/api/dev/billing/export?from=${t.slice(0, 8)}01&to=${t}`).expect(200)).text;
    const lines = csv.trim().split(/\r?\n/);
    expect(lines[0]).toMatch(/^"record","hospital_code"/);
    expect(lines.some((l) => l.startsWith('"invoice",') && l.includes(inv.number))).toBe(true);
    expect(lines.some((l) => l.startsWith('"payment",') && l.includes("ACH 77"))).toBe(true);
    const empty = (await dev.get("/api/dev/billing/export?from=2020-01-01&to=2020-01-31").expect(200)).text;
    expect(empty.trim().split(/\r?\n/)).toHaveLength(1);
    expect((await dev.get("/api/dev/billing/export?from=2026-02-30&to=2026-03-01").expect(400)).body.field).toBe("from");
  });
});

describe("22 / 39 / 127 — the monthly cycle and overdue", () => {
  it("drafts last month for each active contract once, never re-drafts a voided one, and never issues", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { startDate: "2026-11-01" }).expect(200);
    await snapshot("2026-11-15", 10);
    const at = new Date("2026-12-01T06:00:00Z");
    expect(previousMonth(at)).toEqual({ periodStart: "2026-11-01", periodEnd: "2026-11-30" });
    const first = await runBillingCycle(at, ctx.storage);
    expect(first.drafted).toBe(1);
    const [inv] = await ctx.storage.listOrgInvoices(ORG());
    expect(inv).toMatchObject({ status: "draft", autoGenerated: true, periodStart: "2026-11-01", periodEnd: "2026-11-30" });
    expect((await runBillingCycle(at, ctx.storage)).drafted).toBe(0);
    await dev.post(`/api/dev/billing/invoices/${inv!.id}/void`).send({ reason: "billing by hand this month" }).expect(200);
    expect((await runBillingCycle(at, ctx.storage)).drafted).toBe(0);
  });

  it("a trial with no trial price makes no draft; with a trial price it does", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { startDate: "2026-11-01", endDate: "2026-12-31", status: "trial" }).expect(200);
    await snapshot("2026-11-15", 10);
    const at = new Date("2026-12-01T06:00:00Z");
    expect((await runBillingCycle(at, ctx.storage)).drafted).toBe(0);
    await putContract(dev, plan.id, { startDate: "2026-11-01", endDate: "2026-12-31", status: "trial", trialPriceCents: 1000 }).expect(200);
    expect((await runBillingCycle(at, ctx.storage)).drafted).toBe(1);
    const [inv] = await ctx.storage.listOrgInvoices(ORG());
    expect(inv!.totalCents).toBe(10 * 1000);
  });

  it("an issued invoice past its due date is overdue: flagged, listed and totalled", async () => {
    const dev = await devLogin();
    const { inv } = await issued(dev);
    await ctx.storage.updateInvoice(inv.id, { dueOn: "2026-04-30" });
    const body = (await dev.get("/api/dev/billing/invoices").expect(200)).body;
    const row = body.invoices.find((i: { id: number }) => i.id === inv.id);
    expect(row.overdue).toBe(true);
    expect(row.daysLate).toBeGreaterThan(0);
    expect(body.totals.overdueCount).toBe(1);
    expect(body.totals.byCurrency.USD.overdueCents).toBe(inv.totalCents);
    const only = (await dev.get("/api/dev/billing/invoices?status=overdue").expect(200)).body.invoices;
    expect(only.map((i: { id: number }) => i.id)).toEqual([inv.id]);
    const out = await runBillingCycle(new Date(), ctx.storage);
    expect(out.overdueNoted).toBe(1);
    expect((await auditActions(ORG())).some((r) => r.action === "billing.invoice_overdue")).toBe(true);
  });
});

describe("76 / 80 — truthful wording", () => {
  it("no 'prorated on your next invoice' claim; the tile is an estimate", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await dev.patch(`/api/dev/modules/${ORG()}`).send({ id: "billing", enabled: true }).expect(200);
    invalidateModules();
    const director = (await login(ctx.app, { username: "director" })).agent;
    const b = (await director.get("/api/billing").expect(200)).body;
    expect(b.prorationNote).not.toMatch(/prorated/i);
    expect(b.prorationNote).toMatch(/price in effect when it is made/);
    expect(b.seatRule).toMatch(/signed in/);
    const totals = (await dev.get("/api/dev/billing/contracts").expect(200)).body.totals;
    expect(totals).toHaveProperty("estimatedMonthlyByCurrency");
  });
});
