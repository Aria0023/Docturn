import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The REAL web app (store.js, api-bridge*.js and every JSX screen index.html
 * loads) in jsdom against a scripted backend — the screens of audit package 5:
 *
 *   43  the set-up checklist on a new hospital's director dashboard
 *   46  "Forgot password?" on the sign-in screen says who to ask
 *   47/99 a REGISTRATION_PENDING frame → toast + count on Directory
 *   53  demo controls only when the server says this is a demo hospital
 *   55/88 the turn-on-alerts prompt persists (per day) while the server says
 *       nobody can alert this person with the app closed
 *   63  several unacknowledged STATs collapse into one banner
 *   64  a newer build on the server → "Update now", which never reloads over
 *       an unsent message
 *
 * CLIENT_SRC_ROOT=<dir> runs the same checks against another copy of webapp/.
 */
const ROOT = process.env.CLIENT_SRC_ROOT || new URL("..", import.meta.url).pathname;
const read = (f: string) => readFileSync(ROOT + "webapp/" + f, "utf8");
const VENDOR = ["react.js", "react-dom.js", "lucide.min.js"].map((f) => readFileSync(new URL("../webapp/assets/vendor/" + f, import.meta.url), "utf8"));
const STORE_SRC = read("store.js");
const BRIDGE_SRC = read("api-bridge.js") + "\n" + read("api-bridge-features.js");
const require = createRequire(import.meta.url);
const Babel = require("@babel/standalone");
const HTML = read("index.html");
const JSX_FILES = [...HTML.matchAll(/<script[^>]*src="\/?([A-Za-z0-9_-]+\.jsx)"/g)].map((m) => m[1]!);
const INLINE_APP = HTML.match(/<script type="text\/babel" data-presets="react">([\s\S]*?)<\/script>/)![1]!;
const APP_SRC: string = Babel.transform(JSX_FILES.map(read).join("\n;\n") + "\n;\n" + INLINE_APP, { presets: ["react"] }).code;
const jsdomName = "jsdom";
const { JSDOM } = (await import(jsdomName)) as any;

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const DIRECTOR = { id: 2, username: "lake.dir", displayName: "Dr. Lee Lake", role: "director", credential: "MD", organizationId: 9 };
const HOSP = { id: 11, username: "chen", displayName: "Dr. Test Chen", role: "hospitalist", credential: "MD", organizationId: 9 };

type Req = { method: string; path: string; body: any };
type Reply = { status: number; body?: any; headers?: Record<string, string> };
interface Harness { w: any; reqs: Req[]; sockets: any[]; routes: Record<string, (r: Req) => Reply | undefined>; state(): any; text(): string; q(sel: string): any; close(): void }
const harnesses: Harness[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
afterEach(async () => { if (harnesses.length) await sleep(200); while (harnesses.length) harnesses.pop()!.close(); });
async function until(pred: () => boolean, ms = 6000, what = "condition") {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting for " + what);
    await sleep(15);
  }
}

async function boot(opts: { user?: any; synthetic?: boolean; routes?: Record<string, (r: Req) => Reply | undefined>; meta?: string; build?: string; convos?: any[] } = {}): Promise<Harness> {
  const head = '<meta charset="utf-8">' + (opts.meta ? '<meta name="docturn-build" content="' + opts.meta + '">' : "");
  const dom = new JSDOM("<!doctype html><html><head>" + head + '<title>DocTurn</title></head><body><div id="root"></div></body></html>', { url: "https://app.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  Object.defineProperty(w.navigator, "userAgent", { get: () => DESKTOP_UA, configurable: true });
  const reqs: Req[] = [];
  const sockets: any[] = [];
  const user = opts.user === undefined ? DIRECTOR : opts.user;
  const h: Harness = {
    w, reqs, sockets, routes: { ...(opts.routes || {}) },
    state: () => w.DT.getState(),
    text: () => w.document.body.textContent || "",
    q: (sel: string) => w.document.querySelector(sel),
    close: () => { try { w.close(); } catch { /* ignore */ } },
  };
  harnesses.push(h);
  const respond = (req: Req): Reply => {
    for (const r of Object.values(h.routes)) { const out = r(req); if (out) return out; }
    const p = req.path.split("?")[0]!;
    if (p === "/api/user") return user ? { status: 200, body: user } : { status: 401, body: { error: "unauthorized" } };
    if (p === "/api/session") return { status: 200, body: user ? { authenticated: true, user } : { authenticated: false } };
    if (p === "/api/config") return { status: 200, body: { syntheticData: opts.synthetic !== false } };
    if (p === "/api/modules") return { status: 200, body: { modules: {}, registry: [] } };
    if (p === "/api/settings") return { status: 200, body: { me: { dnd: false }, org: {} } };
    if (p === "/api/presence") return { status: 200, body: { live: true, online: [] } };
    if (p === "/api/messaging/conversations" && req.method === "GET") return { status: 200, body: opts.convos || [] };
    if (/^\/api\/messaging\/conversations\/\d+\/messages/.test(p)) return { status: 200, body: [] };
    if (p === "/api/demo/live") return { status: 200, body: { available: true, running: false } };
    if (req.method !== "GET") return { status: 204 };
    return { status: 200, body: [] };
  };
  w.fetch = (url: string, init: any = {}) => {
    const u = new URL(url, "https://app.test/");
    const req: Req = { method: (init.method || "GET").toUpperCase(), path: u.pathname + u.search, body: init.body ? JSON.parse(init.body) : null };
    reqs.push(req);
    const r = respond(req);
    const text = r.body === undefined || r.body === null ? "" : JSON.stringify(r.body);
    const hdrs: Record<string, string> = Object.assign({ "content-type": "application/json" }, opts.build ? { "x-docturn-build": opts.build } : {}, r.headers || {});
    return Promise.resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, statusText: "", text: () => Promise.resolve(text), json: () => Promise.resolve(r.body), headers: { get: (k: string) => hdrs[String(k).toLowerCase()] ?? null } });
  };
  class FakeWS {
    url: string; readyState = 0; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
    constructor(url: string) { this.url = url; sockets.push(this); setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.({}); } }, 0); }
    send() {}
    close() { this.readyState = 3; }
    emit(obj: any) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  }
  w.WebSocket = FakeWS;
  // Desktop width.
  w.matchMedia = (q: string) => ({ matches: /min-width/.test(q), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } });
  Object.defineProperty(w, "innerWidth", { value: 1280, configurable: true });
  w.scrollTo = () => {};
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.confirm = () => true;
  w.open = () => null;
  w.console.log = () => {};
  w.console.error = () => {};
  w.console.warn = () => {};
  for (const v of VENDOR) w.eval(v);
  w.eval(STORE_SRC);
  w.eval(BRIDGE_SRC);
  w.eval(APP_SRC);
  if (user) {
    await until(() => sockets.length >= 1 && !!w.DT.getState().session, 6000, "session");
    sockets[0].emit({ type: "CONNECTION_ESTABLISHED", userId: user.id });
    await until(() => !!w.DT.getState().modules, 6000, "modules");
  }
  await sleep(150);
  return h;
}

const CHECKLIST = {
  show: true, demo: false, dismissed: false, allDone: false,
  items: [
    { id: "people", label: "Add your people", detail: "0 hospitalists and 0 ER physicians so far.", done: false, nav: "people" },
    { id: "security", label: "Review sign-in security", detail: "Reviewed.", done: true, nav: "security" },
  ],
};

describe("package 5 screens in the real web app", () => {
  it("43: a new hospital's director sees the set-up list from the server, and Hide stores it on the server", async () => {
    const h = await boot({ routes: { list: (r) => (r.path === "/api/org/setup-checklist" ? { status: 200, body: CHECKLIST } : undefined) } });
    await until(() => !!h.q("[data-setup-checklist]"), 4000, "checklist");
    expect(h.q('[data-setup-item="people"]').getAttribute("data-done")).toBe("no");
    expect(h.q('[data-setup-item="security"]').getAttribute("data-done")).toBe("yes");
    const hide = [...h.w.document.querySelectorAll("[data-setup-checklist] button")].find((b: any) => /Hide this list/.test(b.textContent));
    hide.click();
    await until(() => h.reqs.some((r) => r.method === "POST" && r.path === "/api/org/setup-checklist/dismiss"), 3000, "dismiss POST");
    await until(() => !h.q("[data-setup-checklist]"), 3000, "card gone");
  });

  it("43: never for a hospital the server says is done or a demo", async () => {
    const h = await boot({ routes: { list: (r) => (r.path === "/api/org/setup-checklist" ? { status: 200, body: { show: false, demo: true, items: [] } } : undefined) } });
    await sleep(300);
    expect(h.q("[data-setup-checklist]")).toBeNull();
  });

  it("53: demo controls only when the server says this is a demo hospital", async () => {
    const real = await boot({ user: DIRECTOR });
    await sleep(200);
    expect(real.q("[data-role-switcher]")).toBeNull();
    expect(real.q("[data-live-demo-start]")).toBeNull();
    const demo = await boot({ user: { ...DIRECTOR, demoOrg: true } });
    await until(() => !!demo.q("[data-role-switcher]"), 4000, "role switcher");
  });

  it("47/99: a REGISTRATION_PENDING frame re-reads approvals, toasts, and counts on Directory", async () => {
    let pending: any[] = [];
    const h = await boot({ routes: { regs: (r) => (r.path === "/api/registrations" ? { status: 200, body: pending } : undefined) } });
    pending = [{ id: 7, status: "pending", displayName: "x", username: "x", requestedRole: "hospitalist" }];
    h.sockets[0].emit({ type: "REGISTRATION_PENDING" });
    await until(() => (h.state().registrations || []).length === 1, 3000, "registrations re-read");
    await until(() => /waiting for approval/i.test(h.text()), 3000, "toast");
    await until(() => !!h.q("[data-approvals-waiting]"), 3000, "dashboard notice");
    expect(h.q("[data-approvals-waiting]").getAttribute("data-approvals-waiting")).toBe("1");
  });

  it("46: signed out, 'Forgot password?' explains who to ask (no e-mail reset)", async () => {
    const h = await boot({ user: null, routes: { sc: (r) => (r.path === "/api/support-contact" ? { status: 200, body: { email: "help@docturn.example", phone: null } } : undefined) } });
    await until(() => !!h.q("[data-forgot-open]"), 4000, "link");
    h.q("[data-forgot-open]").click();
    await until(() => !!h.q("[data-forgot-text]"), 3000, "text");
    const t = h.q("[data-forgot-text]").textContent;
    expect(t).toMatch(/director to reset it/i);
    expect(t).toMatch(/does not send reset e-mails/i);
    await until(() => /help@docturn\.example/.test(h.q("[data-forgot-text]").textContent), 3000, "support contact");
  });

  it("55/88: nobody can alert me with the app closed → the prompt shows, and 'not today' hides it until tomorrow", async () => {
    const h = await boot({ user: HOSP, routes: { me: (r) => (r.path === "/api/me/alerts" ? { status: 200, body: { status: "none", devices: 0, pushReady: true } } : undefined) } });
    // This browser has no Web Push at all: the card says what to do instead.
    await until(() => !!h.q("[data-alerts-card]"), 4000, "alerts card");
    expect(h.q("[data-alerts-card]").getAttribute("data-alerts-persistent")).toBe("yes");
    h.q("[data-alerts-dismiss]").click();
    await until(() => !h.q("[data-alerts-card]"), 3000, "card hidden");
    expect(h.w.localStorage.getItem("dt_alerts_card_day")).toBeTruthy();
  });

  it("55/88: with alerts on, no persistent prompt", async () => {
    const h = await boot({ user: HOSP, routes: { me: (r) => (r.path === "/api/me/alerts" ? { status: 200, body: { status: "on", devices: 1, pushReady: true } } : undefined) } });
    await sleep(400);
    expect(h.q('[data-alerts-persistent="yes"]')).toBeNull();
  });

  it("63: three unacknowledged STATs collapse into ONE banner with the count", async () => {
    const convos = [{ id: 5, type: "direct", name: null, participantIds: [HOSP.id, 12], patientId: null, unreadCount: 3, lastMessage: null,
      statPending: [1, 2, 3].map((i) => ({ messageId: 900 + i, senderId: 12, senderName: "Dr. Sara Grant", at: new Date(Date.now() - i * 1000).toISOString() })) }];
    const h = await boot({ user: HOSP, convos });
    await until(() => !!h.q("[data-stat-banner]"), 4000, "banner");
    expect(h.w.document.querySelectorAll("[data-stat-banner-item]").length).toBe(0);
    expect(h.q("[data-stat-banner-collapsed]").getAttribute("data-stat-banner-collapsed")).toBe("3");
    expect(h.q("[data-stat-banner-count]").textContent).toMatch(/3 STAT messages/);
    h.q("[data-stat-ack-all]").click();
    await until(() => h.reqs.filter((r) => r.method === "POST" && /acknowledge|\/ack/.test(r.path)).length >= 3, 3000, "three acknowledgements");
  });

  it("64: a newer build on the server offers 'Update now'; never over an unsent message", async () => {
    const h = await boot({ meta: "aaaa111111", build: "bbbb222222" });
    await until(() => !!h.q("[data-update-ready]"), 4000, "update bar");
    h.w.dtHasUnsentDrafts = () => true;
    h.q("[data-update-now]").click();
    await until(() => /unsent message first/i.test(h.q("[data-update-ready]").textContent), 2000, "blocked text");
    const same = await boot({ meta: "cccc333333", build: "cccc333333" });
    await sleep(300);
    expect(same.q("[data-update-ready]")).toBeNull();
  });
});
