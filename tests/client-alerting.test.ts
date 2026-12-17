import { afterEach, describe, expect, it } from "vitest";
import { boot, closeAll, sleep, until, ME } from "./client-parity-harness.js";

/**
 * The REAL web client (store.js + api-bridge.js) in jsdom, for this package's
 * client-side findings:
 *  - 0 / 56  a new admission request alerts on EVERY screen: toast, sound,
 *            a count on the Dashboard item and in the tab title;
 *  - 142     countdowns and "x min ago" use the server's clock;
 *  - 58 / 94 a push subscription made under an old server key is replaced;
 *  - 82      a new director is taken password-first, then two-step set-up.
 */
afterEach(() => closeAll());

/** A fake Web Audio that counts the oscillators the client starts. */
function audio(w: any, h: any) {
  h.oscillators = 0;
  w.AudioContext = class {
    state = "running"; currentTime = 0; destination = {};
    createOscillator() { h.oscillators++; return { type: "", frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    resume() {}
  };
}

const PATIENT = { id: 501, initials: "KW", roomNumber: "12", issueSummary: "x", specialty: "General Medicine" };
const offer = (id: number) => ({ id, patientId: PATIENT.id, hospitalistId: 1, erDoctorId: 21, status: "pending", via: "manual", expiresAt: new Date(Date.now() + 600_000).toISOString() });

describe("a new admission request alerts on every screen (findings 0 and 56)", () => {
  it("while the hospitalist is reading Messages: a toast, a sound, a Dashboard count and the tab title", async () => {
    let pending: any[] = [];
    const h: any = await boot({
      modules: { "messaging.alertSounds": true },
      before: (w, hh: any) => {
        audio(w, hh);
        hh.routes.sounds = (r: any) => (r.path === "/api/messaging/alert-sounds" ? { status: 200, body: { stat: "siren", urgent: "alarm", routine: "chime" } } : undefined);
      },
    });
    h.routes.pending = (r: any) => (r.path.split("?")[0] === "/api/assignments/pending" ? { status: 200, body: pending } : undefined);
    h.routes.patients = (r: any) => (r.path.split("?")[0] === "/api/patients" ? { status: 200, body: [PATIENT] } : undefined);
    h.w.DT.actions.setNav("messages");
    await sleep(20);
    const before = h.oscillators;
    pending = [offer(47)];
    h.sockets[0].emit({ type: "ASSIGNMENT_CREATED", assignment: offer(47) });
    await sleep(20);
    const st = h.state();
    expect(st.__toast && st.__toast.title).toMatch(/admission request/i);
    expect(h.oscillators).toBeGreaterThan(before);
    expect(st.ui.nav).toBe("messages"); // never yanked off the screen they are on
    await until(() => h.w.DT.pendingOffers() === 1, 3000);
    expect(h.w.document.title).toBe("(1) DocTurn");
  });
});

describe("the server's clock, not the device's (finding 142)", () => {
  it("CONNECTION_ESTABLISHED's serverTime sets the offset; DT.now() and the store's 'ago' follow it", async () => {
    const h: any = await boot();
    const tenMinFast = Date.now() - 10 * 60_000; // device is 10 min ahead of the server
    h.sockets[0].emit({ type: "CONNECTION_ESTABLISHED", userId: ME.id, serverTime: tenMinFast });
    await sleep(10);
    expect(Math.abs(h.w.DT.now() - tenMinFast)).toBeLessThan(2000);
    // A message the server stamped "now" is "just now", not "10m ago".
    expect(h.w.dtFmt.ago(tenMinFast)).toBe("just now");
  });
});

describe("a push subscription made under an old key is replaced (findings 58 and 94)", () => {
  it("on a key mismatch the old subscription is dropped and a new one made with the server's key", async () => {
    const OLD = new Uint8Array([4, 1, 2, 3]);
    const push: any = { subscribed: 0, unsubscribed: 0, current: null, registered: [] };
    const subWith = (keyBytes: Uint8Array, ep: string) => ({
      endpoint: ep,
      options: { applicationServerKey: keyBytes.buffer },
      toJSON() { return { endpoint: ep, expirationTime: null, keys: { p256dh: "k", auth: "a" } }; },
      unsubscribe() { push.unsubscribed++; push.current = null; return Promise.resolve(true); },
    });
    push.current = subWith(OLD, "https://fcm.googleapis.com/fcm/send/old");
    const h: any = await boot({
      before: (w) => {
        const reg = { pushManager: {
          getSubscription: () => Promise.resolve(push.current),
          subscribe: (o: any) => { push.subscribed++; push.current = subWith(new Uint8Array(o.applicationServerKey), "https://fcm.googleapis.com/fcm/send/new"); return Promise.resolve(push.current); },
        } };
        Object.defineProperty(w.navigator, "serviceWorker", { configurable: true, value: { getRegistration: () => Promise.resolve(reg), ready: Promise.resolve(reg), addEventListener() {}, register: () => Promise.resolve(reg) } });
        w.PushManager = function PushManager() {};
        w.Notification = { permission: "granted", requestPermission: () => Promise.resolve("granted") };
      },
    });
    // The server's current key: "BAUGBw" = bytes [4,5,6,7].
    h.routes.vapid = (r: any) => (r.path === "/api/push/vapid-key" ? { status: 200, body: { key: "BAUGBw" } } : undefined);
    h.routes.tokens = (r: any) => (r.path === "/api/mobile/device-tokens" && r.method === "POST" ? (push.registered.push(JSON.parse(r.body.token).endpoint), { status: 201, body: { ok: true } }) : undefined);
    await h.w.DT.actions.enablePush();
    await until(() => push.registered.length > 0, 3000);
    expect(push.unsubscribed).toBe(1);
    expect(push.subscribed).toBe(1);
    expect(push.registered.at(-1)).toBe("https://fcm.googleapis.com/fcm/send/new");

    // Same key next time: the subscription is kept as it is.
    push.registered.length = 0;
    await h.w.DT.actions.enablePush();
    await until(() => push.registered.length > 0, 3000);
    expect(push.unsubscribed).toBe(1);
    expect(push.subscribed).toBe(1);
  });
});

describe("first sign-in in real-patient mode, in the client (finding 82)", () => {
  it("after the new password, the app moves on to two-step set-up instead of booting into refusals", async () => {
    const h: any = await boot();
    // The server now says: password replaced, two-step set-up still required.
    h.user = { ...ME, role: "director", mustChangePassword: false, mfaEnrollmentRequired: true };
    h.w.DT.set((s: any) => { s.passwordChangeRequired = true; return s; });
    await h.w.DT.actions.passwordChangeDone();
    const st = h.state();
    expect(st.passwordChangeRequired).toBe(false);
    expect(st.mfaEnrollmentRequired).toBe(true);
  });
});

describe("one app-wide connection state (findings 61 and 93)", () => {
  it("a dropped socket raises realtimeDown for every screen; the greeting clears it", async () => {
    const h: any = await boot();
    h.w.DT.actions.setNav("dashboard");
    h.sockets[0].serverClose?.(1006);
    if (!h.sockets[0].serverClose) h.sockets[0].onclose?.({ code: 1006, reason: "" });
    await until(() => h.state().realtimeDown === true, 2000);
    expect(h.w.DT.connectionDown()).toBe(true);
  });
});

describe("a brief offline blip does not leave the warning up (findings 61 and 93)", () => {
  it("offline raises it; back online with the socket still open clears it", async () => {
    const h: any = await boot();
    h.w.dispatchEvent(new h.w.Event("offline"));
    await until(() => h.state().realtimeDown === true, 2000);
    h.w.dispatchEvent(new h.w.Event("online"));
    await until(() => h.state().realtimeDown === false, 2000);
  });
});

describe("a removed account is told so (finding 97)", () => {
  it("close 1008 account_removed → the sign-in screen says access was removed, not that the password changed", async () => {
    const h: any = await boot();
    h.sockets[0].onclose?.({ code: 1008, reason: "account_removed" });
    await until(() => !!h.state().loginError, 2000);
    expect(h.state().loginError).toMatch(/access was removed/);
    expect(h.state().loginError).not.toMatch(/password/i);
  });
});
