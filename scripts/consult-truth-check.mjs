/**
 * Consult truth check — several signed-in users in real browsers against a
 * real server, proving the website's claim:
 *
 *   "ER consults go straight to the right doctor. To the consultant on call,
 *    or the physician you choose. They acknowledge the request, so no one
 *    loses time tracking a doctor down or waiting to hear back."
 *
 *   H1 an unanswered consult is chased: the consultant is re-alerted, then the
 *      requester and the directors are told and the service's backup is sent it
 *   H2 the SERVER resolves the on-call at send time; a schedule change reaches
 *      an open ER screen without a reload
 *   H3 the requester is told (targeted frame → toast → lasting marker) when a
 *      consult is acknowledged / accepted / declined, and when an admission is
 *      accepted
 *   H4 a consult nobody was alerted for shows "Not alerted — call the service"
 *      (with the phone), never "Pending", on every board
 *   H5 a deactivated doctor holds nothing: service uncovered, open consults
 *      released, requester told; a failed consult is never "Assignment sent to…"
 *   plus M1 M2 M3 M6 M7 M8 M9, urgency / reason / callback, the consultant's
 *   lasting badge, and no PHI in frames, localStorage or the server log.
 *
 *   BASE_URL=http://127.0.0.1:9954 [SERVER_LOG=/path/server.log] node scripts/consult-truth-check.mjs
 * A seeded synthetic server with RATE_LIMIT=off. The H1 section waits ~2.5
 * minutes of real time (the shortest timings a director can set are 1 and 2
 * minutes). Prints pass=N fail=M; exits non-zero on failure.
 */
import fs from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:9954";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const SHOTS = process.env.SHOT_DIR || "";
const RUN = Date.now().toString(36).slice(-4).toUpperCase().replace(/[^A-Z]/g, "Q");
const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  ↳ " + String(note).slice(0, 320) : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 10000, every = 250) { const t = Date.now(); let v; while (Date.now() - t < ms) { v = await fn(); if (v) return v; await sleep(every); } return v; }

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const pageErrors = [];
const SECRET_REASON = "Zebra-" + RUN + " troponin rising";
const SECRET_CALLBACK = "555-01" + String(Date.now()).slice(-2);

async function open(username, { phone = false, org = "ISPN" } = {}) {
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
    : { viewport: { width: 1360, height: 900 } });
  const page = await ctx.newPage();
  const frames = [];
  const apiLog = [];
  page.on("pageerror", (e) => pageErrors.push(username + ": " + String((e && e.message) || e)));
  page.on("dialog", (d) => d.accept(d.type() === "prompt" ? "" : undefined));
  page.on("websocket", (ws) => ws.on("framereceived", (f) => { try { const j = JSON.parse(f.payload); if (j && j.type) frames.push(j); } catch { /* not json */ } }));
  page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/") && r.method() !== "GET") apiLog.push({ m: r.method(), p: u.pathname, body: r.postData() || "" }); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill(org);
  await inputs[1].fill(username);
  await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role); }, null, { timeout: 30000 });
  // Every toast this page ever shows (they last ~3s — the check must not miss one).
  await page.evaluate(() => {
    window.__toasts = [];
    let last = null;
    setInterval(() => { const t = window.DT.getState().__toast; if (t && t !== last) { last = t; window.__toasts.push((t.title || "") + " — " + (t.msg || "")); } if (!t) last = null; }, 100);
  });
  await sleep(1800);
  const api = (method, path, body) => page.evaluate(([m, p, b]) => fetch(p, { method: m, credentials: "include", headers: b ? { "Content-Type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })), [method, path, body]);
  const u = {
    ctx, page, frames, apiLog, api, username, id: null,
    toasts: () => page.evaluate(() => window.__toasts.slice()),
    toastSince: (n, re) => waitFor(async () => (await page.evaluate(() => window.__toasts.slice())).slice(n).find((t) => re.test(t)) || null, 12000),
    toastCount: () => page.evaluate(() => window.__toasts.length),
    framesOf: (type) => frames.filter((f) => f.type === type),
    nav: async (id, settle = 1000) => { await page.evaluate((n) => window.DT.actions.setNav(n), id); await sleep(settle); },
    state: (fn) => page.evaluate(fn),
    shot: async (name) => { if (SHOTS) await page.screenshot({ path: SHOTS + "/" + name + ".png", fullPage: false }).catch(() => {}); },
  };
  return u;
}

console.log("== consult truth check against " + BASE + " (run " + RUN + ")");
const ER = await open("er.doc");
const DIR = await open("director");
const PATEL = await open("patel", { phone: true });   // Neurology on-call (seed)
const LOPEZ = await open("lopez", { phone: true });   // GI on-call (seed)
const LIU = await open("liu");                        // Cardiology on-call (seed), backup: kazanchyan
const CHEN = await open("chen", { phone: true });     // Nephrology on-call (seed)
const NURSE = await open("nurse", { phone: true });

const users = (await DIR.api("GET", "/api/care-team/candidates")).json || [];
const acct = (await DIR.api("GET", "/api/accounts")).json;
const accounts = Array.isArray(acct) ? acct : (acct && (acct.accounts || acct.users)) || [];
const idOf = (username) => { const a = accounts.find((x) => x.username === username); return a ? a.id : null; };
const nameOf = (id) => { const a = accounts.find((x) => x.id === id); return a ? (a.name || a.displayName) : null; };
for (const [u, name] of [[ER, "er.doc"], [DIR, "director"], [PATEL, "patel"], [LOPEZ, "lopez"], [LIU, "liu"], [CHEN, "chen"], [NURSE, "nurse"]]) if (!u.id) u.id = idOf(name);
rec("setup: seven users signed in, ids known", [ER, DIR, PATEL, LOPEZ, LIU, CHEN, NURSE].every((u) => typeof u.id === "number"), "accounts=" + accounts.length + " candidates=" + users.length);

const catalog = async (who = ER) => (await who.api("GET", "/api/org/consult-services")).json;
const svc = async (name, who = ER) => (await catalog(who)).services.find((s) => s.name === name);
const newPatient = async (initials, extra = {}) => (await ER.api("POST", "/api/patients", { initials, roomNumber: "ER-" + RUN, issueSummary: "Synthetic check " + RUN, ...extra })).json;
const consultsOf = async (pid) => (await ER.api("GET", `/api/patients/${pid}/consults`)).json;
const boardRow = async (who, pid) => ((await who.api("GET", "/api/patient-board")).json || []).find((r) => r.patient.id === pid);

// ── seed: the demo hospital ships with consult services whose on-call have accounts
{
  const c = await catalog();
  const names = c.services.map((s) => s.name);
  rec("seed: the demo hospital has Cardiology, GI, Neurology and Nephrology", ["Cardiology", "GI", "Neurology", "Nephrology"].every((n) => names.includes(n)), names.join(", "));
  rec("seed: every seeded service has an on-call with an account (the server says 'covered')", ["Cardiology", "GI", "Neurology", "Nephrology"].every((n) => { const s = c.services.find((x) => x.name === n); return s && s.live && s.live.state === "covered" && s.live.alert; }), JSON.stringify(c.services.map((s) => [s.name, s.live && s.live.state])));
}
// A re-run starts from the seeded on-call (an earlier run may have stopped midway).
await DIR.api("PATCH", "/api/org/consult-services/cs_demo_gi", { onCall: { name: nameOf(LOPEZ.id), userId: LOPEZ.id } });
await DIR.api("PATCH", "/api/org/config", { consultRealertMin: 5, consultEscalateMin: 10 });
await sleep(1200);
const GI = await svc("GI"), NEURO = await svc("Neurology"), CARD = await svc("Cardiology"), NEPH = await svc("Nephrology");

// ── H2: the server resolves the on-call; schedule edits reach an open ER screen
{
  await ER.nav("dashboard");
  // Tick GI in the ER intake (the panel shows who would be alerted).
  await ER.page.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => (x.textContent || "").trim() === "GI"); if (b) { b.scrollIntoView({ block: "center" }); b.click(); } });
  const panel = () => ER.page.evaluate(() => { const p = document.querySelector('[data-consult-panel="GI"] [data-consult-oncall]'); return p ? p.textContent : null; });
  const before = await waitFor(panel, 5000);
  rec("H2: the ER intake names the server's on-call for GI", !!before && before.includes(nameOf(LOPEZ.id)), before);
  await ER.shot("h2-er-panel-before");
  // The director changes who is on call. The ER screen is NOT reloaded.
  const ch = await DIR.api("PATCH", "/api/org/consult-services/" + GI.id, { onCall: { name: nameOf(PATEL.id), userId: PATEL.id } });
  rec("H2: director changes GI's on-call (200)", ch.status === 200, "status=" + ch.status);
  const after = await waitFor(async () => { const t = await panel(); return t && t.includes(nameOf(PATEL.id)) ? t : null; }, 8000);
  rec("H2: the open ER screen follows the change live (no reload)", !!after, String(after || (await panel())));
  rec("H2: the catalog change was broadcast (CONSULT_SERVICES_UPDATED frame on the ER socket)", ER.framesOf("CONSULT_SERVICES_UPDATED").length > 0);
  // Put the ER's local copy back to the STALE on-call, then send: the server must still alert the real one.
  await ER.page.evaluate(([lopezName]) => window.DT.set((s) => { s.consultServices = (s.consultServices || []).map((x) => x.name === "GI" ? Object.assign({}, x, { onCall: { name: lopezName }, live: { state: "covered", name: lopezName, alert: { userId: -1, name: lopezName } } }) : x); return s; }), [nameOf(LOPEZ.id)]);
  const p = await newPatient("HA");
  const n0 = ER.apiLog.length, tP = await PATEL.toastCount(), fL = LOPEZ.framesOf("CONSULT_REQUESTED").length;
  const out = await ER.page.evaluate((pid) => window.DT.actions.requestConsult(pid, "GI", { urgency: "urgent" }), p.id);
  const sentBody = (ER.apiLog.slice(n0).find((r) => /\/consults$/.test(r.p)) || {}).body || "";
  rec("H2: the browser sends the service id, not a consultant", /"serviceId"/.test(sentBody) && !/consultants|consultantUserId/.test(sentBody), sentBody);
  const rows = await consultsOf(p.id);
  rec("H2: the server alerted whoever is on call NOW (not the browser's stale copy)", rows.length === 1 && rows[0].consultantUserId === PATEL.id && rows[0].delivery === "alerted", JSON.stringify(rows.map((r) => [r.consultantUserId, r.delivery])));
  rec("H2: the confirmation names who was actually alerted", !!out && out.alerted.join(",").includes(nameOf(PATEL.id)), JSON.stringify(out));
  rec("H2: the on-call consultant is alerted (toast), the previous one is not", !!(await PATEL.toastSince(tP, /consult request/i)) && LOPEZ.framesOf("CONSULT_REQUESTED").length === fL);
  globalThis.H2 = { pid: p.id, consultId: rows[0] && rows[0].id };
}

// ── consultant's view: requested-by, urgency, waiting time; lasting badge on every screen
{
  await PATEL.nav("dashboard", 1500);
  const row = await waitFor(() => PATEL.page.evaluate((id) => { const r = document.querySelector('[data-my-consult="' + id + '"]'); return r ? r.innerText : null; }, H2.consultId), 8000);
  rec("consultant sees requested-by, urgency and waiting time", !!row && row.includes(nameOf(ER.id)) && /URGENT/.test(row) && /waiting/.test(row), row);
  await PATEL.shot("consultant-phone-request");
  await PATEL.nav("messages", 1200);
  const badge = await PATEL.page.evaluate(() => { const b = document.querySelector("[data-consult-badge]"); return b ? { text: b.textContent, waiting: b.getAttribute("data-consult-badge-waiting"), box: b.getBoundingClientRect().toJSON() } : null; });
  rec("consultant has a lasting badge on another screen while a consult awaits them", !!badge && Number(badge.waiting) >= 1 && badge.box.width > 0 && badge.box.right <= 391, JSON.stringify(badge));
  await PATEL.shot("consultant-phone-badge");
  await PATEL.nav("dashboard", 1200);
}

// ── H3: acknowledge → accept; the requester is told each time, with a lasting marker
{
  const t0 = await ER.toastCount();
  const clicked = await PATEL.page.evaluate((id) => { const r = document.querySelector('[data-my-consult="' + id + '"]'); const b = r && [...r.querySelectorAll("button")].find((x) => /Acknowledge/.test(x.textContent)); if (!b) return false; b.click(); return true; }, H2.consultId);
  rec("H3: the consultant has a third answer, 'Acknowledge', distinct from Accept", clicked);
  const told = await ER.toastSince(t0, /acknowledged your GI consult/);
  rec("H3: the requester gets a named toast on acknowledge", !!told && told.includes(nameOf(PATEL.id)), told || (await ER.toasts()).slice(t0).join(" || "));
  rec("H3: …from a frame addressed to them (CONSULT_ANSWERED), which a bystander does not get", ER.framesOf("CONSULT_ANSWERED").some((f) => f.consultId === H2.consultId && f.status === "acknowledged") && NURSE.framesOf("CONSULT_ANSWERED").length === 0 && CHEN.framesOf("CONSULT_ANSWERED").length === 0);
  await sleep(4000); // the toast is gone by now
  await ER.nav("dashboard", 800);
  const marker = await ER.page.evaluate((id) => { const r = document.querySelector('[data-sent-consult="' + id + '"]'); return r ? { notice: r.getAttribute("data-sent-consult-notice"), text: r.innerText } : null; }, H2.consultId);
  rec("H3: a lasting marker stays on the requester's screen after the toast is gone", !!marker && marker.notice === "acknowledged" && /Acknowledged/.test(marker.text), JSON.stringify(marker));
  await ER.shot("h3-er-lasting-marker");
  await ER.page.reload({ waitUntil: "networkidle" }); await sleep(2500);
  await ER.page.evaluate(() => { window.__toasts = window.__toasts || []; let last = null; setInterval(() => { const t = window.DT.getState().__toast; if (t && t !== last) { last = t; window.__toasts.push((t.title || "") + " — " + (t.msg || "")); } if (!t) last = null; }, 100); });
  const afterReload = await ER.page.evaluate((id) => { const r = document.querySelector('[data-sent-consult="' + id + '"]'); return r ? r.getAttribute("data-sent-consult-notice") : null; }, H2.consultId);
  rec("H3: the marker survives a reload (it is the server's, not the browser's)", afterReload === "acknowledged", String(afterReload));
  const t1 = await ER.toastCount();
  await PATEL.page.evaluate((id) => window.DT.actions.respondConsult(id, "accepted"), H2.consultId);
  const acc = await ER.toastSince(t1, /accepted your GI consult/);
  rec("H3: the requester gets a named toast on accept", !!acc, acc || (await ER.toasts()).slice(t1).join(" || "));
  const sent = ((await ER.api("GET", "/api/consults/sent")).json.consults || []).find((c) => c.id === H2.consultId);
  rec("H3: the requester's row shows time-to-answer once answered", !!sent && sent.notice === "accepted" && !!sent.acknowledgedAt && !!sent.respondedAt, JSON.stringify(sent && [sent.notice, sent.acknowledgedAt, sent.respondedAt]));
  const row = await boardRow(NURSE, H2.pid);
  rec("board data carries requested-by and the answer times", !!row && row.consultDetails[0].requestedBy === nameOf(ER.id) && !!row.consultDetails[0].respondedAt, JSON.stringify(row && row.consultDetails[0]));
  // Seen → the marker clears on the server.
  await ER.page.evaluate((id) => window.DT.actions.markConsultSeen(id), H2.consultId); await sleep(900);
  rec("H3: 'Seen' clears the marker on the server", !((await ER.api("GET", "/api/consults/sent")).json.consults || []).some((c) => c.id === H2.consultId));

  // Decline with a short reason, shown to the requester.
  const p = await newPatient("HB");
  const made = await ER.api("POST", `/api/patients/${p.id}/consults`, { serviceId: NEURO.id });
  const cid = made.json[0].id;
  rec("H2: Neurology went to its seeded on-call", made.status === 201 && made.json[0].consultantUserId === PATEL.id);
  const t2 = await ER.toastCount();
  await PATEL.page.evaluate((id) => window.DT.actions.respondConsult(id, "declined", "In theatre until 15:00"), cid);
  const dec = await ER.toastSince(t2, /declined your Neurology consult/);
  rec("H3: the requester gets a named toast on decline, with the reason", !!dec && /In theatre until 15:00/.test(dec), dec || (await ER.toasts()).slice(t2).join(" || "));
  const br = await boardRow(DIR, p.id);
  rec("the decline reason is on the board for the requester", !!br && br.consultDetails[0].status === "declined" && br.consultDetails[0].declineReason === "In theatre until 15:00");
  // M3: a declined consultant can be asked again; a duplicate is a 409, never 201 [].
  const again = await ER.api("POST", `/api/patients/${p.id}/consults`, { serviceId: NEURO.id });
  rec("M3: a declined service can be asked again (201 with a new row)", again.status === 201 && again.json.length === 1 && again.json[0].status === "requested", "status=" + again.status);
  const dup = await ER.api("POST", `/api/patients/${p.id}/consults`, { serviceId: NEURO.id });
  rec("M3: a duplicate says so (409 already_requested) — never 201 with an empty list", dup.status === 409 && dup.json.error === "already_requested", dup.status + " " + JSON.stringify(dup.json));
  globalThis.M = { pid: p.id, consultId: again.json[0].id };

  // H3 for admissions: the ER physician who sent it is told when it is accepted.
  const hosps = (await DIR.api("GET", "/api/hospitalists")).json || [];
  const chenH = hosps.find((h) => h.userId === CHEN.id);
  const pa = await newPatient("HC");
  const asg = await ER.api("POST", "/api/assignments", { patientId: pa.id, mode: "manual", hospitalistId: chenH.id });
  const t3 = await ER.toastCount();
  const ok = await CHEN.api("PATCH", `/api/assignments/${asg.json.id}/accept`);
  const admToast = await ER.toastSince(t3, /accepted your admission/);
  rec("H3: the ER physician is told, by name, when their admission is accepted", asg.status === 201 && ok.status === 200 && !!admToast && admToast.includes(nameOf(CHEN.id)) && ER.framesOf("ADMISSION_ANSWERED").some((f) => f.assignmentId === asg.json.id && f.status === "accepted"), admToast || "asg=" + asg.status + " accept=" + ok.status);
}

// ── M1 / M2: cancel and re-point
{
  const by = await CHEN.api("DELETE", "/api/consults/" + M.consultId);
  rec("M1: a bystander cannot cancel someone else's consult (403)", by.status === 403 && by.json.error === "not_your_consult", by.status + " " + JSON.stringify(by.json));
  const own = await PATEL.api("DELETE", "/api/consults/" + M.consultId);
  rec("M1: the addressed consultant declines instead of cancelling (403 decline_instead)", own.status === 403 && own.json.error === "decline_instead");
  // M2: re-point to Dr. Archer: he is alerted, Dr. Grant is told, the stored name follows.
  const fP = PATEL.framesOf("CONSULT_CLOSED").length, tL = await LOPEZ.toastCount(), tP = await PATEL.toastCount();
  const rp = await ER.api("PATCH", "/api/consults/" + M.consultId, { consultantUserId: LOPEZ.id });
  rec("M2: re-pointing updates the stored name", rp.status === 200 && rp.json.consultantUserId === LOPEZ.id && rp.json.consultantName === nameOf(LOPEZ.id), JSON.stringify(rp.json && [rp.json.consultantUserId, rp.json.consultantName]));
  rec("M2: the new consultant is alerted", !!(await LOPEZ.toastSince(tL, /consult request/i)));
  rec("M2: the previous consultant is told it went elsewhere", !!(await PATEL.toastSince(tP, /sent to someone else/i)) && PATEL.framesOf("CONSULT_CLOSED").length > fP);
  // M1: the requester cancels; the consultant is told.
  const tL2 = await LOPEZ.toastCount();
  const del = await ER.page.evaluate((id) => window.DT.actions.removeConsult(id), M.consultId);
  rec("M1: the requester cancels their own consult", del === true);
  rec("M1: the consultant is told it was withdrawn", !!(await LOPEZ.toastSince(tL2, /withdrawn/i)));
}

// ── urgency / reason / callback, and no PHI in any frame
{
  const p = await newPatient("HD");
  await ER.page.evaluate(([pid, reason, cb]) => window.DT.actions.requestConsult(pid, "Neurology", { urgency: "stat", reason, callbackNumber: cb }), [p.id, SECRET_REASON, SECRET_CALLBACK]);
  await PATEL.nav("dashboard", 1500);
  const txt = await waitFor(() => PATEL.page.evaluate((reason) => { const el = [...document.querySelectorAll("[data-my-consult]")].find((r) => r.innerText.includes(reason)); return el ? { text: el.innerText, tel: (el.querySelector("[data-my-consult-callback]") || {}).href || "" } : null; }, SECRET_REASON), 8000);
  rec("the consultant sees STAT, the reason and a tap-to-call callback number", !!txt && /STAT/.test(txt.text) && txt.text.includes(SECRET_CALLBACK) && /^tel:/.test(txt.tel), JSON.stringify(txt));
  await PATEL.shot("consultant-phone-stat-reason");
  const everyFrame = JSON.stringify([ER, DIR, PATEL, LOPEZ, LIU, CHEN, NURSE].flatMap((u) => u.frames.filter((f) => /^CONSULT|^ADMISSION_ANSWERED/.test(f.type))));
  rec("no PHI in any consult frame (reason, callback, complaint, initials)", !everyFrame.includes("Zebra") && !everyFrame.includes(SECRET_CALLBACK) && !everyFrame.includes("Synthetic check") && !/"initials"|"issueSummary"|"roomNumber"/.test(everyFrame), everyFrame.slice(0, 200));
  globalThis.STAT = { pid: p.id };
}

// ── H4: nobody alerted is never "Pending"
{
  const made = await DIR.api("POST", "/api/org/consult-services", { name: "Toxicology " + RUN });
  const sid = made.json.service.id;
  await DIR.api("PATCH", "/api/org/consult-services/" + sid, { phone: "555-0177" });
  const p = await newPatient("HE");
  await sleep(1200); // the ER's catalog follows the broadcast
  const t0 = await ER.toastCount();
  await ER.page.evaluate(([pid, name]) => window.DT.actions.requestConsult(pid, name), [p.id, "Toxicology " + RUN]);
  const toast = await ER.toastSince(t0, /NOT delivered — nobody alerted/);
  rec("H4: the requester is told at once that nobody was alerted, with the number to call", !!toast && /555-0177/.test(toast), toast || (await ER.toasts()).slice(t0).join(" || "));
  const rows = await consultsOf(p.id);
  rec("H4: the server stores an explicit state (delivery: not_alerted), with no chase scheduled", rows.length === 1 && rows[0].delivery === "not_alerted" && rows[0].consultantUserId == null && rows[0].realertAt == null);
  for (const [who, label] of [[NURSE, "nurse (phone)"], [DIR, "director"], [ER, "ER physician"]]) {
    await who.nav("board", 1800);
    const pill = await waitFor(() => who.page.evaluate(() => {
      const na = document.querySelector('[data-consult-status="not_alerted"]');
      const pend = document.querySelector('[data-consult-status="requested"]');
      return na ? { text: na.textContent, bg: getComputedStyle(na).backgroundColor, pendBg: pend ? getComputedStyle(pend).backgroundColor : null, right: na.getBoundingClientRect().right, vw: window.innerWidth } : null;
    }), 8000);
    rec(`H4: ${label}'s board shows "Not alerted — call the service" with the phone, not "Pending"`, !!pill && /Not alerted — call the service/.test(pill.text) && /555-0177/.test(pill.text) && !/Pending/.test(pill.text), JSON.stringify(pill));
    rec(`H4: ${label}: the marker is coloured differently from a pending consult`, !!pill && pill.bg !== pill.pendBg && pill.right <= pill.vw + 0.5, pill ? pill.bg + " vs " + pill.pendBg : "");
    if (who === NURSE) await NURSE.shot("h4-nurse-board-not-alerted");
  }
  // M8: a nurse is offered no "+ Consult" (the server refuses the role); the ER physician is.
  const nurseHas = await NURSE.page.evaluate(() => [...document.querySelectorAll("main button")].some((b) => /^\s*Consult\s*$/.test(b.textContent)));
  const erHas = await ER.page.evaluate(() => [...document.querySelectorAll("main button")].some((b) => /^\s*Consult\s*$/.test(b.textContent)));
  const refused = await NURSE.api("POST", `/api/patients/${p.id}/consults`, { specialty: "GI" });
  rec("M8: '+ Consult' is hidden from the nurse (and the server refuses the role: 403); the ER physician has it", !nurseHas && erHas && refused.status === 403, "nurse=" + nurseHas + " er=" + erHas + " status=" + refused.status);
  globalThis.TOX = { sid };
}

// ── M7: a service's on-call must be an active account of this organization
{
  const bad = await DIR.api("PATCH", "/api/org/consult-services/" + TOX.sid, { onCall: { name: "Nobody", userId: 99999999 } });
  rec("M7: pinning an unknown account as on-call is refused (400 unknown_user)", bad.status === 400 && bad.json.error === "unknown_user", bad.status + " " + JSON.stringify(bad.json));
}

// ── M6: off shift with a cover
{
  const hosps = (await DIR.api("GET", "/api/hospitalists")).json || [];
  const lopezH = hosps.find((h) => h.userId === LOPEZ.id);
  await DIR.api("PATCH", "/api/org/consult-services/" + GI.id, { onCall: { name: nameOf(LOPEZ.id), userId: LOPEZ.id } });
  const cov = await LOPEZ.api("PATCH", "/api/settings/me", { key: "coveringUserId", value: LIU.id });
  const off = await DIR.api("PATCH", `/api/hospitalists/${lopezH.id}/working-status`, { working: false });
  const live = (await svc("GI")).live;
  rec("M6: with the on-call off shift, the server says the cover is who gets it", cov.status === 200 && off.status === 200 && !!live.alert && live.alert.userId === LIU.id && live.alert.coveringFor === nameOf(LOPEZ.id), "cov=" + cov.status + " off=" + off.status + " " + JSON.stringify(live));
  await ER.page.evaluate(() => window.DT.actions.loadConsultServices()); await ER.nav("dashboard", 1200);
  await ER.page.evaluate(() => { if (!document.querySelector('[data-consult-panel="GI"]')) { const b = [...document.querySelectorAll("button")].find((x) => (x.textContent || "").trim() === "GI"); if (b) b.click(); } });
  const line = await waitFor(() => ER.page.evaluate(() => { const p = document.querySelector('[data-consult-panel="GI"] [data-consult-oncall]'); return p && /covering for/.test(p.textContent) ? p.textContent : null; }), 6000);
  rec("M6: the ER panel says who will really be alerted (the cover)", !!line && line.includes(nameOf(LIU.id)) && line.includes(nameOf(LOPEZ.id)), String(line));
  const p = await newPatient("HF");
  const t0 = await LIU.toastCount(), fL = LOPEZ.framesOf("CONSULT_REQUESTED").length;
  const made = await ER.api("POST", `/api/patients/${p.id}/consults`, { serviceId: GI.id });
  rec("M6: the consult goes to the cover and the response says so", made.status === 201 && made.json[0].consultantUserId === LIU.id && made.json[0].coverForName === nameOf(LOPEZ.id), JSON.stringify(made.json && made.json[0] && [made.json[0].consultantUserId, made.json[0].coverForName]));
  rec("M6: the cover is alerted, the off-shift doctor is not", !!(await LIU.toastSince(t0, /consult request/i)) && LOPEZ.framesOf("CONSULT_REQUESTED").length === fL);
  const row = await boardRow(NURSE, p.id);
  rec("M6: the board data carries 'covered by'", !!row && row.consultDetails[0].coverFor === nameOf(LOPEZ.id) && row.consultDetails[0].name === nameOf(LIU.id));
  // restore
  await LOPEZ.api("PATCH", "/api/settings/me", { key: "coveringUserId", value: null });
  await DIR.api("PATCH", `/api/hospitalists/${lopezH.id}/working-status`, { working: true });
  await LIU.api("DELETE", "/api/consults/" + made.json[0].id);
  await ER.api("DELETE", "/api/consults/" + made.json[0].id);
}

// ── M9: a consult WITHOUT an admission, from the ER intake
{
  await ER.page.reload({ waitUntil: "networkidle" }); await sleep(2500);
  await ER.page.evaluate(() => { window.__toasts = []; let last = null; setInterval(() => { const t = window.DT.getState().__toast; if (t && t !== last) { last = t; window.__toasts.push((t.title || "") + " — " + (t.msg || "")); } if (!t) last = null; }, 100); });
  await ER.nav("dashboard", 1200);
  const tab = await ER.page.evaluate(() => { const b = document.querySelector("[data-mode-consult-only]"); if (!b) return false; b.scrollIntoView({ block: "center" }); b.click(); return true; });
  await ER.page.locator('input[placeholder="e.g. JS"]').first().fill("CO");
  await ER.page.locator('input[placeholder^="e.g. 412"]').first().fill("ER-" + RUN + "-9");
  await ER.page.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => (x.textContent || "").trim() === "Neurology"); if (b) { b.scrollIntoView({ block: "center" }); b.click(); } });
  await sleep(500);
  await ER.shot("m9-er-consult-only");
  const n0 = ER.apiLog.length, t0 = await ER.toastCount();
  const sent = await ER.page.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => /^Send 1 consult — no admission$/.test((x.textContent || "").trim())); if (!b || b.disabled) return false; b.click(); return true; });
  const toast = await ER.toastSince(t0, /Consult sent — no admission requested/);
  const calls = ER.apiLog.slice(n0);
  rec("M9: the ER intake has a 'Consult only' mode and sends it", tab && sent && !!toast, "tab=" + tab + " sent=" + sent + " " + (toast || (await ER.toasts()).slice(t0).join(" || ")));
  rec("M9: a patient and a consult are created — and NO admission request", calls.some((r) => r.p === "/api/patients" && /"consultOnly":true/.test(r.body)) && calls.some((r) => /\/consults$/.test(r.p)) && !calls.some((r) => r.p === "/api/assignments"), calls.map((r) => r.m + " " + r.p).join(", "));
  const all = (await DIR.api("GET", "/api/patient-board")).json || [];
  const row = all.find((r) => r.patient.room === "ER-" + RUN + "-9");
  rec("M9: the board shows the patient as 'consult only', not as waiting for a hospitalist", !!row && row.status === "consult_only" && row.assignmentId == null && row.consultDetails.length === 1 && row.consultDetails[0].delivery === "alerted", JSON.stringify(row && [row.status, row.assignmentId]));
  await DIR.nav("board", 1800);
  rec("M9: …and says so on screen", await DIR.page.evaluate(() => !!document.querySelector("[data-consult-only]")));
}

// ── H5: a deactivated doctor holds nothing
{
  const gopalId = idOf("gopal");
  const made = await DIR.api("POST", "/api/org/consult-services", { name: "Endocrine " + RUN });
  const sid = made.json.service.id;
  await DIR.api("PATCH", "/api/org/consult-services/" + sid, { onCall: { name: nameOf(gopalId), userId: gopalId }, phone: "555-0188" });
  const p = await newPatient("HG");
  const c = (await ER.api("POST", `/api/patients/${p.id}/consults`, { serviceId: sid })).json[0];
  rec("H5 setup: the consult is waiting on the on-call", c.consultantUserId === gopalId && c.delivery === "alerted");
  await ER.page.evaluate(() => window.DT.actions.loadConsultServices());
  const t0 = await ER.toastCount(), f0 = ER.framesOf("CONSULT_SERVICES_UPDATED").length;
  const de = await DIR.api("POST", `/api/accounts/${gopalId}/deactivate`);
  rec("H5: the director deactivates the on-call doctor", de.status === 200, "status=" + de.status);
  const told = await ER.toastSince(t0, /nobody is alerted now/);
  rec("H5: the requester is told their open consult has nobody to answer it", !!told && /555-0188/.test(told), told || (await ER.toasts()).slice(t0).join(" || "));
  const after = (await consultsOf(p.id)).find((x) => x.id === c.id);
  rec("H5: the open consult is released (no consultant, not alerted)", !!after && after.consultantUserId == null && after.delivery === "not_alerted" && after.requesterNotice === "released", JSON.stringify(after && [after.consultantUserId, after.delivery, after.requesterNotice]));
  const live = (await svc("Endocrine " + RUN)).live;
  rec("H5: the service reads uncovered (server, at read time)", live.state === "inactive" && live.alert == null, JSON.stringify(live));
  const ercopy = await waitFor(() => ER.page.evaluate((name) => { const s = (window.DT.getState().consultServices || []).find((x) => x.name === name); return s && s.live && s.live.state === "inactive" ? true : null; }, "Endocrine " + RUN), 8000);
  rec("H5: the open ER screen learns it without a reload", !!ercopy && ER.framesOf("CONSULT_SERVICES_UPDATED").length > f0);
  const oc = ((await ER.api("GET", "/api/oncall/board")).json.rows || []).find((r) => r.kind === "consult_service" && r.service === "Endocrine " + RUN);
  rec("H5: the on-call board shows the service uncovered and not messageable", !!oc && oc.uncovered === true && oc.holderUserId == null && oc.messageable === false, JSON.stringify(oc && [oc.uncovered, oc.holderUserId, oc.messageable]));
  // A new admission + consult to that service through the real intake: the toast must not be "Assignment sent to…".
  await ER.nav("dashboard", 1000);
  await ER.page.evaluate(() => { const tabs = [...document.querySelectorAll("button")].find((x) => /Quick \(round/.test(x.textContent || "")); if (tabs) tabs.click(); });
  await ER.page.locator('input[placeholder="e.g. JS"]').first().fill("HH");
  await ER.page.locator('input[placeholder^="e.g. 412"]').first().fill("ER-" + RUN + "-8");
  await ER.page.evaluate((name) => { const b = [...document.querySelectorAll("button")].find((x) => (x.textContent || "").trim() === name); if (b) { b.scrollIntoView({ block: "center" }); b.click(); } }, "Endocrine " + RUN);
  const panel = await waitFor(() => ER.page.evaluate((name) => { const p = document.querySelector('[data-consult-panel="' + name + '"]'); return p ? { covered: p.getAttribute("data-consult-covered"), text: p.innerText } : null; }, "Endocrine " + RUN), 5000);
  rec("H5: the ER intake says, before sending, that nobody will be alerted", !!panel && panel.covered === "no" && /deactivated/.test(panel.text) && /nobody will be alerted/i.test(panel.text) && /555-0188/.test(panel.text), JSON.stringify(panel));
  await ER.shot("h5-er-panel-uncovered");
  const t1 = await ER.toastCount();
  const sent = await ER.page.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => /^Send assignment \+ 1 consult$/.test((x.textContent || "").trim())); if (!b || b.disabled) return false; b.click(); return true; });
  const final = await ER.toastSince(t1, /NOT delivered/);
  const titles = (await ER.toasts()).slice(t1);
  rec("H5: a failed consult is headlined 'Consult NOT delivered', never 'Assignment sent to…'", sent && !!final && /^Consult NOT delivered/.test(final) && !titles.some((t) => /^Assignment sent to/.test(t)), titles.join(" || "));
  rec("L2: the admission toast no longer claims 'push, SMS fallback'", !titles.some((t) => /SMS fallback/.test(t)), titles.join(" || "));
  await DIR.api("POST", `/api/accounts/${gopalId}/reactivate`);
}

// ── H1: an unanswered consult is chased (real sweep, real time)
{
  await DIR.nav("dashboard", 1500);
  const fields = await DIR.page.evaluate(() => { const el = document.querySelector("[data-consult-timings]"); return el ? el.innerText : null; });
  rec("H1: the director's settings show the unanswered-consult timings next to the admission timeout", !!fields && /re-alert after/i.test(fields) && /escalate after/i.test(fields), String(fields).replace(/\s+/g, " ").slice(0, 200));
  const before = (await DIR.api("GET", "/api/org/config")).json;
  rec("H1: defaults are re-alert 5 min, escalate 10 min", before.consultRealertMin === 5 && before.consultEscalateMin === 10, before.consultRealertMin + "/" + before.consultEscalateMin);
  const nope = await ER.api("PATCH", "/api/org/config", { consultRealertMin: 1 });
  const set = await DIR.api("PATCH", "/api/org/config", { consultRealertMin: 1, consultEscalateMin: 2 });
  rec("H1: a director edits them (an ER physician cannot)", nope.status === 403 && set.status === 200 && set.json.consultRealertMin === 1 && set.json.consultEscalateMin === 2, nope.status + " / " + set.status);
  // Two consults nobody answers: Nephrology (on-call: Dr. Avery, signed in, silent) and Cardiology (on-call Dr. Dawson; backup Dr. Keller).
  const p1 = await newPatient("HJ"), p2 = await newPatient("HK");
  const c1 = (await ER.api("POST", `/api/patients/${p1.id}/consults`, { serviceId: NEPH.id, reason: SECRET_REASON })).json[0];
  const c2 = (await ER.api("POST", `/api/patients/${p2.id}/consults`, { serviceId: CARD.id })).json[0];
  rec("H1 setup: both consults are waiting on their on-call", c1.consultantUserId === CHEN.id && c2.consultantUserId === LIU.id && !!c1.realertAt && !!c1.escalateAt);
  const tC = await CHEN.toastCount(), tE = await ER.toastCount(), tD = await DIR.toastCount();
  console.log("      … waiting for the server's sweep (re-alert at 1 min, escalate at 2 min)");
  const re = await waitFor(() => CHEN.framesOf("CONSULT_REALERT").some((f) => f.consultId === c1.id), 100000, 1000);
  rec("H1: after the re-alert time the consultant is alerted again (frame + toast)", !!re && !!(await CHEN.toastSince(tC, /still waiting for you/)), "frames=" + CHEN.framesOf("CONSULT_REALERT").length);
  rec("H1: …and the requester is NOT yet told 'no answer'", !ER.framesOf("CONSULT_ANSWERED").some((f) => f.consultId === c1.id && f.status === "no_answer"));
  const esc = await waitFor(() => ER.framesOf("CONSULT_ANSWERED").some((f) => f.consultId === c1.id && f.status === "no_answer"), 100000, 1000);
  const noAns = await ER.toastSince(tE, /No answer from/);
  rec("H1: after the escalate time the requester is told 'No answer from Dr X — call or choose another'", !!esc && !!noAns && noAns.includes(nameOf(CHEN.id)) && /choose another/.test(noAns), noAns || (await ER.toasts()).slice(tE).join(" || "));
  rec("H1: the directors are alerted too", await waitFor(() => DIR.framesOf("CONSULT_ESCALATED").some((f) => f.consultId === c1.id), 8000) && !!(await DIR.toastSince(tD, /gone unanswered/)));
  const bk = await waitFor(async () => { const rows = await consultsOf(p2.id); return rows.find((r) => r.consultantUserId === idOf("kazanchyan")) || null; }, 30000, 1000);
  rec("H1: the service's backup is sent the request", !!bk && bk.delivery === "alerted" && bk.status === "requested" && bk.requestedByUserId === ER.id, JSON.stringify(bk && [bk.consultantUserId, bk.delivery]));
  const sent = (await ER.api("GET", "/api/consults/sent")).json.consults;
  const s1 = sent.find((c) => c.id === c1.id), s2 = sent.find((c) => c.id === c2.id);
  rec("H1: lasting markers on the requester's rows (no answer / sent to backup), with the times", !!s1 && s1.notice === "no_answer" && !!s1.realertedAt && !!s1.escalatedAt && !!s2 && s2.notice === "sent_to_backup", JSON.stringify([s1 && s1.notice, s2 && s2.notice]));
  await ER.nav("dashboard", 1500);
  await ER.shot("h1-er-no-answer-marker");
  await sleep(20000); // another sweep or two
  rec("H1: each step fires once (idempotent sweep)", CHEN.framesOf("CONSULT_REALERT").filter((f) => f.consultId === c1.id).length === 1 && ER.framesOf("CONSULT_ANSWERED").filter((f) => f.consultId === c1.id && f.status === "no_answer").length === 1 && DIR.framesOf("CONSULT_ESCALATED").filter((f) => f.consultId === c1.id).length === 1);
  const audit = (await DIR.api("GET", "/api/audit")).json;
  const auditText = JSON.stringify(audit);
  rec("H1: audited (consult.realert, consult.escalate) with no PHI in the details", /consult\.realert/.test(auditText) && /consult\.escalate/.test(auditText) && !auditText.includes("Zebra") && !auditText.includes(SECRET_CALLBACK));
  // An answer stops the chase: Dr. Avery acknowledges now → no further frames for a new consult.
  await DIR.api("PATCH", "/api/org/config", { consultRealertMin: 5, consultEscalateMin: 10 });
  rec("H1: timings restored to the defaults", (await DIR.api("GET", "/api/org/config")).json.consultEscalateMin === 10);
}

// ── nothing persisted, nothing logged
{
  const ls = await ER.page.evaluate(() => { let s = ""; for (let i = 0; i < localStorage.length; i++) s += localStorage.key(i) + "=" + localStorage.getItem(localStorage.key(i)) + "\n"; return s; });
  rec("no consult PHI in the requester's localStorage (reason, callback, sent list)", !ls.includes("Zebra") && !ls.includes(SECRET_CALLBACK) && !/sentConsults|myConsults/.test(ls));
  const lsP = await PATEL.page.evaluate(() => { let s = ""; for (let i = 0; i < localStorage.length; i++) s += localStorage.getItem(localStorage.key(i)); return s; });
  rec("no consult PHI in the consultant's localStorage", !lsP.includes("Zebra") && !lsP.includes(SECRET_CALLBACK));
  if (process.env.SERVER_LOG) {
    const log = fs.readFileSync(process.env.SERVER_LOG, "utf8");
    rec("no consult PHI in the server log (reason, callback, decline reason)", !log.includes("Zebra") && !log.includes(SECRET_CALLBACK) && !log.includes("In theatre"));
  }
  rec("zero page errors across all seven sessions", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}

await browser.close();
const pass = results.filter((r) => r[1]).length, fail = results.length - pass;
console.log(`\npass=${pass} fail=${fail}`);
if (fail) { console.log("FAILED:\n  " + results.filter((r) => !r[1]).map((r) => r[0]).join("\n  ")); process.exit(1); }
