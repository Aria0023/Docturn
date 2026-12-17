/**
 * Android notification channels for the native shell (mobile-app/).
 *
 * Expo's push service delivers a message to the Android channel named in
 * `channelId`; the shell defines three (stat / urgent / routine — see
 * mobile-app/src/shell/push.ts) so a STAT wake-up can be loud and bypass
 * silent mode while a routine message stays quiet. The channel is derived from
 * the push TITLE — the server's own content-free string ("STAT secure message",
 * "New assignment", …), never message text or patient data — the same idiom
 * webapp/sw.js uses to pick where a tapped notification navigates. iOS ignores
 * `channelId`; `priority: "high"` asks both platforms to wake the device.
 */
export type ExpoChannel = "stat" | "urgent" | "routine";

export interface ExpoPushMessage {
  to: string;
  title: string;
  channelId: ExpoChannel;
  priority: "high" | "default";
}

/**
 * What kind of alert a push is, from the server's own fixed title (finding
 * 57). One place decides, for both carriers:
 *  - tag      the browser notification it occupies. Each kind has its own, so
 *             a later routine alert can never replace an unseen Code Stroke,
 *             admission offer or consult request on the lock screen;
 *  - channel  the native shell's Android channel (stat / urgent / routine);
 *  - loud     stays on screen until dealt with, and sounds again when another
 *             of the same kind arrives (codes, admission offers, consult
 *             requests, STAT);
 *  - nav      the screen a tap opens (the offer is on the Dashboard).
 * The values are fixed strings — never message text or patient data.
 */
export interface PushMeta {
  tag: string;
  channel: ExpoChannel;
  loud: boolean;
  nav: "messages" | "dashboard" | "codes" | null;
}
export function pushMetaFor(title: string): PushMeta {
  const t = String(title || "");
  if (/\bactivated$/.test(t)) return { tag: "docturn-code", channel: "stat", loud: true, nav: "codes" };
  if (/^New assignment$|needs a hospitalist/i.test(t)) return { tag: "docturn-assign", channel: "urgent", loud: true, nav: "dashboard" };
  if (/consult request$/i.test(t)) return { tag: "docturn-consult", channel: /\bSTAT\b/.test(t) ? "stat" : "urgent", loud: true, nav: "dashboard" };
  // Outcome notices for the sender ("An admission you sent was accepted", "A
  // consult request was declined", …): informational, their own slot.
  if (/^An admission you sent|consult request|consult\b/i.test(t)) return { tag: "docturn-update", channel: "routine", loud: false, nav: "dashboard" };
  if (/\bSTAT\b|escalat/i.test(t)) return { tag: "docturn-stat", channel: "stat", loud: true, nav: "messages" };
  if (/\burgent\b/i.test(t)) return { tag: "docturn-urgent", channel: "urgent", loud: false, nav: "messages" };
  if (/message/i.test(t)) return { tag: "docturn-msg", channel: "routine", loud: false, nav: "messages" };
  return { tag: "docturn-other", channel: "routine", loud: false, nav: null };
}

export function expoChannelFor(title: string): ExpoChannel {
  return pushMetaFor(title).channel;
}

/** The Expo message for one device token: title, channel and priority — nothing else. */
export function expoMessageFor(to: string, title: string): ExpoPushMessage {
  const channelId = expoChannelFor(title);
  return { to, title, channelId, priority: channelId === "routine" ? "default" : "high" };
}
