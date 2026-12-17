import { storage } from "../storage.js";
import { notificationDeps } from "./notifications.js";

/**
 * "Delivered" means one of the recipient's own devices has actually received
 * the message — never "the server stored it". It is recorded from two places:
 *
 *   - the realtime hub, when a recipient's socket confirms a MESSAGE_RECEIVED
 *     frame ({type:"messages_delivered", messageIds});
 *   - the HTTP reads that hand a device its messages (conversation list,
 *     thread page, reconnect sync).
 *
 * Each newly delivered message tells its SENDER live (MESSAGE_DELIVERED: ids
 * and a time, never content), so "Sent" turns "Delivered" without a reload.
 * Returns how many delivery rows changed.
 */
export async function recordDelivered(
  orgId: number,
  userId: number,
  messageIds?: number[],
): Promise<number> {
  const { at, rows } = await storage().markDelivered(orgId, userId, messageIds);
  if (rows.length === 0) return 0;
  const bySenderConvo = new Map<string, { senderId: number; conversationId: number; ids: number[] }>();
  for (const r of rows) {
    const key = r.senderId + ":" + r.conversationId;
    const g = bySenderConvo.get(key) ?? { senderId: r.senderId, conversationId: r.conversationId, ids: [] };
    g.ids.push(r.messageId);
    bySenderConvo.set(key, g);
  }
  for (const g of bySenderConvo.values()) {
    if (g.senderId === userId) continue;
    notificationDeps().ws.sendToUsers([g.senderId], {
      type: "MESSAGE_DELIVERED",
      conversationId: g.conversationId,
      messageIds: g.ids,
      userId,
      deliveredAt: at.toISOString(),
    });
  }
  return rows.length;
}
