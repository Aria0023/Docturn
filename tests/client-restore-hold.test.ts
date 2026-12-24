import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

/**
 * A reload on a screen that reads its own data when it opens (Settings: the
 * unread-message reminder; Quick responses) — the REAL client (store.js,
 * api-bridge.js, every JSX screen index.html loads) mounted in jsdom with a
 * saved session and that screen saved as the open one, against a scripted
 * backend whose GET /api/session answers only when the test lets it.
 *
 * The saved session draws the shell at once, but a read the screen sends
 * before the server has confirmed the session belongs to the previous auth
 * epoch and is dropped when it lands — and nothing asks again. So the screen
 * is held until the restore settles: it sends its read only afterwards, and
 * then shows what the server stores. A session the server no longer has lands on the sign-in screen.
 */

// CLIENT_SRC_ROOT=<dir>/ runs the same checks against another copy of webapp/.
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

const ME = { id: 11, username: "chen", displayName: "Dr. Test Chen", role: "hospitalist", credential: "MD", organizationId: 1, orgCode: "ISPN" };
type Req = { method: string; path: string; at: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open: any[] = [];
afterEach(async () => { await sleep(200); while (open.length) { try { open.pop().close(); } catch { /* ignore */ } } });
async function until(pred: () => boolean, ms = 6000, what = "condition") {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error("timed out waiting for " + what);
    await sleep(15);
  }
}

/** Boot a page that was reloaded while signed in, on My settings. */
function reloadOnSettings(opts: { sessionAlive: boolean }) {
  const dom = new JSDOM('<!doctype html><html><head><title>DocTurn</title></head><body><div id="root"></div></body></html>', {
    url: "https://app.test/", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const w = dom.window;
  open.push(w);
  const reqs: Req[] = [];
  let sessionAnsweredAt = 0;
  let answer: () => void = () => {};
  // What the previous page load left in this browser: identity + open screen
  // (the allowlisted, non-clinical snapshot — never any PHI).
  w.eval(STORE_SRC);
  const seedUi = Object.assign({}, w.DT.getState().ui, { nav: "account" });
  w.localStorage.setItem("docturn:store:v6", JSON.stringify({
    v: 11, session: { role: "hospitalist", org: "ISPN", user: "chen", name: ME.displayName },
    me: { name: ME.displayName, avatar: "TC", role: "MD", id: ME.id }, ui: seedUi, selectedOrg: "ISPN",
  }));
  const respond = (method: string, p: string): { status: number; body?: any } => {
    if (p === "/api/session") return { status: 200, body: opts.sessionAlive ? { authenticated: true, user: ME } : { authenticated: false } };
    if (p === "/api/user") return opts.sessionAlive ? { status: 200, body: ME } : { status: 401, body: { error: "unauthorized" } };
    if (p === "/api/config") return { status: 200, body: { syntheticData: true } };
    if (p === "/api/modules") return { status: 200, body: { modules: {}, registry: [] } };
    if (p === "/api/settings") return { status: 200, body: { me: { dnd: false }, org: {} } };
    if (p === "/api/presence") return { status: 200, body: { live: true, online: [] } };
    if (p === "/api/messaging/unread-reminder") return { status: 200, body: { enabled: true, intervalMin: 5, intervals: [5, 10, 15, 30] } };
    if (method !== "GET") return { status: 204 };
    return { status: 200, body: [] };
  };
  w.fetch = (url: string, init: any = {}) => {
    const u = new URL(url, "https://app.test/");
    const method = (init.method || "GET").toUpperCase();
    reqs.push({ method, path: u.pathname, at: Date.now() });
    const r = respond(method, u.pathname);
    const text = r.body === undefined || r.body === null ? "" : JSON.stringify(r.body);
    const res = { status: r.status, ok: r.status >= 200 && r.status < 300, statusText: "", text: () => Promise.resolve(text), json: () => Promise.resolve(r.body), headers: { get: () => "application/json" } };
    if (u.pathname !== "/api/session") return Promise.resolve(res);
    // The restore probe answers only when the test lets it.
    return new Promise((resolve) => { answer = () => { sessionAnsweredAt = Date.now(); resolve(res); }; });
  };
  class FakeWS {
    readyState = 0; onopen: any = null; onmessage: any = null; onclose: any = null; onerror: any = null;
    constructor() { setTimeout(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.({}); } }, 0); }
    send() {}
    close() { this.readyState = 3; }
  }
  w.WebSocket = FakeWS;
  w.matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } });
  w.scrollTo = () => {};
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.confirm = () => true;
  w.open = () => null;
  w.console.log = () => {}; w.console.error = () => {}; w.console.warn = () => {};
  // A fresh page load: the store reads the saved snapshot, then the bridge and the app.
  delete w.DT;
  for (const v of VENDOR) w.eval(v);
  w.eval(STORE_SRC);
  w.eval(BRIDGE_SRC);
  w.eval(APP_SRC);
  return { w, reqs, answer: () => answer(), answeredAt: () => sessionAnsweredAt, row: () => w.document.querySelector("[data-reminder-row]") };
}

describe("a reload on a screen that reads its own data", () => {
  it("holds the screen until the server confirms the session, then shows what the server stores", async () => {
    const h = reloadOnSettings({ sessionAlive: true });
    // The shell is drawn from the saved session straight away …
    await until(() => !!h.w.document.querySelector("#root").children.length, 6000, "first paint");
    expect(h.w.DT.getState().session.user).toBe("chen");
    expect(h.w.DT.getState().ui.nav).toBe("account");
    expect(h.w.DT.getState().__restoring).toBe(true);
    await sleep(120);
    // … but the screen is not opened, so it reads nothing, while the probe is out.
    expect(h.reqs.some((r) => r.path === "/api/session")).toBe(true);
    expect(h.reqs.some((r) => r.path === "/api/messaging/unread-reminder")).toBe(false);
    expect(h.row()).toBeNull();
    // Confirmed: the screen opens and its read lands.
    h.answer();
    await until(() => !!h.row(), 6000, "the reminder row");
    expect(h.w.DT.getState().__restoring).toBe(false);
    expect(h.row().getAttribute("data-reminder-row")).toBe("on");
    expect(h.w.document.querySelector('[data-reminder-interval="5"]').getAttribute("aria-pressed")).toBe("true");
    const reads = h.reqs.filter((r) => r.path === "/api/messaging/unread-reminder");
    expect(reads.length).toBeGreaterThanOrEqual(1);
    expect(reads.every((r) => r.at >= h.answeredAt())).toBe(true);
    // The hold is never written to the browser.
    await sleep(400);
    expect(Object.keys(JSON.parse(h.w.localStorage.getItem("docturn:store:v6")))).not.toContain("__restoring");
  });

  it("a session the server no longer has lands on sign-in, with the hold released", async () => {
    const h = reloadOnSettings({ sessionAlive: false });
    await sleep(80);
    expect(h.w.DT.getState().__restoring).toBe(true);
    h.answer();
    await until(() => h.answeredAt() > 0 && !h.w.DT.getState().session, 6000, "signed out");
    await sleep(50);
    expect(h.w.DT.getState().__restoring).toBe(false);
    expect(h.reqs.some((r) => r.path === "/api/messaging/unread-reminder")).toBe(false);
    expect(h.w.document.body.textContent).toMatch(/Sign in/);
  });
});
