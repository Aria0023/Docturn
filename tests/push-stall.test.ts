import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { setStorage } from "../server/storage.js";
import { LivePushTransport, isAllowedWebPushEndpoint } from "../server/services/push.js";
import { configureNotifications, type PushTransport } from "../server/services/notifications.js";
import { runStatEscalationSweep } from "../server/services/escalation.js";
import { invalidateModules } from "../server/modules.js";
import { jobHealth, startLeasedInterval, stopAllLeasedTimers } from "../server/services/job-leases.js";

/**
 * Finding 83: one push address that accepts a connection and never answers
 * used to hang every caller that awaited it — the STAT re-alert / escalation
 * sweep (so every hospital's STATs stopped being chased), the admission
 * request itself, and through the lease, every later sweep tick.
 *
 * Findings 58/94: a subscription made under an old push key is refused by the
 * push service with 401/403 — treat it as dead (pruned), like 404/410.
 */

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestApp();
  setStorage(ctx.storage);
  invalidateModules();
});
afterEach(async () => {
  stopAllLeasedTimers();
  await ctx.handle.close();
});

const never = () => new Promise<never>(() => {});
const within = async <T>(ms: number, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`did not finish within ${ms} ms`)), ms))]);
const sub = (n: string) => JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/" + n, keys: { p256dh: "k", auth: "a" } });

/** A transport whose every send hangs forever (the unresponsive endpoint). */
class HungPush implements PushTransport {
  calls: number[] = [];
  send(userId: number): Promise<void> {
    this.calls.push(userId);
    return never();
  }
}

describe("an unresponsive push address never stalls alerting (finding 83)", () => {
  it("a send to a hung web-push endpoint gives up after the timeout and still reaches the user's other devices", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    await ctx.storage.upsertDeviceToken({ organizationId: ctx.seedResult.orgId, userId: chenId, token: sub("hung"), platform: "webpush" });
    await ctx.storage.upsertDeviceToken({ organizationId: ctx.seedResult.orgId, userId: chenId, token: sub("good"), platform: "webpush" });
    const reached: string[] = [];
    const t = new LivePushTransport({
      timeoutMs: 150,
      webPushSend: (s) => {
        const ep = (s as { endpoint: string }).endpoint;
        if (ep.endsWith("hung")) return never();
        reached.push(ep);
        return Promise.resolve();
      },
      expoSend: () => never(),
    });
    await within(2000, t.send(chenId, { title: "STAT secure message" }));
    expect(reached).toEqual(["https://fcm.googleapis.com/fcm/send/good"]);
  });

  it("the STAT sweep re-alerts every row even when push never answers", async () => {
    const hung = new HungPush();
    configureNotifications({ push: hung });
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    for (const who of ["chen", "patel"]) {
      const uid = ctx.seedResult.userIds[who]!;
      const convo = (await er.post("/api/messaging/conversations").send({ type: "direct", participantIds: [uid] })).body;
      expect((await er.post("/api/messaging/send").send({ conversationId: convo.id, content: "x", priority: "stat" })).status).toBe(201);
    }
    const out = await within(3000, runStatEscalationSweep(ctx.storage, { realertMs: 0, escalateMs: 60_000 }));
    expect(out.realerted).toBe(2);
  });

  it("an admission request answers even when push never answers", async () => {
    configureNotifications({ push: new HungPush() });
    const { agent } = await login(ctx.app, { username: "er.doc" });
    const p = await agent.post("/api/patients").send({ initials: "AB", roomNumber: "101", issueSummary: "test" });
    const res = await within(5000, agent.post("/api/assignments").send({ patientId: p.body.id, mode: "round_robin" }).then((r) => r));
    expect(res.status).toBe(201);
  });

  it("a code-team activation answers even when push never answers", async () => {
    const { agent: director } = await login(ctx.app, { username: "director" });
    const proto = await director.post("/api/codes/protocols").send({
      name: "Code Stroke", description: "test",
      team: [{ label: "Hospitalist", kind: "user", ref: String(ctx.seedResult.userIds.patel!) }],
      steps: [],
    });
    expect(proto.status).toBe(201);
    configureNotifications({ push: new HungPush() });
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const res = await within(5000, er.post("/api/codes/activate").send({ protocolId: proto.body.id, location: "ED 4" }).then((r) => r));
    expect(res.status).toBe(201);
  });

  it("a background tick that hangs is abandoned after its interval so the next tick runs, and the overrun is reported", async () => {
    let calls = 0;
    startLeasedInterval("stat-escalation", 120, () => {
      calls++;
      return calls === 1 ? never() : Promise.resolve();
    }, { holder: "test-holder" });
    const t0 = Date.now();
    while (calls < 2 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBeGreaterThanOrEqual(2);
    const h = jobHealth().find((j) => j.name === "stat-escalation")!;
    expect(h.overruns).toBeGreaterThanOrEqual(1);
  });

  it("only real push-service addresses are accepted for browser push", async () => {
    expect(isAllowedWebPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isAllowedWebPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isAllowedWebPushEndpoint("https://web.push.apple.com/abc")).toBe(true);
    expect(isAllowedWebPushEndpoint("https://wns2-bl2p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isAllowedWebPushEndpoint("http://127.0.0.1:9/hang")).toBe(false);
    expect(isAllowedWebPushEndpoint("https://evil.example/fcm.googleapis.com")).toBe(false);
    expect(isAllowedWebPushEndpoint("https://fcm.googleapis.com.evil.example/x")).toBe(false);
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const bad = JSON.stringify({ endpoint: "http://127.0.0.1:9/hang", keys: { p256dh: "k", auth: "a" } });
    expect((await chen.post("/api/mobile/device-tokens").send({ token: bad, platform: "webpush" })).status).toBe(400);
    expect((await chen.post("/api/mobile/device-tokens").send({ token: sub("ok"), platform: "webpush" })).status).toBe(201);
  });
});

describe("a subscription made under an old push key is treated as dead (findings 58/94)", () => {
  for (const statusCode of [401, 403]) {
    it(`prunes on ${statusCode}`, async () => {
      const chenId = ctx.seedResult.userIds.chen!;
      await ctx.storage.upsertDeviceToken({ organizationId: ctx.seedResult.orgId, userId: chenId, token: sub("old-key"), platform: "webpush" });
      const t = new LivePushTransport({
        webPushSend: () => Promise.reject(Object.assign(new Error("key mismatch"), { statusCode })),
        expoSend: async () => {},
      });
      await t.send(chenId, { title: "x" });
      expect(await ctx.storage.listDeviceTokens(chenId)).toHaveLength(0);
    });
  }
});
