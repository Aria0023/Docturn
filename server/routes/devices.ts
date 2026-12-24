import type { Express } from "express";
import { z } from "zod";
import type { User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { restampSession, revokeOneSession } from "../auth.js";
import { currentUser, requireAuth } from "../rbac.js";
import { sidHashOf } from "../session-policy.js";
import { storage } from "../storage.js";
import { signOutEverywhere } from "./session-policy.js";

/**
 * "My devices" — a person's own view of where they are signed in, and the
 * self-service controls to sign one device out, sign every OTHER device out,
 * and (on the lost phone itself, through its push subscription) remove a push
 * device. Baseline security, NOT behind the enterprise.sessionPolicy module:
 * seeing and ending your own sessions is table stakes.
 *
 * What a session row can honestly say is derived from what we already record:
 * the browser/app it was opened from (a coarse platform + browser label from
 * the User-Agent — never the raw string, never a precise location, which we do
 * not record) and when it was first and last seen. The SHA-256 session-id hash
 * is the opaque handle the owner uses to sign one out; it reveals nothing (the
 * session id itself is never stored or sent).
 *
 * Enforcement is elsewhere and already live: a revoked registry row stops the
 * session resolving on its next HTTP request and at the socket upgrade
 * (server/session-policy.ts applySessionPolicy), on every instance, whether
 * the enterprise module is on or off; revokeOneSession closes its live sockets
 * now.
 */

/** A coarse, honest device label from a User-Agent — no raw UA, no location. */
export function describeDevice(ua: string | null | undefined): { platform: string; label: string } {
  const s = String(ua ?? "");
  let platform = "Web";
  if (/\biPad\b/.test(s)) platform = "iPad";
  else if (/\biPhone\b/.test(s) || (/\bMac OS X\b/.test(s) && /\bMobile\b/.test(s))) platform = "iPhone";
  else if (/\bAndroid\b/.test(s)) platform = "Android";
  else if (/\bWindows\b|\bMacintosh\b|\bLinux\b|\bCrOS\b/.test(s)) platform = "Web";
  let browser = "";
  if (/\bEdg\//.test(s)) browser = "Edge";
  else if (/\bOPR\/|\bOpera\b/.test(s)) browser = "Opera";
  else if (/\bChrome\//.test(s) && !/\bChromium\b/.test(s)) browser = "Chrome";
  else if (/\bFirefox\//.test(s)) browser = "Firefox";
  else if (/\bSafari\//.test(s) && /\bVersion\//.test(s)) browser = "Safari";
  const label = browser ? `${platform} · ${browser}` : s ? platform : "Unknown device";
  return { platform, label };
}

const revokeOneSchema = z.object({ sidHash: z.string().trim().min(1).max(128) });

export function registerDeviceRoutes(app: Express) {
  // The person's own live sessions + registered push devices.
  app.get("/api/account/devices", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const currentSidHash = req.sessionID ? sidHashOf(req.sessionID) : null;
    const [sessions, push] = await Promise.all([
      storage().listUserSessionsForDisplay(me.id),
      storage().listDeviceTokens(me.id),
    ]);
    res.json({
      currentSidHash,
      sessions: sessions.map((s) => {
        const d = describeDevice(s.userAgent);
        return {
          sidHash: s.sidHash,
          platform: d.platform,
          label: d.label,
          current: s.sidHash === currentSidHash,
          issuedAt: s.issuedAt,
          lastSeenAt: s.lastSeenAt,
        };
      }),
      // Push-registered devices (mobile PWA / native / web push). Ids + coarse
      // platform + reachability timestamps only — never the token/endpoint.
      pushDevices: push.map((t) => ({
        id: t.id,
        platform: t.platform,
        createdAt: t.createdAt,
        lastSeenAt: t.lastSeenAt,
        lastSuccessAt: t.lastSuccessAt,
        lastFailureAt: t.lastFailureAt,
      })),
    });
  });

  // Sign out ONE of my sessions (a device I no longer want signed in). The
  // row must be mine; the live sockets of that session close now, and its next
  // request / socket upgrade is rejected (reason "signed_out").
  app.post("/api/account/devices/revoke", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const parsed = revokeOneSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const row = await storage().getUserSession(parsed.data.sidHash);
    // A row that is not mine answers 404 — never reveal another person's
    // sessions, within or across tenants.
    if (!row || row.userId !== me.id || row.organizationId !== me.organizationId) {
      return res.status(404).json({ error: "not_found" });
    }
    if (!row.revokedAt) {
      await storage().revokeUserSessionById(row.id, "signed_out");
      revokeOneSession({ userId: me.id, sidHash: row.sidHash, reason: "signed_out" });
    }
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "auth.device_signed_out",
      resourceType: "user",
      resourceId: me.id,
      details: { self: true, current: row.sidHash === (req.sessionID ? sidHashOf(req.sessionID) : null) },
      riskLevel: "low",
    });
    res.json({ ok: true, id: me.id });
  });

  // Sign out every OTHER device of mine, keeping THIS session (re-stamped so it
  // survives the durable epoch, exactly as a self password change does).
  // Baseline counterpart of the module-gated /api/account/sessions/revoke-all.
  app.post("/api/account/devices/revoke-all", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const ended = await signOutEverywhere(me, { keepSessionId: req.sessionID });
    const fresh = (await storage().getUserById(me.id)) ?? me;
    await restampSession(req, fresh as User);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "auth.sign_out_everywhere",
      resourceType: "user",
      resourceId: me.id,
      details: { self: true, via: "my_devices", sessionsEnded: ended },
      riskLevel: "medium",
    });
    res.json({ ok: true, sessionsEnded: ended });
  });
}
