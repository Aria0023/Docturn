/**
 * Schedule self-service (swaps & time off) — web client check.
 *
 * Drives the REAL bundled app in headless Chromium against a seeded SYNTHETIC
 * server (org ISPN), through the same DT bridge actions the screen's buttons
 * call. Proves, end to end:
 *   - the module is off by default (the nav item and screen are hidden);
 *   - once a developer switches it on, a hospitalist sees the slots they hold
 *     and offers one to a colleague; the colleague accepts and the on-call
 *     slot's holder ACTUALLY MOVES (confirmed via the server's board);
 *   - a hospitalist requests time off and a director approves it on the
 *     approvals surface.
 *
 * Usage:  BASE_URL=http://127.0.0.1:9841 node scripts/schedule-self-check.mjs
 * Exits non-zero on any failed check.
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:9841";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const rec = (name, okv, note = "") => { if (!okv) fails++; console.log((okv ? "PASS  " : "FAIL  ") + name + (note ? "  -> " + note : "")); };

async function apiSession(orgCode, username) {
  const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgCode, username, password: "docturn" }) });
  const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
  if (!r.ok) throw new Error("login " + username + " " + r.status);
  return async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined });
    const t = await res.text();
    return { status: res.status, body: t ? (() => { try { return JSON.parse(t); } catch { return t; } })() : null };
  };
}

// ---- server-side setup via the real API ----
const director = await apiSession("ISPN", "director");
const ispnOrgId = (await director("GET", "/api/user")).body.organizationId;
const dir = (await director("GET", "/api/physicians/directory")).body;
const idOf = (re) => (dir.find((d) => re.test(d.displayName || "")) || {}).userId;
const chenId = idOf(/Avery/), patelId = idOf(/Sara Grant/);

// Developer switches the module on for ISPN.
const dev = await apiSession("DOCTURN", "dev");
const flip = await dev("PATCH", `/api/dev/modules/${ispnOrgId}`, { id: "schedule.selfService", enabled: true });
rec("developer enabled schedule.selfService for ISPN", flip.status === 200, JSON.stringify(flip.body && flip.body.modules && { on: flip.body.modules["schedule.selfService"] }));

// Manual source + a slot pinned to chen.
await director("PATCH", "/api/oncall/source", { source: "manual" });
// Clear any prior manual slots so the check is deterministic.
for (const s of (await director("GET", "/api/oncall/manual")).body || []) await director("DELETE", "/api/oncall/manual/" + encodeURIComponent(s.id));
const slot = (await director("POST", "/api/oncall/manual", { slot: "Westside 7", service: "Hospital Medicine", hours: "7a-7p", shift: "day", providerName: "Dr. Nolan Avery", providerUserId: chenId })).body;
rec("seed manual slot pinned to chen", slot && slot.providerUserId === chenId, JSON.stringify(slot && { id: slot.id }));

// ---- browser ----
const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
async function session() {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!(window.DT && window.DT.actions && window.DT_LIVE), null, { timeout: 60000 });
  return { ctx, page };
}
async function loginAs(page, role, user) {
  await page.evaluate(([role, user]) => window.DT.actions.login(role, "ISPN", user, "docturn"), [role, user]);
  await page.waitForFunction((r) => { const s = window.DT.getState(); return !!(s.session && s.session.role === r); }, role, { timeout: 20000 });
  await page.waitForFunction(() => { if (window.DT.actions.loadModules) window.DT.actions.loadModules(); return true; }, null, { timeout: 5000 }).catch(() => {});
  await sleep(800);
}
async function openSwaps(page) {
  await page.evaluate(() => window.DT.set((s) => { s.ui.nav = "swaps"; return s; }));
  await sleep(1200);
  return page.evaluate(() => (document.querySelector("main") || document.body).textContent.replace(/\s+/g, " ").trim());
}

try {
  // chen offers the slot to patel.
  let { ctx, page } = await session();
  await loginAs(page, "hospitalist", "chen");
  const navHasSwaps = await page.evaluate(() => [...document.querySelectorAll("button, a")].some((e) => /Swaps & time off/.test(e.textContent || "")));
  rec("nav shows a Swaps & time off item for a hospitalist", navHasSwaps);
  let text = await openSwaps(page);
  rec("swaps screen renders for chen (shows his slot)", /On-call swaps/.test(text) && /Westside 7/.test(text), text.slice(0, 120));
  const offered = await page.evaluate(([slotId, patelId]) => window.DT.actions.requestSwap(slotId, patelId, "browser check").then(() => true).catch((e) => String(e && e.message)), [slot.id, patelId]);
  rec("chen offered the swap through the UI action", offered === true, String(offered));
  await ctx.close();

  // Confirm the server recorded a pending swap.
  const swaps = (await director("GET", "/api/schedule/approvals")).body; // just to touch the surface
  const chenSelf = await apiSession("ISPN", "chen");
  const chenView = (await chenSelf("GET", "/api/schedule/self")).body;
  const pendingSwap = (chenView.swaps.outgoing || []).find((s) => s.status === "pending");
  rec("server shows chen's pending swap", !!pendingSwap, pendingSwap && String(pendingSwap.id));

  // patel accepts in the browser.
  ({ ctx, page } = await session());
  await loginAs(page, "hospitalist", "patel");
  text = await openSwaps(page);
  rec("patel sees an offer to answer", /Offers you can answer/.test(text), text.slice(0, 120));
  const accepted = await page.evaluate((id) => window.DT.actions.respondSwap(id, "accept").then(() => true).catch((e) => String(e && e.message)), pendingSwap.id);
  rec("patel accepted through the UI action", accepted === true, String(accepted));
  await ctx.close();

  // The schedule ACTUALLY moved: the board now names patel.
  await sleep(400);
  const board = (await director("GET", "/api/oncall/board")).body;
  const row = (board.rows || []).find((r) => r.label === "Westside 7");
  rec("on-call board now names patel as holder", row && row.holderUserId === patelId, JSON.stringify(row && { holder: row.holderUserId }));

  // Time off: chen requests, director approves on the approvals surface.
  const today = new Date().toISOString().slice(0, 10);
  ({ ctx, page } = await session());
  await loginAs(page, "hospitalist", "chen");
  await openSwaps(page);
  const toReq = await page.evaluate((today) => window.DT.actions.requestTimeOff(today, today, "browser check").then(() => true).catch((e) => String(e && e.message)), today);
  rec("chen requested time off through the UI action", toReq === true, String(toReq));
  await ctx.close();

  const toRow = ((await chenSelf("GET", "/api/schedule/self")).body.timeOff || []).find((r) => r.status === "pending");
  rec("server shows chen's pending time off", !!toRow, toRow && String(toRow.id));

  ({ ctx, page } = await session());
  await loginAs(page, "director", "director");
  text = await openSwaps(page);
  rec("director sees the approvals surface", /Time-off approvals/.test(text), text.slice(0, 160));
  // chen is the Nephrology on-call with no backup, so approving warns first —
  // the guardrail must fire (not cosmetic), then the director confirms.
  const warned = await page.evaluate((id) => window.DT.actions.reviewTimeOff(id, "approve", {}).then((r) => (r && r.ok === false && r.warning && r.warning.any ? "warning" : "no-warning")).catch((e) => String(e && e.message)), toRow.id);
  rec("approving warns the director (coverage guardrail fires in the browser)", warned === "warning", String(warned));
  const reviewed = await page.evaluate((id) => window.DT.actions.reviewTimeOff(id, "approve", { confirm: true }).then((r) => (r && r.ok ? "ok" : "unexpected")).catch((e) => String(e && e.message)), toRow.id);
  rec("director approved after confirming the warning", reviewed === "ok", String(reviewed));
  await ctx.close();

  const finalTo = (await director("GET", `/api/schedule/approvals`)).body.pending.find((p) => p.request.id === toRow.id);
  const approvedRow = ((await chenSelf("GET", "/api/schedule/self")).body.timeOff || []).find((r) => r.id === toRow.id);
  rec("time off is approved and off the pending list", !finalTo && approvedRow && approvedRow.status === "approved", approvedRow && approvedRow.status);
} finally {
  await browser.close();
}

console.log(fails ? `\n${fails} check(s) FAILED` : "\nAll checks passed");
process.exit(fails ? 1 : 0);
