/**
 * The OPERATOR's billing console, in real Chromium, driven through the real
 * UI against a real server. Every step is a click or a typed value, and every
 * step is then checked against what the SERVER holds.
 *
 *   T. Section headings render (the four that used to be empty).
 *   P. Plans: create with a price typed in DOLLARS and features picked by
 *      their names; edit the price and a per-staff price; archive (cannot be
 *      assigned, off the public list) and unarchive.
 *   K. Contract with a discount and a tax rate; "Turn on this plan's features".
 *   I. Invoice: generate a draft (prorated — the script recomputes the lines
 *      from the seat snapshot itself), issue, VOID the issued one, regenerate,
 *      add a credit, issue, download CSV, open the printable page, mark paid.
 *   A. The cross-hospital invoice list and its filters and totals.
 *   H. The hospital director's own Billing screen: headings, Print / PDF, and
 *      no access to the operator's download.
 *   O. A website order request turned into an organization with a contract
 *      and a first director who can then sign in; "Take off contract".
 *   Z. No page errors, no CSP violations.
 *
 *   BASE_URL=http://127.0.0.1:9942 node scripts/dev-billing-check.mjs
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:9942";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  -> " + note : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = Date.now().toString(36).slice(-5).replace(/[^a-z0-9]/g, "q");
const csp = [];
const pageErrors = [];
const money = (cents) => (cents < 0 ? "-" : "") + "$" + String(Math.floor(Math.abs(cents) / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + String(Math.abs(cents) % 100).padStart(2, "0");

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });

async function apiSession(orgCode, username, password = PW) {
  const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgCode, username, password }) });
  if (!r.ok) throw new Error("login " + username + " " + r.status);
  const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
  return async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: res.status, text, json, headers: res.headers };
  };
}

async function open(org, username, password = PW) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(username + ": " + String((e && e.message) || e)));
  page.on("console", (m) => { const t = m.text(); if (/Content Security Policy|Refused to/i.test(t)) csp.push(username + ": " + t.slice(0, 160)); });
  page.on("dialog", (d) => d.accept().catch(() => {}));
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.reload({ waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill(org);
  await inputs[1].fill(username);
  await inputs[2].fill(password);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role && s.modules); }, null, { timeout: 30000 });
  await sleep(900);
  return { ctx, page };
}
const nav = async (page, id, settle = 1800) => { await page.evaluate((n) => window.DT.actions.setNav(n), id); await sleep(settle); };
/** Wait until the console is not mid-write (every write re-reads it). */
const settled = async (page) => {
  await sleep(250);
  await page.waitForFunction(() => { const d = window.DT.getState().devBilling; return !!d && !d.busy; }, null, { timeout: 20000 }).catch(() => {});
  await sleep(350);
};
const text = async (loc) => ((await loc.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();

try {
  const dev = await apiSession("DOCTURN", "dev");
  const orgs = (await dev("GET", "/api/dev/billing/contracts")).json.tenants;
  const ispn = orgs.find((t) => t.orgCode === "ISPN");
  const orgId = ispn.orgId;
  await dev("DELETE", "/api/dev/billing/contracts/" + orgId);
  const orgTz = ispn.timezone || "UTC";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: orgTz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

  const d = await open("DOCTURN", "dev");
  const page = d.page;
  await nav(page, "dev-billing", 2500);
  await settled(page);

  /* ── T. headings ──────────────────────────────────────────────────────── */
  console.log("\n=== headings ===");
  const titles = await page.evaluate(() => [...document.querySelectorAll("[data-bill-title] h2")].map((h) => h.textContent.trim()));
  for (const t of ["Billing", "Hospitals", "All invoices", "Website order requests", "Plans"]) {
    rec(`T: the "${t}" heading is rendered`, titles.includes(t), titles.join(" | "));
  }
  const emptyH2 = await page.evaluate(() => [...document.querySelectorAll("h2")].filter((h) => !h.textContent.trim()).length);
  rec("T: no empty heading is left on the screen", emptyH2 === 0, "empty h2: " + emptyH2);

  /* ── P. plans ─────────────────────────────────────────────────────────── */
  console.log("\n=== plans ===");
  const code = "ui" + RUN;
  const neu = page.locator("[data-plan-new]");
  await neu.locator("[data-plan-code]").fill(code);
  await neu.locator("[data-plan-name]").fill("UI Plan " + RUN);
  await neu.locator("[data-plan-price]").fill("30");
  const ssoBtn = neu.locator('[data-plan-module="enterprise.sso"]');
  rec("P: features are offered by NAME, not by id", /Single sign-on/.test(await text(ssoBtn)) && !/enterprise\.sso/.test(await text(ssoBtn)), await text(ssoBtn));
  await ssoBtn.click();
  await neu.locator('[data-plan-module="enterprise.sessionPolicy"]').click();
  await neu.locator("[data-plan-create]").click();
  await settled(page);
  const allPlans = async () => (await dev("GET", "/api/dev/billing/plans?archived=true")).json.plans;
  let plan = (await allPlans()).find((p) => p.code === code);
  rec("P: a price typed as 30 is stored as 3000 cents", !!plan && plan.perSeatPriceCents === 3000, JSON.stringify(plan && plan.perSeatPriceCents));
  rec("P: the chosen features are stored by id", !!plan && plan.moduleIds.slice().sort().join() === "enterprise.sessionPolicy,enterprise.sso", JSON.stringify(plan && plan.moduleIds));
  const row = page.locator(`[data-plan="${code}"]`);
  rec("P: the plan row shows the price in dollars, per month", /\$30\.00\s*\/account\/month/.test(await text(row.locator("[data-plan-price-shown]"))), await text(row.locator("[data-plan-price-shown]")));
  rec("P: the plan row lists its features by name", /Single sign-on/.test(await text(row.locator("[data-plan-features]"))), await text(row.locator("[data-plan-features]")));

  // A price that is not money cannot be saved.
  await row.locator("[data-plan-edit]").click();
  const ed = page.locator(`[data-plan-editor="${code}"]`);
  await ed.locator("[data-plan-price]").fill("abc");
  rec("P: a price that is not money disables Save", await ed.locator("[data-plan-save]").isDisabled());
  await ed.locator("[data-plan-price]").fill("40.50");
  await ed.locator('[data-plan-role-price="staff"]').fill("10");
  await ed.locator("[data-plan-save]").click();
  await settled(page);
  plan = (await allPlans()).find((p) => p.code === code);
  rec("P: Edit saves the new price (40.50 → 4050 cents)", plan.perSeatPriceCents === 4050, String(plan.perSeatPriceCents));
  rec("P: Edit saves the per-staff price (10 → 1000 cents)", plan.rolePrices && plan.rolePrices.staff === 1000, JSON.stringify(plan.rolePrices));
  rec("P: the row shows the new price and the staff price", /\$40\.50/.test(await text(row)) && /staff[^·]*\$10\.00/.test(await text(row.locator("[data-plan-role-prices]"))), await text(row));

  // Archive: a second plan, archived from the UI.
  const oldCode = "old" + RUN;
  await dev("POST", "/api/dev/billing/plans", { code: oldCode, name: "Old Plan " + RUN, moduleIds: [], perSeatPriceCents: 1000, currency: "USD", showOnWebsite: true });
  await page.evaluate(() => window.DT.actions.loadDevBilling());
  await settled(page);
  const oldRow = page.locator(`[data-plan="${oldCode}"]`);
  const pubBefore = (await (await fetch(BASE + "/api/public/plans")).json()).plans.map((p) => p.code);
  await oldRow.locator("[data-plan-archive]").click();
  await settled(page);
  const old = (await allPlans()).find((p) => p.code === oldCode);
  rec("P: Archive is a server write", old.archived === true);
  rec("P: the archived plan is marked and offers Unarchive", (await oldRow.getAttribute("data-plan-archived")) === "true" && /Unarchive/.test(await text(oldRow.locator("[data-plan-archive]"))), await text(oldRow));
  const pubAfter = (await (await fetch(BASE + "/api/public/plans")).json()).plans.map((p) => p.code);
  rec("P: an archived plan leaves the public price list", pubBefore.includes(oldCode) && !pubAfter.includes(oldCode), JSON.stringify({ before: pubBefore.includes(oldCode), after: pubAfter.includes(oldCode) }));
  const refuse = await dev("PUT", "/api/dev/billing/contracts/" + orgId, { planId: old.id, term: "monthly", startDate: today, committedSeats: 1, status: "active" });
  rec("P: the server refuses to assign an archived plan", refuse.status === 409 && refuse.json.error === "plan_archived", refuse.status + " " + refuse.text.slice(0, 80));

  /* ── K. contract ──────────────────────────────────────────────────────── */
  console.log("\n=== contract ===");
  const tenant = page.locator('[data-tenant="ISPN"]');
  await tenant.locator("[data-tenant-open]").click();
  await sleep(500);
  const form = page.locator('[data-contract-form="ISPN"]');
  const offered = await form.locator("[data-contract-plan] option").allInnerTexts();
  rec("K: an archived plan is not offered on a contract", !offered.some((o) => o.includes("Old Plan " + RUN)) && offered.some((o) => o.includes("UI Plan " + RUN)), offered.join(" | "));
  await oldRow.locator("[data-plan-archive]").click();
  await settled(page);
  rec("P: Unarchive makes it assignable again", (await allPlans()).find((p) => p.code === oldCode).archived === false);

  // Only accounts that have signed in are billed (docs/BILLING.md §2): on a
  // fresh server nobody in the hospital has yet, so a few people sign in.
  for (const u of ["director", "chen", "patel"]) await apiSession("ISPN", u);
  const seats = (await dev("GET", "/api/dev/billing/contracts/" + orgId)).json.seats;
  const committed = seats.live.total; // exactly today's billed head count
  await form.locator("[data-contract-plan]").selectOption(String(plan.id));
  await form.locator("[data-contract-status-input]").selectOption("active");
  await form.locator("[data-contract-seats]").fill(String(committed));
  await form.locator("[data-contract-start]").fill("2026-01-01");
  await form.locator("[data-contract-discount]").fill("10");
  await form.locator("[data-contract-tax]").fill("8.25");
  await form.locator("[data-contract-po]").fill("PO-" + RUN);
  await form.locator("[data-contract-save]").click();
  await settled(page);
  let contract = (await dev("GET", "/api/dev/billing/contracts/" + orgId)).json.contract;
  rec("K: the contract is saved with its discount and tax", !!contract && contract.discountPercent === 10 && contract.taxRatePercent === 8.25 && contract.planId === plan.id, JSON.stringify(contract && { d: contract.discountPercent, t: contract.taxRatePercent }));
  rec("K: nothing was set that was not typed (no price override, no trial price)", contract.priceOverrideCents === null && contract.trialPriceCents === null && contract.rolePriceOverrides === null, JSON.stringify({ o: contract.priceOverrideCents, t: contract.trialPriceCents }));

  // A discount over 100 is refused before it is sent, and by the server.
  const form2 = page.locator('[data-contract-form="ISPN"]');
  await form2.locator("[data-contract-discount]").fill("140");
  rec("K: a discount over 100 disables Save", await form2.locator("[data-contract-save]").isDisabled());
  await form2.locator("[data-contract-discount]").fill("10");
  const bad = await dev("PUT", "/api/dev/billing/contracts/" + orgId, { planId: plan.id, term: "monthly", startDate: "2026-01-01", committedSeats: committed, status: "active", discountPercent: 140 });
  rec("K: …and the server refuses it too", bad.status === 400, String(bad.status));

  const modsBefore = (await dev("GET", "/api/dev/modules/" + orgId)).json.modules;
  await form2.locator("[data-apply-features]").click();
  await settled(page);
  const modsAfter = (await dev("GET", "/api/dev/modules/" + orgId)).json.modules;
  rec("K: 'Turn on this plan's features' switches them on for the hospital", modsBefore["enterprise.sso"] === false && modsAfter["enterprise.sso"] === true && modsAfter["enterprise.sessionPolicy"] === true, JSON.stringify({ before: modsBefore["enterprise.sso"], after: modsAfter["enterprise.sso"] }));
  const changed = Object.keys(modsAfter).filter((k) => modsAfter[k] !== modsBefore[k]).sort();
  rec("K: …and nothing outside the plan moved", changed.join() === "enterprise.sessionPolicy,enterprise.sso", changed.join());
  rec("K: the screen reports what was switched on", /2 switched on/.test(await text(page.locator('[data-tenant="ISPN"] [data-apply-features-result]'))), await text(page.locator('[data-tenant="ISPN"] [data-apply-features-result]')));

  /* ── I. invoices ──────────────────────────────────────────────────────── */
  console.log("\n=== invoices ===");
  const genDraft = async () => {
    await tenant.locator("[data-gen-start]").fill(today);
    await tenant.locator("[data-gen-end]").fill(today);
    await tenant.locator("[data-gen-invoice]").click();
    await settled(page);
  };
  const orgInvoices = async () => (await dev("GET", "/api/dev/billing/invoices?orgId=" + orgId)).json.invoices;
  await genDraft();
  let list = await orgInvoices();
  if (!list.some((i) => i.status === "draft")) {
    console.log("  (waiting for the seat-snapshot sweep to write today's row)");
    for (let i = 0; i < 40 && !list.some((x) => x.status === "draft"); i++) { await sleep(3000); await genDraft(); list = await orgInvoices(); }
  }
  let inv = list.find((i) => i.status === "draft");
  rec("I: Generate draft creates a draft from the UI", !!inv, inv ? inv.number : "none");
  if (!inv) throw new Error("no draft invoice — cannot continue");

  // Recompute the invoice independently from the seat snapshot.
  const snap = (await dev("GET", "/api/dev/billing/contracts/" + orgId)).json.seats.snapshot;
  const staff = (snap.breakdown && snap.breakdown.staff) || 0;
  const peak = snap.seatCount;
  const standardQty = peak - staff + Math.max(0, committed - peak);
  const p30 = (q, unit) => Math.round((q * unit * 1) / 30); // one day = 1/30 of a month
  const seatCents = p30(standardQty, 4050) + (staff > 0 ? p30(staff, 1000) : 0);
  const discountCents = -Math.round(seatCents * 0.1);
  const taxOf = (sub) => Math.round((sub * 825) / 10000);
  const expectTotal = seatCents + discountCents + taxOf(seatCents + discountCents);
  rec("I: the draft's total is seats × price × 1/30, less 10%, plus 8.25% tax", inv.totalCents === expectTotal, JSON.stringify({ server: inv.totalCents, expected: expectTotal, standardQty, staff }));
  rec("I: staff accounts are their own line at the staff price", staff === 0 || inv.lines.some((l) => l.unitCents === 1000 && l.quantity === staff && /Staff/.test(l.description)), JSON.stringify(inv.lines.map((l) => [l.kind, l.quantity, l.unitCents, l.amountCents])));
  rec("I: the line says how the period was charged", /1 day \(1\/30 of a month\)/.test(inv.lines[0].description), inv.lines[0].description);
  const card = () => page.locator(`[data-dev-invoice="${inv.number}"]`);
  rec("I: the draft shows its discount and tax lines and the total", (await card().locator('[data-invoice-line="discount"]').count()) === 1 && (await card().locator('[data-invoice-line="tax"]').count()) === 1 && (await text(card().locator("[data-dev-invoice-total]"))) === money(expectTotal), await text(card()));

  // Issue it, then VOID the issued invoice from the UI.
  await card().locator("[data-invoice-issue]").click();
  await settled(page);
  rec("I: Issue is a server write", (await orgInvoices()).find((i) => i.id === inv.id).status === "issued");
  rec("I: Void needs a reason first", await card().locator("[data-invoice-void]").isDisabled());
  await card().locator("[data-invoice-void-reason]").fill("Raised to test the void path " + RUN);
  await card().locator("[data-invoice-void]").click();
  await settled(page);
  const voided = (await orgInvoices()).find((i) => i.id === inv.id);
  rec("I: an ISSUED invoice is voided, keeping its number and the reason", voided.status === "void" && voided.number === inv.number && /void path/.test(voided.voidReason || ""), JSON.stringify({ s: voided.status, n: voided.number }));
  rec("I: a void invoice offers no Issue / Mark paid / Void", (await card().locator("[data-invoice-issue], [data-invoice-paid], [data-invoice-void]").count()) === 0);

  // The period is free again: a new draft under a new number.
  const voidNumber = inv.number;
  await genDraft();
  inv = (await orgInvoices()).find((i) => i.status === "draft");
  rec("I: the voided period can be billed again under a NEW number", !!inv && inv.number !== voidNumber, inv ? inv.number : "none");

  // A credit, typed in dollars with a minus sign.
  await card().locator("[data-adjust-description]").fill("Goodwill credit " + RUN);
  await card().locator("[data-adjust-amount]").fill("-1.00");
  await card().locator("[data-adjust-add]").click();
  await settled(page);
  const credited = (await orgInvoices()).find((i) => i.id === inv.id);
  const subAfter = seatCents + discountCents - 100;
  rec("I: a credit of 1.00 lowers the subtotal and the server recomputes the tax", credited.subtotalCents === subAfter && credited.totalCents === subAfter + taxOf(subAfter), JSON.stringify({ sub: credited.subtotalCents, total: credited.totalCents, expected: subAfter + taxOf(subAfter) }));
  rec("I: the credit line is shown with a Remove button", (await card().locator('[data-invoice-line="adjustment"] [data-adjust-remove]').count()) === 1 && (await text(card().locator("[data-dev-invoice-total]"))) === money(credited.totalCents), await text(card().locator("[data-dev-invoice-total]")));
  const tooBig = await dev("POST", `/api/dev/billing/invoices/${inv.id}/adjustments`, { description: "Too large", amountCents: -100000000 });
  rec("I: a credit larger than the invoice is refused", tooBig.status === 409 && tooBig.json.error === "negative_total", tooBig.status + "");

  await card().locator("[data-invoice-issue]").click();
  await settled(page);
  rec("I: once issued, the credit form is gone", (await card().locator("[data-adjust-form]").count()) === 0);
  const late = await dev("POST", `/api/dev/billing/invoices/${inv.id}/adjustments`, { description: "Too late", amountCents: -100 });
  rec("I: …and the server refuses a change to an issued invoice", late.status === 409 && late.json.error === "not_draft", late.status + "");

  // Download: CSV through the button, and the printable page.
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), card().locator("[data-dev-invoice-csv]").click()]);
  const csvPath = await download.path();
  const csvText = csvPath ? (await import("node:fs")).readFileSync(csvPath, "utf8") : "";
  rec("I: the operator's CSV button downloads the real file", download.suggestedFilename() === `docturn-invoice-${inv.number}.csv` && csvText.includes(inv.number) && csvText.includes('"TOTAL"') && csvText.includes(String(credited.totalCents)), download.suggestedFilename());
  const [popup] = await Promise.all([d.ctx.waitForEvent("page", { timeout: 15000 }), card().locator("[data-dev-invoice-print]").click()]);
  popup.on("console", (m) => { const t = m.text(); if (/Content Security Policy|Refused to/i.test(t)) csp.push("invoice page: " + t.slice(0, 160)); });
  await popup.waitForLoadState("load");
  const printed = await popup.evaluate(() => ({ number: (document.querySelector("[data-invoice-number]") || {}).textContent, total: (document.querySelector("[data-invoice-total]") || {}).textContent, scripts: document.scripts.length, styled: getComputedStyle(document.querySelector("h1")).fontSize }));
  rec("I: Print / PDF opens the printable invoice with the same number and total", printed.number === inv.number && printed.total === money(credited.totalCents), JSON.stringify(printed));
  rec("I: the printable page carries no script, and its stylesheet applied", printed.scripts === 0 && printed.styled === "26px", JSON.stringify(printed));
  await popup.close();
  const head = await dev("GET", `/api/dev/billing/invoices/${inv.id}/download?format=html`);
  const pol = head.headers.get("content-security-policy") || "";
  rec("I: the printable page is served under default-src 'none' with no inline allowance", /default-src 'none'/.test(pol) && !/unsafe-inline/.test(pol) && !/script-src/.test(pol), pol.slice(0, 90));

  await card().locator("[data-invoice-ref]").fill("ACH " + RUN);
  await card().locator("[data-invoice-paid]").click();
  await settled(page);
  const paid = (await orgInvoices()).find((i) => i.id === inv.id);
  rec("I: Mark paid records the operator and the reference", paid.status === "paid" && paid.paidSource === "operator" && paid.paidReference === "ACH " + RUN, JSON.stringify({ s: paid.status, r: paid.paidReference }));

  /* ── A. the cross-hospital list ───────────────────────────────────────── */
  console.log("\n=== all invoices ===");
  const all = page.locator("[data-all-invoices]");
  const serverAll = (await dev("GET", "/api/dev/billing/invoices")).json;
  rec("A: the list shows every invoice the server holds", (await all.locator("[data-allinv-row]").count()) === serverAll.invoices.length && serverAll.invoices.length >= 2, (await all.locator("[data-allinv-row]").count()) + " of " + serverAll.invoices.length);
  const usd = serverAll.totals.byCurrency.USD || { outstandingCents: 0, paidCents: 0 };
  rec("A: outstanding and paid totals match the server's", (await text(all.locator("[data-allinv-outstanding]"))) === money(usd.outstandingCents) && (await text(all.locator("[data-allinv-paid]"))) === money(usd.paidCents), (await text(all.locator("[data-allinv-outstanding]"))) + " / " + (await text(all.locator("[data-allinv-paid]"))));
  await all.locator("[data-allinv-status]").selectOption("paid");
  await sleep(300);
  const paidRows = await all.locator("[data-allinv-row]").evaluateAll((els) => els.map((e) => [e.getAttribute("data-allinv-row"), e.getAttribute("data-allinv-row-status")]));
  rec("A: the status filter shows only paid invoices", paidRows.length >= 1 && paidRows.every((r) => r[1] === "paid") && paidRows.some((r) => r[0] === inv.number), JSON.stringify(paidRows));
  await all.locator("[data-allinv-status]").selectOption("void");
  await sleep(300);
  rec("A: …and the void one under 'Void'", (await all.locator(`[data-allinv-row="${voidNumber}"]`).count()) === 1);
  await all.locator("[data-allinv-status]").selectOption("");
  const otherTenant = orgs.find((t) => t.orgCode !== "ISPN");
  if (otherTenant) {
    await all.locator("[data-allinv-org]").selectOption(String(otherTenant.orgId));
    await sleep(300);
    const theirs = (await dev("GET", "/api/dev/billing/invoices?orgId=" + otherTenant.orgId)).json.invoices.length;
    rec("A: the hospital filter shows only that hospital's invoices", (await all.locator("[data-allinv-row]").count()) === theirs && (await all.locator('[data-allinv-row-org="ISPN"]').count()) === 0, "rows=" + (await all.locator("[data-allinv-row]").count()) + " server=" + theirs);
  }
  await all.locator("[data-allinv-org]").selectOption(String(orgId));
  await sleep(300);
  rec("A: …and this hospital's when it is chosen", (await all.locator("[data-allinv-row]").count()) === (await orgInvoices()).length);
  await all.locator("[data-allinv-org]").selectOption("");
  const [dl2] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), all.locator(`[data-allinv-row="${inv.number}"] [data-allinv-csv]`).click()]);
  rec("A: an invoice downloads from the list too", dl2.suggestedFilename() === `docturn-invoice-${inv.number}.csv`, dl2.suggestedFilename());

  /* ── H. the hospital's side ───────────────────────────────────────────── */
  console.log("\n=== the hospital director ===");
  await dev("PATCH", "/api/dev/modules/" + orgId, { id: "billing", enabled: true });
  const h = await open("ISPN", "director");
  await nav(h.page, "billing", 2800);
  const hTitles = await h.page.evaluate(() => [...document.querySelectorAll("[data-bill-title] h2")].map((x) => x.textContent.trim()));
  rec("H: the hospital's Billing headings are rendered", ["Billing", "Invoices", "Billing contact"].every((t) => hTitles.includes(t)), hTitles.join(" | "));
  const hRow = h.page.locator(`[data-invoice="${inv.number}"]`);
  rec("H: the director sees the paid invoice with CSV and Print / PDF", (await hRow.count()) === 1 && (await hRow.locator("[data-invoice-download]").count()) === 1 && (await hRow.locator("[data-invoice-print]").count()) === 1, await text(hRow));
  rec("H: the voided invoice is shown as void, never as owed", (await h.page.locator(`[data-invoice="${voidNumber}"][data-invoice-status="void"]`).count()) === 1);
  const [hPopup] = await Promise.all([h.ctx.waitForEvent("page", { timeout: 15000 }), hRow.locator("[data-invoice-print]").click()]);
  await hPopup.waitForLoadState("load");
  const hPrinted = await hPopup.evaluate(() => ({ number: (document.querySelector("[data-invoice-number]") || {}).textContent, org: (document.querySelector("[data-invoice-org]") || {}).textContent, scripts: document.scripts.length }));
  rec("H: the director's Print / PDF opens their own invoice", hPrinted.number === inv.number && hPrinted.scripts === 0 && !!hPrinted.org, JSON.stringify(hPrinted));
  await hPopup.close();
  const dirApi = await apiSession("ISPN", "director");
  const viaOperator = await dirApi("GET", `/api/dev/billing/invoices/${inv.id}/download?format=html`);
  rec("H: a director is refused the operator's download route", viaOperator.status === 403, String(viaOperator.status));
  const dirWrites = await Promise.all([
    dirApi("POST", `/api/dev/billing/invoices/${inv.id}/adjustments`, { description: "Self credit", amountCents: -100 }),
    dirApi("PATCH", `/api/dev/billing/plans/${plan.id}`, { perSeatPriceCents: 1 }),
    dirApi("POST", `/api/dev/billing/contracts/${orgId}/apply-plan-features`, {}),
  ]);
  rec("H: a director can change no price, invoice or feature through the operator's routes", dirWrites.every((r) => r.status === 403), dirWrites.map((r) => r.status).join(","));
  await h.ctx.close();

  /* ── O. order request → organization ──────────────────────────────────── */
  console.log("\n=== order request ===");
  const hospital = "Lakeside " + RUN;
  const filed = await fetch(BASE + "/api/public/purchase-request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organizationName: hospital, contactName: "Dana Reyes", email: "dana." + RUN + "@lakeside.test", seats: 25, term: "annual", agreeTerms: true }) });
  rec("O: the website files an order request", filed.status === 201, String(filed.status));
  await page.evaluate(() => window.DT.actions.loadDevBilling());
  await settled(page);
  const reqRow = page.locator("[data-purchase-request]").filter({ hasText: hospital });
  await reqRow.locator("[data-purchase-convert]").click();
  await sleep(400);
  const cf = reqRow.locator("[data-convert-form]");
  rec("O: the form is pre-filled from the request", (await cf.locator("[data-convert-name]").inputValue()) === hospital && (await cf.locator("[data-convert-seats]").inputValue()) === "25" && (await cf.locator("[data-convert-term]").inputValue()) === "annual" && /dana/.test(await cf.locator("[data-convert-email]").inputValue()), await cf.locator("[data-convert-name]").inputValue());
  rec("O: it asks for what the request did not say (a plan)", /a plan/.test(await text(cf.locator("[data-convert-missing]"))) && (await cf.locator("[data-convert-submit]").isDisabled()), await text(cf.locator("[data-convert-missing]")));
  const newCode = ("L" + RUN).toUpperCase().slice(0, 8);
  await cf.locator("[data-convert-code]").fill(newCode);
  await cf.locator("[data-convert-plan]").selectOption(String(plan.id));
  await cf.locator("[data-convert-director-name]").fill("Dana Reyes");
  await cf.locator("[data-convert-director-username]").fill("dreyes" + RUN);
  await cf.locator("[data-convert-submit]").click();
  await sleep(600);
  await settled(page);
  const made = (await dev("GET", "/api/dev/billing/contracts")).json.tenants.find((t) => t.orgCode === newCode);
  rec("O: the organization exists on the server", !!made && made.orgName === hospital, made ? made.orgName : "none");
  rec("O: …with the contract from the request (plan, 25 accounts, annual)", !!made && !!made.contract && made.contract.planId === plan.id && made.contract.committedSeats === 25 && made.contract.term === "annual", JSON.stringify(made && made.contract && { p: made.contract.planId, s: made.contract.committedSeats, t: made.contract.term }));
  const reqs = (await dev("GET", "/api/dev/purchase-requests")).json.requests;
  const mine = reqs.find((r) => r.organizationName === hospital);
  rec("O: the request is marked converted and linked to the organization", !!mine && mine.status === "converted" && !!made && mine.convertedOrgId === made.orgId && mine.convertedOrg.code === newCode, JSON.stringify(mine && { s: mine.status, o: mine.convertedOrgId }));
  rec("O: the row shows the link and no longer offers to create it again", (await reqRow.locator(`[data-purchase-org="${newCode}"]`).count()) === 1 && (await reqRow.locator("[data-purchase-convert]").count()) === 0 && (await reqRow.locator("[data-purchase-status]").getAttribute("data-purchase-status")) === "converted", await text(reqRow));
  if (made) {
    const mods = (await dev("GET", "/api/dev/modules/" + made.orgId)).json.modules;
    rec("O: the plan's features were switched on for the new hospital", mods["enterprise.sso"] === true, String(mods["enterprise.sso"]));
  }
  const pwNote = await text(reqRow.locator("[data-convert-password] b"));
  rec("O: the first director's one-time password is shown once", pwNote.length >= 8, pwNote ? pwNote.length + " characters" : "not shown");
  if (pwNote) {
    const signIn = await fetch(BASE + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgCode: newCode, username: "dreyes" + RUN, password: pwNote }) });
    rec("O: the first director can sign in to the new hospital with it", signIn.status === 200, String(signIn.status));
    rec("O: the password is not kept in the page's stored state", !JSON.stringify(await page.evaluate(() => window.DT.getState().devBilling)).includes(pwNote));
  }
  const second = await dev("PATCH", "/api/dev/purchase-requests/" + mine.id, { status: "converted", orgId });
  rec("O: a converted request cannot be re-linked to another organization", second.status === 409, String(second.status));

  // "Take off contract" from the UI, on the new hospital.
  await reqRow.locator("[data-purchase-org-show]").click();
  const newTenant = page.locator(`[data-tenant="${newCode}"]`);
  rec("O: the new hospital is listed under Hospitals", (await newTenant.count()) === 1);
  await newTenant.locator("[data-tenant-open]").click();
  await sleep(400);
  rec("O: its contract form is filled from the server", (await newTenant.locator("[data-contract-seats]").inputValue()) === "25");
  await newTenant.locator("[data-contract-clear]").click();
  await settled(page);
  const cleared = (await dev("GET", "/api/dev/billing/contracts/" + made.orgId)).json;
  rec("O: 'Take off contract' removes it on the server — unlimited and unbilled again", cleared.contract === null && !cleared.entitlement.refused, JSON.stringify({ c: cleared.contract }));
  rec("O: …and the row says so", (await newTenant.getAttribute("data-tenant-status")) !== null && /unlimited and unbilled/.test(await text(newTenant)), (await text(newTenant)).slice(0, 90));

  /* ── Z ─────────────────────────────────────────────────────────────────── */
  rec("Z: no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  rec("Z: no CSP violations", csp.length === 0, csp.slice(0, 3).join(" | "));
  await d.ctx.close();
} catch (e) {
  rec("the script ran to the end", false, String((e && e.stack) || e).slice(0, 400));
} finally {
  await browser.close();
}

const pass = results.filter((r) => r[1]).length;
const fail = results.length - pass;
console.log(`\npass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
