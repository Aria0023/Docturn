/**
 * The operator console's security & platform controls, driven through the
 * REAL UI in Chromium and checked against the SERVER's answer each time —
 * never the screen's claim:
 *
 *   P. Organization picker at the top of Organization config.
 *   S. Organization config → Security: session policy (module switched on
 *      from the card), MFA requirement, password policy, network restriction,
 *      single sign-on (save + real test + remove), SCIM tokens (shown once,
 *      really authenticate, revoked), message retention, the EHR feed token,
 *      and "Sign everyone out of this organization" — each verified by what a
 *      hospital account can then do.
 *   M. Platform → Modules: "apply to all organizations" with the organization
 *      count in the confirm dialog, verified per organization.
 *   B. Platform → Broadcast: a notice reaches a signed-in hospital user's
 *      screen and their catch-up list, from "DocTurn".
 *   C. Compliance: filters, paging, the PHI-access log and CSV export (refused
 *      while the hospital's Audit export module is off; a real file when on).
 *   R. Roles & permissions: the matrix is the server's table; removing a
 *      capability from a role makes the server refuse a hospital user, and
 *      restoring it gives it back.
 *   K. Compliance monitor: an organization picker; a hospital's posture is
 *      read-only for the operator and the read is audited there.
 *   L. Phone layout of the new screens; Z. zero CSP violations / page errors.
 *
 *   PORT=9943 INTEGRATION_KEY=$(openssl rand -hex 32) RATE_LIMIT=off SYNTHETIC_DATA=true npx tsx server/index.ts
 *   BASE_URL=http://127.0.0.1:9943 node scripts/dev-security-check.mjs
 * Needs a seeded synthetic server. Prints `pass=N fail=M`; exits non-zero on failure.
 */
import { chromium } from "playwright-core";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const PW = process.env.DEV_PASSWORD || "docturn";
const ORG = process.env.ORG_CODE || "ISPN";
const results = [];
const rec = (name, ok, note = "") => { results.push([name, !!ok]); console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  -> " + note : "")); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = Date.now().toString(36).slice(-5);
const csp = [];
const pageErrors = [];
const dialogs = [];

/* A plain HTTP session (no browser): what a hospital account can really do. */
async function session(orgCode, username, password = PW) {
  let cookie = "";
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(BASE + path, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of set) { const kv = c.split(";")[0]; if (kv.startsWith("docturn.sid=")) cookie = kv; }
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  };
  const login = await call("POST", "/api/login", { orgCode, username, password });
  return { call, login };
}

const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });

async function open(org, username, viewport = { width: 1280, height: 900 }, mobile = false) {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true, ...(mobile ? { deviceScaleFactor: 3, isMobile: true, hasTouch: true } : {}) });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => pageErrors.push(username + ": " + String((e && e.message) || e)));
  page.on("console", (m) => { const t = m.text(); if (/Content Security Policy|Refused to/i.test(t)) csp.push(username + ": " + t.slice(0, 160)); });
  page.on("dialog", (d) => { dialogs.push(d.message()); d.accept(); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.reload({ waitUntil: "networkidle" });
  const inputs = await page.locator("input").all();
  await inputs[0].fill(org);
  await inputs[1].fill(username);
  await inputs[2].fill(PW);
  await page.locator('button:has-text("Sign in")').last().click();
  await page.waitForFunction(() => { const s = window.DT && window.DT.getState(); return !!(s && s.session && s.session.role); }, null, { timeout: 20000 });
  await sleep(1500);
  const api = (method, path, body) => page.evaluate(([m, p, b]) => fetch(p, { method: m, credentials: "include", headers: b ? { "Content-Type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })), [method, path, body]);
  return { ctx, page, api };
}
const nav = async (page, id, settle = 900) => { await page.evaluate((n) => window.DT.actions.setNav(n), id); await sleep(settle); };
const tab = async (page, label, settle = 900) => { await page.locator(`main button[aria-pressed]:has-text("${label}")`).first().click(); await sleep(settle); };
const card = (page, id) => page.locator(`[data-sec-card="${id}"]`);
const noteOf = async (page, id) => { const n = card(page, id).locator("[data-sec-note]"); return (await n.count()) ? { tone: await n.getAttribute("data-sec-note"), text: await n.textContent() } : null; };
const waitNote = async (page, id) => { for (let i = 0; i < 40; i++) { const n = await noteOf(page, id); if (n) return n; await sleep(150); } return null; };
async function switchOnIfOff(page, id) {
  const off = card(page, id).locator("[data-sec-module-off]");
  if (await off.count()) { await off.locator("button").click(); await sleep(900); return true; }
  return false;
}
async function layout(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const out = { overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - vw, small: [], tiny: [] };
    const root = document.querySelector("main");
    for (const el of root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="hidden"])')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const label = (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 28);
      const isInput = el.tagName === "INPUT" || el.tagName === "SELECT";
      if (r.height < 43.5 || (!isInput && r.width < 43.5)) out.small.push(label + " " + Math.round(r.width) + "x" + Math.round(r.height));
      if (isInput && parseFloat(getComputedStyle(el).fontSize) < 16) out.tiny.push(label);
    }
    return out;
  });
}
async function checkLayout(page, label) {
  const m = await layout(page);
  rec(`L: ${label} — no horizontal overflow`, m.overflow <= 0, "overflow=" + m.overflow + "px");
  rec(`L: ${label} — every control at least 44×44`, m.small.length === 0, m.small.slice(0, 6).join(" | "));
  rec(`L: ${label} — inputs at least 16px`, m.tiny.length === 0, m.tiny.slice(0, 4).join(" | "));
}

try {
  const dev = await open("DOCTURN", "dev");
  const { page, api } = dev;
  const orgs = (await api("GET", "/api/dev/organizations")).json;
  const tenants = orgs.filter((o) => o.code !== "DOCTURN");
  const target = tenants.find((o) => o.code === ORG);
  if (!target) throw new Error("no organization " + ORG + " on this server");
  const Q = "?orgId=" + target.id;
  const devId = (await api("GET", "/api/user")).json.id;
  // A known starting point, whatever an earlier run left behind.
  for (const id of ["enterprise.sessionPolicy", "enterprise.sso", "enterprise.scim", "ehr.adtFeed", "enterprise.auditExport", "security.mfaRequired"]) await api("PATCH", "/api/dev/modules/" + target.id, { id, enabled: false });
  await api("PUT", "/api/org/security" + Q, { ipAllowList: [], password: { minLength: 8, requireMixed: false, maxAgeDays: 0, history: 0 } });
  for (const cap of ["broadcast.send"]) await api("PUT", "/api/permissions/restrictions" + Q, { capability: cap, role: "er_director", removed: false });

  /* ── P. organization picker ─────────────────────────────────────────── */
  await page.evaluate(() => window.DT.actions.selectOrg(null));
  await nav(page, "settings", 1200);
  const picker = page.locator("[data-org-picker]");
  rec("P: Organization config opens with an organization picker (no detour through the Organizations list)", (await picker.count()) === 1);
  const options = await picker.locator("option").evaluateAll((els) => els.map((e) => e.value).filter(Boolean));
  rec(`P: the picker lists every hospital and not the platform organization (${tenants.length})`, options.length === tenants.length && !options.includes("DOCTURN") && tenants.every((t) => options.includes(t.code)), options.join(","));
  rec("P: with nothing picked, the first hospital is selected (never an empty page)", !!(await picker.inputValue()), await picker.inputValue());
  const other = tenants.find((t) => t.code !== ORG);
  if (other) {
    await picker.selectOption(other.code); await sleep(700);
    const h = await page.locator("main h2").first().textContent();
    rec("P: picking another organization switches the page to it", h === other.name && (await page.evaluate(() => window.DT.getState().selectedOrg)) === other.code, h);
  }
  await picker.selectOption(ORG); await sleep(700);
  rec("P: …and back", (await page.locator("main h2").first().textContent()) === target.name);

  /* ── S. Security tab ────────────────────────────────────────────────── */
  await tab(page, "Security", 1500);
  rec("S: the Security tab shows this organization's cards", (await page.locator(`[data-org-security="${ORG}"]`).count()) === 1 && (await page.locator("[data-sec-card]").count()) >= 8, String(await page.locator("[data-sec-card]").count()));

  // Session policy: module off → switched on from the card → saved.
  rec("S session: says the module is off for THIS organization (not the platform's)", (await card(page, "session").locator('[data-sec-module-off="enterprise.sessionPolicy"]').count()) === 1);
  await switchOnIfOff(page, "session");
  await card(page, "session").locator('[data-sec-input="idleMinutes"]').fill("20");
  await card(page, "session").locator('[data-sec-input="maxConcurrent"]').fill("3");
  await card(page, "session").locator('button:has-text("Save session policy")').click();
  const sNote = await waitNote(page, "session");
  const director = await session(ORG, "director");
  const dirPolicy = await director.call("GET", "/api/org/session-policy");
  rec("S session: saved for the hospital — its own director reads 20 minutes / 3 sessions", sNote && sNote.tone === "ok" && dirPolicy.json && dirPolicy.json.policy.idleMinutes === 20 && dirPolicy.json.policy.maxConcurrent === 3, JSON.stringify(dirPolicy.json && dirPolicy.json.policy));
  const sAudit = (await api("GET", `/api/dev/audit${Q}&action=session_policy_set`)).json;
  rec("S session: audited in the hospital's trail, naming the operator", sAudit.total >= 1 && sAudit.rows[0].userId === devId && sAudit.rows[0].organizationId === target.id, JSON.stringify(sAudit.rows[0] && { u: sAudit.rows[0].userId, o: sAudit.rows[0].organizationId }));
  const platPolicy = await api("GET", "/api/dev/org/session-policy");
  rec("S session: the platform organization's own policy was not touched", platPolicy.status === 404 || (platPolicy.json && platPolicy.json.policy.idleMinutes == null), String(platPolicy.status));

  // MFA requirement.
  await card(page, "mfa").locator('[data-sec-input="mfa"]').selectOption("privileged");
  await waitNote(page, "mfa");
  const mfaDir = await session(ORG, "director");
  const mfaDoc = await session(ORG, "chen");
  rec("S mfa: privileged roles — a director is held at enrolment, a hospitalist is not", mfaDir.login.json && mfaDir.login.json.mfaEnrollmentRequired === true && (await mfaDir.call("GET", "/api/patients")).status === 403 && (await mfaDoc.call("GET", "/api/patients")).status === 200);
  await sleep(400);
  await card(page, "mfa").locator('[data-sec-input="mfa"]').selectOption("everyone");
  await sleep(1200);
  const mfaAll = await session(ORG, "patel");
  rec("S mfa: everyone — a hospitalist is now held too", mfaAll.login.json && mfaAll.login.json.mfaEnrollmentRequired === true && (await mfaAll.call("GET", "/api/patients")).json.error === "mfa_enrollment_required");
  await card(page, "mfa").locator('[data-sec-input="mfa"]').selectOption("off");
  await sleep(1200);
  rec("S mfa: off — nobody is held", (await (await session(ORG, "director")).call("GET", "/api/patients")).status === 200);

  // Password policy.
  await card(page, "password").locator('[data-sec-input="minLength"]').fill("14");
  await card(page, "password").locator('[data-sec-input="requireMixed"]').check();
  await card(page, "password").locator('button:has-text("Save password policy")').click();
  const pNote = await waitNote(page, "password");
  const pwUser = await session(ORG, "liu");
  const weak = await pwUser.call("PATCH", "/api/account/password", { currentPassword: PW, newPassword: "tenletters1" });
  const flat = await pwUser.call("PATCH", "/api/account/password", { currentPassword: PW, newPassword: "alllowercaseletterslong" });
  rec("S password: the server now refuses a short or single-class new password for a hospital account", pNote && pNote.tone === "ok" && weak.status === 400 && weak.json.reason === "too_short" && flat.status === 400 && flat.json.reason === "needs_mixed", JSON.stringify([weak.json, flat.json]));
  await card(page, "password").locator('[data-sec-input="minLength"]').fill("7");
  await card(page, "password").locator('button:has-text("Save password policy")').click();
  await sleep(900);
  const below = await noteOf(page, "password");
  const stillStrict = (await api("GET", "/api/org/security" + Q)).json.password.minLength;
  rec("S password: a minimum below 8 is refused by the server and nothing changes", below && below.tone === "bad" && stillStrict === 14, JSON.stringify([below, stillStrict]));
  await api("PUT", "/api/org/security" + Q, { password: { minLength: 8, requireMixed: false, maxAgeDays: 0, history: 0 } });

  // Network restriction.
  const ipBox = card(page, "network").locator('[data-sec-input="ipAllowList"]');
  await ipBox.fill("not-a-network");
  await card(page, "network").locator('button:has-text("Save network restriction")').click();
  const badIp = await waitNote(page, "network");
  rec("S network: an invalid entry is refused, naming it", badIp && badIp.tone === "bad" && /not-a-network/.test(badIp.text), badIp && badIp.text);
  await ipBox.fill("203.0.113.0/24\n2001:db8::/32");
  await card(page, "network").locator('button:has-text("Save network restriction")').click();
  await sleep(1200);
  const okIp = await noteOf(page, "network");
  const outside = await session(ORG, "director");
  rec("S network: saved by the operator — a hospital sign-in from outside the list is refused", okIp && okIp.tone === "ok" && outside.login.status === 403 && outside.login.json.error === "network_not_allowed", JSON.stringify([okIp, outside.login.json]));
  rec("S network: the operator (another organization) is not restricted by it", (await api("GET", "/api/dev/organizations")).status === 200);
  await ipBox.fill("127.0.0.0/8\n::1");
  await card(page, "network").locator('button:has-text("Save network restriction")').click();
  await sleep(1200);
  rec("S network: with this machine's network in the list the hospital signs in again", (await session(ORG, "director")).login.status === 200);
  await ipBox.fill("");
  await card(page, "network").locator('button:has-text("Save network restriction")').click();
  await sleep(1200);
  rec("S network: an empty list lifts the restriction", (await api("GET", "/api/org/security" + Q)).json.ipAllowList.length === 0);

  // Single sign-on.
  await switchOnIfOff(page, "sso");
  await card(page, "sso").locator('[data-sec-input="sso-issuer"]').fill("https://idp-" + RUN + ".example.invalid");
  await card(page, "sso").locator('[data-sec-input="sso-clientId"]').fill("docturn-" + RUN);
  await card(page, "sso").locator('[data-sec-input="sso-clientSecret"]').fill("secret-" + RUN + "-value");
  await card(page, "sso").locator('button:has-text("Save connection")').click();
  const ssoNote = await waitNote(page, "sso");
  const ssoSrv = (await api("GET", "/api/dev/org/sso" + Q)).json;
  rec("S sso: the connection is saved for the hospital; the secret is never returned", ssoNote && ssoNote.tone === "ok" && ssoSrv.configured === true && ssoSrv.clientId === "docturn-" + RUN && !JSON.stringify(ssoSrv).includes("secret-" + RUN), ssoNote && ssoNote.text);
  await card(page, "sso").locator('button:has-text("Test connection")').click();
  let tNote = null;
  for (let i = 0; i < 80; i++) { tNote = await noteOf(page, "sso"); if (tNote && /Test failed|answered/.test(tNote.text)) break; await sleep(250); }
  rec("S sso: Test connection is a real test — an unreachable issuer is reported as a failure", tNote && tNote.tone === "bad" && /Test failed/.test(tNote.text), tNote && tNote.text);
  await card(page, "sso").locator('button:has-text("Remove")').click();
  await sleep(1000);
  rec("S sso: removed", (await api("GET", "/api/dev/org/sso" + Q)).json.configured === false);
  await api("PATCH", "/api/dev/modules/" + target.id, { id: "enterprise.sso", enabled: false });

  // SCIM tokens.
  await switchOnIfOff(page, "scim");
  await card(page, "scim").locator('[data-sec-input="scim-label"]').fill("Okta " + RUN);
  await card(page, "scim").locator('button:has-text("Create token")').click();
  await page.waitForSelector('[data-sec-card="scim"] [data-sec-once-value]', { timeout: 8000 });
  const scimToken = (await card(page, "scim").locator("[data-sec-once-value]").textContent()).trim();
  const scim = (path, token) => fetch(BASE + path, { headers: { Authorization: "Bearer " + token } }).then((r) => r.status);
  rec("S scim: the token is shown once and really authenticates the hospital's SCIM endpoint", scimToken.length > 20 && (await scim("/scim/v2/Users", scimToken)) === 200, String(scimToken.length));
  await card(page, "scim").locator('button:has-text("I have copied it")').click();
  await sleep(300);
  const listed = (await api("GET", "/api/dev/org/scim-tokens" + Q)).json;
  rec("S scim: listed without the token; gone from the screen", (await page.locator('[data-sec-card="scim"] [data-sec-once]').count()) === 0 && listed.tokens.some((t) => t.label === "Okta " + RUN && t.active) && !JSON.stringify(listed).includes(scimToken));
  const mine = listed.tokens.find((t) => t.label === "Okta " + RUN);
  await card(page, "scim").locator(`[data-scim-token="${mine.id}"] button:has-text("Revoke")`).click();
  await sleep(1000);
  rec("S scim: revoked — the token no longer authenticates", (await scim("/scim/v2/Users", scimToken)) !== 200 && (await card(page, "scim").locator(`[data-scim-token="${mine.id}"]`).getAttribute("data-scim-active")) === "0");

  // Retention.
  await card(page, "retention").locator('[data-sec-input="retentionDays"]').fill("45");
  await card(page, "retention").locator('button:has-text("Save retention")').click();
  const rNote = await waitNote(page, "retention");
  const dirSettings = await (await session(ORG, "director")).call("GET", "/api/org/security");
  rec("S retention: 45 days saved for the hospital (its director reads the same)", rNote && rNote.tone === "ok" && dirSettings.json.retention.days === 45, rNote && rNote.text);
  await api("PATCH", "/api/settings/org" + Q, { key: "messageRetentionDays", value: 0 });

  // EHR feed token.
  await switchOnIfOff(page, "adt");
  await card(page, "adt").locator('button:has-text("Generate")').click();
  await page.waitForSelector('[data-sec-card="adt"] [data-sec-once-value]', { timeout: 8000 });
  const adtToken = (await card(page, "adt").locator("[data-sec-once-value]").textContent()).trim();
  const adtPost = (token) => fetch(BASE + "/api/ehr/adt", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "text/plain" }, body: "not hl7" }).then((r) => r.status);
  const adtLive = await adtPost(adtToken);
  rec("S adt: the generated token is the hospital's feed credential (the receiver accepts it and rejects the malformed message, not the token)", adtToken.length > 20 && adtLive === 400, String(adtLive));
  await card(page, "adt").locator('button:has-text("Revoke")').click();
  await sleep(1000);
  rec("S adt: revoked — the receiver refuses the token", (await adtPost(adtToken)) === 401 && (await api("GET", "/api/dev/ehr/adt-token" + Q)).json.connected === false);
  await api("PATCH", "/api/dev/modules/" + target.id, { id: "ehr.adtFeed", enabled: false });

  // Phone layout of the Security tab, before the sign-out ends things.
  {
    const phone = await open("DOCTURN", "dev", { width: 390, height: 844 }, true);
    await phone.page.evaluate((c) => window.DT.actions.selectOrg(c), ORG);
    await nav(phone.page, "settings", 1000);
    await tab(phone.page, "Security", 1800);
    await checkLayout(phone.page, "Organization config → Security @390");
    await nav(phone.page, "permissions", 1500);
    // (The matrix is wider than a phone: it scrolls inside its card, the page does not.)
    await checkLayout(phone.page, "Roles & permissions @390");
    await nav(phone.page, "enterprise", 900);
    await tab(phone.page, "Modules", 1500);
    await checkLayout(phone.page, "Platform → Modules @390");
    await tab(phone.page, "Broadcast", 900);
    await phone.page.locator('[data-broadcast-input="scope"]').selectOption("some");
    await sleep(300);
    await checkLayout(phone.page, "Platform → Broadcast @390");
    await phone.ctx.close();
  }

  // Sign everyone out of this organization.
  const victim = await session(ORG, "director");
  const bystander = other ? await session(other.code, "director") : null;
  const before = (await victim.call("GET", "/api/patients")).status;
  dialogs.length = 0;
  await card(page, "signout").locator('button:has-text("Sign everyone out")').click();
  const oNote = await waitNote(page, "signout");
  const after = (await victim.call("GET", "/api/patients")).status;
  rec("S sign-out: confirms with the organization's name, then ends a hospital session", dialogs.some((d) => d.includes(target.name)) && oNote && oNote.tone === "ok" && before === 200 && after === 401, JSON.stringify([before, after, oNote && oNote.text]));
  rec("S sign-out: the operator stays signed in; people can sign in again", (await api("GET", "/api/dev/organizations")).status === 200 && (await session(ORG, "director")).login.status === 200);
  if (bystander && bystander.login.status === 200) rec("S sign-out: another organization's session is untouched", (await bystander.call("GET", "/api/user")).status === 200);
  await api("PATCH", "/api/dev/modules/" + target.id, { id: "enterprise.sessionPolicy", enabled: false });

  /* ── M. modules for all organizations ───────────────────────────────── */
  await nav(page, "enterprise", 1000);
  await tab(page, "Modules", 1500);
  const shownCount = Number(await page.locator("[data-modules-org-count]").textContent());
  rec(`M: Platform → Modules counts the hospitals (${tenants.length}), not the platform organization`, shownCount === tenants.length, String(shownCount));
  const MOD = "directory.favorites";
  dialogs.length = 0;
  await page.locator(`[data-module-all="${MOD}"] button:has-text("Off for all")`).click();
  await page.waitForSelector("[data-modules-result]", { timeout: 15000 });
  const mText = await page.locator("[data-modules-result]").textContent();
  const maps = [];
  for (const t of tenants) maps.push((await api("GET", "/api/dev/modules/" + t.id)).json.modules[MOD]);
  rec("M: the confirm dialog says how many organizations", dialogs.some((d) => d.includes("all " + tenants.length + " organization")), dialogs[0]);
  rec("M: switched off in every hospital on the server", maps.every((v) => v === false) && new RegExp("OFF in " + tenants.length + " of " + tenants.length).test(mText), mText);
  rec("M: the platform organization was not changed", (await api("GET", "/api/modules")).json.modules[MOD] !== false);
  const mAudit = (await api("GET", `/api/dev/audit${Q}&action=module.toggle&limit=1`)).json;
  rec("M: audited in each hospital's own trail", mAudit.rows[0] && mAudit.rows[0].details && mAudit.rows[0].details.id === MOD && mAudit.rows[0].details.all === true, JSON.stringify(mAudit.rows[0] && mAudit.rows[0].details));
  await page.locator(`[data-module-all="${MOD}"] button:has-text("On for all")`).click();
  await sleep(2500);
  const back = [];
  for (const t of tenants) back.push((await api("GET", "/api/dev/modules/" + t.id)).json.modules[MOD]);
  rec("M: …and back on everywhere", back.every((v) => v === true) && /On in \d+ of/.test(await page.locator(`[data-module-all="${MOD}"] [data-module-all-count]`).textContent()));
  // A module an unconfigured integration gates is skipped and reported, not forced.
  await page.locator('[data-module-all="schedule.epic"] button:has-text("On for all")').click();
  await sleep(2500);
  const single = await api("PATCH", "/api/dev/modules/" + target.id, { id: "schedule.epic", enabled: true });
  if (single.status === 409) rec("M: an integration that is not configured is skipped and listed with the reason", (await page.locator("[data-modules-skipped]").count()) === 1 && /integration not configured/.test(await page.locator("[data-modules-skipped]").textContent()));
  else await api("POST", "/api/dev/modules-all", { id: "schedule.epic", enabled: false });

  /* ── B. platform notice ─────────────────────────────────────────────── */
  const hospital = await open(ORG, "chen");
  await tab(page, "Broadcast", 1000);
  const NOTICE = "Maintenance window " + RUN + " tonight 02:00 UTC";
  await page.locator('[data-broadcast-input="message"]').fill(NOTICE);
  dialogs.length = 0;
  await page.locator('[data-platform-broadcast] button:has-text("Send to")').click();
  await page.waitForSelector("[data-broadcast-result]", { timeout: 15000 });
  const bText = await page.locator("[data-broadcast-result]").textContent();
  rec("B: the confirm dialog says how many organizations; the result says where it went", dialogs.some((d) => d.includes(tenants.length + " organization")) && new RegExp("Sent to " + tenants.length + " organization").test(bText), bText);
  let arrived = false;
  for (let i = 0; i < 40 && !arrived; i++) { arrived = await hospital.page.evaluate((t) => (window.DT.getState().broadcasts || []).some((b) => JSON.stringify(b).includes(t)), NOTICE); if (!arrived) await sleep(250); }
  rec("B: the notice arrives on a signed-in hospital user's screen without a reload", arrived);
  const catchUp = await hospital.api("GET", "/api/broadcasts");
  const got = (catchUp.json || []).find((b) => b.message === NOTICE);
  rec("B: …and is in their catch-up list, from “DocTurn”, addressed to them", got && got.senderName === "DocTurn" && got.recipient === true, JSON.stringify(got && { s: got.senderName, r: got.recipient }));
  const platformList = await api("GET", "/api/broadcasts");
  rec("B: nothing was filed as a broadcast of the platform organization", !(platformList.json || []).some((b) => b.message === NOTICE));
  const bAudit = (await api("GET", `/api/dev/audit${Q}&action=broadcast.create&limit=1`)).json.rows[0];
  rec("B: audited in the hospital's trail without the text", bAudit && bAudit.userId === devId && !JSON.stringify(bAudit.details).includes(RUN), JSON.stringify(bAudit && bAudit.details));

  /* ── R. roles & permissions ─────────────────────────────────────────── */
  await page.evaluate((c) => window.DT.actions.selectOrg(c), ORG);
  await nav(page, "permissions", 1800);
  const matrix = (await api("GET", "/api/permissions" + Q)).json;
  const cells = await page.$$eval("[data-perm-cell]", (els) => Object.fromEntries(els.map((e) => [e.getAttribute("data-perm-cell"), e.getAttribute("data-perm-state")])));
  let mismatch = [];
  for (const c of matrix.capabilities) for (const r of matrix.roles) {
    const want = !c.roles.includes(r.id) ? "no" : c.removed.includes(r.id) ? "removed" : "yes";
    if (cells[c.id + ":" + r.id] !== want) mismatch.push(c.id + ":" + r.id);
  }
  rec(`R: the screen is the server's table — ${matrix.capabilities.length} capabilities × ${matrix.roles.length} roles, cell for cell`, matrix.roles.length === 6 && Object.keys(cells).length === matrix.capabilities.length * 6 && mismatch.length === 0, mismatch.slice(0, 5).join(","));
  rec("R: the developer menu has Roles & permissions", await page.evaluate(() => /Roles & permissions/.test(document.body.innerText)));
  const lockedButtons = await page.$$eval("button[data-perm-cell]", (els) => els.map((e) => e.getAttribute("data-perm-cell")).filter((k) => /:(developer|director)$/.test(k)));
  rec("R: the developer and the hospitalist director can never be narrowed (no control offered)", lockedButtons.length === 0, lockedButtons.join(","));
  const erd = await session(ORG, "er.director");
  const sendOk = await erd.call("POST", "/api/broadcasts", { message: "Check " + RUN, severity: "info" });
  dialogs.length = 0;
  await page.locator('button[data-perm-cell="broadcast.send:er_director"]').click();
  await page.waitForSelector('[data-perm-cell="broadcast.send:er_director"][data-perm-state="removed"]', { timeout: 8000 });
  const sendNo = await erd.call("POST", "/api/broadcasts", { message: "Check " + RUN, severity: "info" });
  rec("R: removing “Send a broadcast” from ER director makes the SERVER refuse that hospital user", sendOk.status === 201 && sendNo.status === 403 && sendNo.json.error === "capability_removed" && dialogs.some((d) => d.includes(target.name)), JSON.stringify([sendOk.status, sendNo.json]));
  rec("R: the hospital's own director keeps it", (await (await session(ORG, "director")).call("POST", "/api/broadcasts", { message: "Check " + RUN, severity: "info" })).status === 201);
  const rAudit = (await api("GET", `/api/dev/audit${Q}&action=capability_removed&limit=1`)).json.rows[0];
  rec("R: the removal is in the hospital's audit trail", rAudit && rAudit.details.capability === "broadcast.send" && rAudit.details.role === "er_director" && rAudit.riskLevel === "high");
  // The hospital's own director sees the same matrix for their organization.
  const dirPage = await open(ORG, "director");
  await nav(dirPage.page, "roles", 2000);
  const dirCell = await dirPage.page.locator('[data-perm-cell="broadcast.send:er_director"]').getAttribute("data-perm-state").catch(() => null);
  rec("R: the hospital's director sees the removal on their own Roles screen", dirCell === "removed", String(dirCell));
  await dirPage.ctx.close();
  await page.locator('button[data-perm-cell="broadcast.send:er_director"]').click();
  await page.waitForSelector('[data-perm-cell="broadcast.send:er_director"][data-perm-state="yes"]', { timeout: 8000 });
  rec("R: restoring it gives it back", (await erd.call("POST", "/api/broadcasts", { message: "Check " + RUN, severity: "info" })).status === 201);

  /* ── C. compliance: filters, paging, PHI log, export ────────────────── */
  for (let i = 0; i < 60; i++) await api("GET", "/api/dev/modules/" + target.id); // 60 audited reads → more than one page
  await nav(page, "settings", 1000);
  await tab(page, "Compliance", 2000);
  const totalShown = Number(await page.locator("[data-audit-total]").getAttribute("data-audit-total"));
  const totalSrv = (await api("GET", "/api/dev/audit" + Q + "&limit=1&beforeId=999999999")).json.total;
  rec("C: the count is the server's true total, not a page length", totalShown > 50 && Math.abs(totalSrv - totalShown) <= 2, `shown=${totalShown} server=${totalSrv}`);
  const first = await page.locator("[data-audit-id]").count();
  await page.locator('button:has-text("older")').click();
  await sleep(1500);
  const second = await page.locator("[data-audit-id]").count();
  const idsDesc = await page.$$eval("[data-audit-id]", (els) => els.map((e) => Number(e.getAttribute("data-audit-id"))));
  rec("C: paging — “older” appends the next page, newest first, no duplicates", first === 50 && second > 50 && idsDesc.every((v, i) => i === 0 || v < idsDesc[i - 1]), `${first}→${second}`);
  await page.locator('[data-audit-filter="action"]').fill("module.toggle");
  await page.locator('[data-operator-audit] button:has-text("Apply")').click();
  await sleep(1500);
  const fActions = await page.$$eval("[data-audit-action]", (els) => els.map((e) => e.getAttribute("data-audit-action")));
  const fSrv = (await api("GET", "/api/dev/audit" + Q + "&action=module.toggle&limit=1&beforeId=999999999")).json.total;
  rec("C: “action contains” filters on the server", fActions.length > 0 && fActions.every((x) => x === "module.toggle") && Number(await page.locator("[data-audit-total]").getAttribute("data-audit-total")) === fSrv, `${fActions.length} rows, server ${fSrv}`);
  await page.locator('[data-audit-filter="action"]').fill("");
  await page.locator('[data-audit-filter="risk"]').selectOption("high");
  await page.locator('[data-operator-audit] button:has-text("Apply")').click();
  await sleep(1500);
  const risks = await page.$$eval("[data-audit-risk]", (els) => els.map((e) => e.getAttribute("data-audit-risk")));
  rec("C: the risk filter", risks.length > 0 && risks.every((x) => x === "high"), String(risks.length));
  await page.locator('[data-audit-filter="risk"]').selectOption("");
  await page.locator('[data-audit-filter="userId"]').selectOption(String(devId));
  await page.locator('[data-audit-filter="to"]').fill("2020-01-01");
  await page.locator('[data-operator-audit] button:has-text("Apply")').click();
  await sleep(1500);
  rec("C: user + date range — nothing before 2020", (await page.locator("[data-audit-id]").count()) === 0 && /Nothing matches/.test(await page.locator("[data-operator-audit]").textContent()));
  await page.locator('[data-operator-audit] button:has-text("Clear")').click();
  await sleep(1200);
  await hospital.api("GET", "/api/patients");
  await page.locator('[data-audit-trail="phi"]').click();
  await sleep(1500);
  const phiRows = await page.locator("[data-audit-id]").count();
  const phiSrv = (await api("GET", "/api/dev/audit" + Q + "&trail=phi&limit=1&beforeId=999999999")).json.total;
  rec("C: the PHI-access log is shown, with the server's count", phiRows > 0 && Number(await page.locator("[data-audit-total]").getAttribute("data-audit-total")) === phiSrv, `${phiRows} rows, server ${phiSrv}`);
  await page.locator('[data-audit-trail="audit"]').click();
  await sleep(1200);
  await page.locator('[data-operator-audit] button:has-text("Export CSV")').click();
  await page.waitForSelector("[data-audit-export-note]", { timeout: 8000 });
  rec("C: export is refused while the HOSPITAL's Audit export module is off, and says so", (await page.locator("[data-audit-export-note]").getAttribute("data-audit-export-note")) === "bad" && /Audit export/.test(await page.locator("[data-audit-export-note]").textContent()));
  await api("PATCH", "/api/dev/modules/" + target.id, { id: "enterprise.auditExport", enabled: true });
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 20000 }), page.locator('[data-operator-audit] button:has-text("Export CSV")').click()]);
  const file = await download.path();
  const csv = file ? (await import("node:fs")).readFileSync(file, "utf8") : "";
  await page.waitForSelector('[data-audit-export-note="ok"]', { timeout: 8000 });
  rec("C: with the module on, Export CSV downloads the hospital's trail as a file", /^docturn-audit-/.test(download.suggestedFilename()) && download.suggestedFilename().includes(ORG) && csv.split(/\r?\n/).filter(Boolean).length > 50 && /module\.toggle/.test(csv), download.suggestedFilename());
  const xAudit = (await api("GET", `/api/dev/audit${Q}&action=audit.export&limit=1`)).json.rows[0];
  rec("C: the export itself is audited in the hospital's trail (cross-tenant, high risk)", xAudit && xAudit.riskLevel === "high" && xAudit.details.crossTenant === true);
  await api("PATCH", "/api/dev/modules/" + target.id, { id: "enterprise.auditExport", enabled: false });
  // The platform organization's own trail.
  await nav(page, "enterprise", 900);
  await tab(page, "Compliance", 1800);
  rec("C: Platform → Compliance shows the platform organization's own trail", (await page.locator('[data-operator-audit="DOCTURN"] [data-audit-id]').count()) > 0);

  /* ── K. compliance monitor per hospital ─────────────────────────────── */
  await nav(page, "compliance-monitor", 2500);
  const cmPicker = page.locator("[data-cm-org-picker]");
  const ownControls = await page.locator("[data-control]").count();
  await cmPicker.selectOption(String(target.id));
  await page.waitForSelector(`[data-cm-viewing="${ORG}"]`, { timeout: 8000 });
  await page.waitForSelector("[data-control]", { timeout: 15000 });
  await sleep(500);
  const cmSrv = (await api("GET", "/api/compliance/status" + Q)).json;
  const cmShown = await page.locator("[data-control]").count();
  rec("K: the compliance monitor has an organization picker and shows the chosen hospital's controls", ownControls > 0 && cmShown === cmSrv.controls.length, `${cmShown} shown, server ${cmSrv.controls.length}`);
  rec("K: a hospital's view is read-only for the operator (no Attest, no evidence export)", (await page.locator('main button:has-text("Attest")').count()) === 0 && (await page.locator('main button:has-text("Export evidence pack")').count()) === 0);
  const kAudit = (await api("GET", `/api/dev/audit${Q}&action=compliance_status_read&limit=1`)).json;
  rec("K: reading it is recorded in the hospital's audit trail", kAudit.total >= 1 && kAudit.rows[0].userId === devId);
  const dirCm = await (await session(ORG, "director")).call("GET", "/api/compliance/status?orgId=" + (other ? other.id : 999999));
  rec("K: a hospital director cannot read another organization's status", dirCm.status === 404, String(dirCm.status));

  await hospital.ctx.close();
  await dev.ctx.close();
} catch (err) {
  rec("script ran to the end", false, String((err && err.stack) || err).slice(0, 400));
}

rec("Z: zero CSP violations", csp.length === 0, csp.slice(0, 3).join(" | "));
rec("Z: zero page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
await browser.close();
const fail = results.filter((r) => !r[1]).length;
console.log(`\npass=${results.length - fail} fail=${fail}`);
process.exit(fail ? 1 : 0);
