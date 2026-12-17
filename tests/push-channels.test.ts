import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { setStorage } from "../server/storage.js";
import { LivePushTransport } from "../server/services/push.js";
import { expoChannelFor, expoMessageFor } from "../server/services/push-channels.js";

/**
 * Android notification channels for the native shell (mobile-app/): Expo's
 * push service routes a message to the channel named in `channelId`, so a
 * "STAT" channel the shell defines is only real if the server names it. The
 * channel is derived from the push TITLE (the same idiom webapp/sw.js uses to
 * pick the notification's navigation) — titles are the server's own
 * content-free strings, never message text, so the channel leaks nothing more
 * than the title already does.
 */
describe("push channels for the native shell", () => {
  it("maps every server push title to stat / urgent / routine", () => {
    // The literal titles the server sends (routes/messaging.ts, services/escalation.ts,
    // services/notifications.ts, routes/board.ts).
    expect(expoChannelFor("STAT secure message")).toBe("stat");
    expect(expoChannelFor("STAT message awaiting your acknowledgement")).toBe("stat");
    expect(expoChannelFor("Escalated STAT message needs attention")).toBe("stat");
    expect(expoChannelFor("Urgent secure message")).toBe("urgent");
    expect(expoChannelFor("New consult request")).toBe("urgent");
    expect(expoChannelFor("New assignment")).toBe("urgent");
    expect(expoChannelFor("New secure message")).toBe("routine");
    expect(expoChannelFor("")).toBe("routine");
    // "stat" must be the word, not a substring ("statistics", "status").
    expect(expoChannelFor("Status report")).toBe("routine");
  });

  it("builds a content-free Expo message: title + channel + priority, nothing else", () => {
    expect(expoMessageFor("ExponentPushToken[a]", "STAT secure message")).toEqual({
      to: "ExponentPushToken[a]", title: "STAT secure message", channelId: "stat", priority: "high",
    });
    expect(expoMessageFor("ExponentPushToken[b]", "Urgent secure message")).toEqual({
      to: "ExponentPushToken[b]", title: "Urgent secure message", channelId: "urgent", priority: "high",
    });
    expect(expoMessageFor("ExponentPushToken[c]", "New secure message")).toEqual({
      to: "ExponentPushToken[c]", title: "New secure message", channelId: "routine", priority: "default",
    });
  });

  describe("through the live transport", () => {
    let ctx: TestContext;
    beforeEach(async () => {
      ctx = await createTestApp();
      setStorage(ctx.storage);
    });
    afterEach(() => vi.unstubAllGlobals());

    it("the batch handed to Expo carries the channel per token, and the default sender posts it", async () => {
      const chenId = ctx.seedResult.userIds.chen!;
      const { agent: chen } = await login(ctx.app, { username: "chen" });
      await chen.post("/api/mobile/device-tokens").send({ token: "ExponentPushToken[abc]", platform: "expo" }).expect(201);

      const got: unknown[] = [];
      const custom = new LivePushTransport({ expoSend: async (msgs) => { got.push(...msgs); } });
      await custom.send(chenId, { title: "STAT secure message" });
      expect(got).toEqual([{ to: "ExponentPushToken[abc]", title: "STAT secure message", channelId: "stat", priority: "high" }]);

      const posted: Array<{ url: string; body: unknown }> = [];
      vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
        posted.push({ url, body: JSON.parse(init.body) });
        return new Response("{}", { status: 200 });
      });
      await new LivePushTransport().send(chenId, { title: "New secure message" });
      expect(posted).toHaveLength(1);
      expect(posted[0]!.url).toMatch(/exp\.host|expo\.dev/);
      expect(posted[0]!.body).toEqual([
        { to: "ExponentPushToken[abc]", title: "New secure message", channelId: "routine", priority: "default", sound: "default" },
      ]);
      // Still content-free: no body, no data, no patient anything.
      const keys = Object.keys((posted[0]!.body as Array<Record<string, unknown>>)[0]!).sort();
      expect(keys).toEqual(["channelId", "priority", "sound", "title", "to"]);
    });
  });
});

/**
 * Finding 57: code-team, admission and consult pushes all used to share the
 * one "docturn-other" notification — a later routine alert silently replaced
 * an unseen Code Stroke — and code activations went out on the quiet Android
 * channel. Each kind now has its own notification, the loud kinds stay on
 * screen and sound again, and a tap lands where the offer is.
 */
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { pushMetaFor } from "../server/services/push-channels.js";

describe("each alert kind has its own notification and channel (finding 57)", () => {
  // Every title the server sends (codes.ts, notifications.ts, assignments.ts,
  // consults.ts, handoffs.ts, messaging.ts, escalation.ts, unread-reminder.ts).
  const cases: Array<[string, string, string, boolean, string | null]> = [
    // title, tag, Android channel, stays on screen + sounds again, tap opens
    ["Code Stroke activated", "docturn-code", "stat", true, "codes"],
    ["Code STEMI activated", "docturn-code", "stat", true, "codes"],
    ["New assignment", "docturn-assign", "urgent", true, "dashboard"],
    ["An admission needs a hospitalist", "docturn-assign", "urgent", true, "dashboard"],
    ["STAT consult request", "docturn-consult", "stat", true, "dashboard"],
    ["Urgent consult request", "docturn-consult", "urgent", true, "dashboard"],
    ["New consult request", "docturn-consult", "urgent", true, "dashboard"],
    ["STAT secure message", "docturn-stat", "stat", true, "messages"],
    ["Escalated STAT message needs attention", "docturn-stat", "stat", true, "messages"],
    ["STAT message awaiting your acknowledgement", "docturn-stat", "stat", true, "messages"],
    ["Urgent secure message", "docturn-urgent", "urgent", false, "messages"],
    ["New secure message", "docturn-msg", "routine", false, "messages"],
    ["You have unread messages in DocTurn", "docturn-msg", "routine", false, "messages"],
    ["Hand-off notes waiting", "docturn-other", "routine", false, null],
    ["An admission you sent was accepted", "docturn-update", "routine", false, "dashboard"],
    ["A consult request was accepted", "docturn-update", "routine", false, "dashboard"],
  ];
  it("server: tag, channel, loudness and destination per title", () => {
    for (const [title, tag, channel, loud, nav] of cases) {
      expect(pushMetaFor(title), title).toEqual({ tag, channel, loud, nav });
      expect(expoChannelFor(title), title).toBe(channel);
    }
  });

  it("service worker: a Code Stroke is not replaced by a later hand-off note, and stays on screen", async () => {
    const src = readFileSync(new URL("../webapp/sw.js", import.meta.url), "utf8");
    const listeners: Record<string, (e: unknown) => void> = {};
    const shown: Array<{ title: string; opts: Record<string, unknown> }> = [];
    const self: Record<string, unknown> = {
      addEventListener: (t: string, fn: (e: unknown) => void) => { listeners[t] = fn; },
      location: { origin: "https://app.test" },
      registration: { showNotification: (title: string, opts: Record<string, unknown>) => { shown.push({ title, opts }); return Promise.resolve(); } },
      clients: { matchAll: () => Promise.resolve([]) },
      navigator: {},
    };
    runInNewContext(src, { self, caches: {}, URL, Response, fetch: () => Promise.reject(new Error("no")), console });
    const push = async (payload: Record<string, unknown>) => {
      const waits: Promise<unknown>[] = [];
      listeners.push!({ data: { json: () => payload }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
      await Promise.all(waits);
    };
    // What the live transport sends for each (pushMetaFor), as the browser receives it.
    for (const title of ["Code Stroke activated", "Hand-off notes waiting", "New assignment"]) {
      await push({ title, ...pushMetaFor(title) });
    }
    const [code, handoff, offer] = shown;
    expect(code!.opts.tag).toBe("docturn-code");
    expect(handoff!.opts.tag).not.toBe(code!.opts.tag);
    expect(code!.opts.requireInteraction).toBe(true);
    expect(code!.opts.renotify).toBe(true);
    expect(offer!.opts.tag).toBe("docturn-assign");
    expect(offer!.opts.requireInteraction).toBe(true);
    expect((offer!.opts.data as { nav: string }).nav).toBe("dashboard");
    // An old server's payload (title only) still gets its own kind from the title.
    await push({ title: "Code Sepsis activated" });
    expect(shown[3]!.opts.tag).toBe("docturn-code");
  });
});
