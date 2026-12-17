import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { LivePushTransport } from "../server/services/push.js";

/**
 * Findings 55 / 88: whether a clinician will be alerted when the app is
 * closed. The server knows: a push-capable device (Web Push subscription or
 * the native app's token) registered for the account, and how the last push
 * to it went. Directors see that per clinician (and can send a reminder);
 * each person can read their own status (the "turn on alerts" prompt).
 */
let ctx: TestContext;
beforeEach(async () => { ctx = await createTestApp(); });
afterEach(async () => { vi.restoreAllMocks(); await ctx.handle.close(); });

const SUB = (n: string) => JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/" + n, keys: { p256dh: "k", auth: "a" } });

describe("alert reachability", () => {
  it("a clinician's own status: none until a push-capable device is registered", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const before = await chen.get("/api/me/alerts");
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ devices: 0, status: "none" });
    // A raw APNs/FCM token is not something DocTurn can deliver to today: it does not count.
    await chen.post("/api/mobile/device-tokens").send({ token: "apns-raw-token", platform: "ios" }).expect(201);
    expect((await chen.get("/api/me/alerts")).body).toMatchObject({ devices: 0, status: "none" });
    await chen.post("/api/mobile/device-tokens").send({ token: SUB("a"), platform: "webpush" }).expect(201);
    const after = await chen.get("/api/me/alerts");
    expect(after.body).toMatchObject({ devices: 1, status: "on" });
  });

  it("directors see every active clinician's status; other roles cannot", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    await chen.post("/api/mobile/device-tokens").send({ token: "ExponentPushToken[chen]", platform: "expo" }).expect(201);
    const { agent: dir } = await login(ctx.app, { username: "director" });
    const res = await dir.get("/api/org/alert-reach");
    expect(res.status).toBe(200);
    const rows = res.body.people as any[];
    const chenRow = rows.find((r) => r.userId === ctx.seedResult.userIds.chen);
    const patelRow = rows.find((r) => r.userId === ctx.seedResult.userIds.patel);
    expect(chenRow).toMatchObject({ status: "on", devices: 1 });
    expect(patelRow).toMatchObject({ status: "none", devices: 0 });
    // Never the device tokens themselves.
    expect(JSON.stringify(res.body)).not.toContain("ExponentPushToken");
    expect(typeof res.body.pushReady).toBe("boolean");
    const { agent: hosp } = await login(ctx.app, { username: "patel" });
    expect((await hosp.get("/api/org/alert-reach")).status).toBe(403);
  });

  it("only the director's own hospital is listed", async () => {
    const { agent: dir } = await login(ctx.app, { username: "director" });
    const res = await dir.get("/api/org/alert-reach");
    const ids = new Set((res.body.people as any[]).map((r) => r.userId));
    const mine = await ctx.storage.listUsers(ctx.seedResult.orgId);
    for (const id of ids) expect(mine.some((u) => u.id === id)).toBe(true);
  });

  it("a push that the push service refuses marks the device as failing, and is logged without content", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    await chen.post("/api/mobile/device-tokens").send({ token: SUB("b"), platform: "webpush" }).expect(201);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail = true;
    const transport = new LivePushTransport({
      webPushSend: async () => { if (fail) throw Object.assign(new Error("boom"), { statusCode: 500 }); return {} as any; },
      expoSend: async () => new Response("{}"),
    });
    await transport.send(chenId, { title: "STAT message" });
    let me = (await chen.get("/api/me/alerts")).body;
    expect(me.status).toBe("failing");
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toMatch(/push/i);
    expect(logged).not.toContain("STAT message");
    expect(logged).not.toContain("push.example");
    fail = false;
    await transport.send(chenId, { title: "STAT message" });
    me = (await chen.get("/api/me/alerts")).body;
    expect(me.status).toBe("on");
    expect(me.lastDeliveredAt).toBeTruthy();
  });

  it("a director can remind a clinician: a message from the director lands in their DocTurn inbox", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: dir } = await login(ctx.app, { username: "director" });
    const sent = await dir.post(`/api/org/alert-reach/${chenId}/remind`).send({});
    expect(sent.status).toBe(200);
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const convos = (await chen.get("/api/messaging/conversations")).body as any[];
    const withDir = convos.find((c) => c.participantIds.includes(ctx.seedResult.userIds.director));
    expect(withDir).toBeTruthy();
    const msgs = (await chen.get(`/api/messaging/conversations/${withDir.id}/messages`)).body as any[];
    expect(msgs.at(-1).content).toMatch(/turn on/i);
    // Another hospital's account, or a made-up id: 404.
    expect((await dir.post(`/api/org/alert-reach/999999/remind`).send({})).status).toBe(404);
    const { agent: hosp } = await login(ctx.app, { username: "patel" });
    expect((await hosp.post(`/api/org/alert-reach/${chenId}/remind`).send({})).status).toBe(403);
  });
});
