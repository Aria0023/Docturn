#!/usr/bin/env node
/**
 * Setting up and running a NEW hospital, in a real browser against a real
 * server (audit package 5). The operator creates a hospital through the API;
 * its director and a hospitalist then use the app:
 *
 *   43  the director's set-up checklist (ticks from server state)
 *   44  Settings → Security loads the hospital's real rules and saves one
 *   48  the time zone can be changed in Settings → Organization
 *   49  the unit list is the hospital's; the patient board offers it
 *   50  an on-call slot with no name says so instead of doing nothing
 *   53  no "Go live" / "Demo as" / "Mobile view" in a created hospital
 *   55  Settings → Alerts lists who will be alerted
 *   62  a hospitalist on a phone can end the shift from the header
 *   126 Help shows "ask your director" until the operator sets a contact
 *   134 Integrations: no Stripe card; DocTurn-run services say "Managed by DocTurn"
 *
 *   BASE_URL=http://127.0.0.1:9841 node scripts/hospital-setup-check.mjs
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const DEMO_PW = process.env.DEV_PASSWORD || "docturn";
const results = [];
const rec = (name, ok, note = "") => { results.push([name, ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  ↳ " + note : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const code = "LK" + String(Date.now()).slice(-5);

async function http(method, path, body, cookie) {
  const r = await fetch(BASE + path, { method, headers: Object.assign({ "Content-Type": "application/json" }, cookie ? { Cookie: cookie } : {}), body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
  const set = r.headers.get("set-cookie");
  let json = null; try { json = await r.json(); } catch (e) { json = null; }
  return { status: r.status, json, cookie: set ? set.split(";")[0] : cookie };
}

// The operator creates the hospital with its first director, then the
// director sets a real password; a hospitalist is added and does the same.
const dev = await http("POST", "/api/login", { orgCode: "DOCTURN", username: "dev", password: DEMO_PW });
const made = await http("POST", "/api/dev/organizations", { name: "Lakeside Check " + code, code, timezone: "America/Chicago", director: { displayName: "Dr. Lee Lake", username: "lake.dir" } }, dev.cookie);
rec("setup: the operator created a hospital", made.status === 201, String(made.status));
const DIR_PW = "Lakeside-Director-2026!";
let dl = await http("POST", "/api/login", { orgCode: code, username: "lake.dir", password: made.json.director.temporaryPassword });
await http("PATCH", "/api/account/password", { currentPassword: made.json.director.temporaryPassword, newPassword: DIR_PW }, dl.cookie);
dl = await http("POST", "/api/login", { orgCode: code, username: "lake.dir", password: DIR_PW });
const hosp = await http("POST", "/api/director/hospitalists", { displayName: "Dr. Hal Hosp", username: "hal.hosp", specialty: "Hospitalist" }, dl.cookie);
const HOSP_PW = "Lakeside-Hosp-2026!";
let hl = await http("POST", "/api/login", { orgCode: code, username: "hal.hosp", password: hosp.json.temporaryPassword });
await http("PATCH", "/api/account/password", { currentPassword: hosp.json.temporaryPassword, newPassword: HOSP_PW }, hl.cookie);

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
async function open(width, height, user, pw, mobile) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: !!mobile, hasTouch: !!mobile });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String((e && e.message) || e)));
  page.on("dialog", (d) => d.accept());
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill(code);
  await inputs[1].fill(user);
  await inputs[2].fill(pw);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role); }, null, { timeout: 20000 });
  await sleep(1500);
  return { ctx, page, errors };
}

// ── director, desktop ──────────────────────────────────────────────────────
{
  const { ctx, page, errors } = await open(1280, 900, "lake.dir", DIR_PW);
  await page.waitForSelector("[data-setup-checklist]", { timeout: 15000 }).catch(() => {});
  const items = await page.evaluate(() => [...document.querySelectorAll("[data-setup-item]")].map((el) => [el.getAttribute("data-setup-item"), el.getAttribute("data-done")]));
  rec("43: the director's dashboard shows the set-up checklist", items.length === 7, JSON.stringify(items));
  rec("43: 'Add your people' is not ticked yet (only a hospitalist, no ER physician)", JSON.stringify(items).includes('["people","no"]'));
  const demoControls = await page.evaluate(() => ({ live: !!document.querySelector("[data-live-demo-start]"), role: !!document.querySelector("[data-role-switcher]"), mobile: /Mobile view/.test(document.body.innerText) }));
  rec("53: no demo controls in a hospital the operator created", !demoControls.live && !demoControls.role && !demoControls.mobile, JSON.stringify(demoControls));

  await page.evaluate(() => window.DT.actions.setNav("security"));
  await page.waitForSelector('[data-sec-card="password"]', { timeout: 15000 });
  await page.fill('[data-sec-input="minLength"]', "12");
  await page.locator('[data-sec-card="password"] button:has-text("Save password rules")').click();
  await page.waitForSelector('[data-sec-card="password"] [data-sec-note="ok"]', { timeout: 10000 }).catch(() => {});
  const sec = await http("GET", "/api/org/security", null, dl.cookie);
  rec("44: Security screen saves the password rules on the server", sec.json && sec.json.password && sec.json.password.minLength === 12, JSON.stringify(sec.json && sec.json.password));
  rec("44: two-step sign-in says it is not required and who to ask", (await page.locator("[data-sec-mfa-off]").count()) === 1);

  await page.evaluate(() => window.DT.actions.setNav("alerts"));
  await page.waitForSelector("[data-alerts-summary]", { timeout: 15000 });
  const rows = await page.evaluate(() => [...document.querySelectorAll("[data-alert-person]")].map((el) => el.getAttribute("data-alert-status")));
  rec("55: Settings → Alerts lists each person with their status", rows.length >= 2 && rows.every((s) => s === "none"), JSON.stringify(rows));

  await page.evaluate(() => window.DT.actions.setNav("settings"));
  await page.waitForSelector("[data-org-timezone]", { timeout: 15000 });
  await page.selectOption("[data-org-timezone]", "America/Denver");
  await sleep(1200);
  const cfg = await http("GET", "/api/org/config", null, dl.cookie);
  rec("48: the director changed the time zone on the server", cfg.json.timezone === "America/Denver", cfg.json.timezone);
  await page.fill("[data-org-unit-input]", "4 West");
  await page.locator('[data-org-time-units] button:has-text("Add")').click();
  await page.locator('[data-org-time-units] button:has-text("Save units")').click();
  await sleep(1200);
  const cfg2 = await http("GET", "/api/org/config", null, dl.cookie);
  rec("49: the hospital's units are saved on the server", (cfg2.json.units || []).includes("4 West"), JSON.stringify(cfg2.json.units));
  const cards = await page.evaluate(() => [...document.querySelectorAll("[data-integrations-panel] [data-integration]")].map((el) => ({ id: el.getAttribute("data-integration"), managed: !!el.querySelector("[data-int-managed]"), text: el.textContent })));
  rec("134: no Stripe card for the hospital", !cards.some((c) => c.id === "stripe"), cards.map((c) => c.id).join(","));
  rec("134: no server variable names on the hospital's cards", !cards.some((c) => /VAPID|STRIPE_|TWILIO_|AI_EXTERNAL/.test(c.text)), "");

  await page.evaluate(() => window.DT.actions.setNav("board"));
  await sleep(1500);
  const filterHas = await page.evaluate(() => /4 West/.test(document.body.innerText));
  rec("49: the patient board offers the hospital's own units", filterHas);

  await page.evaluate(() => window.DT.actions.setNav("oncall"));
  await page.waitForSelector("[data-oc-slot-input]", { timeout: 15000 }).catch(() => {});
  if (await page.locator("[data-oc-slot-input]").count()) {
    await page.locator('button:has-text("Add")').first().click();
    await sleep(300);
    rec("50: Add without a slot name says what is missing", (await page.locator("[data-oc-slot-error]").count()) === 1);
  } else rec("50: manual on-call editor reachable", false, "no slot input");

  await page.evaluate(() => window.DT.actions.setNav("help"));
  await page.waitForSelector("[data-help]", { timeout: 10000 });
  rec("126: Help without a support contact says who to ask", (await page.locator('[data-support-contact="none"]').count()) >= 1);
  rec("director: zero page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await ctx.close();
}

// ── hospitalist, phone ─────────────────────────────────────────────────────
{
  const { ctx, page, errors } = await open(390, 844, "hal.hosp", HOSP_PW, true);
  await page.waitForSelector("[data-mobile-shift]", { timeout: 15000 }).catch(() => {});
  const before = await page.locator("[data-mobile-shift]").getAttribute("aria-pressed").catch(() => null);
  rec("62: the phone header has the on/off shift button", before !== null, String(before));
  if (before !== null) {
    await page.locator("[data-mobile-shift]").click();
    await sleep(1500);
    const after = await page.locator("[data-mobile-shift]").getAttribute("aria-pressed");
    const me = await http("GET", "/api/hospitalists", null, (await http("POST", "/api/login", { orgCode: code, username: "hal.hosp", password: HOSP_PW })).cookie);
    const row = (me.json || []).find((h) => h.userId === hosp.json.user.id);
    rec("62: tapping it changes the shift on the server", after !== before && !!row && String(!!row.working) === after, `${before}→${after} server=${row && row.working}`);
  }
  const card = await page.locator("[data-alerts-card]").getAttribute("data-alerts-persistent").catch(() => null);
  rec("88: a clinician with no alert device sees the turn-on-alerts prompt", card === "yes", String(card));
  rec("hospitalist: zero page errors", errors.length === 0, errors.slice(0, 3).join(" | "));
  await ctx.close();
}

await browser.close();
const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
