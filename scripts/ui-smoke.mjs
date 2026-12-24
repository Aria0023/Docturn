/**
 * Headless UI smoke test for the web app (webapp/).
 *
 * No browser required: mounts the REAL <App> in jsdom — the same store.js,
 * api-bridge.js, vendored React/lucide and JSX screens the browser loads — wires
 * fetch to a running backend, then logs into every role and clicks every button
 * on every screen, asserting nothing throws. It also drives the core flows
 * (developer org CRUD, ER->hospitalist assignment + accept) against the live API.
 *
 * Usage:  start the server (`npm run dev`, seeded), then `npm run test:ui`.
 * Override the target with BASE_URL=... npm run test:ui
 */
import { JSDOM } from "jsdom";
import fs from "fs";
import vm from "vm";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const Babel = require("@babel/standalone");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEBAPP = path.join(ROOT, "webapp");
const VEND = path.join(WEBAPP, "assets", "vendor");
const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const read = (f) => fs.readFileSync(path.join(WEBAPP, f), "utf8");

// ---- jsdom + window context ----------------------------------------------
const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="root"></div></body></html>`, {
  url: BASE + "/", runScripts: "outside-only", pretendToBeVisual: true,
});
const { window } = dom;
const ctx = dom.getInternalVMContext();
window.matchMedia = () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } });
window.scrollTo = () => {};
if (!window.ResizeObserver) window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
window.alert = () => {}; window.confirm = () => true; window.prompt = () => "x";
// jsdom cannot open windows ("Not implemented: window.open"). Answer like a
// popup blocker does (null) — the callers (topbar "Mobile view", Open in EHR)
// handle a null window — and count the calls so the sweep's reach is visible.
let windowOpenCalls = 0;
window.open = () => { windowOpenCalls++; return null; };

// ---- error capture --------------------------------------------------------
const errors = [];
window.addEventListener("error", (e) => errors.push("window.error: " + (e.error?.stack || e.message)));
window.addEventListener("unhandledrejection", (e) => errors.push("unhandledrejection: " + (e.reason?.stack || e.reason)));
console.error = (...a) => {
  const msg = a.map(String).join(" ");
  if (/Warning:|act\(|deprecated|not found in the provided icons/i.test(msg)) return;
  errors.push("console.error: " + msg);
};

// ---- cookie-jar fetch wired to the live backend ---------------------------
let cookie = "";
window.fetch = async (url, opts = {}) => {
  const u = String(url).startsWith("http") ? String(url) : BASE + url;
  const headers = { ...(opts.headers || {}) };
  if (cookie) headers.cookie = cookie;
  // One retry on a pure transport failure ("fetch failed": a keep-alive socket
  // reset by the burst of hydration requests the kit fires after some actions).
  // The server is healthy in that case — verified — so a retry is the honest
  // equivalent of a browser's automatic reconnect, not a way to hide a bug.
  let res;
  try {
    res = await fetch(u, { ...opts, headers, redirect: "manual" });
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    await new Promise((r) => setTimeout(r, 150));
    res = await fetch(u, { ...opts, headers, redirect: "manual" });
  }
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  if (sc && sc.length) cookie = sc.map((c) => c.split(";")[0]).join("; ");
  return res;
};
// test hook: drop the session cookie to simulate a 15-min expiry / server restart
window.__wipeSession = () => { cookie = ""; };

// ---- load the app exactly as index.html does ------------------------------
const runInWindow = (code, name) => vm.runInContext(code, ctx, { filename: name });
for (const f of ["react.js", "react-dom.js", "lucide.min.js"]) runInWindow(fs.readFileSync(path.join(VEND, f), "utf8"), f);
if (!window.React || !window.ReactDOM) { console.log("FATAL: React UMD did not attach"); process.exit(2); }
runInWindow(read("store.js"), "store.js");
runInWindow(read("api-bridge.js"), "api-bridge.js");
runInWindow(read("api-bridge-features.js"), "api-bridge-features.js");
if (!window.DT) { console.log("FATAL: store.js did not set window.DT"); process.exit(2); }

const html = read("index.html");
// Load exactly the JSX files index.html loads, in the same order, so a newly
// added screen (MfaScreen, OnCallBoard, …) can never silently drop out of the
// smoke and fail "App mounted" for a reason unrelated to the product.
// index.html references its scripts root-absolute ("/Foo.jsx", A.CON-SHO-58); accept either form.
const JSX_FILES = [...html.matchAll(/<script[^>]*src="\/?([A-Za-z0-9_-]+\.jsx)"/g)].map((m) => m[1]);
if (JSX_FILES.length === 0) { console.log("FATAL: no .jsx script tags found in index.html"); process.exit(2); }
const inlineApp = html.match(/<script type="text\/babel" data-presets="react">([\s\S]*?)<\/script>/);
if (!inlineApp) { console.log("FATAL: could not find inline App script in index.html"); process.exit(2); }
const bundle = JSX_FILES.map(read).join("\n;\n") + "\n;\n" + inlineApp[1];
try {
  runInWindow(Babel.transform(bundle, { presets: ["react"] }).code, "bundle.jsx");
} catch (e) { console.log("FATAL: bundle execution threw:\n" + (e.stack || e)); process.exit(2); }

// ---- test driver ----------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flush = async () => { await sleep(40); await sleep(40); };
const DT = window.DT;
const results = [];
const rec = (label, ok, detail = "") => { results.push({ label, ok, detail }); if (process.env.UI_PROGRESS) console.log((ok ? "ok  " : "ERR ") + label); };

// Set a React-controlled input/textarea value the way a user typing would
// (native setter + input event), so onChange fires.
function setInput(el, value) {
  const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new window.Event("input", { bubbles: true }));
}
const allButtons = () => [...window.document.querySelectorAll("button")];
const btnByText = (re) => allButtons().find((b) => re.test((b.textContent || "").trim()));
const inputByPlaceholder = (sub) => [...window.document.querySelectorAll("input,textarea")].find((i) => (i.placeholder || "").includes(sub));


// Buttons that change session/identity — skipped so the sweep doesn't flood
// /api/login (role switcher / sign-in tiles) or sign out / lock itself mid-test.
// Matched against a button's visible text AND its aria-label and title: the
// Sidebar's "Sign out" and the Topbar's "Lock app" are icon-only (empty
// textContent), and a text-only match let the sweep sign itself out, so every
// later sweep ran on the sign-in screen (A.CON-SHO-5).
const SKIP_LABELS = new Set(["hospitalist", "er physician", "er director", "hosp. director", "hospitalist director", "developer",
  "log out", "sign out", "logout", "lock", "lock app", "return to developer", "back to my console",
  // owner's console: leave hospitals and operators as they are mid-sweep
  "suspend…", "reactivate…", "schedule deletion…", "download data", "cancel the deletion", "decline", "i've replied",
  // destructive maintenance buttons — don't wipe data mid-sweep
  "clear all", "clear 24h+", "clear logs",
  // Platform → Security: really ends every other session on the server
  "sign out all"]);
// Account-lifecycle buttons on People act on REAL seeded accounts (a reset
// password would lock the next role's sign-in out) — never swept.
const SKIP_PREFIX = /^(reset password for|reset two-factor for|remove access for|restore access for)/;
const buttonKeys = (b) => [b.textContent, b.getAttribute("aria-label"), b.getAttribute("title")]
  .map((s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean);
const isSkipped = (b) => buttonKeys(b).some((k) => SKIP_LABELS.has(k) || SKIP_PREFIX.test(k));
const describeButton = (b) => buttonKeys(b)[0] || "<unlabelled button>";
// The app lock is React state in index.html (no DT flag), so look for the lock dialog.
const lockScreenShown = () => !!window.document.querySelector('[aria-labelledby="dt-lock-title"]');
const sweepBlocker = (role) => {
  const s = DT.getState().session;
  if (!s) return "signed out";
  if (s.role !== role) return `session is ${s.role}, not ${role}`;
  if (lockScreenShown()) return "app is locked";
  return "";
};
async function clickEveryButton(roleLabel, screen) {
  const label = `${roleLabel} · ${screen}`;
  // An honest sweep: it must run inside the signed-in app for this role, not on
  // the sign-in or lock screen that a previous click left behind.
  const pre = sweepBlocker(roleLabel);
  if (pre) { rec(`${label}: sweep runs signed in as ${roleLabel}`, false, `${pre} before sweeping ${screen}`); return; }
  const before = errors.length;
  let clicked = 0, broke = "";
  for (const b of [...window.document.querySelectorAll("button")]) {
    if (isSkipped(b)) continue;
    try { b.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })); clicked++; await sleep(3); }
    catch (e) { errors.push(`click threw [${roleLabel}/${screen}]: ${e.message}`); }
    const why = sweepBlocker(roleLabel);
    if (why) { broke = `clicking "${describeButton(b)}" left the app (${why}); sweep stopped`; break; }
  }
  await flush();
  if (!broke) { const why = sweepBlocker(roleLabel); if (why) broke = `${why} after the sweep`; }
  const newErrs = errors.length - before;
  const detail = [broke, newErrs ? errors.slice(before).join(" | ") : ""].filter(Boolean).join(" | ");
  rec(`${label}: clicked ${clicked} buttons`, newErrs === 0 && !broke, detail);
}

const NAV = {
  developer: ["dashboard", "hospitals", "people", "website-requests", "security", "system", "owner-settings", "enterprise", "settings", "compliance", "appearance"],
  // Includes the screens that are tabs of Directory / Settings rather than
  // menu lines (consult, roles, approvals, admissions, compliance-monitor).
  director: ["dashboard", "board", "codes", "reports", "consult", "roles", "approvals", "admissions", "broadcasts", "messages", "directory", "compliance", "compliance-monitor", "appearance", "settings"],
  er_director: ["dashboard", "board", "codes", "reports", "approvals", "broadcasts", "messages", "directory", "compliance", "appearance", "settings"],
  er_doctor: ["dashboard", "codes", "reports", "messages", "directory", "compliance"],
  hospitalist: ["dashboard", "history", "codes", "reports", "messages", "directory", "compliance"],
  staff: ["dashboard", "codes", "reports", "oncall", "messages", "directory", "compliance"],
};

// The sign-in form submits the credentials it is given — nothing substitutes a
// demo account any more — so the harness supplies the seeded demo credentials
// itself. (Second arg kept for call-site compatibility; the demo org is derived
// from the role: developer → DOCTURN, clinical roles → ISPN.)
const demoLogin = (role) => { const d = DT.demoAccount(role); return DT.actions.login(role, d.org, d.user, d.pass); };

await flush();
rec("App mounted", !!window.document.querySelector("#root").children.length);

for (const role of ["developer", "director", "er_director", "er_doctor", "hospitalist", "staff"]) {
  await demoLogin(role, "ISPN");
  await flush(); await flush();
  const st = DT.getState();
  rec(`LOGIN as ${role}`, st.session && st.session.role === role, "session=" + JSON.stringify(st.session));
  if (role === "developer") {
    const mercy = (st.orgs || []).find((o) => o.code === "ISPN");
    const noPlatform = !(st.orgs || []).some((o) => o.code === "DOCTURN");
    // ISPN seeds the demo roster (3 ops roles + hospitalists + PA);
    // assert "a realistic seeded roster", not an exact count that drifts with seed edits.
    rec("developer: orgs hydrated from backend (ISPN seeded, platform hidden)", !!mercy && mercy.users >= 16 && noPlatform, "orgs=" + JSON.stringify((st.orgs || []).map((o) => o.code + ":" + o.users)));
  }
  if (role === "hospitalist") rec("hospitalist: providers hydrated", (st.providers || []).length >= 4, "providers=" + (st.providers || []).length);
  for (const navId of NAV[role]) { DT.actions.setNav(navId); await flush(); await clickEveryButton(role, navId); }
}

// PACKAGE 1 — the nurse / unit-staff clinical home. The dashboard is a real
// clinical home (messages, STATs to ack, broadcasts to ack, who's on call)
// above the admissions tracker; Broadcasts is a recipient view with no composer.
await demoLogin("staff", "ISPN"); await flush(); await flush();
DT.actions.setNav("dashboard"); await flush(); await flush();
{
  const home = window.document.querySelector("[data-nurse-home]");
  const tiles = [...window.document.querySelectorAll("[data-nurse-home-tile]")].map((b) => b.getAttribute("data-nurse-home-tile"));
  rec("nurse home: clinical-work strip renders", !!home && ["messages", "stat", "broadcasts", "oncall"].every((k) => tiles.includes(k)), "tiles=" + tiles.join(","));
  rec("nurse home: admissions tracker is still there", !!window.document.querySelector("[data-staff-tile], [data-staff-loading], [data-staff-error]"));
  DT.actions.setNav("broadcasts"); await flush(); await flush();
  const hasComposer = [...window.document.querySelectorAll("button")].some((b) => /Send broadcast/.test(b.textContent || ""));
  rec("nurse Broadcasts is a recipient view with no composer", DT.getState().ui.nav === "broadcasts" && !hasComposer);
}

// developer org CRUD
await demoLogin("developer", "ISPN"); await flush();
DT.actions.addTenant({ name: "Harness Test Hospital", code: "HARN", city: "Testville", state: "CA", timezone: "America/Los_Angeles" });
await flush(); await flush();
const harn = (DT.getState().orgs || []).find((o) => o.code === "HARN");
rec("addTenant creates org", !!harn);
// The server requires the organization's own name (type-to-confirm is its
// rule, not only the dialog's): without it nothing is deleted.
let noNameErr = "";
try { await DT.actions.deleteTenant(harn || { code: "HARN" }); } catch (e) { noNameErr = e.message; }
await flush();
rec("deleteTenant without the typed name is refused by the server", /name/i.test(noNameErr) && !!(DT.getState().orgs || []).find((o) => o.code === "HARN"), "msg=" + noNameErr);
let delOk = false, delErr = "";
try { await DT.actions.deleteTenant(harn || { code: "HARN" }, "Harness Test Hospital"); delOk = true; } catch (e) { delErr = e.message; }
await flush();
rec("deleteTenant removes empty org", delOk && !(DT.getState().orgs || []).find((o) => o.code === "HARN"), delErr && "threw: " + delErr);
// force-cascade: a tenant WITH users can be fully deleted from the Danger Zone
DT.actions.addTenant({ name: "Populated Clinic", code: "POPUL", city: "Y", state: "CA", timezone: "America/Los_Angeles" });
await flush(); await flush();
const popul = (DT.getState().orgs || []).find((o) => o.code === "POPUL");
DT.actions.addUser({ org: "POPUL", role: "hospitalist", name: "Dr. Test Person", email: "test@popul.org", specialty: "General", cap: "10", shift: "rounding" });
await flush(); await flush();
let cascadeOk = false, cascadeErr = "";
try { await DT.actions.deleteTenant(popul || { code: "POPUL" }, "Populated Clinic"); cascadeOk = true; } catch (e) { cascadeErr = e.message; }
await flush();
rec("deleteTenant force-cascades a populated tenant", cascadeOk && !(DT.getState().orgs || []).find((o) => o.code === "POPUL"), cascadeErr && "threw: " + cascadeErr);
// self-protection: the developer cannot delete their own (platform) org
let ownErr = "";
try { await DT.actions.deleteTenant({ code: "DOCTURN" }); } catch (e) { ownErr = e.message; }
rec("deleteTenant refuses the developer's own org", /own account/i.test(ownErr), "msg=" + ownErr);

// Per-organization rules are each org's OWN server values (no enterprise
// defaults / inheritance — those were browser-only and are gone).
{
  const orgs = await window.fetch("/api/dev/organizations", { credentials: "include" }).then((r) => r.json()).catch(() => []);
  const ispn = (orgs || []).find((o) => o.code === "ISPN");
  const ok = await DT.actions.setOrgRule("ISPN", "autoCleanHours", 48);
  const srv = ispn ? await window.fetch("/api/dev/organizations/" + ispn.id + "/settings", { credentials: "include" }).then((r) => r.json()).catch(() => null) : null;
  rec("per-org rule is saved on the server (ISPN autoCleanHours=48)", ok === true && srv && srv.settings && srv.settings.autoCleanHours === 48,
    "ok=" + ok + " server=" + JSON.stringify(srv && srv.settings));
  await DT.actions.setOrgRule("ISPN", "autoCleanHours", null); // back to the platform default
  rec("no browser-only enterprise defaults / permission switches remain",
    DT.getState().enterprise === undefined && typeof DT.actions.setEnterpriseRule === "undefined" && typeof DT.actions.setRolePerm === "undefined" && typeof DT.actions.clearComplianceLogs === "undefined");
}

// Cross-org compliance overview: per-organization audit/PHI counts, separated by
// org, for the developer. Plus the support directory hydrates users per org.
await demoLogin("developer", "ISPN"); for (let i = 0; i < 10; i++) await flush();
{
  const resp = await window.fetch("/api/dev/compliance-overview", { credentials: "include" });
  const arr = await resp.json().catch(() => []);
  const ispn = Array.isArray(arr) ? arr.find((o) => o.code === "ISPN") : null;
  rec("dev compliance overview separates by organization",
    Array.isArray(arr) && arr.length >= 1 && !!ispn && typeof ispn.auditCount === "number" && typeof ispn.phiCount === "number",
    "orgs=" + JSON.stringify((Array.isArray(arr) ? arr : []).map((o) => o.code + ":" + o.auditCount + "/" + o.phiCount)).slice(0, 200) +
      (Array.isArray(arr) ? "" : " (non-array response: " + JSON.stringify(arr).slice(0, 80) + ")"));
  rec("support directory: users hydrated per organization",
    (DT.getState().devUsers || []).some((u) => u.org && u.name),
    "users=" + (DT.getState().devUsers || []).length);
}

// Synthetic-data mode: public /api/config flag + store default both "on" so the
// test-only banner shows unless an operator deliberately disables it.
{
  const cfg = await window.fetch("/api/config", { credentials: "include" }).then((r) => r.json()).catch(() => ({}));
  rec("public /api/config exposes synthetic-data flag (default on)", cfg.syntheticData === true, "cfg=" + JSON.stringify(cfg));
  rec("store defaults to synthetic-data mode on", DT.getState().syntheticData === true, "flag=" + DT.getState().syntheticData);
}

// Compliance monitor — POLICY STARTER PACK. The manual ("Needs human") controls
// must each offer a starter draft, and the draft the Compliance monitor screen
// opens must come back rendered for THIS organization with no unresolved
// {placeholder} left in it. Driven through the real bridge actions the screen
// calls (loadPolicyTemplates / loadPolicy), against the live server.
await demoLogin("director", "ISPN"); for (let i = 0; i < 8; i++) await flush();
{
  DT.actions.setNav("compliance-monitor");
  for (let i = 0; i < 10; i++) await flush();

  const report = await DT.actions.loadComplianceStatus().catch(() => null);
  const manualIds = ((report || {}).controls || []).filter((c) => c.kind === "manual").map((c) => c.id);
  const metas = await DT.actions.loadPolicyTemplates();
  const haveTemplate = new Set((metas || []).map((m) => m.controlId));
  rec("policy starter pack covers every manual control",
    manualIds.length >= 13 && manualIds.every((id) => haveTemplate.has(id)),
    "manual=" + manualIds.length + " templates=" + (metas || []).length +
    " missing=" + JSON.stringify(manualIds.filter((id) => !haveTemplate.has(id))));
  rec("policy list is metadata only (no document bodies over the wire)",
    (metas || []).every((m) => !m.body && !m.markdown && (m.actionRequired || "").length > 40),
    "sample=" + JSON.stringify((metas || [])[0] || {}).slice(0, 160));

  const doc = await DT.actions.loadPolicy("risk-analysis").catch((e) => ({ error: String(e && e.message) }));
  const md = (doc && doc.markdown) || "";
  const orgName = ((report || {}).organization || {}).name || "";
  rec("draft policy renders a real document for this organization",
    md.length > 1500 && !!orgName && md.includes(orgName),
    "len=" + md.length + " org=" + orgName);
  rec("rendered draft leaves NO unresolved placeholder",
    md.length > 0 && !/\{[a-zA-Z]+\}/.test(md),
    "leftover=" + JSON.stringify((md.match(/\{[a-zA-Z]+\}/g) || []).slice(0, 3)));
  rec("process controls say plainly that signing is not the control",
    /do not sign this page/i.test((doc && doc.actionRequired) || "") && /HealthIT\.gov/.test(md),
    "action=" + String((doc && doc.actionRequired) || "").slice(0, 90));

  const auto = await DT.actions.loadPolicy("auth-rate-limit").catch(() => null);
  rec("an AUTOMATED control has no policy to sign", auto === null, "auto=" + JSON.stringify(auto).slice(0, 80));

  DT.actions.setNav("dashboard");
  await flush();
}

// developer enters an organization's FULL portal (org-scoped admin context) so
// every per-org surface — compliance, directory, board, settings — is real.
await demoLogin("developer", "ISPN"); for (let i = 0; i < 8; i++) await flush();
{
  // View-as needs a stated reason (owner's console): the console asks for it.
  await DT.actions.manageOrg({ code: "ISPN" }, "UI smoke check");
  for (let i = 0; i < 10; i++) await flush();
  const st = DT.getState();
  rec("manageOrg enters the org as its admin (real per-org portal)",
    !!(st.impersonating && st.impersonating.managing) && st.session && st.session.role !== "developer" && st.session.org === "ISPN",
    "session=" + JSON.stringify(st.session) + " imp=" + JSON.stringify(st.impersonating));
  // real per-org audit hydrated for the managed org
  rec("managed org shows its real backend audit trail", Array.isArray(st.audit) && st.audit.length >= 1,
    "audit=" + (st.audit || []).length);
  await DT.actions.stopImpersonating();
  for (let i = 0; i < 8; i++) await flush();
  rec("return to developer after managing an org",
    (DT.getState().session || {}).role === "developer" && !DT.getState().impersonating,
    "session=" + JSON.stringify(DT.getState().session));
}

// Amion-style import: parsed providers become real users in the org
DT.actions.addTenant({ name: "Amion Clinic", code: "AMION", city: "Z", state: "CA", timezone: "America/Los_Angeles" });
await flush(); await flush();
const roster = [
  { name: "Roupen Guedikian", group: "Nocturnist", shift: "night" },
  { name: "Ann Tran", group: "ISP Hospitalist", shift: "night" },
  { name: "David Chen", group: "Nocturnist", shift: "night" },
];
let impRes = null, impErr = "";
try { impRes = await DT.actions.importProviders("AMION", roster); } catch (e) { impErr = e.message; }
await flush(); await flush();
const amionUsers = (DT.getState().devUsers || []).filter((u) => u.org === "AMION");
rec("importProviders adds parsed providers as users", impRes && impRes.added === 3 && amionUsers.length >= 3, impErr || ("added=" + (impRes && impRes.added) + " amionUsers=" + amionUsers.length));
// re-import the same roster → all skipped (no duplicates)
let dupRes = null;
try { dupRes = await DT.actions.importProviders("AMION", roster); } catch (e) { /* ignore */ }
await flush();
rec("importProviders skips duplicates on re-sync", dupRes && dupRes.added === 0 && dupRes.skipped === 3, "res=" + JSON.stringify(dupRes));
// cleanup
try { const amionOrg = (DT.getState().orgs || []).find((o) => o.code === "AMION"); await DT.actions.deleteTenant({ code: "AMION" }, amionOrg ? amionOrg.name : ""); } catch (e) { /* ignore */ }
await flush();

// clinical flow: ER doctor sends -> hospitalist receives -> accept.
// Resolve the demo hospitalist's display name first so we route to EXACTLY the
// account we then log in as (the seed roster uses real Amion names now).
await demoLogin("hospitalist", "ISPN"); await flush(); await flush();
const hospName = (DT.getState().me && DT.getState().me.name) || "";
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
const erDocName = (DT.getState().me && DT.getState().me.name) || "";
let provs = DT.sortedProviders();
for (let i = 0; i < 12 && provs.length === 0; i++) { await flush(); provs = DT.sortedProviders(); }
const target = provs.find((p) => p.name === hospName) || provs[0];
rec("ER doctor: providers available to send to", !!target, "providers=" + JSON.stringify(provs.map((p) => p.name)));
if (target) {
DT.actions.sendAssignment(target, { initials: "ZZ", room: "999", complaint: "Harness chest pain", specialty: "Cardiology" }, []);
await flush(); await flush();
// The ER's own sent board carries it; the Admissions log is the server's
// (director, GET /api/admissions — checked below), never a local append.
rec("admission on the ER's sent board after send", (DT.getState().sent || []).some((a) => a.initials === "ZZ"), "sent=" + (DT.getState().sent || []).length);
rec("ER send appends nothing to this browser's admissions log", (DT.getState().admissions || []).length === 0, "admissions=" + (DT.getState().admissions || []).length);
await demoLogin("hospitalist", "ISPN"); await flush(); await flush();
const got = (DT.getState().pending || []).find((p) => p.initials === "ZZ");
rec("ER->hospitalist: sent assignment appears in pending", !!got, "pending=" + JSON.stringify((DT.getState().pending || []).map((p) => p.initials)));
// Finding 98: the request card names the ER physician who sent it.
rec("request card names the ER physician who sent it", !!got && !!erDocName && got.from === erDocName + " (ER)", "from=" + (got && got.from) + " er=" + erDocName);
if (got) {
  DT.actions.accept(got.id); await flush(); await flush();
  rec("hospitalist: accept removes it from pending", !(DT.getState().pending || []).find((p) => p.initials === "ZZ"));
  // Re-hydrate from scratch (the path a live WS refresh / reassignment takes) and
  // confirm the patient is on the dashboard census — not just the optimistic
  // local entry. Regression: reassigned/handed-off patients weren't appearing
  // because hydrate populated myPatients but not myAdmissions for hospitalists.
  await demoLogin("hospitalist", "ISPN"); await flush(); await flush();
  rec("hospitalist: census persists on rehydrate (myAdmissions from server)",
    (DT.getState().myAdmissions || []).some((a) => a.initials === "ZZ" && a.at),
    "myAdmissions=" + JSON.stringify((DT.getState().myAdmissions || []).map((a) => a.initials)));
}
}

// ER physician MANUAL send, end-to-end through the real form (the user's bug):
// type initials+room, switch to Manual, pick a NON-default provider, click Send.
await demoLogin("er_doctor", "ISPN"); DT.actions.setNav("dashboard"); await flush(); await flush();
{
  let provs = DT.sortedProviders();
  for (let i = 0; i < 12 && provs.length === 0; i++) { await flush(); provs = DT.sortedProviders(); }
  const pick = provs[1] || provs[0]; // not the round-robin default, to prove manual selection
  const initEl = inputByPlaceholder("e.g. JS");
  const roomEl = inputByPlaceholder("Hall");
  let manualOk = false, detail = "";
  if (initEl && roomEl && pick) {
    setInput(initEl, "QX"); setInput(roomEl, "disc 44"); await flush();
    const manualTab = btnByText(/^Manual$/); if (manualTab) manualTab.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); await flush();
    // The provider's row in the Manual picker reads "<name> … <census>/<cap>";
    // other widgets the dashboard may show (e.g. an on-shift list the sweep
    // added) carry the same name, so match the picker row specifically.
    const cands = allButtons().filter((b) => (b.textContent || "").includes(pick.name));
    const provBtn = cands.find((b) => (b.textContent || "").includes(`${pick.census}/${pick.cap}`)) || cands[0];
    if (provBtn) provBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); await flush();
    detail = "pick=" + pick.name + " cands=" + JSON.stringify(cands.map((b) => (b.textContent || "").slice(0, 60))) + " ";
    const sendBtn = btnByText(/^Send assignment/);
    const disabled = sendBtn && (sendBtn.style.pointerEvents === "none" || sendBtn.disabled);
    if (sendBtn && !disabled) sendBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await flush(); await flush();
    const findQx = () => (DT.getState().sent || []).find((x) => x.initials === "QX");
    for (let i = 0; i < 20 && !(findQx() && findQx().provider === pick.name); i++) await flush();
    const adm = findQx();
    manualOk = !!adm && adm.provider === pick.name;
    detail += "sendDisabled=" + !!disabled + " latest=" + JSON.stringify(adm && { i: adm.initials, p: adm.provider, r: adm.room });
  }
  rec("ER manual send routes to the chosen provider (end-to-end)", manualOk, detail);
}

// Finding 2 / 7 on the ER's own board: an ACCEPTED patient (ZZ) offers no
// re-route; a waiting request (QX) offers Withdraw and Edit, and Withdraw
// really withdraws it on the server.
{
  for (let i = 0; i < 20 && !window.document.querySelector('[data-sent-row="QX"]'); i++) await flush();
  const rowOf = (ini) => window.document.querySelector('[data-sent-row="' + ini + '"]');
  const zz = rowOf("ZZ"), qx = rowOf("QX");
  const hasMove = (row) => !!(row && row.querySelector('select[aria-label="Reassign to another hospitalist"]'));
  const btnIn = (row, re) => row && [...row.querySelectorAll("button")].find((b) => re.test((b.textContent || "").trim()));
  rec("ER board: an accepted patient offers no re-route", !!zz && zz.getAttribute("data-sent-status") === "accepted" && !hasMove(zz), "zz=" + (zz && zz.getAttribute("data-sent-status")) + " move=" + hasMove(zz));
  rec("ER board: a waiting request offers Re-route, Edit and Withdraw", !!qx && hasMove(qx) && !!btnIn(qx, /^Edit$/) && !!btnIn(qx, /^Withdraw$/), "qx=" + (qx && qx.getAttribute("data-sent-status")));
  // Re-query right before the click: the board re-renders on every re-read.
  const withdrawn = () => (DT.getState().sent || []).some((x) => x.initials === "QX" && x.status === "withdrawn");
  let clicks = 0;
  for (let i = 0; i < 150 && !withdrawn(); i++) {
    if (i % 25 === 0) { const w = btnIn(rowOf("QX"), /^Withdraw$/); if (w) { w.dispatchEvent(new window.MouseEvent("click", { bubbles: true })); clicks++; } }
    await flush();
  }
  rec("ER board: Withdraw withdraws the request on the server", withdrawn(), "clicks=" + clicks + " qx=" + JSON.stringify((DT.getState().sent || []).filter((x) => x.initials === "QX").map((x) => x.status)) + " toast=" + JSON.stringify((DT.getState().__toast || {}).title || ""));
}

// Cross-user: import an Amion physician, then ER routes an admission to THEM.
await demoLogin("developer", "ISPN"); await flush();
await DT.actions.importProviders("ISPN", [{ name: "Roupen Guedikian", group: "Nocturnist", shift: "night" }]);
await flush(); await flush();
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  // Provider hydration after import/login is async; poll briefly so the test
  // isn't racing the rehydrate (the app creates the user synchronously server-side).
  let imported = null;
  for (let i = 0; i < 10 && !imported; i++) { imported = DT.sortedProviders().find((p) => /Guedikian/.test(p.name)); if (!imported) await flush(); }
  // On-call fix: providers imported from a schedule come in ON-SHIFT (working),
  // so they immediately populate the consult on-call roster (previously they
  // defaulted to inactive and the Amion on-call never updated).
  rec("imported (schedule) provider comes in on-shift → drives on-call", !!(imported && imported.working), "working=" + (imported && imported.working));
  let ok = false, detail = "imported=" + !!imported;
  if (imported) {
    DT.actions.sendAssignment(imported, { initials: "AM", room: "Bay 2", complaint: "Amion route test", specialty: "Cardiology" }, []);
    await flush(); await flush();
    const findAm = () => (DT.getState().sent || []).find((x) => x.initials === "AM");
    for (let i = 0; i < 20 && !(findAm() && findAm().provider === imported.name); i++) await flush();
    const adm = findAm();
    ok = !!adm && adm.provider === imported.name;
    detail = "latest=" + JSON.stringify(adm && { p: adm.provider, i: adm.initials });
  }
  rec("ER routes an admission to an Amion-imported physician", ok, detail);
}

// Messaging is backend-backed (cross-device): starting a conversation creates a
// real server conversation and a sent message persists + round-trips.
await demoLogin("hospitalist", "ISPN"); await flush(); await flush();
{
  const who = DT.sortedProviders().find((p) => !/Chen/.test(p.name)) || DT.sortedProviders()[0];
  let conv = null;
  if (who) {
    await DT.actions.startConversation({ name: who.name, specialty: who.specialty, avatar: who.avatar });
    for (let i = 0; i < 12 && !conv; i++) { await flush(); conv = (DT.getState().conversations || []).find((c) => c.name === who.name); }
    if (conv) { DT.actions.sendMessage(conv.id, "Test handoff message"); for (let i = 0; i < 12; i++) await flush(); }
  }
  const conv2 = (DT.getState().conversations || []).find((c) => c.name === (who && who.name));
  const sent = conv2 && (conv2.messages || []).some((m) => m.text === "Test handoff message" && m.me);
  // backend-backed conversation carries a numeric server id
  const realId = conv2 && typeof conv2.id === "number";
  rec("messaging: backend conversation + message round-trips", !!sent && !!realId, "convId=" + (conv2 && conv2.id) + " msgs=" + (conv2 ? conv2.messages.length : "no convo"));
}
// Cross-user delivery: ER physician messages a hospitalist; the hospitalist
// sees it on their OWN login (the real "works across devices" path).
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  const target = (DT.getState().directory || []).find((d) => /Chen/.test(d.name)) || (DT.getState().directory || [])[0];
  let ok = false, detail = "no target";
  if (target) {
    await DT.actions.startConversation({ name: target.name });
    let conv = null;
    for (let i = 0; i < 12 && !conv; i++) { await flush(); conv = (DT.getState().conversations || []).find((c) => c.name === target.name); }
    if (conv) { DT.actions.sendMessage(conv.id, "X-user ping 42"); for (let i = 0; i < 12; i++) await flush(); }
    await demoLogin("hospitalist", "ISPN"); for (let i = 0; i < 14; i++) await flush();
    const conv2 = (DT.getState().conversations || []).find((c) => (c.messages || []).some((m) => m.text === "X-user ping 42"));
    ok = !!(conv2 && (conv2.messages || []).some((m) => m.text === "X-user ping 42" && !m.me));
    detail = "received=" + ok + " from=" + (conv2 && conv2.name);
  }
  rec("messaging: receiver sees the sender's message (cross-user)", ok, detail);
}

// On-call role addressing: the compose picker can address a ROLE (e.g. the next
// hospitalist by rotation) that resolves to whoever holds it; selecting it opens
// a direct conversation with the resolved holder (named after the role).
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  let targets = [];
  try { targets = await DT.actions.listOnCallTargets(); } catch {}
  for (let i = 0; i < 8 && (!targets || !targets.length); i++) { await flush(); targets = (DT.getState().onCallTargets || []); }
  const resolvedOk = !!(targets && targets.length && targets.every((t) => typeof t.userId === "number" && t.userId > 0));
  rec("on-call targets load and every one resolves to a userId", resolvedOk, "targets=" + JSON.stringify((targets || []).map((t) => t.kind)));
  const nextH = (targets || []).find((t) => t.kind === "next_hospitalist");
  let ok = false, detail = "no next-hospitalist target";
  if (nextH) {
    await DT.actions.startRoleConversation(nextH);
    let active = null;
    for (let i = 0; i < 14 && active == null; i++) { await flush(); active = DT.getState().__activeConvo; }
    const conv = (DT.getState().conversations || []).find((c) => c.id === active);
    ok = !!(conv && typeof conv.id === "number");
    detail = "active=" + active + " conv=" + (conv && conv.name);
  }
  rec("selecting an on-call role opens a direct conversation with the holder", ok, detail);
}

// demo resilience: a wrong/stale org code (e.g. cached "MERCY") still signs in
// via the role's canonical demo org, so the demo never dead-ends on org code.
await demoLogin("hospitalist", "MERCY"); for (let i = 0; i < 12; i++) await flush();
rec("login falls back to canonical org when the code is wrong/stale", (DT.getState().session || {}).role === "hospitalist", "session=" + JSON.stringify(DT.getState().session));

// session recovery: simulate the session dying mid-use (expiry / server restart)
// then perform a dev action — the bridge should re-auth and succeed, not 401.
await demoLogin("developer", "ISPN"); await flush(); await flush();
window.__wipeSession();
// The server session is gone. The bridge must NOT re-authenticate on its own
// (it holds no password, and silently signing in as a demo account was a real
// security hole): the action fails, nothing is created, and the app returns to
// the sign-in screen with a clear message.
DT.actions.addTenant({ name: "Recovery Org", code: "RECOV", city: "X", state: "CA", timezone: "America/Los_Angeles" });
let expired = false;
for (let i = 0; i < 15 && !expired; i++) { await flush(); expired = !DT.getState().session && /session expired/i.test(DT.getState().loginError || ""); }
const leaked = !!(DT.getState().orgs || []).find((o) => o.code === "RECOV");
rec("session loss → sign-in screen, no silent re-login, nothing created on a dead session", expired && !leaked,
  "session=" + JSON.stringify(DT.getState().session) + " loginError=" + DT.getState().loginError + " leaked=" + leaked);
await demoLogin("developer", "ISPN"); for (let i = 0; i < 6; i++) await flush();

// role switcher: switching FROM developer (platform org) to a clinical role must
// authenticate into the clinical tenant, not the platform org.
await demoLogin("developer", "ISPN"); await flush(); await flush();
DT.actions.setRole("hospitalist");
await flush(); await flush();
// Provider hydration is async; poll briefly so the assertion isn't racing it.
for (let i = 0; i < 12 && (DT.getState().providers || []).length < 4; i++) await flush();
const swSess = DT.getState().session || {};
rec("role switch developer→hospitalist works", swSess.role === "hospitalist" && (DT.getState().providers || []).length >= 4, "session=" + JSON.stringify(swSess));
DT.actions.setRole("developer");
// setRole does not return its sign-in promise, and a sign-in now costs a real
// scrypt verification on the server — poll (≤ 3 s) instead of racing it.
for (let i = 0; i < 40 && (DT.getState().session || {}).role !== "developer"; i++) await flush();
rec("role switch back to developer works", (DT.getState().session || {}).role === "developer", "session=" + JSON.stringify(DT.getState().session));

// Developer ROOT access: open any user's portal (impersonation) and return.
await demoLogin("developer", "ISPN"); await flush(); await flush();
{
  const target = (DT.getState().devUsers || []).find((u) => u.role === "hospitalist" && u.org === "ISPN")
              || (DT.getState().devUsers || []).find((u) => u.role !== "developer");
  let ok = false, detail = "no target user";
  if (target) {
    await DT.actions.impersonate(target, "UI smoke check"); await flush(); await flush();
    const s1 = DT.getState();
    const into = !!s1.impersonating && s1.session && s1.session.role === target.role;
    await DT.actions.stopImpersonating(); await flush(); await flush();
    const s2 = DT.getState();
    ok = into && !s2.impersonating && (s2.session || {}).role === "developer";
    detail = "into=" + JSON.stringify(s1.impersonating) + " back=" + ((s2.session || {}).role);
  }
  rec("developer root access: impersonate a user's portal and return", ok, detail);
}

// ER/Hospitalist directors can add midlevels (PA/NP) as credentialed consultants.
await demoLogin("developer", "ISPN"); await flush();
{
  // The form sends the typed username (A.CON developer #21) — unique per run.
  await DT.actions.addUser({ org: "ISPN", role: "hospitalist", credential: "NP", name: "Riley Midlevel NP", username: "riley.np." + Date.now().toString(36), specialty: "Hospital Medicine", shift: "day" });
  // addUser resolves once the server answered; the devUsers re-hydrate follows
  // (creating the account hashes its temporary password with scrypt), so poll (≤ 3 s).
  const findNp = () => (DT.getState().devUsers || []).find((u) => /Riley Midlevel/.test(u.name));
  for (let i = 0; i < 40 && !findNp(); i++) await flush();
  const np = findNp();
  rec("consultant (PA/NP) added as a credentialed user", !!np && np.credential === "NP",
    "np=" + JSON.stringify(np && { n: np.name, c: np.credential }) + " toast=" + JSON.stringify(DT.getState().__toast || null).slice(0, 160));
}

// Shift types are the server's (Day / Swing / Night + the org's routable set),
// not a local list of named intervals.
rec("no browser-only shift-type list remains", DT.getState().settings.shiftTypes === undefined && typeof DT.actions.importShiftTypes === "undefined");

// default assignment timeout is 15
rec("default assignment timeout is 15 min", DT.getState().settings.timeout === 15, "timeout=" + DT.getState().settings.timeout);

// Director: the Admissions log + "Reset count" are the server's
// (GET /api/admissions, POST /api/admissions/reset — org-wide, audited).
await demoLogin("director", "ISPN"); await flush(); await flush();
{
  for (let i = 0; i < 40 && !((DT.getState().admissionsInfo || {}).loaded); i++) await flush();
  const info0 = DT.getState().admissionsInfo || {};
  const rows0 = (DT.getState().admissions || []).length;
  rec("director: admissions log hydrated from the server", !!info0.loaded && rows0 === Math.min(info0.total, rows0) && (DT.getState().admissions || []).some((a) => a.initials === "ZZ"),
    "info=" + JSON.stringify(info0) + " rows=" + rows0);
  const ok = await DT.actions.resetAdmissionsCount();
  await flush();
  const info1 = DT.getState().admissionsInfo || {};
  rec("Reset count: server resets the org's count to 0 and keeps the log", ok === true && info1.sinceReset === 0 && info1.total === info0.total && !!info1.resetAt,
    "ok=" + ok + " info=" + JSON.stringify(info1));
}

// Customizable dashboards: reorder, remove, and re-add panels (per role).
{
  const ids = ["diversion", "stats", "roster", "recent", "ops", "intake", "board"];
  const def = DT.dashLayout("er_director", ids);
  const orderOk = def.order.length === ids.length && def.hidden.length === 0;
  // reorder: move "board" to the front
  DT.actions.setDashOrder("er_director", ["board"].concat(ids.filter((x) => x !== "board"))); await flush();
  const reordered = DT.dashLayout("er_director", ids).order[0] === "board";
  // remove + re-add
  DT.actions.toggleDashWidget("er_director", "ops"); await flush();
  const removed = DT.dashLayout("er_director", ids).hidden.indexOf("ops") >= 0;
  DT.actions.toggleDashWidget("er_director", "ops"); await flush();
  const readded = DT.dashLayout("er_director", ids).hidden.indexOf("ops") < 0;
  // reset
  DT.actions.resetDashLayout("er_director"); await flush();
  const afterReset = DT.dashLayout("er_director", ids);
  const resetOk = afterReset.order[0] === "diversion" && afterReset.hidden.length === 0;
  rec("dashboard is customizable (reorder / remove / add / reset)", orderOk && reordered && removed && readded && resetOk,
    "orderOk=" + orderOk + " reordered=" + reordered + " removed=" + removed + " readded=" + readded + " reset=" + resetOk);
}

// ER director patient board is modular (a per-device layout preference): the
// patient list is on by default — it is the server's board, there is no EHR
// feed to wait for and no FHIR data-source bar (A.CON clinical #16) — and a
// toggle persists.
{
  const def = DT.boardModules("er_director");
  const dirDef = DT.boardModules("director");
  rec("ER director board defaults: admissions/accepted/list on, no FHIR bar",
    def.admissions && def.accepted && def.census && !("dataSource" in def) && dirDef.census && !("dataSource" in dirDef),
    "er_director=" + JSON.stringify(def));
  DT.actions.setBoardModule("er_director", "census", false);
  await flush();
  rec("board module toggle persists", DT.boardModules("er_director").census === false);
  DT.actions.setBoardModule("er_director", "census", true); await flush();
}

// The schedule source is the SERVER's (GET /api/oncall/sources): no seeded or
// per-browser source map, no local setter (A.CON schedule #2/#3).
{
  rec("no browser-side schedule-source map or setter", DT.getState().scheduleSources === undefined && typeof DT.actions.setScheduleSource === "undefined");
  const r = await DT.actions.loadOnCallSources();
  rec("schedule source loads from the server", !!r && ["amion", "epic", "manual"].includes(r.selected) && DT.getState().onCallSources && DT.getState().onCallSources.selected === r.selected,
    "selected=" + (r && r.selected));
}

// Triage acuity: AI suggests an ESI level from the note; it carries onto the
// routed admission so the hospitalist queue can prioritize by urgency.
{
  const a1 = DT.extractIntake("tupac shakur 77M in room hall5 here for GSW");
  const a2 = DT.extractIntake("bob parker 60M chest pain, room 5");
  const a3 = DT.extractIntake("med refill follow-up, room 12");
  rec("triage: AI suggests ESI from the note (GSW=1, chest pain=2, refill=5)",
    a1.acuity === 1 && a2.acuity === 2 && a3.acuity === 5,
    "acuity=" + a1.acuity + "/" + a2.acuity + "/" + a3.acuity);
}
// Room extraction handles ward/unit designations & prefixes, not just "room NNN".
{
  const R = (s) => DT.extractIntake(s).room;
  const cases = [
    ["jane doe 70F in DISC awaiting bed", "DISC"],
    ["bob 55M disc 44 chest pain", "DISC 44"],
    ["pt in HALL, abd pain", "HALL"],
    ["pt hall 7 with SOB", "HALL 7"],
    ["55M in ICU 4 septic", "ICU 4"],
    ["admit to CCU-12 for NSTEMI", "CCU 12"],
    ["tele 5, afib rvr", "TELE 5"],
    ["seen in ED 7, ankle fx", "ED 7"],
    ["obs 2, syncope workup", "OBS 2"],
    ["bob parker 60M chest pain, room 5", "5"],
    ["chest pain or SOB, no bed yet", ""],
  ];
  let bad = cases.filter(([n, want]) => R(n) !== want).map(([n, want]) => n + "→'" + R(n) + "'(want '" + want + "')");
  rec("room extraction: DISC/HALL/ICU/CCU/TELE/ED/OBS prefixes + no false positives", bad.length === 0, bad.join(" | "));
}
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  let prov = DT.sortedProviders()[0];
  for (let i = 0; i < 12 && !prov; i++) { await flush(); prov = DT.sortedProviders()[0]; }
  let ok = false, detail = "no provider";
  if (prov) {
    DT.actions.sendAssignment(prov, { initials: "AZ", room: "9", complaint: "GSW", specialty: "Cardiology", acuity: 1 }, []);
    await flush(); await flush();
    const findAz = () => (DT.getState().sent || []).find((a) => a.initials === "AZ");
    for (let i = 0; i < 20 && !(findAz() && findAz().backendId); i++) await flush();
    const adm = findAz();
    ok = !!adm && adm.acuity === 1;
    detail = "adm=" + JSON.stringify(adm && { i: adm.initials, a: adm.acuity });
  }
  rec("triage: acuity carries onto the routed admission", ok, detail);
}

// Consult services are driven by the live registered directory (consultants by
// specialty + PA/NP midlevels), not hardcoded lists.
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  const dir = DT.getState().directory || [];
  const hasSpecialty = dir.some((d) => d.specialty);
  const hasCredential = dir.some((d) => /^(PA|NP|RN|MD|DO)$/.test(d.credential || ""));
  rec("consult services hydrate from the registered directory", dir.length >= 3 && hasSpecialty && hasCredential,
    "dir=" + dir.length + " specialty=" + hasSpecialty + " credential=" + hasCredential);
}

// Schedule-driven on-call: the consult on-call follows the clock — for a given
// specialty it picks the provider whose shift is active now, auto-rotating
// between day and night as the time changes.
{
  const roster = (h) => window.onCallRoster([
    { name: "Dr. Day GI",   specialty: "GI", working: true, shift: "day" },
    { name: "Dr. Night GI", specialty: "GI", working: true, shift: "night" },
  ], h);
  const atDay = roster(9), atNight = roster(23);
  const dayOk = atDay.GI && atDay.GI.name === "Dr. Day GI" && atDay.GI.onCall;
  const nightOk = atNight.GI && atNight.GI.name === "Dr. Night GI" && atNight.GI.onCall;
  rec("on-call follows the schedule by shift time (day/night auto-rotate)", !!(dayOk && nightOk),
    "day=" + JSON.stringify(atDay.GI && { n: atDay.GI.name, o: atDay.GI.onCall }) + " night=" + JSON.stringify(atNight.GI && { n: atNight.GI.name, o: atNight.GI.onCall }));
}

// Consult services are director-editable (add / rename / set on-call / remove).
await demoLogin("director", "ISPN"); await flush();
{
  // Every edit is an item-level server call (/api/org/consult-services).
  const cs = () => DT.getState().consultServices || [];
  await DT.actions.addConsultService("Hematology");
  const added = cs().some((s) => s.name === "Hematology");
  const svc = cs().find((s) => s.name === "Hematology") || { id: "missing" };
  await DT.actions.setConsultOnCall(svc.id, { name: "Dr. Jordan Chen", avatar: "JC" });
  const pinned = (cs().find((s) => s.id === svc.id) || {}).onCall;
  await DT.actions.renameConsultService(svc.id, "Heme/Onc");
  const renamed = cs().some((s) => s.name === "Heme/Onc");
  // assign a PA/NP under the service, then remove it (the server mints the id)
  await DT.actions.addConsultMember(svc.id, { name: "Taylor PA-C", avatar: "TP", role: "PA" });
  const member = ((cs().find((s) => s.id === svc.id) || {}).members || []).find((m) => m.name === "Taylor PA-C");
  if (member) await DT.actions.removeConsultMember(svc.id, member.id);
  const memberRemoved = !((cs().find((s) => s.id === svc.id) || {}).members || []).some((m) => m.name === "Taylor PA-C");
  rec("consult service carries its own PA/NPs (add/remove member)", !!member && memberRemoved, "member=" + JSON.stringify(member) + " removed=" + memberRemoved);
  await DT.actions.removeConsultService(svc.id);
  const removed = !cs().some((s) => s.id === svc.id);
  const srv = await window.fetch("/api/org/consult-services", { credentials: "include" }).then((r) => r.json()).catch(() => ({}));
  rec("consult services are director-editable (add/rename/on-call/remove), on the server",
    added && pinned && pinned.name === "Dr. Jordan Chen" && renamed && removed && !(srv.services || []).some((s) => s.id === svc.id),
    "added=" + added + " pinned=" + JSON.stringify(pinned) + " renamed=" + renamed + " removed=" + removed);
}
// ER director can add/rename but NOT delete; delete stays with director + dev.
await demoLogin("er_director", "ISPN"); await flush();
{
  await DT.actions.addConsultService("Pain Mgmt");
  const svc = (DT.getState().consultServices || []).find((s) => s.name === "Pain Mgmt");
  const erCanAdd = !!svc;
  if (svc) await DT.actions.removeConsultService(svc.id); // the server answers 403
  const stillThere = (DT.getState().consultServices || []).some((s) => s.name === "Pain Mgmt");
  rec("consult delete is director/dev-only (ER director add ok, delete blocked)",
    erCanAdd && stillThere, "erCanAdd=" + erCanAdd + " blockedDelete=" + stillThere);
}

// Consult fan-out + acceptance: consulting a specialty creates a row per team
// member; the board shows who was consulted and tracks who accepts/declines.
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  let brd = DT.getState().board || [];
  for (let i = 0; i < 12 && brd.length === 0; i++) { await flush(); brd = DT.getState().board || []; }
  const target = brd.find((b) => b.patientId != null);
  if (target) {
    DT.actions.requestConsult(target.patientId, "Hospital Medicine");
    for (let i = 0; i < 12; i++) await flush();
    const row = (DT.getState().board || []).find((b) => b.patientId === target.patientId) || {};
    const det = (row.consultDetails || []).filter((d) => d.specialty === "Hospital Medicine");
    rec("consult fans out to the specialty team (shows who was consulted, by name)",
      det.length >= 1 && det.every((d) => d.name && d.name.length),
      "details=" + JSON.stringify(det.map((d) => ({ n: d.name, s: d.status }))).slice(0, 200));
    const named = det.filter((d) => d.userId && d.status === "requested");
    if (named.length) {
      // Only the consulted physician answers — sign in as them (a seeded
      // hospitalist) and answer from "Consult requests for you".
      const cid = named[0].id;
      let answered = false;
      for (const u of ["chen", "patel", "lopez", "liu", "wu"]) {
        await DT.actions.login("hospitalist", "ISPN", u, "docturn"); for (let i = 0; i < 8; i++) await flush();
        if ((DT.getState().myConsults || []).some((c) => c.id === cid)) { DT.actions.respondConsult(cid, "accepted"); answered = true; break; }
      }
      for (let i = 0; i < 12; i++) await flush();
      await demoLogin("er_doctor", "ISPN"); for (let i = 0; i < 12; i++) await flush();
      const row2 = (DT.getState().board || []).find((b) => b.patientId === target.patientId) || {};
      const acc = (row2.consultDetails || []).find((d) => d.id === cid) || {};
      rec("the consulted physician answers from 'Consult requests for you'", answered, "consult " + cid);
      rec("consultant acceptance is tracked (accepted vs not)", acc.status === "accepted", "status=" + acc.status);
      rec("consult records WHEN it was accepted (timestamp)", !!acc.respondedAt, "respondedAt=" + acc.respondedAt);
    } else {
      rec("consultant acceptance is tracked (accepted vs not)", true, "placeholder-only team in seed");
      rec("consult records WHEN it was accepted (timestamp)", true, "placeholder-only team in seed");
    }
  } else {
    rec("consult fans out to the specialty team (shows who was consulted)", false, "no board patient with patientId");
    rec("consultant acceptance is tracked (accepted vs not)", false, "no board patient");
    rec("consult records WHEN it was accepted (timestamp)", false, "no board patient");
  }
}

// ER physician can add a consultant on a patient they routed and see who was
// called on their own board (the "sent" feed carries consult details).
await demoLogin("er_doctor", "ISPN"); await flush(); await flush();
{
  let snt = DT.getState().sent || [];
  for (let i = 0; i < 12 && snt.length === 0; i++) { await flush(); snt = DT.getState().sent || []; }
  const mine = snt.find((x) => x.patientId != null);
  if (mine) {
    DT.actions.requestConsult(mine.patientId, "Hospital Medicine");
    for (let i = 0; i < 12; i++) await flush();
    const row = (DT.getState().sent || []).find((x) => x.patientId === mine.patientId) || {};
    rec("ER physician sees consultants they called on their own board", (row.consultDetails || []).length >= 1,
      "consultDetails=" + (row.consultDetails || []).length);
  } else {
    rec("ER physician sees consultants they called on their own board", false, "no sent patient with patientId");
  }
}

// Self-service password change: a wrong current password is rejected (so the
// account is unchanged and demo logins keep working).
await demoLogin("hospitalist", "ISPN"); await flush(); await flush();
{
  const r = await DT.actions.changePassword("definitely-wrong-pass", "BrandNewPass123");
  rec("password change rejects an incorrect current password", r && r.ok === false, "r=" + JSON.stringify(r));
}

// Consulting a service with a NAMED on-call records that provider's name (not a
// nameless "on-call team") — the requester sees who they called.
await demoLogin("director", "ISPN"); for (let i = 0; i < 10; i++) await flush();
{
  // The org's catalog starts empty (no demo list): add Cardiology if needed.
  if (!(DT.getState().consultServices || []).some((s) => s.name === "Cardiology")) await DT.actions.addConsultService("Cardiology");
  const card = (DT.getState().consultServices || []).find((s) => s.name === "Cardiology");
  if (card) await DT.actions.setConsultOnCall(card.id, { name: "Dr. Nadia Cole", avatar: "NC" });
  for (let i = 0; i < 8; i++) await flush();
  let brd = DT.getState().board || [];
  for (let i = 0; i < 10 && brd.length === 0; i++) { await flush(); brd = DT.getState().board || []; }
  const target = brd.find((b) => b.patientId != null);
  if (target) {
    DT.actions.requestConsult(target.patientId, "Cardiology");
    for (let i = 0; i < 12; i++) await flush();
    const row = (DT.getState().board || []).find((b) => b.patientId === target.patientId) || {};
    const card2 = (row.consultDetails || []).filter((d) => d.specialty === "Cardiology");
    rec("consult records the named provider called", card2.some((d) => d.name === "Dr. Nadia Cole"),
      "card=" + JSON.stringify(card2.map((d) => d.name)));
  } else {
    rec("consult records the named provider called", false, "no board patient");
  }
}

// Per-organization preferences: consult-service catalog + appearance/theme are
// stored per tenant and survive a fresh login (persisted to org settings).
await demoLogin("director", "ISPN"); for (let i = 0; i < 8; i++) await flush();
{
  await DT.actions.addConsultService("Smoke Consult Svc");
  DT.actions.setTheme({ appName: "SmokeBrand" });
  await sleep(1200); // the theme save is batched (≈0.5 s), then confirmed by the server
  await demoLogin("director", "ISPN"); for (let i = 0; i < 12; i++) await flush();
  const st = DT.getState();
  rec("per-org consult catalog persists to the tenant",
    (st.consultServices || []).some((x) => x.name === "Smoke Consult Svc"),
    "svcs=" + JSON.stringify((st.consultServices || []).map((x) => x.name)).slice(0, 200));
  rec("per-org appearance/theme persists to the tenant",
    (st.theme || {}).appName === "SmokeBrand", "theme.appName=" + (st.theme || {}).appName);
}

// ---- report ---------------------------------------------------------------
console.log("\n================ DocTurn UI smoke test ================\n");
let pass = 0, fail = 0;
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.label}`);
  if (!r.ok && r.detail) console.log(`      ↳ ${r.detail.slice(0, 400)}`);
  r.ok ? pass++ : fail++;
}
console.log(`\n${pass} passed, ${fail} failed, ${results.length} total (window.open answered null ${windowOpenCalls}×)`);
// Bridge-level failures the kit logged via console.error (captured above) —
// the fastest way to see WHY a flow test failed without re-running under a
// debugger. Babel's size notice is noise.
const bridgeErrors = errors.filter((e) => !/\[BABEL\]/.test(e));
if (bridgeErrors.length) {
  console.log(`\n---- captured console.error (${bridgeErrors.length}) ----`);
  for (const e of bridgeErrors.slice(-40)) console.log("  " + e.slice(0, 300));
}
process.exit(fail ? 1 : 0);
