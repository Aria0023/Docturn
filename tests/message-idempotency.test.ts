import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { messages } from "@shared/schema";
import { createTestApp, login, type TestContext } from "./helpers.js";

/**
 * Finding 138: a send whose reply was lost must not be stored twice when the
 * person taps Retry. The client sends its own id for each message
 * (clientMessageId) and repeats it on Retry; the server stores the message
 * once and answers a repeat with the stored copy (200), without alerting the
 * recipients a second time.
 */
let ctx: TestContext;
beforeEach(async () => { ctx = await createTestApp(); });
afterEach(async () => { await ctx.handle.close(); });

async function thread() {
  const { agent: chen } = await login(ctx.app, { username: "chen" });
  const convo = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [ctx.seedResult.userIds.patel!] });
  expect(convo.status).toBe(201);
  return { chen, convoId: convo.body.id as number };
}

async function stored(convoId: number) {
  return ctx.handle.db.select().from(messages).where(and(eq(messages.conversationId, convoId)));
}

describe("message send idempotency (clientMessageId)", () => {
  it("a repeated send with the same clientMessageId is stored once and answered with the same message", async () => {
    const { chen, convoId } = await thread();
    const body = { conversationId: convoId, content: "BP 80/40, please come", priority: "stat", clientMessageId: "c-3f1a9b2e-7d4c-4e8f-9a1b-2c3d4e5f6a7b" };
    const first = await chen.post("/api/messaging/send").send(body);
    expect(first.status).toBe(201);
    const pushesAfterFirst = ctx.push.sent.length;
    const again = await chen.post("/api/messaging/send").send(body);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.clientMessageId).toBe(body.clientMessageId);
    expect(await stored(convoId)).toHaveLength(1);
    // No second alert for the same message.
    expect(ctx.push.sent.length).toBe(pushesAfterFirst);
  });

  it("two sends racing with the same id still store one message", async () => {
    const { chen, convoId } = await thread();
    const body = { conversationId: convoId, content: "race", clientMessageId: "c-race-0001-abcdefabcdef" };
    const [a, b] = await Promise.all([chen.post("/api/messaging/send").send(body), chen.post("/api/messaging/send").send(body)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await stored(convoId)).toHaveLength(1);
  });

  it("different ids, or no id at all, are separate messages", async () => {
    const { chen, convoId } = await thread();
    await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "x", clientMessageId: "c-one-000000000000" });
    await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "x", clientMessageId: "c-two-000000000000" });
    await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "x" });
    await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "x" });
    expect(await stored(convoId)).toHaveLength(4);
  });

  it("the id is per sender: another person's message with the same id is not returned", async () => {
    const { chen, convoId } = await thread();
    const id = "c-shared-123456789abc";
    const mine = await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "from chen", clientMessageId: id });
    expect(mine.status).toBe(201);
    const { agent: patel } = await login(ctx.app, { username: "patel" });
    const theirs = await patel.post("/api/messaging/send").send({ conversationId: convoId, content: "from patel", clientMessageId: id });
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(mine.body.id);
    expect(theirs.body.content).toBe("from patel");
  });

  it("the same id reused for a different conversation is refused, never answered with the other thread's message", async () => {
    const { chen, convoId } = await thread();
    const other = await chen.post("/api/messaging/conversations").send({ type: "direct", participantIds: [ctx.seedResult.userIds.lopez!] });
    const id = "c-reuse-123456789abc";
    await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "a", clientMessageId: id });
    const clash = await chen.post("/api/messaging/send").send({ conversationId: other.body.id, content: "b", clientMessageId: id });
    expect(clash.status).toBe(409);
    expect(clash.body.error).toBe("client_message_id_reused");
    expect(JSON.stringify(clash.body)).not.toContain("\"a\"");
  });

  it("rejects a malformed clientMessageId", async () => {
    const { chen, convoId } = await thread();
    const bad = await chen.post("/api/messaging/send").send({ conversationId: convoId, content: "x", clientMessageId: "has spaces and <tags>" });
    expect(bad.status).toBe(400);
  });
});
