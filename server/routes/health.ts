import type { Express } from "express";
import { sql } from "drizzle-orm";
import { getDb, getHandle, lastDbRecovery } from "../db.js";
import { jobHealth } from "../services/job-leases.js";
import { isShuttingDown } from "../shutdown.js";

export function registerHealthRoutes(app: Express) {
  app.get("/api/health", async (req, res) => {
    // Draining after SIGTERM (server/shutdown.ts): tell the load balancer to
    // stop routing here while the in-flight requests finish.
    if (isShuttingDown()) {
      return res.status(503).json({ ok: false, db: "up", shuttingDown: true });
    }
    try {
      await getDb().execute(sql`SELECT 1`);
      const h = getHandle();
      // Unauthenticated endpoint: describe the store truthfully, never leak a
      // filesystem path or connection detail.
      //  persistent — backed by a real external Postgres (DATABASE_URL). The
      //               deploy scripts (deploy/aws/update.sh) key on this to
      //               confirm the app is on RDS and not a local store.
      //  storage    — postgres | pglite-disk | pglite-memory (server/db.ts).
      //  durable    — rows survive a process restart. TRUE for the on-disk
      //               PGlite store too: it is a single-process, unencrypted
      //               dev/trial database, not an ephemeral one.
      //  secure     — whether THIS request was seen as HTTPS (directly or via a
      //               trusted X-Forwarded-Proto). In production the session
      //               cookie is Secure, so if a curl through the proxy shows
      //               false here, logins will be refused (insecure_transport).
      // Background jobs whose current run is stuck (finding 83) and a damaged
      // trial database replaced at start-up (finding 141) are reported here
      // rather than hidden behind ok:true. Job names and a time only.
      const stalledJobs = jobHealth().filter((j) => j.stalled).map((j) => j.name);
      const rec = lastDbRecovery();
      res.json({
        ok: true,
        db: "up",
        persistent: !h.ephemeral,
        storage: h.storage,
        durable: h.durable,
        secure: req.secure,
        jobs: stalledJobs.length ? { ok: false, stalled: stalledJobs } : { ok: true },
        ...(rec ? { replacedDamagedDatabaseAt: rec.at } : {}),
      });
    } catch {
      res.status(503).json({ ok: false, db: "down" });
    }
  });

  // Public client config (no auth) — read before login so the synthetic-data
  // banner can show on the login screen too. Defaults to SYNTHETIC ON: an
  // instance is treated as test-only unless it is DELIBERATELY put into
  // real-PHI mode with SYNTHETIC_DATA=false (a conscious, compliant choice).
  app.get("/api/config", (_req, res) => {
    res.json({
      syntheticData: process.env.SYNTHETIC_DATA !== "false",
      appName: process.env.APP_NAME ?? "DocTurn",
      // This server answers POST /api/batch (several reads in one round trip).
      batch: true,
    });
  });
}
