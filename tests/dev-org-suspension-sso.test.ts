import { afterEach, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { invalidateModules, setModule } from "../server/modules.js";
import { _resetOidcCaches } from "../server/sso/oidc.js";
import { _setSsoTransport } from "../server/routes/sso.js";
import { startOidcIssuer, type OidcFixture } from "./fixtures/oidc-issuer.js";
import { createTestApp, login, type TestContext } from "./helpers.js";

/**
 * A SUSPENDED organization signs nobody in through single sign-on either.
 * The SSO callback has no suspension check of its own: the refusal is the
 * chokepoint every req.login passes through (server/auth.ts serializeUser),
 * which is exactly what this proves — a sign-in path that forgets to ask is
 * still refused, and nothing is provisioned into a session.
 */

let ctx: TestContext;
let idp: OidcFixture;
let orgId: number;

beforeEach(async () => {
  ctx = await createTestApp();
  orgId = ctx.seedResult.orgId;
  invalidateModules();
  _resetOidcCaches();
  idp = await startOidcIssuer();
  _setSsoTransport((url, init) => fetch(url, init));
  await setModule(orgId, "enterprise.sso", true);
  process.env.INTEGRATION_KEY = "a".repeat(64);
  const { sealCredentials } = await import("../server/integrations/crypto.js");
  const sealed = sealCredentials(orgId, "sso-oidc", { clientSecret: "s3cret-client-secret-value" });
  await ctx.storage.upsertSsoConnection({
    organizationId: orgId,
    issuer: idp.url,
    clientId: "docturn-client",
    ciphertext: sealed.ciphertext,
    iv: sealed.iv,
    authTag: sealed.authTag,
    keyVersion: sealed.keyVersion,
    roleMapping: { claim: "groups", defaultRole: "hospitalist", map: {}, scopes: "openid profile email", acrMfaValue: null },
    ssoRequired: false,
    enabled: true,
    updatedBy: ctx.seedResult.userIds.director!,
  });
});

afterEach(async () => {
  _setSsoTransport(null);
  await idp.close();
  await ctx.handle.close();
});

async function throughIdp(agent: ReturnType<typeof supertest.agent>, claims: Record<string, unknown>) {
  const start = await agent.post("/api/auth/sso/start").send({ orgCode: "ISPN" });
  expect(start.status).toBe(200);
  const url = new URL(start.body.url);
  idp.nextToken({ claims: { nonce: url.searchParams.get("nonce")!, ...claims } });
  return agent.get(`/api/auth/sso/callback?code=authcode&state=${encodeURIComponent(url.searchParams.get("state")!)}`);
}

describe("single sign-on into a suspended organization", () => {
  it("works before, is refused (403 organization_suspended, no session) while suspended, works again after", async () => {
    const dev = (await login(ctx.app, { orgCode: "DOCTURN", username: "dev" })).agent;
    const claims = { sub: "u-1", preferred_username: "chen" };

    const before = supertest.agent(ctx.app);
    expect((await throughIdp(before, claims)).status).toBe(302);
    await before.get("/api/user").expect(200);

    await dev.post(`/api/dev/organizations/${orgId}/suspend`).send({ reason: "Review" }).expect(200);
    expect((await before.get("/api/user")).status).toBe(401);

    const during = supertest.agent(ctx.app);
    const refused = await throughIdp(during, claims);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("organization_suspended");
    expect((await during.get("/api/user")).status).toBe(401);

    await dev.post(`/api/dev/organizations/${orgId}/reactivate`).send({}).expect(200);
    const after = supertest.agent(ctx.app);
    expect((await throughIdp(after, claims)).status).toBe(302);
    await after.get("/api/user").expect(200);
  });
});
