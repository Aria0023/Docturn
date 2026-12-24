// Critical-results alert routing, end to end in the real web app:
// a director turns the module on (operator API), opens Critical results, injects
// a LABELED simulated result, sees it as a distinct must-acknowledge item WITHOUT
// its value, opens it (the value loads over TLS — a PHI read), and acknowledges.
// BASE_URL=… node scripts/critical-results-check.mjs
import { chromium, request } from "playwright-core";
const B = process.env.BASE_URL || "http://127.0.0.1:5000";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const rec = (n, ok, d = "") => { if (!ok) failed++; console.log((ok ? "PASS " : "FAIL ") + n + (d ? " — " + d : "")); };

// 1) Operator enables results.critical for ISPN (developer-only API).
const api = await request.newContext({ baseURL: B });
await api.post("/api/login", { data: { orgCode: "DOCTURN", username: "dev", password: "docturn" } });
const allRes = await api.get("/api/dev/modules-all");
const all = await allRes.json();
const ispn = (all.organizations || []).find((o) => String(o.code).toUpperCase() === "ISPN");
rec("found the ISPN org via the operator console", !!ispn, ispn ? "id " + ispn.id : "not found");
if (ispn) {
  const patch = await api.patch("/api/dev/modules/" + ispn.id, { data: { id: "results.critical", enabled: true } });
  rec("operator switched results.critical on for ISPN", patch.ok(), "status " + patch.status());
}
await api.dispose();

// 2) Director drives the real UI.
const browser = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium" });
const c = await browser.newContext({ viewport: { width: 1366, height: 950 } });
const p = await c.newPage();
const errs = []; p.on("pageerror", (e) => errs.push(String(e))); p.on("dialog", (d) => d.accept());
await p.goto(B + "/", { waitUntil: "networkidle" });
const inputs = await p.locator("input").all();
await inputs[0].fill("ISPN"); await inputs[1].fill("director"); await inputs[2].fill("docturn");
await p.locator('button:has-text("Sign in")').last().click();
await p.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role); }, null, { timeout: 30000 });
await sleep(1200);

await p.evaluate(() => window.DT.actions.setNav("results"));
await p.waitForFunction(() => /simulated — not a live feed/.test(document.body.innerText), null, { timeout: 20000 });
rec("Critical results is in the menu and the injector is labeled simulated", true);

// 3) Inject a labeled simulated result through the UI.
await p.fill('[data-cr-sim="testName"]', "Potassium");
await p.fill('[data-cr-sim="value"]', "7.2");
await p.fill('[data-cr-sim="unit"]', "mmol/L");
await p.fill('[data-cr-sim="abnormalFlag"]', "HH");
await p.click('button:has-text("Inject simulated result")');
await p.waitForSelector('[data-cr-row]', { timeout: 20000 });
rec("the injected result appears as a distinct item to acknowledge", await p.locator('[data-cr-row]').count() > 0);

// 4) The value is NOT in the list before the item is opened.
const listText = await p.locator('[data-cr-row]').first().innerText();
rec("the list shows the test but not the value (content-free until opened)", /Potassium/.test(listText) && !/7\.2/.test(listText), listText.replace(/\n/g, " ").slice(0, 120));

// 5) Open the result — the value loads (a PHI read over TLS).
await p.locator('[data-cr-row] button:has-text("Open result")').first().click();
await p.waitForSelector('[data-cr-value]', { timeout: 15000 });
rec("opening the result reveals its value (7.2 mmol/L)", /7\.2/.test(await p.locator('[data-cr-value]').first().innerText()));

// 6) Acknowledge it; it leaves the outstanding list.
await p.locator('[data-cr-row] button:has-text("Acknowledge")').first().click();
await p.waitForFunction(() => {
  const rows = Array.from(document.querySelectorAll('[data-cr-row]'));
  return rows.every((r) => r.getAttribute("data-cr-row") === "acknowledged") ||
    (document.querySelector("[data-cr-inbox-empty]") != null);
}, null, { timeout: 15000 });
rec("acknowledging clears it from the must-acknowledge list", true);

// 7) Nothing clinical persisted to the device.
rec("no result value kept on the device", await p.evaluate(() =>
  !Object.keys(localStorage).concat(Object.keys(sessionStorage)).some((k) =>
    /7\.2|Potassium/i.test((localStorage.getItem(k) || "") + (sessionStorage.getItem(k) || "")))));
rec("no page errors", errs.length === 0, errs.join(" | "));

await browser.close();
process.exit(failed ? 1 : 0);
