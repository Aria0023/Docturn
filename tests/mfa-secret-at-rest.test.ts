import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import speakeasy from "speakeasy";
import supertest from "supertest";
import { sql } from "drizzle-orm";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { sealPlainMfaSecrets } from "../server/services/mfa-secret-crypto.js";

/**
 * Finding 95: two-step secrets were stored as plain base32 in
 * mfa_credentials.secret, so any database backup could mint valid codes for
 * every director and the operator. They are now sealed with a key held
 * outside the database (derived from INTEGRATION_KEY), bound to the user, and
 * existing plain rows are sealed at start-up.
 */
const KEY = "a".repeat(64);
let ctx: TestContext;
beforeEach(async () => {
  vi.stubEnv("INTEGRATION_KEY", KEY);
  ctx = await createTestApp();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await ctx.handle.close();
});

const rawRows = async () =>
  (await ctx.handle.db.execute(sql`SELECT user_id, secret, pending_secret FROM mfa_credentials`)) as unknown as { rows: Array<{ user_id: number; secret: string; pending_secret: string | null }> };

describe("two-step secrets are sealed at rest (finding 95)", () => {
  it("enrolment stores no plain secret, and sign-in with a code still works", async () => {
    const { agent } = await login(ctx.app, { username: "chen" });
    const enroll = await agent.post("/api/mfa/enroll").expect(200);
    const secret = enroll.body.secret as string;
    let rows = (await rawRows()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.secret).not.toContain(secret);
    expect(rows[0]!.secret).toMatch(/^enc:v1:/);
    await agent.post("/api/mfa/verify").send({ code: speakeasy.totp({ secret, encoding: "base32" }) }).expect(200);
    rows = (await rawRows()).rows;
    expect(rows[0]!.secret).not.toContain(secret);

    const second = supertest.agent(ctx.app);
    expect((await second.post("/api/login").send({ orgCode: "ISPN", username: "chen", password: "docturn" })).status).toBe(202);
    const done = await second.post("/api/2fa/complete-login").send({ code: speakeasy.totp({ secret, encoding: "base32" }) });
    expect(done.status).toBe(200);
  });

  it("a sealed secret copied onto another person's row does not work for them", async () => {
    const { agent } = await login(ctx.app, { username: "chen" });
    await agent.post("/api/mfa/enroll").expect(200);
    const chenRow = (await rawRows()).rows[0]!;
    const patelId = ctx.seedResult.userIds.patel!;
    await ctx.handle.db.execute(sql`INSERT INTO mfa_credentials (user_id, secret, activated) VALUES (${patelId}, ${chenRow.secret}, true)`);
    await expect(ctx.storage.getMfaCredential(patelId)).rejects.toThrow();
  });

  it("existing plain rows are sealed at start-up and keep working", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    await ctx.handle.db.execute(sql`INSERT INTO mfa_credentials (user_id, secret, activated) VALUES (${chenId}, ${secret}, true)`);
    expect(await sealPlainMfaSecrets()).toBe(1);
    const row = (await rawRows()).rows[0]!;
    expect(row.secret).toMatch(/^enc:v1:/);
    expect((await ctx.storage.getMfaCredential(chenId))!.secret).toBe(secret);
    expect(await sealPlainMfaSecrets()).toBe(0); // idempotent
  });
});
