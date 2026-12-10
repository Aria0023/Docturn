import { afterAll, beforeAll, describe, expect, it } from "vitest";
import supertest from "supertest";
import { MODULE_IDS } from "@shared/modules";
import { CAPABILITIES, removableRoles } from "@shared/permissions";
import { ROLES, type Role } from "@shared/schema";
import { hashPassword } from "../server/auth.js";
import { invalidateModules, setModule } from "../server/modules.js";
import { createTestApp, DEV_PASSWORD, type TestContext } from "./helpers.js";

/**
 * The "Roles & permissions" screen is generated from shared/permissions.ts.
 * This test is what keeps that table TRUE: it signs in as each of the six
 * roles and calls every route the table cites on the real app.
 *
 *   • a role the table says HAS the capability must not be answered 403;
 *   • a role the table says does NOT have it must be answered 403.
 *
 * So changing a route's role guard without the table — or the table without
 * the route — fails here. (Requests carry no useful body: a permitted role
 * gets a 400 / 404 / 200 from the handler, never the role guard's 403.)
 */

let ctx: TestContext;
const agents = new Map<Role, ReturnType<typeof supertest.agent>>();

beforeAll(async () => {
  ctx = await createTestApp();
  const orgId = ctx.seedResult.orgId;
  // Every module on, so a module switch never answers in place of a role guard.
  for (const id of MODULE_IDS) {
    if (id === "security.mfaRequired") continue; // would hold privileged roles at enrolment
    await setModule(orgId, id, true);
    await setModule(ctx.seedResult.platformOrgId, id, true);
  }
  invalidateModules();
  // seed() has no staff account.
  await ctx.storage.createUser({
    organizationId: orgId, username: "nurse", role: "staff", displayName: "Riley Morgan",
    passwordHash: await hashPassword(DEV_PASSWORD), credential: "RN", twoFactorEnabled: false,
  } as never);
  const logins: Record<Role, [string, string]> = {
    director: ["ISPN", "director"],
    er_director: ["ISPN", "er.director"],
    er_doctor: ["ISPN", "er.doc"],
    hospitalist: ["ISPN", "chen"],
    staff: ["ISPN", "nurse"],
    developer: ["DOCTURN", "dev"],
  };
  for (const role of ROLES) {
    const [orgCode, username] = logins[role];
    const agent = supertest.agent(ctx.app);
    const res = await agent.post("/api/login").send({ orgCode, username, password: DEV_PASSWORD });
    expect([role, res.status]).toEqual([role, 200]);
    expect(res.body.role).toBe(role);
    agents.set(role, agent);
  }
});

afterAll(async () => {
  await ctx.handle.close();
});

/** `:id`-style segments → an id nothing has, so a permitted call finds nothing to change. */
const concrete = (path: string) => path.replace(/:integrationId/g, "no-such-integration").replace(/:[A-Za-z]+/g, "987654");

/** Is this method + path one Express really serves (not a 404 that every role "passes")? */
function isRegistered(method: string, path: string): boolean {
  type Layer = { route?: { path: string | string[] | RegExp; methods: Record<string, boolean> } };
  const stack = (ctx.app as unknown as { _router?: { stack: Layer[] } })._router?.stack ?? [];
  return stack.some((layer) => {
    if (!layer.route || !layer.route.methods[method.toLowerCase()]) return false;
    const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    return paths.includes(path.split("?")[0]!);
  });
}

describe("the capability table matches the real route guards", () => {
  it("covers all six roles and names real, distinct capabilities", () => {
    const ids = CAPABILITIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of CAPABILITIES) {
      expect(c.roles.length).toBeGreaterThan(0);
      expect(c.routes.length).toBeGreaterThan(0);
      for (const r of c.roles) expect(ROLES).toContain(r);
      // The developer and the hospitalist director can never lose a capability.
      expect(removableRoles(c)).not.toContain("developer");
      expect(removableRoles(c)).not.toContain("director");
      if (!c.restrictable) expect(removableRoles(c)).toEqual([]);
    }
    for (const role of ROLES) expect(CAPABILITIES.some((c) => c.roles.includes(role))).toBe(true);
  });

  for (const cap of CAPABILITIES) {
    for (const route of cap.routes) {
      it(`${cap.id}: ${route.method} ${route.path} allows exactly ${[...cap.roles].sort().join(", ")}`, async () => {
        expect(isRegistered(route.method, route.path)).toBe(true);
        const allowed: Role[] = [];
        for (const role of ROLES) {
          const agent = agents.get(role)!;
          const method = route.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
          const res = await agent[method](concrete(route.path)).send(method === "get" ? undefined : {});
          // 401 would mean the session died (e.g. a sign-out route was probed): never a role answer.
          expect([role, res.status]).not.toEqual([role, 401]);
          if (res.status !== 403) allowed.push(role);
        }
        expect(allowed.sort()).toEqual([...cap.roles].sort());
      });
    }
  }

  it("GET /api/permissions serves the table itself", async () => {
    const res = await agents.get("director")!.get("/api/permissions");
    expect(res.status).toBe(200);
    expect(res.body.roles.map((r: { id: string }) => r.id)).toEqual([...ROLES]);
    expect(res.body.capabilities.map((c: { id: string }) => c.id)).toEqual(CAPABILITIES.map((c) => c.id));
    for (const c of res.body.capabilities as Array<{ id: string; roles: string[]; effective: string[] }>) {
      const def = CAPABILITIES.find((d) => d.id === c.id)!;
      expect(c.roles).toEqual([...def.roles]);
      expect(c.effective).toEqual([...def.roles]);
    }
    // Clinicians do not read the matrix.
    expect((await agents.get("hospitalist")!.get("/api/permissions")).status).toBe(403);
  });
});
