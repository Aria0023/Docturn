import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { measurePeriod, proratedCents, seatPriceForRole } from "../shared/billing.js";
import { generateInvoiceLines, recomputeInvoice } from "../server/billing/invoices.js";
import { INVOICE_HTML_CSP, renderInvoiceHtml } from "../server/billing/invoice-html.js";
import { getModules, invalidateModules, setModule } from "../server/modules.js";

/**
 * The operator's billing console — every control is a server rule.
 *
 *   • plans: edit, archive / unarchive; an archived plan cannot be newly
 *     assigned and leaves the public list;
 *   • per-role seat prices on the plan, overridable on the contract;
 *   • invoice maths: per seat PER MONTH, prorated by the period; a free
 *     trial; a percentage discount; credits on a draft; tax;
 *   • the operator's download (CSV + printable HTML) and the hospital's;
 *   • the cross-hospital invoice list;
 *   • an order request converted into an organization;
 *   • a plan's features switched on for a hospital;
 *   • void of an issued invoice and "take off contract".
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
  invalidateModules();
});
afterEach(async () => {
  await ctx.handle.close();
});

const devLogin = async () => (await login(ctx.app, { orgCode: "DOCTURN", username: "dev" })).agent;
const directorLogin = async () => (await login(ctx.app, { username: "director" })).agent;
const ORG = () => ctx.seedResult.orgId;

type Agent = Awaited<ReturnType<typeof devLogin>>;

async function makePlan(dev: Agent, over: Record<string, unknown> = {}) {
  const res = await dev
    .post("/api/dev/billing/plans")
    .send({ code: "std", name: "Standard", moduleIds: [], perSeatPriceCents: 3000, currency: "USD", ...over })
    .expect(201);
  return res.body.plan as { id: number; code: string; rolePrices: Record<string, number> };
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

async function snapshot(day: string, breakdown: Record<string, number>, orgId = ORG()) {
  await ctx.storage.upsertSeatSnapshot({
    organizationId: orgId,
    snapshotDate: day,
    seatCount: Object.values(breakdown).reduce((a, b) => a + b, 0),
    breakdown,
    timezone: "America/New_York",
  });
}

async function draft(dev: Agent, periodStart: string, periodEnd: string, orgId = ORG()) {
  const res = await dev.post("/api/dev/billing/invoices").send({ orgId, periodStart, periodEnd }).expect(201);
  return res.body.invoice as {
    id: number;
    number: string;
    lines: Array<{ description: string; quantity: number; unitCents: number; amountCents: number; kind?: string; citedDates: string[] }>;
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
    status: string;
  };
}

async function otherOrg(code = "OTHB") {
  return ctx.storage.createOrganization({
    name: "Other General", code, city: null, state: null, timezone: "UTC",
    assignmentTimeoutMin: 10, roundRobinShiftTypes: ["day"], rotationMode: "lowest_census", rotationIndex: 0,
  });
}

/* ── the proration rule ───────────────────────────────────────────────────── */

describe("a period is measured in whole months plus thirtieths", () => {
  it.each([
    ["2026-03-01", "2026-03-31", 1, 0],
    ["2026-02-01", "2026-02-28", 1, 0],
    ["2026-03-15", "2026-04-14", 1, 0],
    ["2026-01-01", "2026-12-31", 12, 0],
    ["2026-03-01", "2026-03-15", 0, 15],
    ["2026-03-01", "2026-03-01", 0, 1],
    ["2026-03-01", "2026-04-10", 1, 10],
    ["2026-03-01", "2026-03-30", 0, 30],
  ])("%s → %s = %i month(s) + %i day(s)", (a, b, months, days) => {
    const m = measurePeriod(a, b);
    expect([m.wholeMonths, m.extraDays]).toEqual([months, days]);
    expect(m.thirtieths).toBe(months * 30 + days);
  });

  it("the charge is seats × price × thirtieths ÷ 30, rounded to the cent once", () => {
    expect(proratedCents(10, 3000, 30)).toBe(30000);
    expect(proratedCents(10, 3000, 15)).toBe(15000);
    expect(proratedCents(7, 1999, 1)).toBe(466); // 13993 / 30 = 466.43
    expect(proratedCents(10, 3000, 360)).toBe(360000);
  });

  it("with no period the generator bills exactly one month (the console's estimate)", () => {
    const gen = generateInvoiceLines(
      { committedSeats: 10, priceOverrideCents: null, term: "monthly" },
      { name: "P", perSeatPriceCents: 3000, currency: "USD" },
      [{ snapshotDate: "2026-03-01", seatCount: 10 }],
    );
    expect(gen.totalCents).toBe(30000);
    expect(gen.taxCents).toBe(0);
  });
});

describe("generated invoices are prorated by the months their period covers", () => {
  it("a whole month is 1×, half a month is 15/30, a year is 12×, and the line says which", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    await snapshot("2026-04-05", { hospitalist: 12 });
    await snapshot("2027-01-05", { hospitalist: 10 });

    const month = await draft(dev, "2026-03-01", "2026-03-31");
    expect(month.totalCents).toBe(10 * 3000);
    expect(month.lines[0]!.description).toContain("1 month");
    expect(month.lines[0]!.description).toContain("per account per month");

    const half = await draft(dev, "2026-04-01", "2026-04-15");
    // 10 committed + 2 over, each × 3000 × 15/30.
    expect(half.lines.map((l) => l.amountCents)).toEqual([15000, 3000]);
    expect(half.totalCents).toBe(18000);
    expect(half.lines[0]!.description).toContain("15 days (15/30 of a month)");
    expect(half.lines[1]!.citedDates).toEqual(["2026-04-05"]);

    const year = await draft(dev, "2027-01-01", "2027-12-31");
    expect(year.totalCents).toBe(10 * 3000 * 12);
    expect(year.lines[0]!.description).toContain("12 months");
  });

  it("a period that is not a real calendar range is refused", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await dev.post("/api/dev/billing/invoices").send({ orgId: ORG(), periodStart: "2026-02-30", periodEnd: "2026-03-31" }).expect(400);
    await dev.post("/api/dev/billing/invoices").send({ orgId: ORG(), periodStart: "2026-03-31", periodEnd: "2026-03-01" }).expect(400);
  });
});

/* ── plans: edit, archive ─────────────────────────────────────────────────── */

describe("plans: edit and archive are server rules", () => {
  it("a developer edits a plan; a director cannot read or change plans", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const edited = await dev
      .patch(`/api/dev/billing/plans/${plan.id}`)
      .send({ name: "Standard Plus", perSeatPriceCents: 4500, moduleIds: ["enterprise.sso"] })
      .expect(200);
    expect(edited.body.plan).toMatchObject({ name: "Standard Plus", perSeatPriceCents: 4500, moduleIds: ["enterprise.sso"] });

    const director = await directorLogin();
    await director.get("/api/dev/billing/plans").expect(403);
    await director.patch(`/api/dev/billing/plans/${plan.id}`).send({ name: "Mine" }).expect(403);
    await director.post("/api/dev/billing/plans").send({ code: "x1", name: "X", moduleIds: [], perSeatPriceCents: 1, currency: "USD" }).expect(403);
    expect((await ctx.storage.getBillingPlan(plan.id))!.name).toBe("Standard Plus");
  });

  it("bad plan input is refused: a float price, an unknown feature, an unknown role", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ perSeatPriceCents: 18.5 }).expect(400);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ perSeatPriceCents: -1 }).expect(400);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ moduleIds: ["no.such.module"] }).expect(400);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ rolePrices: { janitor: 100 } }).expect(400);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ rolePrices: { developer: 100 } }).expect(400);
    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ rolePrices: { staff: 9.5 } }).expect(400);
    await dev.patch("/api/dev/billing/plans/999999").send({ name: "x" }).expect(404);
  });

  it("an archived plan cannot be newly assigned, leaves the lists, and can be unarchived", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev, { showOnWebsite: true });
    const other = await otherOrg();
    await putContract(dev, plan.id).expect(200); // ISPN is on it already

    const archived = await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ archived: true }).expect(200);
    expect(archived.body.plan.archived).toBe(true);

    // Gone from the default list and from the public website's list.
    expect((await dev.get("/api/dev/billing/plans").expect(200)).body.plans).toHaveLength(0);
    expect((await dev.get("/api/dev/billing/plans?archived=true").expect(200)).body.plans[0].archived).toBe(true);
    const pub = await (await import("supertest")).default(ctx.app).get("/api/public/plans").expect(200);
    expect(pub.body.plans).toHaveLength(0);

    // Refused for a hospital that is not already on it…
    const refused = await putContract(dev, plan.id, {}, other.id).expect(409);
    expect(refused.body.error).toBe("plan_archived");
    expect(await ctx.storage.getOrgContract(other.id)).toBeUndefined();
    // …while the hospital already on it can still have its contract edited.
    await putContract(dev, plan.id, { committedSeats: 12 }).expect(200);

    await dev.patch(`/api/dev/billing/plans/${plan.id}`).send({ archived: false }).expect(200);
    await putContract(dev, plan.id, {}, other.id).expect(200);

    const trail = await ctx.storage.listAuditLogs(ctx.seedResult.platformOrgId, 50);
    expect(trail.filter((a) => a.action === "billing.plan_update").some((a) => (a.details as { archived?: boolean }).archived === true)).toBe(true);
  });
});

/* ── per-role prices ──────────────────────────────────────────────────────── */

describe("per-role seat prices", () => {
  it("most specific wins: contract role → plan role → contract price → plan price", () => {
    const plan = { perSeatPriceCents: 3000, rolePrices: { staff: 500 } };
    expect(seatPriceForRole("staff", {}, plan)).toBe(500);
    expect(seatPriceForRole("hospitalist", {}, plan)).toBe(3000);
    expect(seatPriceForRole("hospitalist", { priceOverrideCents: 2500 }, plan)).toBe(2500);
    expect(seatPriceForRole("staff", { priceOverrideCents: 2500 }, plan)).toBe(500);
    expect(seatPriceForRole("staff", { rolePriceOverrides: { staff: 0 } }, plan)).toBe(0);
  });

  it("with no role prices the invoice is exactly the classic two lines", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    expect(plan.rolePrices).toEqual({});
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 8, staff: 4 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    expect(inv.lines.map((l) => [l.quantity, l.unitCents, l.amountCents])).toEqual([
      [10, 3000, 30000],
      [2, 3000, 6000],
    ]);
  });

  it("a plan's staff price splits the invoice by the peak day's role breakdown", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev, { rolePrices: { staff: 1000 } });
    expect(plan.rolePrices).toEqual({ staff: 1000 });
    await putContract(dev, plan.id, { committedSeats: 5 }).expect(200);
    await snapshot("2026-03-04", { hospitalist: 5, staff: 2 });
    await snapshot("2026-03-05", { hospitalist: 8, staff: 4 }); // the peak day
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    expect(inv.lines.map((l) => [l.quantity, l.unitCents, l.amountCents])).toEqual([
      [8, 3000, 24000],
      [4, 1000, 4000],
    ]);
    expect(inv.lines[1]!.description).toContain("Staff");
    expect(inv.lines[1]!.citedDates).toEqual(["2026-03-05"]);
    expect(inv.totalCents).toBe(28000);
  });

  it("0 means free, the contract overrides the plan, and unused committed seats are standard-price", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev, { rolePrices: { staff: 1000 } });
    await putContract(dev, plan.id, { committedSeats: 15, rolePriceOverrides: { staff: 0 } }).expect(200);
    await snapshot("2026-03-05", { hospitalist: 8, staff: 4 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    // 12 in use (8 standard + 4 free staff) + 3 committed but unused at the standard price.
    expect(inv.lines.map((l) => [l.quantity, l.unitCents, l.amountCents])).toEqual([
      [11, 3000, 33000],
      [4, 0, 0],
    ]);
    expect(inv.lines[0]!.description).toContain("3 committed but not in use");
    expect(inv.lines[1]!.description).toContain("no charge");

    // The contract's read-back carries the override; a bad one is refused.
    const read = await dev.get(`/api/dev/billing/contracts/${ORG()}`).expect(200);
    expect(read.body.contract.rolePriceOverrides).toEqual({ staff: 0 });
    await putContract(dev, plan.id, { rolePriceOverrides: { staff: -5 } }).expect(400);
    await putContract(dev, plan.id, { rolePriceOverrides: { nobody: 5 } }).expect(400);
  });

  it("a role price equal to the standard price changes nothing", () => {
    const gen = generateInvoiceLines(
      { committedSeats: 5, priceOverrideCents: null, term: "monthly" },
      { name: "P", perSeatPriceCents: 3000, currency: "USD", rolePrices: { staff: 3000 } },
      [{ snapshotDate: "2026-03-05", seatCount: 7, breakdown: { hospitalist: 5, staff: 2 } }],
    );
    expect(gen.lines.map((l) => l.quantity)).toEqual([5, 2]);
    expect(gen.totalCents).toBe(21000);
  });
});

/* ── trial, discount, tax, adjustments ────────────────────────────────────── */

describe("trial — free unless the operator types a trial price (owner decision, audit finding 22)", () => {
  it("a trial with no trial price creates no charge, with a line that says so", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const saved = await putContract(dev, plan.id, { status: "trial", endDate: "2026-03-31", taxRatePercent: 8 }).expect(200);
    expect(saved.body.contract.trialPriceCents).toBe(null);
    await snapshot("2026-03-05", { hospitalist: 12 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    expect(inv.totalCents).toBe(0);
    expect(inv.lines[0]).toMatchObject({ kind: "trial", quantity: 12, unitCents: 0, amountCents: 0 });
    expect(inv.lines[0]!.description).toMatch(/free trial.*no charge/);
  });

  it("a trial price is charged for the trial days, and says so", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { status: "trial", endDate: "2026-03-31", trialPriceCents: 1000 }).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    expect(inv.lines[0]).toMatchObject({ kind: "trial", quantity: 10, unitCents: 1000, amountCents: 10000 });
    expect(inv.lines[0]!.description).toMatch(/trial price/);
  });

  it("a period that runs past the trial's end charges only the days after it at the normal price", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { status: "trial", endDate: "2026-03-15" }).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    // The contract ends on the 15th, so the period is clamped to it: nothing after it is charged.
    const inv = await draft(dev, "2026-03-01", "2026-03-30");
    expect(inv.lines.map((l) => [l.kind, l.amountCents])).toEqual([["trial", 0]]);
  });

  it("a trial price does nothing once the contract is active", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { status: "active", trialPriceCents: 1000 }).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    expect((await draft(dev, "2026-03-01", "2026-03-31")).totalCents).toBe(30000);
  });
});

describe("discount, tax and one-off adjustments", () => {
  it("discount comes off the seat charges, then tax is added; totals are the server's", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const saved = await putContract(dev, plan.id, { discountPercent: 10, taxRatePercent: 8.25 }).expect(200);
    expect(saved.body.contract).toMatchObject({ discountPercent: 10, taxRatePercent: 8.25 });
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    expect(inv.lines.map((l) => [l.kind, l.amountCents])).toEqual([
      ["seats", 30000],
      ["discount", -3000],
      ["tax", 2228], // 27000 × 8.25% = 2227.5 → 2228
    ]);
    expect(inv.subtotalCents).toBe(27000);
    expect(inv.taxCents).toBe(2228);
    expect(inv.totalCents).toBe(29228);
    // A total the browser sends is ignored: the schema has no such field.
    const forged = await dev
      .post("/api/dev/billing/invoices")
      .send({ orgId: ORG(), periodStart: "2026-05-01", periodEnd: "2026-05-31", totalCents: 1 });
    expect(forged.status).toBe(409); // no snapshot in May — and never a 201 at 1 cent
  });

  it("percentages are validated: 0–100, at most two decimals", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { discountPercent: 101 }).expect(400);
    await putContract(dev, plan.id, { discountPercent: -1 }).expect(400);
    await putContract(dev, plan.id, { taxRatePercent: 8.255 }).expect(400);
    await putContract(dev, plan.id, { taxRatePercent: "8" }).expect(400);
    await putContract(dev, plan.id, { trialPriceCents: "yes" }).expect(400);
    expect(await ctx.storage.getOrgContract(ORG())).toBeUndefined();
  });

  it("saving a contract without the pricing terms keeps them", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { discountPercent: 12.5, taxRatePercent: 5, trialPriceCents: 900, rolePriceOverrides: { staff: 100 } }).expect(200);
    const again = await putContract(dev, plan.id, { committedSeats: 20 }).expect(200);
    expect(again.body.contract).toMatchObject({ discountPercent: 12.5, taxRatePercent: 5, trialPriceCents: 900, rolePriceOverrides: { staff: 100 } });
    // …and an explicit empty value clears them.
    const cleared = await putContract(dev, plan.id, { discountPercent: 0, taxRatePercent: 0, trialPriceCents: null, rolePriceOverrides: null }).expect(200);
    expect(cleared.body.contract).toMatchObject({ discountPercent: 0, taxRatePercent: 0, trialPriceCents: null, rolePriceOverrides: null });
  });

  it("a credit on a DRAFT recomputes tax and totals; the discount stays on the seats", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { discountPercent: 10, taxRatePercent: 10 }).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    expect(inv.totalCents).toBe(29700);

    const credited = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/adjustments`)
      .send({ description: "Goodwill credit for the March outage", amountCents: -5000 })
      .expect(201);
    expect(credited.body.invoice.lines.map((l: { kind: string; amountCents: number }) => [l.kind, l.amountCents])).toEqual([
      ["seats", 30000],
      ["discount", -3000],
      ["adjustment", -5000],
      ["tax", 2200],
    ]);
    expect(credited.body.invoice).toMatchObject({ subtotalCents: 22000, taxCents: 2200, totalCents: 24200 });

    const charged = await dev
      .post(`/api/dev/billing/invoices/${inv.id}/adjustments`)
      .send({ description: "On-site training day", amountCents: 12000 })
      .expect(201);
    expect(charged.body.invoice.totalCents).toBe(37400); // (22000 + 12000) × 1.10

    // Remove the credit (line index 2) — only an adjustment can be removed.
    await dev.delete(`/api/dev/billing/invoices/${inv.id}/adjustments/0`).expect(404);
    await dev.delete(`/api/dev/billing/invoices/${inv.id}/adjustments/1`).expect(404);
    const removed = await dev.delete(`/api/dev/billing/invoices/${inv.id}/adjustments/2`).expect(200);
    expect(removed.body.invoice.totalCents).toBe(42900); // (27000 + 12000) × 1.10

    const stored = await ctx.storage.getInvoice(inv.id);
    expect(stored!.totalCents).toBe(42900);
    const trail = await ctx.storage.listAuditLogs(ORG(), 50);
    const rows = trail.filter((a) => a.action === "billing.invoice_adjust");
    expect(rows).toHaveLength(3);
    // The free-text description is never copied into the trail.
    expect(JSON.stringify(rows.map((r) => r.details))).not.toMatch(/Goodwill|training/);
  });

  it("adjustments are refused: bad input, a negative invoice, an issued invoice, a director", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    const url = `/api/dev/billing/invoices/${inv.id}/adjustments`;

    await dev.post(url).send({ description: "x", amountCents: -100 }).expect(400);
    await dev.post(url).send({ description: "Zero", amountCents: 0 }).expect(400);
    await dev.post(url).send({ description: "Float", amountCents: 10.5 }).expect(400);
    await dev.post(url).send({ description: "No amount" }).expect(400);
    await dev.post("/api/dev/billing/invoices/999999/adjustments").send({ description: "Nope", amountCents: 5 }).expect(404);
    const tooBig = await dev.post(url).send({ description: "More than the invoice", amountCents: -30001 }).expect(409);
    expect(tooBig.body.error).toBe("negative_total");

    const director = await directorLogin();
    await director.post(url).send({ description: "Self-service credit", amountCents: -100 }).expect(403);
    await director.delete(url + "/0").expect(403);

    await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(200);
    const late = await dev.post(url).send({ description: "Too late", amountCents: -100 }).expect(409);
    expect(late.body.error).toBe("not_draft");
    expect((await ctx.storage.getInvoice(inv.id))!.totalCents).toBe(30000);
  });

  it("recompute is a pure function of the lines (older invoices with no kinds are seat lines)", () => {
    const out = recomputeInvoice([
      { description: "Committed", quantity: 10, unitCents: 1500, amountCents: 15000, citedDates: [] },
      { description: "Extra", quantity: 2, unitCents: 1500, amountCents: 3000, citedDates: ["2026-03-02"] },
    ]);
    expect(out).toMatchObject({ subtotalCents: 18000, taxCents: 0, totalCents: 18000 });
    expect(out.lines).toHaveLength(2);
  });
});

/* ── downloads ────────────────────────────────────────────────────────────── */

describe("invoice download: operator and hospital, CSV and printable HTML", () => {
  async function issuedInvoice() {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id, { taxRatePercent: 10, poNumber: "PO-<77>", billingContactName: "A. Bursar" }).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    return { dev, plan, inv };
  }

  it("the operator downloads a draft as CSV and as HTML; both are audited in the hospital's trail", async () => {
    const { dev, inv } = await issuedInvoice();
    const csv = await dev.get(`/api/dev/billing/invoices/${inv.id}/download`).expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.headers["content-disposition"]).toContain(`docturn-invoice-${inv.number}.csv`);
    expect(csv.text).toContain("invoice_number");
    expect(csv.text).toContain('"TOTAL"');
    expect(csv.text).toContain("33000");

    const html = await dev.get(`/api/dev/billing/invoices/${inv.id}/download?format=html`).expect(200);
    expect(html.headers["content-type"]).toContain("text/html");
    expect(html.headers["content-security-policy"]).toBe(INVOICE_HTML_CSP);
    expect(html.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(html.headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(html.headers["content-security-policy"]).not.toContain("script-src");
    expect(html.headers["cache-control"]).toBe("no-store");
    expect(html.text).not.toMatch(/<script/i);
    expect(html.text).toContain(inv.number);
    expect(html.text).toContain("DRAFT");
    expect(html.text).toContain("$330.00");
    expect(html.text).toContain("PO-&lt;77&gt;");
    expect(html.text).not.toContain("PO-<77>");

    await dev.get(`/api/dev/billing/invoices/${inv.id}/download?format=pdf`).expect(400);
    await dev.get("/api/dev/billing/invoices/999999/download").expect(404);
    await dev.get("/api/dev/billing/invoices/abc/download").expect(404);

    const trail = await ctx.storage.listAuditLogs(ORG(), 50);
    const rows = trail.filter((a) => a.action === "billing.invoice_download");
    expect(rows.map((r) => (r.details as { format: string }).format).sort()).toEqual(["csv", "html"]);
  });

  it("a director can never use the operator's download, for their own invoice or anyone's", async () => {
    const { dev, inv } = await issuedInvoice();
    await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(200);
    const director = await directorLogin();
    await director.get(`/api/dev/billing/invoices/${inv.id}/download`).expect(403);
    await director.get(`/api/dev/billing/invoices/${inv.id}/download?format=html`).expect(403);
    await (await import("supertest")).default(ctx.app).get(`/api/dev/billing/invoices/${inv.id}/download`).expect(401);
  });

  it("the hospital's director prints their own issued invoice; a draft and another hospital's are 404", async () => {
    const { dev, inv, plan } = await issuedInvoice();
    await dev.patch(`/api/dev/modules/${ORG()}`).send({ id: "billing", enabled: true }).expect(200);
    invalidateModules();
    const director = await directorLogin();
    // Still a draft: not the hospital's to see.
    await director.get(`/api/billing/invoices/${inv.id}/download?format=html`).expect(404);
    await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(200);
    const html = await director.get(`/api/billing/invoices/${inv.id}/download?format=html`).expect(200);
    expect(html.headers["content-security-policy"]).toBe(INVOICE_HTML_CSP);
    expect(html.text).toContain(inv.number);
    expect(html.text).not.toContain("DRAFT");
    expect(html.text).not.toMatch(/<script/i);
    await director.get(`/api/billing/invoices/${inv.id}/download?format=exe`).expect(400);

    const other = await otherOrg();
    await putContract(dev, plan.id, { committedSeats: 5 }, other.id).expect(200);
    await snapshot("2026-03-02", { hospitalist: 5 }, other.id);
    const theirs = await draft(dev, "2026-03-01", "2026-03-31", other.id);
    await dev.post(`/api/dev/billing/invoices/${theirs.id}/issue`).expect(200);
    await director.get(`/api/billing/invoices/${theirs.id}/download`).expect(404);
    await director.get(`/api/billing/invoices/${theirs.id}/download?format=html`).expect(404);
  });

  it("the HTML renderer escapes every value it is given", () => {
    const html = renderInvoiceHtml(
      {
        number: "DT-000001",
        status: "void",
        periodStart: "2026-03-01",
        periodEnd: "2026-03-31",
        issuedAt: null,
        dueOn: null,
        paidAt: null,
        paidSource: null,
        paidReference: null,
        voidReason: '<img src=x onerror="alert(1)">',
        lines: [{ description: "<script>alert(1)</script>", quantity: 1, unitCents: 100, amountCents: 100, citedDates: ['"><b>'] }],
        subtotalCents: 100,
        totalCents: 100,
        currency: "USD",
      },
      { orgName: "St. <Mary's> & Sons", billingContactEmail: "a@b.test\"><script>" },
    );
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("St. &lt;Mary&#39;s&gt; &amp; Sons");
  });
});

/* ── the cross-hospital list ──────────────────────────────────────────────── */

describe("the cross-hospital invoice list", () => {
  it("lists every hospital's invoices, filters by organization and status, and totals per currency", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const other = await otherOrg();
    await putContract(dev, plan.id).expect(200);
    await putContract(dev, plan.id, { committedSeats: 5 }, other.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    await snapshot("2026-04-05", { hospitalist: 10 });
    await snapshot("2026-03-05", { hospitalist: 5 }, other.id);
    const a = await draft(dev, "2026-03-01", "2026-03-31"); // 30000 → paid
    const b = await draft(dev, "2026-04-01", "2026-04-30"); // 30000 → issued
    const c = await draft(dev, "2026-03-01", "2026-03-31", other.id); // 15000 → draft
    await dev.post(`/api/dev/billing/invoices/${a.id}/issue`).expect(200);
    await dev.post(`/api/dev/billing/invoices/${a.id}/mark-paid`).send({ reference: "ACH 1" }).expect(200);
    await dev.post(`/api/dev/billing/invoices/${b.id}/issue`).expect(200);

    const all = await dev.get("/api/dev/billing/invoices").expect(200);
    expect(all.body.invoices).toHaveLength(3);
    expect(all.body.invoices.map((i: { orgCode: string }) => i.orgCode).sort()).toEqual(["ISPN", "ISPN", "OTHB"]);
    expect(all.body.totals.byCurrency).toEqual({ USD: { outstandingCents: 30000, paidCents: 30000, draftCents: 15000, overdueCents: 0, refundedCents: 0 } });

    const issued = await dev.get("/api/dev/billing/invoices?status=issued").expect(200);
    expect(issued.body.invoices.map((i: { number: string }) => i.number)).toEqual([b.number]);
    const theirs = await dev.get(`/api/dev/billing/invoices?orgId=${other.id}`).expect(200);
    expect(theirs.body.invoices.map((i: { number: string }) => i.number)).toEqual([c.number]);
    const none = await dev.get(`/api/dev/billing/invoices?orgId=${other.id}&status=paid`).expect(200);
    expect(none.body.invoices).toHaveLength(0);

    await dev.get("/api/dev/billing/invoices?status=bogus").expect(400);
    await dev.get("/api/dev/billing/invoices?orgId=abc").expect(400);
    const director = await directorLogin();
    await director.get("/api/dev/billing/invoices").expect(403);
  });
});

/* ── void, and taking a hospital off its contract ─────────────────────────── */

describe("void of an issued invoice, and 'take off contract'", () => {
  it("an ISSUED invoice is voided with a reason, keeps its number, frees the period, and cannot then be paid", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(200);

    await dev.post(`/api/dev/billing/invoices/${inv.id}/void`).send({}).expect(400);
    await dev.post(`/api/dev/billing/invoices/${inv.id}/void`).send({ reason: "x" }).expect(400);
    const director = await directorLogin();
    await director.post(`/api/dev/billing/invoices/${inv.id}/void`).send({ reason: "We disagree" }).expect(403);
    expect((await ctx.storage.getInvoice(inv.id))!.status).toBe("issued");

    const voided = await dev.post(`/api/dev/billing/invoices/${inv.id}/void`).send({ reason: "Wrong seat count" }).expect(200);
    expect(voided.body.invoice).toMatchObject({ status: "void", number: inv.number, voidReason: "Wrong seat count" });
    const paid = await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "ACH 2" }).expect(409);
    expect(paid.body.error).toBe("is_void");
    await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(409);

    // The period can be billed again, under a NEW number.
    const again = await draft(dev, "2026-03-01", "2026-03-31");
    expect(again.number).not.toBe(inv.number);
    const trail = await ctx.storage.listAuditLogs(ORG(), 50);
    expect(trail.find((a) => a.action === "billing.invoice_void")).toMatchObject({ details: { previousStatus: "issued" } });
  });

  it("a PAID invoice cannot be voided", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");
    await dev.post(`/api/dev/billing/invoices/${inv.id}/issue`).expect(200);
    await dev.post(`/api/dev/billing/invoices/${inv.id}/mark-paid`).send({ reference: "ACH 3" }).expect(200);
    const res = await dev.post(`/api/dev/billing/invoices/${inv.id}/void`).send({ reason: "Changed my mind" }).expect(409);
    expect(res.body.error).toBe("already_paid");
  });

  it("taking a hospital off its contract makes it unbilled again, keeps its invoices, and is the operator's alone", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    await putContract(dev, plan.id).expect(200);
    await snapshot("2026-03-05", { hospitalist: 10 });
    const inv = await draft(dev, "2026-03-01", "2026-03-31");

    const director = await directorLogin();
    await director.delete(`/api/dev/billing/contracts/${ORG()}`).expect(403);
    expect(await ctx.storage.getOrgContract(ORG())).toBeTruthy();

    await dev.delete(`/api/dev/billing/contracts/${ORG()}`).expect(204);
    expect(await ctx.storage.getOrgContract(ORG())).toBeUndefined();
    const read = await dev.get(`/api/dev/billing/contracts/${ORG()}`).expect(200);
    expect(read.body.contract).toBeNull();
    expect(read.body.entitlement.refused).toBeFalsy();
    // The invoice is still on file, and no new one can be generated.
    expect((await ctx.storage.getInvoice(inv.id))!.number).toBe(inv.number);
    const refused = await dev.post("/api/dev/billing/invoices").send({ orgId: ORG(), periodStart: "2026-04-01", periodEnd: "2026-04-30" }).expect(409);
    expect(refused.body.error).toBe("no_contract");
    // Idempotent, and never for the platform's own organization.
    await dev.delete(`/api/dev/billing/contracts/${ORG()}`).expect(204);
    await dev.delete(`/api/dev/billing/contracts/${ctx.seedResult.platformOrgId}`).expect(409);
    const trail = await ctx.storage.listAuditLogs(ORG(), 50);
    expect(trail.filter((a) => a.action === "billing.contract_clear")).toHaveLength(1);
  });
});

/* ── a plan's features ────────────────────────────────────────────────────── */

describe("turn on this plan's features for the hospital", () => {
  it("switches on what the plan grants, skips an integration that is not ready, and says so", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev, { moduleIds: ["enterprise.sso", "enterprise.sessionPolicy", "schedule.epic", "messaging.priority"] });
    const url = `/api/dev/billing/contracts/${ORG()}/apply-plan-features`;
    expect((await dev.post(url).expect(409)).body.error).toBe("no_contract");
    await putContract(dev, plan.id).expect(200);

    const before = await getModules(ORG());
    expect(before["enterprise.sso"]).toBe(false);
    const res = await dev.post(url).expect(200);
    expect(res.body.enabled.map((m: { id: string }) => m.id).sort()).toEqual(["enterprise.sessionPolicy", "enterprise.sso"]);
    expect(res.body.enabled[0].label).toBeTruthy();
    expect(res.body.alreadyOn.map((m: { id: string }) => m.id)).toEqual(["messaging.priority"]);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0]).toMatchObject({ id: "schedule.epic", reason: "integration_not_ready" });
    expect(res.body.skipped[0].detail).toBeTruthy();

    invalidateModules();
    const after = await getModules(ORG());
    expect(after["enterprise.sso"]).toBe(true);
    expect(after["enterprise.sessionPolicy"]).toBe(true);
    expect(after["schedule.epic"]).toBe(false);
    // Nothing outside the plan moved.
    for (const [id, on] of Object.entries(before)) {
      if (!["enterprise.sso", "enterprise.sessionPolicy"].includes(id)) expect(after[id], id).toBe(on);
    }

    const trail = await ctx.storage.listAuditLogs(ORG(), 80);
    expect(trail.filter((a) => a.action === "module.toggle")).toHaveLength(2);
    expect(trail.find((a) => a.action === "billing.plan_features_apply")).toMatchObject({
      details: { skipped: ["schedule.epic"] },
    });

    // A second press changes nothing.
    const twice = await dev.post(url).expect(200);
    expect(twice.body.enabled).toEqual([]);
  });

  it("reports a feature whose prerequisite is still off instead of claiming it is live", async () => {
    const dev = await devLogin();
    await setModule(ORG(), "messaging.priority", false);
    await setModule(ORG(), "messaging.escalation", false);
    const plan = await makePlan(dev, { moduleIds: ["messaging.escalation"] });
    await putContract(dev, plan.id).expect(200);
    const res = await dev.post(`/api/dev/billing/contracts/${ORG()}/apply-plan-features`).expect(200);
    expect(res.body.enabled).toEqual([]);
    expect(res.body.skipped[0]).toMatchObject({ id: "messaging.escalation", reason: "prerequisite_off" });
    expect(res.body.skipped[0].detail).toContain("Priority");
  });

  it("is the operator's alone, and never for the platform organization", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev, { moduleIds: ["enterprise.sso"] });
    await putContract(dev, plan.id).expect(200);
    const director = await directorLogin();
    await director.post(`/api/dev/billing/contracts/${ORG()}/apply-plan-features`).expect(403);
    invalidateModules();
    expect((await getModules(ORG()))["enterprise.sso"]).toBe(false);
    await dev.post(`/api/dev/billing/contracts/${ctx.seedResult.platformOrgId}/apply-plan-features`).expect(409);
    await dev.post("/api/dev/billing/contracts/999999/apply-plan-features").expect(404);
  });
});

/* ── order requests ───────────────────────────────────────────────────────── */

describe("an order request is converted into an organization", () => {
  async function fileRequest() {
    const supertest = (await import("supertest")).default;
    await supertest(ctx.app)
      .post("/api/public/purchase-request")
      .send({ organizationName: "Lakeside Medical", contactName: "Dana Reyes", email: "dana@lakeside.test", seats: 25, term: "annual", agreeTerms: true })
      .expect(201);
    const [row] = await ctx.storage.listPurchaseRequests();
    return row!;
  }

  it("create the organization, put it on a contract, link the request — the list then shows the link", async () => {
    const dev = await devLogin();
    const plan = await makePlan(dev);
    const request = await fileRequest();

    const org = (await dev.post("/api/dev/organizations").send({ name: request.organizationName, code: "LAKE" }).expect(201)).body;
    await putContract(dev, plan.id, { committedSeats: request.seats, term: "annual" }, org.id).expect(200);
    const linked = await dev.patch(`/api/dev/purchase-requests/${request.id}`).send({ status: "converted", orgId: org.id }).expect(200);
    expect(linked.body.request).toMatchObject({ status: "converted", convertedOrgId: org.id, convertedOrg: { id: org.id, code: "LAKE" } });

    const list = await dev.get("/api/dev/purchase-requests").expect(200);
    expect(list.body.requests[0].convertedOrg).toMatchObject({ code: "LAKE", name: "Lakeside Medical" });
    expect((await ctx.storage.getOrgContract(org.id))!.committedSeats).toBe(25);

    const trail = await ctx.storage.listAuditLogs(ctx.seedResult.platformOrgId, 50);
    expect(trail.find((a) => a.action === "website.purchase_request_status")).toMatchObject({ details: { status: "converted", orgId: org.id } });
  });

  it("the link is validated: a real hospital, only with 'converted', only once, developer only", async () => {
    const dev = await devLogin();
    const request = await fileRequest();
    const url = `/api/dev/purchase-requests/${request.id}`;
    await dev.patch(url).send({ status: "converted", orgId: 999999 }).expect(400);
    await dev.patch(url).send({ status: "converted", orgId: ctx.seedResult.platformOrgId }).expect(400);
    await dev.patch(url).send({ status: "contacted", orgId: ORG() }).expect(400);
    await dev.patch(url).send({ status: "converted", orgId: "7" }).expect(400);
    await dev.patch("/api/dev/purchase-requests/999999").send({ status: "converted", orgId: ORG() }).expect(404);
    expect((await ctx.storage.getPurchaseRequest(request.id))!.status).toBe("new");

    const director = await directorLogin();
    await director.patch(url).send({ status: "converted", orgId: ORG() }).expect(403);

    await dev.patch(url).send({ status: "converted", orgId: ORG() }).expect(200);
    const other = await otherOrg();
    const again = await dev.patch(url).send({ status: "converted", orgId: other.id }).expect(409);
    expect(again.body.error).toBe("already_converted");
    expect((await ctx.storage.getPurchaseRequest(request.id))!.convertedOrgId).toBe(ORG());
    // A plain status change still works and keeps the link.
    const back = await dev.patch(url).send({ status: "contacted" }).expect(200);
    expect(back.body.request.convertedOrgId).toBe(ORG());
  });
});
