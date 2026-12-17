/**
 * The owner's console, driven through the REAL UI in Chromium against a real
 * server, and checked against the SERVER's answer (audit package 4).
 *
 *   H. Home is a business page (hospitals, people, money, renewals, website
 *      requests, needs attention); server internals live under System.
 *   N. The menu is grouped by the owner's jobs, and says "hospital".
 *   W. New hospital: a guided flow whose time zone follows the state and
 *      which ends with a welcome pack (address, hospital code, username,
 *      one-time password).
 *   F. Switching a feature off for a hospital asks first, naming it.
 *   V. View as: needs a reason; the banner is visible at the top, read-only,
 *      a send is refused, and "Back to my console" returns.
 *   D. Danger zone is its own tab; deletion needs the typed hospital code.
 *   S. Pages open at the top; the Roles & permissions title is right.
 *   P. People search is answered by the server in under a second.
 *   L. Phone width (390×844): Home, Hospitals, People and Billing do not
 *      overflow.
 *   Z. Zero page errors.
 *
 *   BASE_URL=http://127.0.0.1:9831 node scripts/owner-console-check.mjs
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const RUN = Date.now().toString(36).slice(-4).toUpperCase().replace(/[^A-Z0-9]/g, "X");

const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  ↳ " + String(note).slice(0, 300) : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(150); } };
const pageErrors = [];

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });

async function open(width, height, mobile = false) {
  const ctx = await browser.newContext(mobile
    ? { viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, timezoneId: "America/Chicago" }
    : { viewport: { width, height }, timezoneId: "America/Chicago" });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE }).catch(() => {});
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(String((e && e.message) || e)));
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.reload({ waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill("DOCTURN");
  await inputs[1].fill("dev");
  await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role === "developer" && s.orgsLoaded === true); }, null, { timeout: 30000 });
  await sleep(500);
  const api = (method, path, body) => page.evaluate(([m, p, b]) => fetch(p, { method: m, credentials: "include", headers: b ? { "Content-Type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })), [method, path, body]);
  return { ctx, page, api };
}
const nav = (page, id) => page.evaluate((x) => window.DT.actions.setNav(x), id);
const text = (page, sel = "main") => page.locator(sel).first().innerText().catch(() => "");
async function overflow(page) {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

const { page, api } = await open(1280, 900);

// ── H / N: home and menu ───────────────────────────────────────────────
await until(() => page.locator("[data-home-tile='hospitals']").count());
const home = await text(page);
rec("H: home shows hospitals, people, money, renewals and website requests", /Hospitals/.test(home) && /People/.test(home) && /Money owed/.test(home) && /Renewals in 60 days/.test(home) && /New website requests/.test(home), home.slice(0, 200));
rec("H: home has 'Needs attention today'", /Needs attention today/.test(home));
rec("H: no server internals on Home", !/uptime|p50|WebSocket|Cluster|AI monitor/i.test(home));
const menu = await page.locator("nav, aside").first().innerText().catch(() => "");
const wanted = ["Home", "Hospitals", "People", "Billing", "Website requests", "Security & compliance", "System", "Settings"];
rec("N: menu grouped by the owner's jobs", wanted.every((w) => menu.includes(w)), menu.replace(/\s+/g, " ").slice(0, 200));
rec("N: no 'tenant' / 'organization' / 'Developer' words in the menu", !/tenant|organi[sz]ation|developer/i.test(menu));

// ── W: new hospital wizard ─────────────────────────────────────────────
await page.locator("button", { hasText: "New hospital" }).first().click();
await page.locator("[data-new-hospital='1'] input").first().fill("Wizard General " + RUN);
await page.locator("[data-new-code] input").fill("WZ" + RUN);
await page.locator("[data-new-state] select").selectOption("CO");
const tz = await page.locator("[data-new-tz] select").inputValue();
rec("W: time zone follows the hospital's state, not UTC", tz === "America/Denver", tz);
await page.locator("dialog[open] button", { hasText: /^Next$/ }).click();
await page.locator("[data-new-director-name] input").fill("Dr. Wiz Ard");
await page.locator("[data-new-director-username] input").fill("wiz." + RUN.toLowerCase());
await page.locator("dialog[open] button", { hasText: /^Next$/ }).click();
await page.locator("dialog[open] input[type=checkbox]").uncheck();
await page.locator("dialog[open] button", { hasText: "Create hospital" }).click();
const pack = await until(() => page.locator("[data-welcome-text]").innerText(), 10000);
const addr = await api("GET", "/api/dev/sign-in-address");
rec("W: welcome pack has address, hospital code, username and one-time password",
  pack && pack.includes(addr.json.url) && pack.includes("Hospital code: WZ" + RUN) && pack.includes("Username: wiz." + RUN.toLowerCase()) && /One-time password: \S{8,}/.test(pack), (pack || "").slice(0, 300));
await page.locator("dialog[open] button", { hasText: "Done" }).click();
await until(() => page.locator("[data-hospital-name]").count());
rec("W: Done opens the new hospital's page", (await text(page, "[data-hospital-name]")).includes("Wizard General " + RUN));

// ── F: feature switch asks first ───────────────────────────────────────
await page.locator("[data-tab='features']").click();
await until(() => page.locator("[data-feature='Emergency broadcasts'] [role=switch]").count());
await page.locator("[data-feature='Emergency broadcasts'] [role=switch]").click();
const confirm = await until(() => page.locator("[data-feature-confirm]").innerText());
rec("F: switching a feature off asks first and names the hospital", confirm && /Wizard General/.test(confirm) && /loses? this/.test(confirm), (confirm || "").slice(0, 200));
await page.locator("dialog[open] button", { hasText: "Keep it on" }).click();
const featText = await text(page);
rec("F: no module ids on the features tab", !/\b[a-z]+\.[a-z][A-Za-z]+\b/.test(featText.replace(/e\.g\.|i\.e\./g, "")), featText.match(/\b[a-z]+\.[a-z][A-Za-z]+\b/g));

// ── D: danger zone ─────────────────────────────────────────────────────
await page.locator("[data-tab='danger']").click();
const danger = await text(page, "[data-danger-zone]");
rec("D: danger zone offers the data download and a scheduled deletion", /Download data/.test(danger) && /Schedule deletion/.test(danger) && /7 days/.test(danger));
await page.locator("[data-danger-zone] button", { hasText: "Schedule deletion" }).click();
const delBtn = page.locator("dialog[open] button", { hasText: "Schedule deletion" });
rec("D: deletion is disabled until the hospital code is typed", await delBtn.isDisabled());
await page.locator("dialog[open] button", { hasText: "Keep the hospital" }).click();

// ── P: people search on the server ─────────────────────────────────────
await nav(page, "people");
await until(() => page.locator("[data-person-row]").count());
const t0 = Date.now();
await page.locator("main input").first().fill("avery");
await until(() => page.locator("[data-person-row='chen']").count(), 5000);
const dt = Date.now() - t0;
rec("P: people search answers in under a second (incl. 250 ms typing pause)", dt < 1250, dt + " ms");
rec("P: the list is paged (at most 25 rows)", (await page.locator("[data-person-row]").count()) <= 25);

// ── V: view as ─────────────────────────────────────────────────────────
await page.locator("[data-person-row='chen'] button", { hasText: "View as" }).click();
await until(() => page.locator("[data-view-as-dialog]").count());
rec("V: view-as asks for a reason first", await page.locator("dialog[open] button", { hasText: "View read-only" }).isDisabled());
const viewWrites = [];
page.on("response", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") && r.request().method() !== "GET") viewWrites.push(r.request().method() + " " + u.pathname + " " + r.status()); });
await page.locator("[data-view-as-reason] input").fill("Support request: cannot see census");
await page.locator("dialog[open] button", { hasText: "View read-only" }).click();
await until(() => page.locator("[data-testid='impersonation-banner']").count(), 15000);
await sleep(800);
const banner = page.locator("[data-testid='impersonation-banner']");
const box = await banner.boundingBox();
const btxt = await banner.innerText();
rec("V: the banner says read-only and has the way back", /Read-only/.test(btxt) && /Back to my console/.test(btxt), btxt);
rec("V: the banner is on screen at the top", box && box.y >= 0 && box.y < 200, JSON.stringify(box));
await page.evaluate(() => window.scrollTo(0, 2000));
await sleep(200);
const box2 = await banner.boundingBox();
rec("V: the banner stays visible after scrolling", box2 && box2.y >= -1 && box2.y < 200, JSON.stringify(box2));
await nav(page, "messages");
await sleep(1500);
rec("V: the person's screens load while viewing (no refused background request)", !viewWrites.some((w) => / 403$/.test(w)), viewWrites.join(" | "));
const send = await api("POST", "/api/messaging/send", { conversationId: 1, content: "should not send" });
rec("V: a send from the view is refused by the server", send.status === 403 && send.json && send.json.error === "view_only", JSON.stringify(send));
await page.locator("[data-testid='impersonation-banner'] button", { hasText: "Back to my console" }).click();
await until(() => page.evaluate(() => { const s = window.DT.getState(); return s.session && s.session.role === "developer" && !s.impersonating; }), 15000);
rec("V: Back to my console returns to the owner's console", await page.evaluate(() => window.DT.getState().session.role === "developer"));

// ── S: scroll and titles ───────────────────────────────────────────────
await nav(page, "hospitals");
await sleep(400);
await page.evaluate(() => window.scrollTo(0, 3000));
await nav(page, "dev-billing");
await sleep(500);
rec("S: a page opens at its top", (await page.evaluate(() => window.scrollY)) === 0, String(await page.evaluate(() => window.scrollY)));
await nav(page, "permissions");
await sleep(400);
const title = await page.evaluate(() => { const h = document.querySelector("header"); return h ? h.innerText : document.body.innerText.slice(0, 300); });
rec("S: the Roles & permissions page has its own title", /Roles & permissions/.test(title), title);
await nav(page, "system");
await until(() => page.locator("[data-jobs]").count());
rec("S: System shows background tasks and server health", /Background tasks/.test(await text(page)) && /System health/.test(await text(page)));
await nav(page, "owner-settings");
await until(() => page.locator("[data-operator='dev']").count());
const settings = await text(page);
rec("S: Settings lists operators with roles and the hosting settings (set or not, no values)", /Operators/.test(settings) && /Owner/.test(settings) && /Hosting settings/.test(settings) && /Not set|Set/.test(settings));

// ── L: phone width ─────────────────────────────────────────────────────
const phone = await open(390, 844, true);
for (const id of ["dashboard", "hospitals", "people", "dev-billing"]) {
  await nav(phone.page, id);
  await sleep(1200);
  const o = await overflow(phone.page);
  rec(`L: ${id} at 390×844 has no sideways scroll`, o <= 0, "overflow=" + o + "px");
}
const tabs = await phone.page.locator("nav[aria-label='Primary']").innerText().catch(() => "");
rec("L: the phone tab bar is Home, Hospitals, People, Billing", ["Home", "Hospitals", "People", "Billing"].every((w) => tabs.includes(w)), tabs.replace(/\s+/g, " "));
await phone.page.screenshot({ path: (process.env.SHOT_DIR || "/tmp") + "/owner-phone-billing.png" }).catch(() => {});
await nav(phone.page, "dashboard");
await sleep(1200);
await phone.page.screenshot({ path: (process.env.SHOT_DIR || "/tmp") + "/owner-phone-home.png", fullPage: true }).catch(() => {});
await page.screenshot({ path: (process.env.SHOT_DIR || "/tmp") + "/owner-desktop-settings.png", fullPage: true }).catch(() => {});

rec("Z: no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
await browser.close();
const fail = results.filter((r) => !r[1]).length;
console.log(`pass=${results.length - fail} fail=${fail}`);
process.exit(fail ? 1 : 0);
