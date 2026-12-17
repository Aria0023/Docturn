import { demoGateProblem } from "./demo-gate.js";
import { enforceRealPhiPreflight } from "./phi-preflight.js";
import { stopAllLiveDemos } from "./services/demo-live.js";
import { createServer } from "node:http";
import type { RequestHandler } from "express";
import { createApp } from "./app.js";
import { getRateLimitState, getSessionStoreState, resolveTrustProxy } from "./config.js";
import { insecureIssuersAllowed } from "./sso/connection.js";
import { DatabaseUnusableError, initDbWithRecovery, withBootLock, type DbHandle } from "./db.js";
import { INSTANCE_ID } from "./instance.js";
import { DatabaseStorage, setStorage } from "./storage.js";
import {
  ensureDemoTenants,
  ensurePlatform,
  renameLegacyDemoNames,
  ensureDemoStaff,
  ensureDemoBoard,
  ensureDemoConsultServices,
  isSyntheticDataMode,
  seed,
} from "./seed.js";
import { startExpiryLoop, startAutoCleanLoop } from "./services/expiry.js";
import { startAmionSyncLoop } from "./services/amion.js";
import { startEpicSyncLoop } from "./services/schedule-sources/epic-fhir.js";
import { startStatEscalationLoop } from "./services/escalation.js";
import { startCodeRealertLoop } from "./services/codes.js";
import { startPresenceLoop, stopPresenceLoop } from "./services/presence.js";
import { startUnreadReminderLoop } from "./services/unread-reminder.js";
import { startRetentionLoop } from "./services/retention.js";
import { startSeatSnapshotLoop } from "./billing/seats.js";
import { startBillingCycleLoop } from "./billing/cycle.js";
import { startHospitalDeletionLoop } from "./services/hospital-deletion.js";
import { initWebPush, LivePushTransport } from "./services/push.js";
import { configureNotifications } from "./services/notifications.js";
import { initBus } from "./services/bus.js";
import { releaseDeadHolderLeases, releaseInstanceLeases, stopAllLeasedTimers } from "./services/job-leases.js";
import { startupProblemSentence, StartupRefusal, operatorAccountExists } from "./startup.js";
import { sealPlainMfaSecrets } from "./services/mfa-secret-crypto.js";
import { installGracefulShutdown } from "./shutdown.js";
import { attachWebSocket } from "./ws/index.js";
import { installLogScrubber, loggableError } from "./log-safe.js";

// PHI-safe logs for the whole process: every Error handed to console.* — by a
// route's own catch block, a background sweep, a library — is rebuilt from an
// allow-list first (no bound query params, no Postgres detail, no quoted
// values, no request body). See server/log-safe.ts.
installLogScrubber();

const PORT = Number(process.env.PORT ?? 3000);

/**
 * Bind address. The documented production topology (deploy/aws) terminates
 * TLS in Caddy on the SAME host and proxies to 127.0.0.1:3000, so in
 * production the default is loopback: the Node port is then unreachable from
 * the network, and only the trusted proxy can originate requests (which is
 * also what makes X-Forwarded-For trustworthy — see resolveTrustProxy). Set
 * HOST=0.0.0.0 explicitly for a PaaS/container that reaches the process over
 * the network. Outside production the default stays 0.0.0.0 so a phone on the
 * LAN or a dev tunnel can reach a trial instance.
 */
const HOST =
  process.env.HOST?.trim() ||
  (process.env.NODE_ENV === "production" ? "127.0.0.1" : "0.0.0.0");

// Safety net: a single bad request must never take the whole server down.
// Log and keep serving rather than letting an unhandled async rejection crash.
// (Route handlers no longer reach this path — server/async-errors.ts forwards
// their rejections to the JSON error middleware — so anything logged here is a
// background task, not a request.)
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", loggableError(reason));
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", loggableError(err));
});

async function main() {
  // Real-PHI mode fails closed: no database is opened and no port is bound
  // until the minimum safeguards are present (server/phi-preflight.ts).
  enforceRealPhiPreflight();
  // PGlite (no DATABASE_URL) bootstraps its schema in-process so the app boots
  // with zero secrets. Real Postgres gets the same schema at boot (SCHEMA_SQL in server/db.ts).
  // initDbWithRecovery self-heals a corrupted on-disk PGlite store (e.g. after a
  // hard kill) so the server always boots instead of dying on init.
  const { handle, recovered } = await initDbWithRecovery();
  // Shared demo credentials exist ONLY on a synthetic-data instance. When the
  // operator has deliberately switched to real PHI (SYNTHETIC_DATA=false) we
  // seed nothing: no demo clinical roster, no demo tenants.
  const synthetic = isSyntheticDataMode();
  if (!synthetic) {
    console.warn(
      "[db] SYNTHETIC_DATA=false (real-PHI mode) — demo seeding is disabled. " +
        "No demo clinical accounts or demo tenants will be created; provision real accounts instead.",
    );
  }
  if (recovered && synthetic) {
    // The corrupt store was recreated empty — restore the demo data so logins
    // work again without a manual `npm run seed`.
    const storage = new DatabaseStorage(handle.db);
    setStorage(storage);
    try {
      await seed(storage);
      console.log("[db] recovered from a corrupted database and reseeded demo data.");
    } catch (e) {
      console.error("[db] recovery reseed failed (run `npm run seed`):", e);
    }
  }

  // Make the demo usable out of the box — including a brand-new cloud deploy
  // with an empty database: seed the demo org + accounts if they're missing,
  // otherwise just ensure the platform org/developer exist. Idempotent.
  // ensurePlatform() self-gates the cross-tenant root account behind
  // PLATFORM_ADMIN_PASSWORD on production / real-PHI instances.
  // Under the boot advisory lock (Postgres): N instances starting at once
  // seed in turn, so the second one finds the org and only ensures — never
  // a duplicate demo org or platform account (tests/pg-boot.test.ts).
  try {
    const storage = new DatabaseStorage(handle.db);
    setStorage(storage);
    await withBootLock(handle, async () => {
      if (!synthetic) {
        await ensurePlatform(storage);
      } else {
        const existing = await storage.getOrganizationByCode("ISPN");
        if (!existing) {
          await seed(storage);
          console.log("[db] empty database — seeded demo data (org ISPN + platform).");
        } else {
          await ensurePlatform(storage);
          const n = await renameLegacyDemoNames(storage, existing.id);
          if (n) console.log(`[db] demo roster: ${n} earlier display name(s) replaced with the fictional ones.`);
        }
        const demoOrg = await storage.getOrganizationByCode("ISPN");
        if (demoOrg && (await ensureDemoStaff(storage, demoOrg.id))) console.log("[db] demo roster: added the charge nurse (staff) account.");
        if (demoOrg) {
          const added = await ensureDemoBoard(storage, demoOrg.id);
          if (added) console.log(`[db] demo board: ${added} invented patients placed behind the seeded census numbers.`);
          const svc = await ensureDemoConsultServices(storage, demoOrg.id);
          if (svc) console.log(`[db] demo consult services: ${svc} added, each with an on-call who has an account.`);
        }
        // Idempotently provision the two isolated demo tenants (HOSP + ER).
        await ensureDemoTenants(storage);
      }
    });
  } catch (e) {
    console.error("[db] seed/ensure failed:", e);
  }

  // Two-step secrets written before they were sealed at rest (finding 95).
  try {
    const sealed = await sealPlainMfaSecrets();
    if (sealed) console.log(`[mfa] sealed ${sealed} two-step secret(s) that were stored unencrypted.`);
  } catch (e) {
    console.error("[mfa] could not seal stored two-step secrets:", (e as Error)?.message ?? e);
  }

  // A real-patient server with no operator account answers "ok" on every
  // health check while nobody can ever sign in to create a hospital
  // (finding 101). Refuse to start, and say how to fix it.
  if (!synthetic && !(await operatorAccountExists(new DatabaseStorage(handle.db)))) {
    throw new StartupRefusal(
      "No operator account exists, so nobody could sign in to set up a hospital. " +
        "Set PLATFORM_ADMIN_PASSWORD to a strong password of at least 12 characters and start the server again — the operator account `dev` is created from it.",
    );
  }

  // Which peers' X-Forwarded-* headers to believe. Default: a reverse proxy on
  // THIS host (loopback) — Caddy in production, cloudflared/ngrok in dev. A hop
  // count would let any direct client forge its address (and so its rate-limit
  // bucket); an address list does not. TRUST_PROXY=0 opts out for a strictly
  // local-only run; TRUST_PROXY=<ips/CIDRs/keywords> names a remote proxy.
  const trust = resolveTrustProxy(process.env.TRUST_PROXY);
  if (trust.spoofable) {
    console.warn(
      `[security] TRUST_PROXY=${process.env.TRUST_PROXY}: ${trust.description}. ` +
        "Use TRUST_PROXY=loopback (same-host proxy) or a comma-separated list of proxy IPs/CIDRs.",
    );
  }
  const app = createApp({ trustProxy: trust.value });

  // Realtime bus (E1 multi-instance safety): Postgres LISTEN/NOTIFY when
  // DATABASE_URL is set — a frame fanned out here reaches the sockets of
  // every instance — else in-process (the single-process PGlite run).
  const bus = await initBus({ databaseUrl: process.env.DATABASE_URL, pool: handle.pool });

  const server = createServer(app);
  const hub = attachWebSocket(
    server,
    app.locals.sessionMiddleware as RequestHandler,
    { bus },
  );

  // Share who this server holds a live socket for, so "who is online" is
  // right with more than one server (server/services/presence.ts).
  startPresenceLoop(() => hub.ownPresence());

  // Graceful shutdown (server/shutdown.ts): SIGTERM → stop timers, stop
  // accepting, close sockets with 1012 (clients reconnect), drain in-flight
  // requests, give the job leases back, close the bus and the pool, exit.
  installGracefulShutdown({
    server,
    stopTimers: () => { stopAllLiveDemos(); stopAllLeasedTimers(); void stopPresenceLoop(); },
    closeSockets: () => hub.closeForRestart(),
    releaseLeases: releaseInstanceLeases,
    closeBus: () => bus.close(),
    closeDb: () => handle.close(),
  });

  // Leases a crashed predecessor left behind are taken over now, so the jobs
  // run at once instead of waiting out a dead process (finding 100).
  await releaseDeadHolderLeases().catch((e) => console.error("[jobs] could not check for leases left by a stopped process", (e as Error)?.message ?? e));
  // Every loop below fires on every instance but RUNS on one: each tick
  // claims its row in job_leases first (server/services/job-leases.ts).
  startExpiryLoop();
  // Auto-clean: hourly sweep purges patients/assignments older than 24h so stale
  // board and log data clears itself. Manual "Clear" controls call the same path.
  startAutoCleanLoop();
  // Amion / Epic schedule sync: for EVERY org with a connected feed — its own
  // saved credentials (Settings → Integrations) or the operator's env feed —
  // and its schedule.* module on, pull shortly after boot (non-blocking, errors
  // recorded per org) and then on AMION_SYNC_INTERVAL_MIN / EPIC_SYNC_INTERVAL_MIN.
  startAmionSyncLoop();
  startEpicSyncLoop();
  // STAT non-response loop: unacked STAT → re-alert (2 min) → covering-provider
  // escalation (5 min). Tunable via STAT_REALERT_MS / STAT_ESCALATE_MS.
  startStatEscalationLoop();
  startCodeRealertLoop();
  // Unread-message reminders (per-process timer — see services/unread-reminder.ts).
  startUnreadReminderLoop();
  // Per-org message retention purge (org setting messageRetentionDays; hourly).
  startRetentionLoop();
  // Billing: one billable-seat snapshot per tenant per LOCAL day. Hourly,
  // because every org's midnight falls in a different UTC hour
  // (server/billing/seats.ts).
  startSeatSnapshotLoop();
  startBillingCycleLoop();
  // Hospitals whose 7-day deletion grace period has ended (owner's console).
  startHospitalDeletionLoop();
  // Real push: web-push (VAPID; generated + persisted on first boot) for the
  // PWA/browsers, Expo push for the native app. Content-free payloads only.
  const vapidKey = await initWebPush();
  configureNotifications({ push: new LivePushTransport() });
  if (vapidKey) console.log("[push] web push ready (VAPID configured)");

  server.listen(PORT, HOST, () => {
    console.log(
      `DocTurn API + WebSocket listening on ${HOST}:${PORT} — db: ${describeDb(handle)}`,
    );
    for (const line of dbBootNotes(handle)) console.log("  ↳ " + line);
    const gateProblem = demoGateProblem();
    if (gateProblem) console.warn("[demo-gate] WARNING: " + gateProblem);
    console.log(
      `  ↳ sessions: ${getSessionStoreState().kind === "postgres" ? "Postgres `session` table (survive restarts, shared across instances)" : "in-memory (a restart signs everyone out; single instance only)"}`,
    );
    const limiter = getRateLimitState();
    console.log(
      `  ↳ instance ${INSTANCE_ID}: realtime bus ${bus.kind === "postgres" ? "Postgres LISTEN/NOTIFY (frames reach every instance)" : "in-process (single instance only)"}; ` +
        `job leases in job_leases; rate limits ${!limiter.enabled ? "OFF" : limiter.store === "database" ? "counted in Postgres (shared across instances)" : "counted in memory (per instance)"}`,
    );
    console.log(`  ↳ proxy trust: ${trust.description}${trust.source === "default" ? " (default)" : ""}`);
    // E2.1 lab hatch: loud, because it lets an SSO issuer be a plain http URL
    // on this machine. Never possible with NODE_ENV=production.
    if (insecureIssuersAllowed()) {
      console.warn(
        "  ↳ WARNING SSO_ALLOW_INSECURE_ISSUER=1: a single-sign-on issuer may be http:// on this machine (a local test identity provider). Never set this on a deployment that handles real PHI.",
      );
    }
    if (HOST === "127.0.0.1" || HOST === "::1" || HOST === "localhost") {
      console.log(
        "  ↳ bound to loopback: reachable only through the reverse proxy on this host (set HOST=0.0.0.0 to accept network connections directly).",
      );
    }
  });
}

/** One truthful phrase per store kind for the boot banner. */
function describeDb(h: DbHandle): string {
  switch (h.storage) {
    case "postgres":
      return "PostgreSQL (DATABASE_URL)";
    case "pglite-disk":
      return `PGlite on disk (${h.dataDir})`;
    case "pglite-memory":
      return "PGlite in memory";
  }
}

/**
 * The boot path already seeds the PGlite database, so these notes never tell
 * the operator to run `npm run seed` — a second process on the same PGlite
 * directory corrupts it. Seeding manually is only for a server that is stopped.
 */
function dbBootNotes(h: DbHandle): string[] {
  switch (h.storage) {
    case "postgres":
      return [];
    case "pglite-disk":
      return [
        `no DATABASE_URL set; using the on-disk PGlite store at ${h.dataDir} — a single-process dev/trial database.`,
        "data PERSISTS across restarts (delete the directory to reset); the files are NOT encrypted at rest. Not for production or real PHI.",
      ];
    case "pglite-memory":
      return [
        "no DATABASE_URL and no PGLITE_DIR; using an in-memory PGlite database — data resets on restart.",
      ];
  }
}

main().catch((err) => {
  // One plain sentence first, so the cause is readable without an engineer
  // (finding 101); the technical detail follows on its own line.
  console.error("\nDocTurn did not start: " + startupProblemSentence(err) + "\n");
  if (!(err instanceof StartupRefusal) && !(err instanceof DatabaseUnusableError)) {
    console.error("Technical detail:", loggableError(err));
  }
  process.exit(1);
});
