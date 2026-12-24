import { afterEach, beforeEach, describe, expect, it } from "vitest";
import supertest from "supertest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { invalidateModules, isModuleEnabled } from "../server/modules.js";
import { ensureDemoConsultServices } from "../server/seed.js";

/**
 * Setting up and running a NEW hospital (package 5 of the audit fixes):
 *   43  the director's first-run checklist, ticked from server state
 *   44  new hospitals on a real-patient instance require two-step sign-in for directors
 *   47/99 directors are told when someone is waiting for approval
 *   48  the director can change the hospital's time zone
 *   49  the hospital's units are a list the director keeps
 *   51  removing someone's access says which consult services it leaves uncovered
 *   53  demo controls only in the demo hospitals
 *   64  every API answer names the client build the server serves
 *   87  a clinician's mobile number (director or the person), validated
 *   126 the operator's support contact
 *   134 a hospital's Integrations never show DocTurn's own Stripe / server setup
 */
let ctx: TestContext;
beforeEach(async () => { ctx = await createTestApp(); });
afterEach(async () => {
  delete process.env.SYNTHETIC_DATA;
  // The module cache is per process and keyed by organization id; each test
  // has a fresh database whose new hospital may reuse an id.
  invalidateModules();
  await ctx.handle.close();
});

/** A brand-new hospital made by the operator, with its first director signed in. */
async function newHospital(code = "LAKE") {
  const { agent: dev } = await login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
  const made = await dev.post("/api/dev/organizations").send({ name: "Lakeside Medical", code, timezone: "America/Chicago", director: { displayName: "Dr. Lee Lake", username: "lake.dir" } });
  expect(made.status).toBe(201);
  const pw = made.body.director.temporaryPassword as string;
  const agent = supertest.agent(ctx.app);
  const li = await agent.post("/api/login").send({ orgCode: code, username: "lake.dir", password: pw });
  expect(li.status).toBe(200);
  const next = "Lakeside-Director-2026!";
  const ch = await agent.patch("/api/account/password").send({ currentPassword: pw, newPassword: next });
  expect(ch.status).toBe(200);
  return { dev, dir: agent, orgId: made.body.id as number, code };
}

describe("43 first-run checklist", () => {
  it("a new hospital's director gets a checklist whose items reflect the server, and it can be dismissed for the hospital", async () => {
    const { dir, dev, orgId } = await newHospital();
    const first = await dir.get("/api/org/setup-checklist");
    expect(first.status).toBe(200);
    expect(first.body.show).toBe(true);
    const ids = (first.body.items as any[]).map((i) => i.id);
    expect(ids).toEqual(["people", "shifts", "caps", "consults", "security", "alerts", "test"]);
    for (const i of first.body.items) {
      expect(typeof i.done).toBe("boolean");
      expect(typeof i.label).toBe("string");
      expect(typeof i.nav).toBe("string");
    }
    expect(first.body.items.find((i: any) => i.id === "people").done).toBe(false);
    // Adding a hospitalist and an ER physician ticks "people" — from the server's own records.
    const add = await dir.post("/api/director/hospitalists").send({ displayName: "Dr. Hal Hosp", username: "hal.hosp", specialty: "Hospitalist" });
    expect([200, 201]).toContain(add.status);
    expect((await dir.get("/api/org/setup-checklist")).body.items.find((i: any) => i.id === "people").done).toBe(false);
    const er = await dir.post("/api/director/hospitalists").send({ displayName: "Dr. Eve Er", username: "eve.er", role: "er_doctor" });
    expect([200, 201]).toContain(er.status);
    const after = await dir.get("/api/org/setup-checklist");
    expect(after.body.items.find((i: any) => i.id === "people").done).toBe(true);
    // Reviewing security ticks "security".
    await dir.put("/api/org/security").send({ password: { minLength: 10, requireMixed: true, maxAgeDays: 0, history: 0 } }).expect(200);
    expect((await dir.get("/api/org/setup-checklist")).body.items.find((i: any) => i.id === "security").done).toBe(true);
    // Dismissal is stored for the hospital (another director sees it dismissed too).
    const dis = await dir.post("/api/org/setup-checklist/dismiss").send({});
    expect(dis.status).toBe(200);
    const gone = await dir.get("/api/org/setup-checklist");
    expect(gone.body.show).toBe(false);
    expect(gone.body.dismissed).toBe(true);
    expect(await ctx.storage.getOrgSetting(orgId, "setupChecklistDismissed")).toBeTruthy();
    void dev;
  });

  it("never in a demo hospital, and only for directors", async () => {
    const { agent: demoDir } = await login(ctx.app, { username: "director" });
    const r = await demoDir.get("/api/org/setup-checklist");
    expect(r.status).toBe(200);
    expect(r.body.show).toBe(false);
    const { agent: hosp } = await login(ctx.app, { username: "chen" });
    expect((await hosp.get("/api/org/setup-checklist")).status).toBe(403);
  });
});

describe("44 secure defaults for a new hospital", () => {
  it("on a synthetic instance nothing changes: two-step stays as it was", async () => {
    const { orgId } = await newHospital("SYNA");
    expect(await isModuleEnabled(orgId, "security.mfaRequired")).toBe(false);
  });

  it("on a real-patient instance a new hospital requires two-step sign-in for directors and ER directors", async () => {
    const { agent: dev } = await login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
    process.env.SYNTHETIC_DATA = "false";
    const made = await dev.post("/api/dev/organizations").send({ name: "Real Hospital", code: "REAL", timezone: "America/Chicago" });
    expect(made.status).toBe(201);
    expect(await isModuleEnabled(made.body.id, "security.mfaRequired")).toBe(true);
    const sec = (await ctx.storage.getOrgSetting(made.body.id, "security")) as any;
    expect(!sec || sec.mfaScope === "privileged").toBe(true);
  });

  it("the director's security read says what they may change", async () => {
    const { dir } = await newHospital("SECA");
    const r = await dir.get("/api/org/security");
    expect(r.status).toBe(200);
    expect(r.body.mfa.canSwitch).toBe(false);
    expect(r.body.password.minLength).toBeGreaterThanOrEqual(8);
  });
});

describe("47/99 approvals waiting", () => {
  it("a sign-up request tells the directors at once (live notice and an alert), with no personal details", async () => {
    const { orgId, code } = await newHospital("APPR");
    const before = ctx.ws.delivered.length;
    const pushes = ctx.push.sent.length;
    const r = await supertest(ctx.app).post("/api/register").send({ orgCode: code, username: "kim.knox", displayName: "Dr. Kim Knox", password: "Knox-Request-2026!", requestedRole: "hospitalist" });
    expect(r.status).toBe(201);
    const frames = ctx.ws.delivered.slice(before).filter((d: any) => d.message && d.message.type === "REGISTRATION_PENDING");
    expect(frames).toHaveLength(1);
    const directors = (await ctx.storage.listUsers(orgId)).filter((u) => u.role === "director").map((u) => u.id);
    expect(frames[0]!.userIds.sort()).toEqual(directors.sort());
    expect(JSON.stringify(frames[0]!.message)).not.toMatch(/Knox|kim/i);
    const alerts = ctx.push.sent.slice(pushes);
    expect(alerts.map((p) => p.userId).sort()).toEqual(directors.sort());
    expect(JSON.stringify(alerts)).not.toMatch(/Knox|kim/i);
  });
});

describe("48 time zone", () => {
  it("a director can change the hospital's time zone; nonsense is refused", async () => {
    const { dir } = await newHospital("TZA");
    expect((await dir.get("/api/org/config")).body.timezone).toBe("America/Chicago");
    const ok = await dir.patch("/api/org/config").send({ timezone: "America/Los_Angeles" });
    expect(ok.status).toBe(200);
    expect((await dir.get("/api/org/config")).body.timezone).toBe("America/Los_Angeles");
    expect((await dir.patch("/api/org/config").send({ timezone: "Mars/Olympus" })).status).toBe(400);
    const { agent: hosp } = await login(ctx.app, { username: "chen" });
    expect((await hosp.patch("/api/org/config").send({ timezone: "UTC" })).status).toBe(403);
  });
});

describe("49 hospital units", () => {
  it("the unit list is the hospital's own: defaults, then what the director saves", async () => {
    const { dir } = await newHospital("UNIT");
    const cfg = await dir.get("/api/org/config");
    expect(cfg.body.units).toEqual(["MED", "ICU", "TELE", "ER", "SURG"]);
    const put = await dir.put("/api/org/units").send({ units: ["4 West", "Step-down", "ICU"] });
    expect(put.status).toBe(200);
    expect((await dir.get("/api/org/config")).body.units).toEqual(["4 West", "Step-down", "ICU"]);
    expect((await dir.put("/api/org/units").send({ units: [] })).status).toBe(400);
    expect((await dir.put("/api/org/units").send({ units: ["ICU", "icu"] })).status).toBe(400);
    expect((await dir.put("/api/org/units").send({ units: ["x".repeat(21)] })).status).toBe(400);
    // Another hospital's list is untouched.
    const { agent: demo } = await login(ctx.app, { username: "director" });
    expect((await demo.get("/api/org/config")).body.units).toEqual(["MED", "ICU", "TELE", "ER", "SURG"]);
    const { agent: hosp } = await login(ctx.app, { username: "chen" });
    expect((await hosp.put("/api/org/units").send({ units: ["A"] })).status).toBe(403);
  });
});

describe("51 removing access for an on-call consultant", () => {
  it("the server names the services it leaves without an on-call before and after", async () => {
    await ensureDemoConsultServices(ctx.storage, ctx.seedResult.orgId);
    const { agent: dir } = await login(ctx.app, { username: "director" });
    const cfg = (await dir.get("/api/org/config")).body;
    const svc = (cfg.consultServices as any[]).find((s) => s.onCall && s.onCall.userId);
    expect(svc).toBeTruthy();
    const uid = svc.onCall.userId;
    const pre = await dir.get(`/api/accounts/${uid}/on-call-pins`);
    expect(pre.status).toBe(200);
    expect(pre.body.services.map((s: any) => s.name)).toContain(svc.name);
    const res = await dir.post(`/api/accounts/${uid}/deactivate`).send({});
    expect(res.status).toBe(200);
    expect(res.body.uncoveredServices.map((s: any) => s.name)).toContain(svc.name);
  });
});

describe("53 demo controls only in demo hospitals", () => {
  it("a demo hospital is flagged; a hospital the operator created is not, and its live demo does not exist", async () => {
    const { agent: demo } = await login(ctx.app, { username: "director" });
    expect((await demo.get("/api/user")).body.demoOrg).toBe(true);
    const { dir } = await newHospital("LIVE");
    expect((await dir.get("/api/user")).body.demoOrg).toBeUndefined();
    const live = await dir.get("/api/demo/live");
    expect(live.status).toBe(200);
    expect(live.body.available).toBe(false);
    expect((await dir.post("/api/demo/live").send({ on: true })).status).toBe(404);
  });
});

describe("64 build header", () => {
  it("API answers carry X-DocTurn-Build when the server serves the web client", async () => {
    const r = await supertest(ctx.app).get("/api/health");
    const serving = ctx.app.locals.webapp as { version(): string } | undefined;
    if (serving) expect(r.headers["x-docturn-build"]).toBe(serving.version());
    else expect(r.headers["x-docturn-build"]).toBeUndefined();
  });
});

describe("87 mobile phone number", () => {
  it("a director records a clinician's number (normalised), the person can change their own, and nonsense is refused", async () => {
    const chenId = ctx.seedResult.userIds.chen!;
    const { agent: dir } = await login(ctx.app, { username: "director" });
    const ok = await dir.patch(`/api/accounts/${chenId}/profile`).send({ phone: "(555) 123-4567" });
    expect(ok.status).toBe(200);
    expect((await ctx.storage.getUserById(chenId))!.phone).toBe("+15551234567");
    expect((await dir.patch(`/api/accounts/${chenId}/profile`).send({ phone: "call me" })).status).toBe(400);
    expect((await dir.patch(`/api/accounts/${chenId}/profile`).send({ phone: "123" })).status).toBe(400);
    const list = (await dir.get("/api/accounts")).body as any[];
    expect(list.find((u) => u.id === chenId).phone).toBe("+15551234567");
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    expect((await chen.get("/api/me/phone")).body.phone).toBe("+15551234567");
    expect((await chen.put("/api/me/phone").send({ phone: "+44 20 7946 0958" })).status).toBe(200);
    expect((await ctx.storage.getUserById(chenId))!.phone).toBe("+442079460958");
    expect((await chen.put("/api/me/phone").send({ phone: "" })).status).toBe(200);
    expect((await ctx.storage.getUserById(chenId))!.phone).toBeNull();
    // Another hospital's director cannot set it (404, no existence oracle).
    const { dir: other } = await newHospital("PHON");
    expect((await other.patch(`/api/accounts/${chenId}/profile`).send({ phone: "+15550000000" })).status).toBe(404);
  });
});

describe("126 support contact", () => {
  it("unset by default; only the operator sets it; everyone (even signed out) can read it", async () => {
    const anon = supertest(ctx.app);
    expect((await anon.get("/api/support-contact")).body).toEqual({ email: null, phone: null });
    const { agent: dir } = await login(ctx.app, { username: "director" });
    expect((await dir.put("/api/dev/support-contact").send({ email: "help@docturn.example", phone: "+1 555 000 1111" })).status).toBe(403);
    const { agent: dev } = await login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
    expect((await dev.put("/api/dev/support-contact").send({ email: "not-an-email", phone: "" })).status).toBe(400);
    const ok = await dev.put("/api/dev/support-contact").send({ email: "help@docturn.example", phone: "+1 555 000 1111" });
    expect(ok.status).toBe(200);
    expect((await anon.get("/api/support-contact")).body).toEqual({ email: "help@docturn.example", phone: "+1 555 000 1111" });
    expect((await dev.put("/api/dev/support-contact").send({ email: "", phone: "" })).status).toBe(200);
    expect((await anon.get("/api/support-contact")).body).toEqual({ email: null, phone: null });
  });
});

describe("134 integrations a hospital sees", () => {
  it("no Stripe card, and DocTurn-run services show no server setup or variable names", async () => {
    const { agent: dir } = await login(ctx.app, { username: "director" });
    const r = await dir.get("/api/integrations");
    expect(r.status).toBe(200);
    const cards = r.body.integrations as any[];
    expect(cards.some((c) => c.id === "stripe")).toBe(false);
    const text = JSON.stringify(cards);
    expect(text).not.toMatch(/VAPID|STRIPE_|TWILIO_|OPENAI_API_KEY|AI_EXTERNAL_PHI_OK/);
    for (const c of cards.filter((c) => c.scope === "platform")) expect(c.setup.kind).toBe("managed");
    expect((await dir.patch("/api/integrations/stripe").send({ enabled: true })).status).toBe(404);
    // The operator still sees everything.
    const { agent: dev } = await login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
    const all = (await dev.get(`/api/integrations?orgId=${ctx.seedResult.orgId}`)).body.integrations as any[];
    expect(all.some((c) => c.id === "stripe")).toBe(true);
  });
});
