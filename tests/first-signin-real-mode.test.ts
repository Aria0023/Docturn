import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";
import speakeasy from "speakeasy";
import type { Express } from "express";
import { createApp } from "../server/app.js";
import { _resetSessionsRevokedCache, hashPassword } from "../server/auth.js";
import { createTestDb, setHandle, type DbHandle } from "../server/db.js";
import { DatabaseStorage, setStorage } from "../server/storage.js";
import { configureNotifications, NoopPush, NoopWs, _resetAcks } from "../server/services/notifications.js";
import { ConsoleSms } from "../server/services/sms.js";
import { _resetConfigCache } from "../server/config.js";
import { invalidateModules as _resetModuleCache } from "../server/modules.js";

/**
 * Finding 82: in REAL-patient mode (NODE_ENV=production, SYNTHETIC_DATA=false,
 * no lab override) two-step sign-in is required for privileged roles by
 * default. A freshly provisioned director also holds a one-time password.
 * Each gate used to refuse the other's route — the password change answered
 * mfa_enrollment_required and the enrolment answered password_change_required —
 * so the first person at every new hospital was locked out at the door.
 *
 * This boots the app the way production does (Secure cookie, TLS seen through
 * a trusted proxy) and walks a new director from the one-time password to a
 * working dashboard read.
 */

let handle: DbHandle;
let storage: DatabaseStorage;
let app: Express;

/** A cookie jar that carries the Secure session cookie (supertest's drops it over http). */
function client(a: Express) {
  let cookie = "";
  const send = async (method: "get" | "post" | "patch", path: string, body?: unknown) => {
    let r = supertest(a)[method](path).set("X-Forwarded-Proto", "https");
    if (cookie) r = r.set("Cookie", cookie);
    const res = body === undefined ? await r : await r.send(body as object);
    const set = res.headers["set-cookie"] as unknown as string[] | undefined;
    if (set && set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
    return res;
  };
  return {
    get: (p: string) => send("get", p),
    post: (p: string, b?: unknown) => send("post", p, b ?? {}),
    patch: (p: string, b?: unknown) => send("patch", p, b ?? {}),
  };
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SYNTHETIC_DATA", "false");
  vi.stubEnv("PHI_PREFLIGHT_OVERRIDE", "");
  handle = await createTestDb();
  setHandle(handle);
  storage = new DatabaseStorage(handle.db);
  setStorage(storage);
  _resetAcks();
  _resetConfigCache();
  _resetSessionsRevokedCache();
  _resetModuleCache();
  configureNotifications({ ws: new NoopWs(), push: new NoopPush(), smsFor: () => new ConsoleSms() });
  app = createApp({ sessionSecret: "s".repeat(48), rateLimiting: false, trustProxy: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  _resetModuleCache();
  await handle.close();
});

async function newHospitalWithDirector(role: "director" | "er_director" = "director") {
  const org = await storage.createOrganization({
    name: "Riverside General", code: "RIVER", city: null, state: null, timezone: "America/New_York",
    assignmentTimeoutMin: 15, roundRobinShiftTypes: ["day", "night"], rotationMode: "lowest_census", rotationIndex: 0,
  });
  const oneTime = "Temp-OneTime-Pass-9841";
  await storage.createUser({
    organizationId: org.id, username: "dana", passwordHash: await hashPassword(oneTime), role: role as never,
    displayName: "Dr. Dana Whitfield", credential: "MD" as never, phone: null, twoFactorEnabled: false,
    mustChangePassword: true,
  } as never);
  return { org, oneTime };
}

describe("first sign-in in real-patient mode (finding 82)", () => {
  for (const role of ["director", "er_director"] as const) {
    it(`a new ${role} goes from one-time password, to a new password, to two-step set-up, to the dashboard`, async () => {
      const { oneTime } = await newHospitalWithDirector(role);
      const c = client(app);
      const login = await c.post("/api/login", { orgCode: "RIVER", username: "dana", password: oneTime });
      expect(login.status).toBe(200);
      const me = await c.get("/api/user");
      expect(me.body.mustChangePassword).toBe(true);
      expect(me.body.mfaEnrollmentRequired).toBe(true);

      // Both gates hold the rest of the app…
      expect((await c.get("/api/assignments/pending")).status).toBe(403);

      // …but the password change goes through first (it used to answer mfa_enrollment_required).
      const pw = await c.patch("/api/account/password", { currentPassword: oneTime, newPassword: "Riverside-Strong-Pass-2026!" });
      expect(pw.status, JSON.stringify(pw.body)).toBe(200);

      // Then two-step set-up (it used to answer password_change_required).
      const enroll = await c.post("/api/mfa/enroll");
      expect(enroll.status, JSON.stringify(enroll.body)).toBe(200);
      const verify = await c.post("/api/mfa/verify", { code: speakeasy.totp({ secret: enroll.body.secret, encoding: "base32" }) });
      expect(verify.status, JSON.stringify(verify.body)).toBe(200);

      const after = await c.get("/api/user");
      expect(after.body.mustChangePassword).toBe(false);
      expect(after.body.mfaEnrollmentRequired).toBeUndefined();
      const dash = await c.get("/api/patient-board");
      expect(dash.status, JSON.stringify(dash.body)).toBe(200);
    });
  }

  it("the MFA gate still refuses everything else while the password is changed", async () => {
    const { oneTime } = await newHospitalWithDirector();
    const c = client(app);
    await c.post("/api/login", { orgCode: "RIVER", username: "dana", password: oneTime });
    await c.patch("/api/account/password", { currentPassword: oneTime, newPassword: "Riverside-Strong-Pass-2026!" });
    const r = await c.get("/api/patient-board");
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("mfa_enrollment_required");
  });
});
