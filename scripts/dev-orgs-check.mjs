/*
 * NOTE (owner's console package, 2026-12): the former "Organizations" landing
 * page this script drives was replaced by the owner's console (Home,
 * Hospitals, People, ... in webapp/OwnerConsole.jsx). Its first step now
 * times out. The owner-facing flows are checked by
 * scripts/owner-console-check.mjs and the server rules by
 * tests/owner-console.test.ts; port the remaining checks there before relying
 * on this script again.
 */
/**
 * Developer console → Organizations & users, driven through the REAL UI in
 * Chromium against a real server, and checked against the SERVER's answer —
 * never the screen's own claim.
 *
 *   N. New tenant with a first director: one POST, the one-time password is
 *      shown once and really signs that director in.
 *   G. Usage on the Organizations list = GET /api/dev/org-usage.
 *   E. Edit organization: saved values are the server's; a duplicate code is
 *      refused in the dialog and nothing changes.
 *   S. Suspend (confirm dialog with a reason) → the row says Suspended, the
 *      server refuses that org's sign-in, the operator's Manage still opens;
 *      Reactivate → sign-in works again.
 *   A. Add user with a credential and a job title.
 *   U. Manage user: edit profile, change role, deactivate / reactivate, reset
 *      password (shown once, really works), reset two-factor, sign out
 *      everywhere (governed by the TENANT's module switch).
 *   D. Delete user asks first, naming the person and the organization; a
 *      person with activity is refused in words; Cancel deletes nothing.
 *   B. Users by organization: search matches a username; Manage opens there.
 *   X. Delete organization sends the typed name; the server checks it.
 *   L. Phone layout (390×844) of the list and the dialogs.
 *   Z. Zero page errors, zero CSP violations.
 *
 *   BASE_URL=http://127.0.0.1:9941 node scripts/dev-orgs-check.mjs
 * Needs a seeded synthetic server with RATE_LIMIT=off. Prints `pass=N fail=M`
 * and exits non-zero on any failure.
 */
import { chromium, request } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const RUN = Date.now().toString(36).slice(-5).replace(/[^a-z0-9]/g, "x");
const CODE = ("T" + RUN).toUpperCase().slice(0, 8);
const ORG_NAME = "Track A Hospital " + RUN;
const DIRECTOR = "first.dir." + RUN;
const NURSE = "nurse." + RUN;
const TEMP_RE = /[A-Za-z2-9]{4}(?:-[A-Za-z2-9]{4}){3}/;

const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  ↳ " + String(note).slice(0, 300) : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pageErrors = [], csp = [];

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });

async function open(width, height, mobile = false) {
  const ctx = await browser.newContext(mobile
    ? { viewport: { width, height }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, timezoneId: "America/Chicago" }
    : { viewport: { width, height }, timezoneId: "America/Chicago" });
  const page = await ctx.newPage();
  const apiLog = [];
  page.on("pageerror", (e) => pageErrors.push(String((e && e.message) || e)));
  // Reset password / two-step sign-in now ask first (owner's console): accept.
  page.on("dialog", (d) => d.accept().catch(() => {}));
  page.on("console", (m) => { const t = m.text(); if (/Content Security Policy|Refused to/i.test(t)) csp.push(t.slice(0, 160)); });
  page.on("request", (r) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) apiLog.push({ m: r.method(), p: u.pathname, q: u.search, body: r.postData() }); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.reload({ waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill("DOCTURN");
  await inputs[1].fill("dev");
  await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role === "developer" && s.orgsLoaded === true && s.devUsersLoaded === true); }, null, { timeout: 30000 });
  await page.waitForFunction(() => { const s = window.DT.getState(); return !!(s.orgAdmin && s.orgAdmin.loaded === true); }, null, { timeout: 15000 });
  await sleep(600);
  const api = (method, path, body) => page.evaluate(([m, p, b]) => fetch(p, { method: m, credentials: "include", headers: b ? { "Content-Type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })), [method, path, body]);
  return { ctx, page, apiLog, api };
}

/** A sign-in attempt from nowhere (no cookies): what the SERVER says. */
async function tryLogin(orgCode, username, password) {
  const rc = await request.newContext({ baseURL: BASE });
  const r = await rc.post("/api/login", { data: { orgCode, username, password } });
  const out = { status: r.status(), json: await r.json().catch(() => null) };
  await rc.dispose();
  return out;
}
const writes = (log, from = 0) => log.slice(from).filter((r) => r.m !== "GET" && r.p !== "/api/batch");
const until = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(150); } };
const dialogText = (page) => page.evaluate(() => [...document.querySelectorAll("dialog[open]")].map((d) => d.innerText).join("\n---\n"));
const dialogError = (page) => page.locator("dialog[open] [data-dialog-error]").last().innerText().catch(() => "");
const clickIn = (page, scope, re) => page.locator(scope + " button").filter({ hasText: re }).first().click();
const orgRow = (page, code) => page.locator(`[data-org-row='${code}']`);
const userRow = (page, username) => page.locator(`[data-user-row='${username}']`);

async function layout(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const out = { overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - vw, small: [], tinyInputs: [], offscreen: [] };
    const open = [...document.querySelectorAll("dialog[open]")];
    const roots = open.length ? open : [document.querySelector("main")].filter(Boolean);
    const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
    for (const root of roots) for (const el of root.querySelectorAll('button, [role="button"], select, input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="file"])')) {
      if (!vis(el)) continue;
      const r = el.getBoundingClientRect();
      const label = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.tagName).trim().slice(0, 30);
      const isInput = el.tagName === "INPUT" || el.tagName === "SELECT";
      if (r.height < 43.5 || (!isInput && r.width < 43.5)) out.small.push(label + " " + Math.round(r.width) + "x" + Math.round(r.height));
      if (isInput && parseFloat(getComputedStyle(el).fontSize) < 16) out.tinyInputs.push(label);
      if (r.right > vw + 0.5) out.offscreen.push(label + " right=" + Math.round(r.right));
    }
    return out;
  });
}
async function checkLayout(page, label) {
  const m = await layout(page);
  rec(`L: ${label} — no horizontal overflow`, m.overflow <= 0, "overflow=" + m.overflow + "px");
  rec(`L: ${label} — every control ≥ 44×44`, m.small.length === 0, m.small.slice(0, 6).join(" | "));
  rec(`L: ${label} — text inputs ≥ 16px`, m.tinyInputs.length === 0, m.tinyInputs.slice(0, 4).join(" | "));
  rec(`L: ${label} — nothing past the right edge`, m.offscreen.length === 0, m.offscreen.slice(0, 4).join(" | "));
}

let orgId = null, directorId = null, tempPw = null;
try {
  const { page, apiLog, api, ctx } = await open(1360, 900);

  // ── N: new tenant + first director ────────────────────────────────────────
  await page.locator("button").filter({ hasText: /^New tenant$/ }).click();
  await page.locator("[data-new-tenant]").waitFor();
  await page.getByLabel("Hospital name").fill(ORG_NAME);
  await page.getByLabel("Short code").fill(CODE);
  await page.locator("[data-director-name] input").fill("Dr. First Director");
  await page.locator("[data-director-username] input").fill(DIRECTOR);
  let n = apiLog.length;
  await clickIn(page, "[data-new-tenant]", /Create tenant/);
  await until(async () => TEMP_RE.test(await dialogText(page)));
  const post = writes(apiLog, n).filter((r) => r.p === "/api/dev/organizations" && r.m === "POST");
  const body = post[0] ? JSON.parse(post[0].body) : {};
  rec("N: ONE request creates the organization and its director", post.length === 1 && body.name === ORG_NAME && body.code === CODE && body.director && body.director.username === DIRECTOR && body.director.displayName === "Dr. First Director" && !writes(apiLog, n).some((r) => r.p === "/api/dev/users"), JSON.stringify(body));
  const reveal = await dialogText(page);
  tempPw = (TEMP_RE.exec(reveal) || [])[0] || null;
  rec("N: the one-time password is shown once, with the username", !!tempPw && reveal.includes(DIRECTOR) && /shown once/i.test(reveal), reveal.slice(0, 160));
  const orgs1 = (await api("GET", "/api/dev/organizations")).json;
  const made = orgs1.find((o) => o.code === CODE);
  orgId = made && made.id;
  const users1 = (await api("GET", "/api/dev/users")).json;
  const dirRow = users1.find((u) => u.username === DIRECTOR);
  directorId = dirRow && dirRow.id;
  rec("N: the server has the organization with exactly that director", !!made && made.userCount === 1 && !!dirRow && dirRow.role === "director" && dirRow.organizationId === orgId && dirRow.mustChangePassword === true, JSON.stringify({ made: made && { id: made.id, users: made.userCount }, dirRow }));
  const first = await tryLogin(CODE, DIRECTOR, tempPw || "x");
  rec("N: the shown password really signs the director in (and must be changed)", first.status === 200 && first.json && first.json.mustChangePassword === true, first.status + " " + JSON.stringify(first.json).slice(0, 120));
  await page.locator("dialog[open] button").filter({ hasText: /^Done$/ }).click();
  await sleep(400);
  rec("N: the password is gone from the page after Done", !(await page.evaluate((p) => document.body.innerText.includes(p), tempPw)) && (await page.evaluate(() => window.DT.getState().__credentialReveal)) == null);
  rec("N: the new organization is listed", (await orgRow(page, CODE).count()) === 1 && (await orgRow(page, CODE).locator("[data-org-name]").innerText()) === ORG_NAME);

  // ── G: usage ──────────────────────────────────────────────────────────────
  await page.evaluate(() => window.DT.actions.loadOrgAdmin());
  await sleep(700);
  const usage = (await api("GET", "/api/dev/org-usage")).json;
  let usageOk = true; const usageNotes = [];
  for (const o of usage.organizations.filter((x) => x.code !== "DOCTURN")) {
    const row = orgRow(page, o.code);
    const shown = { active: await row.locator("[data-usage-active]").getAttribute("data-usage-active"), msgs: await row.locator("[data-usage-messages]").getAttribute("data-usage-messages"), signin: await row.locator("[data-usage-signin]").getAttribute("data-usage-signin") };
    const text = await row.locator("[data-org-usage]").innerText();
    const ok = Number(shown.active) === o.activeUsers && Number(shown.msgs) === o.messagesInWindow && (shown.signin || "") === (o.lastSignInAt || "") && text.includes(o.activeUsers + " active of " + o.totalUsers) && text.includes(o.messagesInWindow + " message");
    if (!ok) { usageOk = false; usageNotes.push(o.code + " shown " + JSON.stringify(shown) + " server " + JSON.stringify(o)); }
  }
  rec("G: each row's usage (active accounts, last sign-in, messages / 30 days) is the server's", usageOk && usage.windowDays === 30, usageNotes.join(" ; "));
  const mine = usage.organizations.find((x) => x.id === orgId);
  rec("G: the director's sign-in a moment ago is the new org's last sign-in", !!mine && !!mine.lastSignInAt && Date.now() - Date.parse(mine.lastSignInAt) < 120000 && /last sign-in/.test(await orgRow(page, CODE).locator("[data-org-usage]").innerText()), JSON.stringify(mine));

  // ── E: edit organization ──────────────────────────────────────────────────
  await orgRow(page, CODE).locator("[data-org-edit] button").click();
  await page.locator("[data-edit-org]").waitFor();
  const NEW_NAME = ORG_NAME + " Edited";
  await page.locator("[data-edit-org-name] input").fill(NEW_NAME);
  await page.locator("[data-edit-org-city] input").fill("Springfield");
  await page.locator("[data-edit-org-state] input").fill("IL");
  await page.locator("[data-edit-org-tz] select").selectOption("America/Denver");
  n = apiLog.length;
  await clickIn(page, "[data-edit-org]", /Save changes/);
  await until(async () => (await page.locator("[data-edit-org]").count()) === 0);
  const patch = writes(apiLog, n).find((r) => r.m === "PATCH" && r.p === "/api/dev/organizations/" + orgId);
  const saved = (await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId);
  rec("E: Save sends only what changed, and the server stored it", !!patch && JSON.stringify(Object.keys(JSON.parse(patch.body)).sort()) === JSON.stringify(["city", "name", "state", "timezone"]) && saved.name === NEW_NAME && saved.city === "Springfield" && saved.state === "IL" && saved.timezone === "America/Denver" && saved.code === CODE, patch && patch.body);
  await until(async () => (await orgRow(page, CODE).locator("[data-org-name]").innerText()) === NEW_NAME);
  rec("E: the row shows the server's new name and place", (await orgRow(page, CODE).locator("[data-org-name]").innerText()) === NEW_NAME && /Springfield, IL/.test(await orgRow(page, CODE).locator("[data-org-place]").innerText()));
  // A code another organization uses is refused, in the dialog, and nothing changes.
  await orgRow(page, CODE).locator("[data-org-edit] button").click();
  await page.locator("[data-edit-org]").waitFor();
  await page.locator("[data-edit-org-code] input").fill("ISPN");
  rec("E: changing the code warns that sign-in uses it", /sign in/i.test(await page.locator("[data-edit-org-code-note]").innerText().catch(() => "")));
  await clickIn(page, "[data-edit-org]", /Save changes/);
  const dupErr = await until(async () => await dialogError(page));
  const afterDup = (await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId);
  rec("E: a duplicate code is refused in words; the dialog stays; the server kept the code", /already in use/i.test(dupErr) && (await page.locator("[data-edit-org]").count()) === 1 && afterDup.code === CODE, dupErr);
  await clickIn(page, "[data-edit-org]", /^Cancel$/);
  await sleep(300);

  // ── S: suspend / reactivate ───────────────────────────────────────────────
  rec("S: an active organization shows no Suspended badge and offers Suspend", (await orgRow(page, CODE).getAttribute("data-org-suspended")) === "false" && (await orgRow(page, CODE).locator("[data-org-badge='suspended']").count()) === 0 && (await orgRow(page, CODE).locator("[data-org-suspend-toggle='suspend']").count()) === 1);
  n = apiLog.length;
  await orgRow(page, CODE).locator("[data-org-suspend-toggle] button").click();
  await page.locator("[data-suspend-org]").waitFor();
  rec("S: clicking Suspend only opens a confirmation (nothing sent yet) that says what it does", writes(apiLog, n).length === 0 && /signed out/i.test(await dialogText(page)) && /nothing is deleted/i.test(await dialogText(page)));
  await clickIn(page, "[data-suspend-org]", /^Cancel$/);
  await sleep(300);
  rec("S: Cancel suspends nothing", writes(apiLog, n).length === 0 && !(await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId).suspendedAt);
  await orgRow(page, CODE).locator("[data-org-suspend-toggle] button").click();
  await page.locator("[data-suspend-reason] input").fill("Contract ended " + RUN);
  await clickIn(page, "[data-suspend-org]", /Suspend organization/);
  await until(async () => (await orgRow(page, CODE).getAttribute("data-org-suspended")) === "true");
  const susp = (await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId);
  const sPost = writes(apiLog, n).find((r) => r.p === `/api/dev/organizations/${orgId}/suspend`);
  rec("S: confirming sends the reason; the server row is suspended", !!sPost && JSON.parse(sPost.body).reason === "Contract ended " + RUN && !!susp.suspendedAt && susp.suspendedReason === "Contract ended " + RUN, JSON.stringify({ at: susp.suspendedAt, reason: susp.suspendedReason }));
  const rowText = await orgRow(page, CODE).innerText();
  rec("S: the row shows Suspended with the reason, and now offers Reactivate", (await orgRow(page, CODE).locator("[data-org-badge='suspended']").count()) === 1 && rowText.includes("Contract ended " + RUN) && (await orgRow(page, CODE).locator("[data-org-suspend-toggle='reactivate']").count()) === 1, rowText.replace(/\n/g, " ").slice(0, 200));
  const denied = await tryLogin(CODE, DIRECTOR, tempPw);
  rec("S: the server refuses that organization's sign-in — 403 organization_suspended", denied.status === 403 && denied.json && denied.json.error === "organization_suspended" && typeof denied.json.message === "string", denied.status + " " + JSON.stringify(denied.json));
  const wrong = await tryLogin(CODE, DIRECTOR, "definitely-wrong-password");
  rec("S: a wrong password still learns nothing (401 invalid_credentials)", wrong.status === 401 && wrong.json.error === "invalid_credentials", wrong.status + " " + JSON.stringify(wrong.json));
  const other = await tryLogin("ISPN", "chen", PW);
  rec("S: another organization is untouched", other.status === 200, String(other.status));
  // The operator can still open a suspended org (a separate operator session, so this page stays the console).
  {
    const rc = await request.newContext({ baseURL: BASE });
    await rc.post("/api/login", { data: { orgCode: "DOCTURN", username: "dev", password: PW } });
    const m = await rc.post("/api/dev/manage-org", { data: { orgId, reason: "Support request (check)" } });
    const mj = await m.json().catch(() => null);
    const who = await (await rc.get("/api/user")).json().catch(() => null);
    rec("S: the operator's Manage still opens the suspended organization", m.status() === 200 && mj && mj.orgSuspended === true && who && who.organizationId === orgId, m.status() + " " + JSON.stringify(mj && { orgCode: mj.orgCode, orgSuspended: mj.orgSuspended }));
    await rc.post("/api/dev/impersonate/stop", { data: {} });
    await rc.dispose();
  }
  await orgRow(page, CODE).locator("[data-org-suspend-toggle] button").click();
  await page.locator("[data-suspend-org]").waitFor();
  rec("S: the reactivate confirmation shows why it was suspended", (await dialogText(page)).includes("Contract ended " + RUN));
  await clickIn(page, "[data-suspend-org]", /Reactivate organization/);
  await until(async () => (await orgRow(page, CODE).getAttribute("data-org-suspended")) === "false");
  const back = await tryLogin(CODE, DIRECTOR, tempPw);
  rec("S: after Reactivate the row is active and the director signs in again", (await orgRow(page, CODE).locator("[data-org-badge='suspended']").count()) === 0 && back.status === 200 && !(await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId).suspendedAt, String(back.status));
  const trail = (await api("GET", `/api/dev/organizations/${orgId}/audit`)).json.audit.map((r) => r.action);
  rec("S: both changes are in the organization's audit trail", trail.includes("dev.org_suspend") && trail.includes("dev.org_reactivate") && trail.includes("auth.login_denied_org_suspended"), trail.filter((a) => /suspend|reactivate/.test(a)).join(","));

  // ── A: add user with credential + job title ───────────────────────────────
  await page.locator("button").filter({ hasText: /Add user \/ provider/ }).click();
  await page.locator("[data-add-user-form]").waitFor();
  await page.locator("[data-add-user-form] button").filter({ hasText: /^Nurse \/ staff$/ }).click();
  await page.locator("[data-add-user-form] select").first().selectOption(CODE);
  await page.locator("[data-add-user-form]").getByLabel("Full name").fill("Nora Nurse");
  await page.locator("[data-add-user-form]").getByLabel("Username").fill(NURSE);
  await page.locator("[data-add-credential] select").selectOption("RN");
  await page.locator("[data-add-jobtitle] input").fill("Charge nurse, ED");
  n = apiLog.length;
  await clickIn(page, "[data-add-user-form]", /Create account/);
  await until(async () => TEMP_RE.test(await dialogText(page)));
  const addPost = writes(apiLog, n).find((r) => r.m === "POST" && r.p === "/api/dev/users");
  const addBody = addPost ? JSON.parse(addPost.body) : {};
  const nurse = (await api("GET", "/api/dev/users")).json.find((u) => u.username === NURSE);
  rec("A: Add user sends the credential and job title; the server stored them", addBody.credential === "RN" && addBody.jobTitle === "Charge nurse, ED" && addBody.organizationId === orgId && addBody.role === "staff" && !!nurse && nurse.credential === "RN" && nurse.jobTitle === "Charge nurse, ED", JSON.stringify(addBody));
  await page.locator("dialog[open] button").filter({ hasText: /^Done$/ }).click();
  await until(async () => (await userRow(page, NURSE).count()) === 1);
  rec("A: the new person's row shows the credential and job title", /RN/.test(await userRow(page, NURSE).locator("[data-user-credential]").innerText().catch(() => "")) && /Charge nurse, ED/.test(await userRow(page, NURSE).innerText()));

  // ── U: manage user ────────────────────────────────────────────────────────
  const srvUser = async (username) => (await api("GET", "/api/dev/users")).json.find((u) => u.username === username);
  await userRow(page, NURSE).locator("[data-user-manage]").click();
  await page.locator("[data-manage-user]").waitFor();
  const M = "[data-manage-user]";
  // profile
  const NURSE2 = NURSE + ".b";
  await page.locator("[data-manage-name] input").fill("Nora Nurse-Jones");
  await page.locator("[data-manage-username] input").fill(NURSE2);
  await page.locator("[data-manage-credential] select").selectOption("NP");
  await page.locator("[data-manage-jobtitle] input").fill("Nurse practitioner");
  n = apiLog.length;
  await clickIn(page, M, /Save profile/);
  await until(async () => !!(await srvUser(NURSE2)));
  const prof = writes(apiLog, n).find((r) => r.m === "PATCH" && r.p === `/api/accounts/${nurse.id}/profile`);
  let u2 = await srvUser(NURSE2);
  rec("U: Save profile → the server has the new name, username, credential and job title", !!prof && !!u2 && u2.id === nurse.id && u2.name === "Nora Nurse-Jones" && u2.credential === "NP" && u2.jobTitle === "Nurse practitioner", prof && prof.body);
  await until(async () => (await page.locator("[data-manage-user='" + NURSE2 + "']").count()) === 1);
  // a username someone else in the org has is refused in the dialog
  await page.locator("[data-manage-username] input").fill(DIRECTOR);
  await clickIn(page, M, /Save profile/);
  const takenErr = await until(async () => await dialogError(page));
  rec("U: a username already used in that organization is refused in words; nothing changes", /already taken/i.test(takenErr) && (await srvUser(NURSE2)).id === nurse.id && (await srvUser(DIRECTOR)).id === directorId, takenErr);
  await page.locator("[data-manage-username] input").fill(NURSE2);
  // role
  await page.locator("[data-manage-role] select").selectOption("er_doctor");
  await clickIn(page, M, /Change role/);
  await until(async () => ((await srvUser(NURSE2)) || {}).role === "er_doctor");
  rec("U: Change role → the server's role is ER physician", (await srvUser(NURSE2)).role === "er_doctor");
  // deactivate / reactivate
  await clickIn(page, M, /^Deactivate$/);
  await until(async () => ((await srvUser(NURSE2)) || {}).disabled === true);
  await until(async () => /Deactivated/.test(await page.locator("[data-manage-state]").innerText()));
  rec("U: Deactivate → the server's account is disabled; the dialog and the row say so", (await srvUser(NURSE2)).disabled === true && /Deactivated/.test(await page.locator("[data-manage-state]").innerText()) && (await userRow(page, NURSE2).getAttribute("data-user-disabled")) === "true");
  await clickIn(page, M, /^Reactivate$/);
  await until(async () => ((await srvUser(NURSE2)) || {}).disabled === false);
  rec("U: Reactivate → enabled again on the server", (await srvUser(NURSE2)).disabled === false);
  // reset password
  await until(async () => /Active/.test(await page.locator("[data-manage-state]").innerText()));
  await clickIn(page, M, /Reset password/);
  await until(async () => /Password reset/.test(await dialogText(page)) && TEMP_RE.test(await dialogText(page)));
  const all = await dialogText(page);
  const resetPw = (TEMP_RE.exec(all.slice(all.indexOf("Password reset"))) || [])[0];
  const withNew = await tryLogin(CODE, NURSE2, resetPw || "x");
  rec("U: Reset password shows a one-time password once, and it really signs them in", !!resetPw && withNew.status === 200 && withNew.json.mustChangePassword === true, String(withNew.status));
  await page.locator("dialog[open] button").filter({ hasText: /^Done$/ }).last().click();
  await sleep(400);
  // reset two-factor
  n = apiLog.length;
  await clickIn(page, M, /Reset two-step sign-in/);
  const mfaNote = await until(async () => await page.locator("[data-manage-note]").innerText().catch(() => ""));
  rec("U: Reset two-factor → the server route ran and the dialog says so", writes(apiLog, n).some((r) => r.p === `/api/accounts/${nurse.id}/reset-mfa`) && /Two-factor reset/i.test(mfaNote), mfaNote);
  // sign out everywhere — governed by the TENANT's module switch
  const mods = (await api("GET", `/api/dev/modules/${orgId}`)).json;
  const spOn = !!(mods && mods.modules && mods.modules["enterprise.sessionPolicy"] !== false);
  if (spOn) await api("PATCH", `/api/dev/modules/${orgId}`, { id: "enterprise.sessionPolicy", enabled: false });
  await clickIn(page, M, /Sign out everywhere/);
  const offErr = await until(async () => await dialogError(page));
  rec("U: Sign out everywhere is refused, in words, while that organization's session-policy module is off", /switched off for that person's organization/i.test(offErr), offErr);
  const on = await api("PATCH", `/api/dev/modules/${orgId}`, { id: "enterprise.sessionPolicy", enabled: true });
  const victim = await request.newContext({ baseURL: BASE });
  // The account must hold a session to end: sign in and replace the one-time password.
  await victim.post("/api/login", { data: { orgCode: CODE, username: NURSE2, password: resetPw } });
  const newPw = "Track-A-" + RUN + "-pw9";
  const changed = await victim.patch("/api/account/password", { data: { currentPassword: resetPw, newPassword: newPw } });
  const before = await victim.get("/api/user");
  await clickIn(page, M, /Sign out everywhere/);
  const outNote = await until(async () => { const t = await page.locator("[data-manage-note]").innerText().catch(() => ""); return /Signed out everywhere/i.test(t) ? t : ""; });
  const after = await victim.get("/api/user");
  rec("U: with the module on for that organization it ends their session on the server", on.status === 200 && changed.status() === 200 && before.status() === 200 && after.status() === 401 && /Signed out everywhere/i.test(outNote), `module=${on.status} changePw=${changed.status()} before=${before.status()} after=${after.status()} note=${outNote}`);
  await victim.dispose();
  await page.locator(M + " button").filter({ hasText: /^Done$/ }).click();
  await sleep(300);

  // ── D: delete asks first ──────────────────────────────────────────────────
  n = apiLog.length;
  await userRow(page, DIRECTOR).locator("[data-user-delete]").click();
  await page.locator("[data-delete-user]").waitFor();
  const delText = await page.locator("[data-delete-user-text]").innerText();
  rec("D: the trash button only opens a confirmation naming the person and the organization (audit F5)", writes(apiLog, n).length === 0 && delText.includes("Dr. First Director") && delText.includes(DIRECTOR) && delText.includes(NEW_NAME) && delText.includes(CODE), delText.replace(/\n/g, " ").slice(0, 200));
  await clickIn(page, "[data-delete-user]", /^Cancel$/);
  await sleep(300);
  rec("D: Cancel deletes nothing", writes(apiLog, n).length === 0 && !!(await srvUser(DIRECTOR)));
  // The director has signed in (their own audit rows): the server refuses, in words.
  await userRow(page, DIRECTOR).locator("[data-user-delete]").click();
  await clickIn(page, "[data-delete-user]", /^Delete Dr\. First Director$/);
  const actErr = await until(async () => await dialogError(page));
  rec("D: a person with activity on record is refused in words and stays", /can't be deleted/i.test(actErr) && /Deactivate/i.test(actErr) && !!(await srvUser(DIRECTOR)) && (await userRow(page, DIRECTOR).count()) === 1, actErr);
  const trail2 = (await api("GET", `/api/dev/organizations/${orgId}/audit`)).json.audit.filter((r) => r.resourceId === directorId && /^dev\.user_delete/.test(r.action)).map((r) => r.action);
  rec("D: the refusal is audited as dev.user_delete_failed, not as a deletion (audit F8)", trail2.length === 1 && trail2[0] === "dev.user_delete_failed", trail2.join(","));
  await clickIn(page, "[data-delete-user]", /^Cancel$/);
  await sleep(300);
  // A fresh account with no activity is deleted after confirming.
  const TEMP_USER = "temp." + RUN;
  const tmp = await api("POST", "/api/dev/users", { organizationId: orgId, role: "staff", displayName: "Temp Person", username: TEMP_USER });
  await page.evaluate(() => window.DT.actions.loadOrgAdmin());
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.devUsersLoaded === true && s.orgsLoaded === true); }, null, { timeout: 30000 });
  await until(async () => (await userRow(page, TEMP_USER).count()) === 1);
  n = apiLog.length;
  await userRow(page, TEMP_USER).locator("[data-user-delete]").click();
  await clickIn(page, "[data-delete-user]", /^Delete Temp Person$/);
  await until(async () => !(await srvUser(TEMP_USER)));
  await until(async () => (await userRow(page, TEMP_USER).count()) === 0);
  rec("D: confirming deletes the account on the server and the row leaves", tmp.status === 201 && !(await srvUser(TEMP_USER)) && (await userRow(page, TEMP_USER).count()) === 0 && writes(apiLog, n).filter((r) => r.m === "DELETE").length === 1);

  // ── B: Users by organization ──────────────────────────────────────────────
  await page.evaluate(() => window.DT.actions.setNav("users"));
  await page.locator("[data-support-user]").first().waitFor({ timeout: 15000 });
  await page.getByPlaceholder(/Search by name, username/).fill(NURSE2.toUpperCase());
  await sleep(400);
  const found = await page.$$eval("[data-support-user]", (els) => els.map((e) => e.getAttribute("data-support-user")));
  rec("B: Users by organization search matches a USERNAME (any case)", found.length === 1 && found[0] === NURSE2, found.join(","));
  await page.locator(`[data-support-user='${NURSE2}'] [data-user-manage] button`).click();
  await page.locator("[data-manage-user]").waitFor();
  await page.locator("[data-manage-jobtitle] input").fill("Lead NP");
  await clickIn(page, M, /Save profile/);
  await until(async () => ((await srvUser(NURSE2)) || {}).jobTitle === "Lead NP");
  rec("B: Manage opens there too, and its Save reaches the server", (await srvUser(NURSE2)).jobTitle === "Lead NP");
  await page.locator(M + " button").filter({ hasText: /^Done$/ }).click();
  await until(async () => /Lead NP/.test(await page.locator(`[data-support-user='${NURSE2}']`).innerText()));
  rec("B: the row shows the username and the server's job title", /Lead NP/.test(await page.locator(`[data-support-user='${NURSE2}']`).innerText()) && (await page.locator(`[data-support-user='${NURSE2}']`).innerText()).includes(NURSE2));
  await page.evaluate(() => window.DT.actions.setNav("dashboard"));
  await orgRow(page, CODE).waitFor({ timeout: 15000 });

  // ── L: phone layout ───────────────────────────────────────────────────────
  {
    const ph = await open(390, 844, true);
    await ph.page.locator(`[data-org-row='${CODE}']`).scrollIntoViewIfNeeded();
    await checkLayout(ph.page, "Organizations & users @390");
    await ph.page.locator(`[data-org-row='${CODE}'] [data-org-edit] button`).click();
    await ph.page.locator("[data-edit-org]").waitFor();
    await checkLayout(ph.page, "Edit organization dialog @390");
    await ph.page.locator("[data-edit-org] button").filter({ hasText: /^Cancel$/ }).click();
    await ph.page.locator(`[data-org-row='${CODE}'] [data-org-suspend-toggle] button`).click();
    await ph.page.locator("[data-suspend-org]").waitFor();
    await checkLayout(ph.page, "Suspend dialog @390");
    await ph.page.locator("[data-suspend-org] button").filter({ hasText: /^Cancel$/ }).click();
    await ph.page.locator(`[data-user-row='${NURSE2}'] [data-user-manage]`).click();
    await ph.page.locator("[data-manage-user]").waitFor();
    await checkLayout(ph.page, "Manage user dialog @390");
    await ph.page.locator("[data-manage-user] button").filter({ hasText: /^Done$/ }).click();
    await ph.page.locator("button").filter({ hasText: /^New tenant$/ }).click();
    await ph.page.locator("[data-new-tenant]").waitFor();
    await checkLayout(ph.page, "New tenant dialog @390");
    await ph.ctx.close();
  }

  // ── X: delete organization (typed name, checked by the server) ────────────
  const bare = await api("DELETE", `/api/dev/organizations/${orgId}?force=true`);
  const wrongName = await api("DELETE", `/api/dev/organizations/${orgId}?force=true`, { confirmName: CODE });
  rec("X: the server refuses a delete without the organization's name, or with the wrong one", bare.status === 400 && bare.json.error === "confirm_name_required" && wrongName.status === 400 && wrongName.json.error === "confirm_name_mismatch" && !!(await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId), bare.status + "/" + wrongName.status);
  await orgRow(page, CODE).locator("button[title^='Delete ']").click();
  await page.locator("dialog[open]").getByPlaceholder(NEW_NAME).fill(NEW_NAME.toLowerCase());
  n = apiLog.length;
  await page.locator("dialog[open] button").filter({ hasText: /^Delete organization$/ }).click();
  await until(async () => !(await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId));
  const del = writes(apiLog, n).find((r) => r.m === "DELETE");
  rec("X: the dialog sends the typed name; the organization and its people are gone from the server", !!del && JSON.parse(del.body || "{}").confirmName === NEW_NAME.toLowerCase() && !(await api("GET", "/api/dev/organizations")).json.find((o) => o.id === orgId) && !(await srvUser(NURSE2)) && !(await srvUser(DIRECTOR)), del && del.body);
  await until(async () => (await orgRow(page, CODE).count()) === 0);
  rec("X: the row leaves the list", (await orgRow(page, CODE).count()) === 0);
  orgId = null;
  await ctx.close();
} catch (e) {
  rec("script completed without an exception", false, String((e && e.stack) || e).slice(0, 600));
} finally {
  // Leave the server as we found it, whatever happened above.
  if (orgId != null) {
    try {
      const rc = await request.newContext({ baseURL: BASE });
      await rc.post("/api/login", { data: { orgCode: "DOCTURN", username: "dev", password: PW } });
      const orgs = await (await rc.get("/api/dev/organizations")).json();
      const o = orgs.find((x) => x.id === orgId);
      if (o) { await rc.post(`/api/dev/organizations/${orgId}/reactivate`, { data: {} }); await rc.delete(`/api/dev/organizations/${orgId}?force=true`, { data: { confirmName: o.name } }); }
      await rc.dispose();
    } catch (e) { /* best effort */ }
  }
}

rec("Z: zero page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
rec("Z: zero CSP violations", csp.length === 0, csp.slice(0, 3).join(" | "));
await browser.close();
const pass = results.filter((r) => r[1]).length, fail = results.length - pass;
console.log(`pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
