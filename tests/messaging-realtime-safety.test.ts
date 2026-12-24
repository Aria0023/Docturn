import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { WebSocket } from "ws";
import type { RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { users } from "@shared/schema";
import { createTestApp, type TestContext } from "./helpers.js";
import { attachWebSocket, TYPING_MIN_INTERVAL_MS, type WsHub } from "../server/ws/index.js";
import { DEV_PASSWORD } from "../server/seed.js";

/**
 * Messaging safety over the REAL realtime hub (H5, M2, M4, M8): sign-out ends
 * that session's sockets, an open socket's session is re-checked, a device's
 * delivery confirmation turns "sent" into "delivered", and a typing start
 * inside the throttle window is held and relayed — not dropped.
 */
let ctx: TestContext;
let server: Server;
let hub: WsHub;
let port: number;

beforeAll(async () => {
  process.env.WS_SESSION_RECHECK_MS = "300";
  ctx = await createTestApp();
  server = createServer(ctx.app);
  hub = attachWebSocket(server, ctx.app.locals.sessionMiddleware as RequestHandler);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  delete process.env.WS_SESSION_RECHECK_MS;
  hub.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await ctx.handle.close();
});

async function signIn(username: string) {
  const agent = supertest.agent(ctx.app);
  const res = await agent.post("/api/login").send({ orgCode: "ISPN", username, password: DEV_PASSWORD });
  expect(res.status).toBe(200);
  const raw = res.headers["set-cookie"];
  return { agent, cookie: String(Array.isArray(raw) ? raw[0] : raw).split(";")[0]! };
}
interface Client {
  ws: WebSocket;
  buffer: any[];
  closed: Promise<{ code: number; reason: string }>;
  waitFor(pred: (m: any) => boolean, ms?: number): Promise<any>;
}
function connect(cookie: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie } });
  const buffer: any[] = [];
  const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
  ws.on("message", (data: Buffer) => {
    const msg = JSON.parse(data.toString());
    buffer.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]!.pred(msg)) waiters.splice(i, 1)[0]!.resolve(msg);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  const client: Client = {
    ws, buffer, closed,
    waitFor(pred, ms = 3000) {
      const hit = buffer.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const entry = { pred, resolve };
        waiters.push(entry);
        setTimeout(() => { const i = waiters.indexOf(entry); if (i >= 0) { waiters.splice(i, 1); reject(new Error("timeout waiting for frame")); } }, ms);
      });
    },
  };
  return new Promise((resolve, reject) => {
    ws.once("open", () => client.waitFor((m) => m.type === "CONNECTION_ESTABLISHED").then(() => resolve(client), reject));
    ws.once("error", reject);
  });
}
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
const within = <T,>(p: Promise<T>, ms: number): Promise<T | "timeout"> =>
  Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);

describe("H5 — sign-out ends that session's live feed", () => {
  it("closes every socket of the signed-out session (1008 signed_out), delivers nothing after, and leaves the person's other session alone", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const a = await signIn("chen");          // the browser that will sign out
    const b = await signIn("chen");          // the same person's phone
    const tab1 = await connect(a.cookie);
    const tab2 = await connect(a.cookie);    // a second tab of the same browser session
    const phone = await connect(b.cookie);

    await a.agent.post("/api/logout").expect(204);
    expect(await within(tab1.closed, 2000)).toEqual({ code: 1008, reason: "signed_out" });
    expect(await within(tab2.closed, 2000)).toEqual({ code: 1008, reason: "signed_out" });

    // A message sent to chen now reaches the phone only.
    const er = await signIn("er.doc");
    const convo = await er.agent.post("/api/messaging/conversations").send({ type: "direct", participantIds: [chenId] });
    await er.agent.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "after sign-out" }).expect(201);
    await phone.waitFor((m) => m.type === "MESSAGE_RECEIVED" && m.message.content === "after sign-out");
    expect(tab1.buffer.some((m) => m.type === "MESSAGE_RECEIVED")).toBe(false);
    expect(tab2.buffer.some((m) => m.type === "MESSAGE_RECEIVED")).toBe(false);
    expect(phone.ws.readyState).toBe(WebSocket.OPEN);
    // The signed-out cookie cannot open a new socket.
    const again = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: a.cookie } });
    const refused = await new Promise<number>((resolve) => again.on("close", (code) => resolve(code)));
    expect(refused).toBe(1008);
    phone.ws.close();
  });

  it("re-checks an open socket's session: one that stopped being valid without any announcement is closed", async () => {
    const lopezId = ctx.seedResult.userIds.lopez!;
    const s = await signIn("lopez");
    const sock = await connect(s.cookie);
    await settle(700); // several re-checks: a valid session stays connected
    expect(sock.ws.readyState).toBe(WebSocket.OPEN);
    // The account stops being valid behind the hub's back (no revocation hook).
    await ctx.handle.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, lopezId));
    const closed = await within(sock.closed, 3000);
    expect(closed).not.toBe("timeout");
    expect((closed as { code: number }).code).toBe(1008);
    await ctx.handle.db.update(users).set({ disabledAt: null }).where(eq(users.id, lopezId));
  });
});

describe("M2 / M4 — delivered and read are real, live events", () => {
  it("'sent' → the recipient's socket confirms → the sender hears MESSAGE_DELIVERED; a read reaches the reader's other device", async () => {
    const patelId = ctx.seedResult.userIds.patel!;
    const liu = await signIn("liu");
    const patel = await signIn("patel");
    const patel2 = await signIn("patel");
    const liuWs = await connect(liu.cookie);
    const patelWs = await connect(patel.cookie);
    const patelOther = await connect(patel2.cookie);
    const convo = await liu.agent.post("/api/messaging/conversations").send({ type: "direct", participantIds: [patelId] });
    const sent = await liu.agent.post("/api/messaging/send").send({ conversationId: convo.body.id, content: "ping" }).expect(201);

    const got = await patelWs.waitFor((m) => m.type === "MESSAGE_RECEIVED" && m.message.id === sent.body.id);
    expect(got.message.deliveries[0].status).toBe("sent"); // an open socket alone is not "delivered"
    expect(got.message.senderName).toBe("Dr. Julia Dawson");
    await settle(150);
    expect(liuWs.buffer.some((m) => m.type === "MESSAGE_DELIVERED")).toBe(false);

    // Someone else's id, and a non-participant's confirmation, change nothing.
    const lopez = await signIn("lopez");
    const lopezWs = await connect(lopez.cookie);
    lopezWs.ws.send(JSON.stringify({ type: "messages_delivered", messageIds: [sent.body.id] }));
    await settle(200);
    expect(liuWs.buffer.some((m) => m.type === "MESSAGE_DELIVERED")).toBe(false);

    patelWs.ws.send(JSON.stringify({ type: "messages_delivered", messageIds: [sent.body.id, "x", -1, 2 ** 40] }));
    const delivered = await liuWs.waitFor((m) => m.type === "MESSAGE_DELIVERED");
    expect(delivered).toMatchObject({ conversationId: convo.body.id, messageIds: [sent.body.id], userId: patelId });
    expect(JSON.stringify(delivered)).not.toContain("ping");

    await patel.agent.post("/api/messaging/messages/mark-read").send({ messageIds: [sent.body.id] }).expect(204);
    await liuWs.waitFor((m) => m.type === "MESSAGE_READ" && m.userId === patelId);
    const own = await patelOther.waitFor((m) => m.type === "MESSAGE_READ" && m.userId === patelId);
    expect(own.messageIds).toEqual([sent.body.id]);
    for (const c of [liuWs, patelWs, patelOther, lopezWs]) c.ws.close();
  });
});

describe("M8 — typing right after a send", () => {
  it("a typing_start inside the throttle window (right after the stop a send emits) is relayed, not dropped", async () => {
    const patelId = ctx.seedResult.userIds.patel!;
    const wu = await signIn("wu");
    const patel = await signIn("patel");
    const wuWs = await connect(wu.cookie);
    const patelWs = await connect(patel.cookie);
    const convo = await wu.agent.post("/api/messaging/conversations").send({ type: "direct", participantIds: [patelId] });
    const typing = () => patelWs.buffer.filter((m) => m.type === "user_typing" && m.conversationId === convo.body.id).map((m) => m.typing);

    wuWs.ws.send(JSON.stringify({ type: "typing_start", conversationId: convo.body.id }));
    await patelWs.waitFor((m) => m.type === "user_typing" && m.typing === true);
    // Send: the client emits typing_stop, and the user starts the next message at once.
    wuWs.ws.send(JSON.stringify({ type: "typing_stop", conversationId: convo.body.id }));
    wuWs.ws.send(JSON.stringify({ type: "typing_start", conversationId: convo.body.id }));
    await settle(TYPING_MIN_INTERVAL_MS + 400);
    expect(typing()).toEqual([true, false, true]);
    wuWs.ws.close();
    patelWs.ws.close();
  });
});
