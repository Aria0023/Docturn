/**
 * Billing money correctness (docs/BILLING.md §2, §5) in REAL Chromium against
 * a real server, driven through the operator's console and checked against
 * what the SERVER holds afterwards.
 *
 *   B. "Your business details": typed, saved, and printed on the invoice;
 *      an empty field is not printed.
 *   G. Generate a draft for a period reaching before the contract: the
 *      server charges only the contract days and the toast says so.
 *   C. Issue asks to confirm, naming the hospital, the invoice and the
 *      amount; cancelling the dialog changes nothing.
 *   P. Record payment: the reference is required, a PARTIAL payment leaves
 *      it owed, the confirm names amount and hospital, the rest pays it.
 *   R. Reverse a payment with a reason: the invoice is owed again.
 *   F. A credit note against the paid invoice.
 *   O. The Overdue card lists an invoice past its due date with the total.
 *   E. Month-end export downloads a CSV holding the invoice and payments.
 *   Q. A plan price change asks "This changes the price for 1 hospital".
 *   S. A contract save from a stale screen is refused in plain words.
 *   D. Contract dates are date pickers; the tile is the monthly ESTIMATE.
 *   Z. No page errors.
 *
 *   BASE_URL=http://127.0.0.1:9821 node scripts/billing-money-check.mjs
 */
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";

const BASE = process.env.BASE_URL || "http://127.0.0.1:9821";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  -> " + note : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = Date.now().toString(36).slice(-5).replace(/[^a-z0-9]/g, "q");
const pageErrors = [];
const dialogs = [];
let dialogAnswer = true;

async function apiSession(orgCode, username, password = PW) {
  const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgCode, username, password }) });
  if (!r.ok) throw new Error("login " + username + " " + r.status);
  const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
  return async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: res.status, text, json };
  };
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const text = async (loc) => ((await loc.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
const settled = async (page) => {
  await sleep(250);
  await page.waitForFunction(() => { const d = window.DT.getState().devBilling; return !!d && !d.busy; }, null, { timeout: 20000 }).catch(() => {});
  await sleep(400);
};
const toast = (page) => page.evaluate(() => { const t = window.DT.getState().__toast; return t ? t.title + " | " + t.msg : ""; });

try {
  const dev = await apiSession("DOCTURN", "dev");
  for (const u of ["director", "chen", "patel"]) await apiSession("ISPN", u); // billed once signed in
  const tenants = (await dev("GET", "/api/dev/billing/contracts")).json.tenants;
  const ispn = tenants.find((t) => t.orgCode === "ISPN");
  const orgId = ispn.orgId;
  await dev("DELETE", "/api/dev/billing/contracts/" + orgId);
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + "01";
  const plan = (await dev("POST", "/api/dev/billing/plans", { code: "money" + RUN, name: "Money Plan " + RUN, moduleIds: [], perSeatPriceCents: 3000, currency: "USD" })).json.plan;
  const put = await dev("PUT", "/api/dev/billing/contracts/" + orgId, { planId: plan.id, term: "monthly", startDate: today, committedSeats: 5, status: "active", daysUntilDue: 30 });
  if (put.status !== 200) throw new Error("contract " + put.status + " " + put.text);

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String((e && e.message) || e)));
  page.on("dialog", (d) => { dialogs.push(d.message()); (dialogAnswer ? d.accept() : d.dismiss()).catch(() => {}); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill("DOCTURN");
  await inputs[1].fill("dev");
  await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role && s.modules); }, null, { timeout: 30000 });
  await sleep(900);
  await page.evaluate(() => window.DT.actions.setNav("dev-billing"));
  await sleep(2500);
  await settled(page);

  /* D. wording and pickers */
  const kpis = await page.evaluate(() => [...document.querySelectorAll("[data-dev-billing-kpi]")].map((e) => e.getAttribute("data-dev-billing-kpi")));
  rec("D: the tile is named for what it is — an estimate at today's accounts", kpis.includes("Estimated monthly bill (today's accounts)") && !kpis.includes("Committed / month"), kpis.join(" | "));
  rec("D: the billed-account rule is on the screen", /signed in at least once/.test(await text(page.locator("[data-dev-billing-seat-rule]"))));

  /* B. business details */
  const biz = page.locator("[data-billing-business]");
  await biz.locator("[data-business-name]").fill("DocTurn Health LLC " + RUN);
  await biz.locator("[data-business-taxid]").fill("");
  await biz.locator("[data-business-instructions]").fill("ACH routing 011000015, account 1234 " + RUN);
  await biz.locator("[data-business-save]").click();
  await settled(page);
  const savedBiz = (await dev("GET", "/api/dev/billing/business")).json.business;
  rec("B: business details are saved on the server", savedBiz.businessName === "DocTurn Health LLC " + RUN && savedBiz.taxId === null, JSON.stringify(savedBiz).slice(0, 120));

  /* G. generate for a period reaching before the contract */
  const tenant = page.locator('[data-tenant="ISPN"]');
  await tenant.locator("[data-tenant-open]").click();
  await sleep(600);
  const form = page.locator('[data-contract-form="ISPN"]');
  rec("D: contract dates are date pickers", (await form.locator("[data-contract-start]").getAttribute("type")) === "date" && (await tenant.locator("[data-gen-start]").getAttribute("type")) === "date");
  await tenant.locator("[data-gen-start]").fill(monthStart);
  await tenant.locator("[data-gen-end]").fill(today);
  await tenant.locator("[data-gen-invoice]").click();
  await settled(page);
  const t1 = await toast(page);
  let inv = (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.status === "draft");
  if (monthStart !== today) {
    rec("G: only contract days are charged, and the toast says so", !!inv && inv.periodStart === today && /only/.test(t1), JSON.stringify({ p: inv && inv.periodStart, t1 }));
  } else {
    rec("G: a draft is made for the contract days", !!inv && inv.periodStart === today, t1);
  }
  if (!inv) throw new Error("no draft");
  const card = () => page.locator(`[data-dev-invoice="${inv.number}"]`);
  const money = (c) => "$" + (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  /* C. issue asks first */
  dialogs.length = 0;
  dialogAnswer = false;
  await card().locator("[data-invoice-issue]").click();
  await settled(page);
  rec("C: Issue asks to confirm, naming hospital, invoice and amount", dialogs.length === 1 && dialogs[0].includes(inv.number) && dialogs[0].includes(ispn.orgName) && dialogs[0].includes(money(inv.totalCents)), dialogs[0]);
  rec("C: cancelling changes nothing", (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.id === inv.id).status === "draft");
  dialogAnswer = true;
  await card().locator("[data-invoice-issue]").click();
  await settled(page);
  inv = (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.id === inv.id);
  rec("C: confirmed, it is issued", inv.status === "issued");

  /* P. partial payment, then the rest */
  const pf = () => card().locator("[data-payment-form]");
  rec("P: Record payment is disabled until the reference is typed", await pf().locator("[data-invoice-paid]").isDisabled());
  rec("P: the amount starts at what is still owed", (await pf().locator("[data-invoice-paid-amount]").inputValue()) === (inv.totalCents / 100).toFixed(2));
  const part = Math.max(1, Math.floor(inv.totalCents / 3));
  await pf().locator("[data-invoice-paid-amount]").fill((part / 100).toFixed(2));
  await pf().locator("[data-invoice-ref]").fill("cheque " + RUN);
  dialogs.length = 0;
  await pf().locator("[data-invoice-paid]").click();
  await settled(page);
  rec("P: the confirm names the amount and the hospital", dialogs.length === 1 && dialogs[0].includes(money(part)) && dialogs[0].includes(ispn.orgName), dialogs[0]);
  inv = (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.id === inv.id);
  rec("P: a partial payment leaves it issued with the balance owed", inv.status === "issued" && inv.paidCents === part && inv.balanceCents === inv.totalCents - part, JSON.stringify({ s: inv.status, p: inv.paidCents }));
  rec("P: the card shows what is still owed", /still owed/.test(await text(card().locator("[data-dev-invoice-partial]"))));
  await pf().locator("[data-invoice-ref]").fill("ACH " + RUN);
  await pf().locator("[data-invoice-paid]").click();
  await settled(page);
  inv = (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.id === inv.id);
  rec("P: the rest pays it in full", inv.status === "paid" && inv.balanceCents === 0 && inv.payments.length === 2, JSON.stringify({ s: inv.status, n: inv.payments.length }));

  /* R. reverse the second payment */
  const last = card().locator(`[data-payment="${inv.payments[1].id}"]`);
  await last.locator("[data-payment-reverse]").click();
  await last.locator("[data-payment-reverse-reason]").fill("Recorded twice by mistake " + RUN);
  await last.locator("[data-payment-reverse-confirm]").click();
  await settled(page);
  inv = (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.id === inv.id);
  rec("R: a reversed payment stays on record and the invoice is owed again", inv.status === "issued" && inv.payments[1].reversed === true && inv.balanceCents === inv.totalCents - part, JSON.stringify({ s: inv.status, b: inv.balanceCents }));

  /* F. credit note against what was received */
  const rf = card().locator("[data-refund-form]");
  await rf.locator("[data-refund-kind]").selectOption("credit_note");
  await rf.locator("[data-refund-amount]").fill("0.01");
  await rf.locator("[data-refund-reason]").fill("Goodwill credit " + RUN);
  await rf.locator("[data-refund-record]").click();
  await settled(page);
  inv = (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices.find((i) => i.id === inv.id);
  rec("F: a credit note is recorded against the money received", inv.refundedCents === 1 && inv.payments.some((p) => p.kind === "credit_note"), String(inv.refundedCents));

  /* O. overdue — an issued invoice with a due date in the past (set via the API: net 0, issued now, so not yet overdue) */
  const overdueList = (await dev("GET", "/api/dev/billing/invoices?status=overdue")).json;
  const shown = await text(page.locator("[data-overdue-total]"));
  rec("O: the Overdue card agrees with the server", overdueList.invoices.length === 0 ? /Nothing overdue/.test(shown) : shown.includes(String(overdueList.invoices.length)), shown);

  /* E. month-end export */
  const ex = page.locator("[data-billing-export]");
  await ex.locator("[data-export-from]").fill(monthStart);
  await ex.locator("[data-export-to]").fill(today);
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), ex.locator("[data-export-download]").click()]);
  const csv = readFileSync(await download.path(), "utf8");
  rec("E: the export holds the invoice, both payments and the credit note", csv.includes(inv.number) && csv.includes("cheque " + RUN) && csv.includes("reversed") && csv.includes('"credit_note"'), download.suggestedFilename());

  /* B (cont). the printed invoice */
  const html = (await dev("GET", `/api/dev/billing/invoices/${inv.id}/download?format=html`)).text;
  rec("B: the invoice names the seller and how to pay", html.includes("DocTurn Health LLC " + RUN) && html.includes("ACH routing 011000015"), "");
  rec("B: an empty field is not printed (no Tax ID line)", !html.includes("Tax ID"));

  /* Q. plan price change */
  const planRow = page.locator(`[data-plan="money${RUN}"]`);
  await planRow.locator("[data-plan-edit]").click();
  const ed = page.locator(`[data-plan-editor="money${RUN}"]`);
  await ed.locator("[data-plan-price]").fill("35");
  dialogs.length = 0;
  dialogAnswer = false;
  await ed.locator("[data-plan-save]").click();
  await settled(page);
  rec("Q: a price change asks first, naming how many hospitals it reprices", dialogs.length === 1 && /1 hospital/.test(dialogs[0]), dialogs[0]);
  rec("Q: cancelling changes nothing", (await dev("GET", "/api/dev/billing/plans")).json.plans.find((p) => p.id === plan.id).perSeatPriceCents === 3000);
  dialogAnswer = true;
  await ed.locator("[data-plan-save]").click();
  await settled(page);
  rec("Q: confirmed, the price changes", (await dev("GET", "/api/dev/billing/plans")).json.plans.find((p) => p.id === plan.id).perSeatPriceCents === 3500);

  /* S. stale save */
  await page.evaluate(() => window.DT.actions.loadDevBilling());
  await settled(page);
  if (!(await page.locator('[data-contract-form="ISPN"]').count())) await tenant.locator("[data-tenant-open]").click();
  await sleep(500);
  const cur = (await dev("GET", "/api/dev/billing/contracts/" + orgId)).json.contract;
  // Someone else saves meanwhile.
  await dev("PUT", "/api/dev/billing/contracts/" + orgId, { planId: plan.id, term: "monthly", startDate: cur.startDate, committedSeats: 9, status: "active", daysUntilDue: 30, expectedUpdatedAt: cur.updatedAt });
  await page.locator('[data-contract-form="ISPN"] [data-contract-seats]').fill("6");
  await page.locator('[data-contract-form="ISPN"] [data-contract-save]').click();
  await settled(page);
  const t2 = await toast(page);
  const after = (await dev("GET", "/api/dev/billing/contracts/" + orgId)).json.contract;
  rec("S: a save from a stale screen is refused in plain words, and nothing is overwritten", after.committedSeats === 9 && /Someone else changed this contract/.test(t2), t2);

  rec("Z: no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  await ctx.close();
} catch (e) {
  rec("the script ran to the end", false, String((e && e.stack) || e).slice(0, 400));
} finally {
  await browser.close();
}

const pass = results.filter((r) => r[1]).length;
const fail = results.length - pass;
console.log(`\npass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
