import type { Express, Request, Response } from "express";
import { completeLoginSchema, mfaVerifySchema, toSafeUser } from "@shared/schema";
import type { User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import {
  auditSuspendedSignIn,
  clearPendingMfa,
  ORG_SUSPENDED_BODY,
  resolvePendingMfa,
  signInRefusedBySuspension,
  verifyPassword,
  type PendingMfa,
} from "../auth.js";
import { currentUser, requireAuth } from "../rbac.js";
import {
  beginEnrollment,
  completeSecondFactor,
  generateBackupCodes,
  sendSmsOtp,
  sha256,
  verifyTotp,
} from "../services/mfa.js";
import { storage } from "../storage.js";

/**
 * Step-up check for changing an ACTIVE second factor (re-enrol, disable,
 * regenerate backup codes): the caller must present their current password
 * AND a currently valid factor (TOTP or an unused backup code). A stolen
 * session alone can never weaken MFA. Writes the 401/400 itself and returns
 * false when the step-up fails.
 */
async function stepUp(req: Request, res: Response, me: User): Promise<boolean> {
  const body = (req.body ?? {}) as { currentPassword?: unknown; code?: unknown };
  const password = typeof body.currentPassword === "string" ? body.currentPassword : "";
  const code = typeof body.code === "string" ? body.code.replace(/\s+/g, "") : "";
  if (!password || !code) {
    res.status(400).json({ error: "step_up_required" });
    return false;
  }
  const fresh = await storage().getUserById(me.id);
  if (!fresh || !(await verifyPassword(password, fresh.passwordHash))) {
    await appendAudit({ organizationId: me.organizationId, userId: me.id, action: "mfa.step_up_failed", resourceType: "user", resourceId: me.id, details: { reason: "password" }, riskLevel: "high" });
    res.status(401).json({ error: "wrong_password" });
    return false;
  }
  if (!(await completeSecondFactor(me.id, code))) {
    await appendAudit({ organizationId: me.organizationId, userId: me.id, action: "mfa.step_up_failed", resourceType: "user", resourceId: me.id, details: { reason: "code" }, riskLevel: "high" });
    res.status(401).json({ error: "invalid_code" });
    return false;
  }
  return true;
}

/**
 * A half-finished MFA sign-in was presented after the password it was begun
 * with stopped being valid (changed / reset) or the account was deactivated:
 * on the record at high risk under the user's own org — someone held a
 * now-superseded password. Nothing is written for an account that no longer
 * exists (there is no org to file it under).
 */
async function auditRevokedPending(pending: Extract<PendingMfa, { state: "revoked" }>): Promise<void> {
  if (!pending.user) return;
  await appendAudit({
    organizationId: pending.user.organizationId,
    userId: pending.user.id,
    action: "auth.mfa_pending_revoked",
    resourceType: "user",
    resourceId: pending.user.id,
    details: { reason: pending.user.disabledAt ? "account_disabled" : "password_changed" },
    riskLevel: "high",
  });
}

export function registerMfaRoutes(app: Express) {
  // Begin TOTP enrollment — returns the secret + otpauth URL for a QR code.
  // For an account that ALREADY has an active authenticator this is a
  // re-enrolment: it requires the step-up above, and the new secret is parked
  // as pending so the existing authenticator keeps working until the new one
  // is verified (nothing is silently destroyed by one click).
  app.post("/api/mfa/enroll", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const fresh = await storage().getUserById(me.id);
    const reenrol = !!fresh?.twoFactorEnabled;
    if (reenrol && !(await stepUp(req, res, me))) return;
    const { secret, otpauthUrl } = beginEnrollment(me.username);
    await storage().upsertMfaCredential(me.id, secret);
    if (reenrol) {
      await appendAudit({ organizationId: me.organizationId, userId: me.id, action: "mfa.reenroll_begin", resourceType: "user", resourceId: me.id, details: {}, riskLevel: "high" });
    }
    res.json({ secret, otpauthUrl, reenrol });
  });

  // Verify the first code of a (re-)enrolment → activate, return 10 backup codes ONCE.
  app.post("/api/mfa/verify", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const parsed = mfaVerifySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const cred = await storage().getMfaCredential(me.id);
    if (!cred) return res.status(409).json({ error: "not_enrolled" });
    const reenrol = !!cred.pendingSecret;
    const candidate = reenrol ? cred.pendingSecret! : cred.secret;
    if (!verifyTotp(candidate, parsed.data.code)) {
      return res.status(401).json({ error: "invalid_code" });
    }
    if (reenrol) await storage().promotePendingMfaSecret(me.id);
    else await storage().activateMfaCredential(me.id);
    await storage().updateUser(me.id, { twoFactorEnabled: true });
    const codes = generateBackupCodes(10);
    await storage().replaceBackupCodes(me.id, codes.map((c) => sha256(c)));
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: reenrol ? "mfa.reenroll" : "mfa.enable",
      resourceType: "user",
      resourceId: me.id,
      details: {},
      riskLevel: reenrol ? "high" : "medium",
    });
    res.json({ activated: true, backupCodes: codes });
  });

  // Turn MFA off for your own account (step-up required; audited high). If the
  // org requires MFA for this role, the enrolment gate re-engages immediately.
  app.post("/api/mfa/disable", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const fresh = await storage().getUserById(me.id);
    if (!fresh?.twoFactorEnabled) return res.status(409).json({ error: "not_enrolled" });
    if (!(await stepUp(req, res, me))) return;
    await storage().clearMfa(me.id);
    await appendAudit({ organizationId: me.organizationId, userId: me.id, action: "mfa.disable", resourceType: "user", resourceId: me.id, details: {}, riskLevel: "high" });
    res.json({ ok: true, twoFactorEnabled: false });
  });

  // Fresh backup codes (step-up required); every previous code is invalidated.
  app.post("/api/mfa/backup-codes/regenerate", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const fresh = await storage().getUserById(me.id);
    if (!fresh?.twoFactorEnabled) return res.status(409).json({ error: "not_enrolled" });
    if (!(await stepUp(req, res, me))) return;
    const codes = generateBackupCodes(10);
    await storage().replaceBackupCodes(me.id, codes.map((c) => sha256(c)));
    await appendAudit({ organizationId: me.organizationId, userId: me.id, action: "mfa.backup_codes_regenerated", resourceType: "user", resourceId: me.id, details: {}, riskLevel: "medium" });
    res.json({ backupCodes: codes });
  });

  // Request an SMS OTP for the pending login (alternative to TOTP). The code
  // never appears in the response — only whether a text went out. Without a
  // carrier able to deliver (production, no credentials) this fails closed.
  app.post("/api/2fa/request-sms", async (req, res) => {
    const pending = await resolvePendingMfa(req.session);
    // The organization was suspended between the password step and this one:
    // the pending login is void (resolveSessionUser), and the answer says why.
    if (pending.state === "revoked" && pending.user && !pending.user.disabledAt && (await signInRefusedBySuspension(pending.user))) {
      await auditSuspendedSignIn(pending.user, "second_factor");
      return res.status(403).json(ORG_SUSPENDED_BODY);
    }
    if (pending.state === "revoked") await auditRevokedPending(pending);
    if (pending.state !== "ok") return res.status(401).json({ error: "no_pending_login" });
    const result = await sendSmsOtp(pending.user.id);
    if (!result.sent && result.reason === "sms_unavailable") {
      return res.status(503).json({ sent: false, error: "sms_unavailable" });
    }
    res.json({ sent: result.sent });
  });

  // Complete a pending login with TOTP / SMS OTP / backup code.
  app.post("/api/2fa/complete-login", async (req, res, next) => {
    // The pending login is bound to the password generation its password
    // step was checked against (A.CON-SHO-16): if the password was changed or
    // reset since — or the account deactivated — it is void BEFORE any factor
    // is checked, so no TOTP/SMS/backup code is spent on it and a login begun
    // with the old password can never become a session.
    const pending = await resolvePendingMfa(req.session);
    // The organization was suspended between the password step and this one:
    // the pending login is void (resolveSessionUser), and the answer says why.
    if (pending.state === "revoked" && pending.user && !pending.user.disabledAt && (await signInRefusedBySuspension(pending.user))) {
      await auditSuspendedSignIn(pending.user, "second_factor");
      return res.status(403).json(ORG_SUSPENDED_BODY);
    }
    if (pending.state === "revoked") await auditRevokedPending(pending);
    if (pending.state !== "ok") return res.status(401).json({ error: "no_pending_login" });
    const parsed = completeLoginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });

    // The pending account is resolved FIRST so a failed factor is filed under
    // the user's own organization: a NULL-org row is invisible to every tenant
    // audit view and to the six-year archive, and (being user-keyed) used to
    // FK-block that tenant's force-delete.
    const user = pending.user;
    const ok = await completeSecondFactor(user.id, parsed.data.code);
    if (!ok) {
      await appendAudit({
        organizationId: user.organizationId,
        userId: user.id,
        action: "mfa.failed",
        resourceType: "user",
        resourceId: user.id,
        details: {},
        riskLevel: "high",
      });
      return res.status(401).json({ error: "invalid_code" });
    }

    clearPendingMfa(req.session);
    // `user` carries the generation the pending login was bound to, so the
    // session is stamped with exactly that one (serializeUser).
    req.login(user as unknown as Express.User, (err) => {
      if (err) return next(err);
      void appendAudit({
        organizationId: user.organizationId,
        userId: user.id,
        action: "auth.login_mfa",
        resourceType: "user",
        resourceId: user.id,
        details: {},
        riskLevel: "low",
      });
      res.status(200).json(toSafeUser(user as User));
    });
  });
}
