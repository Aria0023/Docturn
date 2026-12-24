import type { Express, Request, Response } from "express";
import { z } from "zod";
import { CREDENTIAL, MAX_DISPLAY_NAME_LENGTH, MAX_USERNAME_LENGTH, mobilePhoneInput, USERNAME_PATTERN, type Role, type User } from "@shared/schema";
import { endSessionsOfDeactivatedUser, issueTemporaryPassword, isUniqueViolation, rotatePassword } from "../auth.js";
import { normalizeUsername } from "../usernames.js";
import { appendAudit } from "../audit.js";
import { checkSeatAvailability, seatRefusalBody } from "../billing/entitlements.js";
import { isBillableSeatRole } from "@shared/billing";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { releasePendingForHospitalist } from "../services/assignments.js";
import { onCallPinsFor, releaseConsultsForUser } from "../services/consults.js";
import { broadcastRotationChange } from "../services/notifications.js";
import { syncRotationAfterRoleChange } from "../services/provisioning.js";
import { signOutEverywhere } from "./session-policy.js";
import { storage } from "../storage.js";
import { operatorRoleOf } from "@shared/operator-roles";
import { activeOwnerCount } from "./owner-console.js";

/**
 * Workforce account lifecycle — the administrative half of HIPAA
 * §164.308(a)(3)/(a)(4): list the people in an organization, cut off a
 * leaver's access immediately, restore it, and issue a fresh one-time password.
 *
 * Who may act on whom (enforced here, mirrored in the UI):
 *   developer    → any account in any org except their own
 *   director     → any clinical account in THEIR org (never a developer)
 *   er_director  → er_doctor accounts in their org only
 * A target outside the caller's reach answers 404 (never 403) so the existence
 * of accounts in other tenants is not revealed.
 *
 * Deactivation flips users.disabled_at: sign-in is refused and every live
 * session stops deserialising on its next request (server/auth.ts) — including
 * any impersonated / managed-org portal a deactivated developer is inside —
 * and the live sockets of all of them are closed at once. It also takes the
 * provider off shift so routing never offers them a patient.
 */

const MANAGE_ROLES = ["director", "er_director", "developer"] as const;
/** The roles a director may move a person between (never `developer`). */
const CHANGEABLE_ROLES = ["hospitalist", "er_doctor", "er_director", "director", "staff"] as const;

async function reachableTarget(req: Request, res: Response): Promise<User | null> {
  const me = currentUser(req);
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "validation_error" });
    return null;
  }
  if (id === me.id) {
    res.status(409).json({ error: "cannot_act_on_self" });
    return null;
  }
  const target = await storage().getUserById(id);
  const allowed =
    !!target &&
    (me.role === "developer" ||
      (target.organizationId === me.organizationId &&
        target.role !== "developer" &&
        (me.role === "director" || (me.role === "er_director" && (target.role === "er_doctor" || target.role === "staff")))));
  if (!target || !allowed) {
    res.status(404).json({ error: "not_found" });
    return null;
  }
  return target;
}

function publicRow(
  u: User,
  orgCode: string,
  specialty: string | undefined,
  profile?: { id: number; consultantOnly: boolean },
) {
  return {
    id: u.id,
    name: u.displayName,
    username: u.username,
    role: u.role,
    org: orgCode,
    specialty: specialty ?? "",
    credential: u.credential,
    jobTitle: u.jobTitle ?? null,
    // For text escalation (finding 87). This list is only ever the caller's
    // own hospital (or the operator's console).
    phone: u.phone ?? null,
    disabled: !!u.disabledAt,
    mustChangePassword: !!u.mustChangePassword,
    // Their rotation profile (hospitalist accounts), and whether it is a
    // consultant's: answers consults, never offered an admission.
    hospitalistId: profile?.id ?? null,
    consultantOnly: !!profile?.consultantOnly,
  };
}

const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f]*$/;
/** What PATCH /api/accounts/:id/profile accepts. "" / null clears credential and job title. */
const profilePatchSchema = z
  .object({
    displayName: z.string().trim().min(1).max(MAX_DISPLAY_NAME_LENGTH).regex(NO_CONTROL),
    // The same shape self-registration accepts (shared/schema.ts).
    username: z.string().trim().min(3).max(MAX_USERNAME_LENGTH).regex(USERNAME_PATTERN),
    credential: z.union([z.enum(CREDENTIAL), z.literal(""), z.null()]),
    jobTitle: z.union([z.string().trim().max(60).regex(NO_CONTROL), z.null()]),
    // Mobile number for text escalation (finding 87); "" or null clears it.
    phone: z.union([mobilePhoneInput, z.null()]),
  })
  .partial();

function publicProfile(u: User) {
  return {
    id: u.id,
    name: u.displayName,
    username: u.username,
    credential: u.credential ?? null,
    jobTitle: u.jobTitle ?? null,
    phone: u.phone ?? null,
  };
}

export function registerAccountRoutes(app: Express) {
  // The people an administrator may manage, with account state. Developers get
  // every org; directors / ER directors get their own.
  app.get("/api/accounts", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    if (me.role === "developer") {
      // A developer's list is a CROSS-TENANT read (every tenant's workforce:
      // usernames, roles, credentials, account state) — the same data as
      // GET /api/dev/users, so the same ids-only row, filed BEFORE the read in
      // the developer's own (platform) org, never with organization_id NULL
      // (launch finding A.CON-SHO-9; see the header of server/routes/dev.ts).
      // A director's list of their own org is not cross-tenant: no row.
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "dev.users_list",
        resourceType: "user",
        resourceId: null,
        details: {},
        riskLevel: "low",
      });
    }
    const orgs = await storage().listOrganizations();
    const orgCode = new Map(orgs.map((o) => [o.id, o.code]));
    const users =
      me.role === "developer" ? await storage().listAllUsers() : await storage().listUsers(me.organizationId);
    const hosps =
      me.role === "developer"
        ? await storage().listAllHospitalists()
        : await storage().listHospitalists(me.organizationId);
    const specByUser = new Map(hosps.map((h) => [h.userId, h.specialty]));
    const profByUser = new Map(hosps.map((h) => [h.userId, { id: h.id, consultantOnly: h.consultantOnly }]));
    res.json(users.map((u) => publicRow(u, orgCode.get(u.organizationId) ?? "—", specByUser.get(u.id), profByUser.get(u.id))));
  });

  // Before removing someone's access (finding 51): the consult services where
  // they are the on-call or the backup, so the confirmation can say which
  // services will be left without anyone to alert.
  app.get("/api/accounts/:id/on-call-pins", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const target = await reachableTarget(req, res);
    if (!target) return;
    res.json({ id: target.id, services: await onCallPinsFor(storage(), target.organizationId, target) });
  });

  app.post("/api/accounts/:id/deactivate", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    // The platform always keeps an Owner who can sign in.
    if (!target.disabledAt && operatorRoleOf(target) === "owner" && (await activeOwnerCount()) <= 1) {
      return res.status(409).json({ error: "last_owner", message: "This is the only active Owner. Make someone else an Owner first." });
    }
    const pins = target.disabledAt ? [] : await onCallPinsFor(storage(), target.organizationId, target);
    if (!target.disabledAt) {
      await storage().updateUser(target.id, { disabledAt: new Date() });
      // Sessions that exist now must not come back to life on reactivation
      // (a lost device's cookie): revoke them, not just refuse them meanwhile.
      await storage().setUserSessionsRevokedAt(target.id, new Date());
      // Off the rotation immediately: a deactivated provider must never be
      // offered an admission or resolve as the on-call.
      const profile = await storage().getHospitalistByUser(target.organizationId, target.id);
      if (profile && profile.working) {
        await storage().updateHospitalist(target.organizationId, profile.id, { working: false });
        broadcastRotationChange(target.organizationId);
      }
      // Requests still waiting on them go to the next provider NOW, not after
      // the timeout: nobody can answer for an account that cannot sign in.
      if (profile) await releasePendingForHospitalist(storage(), target.organizationId, profile.id);
      // Consults still waiting on them are released too, and whoever asked is
      // told; every screen that lists them on call re-reads it as uncovered.
      await releaseConsultsForUser(storage(), target.organizationId, target.id);
    }
    // The live transports end now, not at the next reconnect: the target's
    // sockets and demo tokens, and the sockets of every borrowed session a
    // deactivated developer opened (idempotent for an already-disabled row).
    endSessionsOfDeactivatedUser(target.id);
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.deactivate",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username, role: target.role },
      riskLevel: "high",
    });
    res.json({
      ok: true,
      id: target.id,
      disabled: true,
      // Services now without an on-call (they were it), and those that lost
      // their backup — so the screen can say so and offer to pick someone.
      uncoveredServices: pins.filter((p) => p.as === "on_call").map(({ id, name }) => ({ id, name })),
      backupRemovedFrom: pins.filter((p) => p.as === "backup").map(({ id, name }) => ({ id, name })),
    });
  });

  app.post("/api/accounts/:id/reactivate", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    if (target.disabledAt) {
      // ── BILLING ─────────────────────────────────────────────────────────
      // A deactivated account is not a seat (server/billing/seats.ts), so
      // reactivating one CREATES a seat — the same event as adding an account,
      // through the same one check. Without it "deactivate someone, add
      // someone, reactivate the first" walks straight past the commitment the
      // Add screen enforces. The operator is never refused (audited by the
      // row below); a hospital with no contract is unaffected. Nothing
      // clinical is gated: the account simply stays deactivated.
      if (isBillableSeatRole(target.role)) {
        const seat = await checkSeatAvailability(
          storage(),
          target.organizationId,
          me.role === "developer" ? "operator" : "director",
        );
        if (!seat.allowed) {
          await appendAudit({
            organizationId: target.organizationId,
            userId: me.id,
            action: "billing.seat_refused",
            resourceType: "organization",
            resourceId: target.organizationId,
            details: {
              reason: seat.reason,
              seatsInUse: seat.seatsInUse,
              committedSeats: seat.committedSeats,
              via: "reactivation",
            },
            riskLevel: "medium",
          });
          return res.status(402).json(seatRefusalBody(seat));
        }
      }
      await storage().updateUser(target.id, { disabledAt: null });
    }
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.reactivate",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username, role: target.role },
      riskLevel: "high",
    });
    res.json({ ok: true, id: target.id, disabled: false });
  });

  /**
   * "Sign out everywhere" for another person (E2, module
   * enterprise.sessionPolicy): a leaver's forgotten tablet, a shared
   * workstation, a lost phone. Not a deactivation — the account still works,
   * it simply has no live session anywhere any more, and no password changes.
   * Durable: every session issued before this moment stops resolving on
   * every instance (users.sessions_revoked_at), and the live sockets close
   * now.
   */
  app.post("/api/accounts/:id/sessions/revoke-all", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    const ended = await signOutEverywhere(target, {});
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "auth.sign_out_everywhere",
      resourceType: "user",
      resourceId: target.id,
      details: { self: false, username: target.username, role: target.role, sessionsEnded: ended },
      riskLevel: "medium",
    });
    res.json({ ok: true, id: target.id, sessionsEnded: ended });
  });

  /**
   * Remote device wipe / lock for a LOST or STOLEN phone (enterprise-IT table
   * stakes; the same baseline TigerConnect / PerfectServe offer). Two things at
   * once, so nothing more reaches the device:
   *   • REUSE the sign-out-everywhere path (not a fork) with reason
   *     "remote_wipe" — every session of the person is revoked durably
   *     (users.sessions_revoked_at) and its live sockets close now, forcing
   *     re-authentication (and two-step where the org requires it) on the next
   *     sign-in on any device;
   *   • DELETE every push/device token of the person — no further content-free
   *     alert, and no cached-content wake, reaches the lost device.
   * Baseline (NOT behind the enterprise.sessionPolicy module): losing a phone
   * is not an upsell. Who may act on whom is `reachableTarget` (a director only
   * within their hospital; the operator through the operatorGate people.support
   * capability). High-risk, ids-only audit.
   */
  app.post("/api/accounts/:id/devices/wipe", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    const sessionsEnded = await signOutEverywhere(target, { reason: "remote_wipe" });
    const pushDevicesRemoved = await storage().deleteUserDeviceTokens(target.id);
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.devices_wiped",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username, role: target.role, sessionsEnded, pushDevicesRemoved },
      riskLevel: "high",
    });
    res.json({ ok: true, id: target.id, sessionsEnded, pushDevicesRemoved });
  });

  // Administrative password reset: mints a one-time credential, forces a
  // change on first use, and hands it back ONCE in this response. Nothing is
  // emailed or logged; the administrator relays it out-of-band. Every live
  // session and socket of the target ends (rotatePassword → session generation
  // + WebSocket revocation): whoever held the old credential is out now.
  app.post("/api/accounts/:id/reset-password", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    const temporaryPassword = issueTemporaryPassword();
    await rotatePassword(target.id, temporaryPassword, {
      mustChangePassword: true,
      reason: "password_reset",
    });
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.password_reset",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username },
      riskLevel: "high",
    });
    res.json({ ok: true, id: target.id, username: target.username, temporaryPassword });
  });

  /**
   * Change a person's ROLE — a hospitalist who becomes a director, an ER
   * physician who moves to the hospitalist group — without a second account
   * (which would split their message history and cost a second seat).
   *
   * A hospitalist DIRECTOR's decision only (or the operator's): an ER
   * director manages ER physicians' access, not what role anyone holds. Never
   * to or from `developer`, never on yourself (reachableTarget). What follows
   * from the change, all at once:
   *   • the rotation is kept consistent (services/provisioning.ts
   *     syncRotationAfterRoleChange): a new hospitalist gets a rotation
   *     profile; someone who can no longer accept admissions comes off shift
   *     and their waiting requests go to the next provider;
   *   • every session of theirs ends, so they sign in again INTO the new
   *     role's workspace instead of driving the old one against new rules;
   *   • a newly privileged account meets the MFA enrolment gate on that
   *     sign-in exactly as any director does.
   * The seat count does not change (every clinical role is one seat).
   */
  app.post("/api/accounts/:id/role", requireAuth, requireRole("director", "developer"), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    const role = String((req.body ?? {}).role ?? "") as Role;
    if (!(CHANGEABLE_ROLES as readonly string[]).includes(role)) {
      return res.status(400).json({ error: "validation_error" });
    }
    if (target.role === "developer") return res.status(404).json({ error: "not_found" });
    if (target.disabledAt) return res.status(409).json({ error: "user_deactivated" });
    if (target.role === role) return res.json({ ok: true, id: target.id, role, changed: false });
    const from = target.role as Role;
    await storage().updateUser(target.id, { role });
    await syncRotationAfterRoleChange(target, from, role);
    const ended = await signOutEverywhere(target, {});
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.role_change",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username, from, to: role, sessionsEnded: ended },
      riskLevel: "high",
    });
    res.json({ ok: true, id: target.id, role, changed: true, sessionsEnded: ended });
  });

  // What a person does, as the hospital words it ("Charge nurse, ED"). Shown
  // beside their name; it grants nothing. Empty clears it.
  app.post("/api/accounts/:id/job-title", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    const raw = (req.body ?? {}).jobTitle;
    const jobTitle = typeof raw === "string" ? raw.trim() : null;
    if (jobTitle === null || jobTitle.length > 60 || /[\u0000-\u001f\u007f-\u009f]/.test(jobTitle)) {
      return res.status(400).json({ error: "validation_error" });
    }
    await storage().updateUser(target.id, { jobTitle: jobTitle || null });
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.job_title",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username, set: !!jobTitle },
      riskLevel: "low",
    });
    res.json({ ok: true, id: target.id, jobTitle: jobTitle || null });
  });

  /**
   * Edit a person's profile: display name, username, credential, job title.
   * The hospitalist DIRECTOR's (own org) or the operator's (any org) — the
   * same two who may change a role; an ER director keeps the job-title route.
   * None of it grants anything: the role is not touched here. The username
   * stays unique within the organization (case-insensitively, exactly as at
   * creation) → 409 `username_taken`. A username is what the person types at
   * sign-in and what an identity provider matches on, so a change is filed at
   * medium risk with the old and the new one; their sessions are not ended
   * (a session is bound to the account, not to its username).
   */
  app.patch("/api/accounts/:id/profile", requireAuth, requireRole("director", "developer"), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    const parsed = profilePatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: "validation_error", field: String(parsed.error.issues[0]?.path[0] ?? "") });
    }
    const b = parsed.data;
    const patch: Partial<User> = {};
    if (b.displayName !== undefined && b.displayName !== target.displayName) patch.displayName = b.displayName;
    if (b.username !== undefined) {
      const username = normalizeUsername(b.username);
      if (username !== target.username) patch.username = username;
    }
    if (b.credential !== undefined && (b.credential || null) !== (target.credential ?? null)) {
      patch.credential = b.credential || null;
    }
    if (b.jobTitle !== undefined && (b.jobTitle || null) !== (target.jobTitle ?? null)) patch.jobTitle = b.jobTitle || null;
    if (b.phone !== undefined && (b.phone ?? null) !== (target.phone ?? null)) patch.phone = b.phone ?? null;
    // Nothing known to change (empty body or only unknown keys) is the
    // caller's mistake; the same values again is simply "unchanged".
    if (Object.keys(b).length === 0) return res.status(400).json({ error: "validation_error", field: "" });
    if (Object.keys(patch).length === 0) {
      return res.json({ ok: true, id: target.id, changed: false, user: publicProfile(target) });
    }
    if (patch.username !== undefined) {
      const dup = await storage().getUserByUsername(target.organizationId, patch.username);
      if (dup && dup.id !== target.id) return res.status(409).json({ error: "username_taken" });
    }
    let updated: User | undefined;
    try {
      updated = await storage().updateUser(target.id, patch);
    } catch (err) {
      // Two administrators picking the same username at once: the unique index decides.
      if (isUniqueViolation(err)) return res.status(409).json({ error: "username_taken" });
      throw err;
    }
    if (!updated) return res.status(404).json({ error: "not_found" });
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.profile_update",
      resourceType: "user",
      resourceId: target.id,
      details: {
        fields: Object.keys(patch).sort(),
        ...(patch.username !== undefined ? { previousUsername: target.username, username: patch.username } : {}),
      },
      riskLevel: patch.username !== undefined ? "medium" : "low",
    });
    res.json({ ok: true, id: target.id, changed: true, user: publicProfile(updated) });
  });

  // Administrative MFA reset for a locked-out clinician (lost phone, no backup
  // codes): clears their second factor so they can sign in with password alone
  // and enrol again. If the org requires MFA for their role, the enrolment
  // gate takes them straight back into setup. Audited high.
  app.post("/api/accounts/:id/reset-mfa", requireAuth, requireRole(...MANAGE_ROLES), async (req, res) => {
    const me = currentUser(req);
    const target = await reachableTarget(req, res);
    if (!target) return;
    await storage().clearMfa(target.id);
    await appendAudit({
      organizationId: target.organizationId,
      userId: me.id,
      action: "account.mfa_reset",
      resourceType: "user",
      resourceId: target.id,
      details: { username: target.username },
      riskLevel: "high",
    });
    res.json({ ok: true, id: target.id, twoFactorEnabled: false });
  });
}
