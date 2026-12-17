import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDbWithRecovery, lastDbRecovery, resetHandle, getHandle, DatabaseUnusableError } from "../server/db.js";
import { assessHealth } from "../server/services/request-metrics.js";

/**
 * Finding 141: a damaged on-disk trial database used to be DELETED and
 * silently replaced with demo data — /api/health then said ok with 0
 * messages, and no copy was kept.
 *
 * Now: on a synthetic instance the damaged directory is moved aside (kept),
 * the replacement is announced and reported by the health checks; on a
 * real-patient instance nothing is replaced and start-up stops with a plain
 * sentence.
 */

/** A directory PGlite cannot open: a data dir whose version file is garbage. */
function damagedDir(): string {
  const root = mkdtempSync(join(process.env.TEST_SCRATCH ?? tmpdir(), "dt-damaged-"));
  const dir = join(root, "pglite");
  mkdirSync(dir);
  writeFileSync(join(dir, "PG_VERSION"), "not-a-version\n");
  writeFileSync(join(dir, "marker.txt"), "the operator's data");
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  try { await getHandle().close(); } catch { /* ignore */ }
  resetHandle();
});

describe("a damaged trial database (finding 141)", () => {
  it("synthetic mode: keeps the damaged copy, replaces it, and says so in the health checks", async () => {
    const dir = damagedDir();
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("PGLITE_DIR", dir);
    vi.stubEnv("SYNTHETIC_DATA", "true");
    resetHandle();
    const { recovered } = await initDbWithRecovery();
    expect(recovered).toBe(true);
    const rec = lastDbRecovery();
    expect(rec).toBeTruthy();
    expect(rec!.keptAt).toMatch(/pglite\.damaged-/);
    // Nothing deleted: the operator's files are in the kept copy.
    expect(readFileSync(join(rec!.keptAt!, "marker.txt"), "utf8")).toBe("the operator's data");
    const parent = join(dir, "..");
    expect(readdirSync(parent).some((n) => n.startsWith("pglite.damaged-"))).toBe(true);
    expect(existsSync(dir)).toBe(true); // the fresh one
    const h = assessHealth({ dbOk: true, api: { requests: 0, serverErrors: 0, windowSec: 300 } as never, pool: null, dbRecovery: rec });
    expect(h.status).toBe("degraded");
    expect(h.issues.join(" ")).toMatch(/found damaged at start-up/);
  });

  it("real-patient mode: never replaces it — start-up stops with a plain explanation", async () => {
    const dir = damagedDir();
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("PGLITE_DIR", dir);
    vi.stubEnv("SYNTHETIC_DATA", "false");
    resetHandle();
    await expect(initDbWithRecovery()).rejects.toBeInstanceOf(DatabaseUnusableError);
    expect(readFileSync(join(dir, "marker.txt"), "utf8")).toBe("the operator's data");
    expect(readdirSync(join(dir, "..")).some((n) => n.startsWith("pglite.damaged-"))).toBe(false);
  });
});
