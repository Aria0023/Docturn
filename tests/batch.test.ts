/**
 * POST /api/batch: several reads in one round trip, each run through the
 * whole application as if asked for alone.
 */
import supertest from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import { batchPathAllowed } from "../server/routes/batch.js";

let ctx: TestContext;
beforeEach(async () => { ctx = await createTestApp(); });
afterEach(async () => { await ctx.handle.close(); });

describe("batched reads", () => {
  it("returns each read's own status and body, in order, identical to asking one at a time", async () => {
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    const paths = ["/api/hospitalists", "/api/user", "/api/patient-board", "/api/registrations", "/api/nope/here", "/api/assignments/my"];
    const res = await chen.post("/api/batch").send({ paths });
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(paths.length);
    for (let i = 0; i < paths.length; i++) {
      const alone = await chen.get(paths[i]!);
      expect(res.body.results[i].status, paths[i]).toBe(alone.status);
      if (paths[i] !== "/api/user") expect(res.body.results[i].body, paths[i]).toEqual(alone.body);
    }
    // A hospitalist cannot read the approvals queue alone, so not in a batch either.
    expect(res.body.results[3].status).toBe(403);
    expect(res.body.results[4].status).toBe(404);
    expect(res.body.results[1].body.username).toBe("chen");
  });

  it("needs a session, takes reads of this app's API only, and writes a patient-access row per patient read", async () => {
    expect((await supertest(ctx.app).post("/api/batch").send({ paths: ["/api/user"] })).status).toBe(401);
    const { agent: chen } = await login(ctx.app, { username: "chen" });
    for (const bad of [[], ["/home"], ["/api/../x"], ["/api/batch"], ["/api/login"], ["https://evil.example/api/x"], ["/api/x y"], Array(41).fill("/api/user"), "nope"]) {
      expect((await chen.post("/api/batch").send({ paths: bad })).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
    expect(batchPathAllowed("/api/patient-board?department=5W")).toBe(true);
    expect(batchPathAllowed("/api/x//y")).toBe(false);
    const before = (await ctx.storage.listPhiAccess(ctx.seedResult.orgId, 500)).length;
    await chen.post("/api/batch").send({ paths: ["/api/patients", "/api/patient-board"] });
    expect((await ctx.storage.listPhiAccess(ctx.seedResult.orgId, 500)).length).toBeGreaterThanOrEqual(before + 2);
  });

  it("is advertised to the client", async () => {
    expect((await supertest(ctx.app).get("/api/config")).body.batch).toBe(true);
  });
});
