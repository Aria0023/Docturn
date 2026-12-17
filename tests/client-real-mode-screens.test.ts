import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The REAL web app (store.js, api-bridge.js and every JSX screen index.html
 * loads) mounted in jsdom against a scripted backend, for what a person SEES:
 *
 *  - 84  a real-patient sign-in screen is never pre-filled with the demo
 *        account (it is on the demo, once the server has said so);
 *  - 85  registration does not default to the demo code on a real deployment;
 *  - 86  the ER intake never says "synthetic examples only" on a real deployment;
 *  - 97  no built-in consult list and no "Demo access" page on a real deployment;
 *  - 61/93  one "Not connected" banner on every screen, and offer countdowns
 *        stop counting while it is up;
 *  - 0/56  an admission request puts a count on the Home tab.
 */

// CLIENT_SRC_ROOT runs these against another copy of webapp/ (to show the previous client failing).
const ROOT = process.env.CLIENT_SRC_ROOT || new URL("..", import.meta.url).pathname;
const read = (f: string) => readFileSync(ROOT + "webapp/" + f, "utf8");
const VENDOR = ["react.js", "react-dom.js", "lucide.min.js"].map((f) => readFileSync(ROOT + "webapp/assets/vendor/" + f, "utf8"));
const STORE_SRC = read("store.js");
const BRIDGE_SRC = read("api-bridge.js") + "\n" + read("api-bridge-features.js");
const require = createRequire(import.meta.url);
const Babel = require("@babel/standalone");
const HTML = read("index.html");
const JSX_FILES = [...HTML.matchAll(/<script[^>]*src="\/?([A-Za-z0-9_-]+\.jsx)"/g)].map((m) => m[1]!);
const INLINE_APP = HTML.match(/<script type="text\/babel" data-presets="react">([\s\S]*?)<\/script>/)![1]!;
const APP_SRC: string = Babel.transform(JSX_FILES.map(read).join("\n;\n") + "\n;\n" + INLINE_APP, { presets: ["react"] }).code;
const { JSDOM } = (await import("jsdom" as string)) as any;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms = 6000, what = "condition") {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting for " + what);
    await sleep(15);
  }
}
const open: any[] = [];
afterEach(async () => { if (open.length) await sleep(200); while (open.length) { try { open.pop().close(); } catch { /* ignore */ } } });

const USERS: Record<string, any> = {
  hospitalist: { id: 11, username: "chen", displayName: "Dr. Test Chen", role: "hospitalist", credential: "MD", organizationId: 1 },
  er_doctor: { id: 21, username: "er.doc", displayName: "Dr. Erin Vale", role: "er_doctor", credential: "MD", organizationId: 1 },
  developer: { id: 1, username: "dev", displayName: "Platform Operator", role: "developer", credential: null, organizationId: 9 },
};

async function boot(opts: { synthetic: boolean; as?: string | null; routes?: (p: string, m: string) => any }) {
  const dom = new JSDOM('<!doctype html><html><head><title>DocTurn</title></head><body><div id="root"></div></body></html>', { url: "https://app.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const sockets: any[] = [];
  const h: any = { w, sockets, user: opts.as ? USERS[opts.as] : null, state: () => w.DT.getState(), text: () => w.document.body.textContent || "", close: () => w.close() };
  open.push(h);
  const respond = (method: string, p: string): { status: number; body?: any } => {
    const extra = opts.routes?.(p, method);
    if (extra) return extra;
    if (p === "/api/user") return h.user ? { status: 200, body: h.user } : { status: 401, body: { error: "unauthorized" } };
    if (p === "/api/session") return { status: 200, body: h.user ? { authenticated: true, user: h.user } : { authenticated: false } };
    if (p === "/api/config") return { status: 200, body: { syntheticData: opts.synthetic } };
    if (p === "/api/modules") return { status: 200, body: { modules: {}, registry: [] } };
    if (p === "/api/settings") return { status: 200, body: { me: { dnd: false }, org: {} } };
    if (p === "/api/presence") return { status: 200, body: { live: true, online: [] } };
    if (method !== "GET") return { status: 204 };
    return { status: 200, body: [] };
  };
  w.fetch = (url: string, init: any = {}) => {
    const u = new URL(url, "https://app.test/");
    const r = respond((init.method || "GET").toUpperCase(), u.pathname);
    const text = r.body === undefined || r.body === null ? "" : JSON.stringify(r.body);
    const res = { status: r.status, ok: r.status >= 200 && r.status < 300, statusText: "", text: () => Promise.resolve(text), json: () => Promise.resolve(r.body), headers: { get: () => null } };
    // /api/config answers after the first paint, as it does over a network.
    return u.pathname === "/api/config" ? new Promise((ok) => setTimeout(() => ok(res), 150)) : Promise.resolve(res);
  };
  w.WebSocket = class {
    url: string; readyState = 0; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
    constructor(url: string) { this.url = url; sockets.push(this); setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.({}); } }, 0); }
    send() {} close() { this.readyState = 3; }
    emit(obj: any) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  };
  // Desktop width (the phone layout is covered by the same components).
  w.matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } });
  w.scrollTo = () => {};
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.confirm = () => true; w.open = () => null;
  w.console.log = () => {}; w.console.error = () => {}; w.console.warn = () => {};
  for (const v of VENDOR) w.eval(v);
  w.eval(STORE_SRC);
  w.eval(BRIDGE_SRC);
  w.eval(APP_SRC);
  if (h.user) {
    await until(() => sockets.length >= 1 && !!w.DT.getState().session, 6000, "session");
    sockets[0].emit({ type: "CONNECTION_ESTABLISHED", userId: h.user.id });
    await until(() => !!w.DT.getState().modules, 6000, "modules");
  }
  await sleep(200);
  return h;
}
const inputs = (h: any) => [...h.w.document.querySelectorAll("input")].map((i: any) => i.value);
const clickText = (h: any, re: RegExp) => {
  const b = [...h.w.document.querySelectorAll("button, a")].find((x: any) => re.test(x.textContent || ""));
  if (!b) throw new Error("no button " + re);
  b.dispatchEvent(new h.w.MouseEvent("click", { bubbles: true }));
};

describe("demo leftovers stay on the demo (findings 84, 85, 86, 97)", () => {
  it("84: real-patient sign-in arrives empty; the demo still pre-fills once the server says synthetic", async () => {
    const real = await boot({ synthetic: false, as: null });
    await sleep(200);
    expect(inputs(real).filter(Boolean)).toEqual([]);
    expect(real.text()).not.toMatch(/ISPN/);
    const demo = await boot({ synthetic: true, as: null });
    await until(() => inputs(demo).includes("ISPN"), 3000, "demo pre-fill");
  });

  it("85: registration starts with an empty organization code on a real deployment, ISPN on the demo", async () => {
    const real = await boot({ synthetic: false, as: null });
    clickText(real, /Create an account|Request an account|Register/i);
    await sleep(50);
    expect(inputs(real)).not.toContain("ISPN");
    const demo = await boot({ synthetic: true, as: null });
    clickText(demo, /Create an account|Request an account|Register/i);
    await until(() => inputs(demo).includes("ISPN"), 3000, "demo code");
  });

  // The intake form shows once there is a hospitalist to route to.
  const ROSTER = (p: string) => p === "/api/hospitalists" ? { status: 200, body: [{ id: 1, userId: 31, working: true, shiftType: "day", census: 2, cap: 12, specialty: "Hospital Medicine", inRotation: true }] }
    : p === "/api/physicians/directory" ? { status: 200, body: [{ userId: 31, displayName: "Dr. Ada Prior", credential: "MD", specialty: "Hospital Medicine", working: true, shiftType: "day" }] } : undefined;
  it("86 + 97: the ER intake says 'minimum needed', and offers no built-in consult list, on a real deployment", async () => {
    const real = await boot({ synthetic: false, as: "er_doctor", routes: ROSTER });
    expect(real.text()).not.toMatch(/synthetic examples only/i);
    expect(real.text()).toMatch(/Keep to the minimum needed to route the patient/);
    expect(real.text()).not.toMatch(/Infectious Disease/);
    expect(real.w.document.querySelector("[data-no-consult-services]")).toBeTruthy();
    const demo = await boot({ synthetic: true, as: "er_doctor", routes: ROSTER });
    expect(demo.text()).toMatch(/synthetic examples only/i);
    expect(demo.text()).toMatch(/Infectious Disease/);
  });

  it("97: the operator console has no 'Demo access' page on a real deployment", async () => {
    // The owner's console offers Demo access from its Settings page.
    // The console's own data is not under test here: its reads answer 503.
    const DEV_DOWN = (p: string) => p.startsWith("/api/dev/") ? { status: 503, body: {} } : undefined;
    const real = await boot({ synthetic: false, as: "developer", routes: DEV_DOWN });
    real.w.DT.actions.setNav("owner-settings");
    await until(() => /Your account and this device/.test(real.text()), 4000, "owner settings (real)");
    expect(real.text()).not.toMatch(/Demo access/);
    const demo = await boot({ synthetic: true, as: "developer", routes: DEV_DOWN });
    demo.w.DT.actions.setNav("owner-settings");
    await until(() => /Demo access/.test(demo.text()), 4000, "Demo access on the demo");
  });
});

describe("one app-wide connection warning, and admission counts (findings 61, 93, 0, 56)", () => {
  const PATIENT = { id: 501, initials: "KW", roomNumber: "12", issueSummary: "x", specialty: "General Medicine" };
  it("the banner shows on the Dashboard when the connection drops; the offer countdown stops; the count is on Dashboard", async () => {
    let pending: any[] = [];
    const h = await boot({
      synthetic: false, as: "hospitalist",
      routes: (p) => p === "/api/assignments/pending" ? { status: 200, body: pending } : p === "/api/patients" ? { status: 200, body: [PATIENT] } : undefined,
    });
    h.w.DT.actions.setNav("dashboard");
    pending = [{ id: 47, patientId: 501, hospitalistId: 1, erDoctorId: 21, status: "pending", via: "manual", expiresAt: new Date(Date.now() + 600_000).toISOString() }];
    h.sockets[0].emit({ type: "ASSIGNMENT_CREATED", assignment: pending[0] });
    await until(() => /Expires in/.test(h.text()), 4000, "offer on screen");
    // The Dashboard nav item carries the count.
    const dashItem = [...h.w.document.querySelectorAll("nav button, aside button, [role=navigation] button, button")].find((b: any) => /^\s*Dashboard\s*1\s*$/.test(b.textContent || ""));
    expect(dashItem, "Dashboard item with a count of 1").toBeTruthy();
    expect(h.w.document.querySelector("[data-connection-banner]")).toBeNull();

    h.sockets[0].onclose?.({ code: 1006, reason: "" });
    await until(() => !!h.w.document.querySelector("[data-connection-banner]"), 3000, "banner");
    expect(h.text()).toMatch(/Not connected — new messages, admission requests and alerts cannot arrive/);
    expect(h.text()).not.toMatch(/Expires in/);
    expect(h.w.document.querySelector("[data-expiry-paused]")).toBeTruthy();
  });
});
