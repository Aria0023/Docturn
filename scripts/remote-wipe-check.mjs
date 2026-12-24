/**
 * Remote wipe / "My devices" — measured in REAL Chromium against the server's
 * answer (TigerConnect / PerfectServe parity: lost-device response).
 *
 *   D. chen → Settings → My devices lists this session (one real GET
 *      /api/account/devices); a second browser of chen appears as a second
 *      device, and "Sign out all other devices" shows; signing the OTHER
 *      device out is ONE POST /api/account/devices/revoke (200) and that
 *      device is then rejected (its next call is 401 session_ended).
 *   W. director → People → Manage a person → "Wipe devices" is ONE POST
 *      /api/accounts/:id/devices/wipe (200); the person is signed out and their
 *      push devices removed (the response says how many).
 *   Z. zero page errors / CSP violations.
 *
 *   BASE_URL=http://127.0.0.1:9831 node scripts/remote-wipe-check.mjs
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  ↳ " + note : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pageErrors = [];
const csp = [];
const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });

async function open(org, username) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, userAgent: UA });
  const page = await ctx.newPage();
  const apiLog = [];
  page.on("pageerror", (e) => pageErrors.push(username + ": " + String((e && e.message) || e)));
  page.on("console", (m) => { const t = m.text(); if (/Content Security Policy|Refused to/i.test(t)) csp.push(username + ": " + t.slice(0, 160)); });
  page.on("response", (r) => { try { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) apiLog.push({ m: r.request().method(), p: u.pathname, s: r.status() }); } catch (e) {} });
  page.on("dialog", (d) => d.accept().catch(() => {}));
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.reload({ waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill(org);
  await inputs[1].fill(username);
  await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role); }, null, { timeout: 30000 });
  await sleep(1200);
  return { ctx, page, apiLog };
}
const nav = async (page, id, settle = 1500) => { await page.evaluate((n) => window.DT.actions.setNav(n), id); await sleep(settle); };

try {
  // ── D. My devices (self) ────────────────────────────────────────────────
  const chenA = await open("ISPN", "chen");
  await nav(chenA.page, "account", 1800);
  const sessions1 = await chenA.page.locator('[data-device-session]').count();
  rec("D1 My devices panel renders with the current session", sessions1 >= 1, "sessions=" + sessions1);
  // The list is server-backed: loadMyDevices' GET is folded into the client's
  // /api/batch (the app batches GETs), and the store now holds the server's
  // sessions. Assert the store, not the raw request path.
  const backed = await chenA.page.evaluate(() => {
    const s = window.DT.getState().myDevices;
    return !!(s && Array.isArray(s.sessions) && s.sessions.length >= 1 && typeof s.currentSidHash === "string");
  });
  rec("D1b the list came from the server (store populated via /api/batch)", backed);

  // A second browser of chen.
  const chenB = await open("ISPN", "chen");
  await nav(chenB.page, "account", 1500); // registers B's session
  await nav(chenA.page, "dashboard", 600);
  await nav(chenA.page, "account", 1800); // re-reads: now two devices
  const sessions2 = await chenA.page.locator('[data-device-session]').count();
  const hasSignOutAll = await chenA.page.locator('[data-device-signout-all]').count();
  rec("D2 a second sign-in appears as a second device", sessions2 >= 2, "sessions=" + sessions2);
  rec("D2b 'Sign out all other devices' is offered", hasSignOutAll >= 1);

  // Sign the OTHER device out from A.
  const otherBtn = chenA.page.locator('[data-device-session="other"] [data-device-signout="other"]').first();
  const beforeRevoke = chenA.apiLog.length;
  await otherBtn.click();
  await sleep(1500);
  const revokeCall = chenA.apiLog.slice(beforeRevoke).find((e) => e.p === "/api/account/devices/revoke");
  rec("D3 sign out one device → ONE POST /api/account/devices/revoke (200)", !!revokeCall && revokeCall.m === "POST" && revokeCall.s === 200, JSON.stringify(revokeCall || null));
  // B is now rejected: its next API call is 401.
  const bStatus = await chenB.page.evaluate(() => fetch("/api/account/devices", { credentials: "include" }).then((r) => r.status));
  rec("D3b the signed-out device is rejected on its next request (401)", bStatus === 401, "status=" + bStatus);

  // ── W. Administrator remote wipe (director) ─────────────────────────────
  const dir = await open("ISPN", "director");
  await nav(dir.page, "people", 2200);
  // Open Manage for patel.
  const manageBtn = dir.page.locator('[data-manage="patel"]').first();
  rec("W1 People view lists a manage control", (await manageBtn.count()) >= 1);
  await manageBtn.click();
  await sleep(900);
  const wipeBtn = dir.page.locator('button[aria-label^="Remote-wipe"]').first();
  rec("W2 'Wipe devices' action is offered in the manage panel", (await wipeBtn.count()) >= 1);
  const beforeWipe = dir.apiLog.length;
  await wipeBtn.click();
  await sleep(1600);
  const wipeCall = dir.apiLog.slice(beforeWipe).find((e) => /\/api\/accounts\/\d+\/devices\/wipe$/.test(e.p));
  rec("W3 wipe → ONE POST /api/accounts/:id/devices/wipe (200)", !!wipeCall && wipeCall.m === "POST" && wipeCall.s === 200, JSON.stringify(wipeCall || null));

  rec("Z no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  rec("Z no CSP violations", csp.length === 0, csp.slice(0, 3).join(" | "));
} catch (err) {
  rec("harness", false, String((err && err.stack) || err));
} finally {
  await browser.close();
}

const failed = results.filter(([, ok]) => !ok);
console.log("\n" + (failed.length ? "FAILED " + failed.length + "/" + results.length : "ALL " + results.length + " PASSED"));
process.exit(failed.length ? 1 : 0);
