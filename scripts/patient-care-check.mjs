#!/usr/bin/env node
/**
 * Three patient-care rules in a real browser against a real server:
 *   A  every hospitalist at cap: Send holds the patient, no cap moves, the ER
 *      board and the director's board say so, the director assigns by name;
 *   B  a doctor ends their shift naming a colleague: that colleague sees
 *      "Patients I'm covering" and can discharge; it ends at shift start;
 *   C  a consult whose answer is lost is confirmed by the automatic second
 *      ask, and exists once.
 *   BASE_URL=http://127.0.0.1:9851 node scripts/patient-care-check.mjs
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const PW = process.env.DEV_PASSWORD || "docturn";
let fails = 0;
const rec = (n, ok, note = "") => { if (!ok) fails++; console.log((ok ? "PASS  " : "FAIL  ") + n + (note ? "  ↳ " + String(note).slice(0, 260) : "")); };
async function session(username) {
  const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orgCode: "ISPN", username, password: PW }) });
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const me = await r.json();
  const call = async (method, path, body) => { const x = await fetch(BASE + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await x.json(); } catch { /* empty */ } return { status: x.status, body: j }; };
  return { me, cookie, call };
}
const director = await session("director"), chen = await session("chen"), patel = await session("patel"), er = await session("er.doc");
const hosps = (await director.call("GET", "/api/hospitalists")).body;
const hidOf = (s) => hosps.find((h) => h.userId === (s.me.id ?? s.me.user?.id)).id;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "/opt/pw-browsers/chromium", args: ["--no-sandbox"] });
const errors = [];
async function open(s, width, height, mobile) {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: !!mobile, hasTouch: !!mobile, serviceWorkers: "block" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e && e.message)));
  page.on("dialog", (d) => d.accept());
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill("ISPN"); await inputs[1].fill(s.user); await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const st = window.DT.getState(); return st.session && st.me && st.me.id; }, null, { timeout: 15000 });
  return { ctx, page };
}
director.user = "director"; chen.user = "chen"; patel.user = "patel"; er.user = "er.doc";
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const seen = (page, sel, ms = 10000) => page.waitForSelector(sel, { timeout: ms }).then(() => true, () => false);

// ── A ──
{
  const caps = {};
  for (const h of hosps) { caps[h.id] = h.patientCap; await director.call("PATCH", `/api/hospitalists/${h.id}/census`, { currentPatientCount: h.patientCap, reason: "synthetic check" }); }
  const d = await open(director, 1280, 900), e = await open(er, 390, 844, true);
  rec("A the ER hint says everyone is at cap and what sending does", await seen(e.page, "[data-all-at-cap]"));
  await e.page.evaluate(() => window.DT.actions.sendAssignment(null, { initials: "QC", room: "8", complaint: "synthetic" }, [], "quick", {}, null));
  rec("A the ER board shows the patient as held", await seen(e.page, '[data-sent-row="QC"][data-sent-status="held"]'), await e.page.locator('[data-sent-row="QC"]').first().textContent().catch(() => ""));
  const toast = await d.page.waitForFunction(() => { const t = document.querySelector("[data-toast]"); return t && /needs a hospitalist/.test(t.textContent) ? t.textContent : null; }, null, { timeout: 8000 }).then((h) => h.jsonValue(), () => "");
  rec("A the director is told, and why", /at their cap/.test(toast), toast);
  const after = (await director.call("GET", "/api/hospitalists")).body;
  rec("A no cap changed", after.every((h) => h.patientCap === caps[h.id]));
  await d.page.evaluate(() => window.DT.actions.setNav("board"));
  rec("A the director's board marks them", await seen(d.page, "[data-board-held]"));
  rec("A no sideways scroll (ER phone, director desktop)", (await fits(e.page)) && (await fits(d.page)));
  if (process.env.SHOTS) { await e.page.locator('[data-sent-row="QC"]').scrollIntoViewIfNeeded(); await e.page.screenshot({ path: process.env.SHOTS + "/held-er.png" }); await d.page.screenshot({ path: process.env.SHOTS + "/held-director.png" }); }
  const row = await d.page.evaluate(() => { const st = window.DT.getState(); const r = st.board.find((b) => b.initials === "QC"); const p = st.providers.find((x) => x.name); return { id: r.id, name: p.name }; });
  await d.page.evaluate((r) => window.DT.actions.reassignBoard(r.id, r.name), row);
  const gone = await e.page.waitForFunction(() => !document.querySelector('[data-sent-status="held"]') && !!document.querySelector('[data-sent-row="QC"][data-sent-status="sent"]'), null, { timeout: 8000 }).then(() => true, () => false);
  const what = await e.page.evaluate(() => [...document.querySelectorAll('[data-sent-row="QC"]')].map((r) => r.getAttribute("data-sent-status")).join(","));
  const said = await d.page.evaluate(() => { const t = window.DT.getState().__toast; return t ? t.title + " " + (t.msg || "") : ""; });
  rec("A once the director picks someone, the ER row becomes a sent request", gone, what + " · director saw: " + said + " · picked " + row.name);
  await d.ctx.close(); await e.ctx.close();
  for (const h of hosps) await director.call("PATCH", `/api/hospitalists/${h.id}/census`, { currentPatientCount: h.currentPatientCount, reason: "synthetic check" });
}
// ── B ──
{
  const pid = (await er.call("POST", "/api/patients", { initials: "CV", roomNumber: "21", issueSummary: "synthetic" })).body.id;
  const a = (await er.call("POST", "/api/assignments", { patientId: pid, mode: "manual", hospitalistId: hidOf(chen) })).body;
  await chen.call("PATCH", `/api/assignments/${a.id}/accept`);
  const p = await open(patel, 390, 844, true);
  rec("B nothing to cover while the doctor is on shift", !(await p.page.locator("[data-covering-panel]").count()));
  const patelUid = patel.me.id ?? patel.me.user.id;
  const end = await chen.call("POST", "/api/shift/end", { coveringUserId: patelUid });
  rec("B the doctor ends the shift naming a colleague", end.status === 200, end.status + " " + JSON.stringify(end.body && end.body.error));
  rec("B the colleague's open phone lists the patient at once", await seen(p.page, '[data-covering-row="CV"]'));
  rec("B no sideways scroll on the phone", await fits(p.page));
  if (process.env.SHOTS) { await p.page.locator("[data-covering-panel]").scrollIntoViewIfNeeded(); await p.page.screenshot({ path: process.env.SHOTS + "/covering.png" }); }
  await p.page.evaluate(() => window.DT.actions.setNav("handoff"));
  rec("B the Hand-off screen offers their note", await seen(p.page, "[data-handoff-for]"));
  await p.page.evaluate(() => window.DT.actions.setNav("dashboard"));
  await p.page.locator('[data-covering-row="CV"] button[aria-label="Discharge patient CV"]').click();
  const off = await p.page.waitForFunction(() => !document.querySelector('[data-covering-row="CV"]'), null, { timeout: 8000 }).then(() => true, () => false);
  const listed = (await patel.call("GET", "/api/discharged-patients")).body.patients.some((x) => x.id === pid);
  rec("B the colleague discharges the patient", off && listed);
  await patel.call("POST", `/api/patients/${pid}/undo-discharge`);
  await chen.call("POST", "/api/shift/start", {});
  await p.page.waitForFunction(() => !document.querySelector("[data-covering-panel]"), null, { timeout: 8000 }).catch(() => {});
  rec("B back on shift: the colleague can no longer act", (await patel.call("POST", `/api/patients/${pid}/discharge`)).status === 403 && !(await p.page.locator("[data-covering-panel]").count()));
  await p.ctx.close();
}
// ── C ──
{
  const pid = (await er.call("POST", "/api/patients", { initials: "LC", roomNumber: "5", issueSummary: "synthetic", consultOnly: true })).body.id;
  const e = await open(er, 1280, 900);
  let n = 0;
  await e.page.route("**/api/patients/*/consults", async (route) => {
    if (route.request().method() !== "POST" || n++) return route.continue();
    await route.fetch(); // the server gets it…
    await route.abort("connectionreset"); // …and its answer is lost
  });
  await e.page.evaluate((id) => window.DT.actions.requestConsult(id, "Cardiology"), pid);
  const t = await e.page.evaluate(() => (window.DT.getState().__toast || {}).title || "");
  const rows = (await director.call("GET", `/api/patients/${pid}/consults`)).body;
  rec("C a lost answer is asked for again, and says the consult was requested", n === 2 && t === "Cardiology consult requested", n + " tries · " + t);
  rec("C the consult exists once", rows.length === 1, rows.length + " on the server");
  await e.ctx.close();
}
rec("Z no page errors", !errors.length, errors.join(" | "));
await browser.close();
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
