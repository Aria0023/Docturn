import type { Express } from "express";
import { z } from "zod";
import { mobilePhoneInput, type DeviceToken, type User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { pushAllowedForOrg } from "../integrations/gates.js";
import { parseId } from "../params.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { findDirectThread } from "../services/covering.js";
import { getVapidPublicKey } from "../services/push.js";
import { storage } from "../storage.js";
import { fanOutMessage } from "./messaging.js";

/**
 * Will this person be alerted when DocTurn is closed? (findings 55 / 88)
 *
 *   GET  /api/me/alerts                       the caller's own status
 *   GET  /api/org/alert-reach                 every active person in the caller's hospital (directors)
 *   POST /api/org/alert-reach/:userId/remind  a DocTurn message from the director asking them to turn alerts on
 *
 * A closed app is reached only through a push-capable device registered for
 * the account: a browser's Web Push subscription or the native app's token.
 * (Raw iOS / Android tokens are not delivered by any transport yet, so they do
 * not count.) Each device row records when it last registered and when a
 * push to it last went through or was refused (server/services/push.ts):
 *   on       at least one device, and on one of them the last push went
 *            through (or none has been sent since it registered);
 *   failing  devices exist but the last push to each was refused;
 *   none     no push-capable device.
 * Counts and dates only — never a token, a subscription or a payload.
 */
const DELIVERABLE = new Set(["webpush", "expo"]);
const REACH_ROLES = ["director", "er_director"] as const;
// Who is listed for an ER director: the people their own screens manage.
const ER_DIRECTOR_SCOPE = new Set(["er_doctor", "er_director", "staff"]);

export const ALERTS_REMINDER_TEXT =
  "Please turn on DocTurn alerts so STAT messages and admissions reach you when the app is closed: open DocTurn on your phone and tap \u201cTurn on\u201d on the alerts banner (or My settings \u2192 Notifications). On iPhone, add DocTurn to your Home Screen first.";

export type AlertStatus = "on" | "failing" | "none";

function deviceWorks(t: DeviceToken): boolean {
  if (!t.lastFailureAt) return true;
  return !!t.lastSuccessAt && t.lastSuccessAt.getTime() >= t.lastFailureAt.getTime();
}

export function alertSummary(tokens: DeviceToken[]) {
  const usable = tokens.filter((t) => DELIVERABLE.has(t.platform));
  const working = usable.filter(deviceWorks);
  const max = (xs: Array<Date | null>) => xs.reduce<Date | null>((m, d) => (d && (!m || d > m) ? d : m), null);
  const status: AlertStatus = usable.length === 0 ? "none" : working.length ? "on" : "failing";
  return {
    status,
    devices: usable.length,
    lastRegisteredAt: max(usable.map((t) => t.lastSeenAt ?? t.createdAt)),
    lastDeliveredAt: max(usable.map((t) => t.lastSuccessAt)),
    lastFailedAt: max(usable.map((t) => t.lastFailureAt)),
  };
}

async function pushReady(orgId: number): Promise<boolean> {
  return pushAllowedForOrg(orgId);
}

const myPhoneBody = z.object({ phone: mobilePhoneInput }).strict();

export function registerAlertReachRoutes(app: Express) {
  // My own mobile number, for text escalation when SMS is set up (finding 87).
  app.get("/api/me/phone", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const fresh = await storage().getUserById(me.id);
    res.setHeader("Cache-Control", "no-store");
    res.json({ phone: fresh?.phone ?? null });
  });
  app.put("/api/me/phone", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const parsed = myPhoneBody.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error", field: "phone" });
    await storage().updateUser(me.id, { phone: parsed.data.phone });
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "account.phone_update",
      resourceType: "user",
      resourceId: me.id,
      // Never the number itself.
      details: { set: parsed.data.phone != null },
      riskLevel: "low",
    });
    res.json({ phone: parsed.data.phone });
  });

  app.get("/api/me/alerts", requireAuth, async (req, res) => {
    const me = currentUser(req);
    res.setHeader("Cache-Control", "no-store");
    const tokens = await storage().listDeviceTokens(me.id);
    res.json({
      ...alertSummary(tokens.filter((t) => t.organizationId === me.organizationId)),
      pushReady: await pushReady(me.organizationId),
      webPushReady: getVapidPublicKey() != null,
    });
  });

  app.get("/api/org/alert-reach", requireAuth, requireRole(...REACH_ROLES), async (req, res) => {
    const me = currentUser(req);
    res.setHeader("Cache-Control", "no-store");
    const [people, tokens] = await Promise.all([
      storage().listUsers(me.organizationId),
      storage().listOrgDeviceTokens(me.organizationId),
    ]);
    const byUser = new Map<number, DeviceToken[]>();
    for (const t of tokens) (byUser.get(t.userId) ?? byUser.set(t.userId, []).get(t.userId)!).push(t);
    const rows = people
      .filter((u) => !u.disabledAt && u.role !== "developer")
      .filter((u) => me.role !== "er_director" || ER_DIRECTOR_SCOPE.has(u.role))
      .map((u) => ({ userId: u.id, name: u.displayName, role: u.role, ...alertSummary(byUser.get(u.id) ?? []) }));
    res.json({ pushReady: await pushReady(me.organizationId), people: rows });
  });

  app.post("/api/org/alert-reach/:userId/remind", requireAuth, requireRole(...REACH_ROLES), async (req, res) => {
    const me = currentUser(req);
    const id = parseId(req.params.userId);
    if (id === null) return res.status(404).json({ error: "not_found" });
    // Scoped by the caller's organization: another hospital's account is 404.
    const target = await storage().getUser(me.organizationId, id);
    if (!target || target.disabledAt || target.role === "developer") return res.status(404).json({ error: "not_found" });
    if (me.role === "er_director" && !ER_DIRECTOR_SCOPE.has(target.role)) return res.status(404).json({ error: "not_found" });
    if (target.id === me.id) return res.status(400).json({ error: "self" });
    let convo = await findDirectThread(storage(), me.organizationId, me.id, target.id);
    if (!convo) {
      convo = await storage().createConversation({
        organizationId: me.organizationId,
        type: "direct",
        name: null,
        participantIds: [me.id, target.id],
        patientId: null,
      });
    }
    const message = await storage().createMessageDelivered(
      { conversationId: convo.id, organizationId: me.organizationId, senderId: me.id, content: ALERTS_REMINDER_TEXT, priority: "routine" },
      convo.participantIds,
    );
    await fanOutMessage(me as User, convo, message, true);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "alerts.reminder_sent",
      resourceType: "user",
      resourceId: target.id,
      details: { messageId: message.id },
      riskLevel: "low",
    });
    res.json({ ok: true, conversationId: convo.id });
  });
}
