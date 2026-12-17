import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import webpush from "web-push";
import { eq } from "drizzle-orm";
import { orgIntegrationCredentials } from "@shared/schema";
import { createTestApp, login, DEV_PASSWORD, type TestContext } from "./helpers.js";
import { hashPassword } from "../server/auth.js";
import { getModules, invalidateModules, setModule } from "../server/modules.js";
import { setExtractor, type AIExtractor } from "../server/services/ai-intake.js";
import { LivePushTransport } from "../server/services/push.js";
import {
  amionFeedFor,
  runScheduledAmionSyncAll,
  syncAmion,
} from "../server/services/amion.js";
import { epicConfigFor, runScheduledEpicSyncAll, syncEpic } from "../server/services/schedule-sources/epic-fhir.js";
import {
  configureIntegrations,
  guardedFetch,
  IntegrationCallError,
  isBlockedAddress,
  publicHttpsUrlProblem,
  resetIntegrationDeps,
} from "../server/integrations/http.js";
import { credentialKeyState, decryptCredentialRow, sealCredentials } from "../server/integrations/crypto.js";
import { INTEGRATION_IDS } from "../server/integrations/registry.js";
import { skipWhileRunning } from "../server/integrations/single-flight.js";

/**
 * The director's Integrations panel used to be a mock: "Connect" flipped a
 * browser boolean and toasted "Connected" while nothing reached the server.
 * These tests pin the REAL system (server/integrations/):
 *
 *   - status is computed from live configuration (env for platform-scope
 *     integrations, encrypted per-hospital credentials for Amion / Epic) and
 *     names missing settings, never their values;
 *   - the on/off switch is the org's gating module, flipped server-side,
 *     refused (409) when the integration is not configured or lacks a BAA,
 *     limited to integration modules of the caller's own org;
 *   - hospital credentials are write-only, AES-256-GCM at rest, need
 *     INTEGRATION_KEY, never come back in any response, and leave with the org;
 *   - "Test connection" makes a real but harmless call through an injectable
 *     fetch (no network in CI), times out, and is audited without secrets;
 *   - Amion / Epic read a hospital's own credentials before the legacy env.
 */

const AMION_HTML = readFileSync(new URL("./fixtures/amion-ocs.html", import.meta.url), "utf8");
const EPIC_BUNDLE = JSON.parse(
  readFileSync(new URL("./fixtures/epic-practitionerrole.json", import.meta.url), "utf8"),
);

const ENV_KEYS = [
  "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER",
  "OPENAI_API_KEY", "AI_EXTERNAL_PHI_OK", "USE_STUB_AI",
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT",
  "AMION_OCS_URL", "AMION_ORG_CODE", "AMION_SYNC_INTERVAL_MIN",
  "EPIC_FHIR_BASE_URL", "EPIC_CLIENT_ID", "EPIC_PRIVATE_KEY_PEM", "EPIC_TOKEN_URL", "EPIC_ORG_CODE",
  "INTEGRATION_KEY",
] as const;

const TWILIO = {
  TWILIO_ACCOUNT_SID: "AC" + "0123456789abcdef".repeat(2), // assembled at runtime: a SID-shaped literal trips GitHub push protection
  TWILIO_AUTH_TOKEN: "twilio-auth-token-SECRET-9f8e7d",
  TWILIO_FROM_NUMBER: "+15551230000",
};
const OPENAI_KEY = "sk-test-SECRET-openai-key-4b3a";
const KEY_HEX = "a".repeat(64);
const AMION_LOGIN = "SECRET-LOGIN-123";
const AMION_ORG_URL = `https://www.amion.com/cgi-bin/ocs?Lo=${AMION_LOGIN}`;

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
/** A line of the key material itself (the PEM header is not secret — placeholders show it). */
const KEY_BODY = PRIVATE_PEM.split("\n")[3]!;
const EPIC_CREDS = {
  baseUrl: "https://fhir.hospital-one.test/interconnect-fhir-oauth/api/FHIR/R4",
  clientId: "hospital-one-SECRET-client",
  privateKeyPem: PRIVATE_PEM,
  tokenUrl: "https://fhir.hospital-one.test/interconnect-fhir-oauth/oauth2/token",
};

const saved: Record<string, string | undefined> = {};
let ctx: TestContext;

/** A public address for every hostname — the SSRF guard's DNS check passes. */
const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

type Call = { url: string; init?: RequestInit };
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
/** Scripted outbound fetch: answers by URL, records every call. */
function scripted(handler: (url: string, init?: RequestInit) => Response | Promise<Response>, calls: Call[] = []) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
}

beforeEach(async () => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  invalidateModules();
  resetIntegrationDeps();
  configureIntegrations({ lookup: publicLookup });
  ctx = await createTestApp();
});
afterEach(async () => {
  resetIntegrationDeps();
  invalidateModules();
  setExtractor(null as unknown as AIExtractor);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await ctx.handle.close();
});

const director = () => login(ctx.app, { username: "director" }).then((r) => r.agent);
const devAgent = () => login(ctx.app, { orgCode: "DOCTURN", username: "dev" }).then((r) => r.agent);
const card = (body: any, id: string) => (body.integrations as any[]).find((c) => c.id === id);
// The operator's view of the demo hospital's cards: server setup, variable
// names and the Stripe card stay on the operator console (finding 134), so the
// checks on that detail read it as the operator does.
const operatorCards = async () => {
  const dev = await devAgent();
  return { get: (_p: string) => dev.get(`/api/integrations?orgId=${ctx.seedResult.orgId}`) };
};
const audit = (orgId: number) => ctx.storage.listAuditLogs(orgId, 500);

async function otherOrgWithDirector(code = "OTHR") {
  const org = await ctx.storage.createOrganization({
    name: code + " Medical Center",
    code,
    city: null,
    state: null,
    timezone: "America/New_York",
    assignmentTimeoutMin: 10,
    roundRobinShiftTypes: ["day", "night"],
    rotationMode: "lowest_census",
    rotationIndex: 0,
  });
  await ctx.storage.createUser({
    organizationId: org.id,
    username: "otherdirector",
    passwordHash: await hashPassword(DEV_PASSWORD),
    role: "director",
    displayName: "Dr. Other Director",
    credential: null,
    phone: null,
    twoFactorEnabled: false,
  });
  const { agent } = await login(ctx.app, { orgCode: code, username: "otherdirector" });
  return { org, agent };
}

// ── registry status from live configuration ─────────────────────────────────
describe("integration registry — status from live config", () => {
  it("lists the six real integrations; nothing configured → not_configured with missing NAMES", async () => {
    // A hospital's director sees no Stripe card and no server setup (finding 134).
    const mine = await (await director()).get("/api/integrations").expect(200);
    expect((mine.body.integrations as any[]).map((c) => c.id)).toEqual(INTEGRATION_IDS.filter((id) => id !== "stripe"));
    for (const c of (mine.body.integrations as any[]).filter((c) => c.scope === "platform")) {
      expect(c.setup).toEqual({ kind: "managed" });
      expect(c.missing).toEqual([]);
    }
    expect(JSON.stringify(mine.body)).not.toMatch(/TWILIO_|VAPID_|OPENAI_API_KEY|STRIPE_/);
    const res = await (await operatorCards()).get("/api/integrations").expect(200);
    expect(res.body.orgId).toBe(ctx.seedResult.orgId);
    expect((res.body.integrations as any[]).map((c) => c.id)).toEqual([...INTEGRATION_IDS]);
    expect([...INTEGRATION_IDS]).toEqual(["twilio-sms", "push", "openai-intake", "amion", "epic-fhir", "stripe"]);
    // Push is Web Push + Expo — never "Firebase".
    expect(JSON.stringify(res.body)).not.toMatch(/firebase|FCM/i);

    const tw = card(res.body, "twilio-sms");
    expect(tw).toMatchObject({ scope: "platform", module: "integration.sms", status: "not_configured", phi: false });
    expect(tw.missing).toEqual(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"]);
    expect(tw.canEnable).toBe(false);

    const ai = card(res.body, "openai-intake");
    expect(ai).toMatchObject({ scope: "platform", module: "integration.aiIntake", phi: true, baaRequired: true, status: "not_configured" });
    expect(ai.missing).toContain("OPENAI_API_KEY");

    const amion = card(res.body, "amion");
    expect(amion).toMatchObject({ scope: "organization", module: "schedule.amion", status: "not_configured" });
    expect(amion.setup.kind).toBe("credentials");
    const epic = card(res.body, "epic-fhir");
    expect(epic).toMatchObject({ scope: "organization", module: "schedule.epic", status: "not_configured", enabled: false });

    const push = card(res.body, "push");
    expect(push).toMatchObject({ scope: "platform", module: "integration.push", status: "not_configured" });
    expect(push.missing).toEqual(["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"]);

    // Stripe (docs/BILLING.md): the billing COLLECTION rail, platform-scope,
    // and the only integration that is never sent PHI by construction (an
    // allow-list payload builder throws on any other field), so it needs no
    // BAA. Unconfigured here, naming the two server settings it wants.
    const stripe = card(res.body, "stripe");
    expect(stripe).toMatchObject({
      scope: "platform",
      module: "billing.stripe",
      status: "not_configured",
      phi: false,
      baaRequired: false,
    });
    expect(stripe.missing).toEqual(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]);

    // Platform-scope cards tell the operator exactly where to set each variable.
    const steps = JSON.stringify(tw.setup.steps);
    expect(steps).toContain("Environment");
    expect(steps).toContain("/docturn/prod/TWILIO_AUTH_TOKEN");
    expect(steps).toContain("fetch-env-from-ssm.sh");
  });

  it("Twilio env present → active, and the response carries names, never values", async () => {
    Object.assign(process.env, TWILIO);
    const res = await (await director()).get("/api/integrations").expect(200);
    expect(card(res.body, "twilio-sms")).toMatchObject({ status: "active", enabled: true, missing: [] });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(TWILIO.TWILIO_AUTH_TOKEN);
    expect(body).not.toContain(TWILIO.TWILIO_ACCOUNT_SID);
    expect(body).not.toContain(TWILIO.TWILIO_FROM_NUMBER);
  });

  it("OpenAI: key without AI_EXTERNAL_PHI_OK → needs_baa; with it → active; USE_STUB_AI=true → not_configured", async () => {
    const agent = await operatorCards();
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    let ai = card((await agent.get("/api/integrations")).body, "openai-intake");
    expect(ai.status).toBe("needs_baa");
    expect(ai.missing).toEqual(["AI_EXTERNAL_PHI_OK"]);
    expect(ai.statusText).toMatch(/BAA/);
    process.env.AI_EXTERNAL_PHI_OK = "true";
    ai = card((await agent.get("/api/integrations")).body, "openai-intake");
    expect(ai.status).toBe("active");
    process.env.USE_STUB_AI = "true";
    ai = card((await agent.get("/api/integrations")).body, "openai-intake");
    expect(ai.status).toBe("not_configured");
    expect(ai.invalid).toContain("USE_STUB_AI");
    expect(JSON.stringify(ai)).not.toContain(OPENAI_KEY);
  });

  it("push: valid VAPID env → active; malformed → not_configured naming the bad variable", async () => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    const agent = await operatorCards();
    let push = card((await agent.get("/api/integrations")).body, "push");
    expect(push).toMatchObject({ status: "active", configSource: "env" });
    expect(JSON.stringify(push)).not.toContain(keys.privateKey);
    process.env.VAPID_PRIVATE_KEY = "not-a-key";
    push = card((await agent.get("/api/integrations")).body, "push");
    expect(push.status).toBe("not_configured");
    expect(push.invalid).toEqual(["VAPID_PRIVATE_KEY"]);
  });

  it("Amion env applies only to AMION_ORG_CODE's tenant", async () => {
    process.env.AMION_OCS_URL = "https://www.amion.com/cgi-bin/ocs?Lo=ENV-LOGIN";
    process.env.AMION_ORG_CODE = "ISPN";
    const mine = card((await (await director()).get("/api/integrations")).body, "amion");
    expect(mine).toMatchObject({ status: "active", configSource: "env" });
    expect(JSON.stringify(mine)).not.toContain("ENV-LOGIN");
    const { agent } = await otherOrgWithDirector();
    const theirs = card((await agent.get("/api/integrations")).body, "amion");
    expect(theirs.status).toBe("not_configured");
  });
});

// ── access control ──────────────────────────────────────────────────────────
describe("integrations — roles and tenancy", () => {
  it("hospitalists are refused every route (403); anonymous 401", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    await chen.get("/api/integrations").expect(403);
    await chen.patch("/api/integrations/twilio-sms").send({ enabled: false }).expect(403);
    await chen.post("/api/integrations/twilio-sms/test").expect(403);
    await chen.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(403);
    await chen.delete("/api/integrations/amion/credentials").expect(403);
    await supertest(ctx.app).get("/api/integrations").expect(401);
  });

  it("a director cannot read or touch another org (404), and only integration ids exist (404)", async () => {
    const { org } = await otherOrgWithDirector();
    const agent = await director();
    await agent.get(`/api/integrations?orgId=${org.id}`).expect(404);
    await agent.patch(`/api/integrations/twilio-sms?orgId=${org.id}`).send({ enabled: false }).expect(404);
    await agent.post(`/api/integrations/twilio-sms/test?orgId=${org.id}`).expect(404);
    await agent.put(`/api/integrations/amion/credentials?orgId=${org.id}`).send({ ocsUrl: AMION_ORG_URL }).expect(404);
    expect((await getModules(org.id))["integration.sms"]).toBe(true);
    // The allowlist: only the five integrations' gating modules are reachable.
    for (const id of ["broadcasts", "security.mfaRequired", "integration.sms", "ops.analytics"]) {
      await agent.patch(`/api/integrations/${id}`).send({ enabled: false }).expect(404);
    }
    expect((await getModules(ctx.seedResult.orgId)).broadcasts).toBe(true);
    // The developer module console is still developer-only.
    await agent.patch(`/api/dev/modules/${ctx.seedResult.orgId}`).send({ id: "integration.sms", enabled: false }).expect(403);
  });

  it("a developer may act on any org via ?orgId; the read is audited in that tenant's trail", async () => {
    const dev = await devAgent();
    const orgId = ctx.seedResult.orgId;
    const before = (await audit(orgId)).length;
    const res = await dev.get(`/api/integrations?orgId=${orgId}`).expect(200);
    expect(res.body.orgId).toBe(orgId);
    const rows = await audit(orgId);
    expect(rows.length).toBe(before + 1);
    expect(rows[0]).toMatchObject({ action: "dev.integrations_read", userId: ctx.seedResult.userIds.dev });
    await dev.patch(`/api/integrations/twilio-sms?orgId=${orgId}`).send({ enabled: false }).expect(200);
    expect((await getModules(orgId))["integration.sms"]).toBe(false);
    await dev.get("/api/integrations?orgId=99999").expect(404);
  });
});

// ── PATCH: the switch is the org's gating module ────────────────────────────
describe("PATCH /api/integrations/:id — real switch, refused when not ready", () => {
  it("refuses to enable a not_configured integration (409) and leaves the module alone", async () => {
    const agent = await director();
    const orgId = ctx.seedResult.orgId;
    // Disabling is always allowed.
    const off = await agent.patch("/api/integrations/twilio-sms").send({ enabled: false }).expect(200);
    expect(off.body.integration).toMatchObject({ id: "twilio-sms", enabled: false });
    expect((await getModules(orgId))["integration.sms"]).toBe(false);
    const refused = await agent.patch("/api/integrations/twilio-sms").send({ enabled: true }).expect(409);
    expect(refused.body).toMatchObject({ error: "integration_not_ready", status: "not_configured" });
    // A director is told it is not set up, in words — never the server's variable names (finding 134).
    expect(refused.body.missing).toEqual([]);
    expect(refused.body.reason).toBeTruthy();
    expect(refused.body.reason).not.toMatch(/TWILIO_/);
    // The operator gets the names.
    const dev = await devAgent();
    const opRefused = await dev.patch(`/api/integrations/twilio-sms?orgId=${orgId}`).send({ enabled: true }).expect(409);
    expect(opRefused.body.missing).toEqual(["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"]);
    expect((await getModules(orgId))["integration.sms"]).toBe(false);
    await agent.patch("/api/integrations/twilio-sms").send({ enabled: "yes" }).expect(400);
  });

  it("flips the module when configured, reflects it everywhere, and audits enable/disable", async () => {
    Object.assign(process.env, TWILIO);
    const agent = await director();
    const orgId = ctx.seedResult.orgId;
    const off = await agent.patch("/api/integrations/twilio-sms").send({ enabled: false }).expect(200);
    expect(off.body.integration.status).toBe("off");
    // The org's module map (what every gate reads) says off too.
    const mods = await agent.get("/api/modules").expect(200);
    expect(mods.body.modules["integration.sms"]).toBe(false);
    const on = await agent.patch("/api/integrations/twilio-sms").send({ enabled: true }).expect(200);
    expect(on.body.integration).toMatchObject({ status: "active", enabled: true });
    const rows = (await audit(orgId)).filter((r) => r.action.startsWith("integration."));
    expect(rows.map((r) => r.action)).toEqual(["integration.enable", "integration.disable"]);
    expect(rows[0]!.details).toEqual({ integration: "twilio-sms", module: "integration.sms" });
  });

  it("refuses to enable OpenAI without the BAA attestation (needs_baa)", async () => {
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    const agent = await director();
    await agent.patch("/api/integrations/openai-intake").send({ enabled: false }).expect(200);
    const refused = await agent.patch("/api/integrations/openai-intake").send({ enabled: true }).expect(409);
    expect(refused.body.status).toBe("needs_baa");
    process.env.AI_EXTERNAL_PHI_OK = "true";
    await agent.patch("/api/integrations/openai-intake").send({ enabled: true }).expect(200);
  });

  it("the developer module console applies the same readiness rule to integration modules", async () => {
    const dev = await devAgent();
    const orgId = ctx.seedResult.orgId;
    await dev.patch(`/api/dev/modules/${orgId}`).send({ id: "integration.sms", enabled: false }).expect(200);
    const refused = await dev.patch(`/api/dev/modules/${orgId}`).send({ id: "integration.sms", enabled: true }).expect(409);
    expect(refused.body.error).toBe("integration_not_ready");
    // Non-integration modules are unaffected.
    await dev.patch(`/api/dev/modules/${orgId}`).send({ id: "broadcasts", enabled: false }).expect(200);
  });
});

// ── the switch is enforced where the integration is used ────────────────────
describe("integration switches are enforced server-side", () => {
  it("SMS off → /api/sms/send refused, no text recorded", async () => {
    const agent = await director();
    await agent.patch("/api/integrations/twilio-sms").send({ enabled: false }).expect(200);
    const res = await agent.post("/api/sms/send").send({ to: "+15550001111", body: "hello" });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "module_disabled", module: "integration.sms" });
    expect(await ctx.storage.listSmsHistory(ctx.seedResult.orgId)).toHaveLength(0);
  });

  it("Twilio configured → the org's texts really go through Twilio; a carrier rejection is never 'sent'", async () => {
    Object.assign(process.env, TWILIO);
    const calls: Call[] = [];
    let status = 201;
    configureIntegrations({ fetch: scripted(() => json({ sid: "SM123" }, status), calls) });
    const agent = await director();
    const ok = await agent.post("/api/sms/send").send({ to: "+15550001111", body: "hello" });
    expect(ok.status).toBe(201);
    expect(calls[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO.TWILIO_ACCOUNT_SID}/Messages.json`);
    status = 401;
    const bad = await agent.post("/api/sms/send").send({ to: "+15550001111", body: "hello again" });
    expect(bad.status).toBe(503);
    expect(bad.body.error).toBe("sms_unavailable");
    expect(await ctx.storage.listSmsHistory(ctx.seedResult.orgId)).toHaveLength(1);
  });

  it("push off → no VAPID key, no device registration, and no delivery to that org's devices", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/e1", keys: { p256dh: "k", auth: "a" } };
    await chen.post("/api/mobile/device-tokens").send({ token: JSON.stringify(sub), platform: "webpush" }).expect(201);
    await (await director()).patch("/api/integrations/push").send({ enabled: false }).expect(200);
    expect((await chen.get("/api/push/vapid-key")).body).toEqual({ error: "module_disabled", module: "integration.push" });
    await chen.post("/api/mobile/device-tokens").send({ token: "ExponentPushToken[x]", platform: "expo" }).expect(404);
    const sent: string[] = [];
    const transport = new LivePushTransport({ webPushSend: async (_s, p) => { sent.push(p); }, expoSend: async () => {} });
    await transport.send(chenId, { title: "New secure message" });
    expect(sent).toHaveLength(0);
    // Sign-out can still remove the device's subscription.
    await chen.delete("/api/mobile/device-tokens/" + encodeURIComponent(JSON.stringify(sub))).expect(204);
  });

  it("AI intake off → the local extractor, even when the external one is configured", async () => {
    const calls: string[] = [];
    setExtractor({ async extract(note: string) { calls.push(note); return { initials: "ZZ", roomNumber: "1", issueSummary: "external", specialty: "General" }; } });
    const { agent: er } = await login(ctx.app, { username: "er.doc" });
    const on = await er.post("/api/patients/extract").send({ note: "Patient J.D. in room 204 with chest pain" }).expect(200);
    expect(on.body.issueSummary).toBe("external");
    await (await director()).patch("/api/integrations/openai-intake").send({ enabled: false }).expect(200);
    const off = await er.post("/api/patients/extract").send({ note: "Patient J.D. in room 204 with chest pain" }).expect(200);
    expect(off.body).toMatchObject({ initials: "JD", roomNumber: "204", specialty: "Cardiology" });
    expect(calls).toHaveLength(1);
  });
});

// ── per-hospital credentials ────────────────────────────────────────────────
describe("per-hospital credentials — write-only, encrypted at rest", () => {
  it("without INTEGRATION_KEY storage is disabled with a clear message, and nothing is stored", async () => {
    const agent = await director();
    const res = await agent.get("/api/integrations").expect(200);
    expect(res.body.credentialStorage).toMatchObject({ available: false });
    expect(res.body.credentialStorage.message).toMatch(/INTEGRATION_KEY/);
    const put = await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(503);
    expect(put.body.error).toBe("credential_storage_disabled");
    expect(await ctx.handle.db.select().from(orgIntegrationCredentials)).toHaveLength(0);
    // A short secret is not a key either.
    process.env.INTEGRATION_KEY = "too-short";
    expect(credentialKeyState()).toMatchObject({ ok: false });
  });

  it("stores ciphertext (not the secret), never returns it, decrypts correctly, and audits ids only", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    const put = await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    expect(JSON.stringify(put.body)).not.toContain(AMION_LOGIN);
    const c = put.body.integration;
    expect(c.setup.current).toMatchObject({ set: true, updatedByName: "Dr. Dana Director" });
    expect(c.setup.current.summary).toEqual({ host: "www.amion.com" });
    expect(c.configSource).toBe("organization");

    const rows = await ctx.handle.db.select().from(orgIntegrationCredentials);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ organizationId: ctx.seedResult.orgId, integrationId: "amion", keyVersion: 1 });
    expect(JSON.stringify(row)).not.toContain(AMION_LOGIN);
    expect(JSON.stringify(row)).not.toContain("amion.com/cgi-bin");
    expect(decryptCredentialRow(row)).toEqual({ ocsUrl: AMION_ORG_URL });

    const get = await agent.get("/api/integrations").expect(200);
    expect(JSON.stringify(get.body)).not.toContain(AMION_LOGIN);
    const auditRows = (await audit(ctx.seedResult.orgId)).filter((r) => r.action === "integration.credentials_set");
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.details).toEqual({ integration: "amion" });
    expect(JSON.stringify(await audit(ctx.seedResult.orgId))).not.toContain(AMION_LOGIN);
  });

  it("accepts a passphrase key (HKDF) and the Amion login alone; a changed key reads as unreadable, never as plaintext", async () => {
    process.env.INTEGRATION_KEY = "correct horse battery staple, but longer";
    expect(credentialKeyState()).toMatchObject({ ok: true, source: "hkdf" });
    const agent = await director();
    await agent.put("/api/integrations/amion/credentials").send({ login: AMION_LOGIN }).expect(200);
    const feed = await amionFeedFor(ctx.storage, ctx.seedResult.orgId);
    expect(feed).toMatchObject({ source: "organization" });
    expect(feed!.url).toBe(`https://www.amion.com/cgi-bin/ocs?Lo=${AMION_LOGIN}`);

    process.env.INTEGRATION_KEY = "b".repeat(64);
    expect(await amionFeedFor(ctx.storage, ctx.seedResult.orgId)).toBeNull();
    const amion = card((await agent.get("/api/integrations")).body, "amion");
    expect(amion.status).toBe("not_configured");
    expect(amion.statusText).toMatch(/INTEGRATION_KEY/);
  });

  it("validates fields: https Amion host only, no private hosts, Epic key must parse", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    for (const ocsUrl of [
      "http://www.amion.com/cgi-bin/ocs?Lo=x",
      "https://evil.example.com/ocs?Lo=x",
      "https://localhost/ocs?Lo=x",
    ]) {
      const r = await agent.put("/api/integrations/amion/credentials").send({ ocsUrl }).expect(400);
      expect(r.body.error).toBe("validation_error");
    }
    await agent.put("/api/integrations/amion/credentials").send({}).expect(400);
    const badKey = await agent.put("/api/integrations/epic-fhir/credentials").send({ ...EPIC_CREDS, privateKeyPem: "nope" }).expect(400);
    expect(badKey.body.field).toBe("privateKeyPem");
    for (const baseUrl of ["https://10.0.0.5/fhir", "https://169.254.169.254/latest", "http://fhir.hospital-one.test/R4"]) {
      await agent.put("/api/integrations/epic-fhir/credentials").send({ ...EPIC_CREDS, baseUrl }).expect(400);
    }
    // Platform-scope credentials stay in env/SSM — never stored through the UI.
    const plat = await agent.put("/api/integrations/twilio-sms/credentials").send({ authToken: "x" }).expect(400);
    expect(plat.body.error).toBe("platform_scope");
  });

  it("Epic credentials: off until switched on, then active; DELETE clears them (audited)", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    const put = await agent.put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    expect(put.body.integration.status).toBe("off"); // schedule.epic defaults off
    expect(put.body.integration.setup.current.summary).toEqual({
      baseUrlHost: "fhir.hospital-one.test",
      tokenUrlHost: "fhir.hospital-one.test",
    });
    expect(JSON.stringify(put.body)).not.toContain(KEY_BODY);
    expect(JSON.stringify(put.body)).not.toContain(EPIC_CREDS.clientId);
    const on = await agent.patch("/api/integrations/epic-fhir").send({ enabled: true }).expect(200);
    expect(on.body.integration.status).toBe("active");

    // A partial update keeps the stored secrets it does not name.
    await agent.put("/api/integrations/epic-fhir/credentials").send({ tokenUrl: "" , baseUrl: EPIC_CREDS.baseUrl }).expect(200);
    const cfg = await epicConfigFor(ctx.storage, ctx.seedResult.orgId);
    expect(cfg).toMatchObject({ source: "organization", clientId: EPIC_CREDS.clientId });

    const del = await agent.delete("/api/integrations/epic-fhir/credentials").expect(200);
    expect(del.body.integration.status).toBe("not_configured");
    expect(await ctx.handle.db.select().from(orgIntegrationCredentials)).toHaveLength(0);
    const actions = (await audit(ctx.seedResult.orgId)).map((r) => r.action);
    expect(actions).toContain("integration.credentials_cleared");
    expect(JSON.stringify(await audit(ctx.seedResult.orgId))).not.toContain(KEY_BODY);
  });

  it("credentials leave with the organization — and nothing the panel wrote blocks the delete", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    Object.assign(process.env, TWILIO);
    configureIntegrations({ fetch: scripted(() => json({ status: "active" })) });
    const { org, agent } = await otherOrgWithDirector("GONE");
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    // A platform-scope test result is stored with the PLATFORM org; the tenant's
    // director running it must not leave an FK to their user there.
    await agent.post("/api/integrations/twilio-sms/test").expect(200);
    await agent.patch("/api/integrations/twilio-sms").send({ enabled: false }).expect(200);
    const of = () => ctx.handle.db.select().from(orgIntegrationCredentials).where(eq(orgIntegrationCredentials.organizationId, org.id));
    expect(await of()).toHaveLength(1);
    await ctx.storage.deleteOrganization(org.id);
    expect(await of()).toHaveLength(0);
    expect(await ctx.storage.getOrganization(org.id)).toBeUndefined();
  });
});

// ── test connection ─────────────────────────────────────────────────────────
describe("POST /api/integrations/:id/test — real, harmless, audited", () => {
  it("Twilio: GETs the account with basic auth (never sends a text); success + failure", async () => {
    Object.assign(process.env, TWILIO);
    const calls: Call[] = [];
    let status = 200;
    configureIntegrations({
      fetch: scripted((url) => (status === 200 ? json({ sid: TWILIO.TWILIO_ACCOUNT_SID, status: "active" }) : json({ code: 20003 }, status)), calls),
    });
    const agent = await director();
    const ok = await agent.post("/api/integrations/twilio-sms/test").expect(200);
    expect(ok.body).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO.TWILIO_ACCOUNT_SID}.json`);
    expect(calls[0]!.init?.method ?? "GET").toBe("GET");
    const auth = (calls[0]!.init?.headers as Record<string, string>).Authorization;
    expect(auth).toBe("Basic " + Buffer.from(`${TWILIO.TWILIO_ACCOUNT_SID}:${TWILIO.TWILIO_AUTH_TOKEN}`).toString("base64"));
    expect(calls.some((c) => c.url.includes("Messages"))).toBe(false);
    expect(JSON.stringify(ok.body)).not.toContain(TWILIO.TWILIO_AUTH_TOKEN);

    status = 401;
    const bad = await agent.post("/api/integrations/twilio-sms/test").expect(200);
    expect(bad.body).toMatchObject({ ok: false, code: "http_401" });
    expect(bad.body.integration.status).toBe("error");
    expect(bad.body.integration.lastCheck).toMatchObject({ kind: "test", ok: false });

    const rows = (await audit(ctx.seedResult.orgId)).filter((r) => r.action === "integration.test");
    expect(rows.map((r) => r.details)).toEqual([
      { integration: "twilio-sms", ok: false, code: "http_401" },
      { integration: "twilio-sms", ok: true, code: "ok" },
    ]);
    expect(JSON.stringify(rows)).not.toContain(TWILIO.TWILIO_AUTH_TOKEN);
  });

  it("times out (bounded) instead of hanging", async () => {
    Object.assign(process.env, TWILIO);
    configureIntegrations({
      timeoutMs: 50,
      fetch: ((_u: unknown, init?: RequestInit) =>
        new Promise((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
        })) as typeof fetch,
    });
    const started = Date.now();
    const res = await (await director()).post("/api/integrations/twilio-sms/test").expect(200);
    expect(res.body).toMatchObject({ ok: false, code: "timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("refuses to 'test' something with no credentials (409), never pretending", async () => {
    const res = await (await director()).post("/api/integrations/twilio-sms/test").expect(409);
    expect(res.body).toMatchObject({ error: "integration_not_configured" });
  });

  it("OpenAI: GET /v1/models with the key; a needs_baa key may still be verified; 401 fails", async () => {
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    const calls: Call[] = [];
    let status = 200;
    configureIntegrations({ fetch: scripted(() => (status === 200 ? json({ data: [{ id: "gpt-4o-mini" }] }) : json({}, status)), calls) });
    const agent = await director();
    const ok = await agent.post("/api/integrations/openai-intake/test").expect(200);
    expect(ok.body.ok).toBe(true);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/models");
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(ok.body.integration.status).toBe("needs_baa"); // a working key is still not a BAA
    status = 401;
    const bad = await agent.post("/api/integrations/openai-intake/test").expect(200);
    expect(bad.body).toMatchObject({ ok: false, code: "http_401" });
    expect(JSON.stringify(await audit(ctx.seedResult.orgId))).not.toContain(OPENAI_KEY);
  });

  it("push: well-formed VAPID keys pass, a malformed pair fails", async () => {
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    configureIntegrations({ runningVapidKey: () => keys.publicKey });
    const agent = await director();
    const ok = await agent.post("/api/integrations/push/test").expect(200);
    expect(ok.body.ok).toBe(true);
    // The server process is running with a different key → say so.
    configureIntegrations({ runningVapidKey: () => null });
    const notRunning = await agent.post("/api/integrations/push/test").expect(200);
    expect(notRunning.body).toMatchObject({ ok: false, code: "push_not_running" });
  });

  it("Amion: fetches the hospital's OCS URL and parses it with the real parser; failure + private-address block", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    const calls: Call[] = [];
    let mode: "ok" | "404" = "ok";
    configureIntegrations({
      fetch: scripted(() => (mode === "ok" ? new Response(AMION_HTML, { status: 200, headers: { "Content-Type": "text/html" } }) : new Response("gone", { status: 404 })), calls),
    });
    const ok = await agent.post("/api/integrations/amion/test").expect(200);
    expect(ok.body).toMatchObject({ ok: true });
    expect(ok.body.detail).toMatch(/13/);
    expect(calls[0]!.url).toBe(AMION_ORG_URL);
    expect(JSON.stringify(ok.body)).not.toContain(AMION_LOGIN);
    // A test never touches the roster.
    expect(await ctx.storage.getOrgSetting(ctx.seedResult.orgId, "amionSync")).toBeFalsy();

    mode = "404";
    const bad = await agent.post("/api/integrations/amion/test").expect(200);
    expect(bad.body).toMatchObject({ ok: false, code: "http_404" });

    // DNS that points a hospital's host at a private address is refused before any request.
    calls.length = 0;
    configureIntegrations({ lookup: async () => [{ address: "10.1.2.3", family: 4 }] });
    const blocked = await agent.post("/api/integrations/amion/test").expect(200);
    expect(blocked.body).toMatchObject({ ok: false, code: "blocked_address" });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(await audit(ctx.seedResult.orgId))).not.toContain(AMION_LOGIN);
  });

  it("Epic: obtains an access token with the signed JWT client", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    await agent.put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    const calls: Call[] = [];
    let status = 200;
    configureIntegrations({ fetch: scripted(() => (status === 200 ? json({ access_token: "tok", expires_in: 300 }) : json({}, status)), calls) });
    const ok = await agent.post("/api/integrations/epic-fhir/test").expect(200);
    expect(ok.body.ok).toBe(true);
    expect(calls[0]!.url).toBe(EPIC_CREDS.tokenUrl);
    expect(String(calls[0]!.init?.body)).toContain("client_assertion=");
    status = 400;
    const bad = await agent.post("/api/integrations/epic-fhir/test").expect(200);
    expect(bad.body).toMatchObject({ ok: false });
    expect(JSON.stringify(await audit(ctx.seedResult.orgId))).not.toContain(EPIC_CREDS.clientId);
  });
});

// ── Amion / Epic read per-org credentials before env ────────────────────────
describe("Amion / Epic — each hospital's own credentials first, env as fallback", () => {
  it("Amion: org credentials beat AMION_OCS_URL for the same org, and the loop syncs every connected org", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    process.env.AMION_OCS_URL = "https://www.amion.com/cgi-bin/ocs?Lo=ENV-LOGIN";
    process.env.AMION_ORG_CODE = "ISPN";
    const calls: Call[] = [];
    configureIntegrations({ fetch: scripted(() => new Response(AMION_HTML, { status: 200, headers: { "Content-Type": "text/html" } }), calls) });

    // Env only → env feed.
    expect(await amionFeedFor(ctx.storage, ctx.seedResult.orgId)).toMatchObject({ source: "env" });
    await (await director()).put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    expect(await amionFeedFor(ctx.storage, ctx.seedResult.orgId)).toMatchObject({ source: "organization", url: AMION_ORG_URL });

    const state = await syncAmion(ctx.storage, { orgId: ctx.seedResult.orgId });
    expect(state.lastStatus).toBe("ok");
    expect(calls.map((c) => c.url)).toEqual([AMION_ORG_URL]);

    // A second hospital connects its own feed; the scheduled loop pulls both.
    const { org, agent } = await otherOrgWithDirector();
    const otherUrl = "https://www.amion.com/cgi-bin/ocs?Lo=OTHER-LOGIN";
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: otherUrl }).expect(200);
    calls.length = 0;
    const outcomes = await runScheduledAmionSyncAll(ctx.storage);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { orgId: ctx.seedResult.orgId, outcome: "synced" },
        { orgId: org.id, outcome: "synced" },
      ]),
    );
    expect(calls.map((c) => c.url).sort()).toEqual([AMION_ORG_URL, otherUrl].sort());
    expect(((await ctx.storage.getOrgSetting(org.id, "amionSync")) as { rowCount: number }).rowCount).toBe(13);

    // Switched off for one org → that org is skipped, the other still syncs.
    await setModule(org.id, "schedule.amion", false);
    const again = await runScheduledAmionSyncAll(ctx.storage);
    expect(again).toEqual(expect.arrayContaining([{ orgId: org.id, outcome: "skipped_module_off" }]));
  });

  it("Epic: org credentials beat EPIC_* env for the same org and drive the sync", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const envFor = {
      EPIC_FHIR_BASE_URL: "https://env-epic.test/api/FHIR/R4",
      EPIC_CLIENT_ID: "env-client",
      EPIC_PRIVATE_KEY_PEM: PRIVATE_PEM,
      EPIC_TOKEN_URL: "https://env-epic.test/oauth2/token",
      EPIC_ORG_CODE: "ISPN",
    } as NodeJS.ProcessEnv;
    expect(await epicConfigFor(ctx.storage, ctx.seedResult.orgId, envFor)).toMatchObject({ source: "env", clientId: "env-client" });
    await (await director()).put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    expect(await epicConfigFor(ctx.storage, ctx.seedResult.orgId, envFor)).toMatchObject({
      source: "organization",
      clientId: EPIC_CREDS.clientId,
      tokenUrl: EPIC_CREDS.tokenUrl,
    });

    const calls: Call[] = [];
    const fetchImpl = scripted((url) => {
      if (url === EPIC_CREDS.tokenUrl) return json({ access_token: "tok-1" });
      if (url.includes("/PractitionerRole?")) return json(EPIC_BUNDLE);
      return json({}, 404);
    }, calls);
    const state = await syncEpic(ctx.storage, { orgId: ctx.seedResult.orgId, fetchImpl, env: envFor, now: () => new Date("2026-09-03T12:00:00Z") });
    expect(state.lastStatus).toBe("ok");
    expect(state.rowCount).toBe(3);
    expect(calls[0]!.url).toBe(EPIC_CREDS.tokenUrl);
    expect(calls.every((c) => !c.url.includes("env-epic.test"))).toBe(true);
    expect(JSON.stringify(await ctx.storage.getOrgSetting(ctx.seedResult.orgId, "epicSync"))).not.toContain(EPIC_CREDS.clientId);
  });
});

// ── developer overview ──────────────────────────────────────────────────────
describe("GET /api/dev/integrations — the same truth across orgs", () => {
  it("developer sees every org's status per integration (audited); directors are refused", async () => {
    Object.assign(process.env, TWILIO);
    const dev = await devAgent();
    const platformId = ctx.seedResult.platformOrgId;
    const before = (await audit(platformId)).length;
    const res = await dev.get("/api/dev/integrations").expect(200);
    expect((res.body.integrations as any[]).map((i) => i.id)).toEqual([...INTEGRATION_IDS]);
    const ispn = (res.body.orgs as any[]).find((o) => o.orgId === ctx.seedResult.orgId);
    expect(ispn.statuses["twilio-sms"]).toBe("active");
    expect(ispn.statuses["amion"]).toBe("not_configured");
    expect(JSON.stringify(res.body)).not.toContain(TWILIO.TWILIO_AUTH_TOKEN);
    expect((await audit(platformId)).length).toBe(before + 1);
    expect((await audit(platformId))[0]!.action).toBe("dev.integrations_overview");
    await (await director()).get("/api/dev/integrations").expect(403);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Verifier findings on the first cut of the real panel (integrations-fix).
// ════════════════════════════════════════════════════════════════════════════

/** HTTP 200 headers + one body chunk, then nothing — the stream never closes. */
function stalledResponse(first = "<", headers: Record<string, string> = { "Content-Type": "text/html" }) {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(first));
    },
  });
  return new Response(stream, { status: 200, headers });
}

/** A real local HTTP server that sends 200 headers + one byte, then stalls. */
async function stallServer(): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "text/html" });
    res.write("<");
    // never res.end()
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

// ── finding 1: SSRF guard — every IPv6 spelling of a private/local address ──
describe("SSRF guard — IPv4-mapped / NAT64 / non-global IPv6 literals are refused", () => {
  it("isBlockedAddress classifies every embedded-IPv4 and non-global IPv6 form", () => {
    for (const ip of [
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:a00:5", "::ffff:c0a8:101",
      "64:ff9b::a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b:1::1",
      "::7f00:1", "::127.0.0.1", "::", "::1", "::ffff:0:7f00:1",
      "fec0::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
      "2002:7f00:1::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1", "3fff::1",
      "[::ffff:7f00:1]", "fe80::1%eth0",
      "127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "100.64.0.1", "0.0.0.0", "198.18.0.1",
      "not-an-ip",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "::ffff:93.184.216.34", "::ffff:5db8:d822", "2606:4700:4700::1111", "2a00:1450:4001:82a::200e", "8.8.8.8"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it("publicHttpsUrlProblem refuses the literals WHATWG URL re-serialises to hex", () => {
    for (const url of [
      "https://[::ffff:127.0.0.1]:7110/api/FHIR/R4",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
      "https://[64:ff9b::a9fe:a9fe]/latest",
      "https://[::ffff:10.0.0.5]:5432/x",
      "https://[::ffff:192.168.1.1]/x",
      "https://[::127.0.0.1]/x",
      "https://[fec0::1]/x",
      "https://localhost./x",
    ]) {
      expect(publicHttpsUrlProblem(url), url).not.toBeNull();
    }
    expect(publicHttpsUrlProblem("https://fhir.hospital-one.test/api/FHIR/R4")).toBeNull();
  });

  it("PUT credentials refuses every such base URL (400) and stores nothing", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    for (const baseUrl of [
      "https://[::ffff:127.0.0.1]:7110/api/FHIR/R4",
      "https://[::ffff:169.254.169.254]/latest",
      "https://[64:ff9b::a9fe:a9fe]/latest",
      "https://[::ffff:10.0.0.5]:5432/x",
      "https://[::ffff:192.168.1.1]/x",
      "https://[::127.0.0.1]/x",
      "https://[fec0::1]/x",
    ]) {
      const r = await agent.put("/api/integrations/epic-fhir/credentials").send({ ...EPIC_CREDS, baseUrl });
      expect(r.status, baseUrl).toBe(400);
      expect(r.body.field).toBe("baseUrl");
      const t = await agent.put("/api/integrations/epic-fhir/credentials").send({ ...EPIC_CREDS, tokenUrl: baseUrl });
      expect(t.status, "tokenUrl " + baseUrl).toBe(400);
    }
    expect(await ctx.handle.db.select().from(orgIntegrationCredentials)).toHaveLength(0);
  });

  it("guardedFetch never sends a request to them (literal, DNS answer, or a redirect hop)", async () => {
    const calls: Call[] = [];
    configureIntegrations({ fetch: scripted(() => json({ ok: true }), calls) });
    for (const url of ["https://[::ffff:127.0.0.1]/", "https://[::ffff:169.254.169.254]/", "https://[64:ff9b::a9fe:a9fe]/"]) {
      await expect(guardedFetch(url)).rejects.toMatchObject({ code: "blocked_address" });
    }
    // A host name whose AAAA answer is an IPv4-mapped loopback.
    configureIntegrations({ lookup: async () => [{ address: "::ffff:7f00:1", family: 6 }] });
    await expect(guardedFetch("https://mapped.example.org/")).rejects.toMatchObject({ code: "blocked_address" });
    expect(calls).toHaveLength(0);
    // A public host that redirects to a mapped metadata address.
    configureIntegrations({
      lookup: publicLookup,
      fetch: scripted((url) => (url.startsWith("https://pub.example.org") ? new Response(null, { status: 302, headers: { Location: "https://[::ffff:a9fe:a9fe]/latest" } }) : json({})), calls),
    });
    await expect(guardedFetch("https://pub.example.org/x")).rejects.toMatchObject({ code: "blocked_address" });
    expect(calls.map((c) => c.url)).toEqual(["https://pub.example.org/x"]);
  });

  it("the default transport re-checks the address it actually connects to (DNS rebinding)", async () => {
    // First answer public (passes the pre-check), second private (the connection's own lookup).
    let n = 0;
    configureIntegrations({
      lookup: async () => (n++ === 0 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]),
    });
    const err = await guardedFetch("https://rebind.example.org/x").catch((e) => e);
    expect(err).toBeInstanceOf(IntegrationCallError);
    expect(err.code).toBe("blocked_address");
    expect(n).toBe(2);
  });

  it("Epic test on a mapped-address URL that slipped into storage is blocked, not attempted", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const sealed = sealCredentials(ctx.seedResult.orgId, "epic-fhir", { ...EPIC_CREDS, baseUrl: "https://[::ffff:7f00:1]:7110/api/FHIR/R4", tokenUrl: "https://[::ffff:7f00:1]:7110/oauth2/token" });
    await ctx.storage.upsertIntegrationCredential({ organizationId: ctx.seedResult.orgId, integrationId: "epic-fhir", ...sealed, summary: {}, updatedBy: null as unknown as number });
    const calls: Call[] = [];
    configureIntegrations({ fetch: scripted(() => json({ access_token: "t" }), calls) });
    const res = await (await director()).post("/api/integrations/epic-fhir/test").expect(200);
    expect(res.body).toMatchObject({ ok: false, code: "blocked_address" });
    expect(calls).toHaveLength(0);
  });
});

// ── findings 2 + 4: the deadline covers the body, every call is bounded ────
describe("outbound deadline covers the whole response body", () => {
  it("Test connection answers 'timeout' when a vendor sends headers then stalls (Amion, Twilio, Epic, OpenAI)", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    Object.assign(process.env, TWILIO);
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    const agent = await director();
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    await agent.put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    configureIntegrations({ timeoutMs: 300, fetch: (async () => stalledResponse("{", { "Content-Type": "application/json" })) as typeof fetch });
    for (const id of ["amion", "twilio-sms", "epic-fhir", "openai-intake"]) {
      const started = Date.now();
      const res = await agent.post(`/api/integrations/${id}/test`).expect(200);
      expect(res.body, id).toMatchObject({ ok: false, code: "timeout" });
      expect(Date.now() - started, id).toBeLessThan(3000);
    }
  });

  it("a real socket that drips one byte then stalls is cut off at the deadline (env feed, undici)", async () => {
    const srv = await stallServer();
    try {
      process.env.AMION_OCS_URL = `${srv.url}/cgi-bin/ocs?Lo=ENV-STALL`;
      process.env.AMION_ORG_CODE = "ISPN";
      configureIntegrations({ timeoutMs: 500 }); // the real fetch
      const agent = await director();
      let started = Date.now();
      const res = await agent.post("/api/integrations/amion/test").expect(200);
      expect(res.body).toMatchObject({ ok: false, code: "timeout" });
      expect(Date.now() - started).toBeLessThan(4000);
      expect(srv.hits.length).toBe(1);

      started = Date.now();
      const state = await syncAmion(ctx.storage, { orgId: ctx.seedResult.orgId });
      expect(state).toMatchObject({ lastStatus: "error", lastError: "amion_timeout" });
      expect(Date.now() - started).toBeLessThan(4000);

      // The env Epic path (formerly its own clear-at-headers timer) too.
      const envFor = {
        EPIC_FHIR_BASE_URL: `${srv.url}/api/FHIR/R4`,
        EPIC_CLIENT_ID: "env-client",
        EPIC_PRIVATE_KEY_PEM: PRIVATE_PEM,
        EPIC_TOKEN_URL: `${srv.url}/oauth2/token`,
        EPIC_ORG_CODE: "ISPN",
      } as NodeJS.ProcessEnv;
      started = Date.now();
      const epic = await syncEpic(ctx.storage, { orgId: ctx.seedResult.orgId, env: envFor });
      expect(epic).toMatchObject({ lastStatus: "error", lastError: "epic_timeout" });
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      await srv.close();
    }
  });

  it("an oversized body is refused (too_large), never buffered without limit", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    configureIntegrations({ maxBodyBytes: 4096, fetch: scripted(() => new Response("x".repeat(20_000), { status: 200, headers: { "Content-Type": "text/html" } })) });
    const res = await agent.post("/api/integrations/amion/test").expect(200);
    expect(res.body).toMatchObject({ ok: false, code: "too_large" });
    // A streamed body with no Content-Length is cut off at the cap as well.
    configureIntegrations({
      fetch: (async () => {
        let i = 0;
        const stream = new ReadableStream<Uint8Array>({ pull(c) { if (i++ < 100) c.enqueue(new Uint8Array(1024)); else c.close(); } });
        return new Response(stream, { status: 200 });
      }) as typeof fetch,
    });
    const streamed = await agent.post("/api/integrations/amion/test").expect(200);
    expect(streamed.body).toMatchObject({ ok: false, code: "too_large" });
  });

  it("one hospital's stalled Epic host does not hold up another hospital's scheduled sync", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const stallCreds = { ...EPIC_CREDS, baseUrl: "https://fhir.stall-epic.example.org/interconnect-fhir-oauth/api/FHIR/R4", tokenUrl: "" };
    const goodCreds = { ...EPIC_CREDS, baseUrl: "https://fhir.er-epic.example.org/interconnect-fhir-oauth/api/FHIR/R4", tokenUrl: "" };
    await (await director()).put("/api/integrations/epic-fhir/credentials").send(stallCreds).expect(200);
    const { org, agent } = await otherOrgWithDirector("ERX");
    await agent.put("/api/integrations/epic-fhir/credentials").send(goodCreds).expect(200);
    await setModule(ctx.seedResult.orgId, "schedule.epic", true);
    await setModule(org.id, "schedule.epic", true);
    expect(ctx.seedResult.orgId).toBeLessThan(org.id); // the stalled org comes first in id order

    const started = Date.now();
    const firstGoodCall: number[] = [];
    configureIntegrations({
      timeoutMs: 1500,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("stall-epic")) return stalledResponse("{", { "Content-Type": "application/json" });
        if (!firstGoodCall.length) firstGoodCall.push(Date.now() - started);
        if (url.endsWith("/oauth2/token")) return json({ access_token: "tok" });
        if (url.includes("/PractitionerRole?")) return json(EPIC_BUNDLE);
        return json({}, 404);
      }) as typeof fetch,
    });
    const out = await runScheduledEpicSyncAll(ctx.storage);
    expect(out).toEqual(expect.arrayContaining([
      { orgId: ctx.seedResult.orgId, outcome: "synced" },
      { orgId: org.id, outcome: "synced" },
    ]));
    // The second hospital was reached at once, not after the first one's deadline.
    expect(firstGoodCall[0]!).toBeLessThan(700);
    expect(await ctx.storage.getOrgSetting(org.id, "epicSync")).toMatchObject({ lastStatus: "ok" });
    expect(await ctx.storage.getOrgSetting(ctx.seedResult.orgId, "epicSync")).toMatchObject({ lastStatus: "error", lastError: "epic_timeout" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("the scheduled loops skip a tick while the previous run is still going", async () => {
    let runs = 0;
    let release!: () => void;
    const tick = skipWhileRunning(() => {
      runs++;
      return new Promise<void>((r) => { release = r; });
    });
    const first = tick();
    expect(first).not.toBeNull();
    expect(tick()).toBeNull();
    expect(tick()).toBeNull();
    expect(runs).toBe(1);
    release();
    await first;
    const again = tick();
    expect(again).not.toBeNull();
    expect(runs).toBe(2);
    release();
    await again;
    // A failing run still frees the slot.
    const failing = skipWhileRunning(async () => { throw new Error("boom"); });
    await failing();
    expect(failing()).not.toBeNull();
  });
});

// ── finding 3: AES-GCM requires the full 128-bit tag ────────────────────────
describe("credential decryption requires a full 16-byte GCM tag and 12-byte IV", () => {
  it("refuses a truncated tag (4 or 8 bytes) and a wrong-size IV", () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const sealed = sealCredentials(7, "amion", { login: AMION_LOGIN });
    const row = { organizationId: 7, integrationId: "amion", ...sealed };
    expect(decryptCredentialRow(row)).toEqual({ login: AMION_LOGIN });
    const tag = Buffer.from(sealed.authTag, "base64");
    expect(tag.length).toBe(16);
    for (const n of [4, 8, 12, 15]) {
      expect(() => decryptCredentialRow({ ...row, authTag: tag.subarray(0, n).toString("base64") }), `${n}-byte tag`).toThrow();
    }
    expect(() => decryptCredentialRow({ ...row, iv: Buffer.alloc(16).toString("base64") })).toThrow();
  });
});

// ── finding 5: er_director reads, a director manages ────────────────────────
describe("integrations — an ER director can read but not change them", () => {
  it("er_director: GET 200 (canManage false); PATCH / test / PUT / DELETE 403 and nothing changes", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    Object.assign(process.env, TWILIO);
    const calls: Call[] = [];
    configureIntegrations({ fetch: scripted(() => json({ status: "active" }), calls) });
    const orgId = ctx.seedResult.orgId;
    await (await director()).put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    const { agent: er } = await login(ctx.app, { username: "er.director" });
    const get = await er.get("/api/integrations").expect(200);
    expect(get.body.canManage).toBe(false);
    expect(card(get.body, "twilio-sms").status).toBe("active");
    await er.patch("/api/integrations/twilio-sms").send({ enabled: false }).expect(403);
    await er.post("/api/integrations/twilio-sms/test").expect(403);
    await er.put("/api/integrations/amion/credentials").send({ ocsUrl: "https://www.amion.com/cgi-bin/ocs?Lo=ER-LOGIN" }).expect(403);
    await er.delete("/api/integrations/amion/credentials").expect(403);
    expect((await getModules(orgId))["integration.sms"]).toBe(true);
    expect(calls).toHaveLength(0);
    expect(await amionFeedFor(ctx.storage, orgId)).toMatchObject({ url: AMION_ORG_URL });
    const d = await (await director()).get("/api/integrations").expect(200);
    expect(d.body.canManage).toBe(true);
  });
});

// ── finding 6: the Epic card says where the on-call board really reads ─────
describe("Epic card text matches the on-call board's real source", () => {
  it("connected but the board reads the manual list → says so; Epic selected → 'read from your Epic system'", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    await agent.put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    const on = await agent.patch("/api/integrations/epic-fhir").send({ enabled: true }).expect(200);
    const c = on.body.integration;
    expect(c.status).toBe("active");
    expect(c.boardSource).toMatchObject({ selected: "manual" });
    expect(c.statusText).not.toMatch(/on-call is read from your Epic system/);
    expect(c.statusText).toMatch(/manual list/);
    expect(c.statusText).toMatch(/every 60 min/);
    expect((await agent.get("/api/oncall/sources").expect(200)).body.selected).toBe("manual");

    await agent.patch("/api/oncall/source").send({ source: "epic" }).expect(200);
    const after = card((await agent.get("/api/integrations").expect(200)).body, "epic-fhir");
    expect(after.boardSource).toMatchObject({ selected: "epic" });
    expect(after.statusText).toMatch(/^Connected — on-call is read from your Epic system/);
  });

  it("Amion connected while the board reads Epic → the Amion card says the board shows Epic", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    let amion = card((await agent.get("/api/integrations")).body, "amion");
    expect(amion.boardSource).toMatchObject({ selected: "amion" }); // the default once Amion is connected
    expect(amion.statusText).toMatch(/^Connected/);
    await agent.put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    await agent.patch("/api/integrations/epic-fhir").send({ enabled: true }).expect(200);
    await agent.patch("/api/oncall/source").send({ source: "epic" }).expect(200);
    amion = card((await agent.get("/api/integrations")).body, "amion");
    expect(amion.statusText).toMatch(/board reads Epic/);
  });
});

// ── finding 10: the developer overview never turns "configured" into "active" ──
describe("developer overview — platform status is the server's", () => {
  it("platform.status: not_configured → configured → error after a failed test", async () => {
    const dev = await devAgent();
    let res = await dev.get("/api/dev/integrations").expect(200);
    const tw = () => (res.body.integrations as any[]).find((i) => i.id === "twilio-sms").platform;
    expect(tw().status).toBe("not_configured");
    Object.assign(process.env, TWILIO);
    res = await dev.get("/api/dev/integrations").expect(200);
    expect(tw().status).toBe("configured");
    configureIntegrations({ fetch: scripted(() => json({ code: 20003 }, 401)) });
    await (await director()).post("/api/integrations/twilio-sms/test").expect(200);
    res = await dev.get("/api/dev/integrations").expect(200);
    expect(tw().status).toBe("error");
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    res = await dev.get("/api/dev/integrations").expect(200);
    expect((res.body.integrations as any[]).find((i) => i.id === "openai-intake").platform.status).toBe("needs_baa");
  });
});

// ── finding 11: the Set up sheet ticks only what the server accepted ────────
describe("Set up sheet — variable state and copy-paste-safe AWS commands", () => {
  it("a present-but-rejected variable is 'invalid', never a green 'set'", async () => {
    process.env.OPENAI_API_KEY = OPENAI_KEY;
    process.env.AI_EXTERNAL_PHI_OK = "<true>";
    Object.assign(process.env, TWILIO, { TWILIO_FROM_NUMBER: "5551234567" });
    const body = (await (await operatorCards()).get("/api/integrations").expect(200)).body;
    const vars = (id: string) => Object.fromEntries((card(body, id).setup.variables as any[]).map((v) => [v.name, v]));
    expect(vars("openai-intake").OPENAI_API_KEY).toMatchObject({ state: "set", set: true });
    expect(vars("openai-intake").AI_EXTERNAL_PHI_OK).toMatchObject({ state: "invalid", set: false });
    expect(vars("twilio-sms").TWILIO_FROM_NUMBER).toMatchObject({ state: "invalid", set: false });
    expect(vars("twilio-sms").TWILIO_AUTH_TOKEN).toMatchObject({ state: "set" });
    expect(vars("push").VAPID_PUBLIC_KEY).toMatchObject({ state: "missing", set: false });
  });

  it("AWS steps: literal values are not wrapped in <>, and every put-parameter can overwrite", async () => {
    const body = (await (await operatorCards()).get("/api/integrations").expect(200)).body;
    const aws = card(body, "openai-intake").setup.steps.aws as string[];
    const phi = aws.find((s) => s.includes("/docturn/prod/AI_EXTERNAL_PHI_OK"))!;
    expect(phi).toContain('--value "true"');
    expect(phi).not.toContain("<true>");
    for (const id of ["twilio-sms", "push", "openai-intake"]) {
      for (const s of (card(body, id).setup.steps.aws as string[]).filter((x) => x.startsWith("aws ssm put-parameter"))) {
        expect(s, s).toContain("--overwrite");
      }
    }
  });
});

// ── finding 13: "saved" placeholders only on fields that are saved ──────────
describe("Set up sheet — which credential fields are saved (names only)", () => {
  it("Amion saved with only the OCS URL → fieldsSet ['ocsUrl']; Epic → its saved field names", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const agent = await director();
    let c = (await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200)).body.integration;
    expect(c.setup.current.fieldsSet).toEqual(["ocsUrl"]);
    c = (await agent.put("/api/integrations/amion/credentials").send({ login: AMION_LOGIN }).expect(200)).body.integration;
    expect(c.setup.current.fieldsSet).toEqual(["login"]);
    expect(JSON.stringify(c)).not.toContain(AMION_LOGIN);
    const e = (await agent.put("/api/integrations/epic-fhir/credentials").send({ ...EPIC_CREDS, tokenUrl: "" }).expect(200)).body.integration;
    expect([...e.setup.current.fieldsSet].sort()).toEqual(["baseUrl", "clientId", "privateKeyPem"]);
  });
});

// ── a sync result belongs to the credentials that produced it ───────────────
// Before: the org's "amionSync" / "epicSync" state was not tied to the feed it
// came from, so after a director replaced (or removed) the hospital's
// credentials the card, /api/amion/status and the on-call source status kept
// saying "The last sync failed: …" — and serving the old feed's on-call grid —
// for a feed nobody had pulled yet (gate 2 open item).
describe("Amion / Epic — a sync result belongs to the credentials that produced it", () => {
  const AMION_OK = () => new Response(AMION_HTML, { status: 200, headers: { "Content-Type": "text/html" } });
  const NEW_URL = "https://www.amion.com/cgi-bin/ocs?Lo=NEW-LOGIN-456";
  const sourceStatus = async (agent: any, id: string) =>
    (await agent.get("/api/oncall/sources").expect(200)).body.sources[id];

  it("Amion: replacing the credentials drops the previous feed's failure and its on-call grid", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const orgId = ctx.seedResult.orgId;
    const agent = await director();
    let up = new Set<string>();
    configureIntegrations({ fetch: scripted((url) => (up.has(url) ? AMION_OK() : new Response("down", { status: 503 }))) });

    // Feed A fails → the card, the status route and the source status all say so.
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    expect((await syncAmion(ctx.storage, { orgId })).lastStatus).toBe("error");
    let amion = card((await agent.get("/api/integrations")).body, "amion");
    expect(amion.status).toBe("error");
    expect((await agent.get("/api/amion/status").expect(200)).body).toMatchObject({ configured: true, lastStatus: "error" });
    expect(await sourceStatus(agent, "amion")).toMatchObject({ lastStatus: "error" });

    // The director replaces the feed: nothing has pulled feed B yet.
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: NEW_URL }).expect(200);
    amion = card((await agent.get("/api/integrations")).body, "amion");
    expect(amion.status).toBe("active");
    expect(amion.lastCheck).toBeNull();
    expect(amion.statusText).not.toMatch(/last sync failed/i);
    expect((await agent.get("/api/amion/status").expect(200)).body).toMatchObject({ configured: true, lastSyncAt: null, lastError: null, rowCount: 0, providers: [] });
    expect(await sourceStatus(agent, "amion")).toMatchObject({ lastStatus: "never", lastSyncAt: null, error: null });

    // Feed B pulls fine → its 13 rows are the status.
    up = new Set([NEW_URL]);
    expect((await syncAmion(ctx.storage, { orgId })).rowCount).toBe(13);
    expect((await agent.get("/api/amion/status").expect(200)).body).toMatchObject({ lastStatus: "ok", rowCount: 13 });
    expect(card((await agent.get("/api/integrations")).body, "amion").lastCheck).toMatchObject({ kind: "sync", ok: true });

    // Back to feed A, which is down: B's grid is not A's — no rows are served or carried into A's failure.
    up = new Set();
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    expect((await agent.get("/api/amion/status").expect(200)).body).toMatchObject({ rowCount: 0, providers: [] });
    const failed = await syncAmion(ctx.storage, { orgId });
    expect(failed).toMatchObject({ lastStatus: "error", rowCount: 0, providers: [] });

    // Removing the credentials: nothing about the removed feed is reported.
    await agent.delete("/api/integrations/amion/credentials").expect(200);
    expect((await agent.get("/api/amion/status").expect(200)).body).toMatchObject({ configured: false, lastSyncAt: null });
  });

  it("Amion: a pull that started with the old feed and finished after the save is not the new feed's", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const orgId = ctx.seedResult.orgId;
    const agent = await director();
    await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: AMION_ORG_URL }).expect(200);
    configureIntegrations({
      fetch: scripted(async (url) => {
        if (url === AMION_ORG_URL) {
          // The director saves feed B while feed A's pull is in flight.
          await agent.put("/api/integrations/amion/credentials").send({ ocsUrl: NEW_URL }).expect(200);
          return new Response("down", { status: 503 });
        }
        return AMION_OK();
      }),
    });
    expect((await syncAmion(ctx.storage, { orgId })).lastStatus).toBe("error");
    const amion = card((await agent.get("/api/integrations")).body, "amion");
    expect(amion.status).toBe("active");
    expect(amion.lastCheck).toBeNull();
    expect((await agent.get("/api/amion/status").expect(200)).body).toMatchObject({ lastSyncAt: null, lastError: null });
  });

  it("Epic: replacing the app's credentials drops the previous app's failure", async () => {
    process.env.INTEGRATION_KEY = KEY_HEX;
    const orgId = ctx.seedResult.orgId;
    const agent = await director();
    await agent.put("/api/integrations/epic-fhir/credentials").send(EPIC_CREDS).expect(200);
    await agent.patch("/api/integrations/epic-fhir").send({ enabled: true }).expect(200);
    const down = scripted(() => json({}, 503));
    expect((await syncEpic(ctx.storage, { orgId, fetchImpl: down })).lastStatus).toBe("error");
    expect(card((await agent.get("/api/integrations")).body, "epic-fhir").status).toBe("error");
    expect(await sourceStatus(agent, "epic")).toMatchObject({ lastStatus: "error" });

    await agent.put("/api/integrations/epic-fhir/credentials").send({ ...EPIC_CREDS, clientId: "hospital-one-NEW-client" }).expect(200);
    const epic = card((await agent.get("/api/integrations")).body, "epic-fhir");
    expect(epic.status).toBe("active");
    expect(epic.lastCheck).toBeNull();
    expect(await sourceStatus(agent, "epic")).toMatchObject({ lastStatus: "never", lastSyncAt: null, error: null });
  });
});
