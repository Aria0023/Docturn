import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb, setHandle, DatabaseUnusableError, type DbHandle } from "../server/db.js";
import { DatabaseStorage, setStorage } from "../server/storage.js";
import { hashPassword, verifyPassword } from "../server/auth.js";
import { ensurePlatform } from "../server/seed.js";
import { operatorAccountExists, startupProblemSentence, StartupRefusal } from "../server/startup.js";
import { releaseDeadHolderLeases } from "../server/services/job-leases.js";
import { hostname } from "node:os";

/**
 * Finding 90: a password the operator chose in the app was put back to
 * PLATFORM_ADMIN_PASSWORD at every restart.
 * Finding 101: start-up problems must read as a plain sentence, and a
 * real-patient server with no operator account must not start.
 * Finding 100: a lease left by a crashed process is taken over at boot.
 */

const STRONG = "a-very-strong-platform-secret-42";
const handles: DbHandle[] = [];
async function freshDb() {
  const handle = await createTestDb();
  handles.push(handle);
  setHandle(handle);
  const storage = new DatabaseStorage(handle.db);
  setStorage(storage);
  return storage;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  while (handles.length) await handles.pop()!.close();
});

describe("the operator's own password survives a restart (finding 90)", () => {
  it("a restart with the SAME setting leaves an in-app password change alone; a NEW setting or an explicit reset applies", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SYNTHETIC_DATA", "false");
    vi.stubEnv("PLATFORM_ADMIN_PASSWORD", STRONG);
    const storage = await freshDb();
    await ensurePlatform(storage);
    const platform = (await storage.getOrganizationByCode("DOCTURN"))!;
    let dev = (await storage.getUserByUsername(platform.id, "dev"))!;
    expect(await verifyPassword(STRONG, dev.passwordHash)).toBe(true);

    // The operator changes it in the app.
    const chosen = "operator-chose-this-one-77";
    await storage.updateUser(dev.id, { passwordHash: await hashPassword(chosen), passwordChangedAt: new Date() });

    // An ordinary restart, same host setting: untouched.
    await ensurePlatform(storage);
    dev = (await storage.getUserByUsername(platform.id, "dev"))!;
    expect(await verifyPassword(chosen, dev.passwordHash)).toBe(true);

    // The operator puts a NEW value in the host settings: applied once.
    const next = "a-brand-new-platform-secret-99";
    vi.stubEnv("PLATFORM_ADMIN_PASSWORD", next);
    await ensurePlatform(storage);
    dev = (await storage.getUserByUsername(platform.id, "dev"))!;
    expect(await verifyPassword(next, dev.passwordHash)).toBe(true);

    // Changed in the app again, then a deliberate reset with the same value.
    await storage.updateUser(dev.id, { passwordHash: await hashPassword(chosen), passwordChangedAt: new Date() });
    await ensurePlatform(storage);
    expect(await verifyPassword(chosen, (await storage.getUserByUsername(platform.id, "dev"))!.passwordHash)).toBe(true);
    vi.stubEnv("PLATFORM_ADMIN_PASSWORD_RESET", "1");
    await ensurePlatform(storage);
    expect(await verifyPassword(next, (await storage.getUserByUsername(platform.id, "dev"))!.passwordHash)).toBe(true);
  });
});

describe("start-up refusals are readable (finding 101)", () => {
  it("a real-patient server without an operator account has none to find, so start-up refuses", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SYNTHETIC_DATA", "false");
    vi.stubEnv("PLATFORM_ADMIN_PASSWORD", "");
    const storage = await freshDb();
    await ensurePlatform(storage);
    expect(await operatorAccountExists(storage)).toBe(false);
    vi.stubEnv("PLATFORM_ADMIN_PASSWORD", STRONG);
    await ensurePlatform(storage);
    expect(await operatorAccountExists(storage)).toBe(true);
  });

  it("database problems are one plain sentence that never repeats the password", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://docturn:s3cret-pw@db.internal.example:5432/docturn");
    const refused = startupProblemSentence(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" }));
    expect(refused).toBe("the database at db.internal.example could not be reached. Check that it is running and that DATABASE_URL points at it.");
    const auth = startupProblemSentence(Object.assign(new Error("password authentication failed for user docturn"), { code: "28P01" }));
    expect(auth).toMatch(/refused the user name or password/);
    const nohost = startupProblemSentence(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }));
    expect(nohost).toMatch(/could not be found/);
    for (const s of [refused, auth, nohost]) expect(s).not.toContain("s3cret-pw");
    expect(startupProblemSentence(new StartupRefusal("No operator account exists."))).toBe("No operator account exists.");
    expect(startupProblemSentence(new DatabaseUnusableError("left exactly as it is"))).toBe("left exactly as it is");
  });
});

describe("a crashed process's job leases are taken over at boot (finding 100)", () => {
  it("releases leases held by a dead process on this host and by this instance's own id; never a live sibling's", async () => {
    const storage = await freshDb();
    const host = hostname().slice(0, 40);
    const deadPid = 2 ** 22 + 12345; // above Linux pid_max default: never alive
    await storage.claimJobLease("retention", `${host}-${deadPid}-deadbeef`, 3_600_000);
    await storage.claimJobLease("epic-sync", "render-instance-abc", 3_600_000);
    await storage.claimJobLease("seat-snapshot", `${host}-${process.pid}-0badf00d`, 3_600_000);
    await storage.claimJobLease("autoclean", `other-host-${deadPid}-deadbeef`, 3_600_000);
    const n = await releaseDeadHolderLeases("render-instance-abc");
    expect(n).toBe(2);
    const held = new Map((await storage.listJobLeases()).map((l) => [l.name, new Date(l.leaseUntil).getTime() > Date.now()]));
    expect(held.get("retention")).toBe(false);
    expect(held.get("epic-sync")).toBe(false);
    expect(held.get("seat-snapshot")).toBe(true); // this very process: alive
    expect(held.get("autoclean")).toBe(true); // another host: cannot prove it is gone
  });
});
