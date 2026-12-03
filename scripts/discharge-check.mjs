// Discharge in the app: a hospitalist accepts a patient and discharges them;
// the patient leaves their list and the director's board, and the census
// counter goes back down; Undo brings them back. Desktop and phone.
// BASE_URL=… node scripts/discharge-check.mjs
import { chromium } from "playwright-core";
const B = process.env.BASE_URL || "http://127.0.0.1:5000", OUT = process.env.OUT || ""; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium" });
let failed = 0;
const rec = (n, ok, d = "") => { if (!ok) failed++; console.log((ok ? "PASS " : "FAIL ") + n + (d ? " — " + d : "")); };
async function open(user, vp, mob) {
  const c = await browser.newContext({ viewport: vp, deviceScaleFactor: OUT ? 2 : 1, isMobile: mob, hasTouch: mob });
  const p = await c.newPage(); const errs = []; p.on("pageerror", (e) => errs.push(String(e))); p.on("dialog", (d) => d.accept());
  await p.goto(B + "/", { waitUntil: "networkidle" });
  const inputs = await p.locator("input").all(); await inputs[0].fill("ISPN"); await inputs[1].fill(user); await inputs[2].fill("docturn");
  await p.locator('button:has-text("Sign in")').last().click();
  await p.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role); }, null, { timeout: 30000 });
  await sleep(1500); const d = p.locator("[data-alerts-dismiss]"); if (await d.count()) await d.first().click();
  return { c, p, errs };
}
const api = (p, path) => p.evaluate((u) => fetch(u, { credentials: "same-origin" }).then((r) => r.json()), path);
const myCount = async (p) => { const me = await api(p, "/api/user"); const hs = await api(p, "/api/hospitalists"); const h = (hs.hospitalists || hs).find((x) => x.userId === me.id); return h ? h.currentPatientCount : null; };

for (const [label, vp, mob] of [["desktop", { width: 1366, height: 950 }, false], ["phone", { width: 390, height: 844 }, true]]) {
  const user = mob ? "patel" : "chen";
  const D = await open("director", { width: 1366, height: 950 }, false);
  const C = await open(user, vp, mob);
  const before = await myCount(C.p);
  // Something to accept: the seeded request, or one the director routes now.
  if (!(await C.p.locator('button:has-text("Accept")').count())) {
    const me = await api(C.p, "/api/user"); const hs = await api(C.p, "/api/hospitalists"); const h = (hs.hospitalists || hs).find((x) => x.userId === me.id);
    await D.p.evaluate(async (hid) => {
      const j = (m, u, b) => fetch(u, { method: m, credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
      const p = await j("POST", "/api/patients", { initials: "ZD", issueSummary: "discharge check", roomNumber: "ED 9" });
      await j("POST", "/api/assignments", { patientId: p.id, mode: "manual", hospitalistId: hid });
    }, h.id);
    await C.p.waitForSelector('button:has-text("Accept")', { timeout: 20000 });
  }
  await C.p.locator('button:has-text("Accept")').first().click();
  await C.p.waitForSelector('button[aria-label^="Discharge patient"]', { timeout: 20000 });
  rec(`${label}: an accepted patient has a Discharge button`, true);
  const during = await myCount(C.p);
  const btn = C.p.locator('button[aria-label^="Discharge patient"]').first();
  const who = (await btn.getAttribute("aria-label")).replace("Discharge patient ", "");
  const box = await btn.boundingBox();
  rec(`${label}: the button is inside the screen${mob ? " and at least 44 high" : ""}`, !!box && box.x >= 0 && box.x + box.width <= vp.width + 1 && (!mob || box.height >= 43.5), box ? `${Math.round(box.width)}x${Math.round(box.height)}` : "");
  if (OUT) await C.p.screenshot({ path: `${OUT}/discharge-${label}.png` });
  const n0 = await C.p.locator('button[aria-label^="Discharge patient"]').count();
  await btn.click();
  await C.p.waitForFunction((n) => document.querySelectorAll('button[aria-label^="Discharge patient"]').length < n, n0, { timeout: 15000 });
  rec(`${label}: after discharging, the patient is gone from my list`, true);
  rec(`${label}: the toast says so`, /discharged/i.test(await C.p.locator("[data-toast]").innerText().catch(() => "")));
  const after = await myCount(C.p);
  rec(`${label}: my census went up on accept and back down on discharge`, during === before + 1 && after === before, `${before} → ${during} → ${after}`);
  const board = JSON.stringify(await api(D.p, "/api/patient-board"));
  const rows = (await api(D.p, "/api/patients")).filter((x) => x.initials === who && x.status === "discharged");
  rec(`${label}: the server has them as discharged and the board no longer lists them`, rows.length >= 1 && rows.every((r) => !board.includes(`"patientId":${r.id},`) && !new RegExp(`"patient":\\{"id":${r.id},`).test(board)));
  // Undo: the patient is listed under "Discharged in the last 24 hours".
  const undo = C.p.locator(`[data-recently-discharged] button[aria-label="Undo discharge of patient ${who}"]`).first();
  await undo.waitFor({ timeout: 15000 });
  const ub = await undo.boundingBox();
  rec(`${label}: the discharged patient is listed with an Undo button inside the screen`, !!ub && ub.x >= 0 && ub.x + ub.width <= vp.width + 1 && ub.height >= 43.5, ub ? `${Math.round(ub.width)}x${Math.round(ub.height)}` : "");
  if (OUT) await C.p.screenshot({ path: `${OUT}/discharged-list-${label}.png` });
  await undo.click();
  await C.p.waitForFunction((n) => document.querySelectorAll('button[aria-label^="Discharge patient"]').length >= n, n0, { timeout: 15000 });
  rec(`${label}: after Undo the patient is back on my list and my census is back up`, (await myCount(C.p)) === before + 1);
  rec(`${label}: and no longer listed as discharged`, (await C.p.locator(`button[aria-label="Undo discharge of patient ${who}"]`).count()) === 0);
  rec(`${label}: no page errors`, C.errs.length === 0 && D.errs.length === 0, [...C.errs, ...D.errs].join(" | ").slice(0, 200));
  await C.c.close(); await D.c.close();
}
await browser.close();
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
