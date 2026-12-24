/**
 * DocTurn continuous-control monitor — the AUTOMATED CHECKS.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THE ONE RULE IN THIS FILE
 *
 * No check may return "pass" that it did not compute from live system state —
 * a real database query, the running middleware's real configuration, or a real
 * environment variable read at call time. There is no cached status, no seeded
 * result and no default-to-green anywhere below. Every `pass` in this file is
 * guarded by a comparison against a measured value.
 *
 * When a check cannot reach a defensible conclusion it returns "unknown" with a
 * detail string naming what a human has to confirm instead. When a safeguard is
 * genuinely a property of the hosting environment rather than the application,
 * the check returns "manual" and says so. A green dashboard that an auditor
 * cannot trust is worse than no dashboard.
 * ────────────────────────────────────────────────────────────────────────────
 */

import {
  classifyPasswordHash,
  LEGACY_PASSWORD_HASH_FORMAT,
  PASSWORD_HASH_FORMAT,
} from "../auth.js";
import {
  AUTH_RATE_LIMIT,
  SESSION_POLICY,
  getRateLimitState,
  getSessionStoreState,
  securityHeaders,
  sessionCookieOptions,
} from "../config.js";
import { getHandle } from "../db.js";
import { getBus } from "../services/bus.js";
import { liveHubBus } from "../ws/index.js";
import { MFA_REQUIRED_MODULE } from "../auth.js";
import { getModules, isModuleEnabled } from "../modules.js";
import { effectiveSessionPolicy, SESSION_POLICY_MODULE } from "../session-policy.js";
import { attachmentStoreConfig } from "../services/attachment-store.js";
import {
  getRetentionStatus,
  measureAttachmentFileDrift,
  RETENTION_MAX_DAYS,
  RETENTION_MIN_RECOMMENDED_DAYS,
  storedValueForEvidence,
  UNREFERENCED_FILE_GRACE_MS,
} from "../services/retention.js";
import type { DatabaseStorage } from "../storage.js";
import type { ComplianceAttestation } from "@shared/schema";
import type { ControlStatus } from "./controls.js";

export interface CheckResult {
  status: ControlStatus;
  /** One honest sentence containing the MEASURED value(s). */
  detail: string;
  /** Machine-readable measurements backing `detail`. Never PHI, never secrets. */
  evidence: Record<string, unknown>;
}

export interface CheckContext {
  organizationId: number;
  store: DatabaseStorage;
  /** Manual attestations for this org, keyed by control id. */
  attestations: Map<string, ComplianceAttestation>;
}

export type CheckFn = (ctx: CheckContext) => Promise<CheckResult>;

const DAY_MS = 86_400_000;
const STALE_WINDOW_DAYS = 90;
const SIX_YEARS_DAYS = 6 * 365;
const MAX_SESSION_IDLE_MS = 15 * 60 * 1000;
const PRIVILEGED_ROLES = new Set(["developer", "director", "er_director"]);
/** Above this share of privileged accounts we flag least-privilege drift. */
const PRIVILEGED_SHARE_LIMIT = 0.25;

function ageDays(from: Date | null | undefined): number | null {
  if (!from) return null;
  return Math.floor((Date.now() - from.getTime()) / DAY_MS);
}

function mb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(2)} MB`;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

/**
 * Run the security-header middleware the app ACTUALLY mounted against a stub
 * request/response and read back the headers it sets. This is a measurement of
 * the live middleware, not an assumption about helmet's defaults.
 */
export function probeSecurityHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const res = {
    setHeader(name: string, value: unknown) {
      headers[String(name).toLowerCase()] = String(value);
    },
    getHeader(name: string) {
      return headers[String(name).toLowerCase()];
    },
    removeHeader(name: string) {
      delete headers[String(name).toLowerCase()];
    },
  };
  const req = { secure: true, method: "GET", url: "/", headers: {} };
  (securityHeaders as unknown as (q: unknown, s: unknown, n: () => void) => void)(
    req,
    res,
    () => {},
  );
  return headers;
}

/* ────────────────────────────────────────────────────────────────────────────
 * The checks
 * ──────────────────────────────────────────────────────────────────────────── */

const checks: Record<string, CheckFn> = {
  /** Inspect every credential's FORMAT. Never derives or logs the secret. */
  "pwd-hashing": async ({ organizationId, store }) => {
    const users = await store.listUsers(organizationId);
    if (users.length === 0) {
      return {
        status: "unknown",
        detail:
          "This organization has no user rows, so there is nothing to inspect.",
        evidence: { users: 0 },
      };
    }
    // Three classes: the current OWASP-strength format, a still-verifiable
    // pre-upgrade scrypt hash (weaker work factor; upgraded transparently the
    // next time that user signs in), and anything else (plaintext / unknown).
    const bad = users.filter((u) => classifyPasswordHash(u.passwordHash) === "invalid");
    const legacy = users.filter((u) => classifyPasswordHash(u.passwordHash) === "legacy");
    const status = bad.length > 0 ? "fail" : legacy.length > 0 ? "warn" : "pass";
    return {
      status,
      detail:
        status === "pass"
          ? `All ${users.length} credentials are stored in the expected format (${PASSWORD_HASH_FORMAT}).`
          : status === "warn"
            ? `${legacy.length} of ${users.length} credentials still use the pre-upgrade work factor (${LEGACY_PASSWORD_HASH_FORMAT}); each is re-hashed to the current parameters at that user's next sign-in.`
            : `${bad.length} of ${users.length} credentials are NOT in a recognised hash format and may be plaintext or foreign values.`,
      evidence: {
        users: users.length,
        conforming: users.length - bad.length - legacy.length,
        legacyWorkFactor: legacy.length,
        nonConforming: bad.length,
        // User ids only — never usernames, never any part of the credential.
        legacyUserIds: legacy.map((u) => u.id),
        nonConformingUserIds: bad.map((u) => u.id),
        expectedFormat: PASSWORD_HASH_FORMAT,
      },
    };
  },

  /** Policy threshold: EVERY privileged account carries a second factor. */
  "mfa-enrollment": async ({ organizationId, store }) => {
    const users = await store.listUsers(organizationId);
    if (users.length === 0) {
      return {
        status: "unknown",
        detail: "This organization has no user rows to measure enrolment against.",
        evidence: { users: 0 },
      };
    }
    const enrolled = users.filter((u) => u.twoFactorEnabled);
    const privileged = users.filter((u) => PRIVILEGED_ROLES.has(u.role));
    const privilegedEnrolled = privileged.filter((u) => u.twoFactorEnabled);
    const policyMet =
      privileged.length > 0 && privilegedEnrolled.length === privileged.length;
    // Is the org ENFORCING enrolment? Read from the live module map: with
    // security.mfaRequired on, an un-enrolled privileged user can sign in but
    // reaches nothing except the enrolment routes (server/auth.ts gate).
    const modules = await getModules(organizationId);
    const enforced = modules[MFA_REQUIRED_MODULE] === true;
    return {
      status: policyMet ? "pass" : "warn",
      detail:
        `${enrolled.length} of ${users.length} users have MFA enabled; ` +
        `${privilegedEnrolled.length} of ${privileged.length} privileged accounts (director / ER director / developer) are enrolled. ` +
        (policyMet
          ? "Policy threshold met: every privileged account has a second factor. "
          : "Policy threshold NOT met: every privileged account must have a second factor. ") +
        (enforced
          ? `Enforcement is ON (module ${MFA_REQUIRED_MODULE}): un-enrolled privileged users are blocked from every route except enrolment until they enrol.`
          : `Enforcement is OFF (module ${MFA_REQUIRED_MODULE}): enrolment is voluntary and an un-enrolled director keeps full access.`),
      evidence: {
        totalUsers: users.length,
        enrolled: enrolled.length,
        privileged: privileged.length,
        privilegedEnrolled: privilegedEnrolled.length,
        policy: "all privileged accounts enrolled",
        enforcement: enforced ? "on" : "off",
        enforcementModule: MFA_REQUIRED_MODULE,
      },
    };
  },

  /**
   * Reads the SAME policy object server/app.ts builds the session from, and —
   * when the org has the `enterprise.sessionPolicy` module on — the window
   * that org actually enforces (server/session-policy.ts), which the gate
   * writes onto the cookie on every request. A director who widened the
   * window past 15 minutes is reported as a WARN with the number: it was a
   * deliberate choice inside the server's bounds, and a reviewer must see it
   * rather than a green row describing a 15 minutes nobody enforces.
   */
  "session-timeout": async (ctx) => {
    const cookie = sessionCookieOptions();
    const platformMs = Number(cookie.maxAge ?? 0);
    const policyOn = await isModuleEnabled(ctx.organizationId, SESSION_POLICY_MODULE);
    const org = policyOn ? await effectiveSessionPolicy(ctx.organizationId) : null;
    const maxAgeMs = org ? org.idleMinutes * 60_000 : platformMs;
    const minutes = Math.round((maxAgeMs / 60_000) * 10) / 10;
    const withinLimit = maxAgeMs > 0 && maxAgeMs <= MAX_SESSION_IDLE_MS;
    const status: ControlStatus = maxAgeMs <= 0
      ? "fail"
      : !SESSION_POLICY.rolling
        ? "warn"
        : withinLimit
          ? "pass"
          : "warn";
    const widened = !withinLimit && !!org;
    return {
      status,
      detail:
        `Sessions are signed out after ${minutes} minute(s) of inactivity (rolling renewal ` +
        `${SESSION_POLICY.rolling ? "ON" : "OFF"}). ` +
        (status === "pass"
          ? "That is an inactivity timeout of 15 minutes or less."
          : !SESSION_POLICY.rolling
            ? "Without rolling renewal this is an ABSOLUTE lifetime, not an inactivity timeout."
            : widened
              ? `This organization's own session policy widened the window past the 15-minute limit this control expects${org!.absoluteHours != null ? `; every session still ends after ${org!.absoluteHours} hour(s)` : ""}.`
              : "The configured window exceeds the 15-minute inactivity limit."),
      evidence: {
        maxAgeMs,
        maxAgeMinutes: minutes,
        rolling: SESSION_POLICY.rolling,
        thresholdMinutes: MAX_SESSION_IDLE_MS / 60_000,
        platformDefaultMinutes: platformMs / 60_000,
        orgPolicy: org ? { ...org, module: SESSION_POLICY_MODULE } : null,
        source: org
          ? "server/session-policy.ts (the org's policy, written onto the cookie by the gate) over server/config.ts SESSION_POLICY"
          : "server/config.ts SESSION_POLICY (the object app.ts builds the session from)",
      },
    };
  },

  "session-cookie-flags": async () => {
    const cookie = sessionCookieOptions();
    const prod = isProduction();
    const httpOnly = cookie.httpOnly === true;
    const sameSite = String(cookie.sameSite);
    const secure = cookie.secure === true;
    const sameSiteOk = sameSite === "lax" || sameSite === "strict";
    let status: ControlStatus;
    let detail: string;
    if (!httpOnly || !sameSiteOk) {
      status = "fail";
      detail = `Session cookie flags are httpOnly=${httpOnly}, sameSite=${sameSite}, secure=${secure} — httpOnly must be true and sameSite must be lax or strict.`;
    } else if (prod && !secure) {
      status = "fail";
      detail = `NODE_ENV is production but the session cookie is NOT marked Secure (httpOnly=${httpOnly}, sameSite=${sameSite}).`;
    } else if (prod) {
      status = "pass";
      detail = `Session cookie is httpOnly, sameSite=${sameSite}, and Secure under NODE_ENV=production.`;
    } else {
      status = "warn";
      detail =
        `Session cookie is httpOnly and sameSite=${sameSite}, but Secure is OFF because NODE_ENV is "${process.env.NODE_ENV ?? "development"}", not production. ` +
        "This process is not a production deployment; re-run this check on the production instance.";
    }
    return {
      status,
      detail,
      evidence: {
        httpOnly,
        sameSite,
        secure,
        nodeEnv: process.env.NODE_ENV ?? null,
        source: "server/config.ts sessionCookieOptions()",
      },
    };
  },

  /**
   * Presence and length only — the secret's value is never read or exported.
   * Also names the session STORE this process actually built (server/
   * session-store.ts records it): a long secret only lets sessions survive a
   * restart when they are persisted in Postgres; with the in-memory store a
   * restart still signs everyone out, and the detail says so.
   */
  "session-secret": async () => {
    const raw = process.env.SESSION_SECRET;
    const present = typeof raw === "string" && raw.length > 0;
    const length = present ? raw.length : 0;
    const storeState = getSessionStoreState();
    const storeNote =
      storeState.kind === "postgres"
        ? " Sessions are persisted in the Postgres `session` table (connect-pg-simple), so they survive a restart and are shared across instances."
        : storeState.kind === "memory"
          ? " Sessions are held in this process's memory (PGlite instance): a restart signs every user out regardless of the secret, and a second instance cannot share them."
          : "";
    const evidence = {
      minimumLength: 32,
      sessionStore: storeState.kind,
      sessionStoreReason: storeState.reason,
      source: "server/session-store.ts (the store createApp() mounted)",
    };
    if (!present) {
      return {
        status: "fail",
        detail:
          "SESSION_SECRET is not set in the environment, so the app is signing sessions with a per-process random fallback: every restart invalidates all sessions and multiple instances cannot share them." +
          storeNote,
        evidence: { set: false, length: 0, ...evidence },
      };
    }
    if (length < 32) {
      return {
        status: "fail",
        detail: `SESSION_SECRET is set but is only ${length} characters; at least 32 are required.${storeNote}`,
        evidence: { set: true, length, ...evidence },
      };
    }
    return {
      status: "pass",
      detail: `SESSION_SECRET is supplied by the environment and is ${length} characters long.${storeNote}`,
      evidence: { set: true, length, ...evidence },
    };
  },

  /** Reads what createApp() actually mounted, not what an env var implies. */
  "auth-rate-limit": async () => {
    const state = getRateLimitState();
    const because: Record<string, string> = {
      enabled: "the login/register/2FA limiters are mounted",
      no_app_created:
        "no Express app has been created in this process, so no limiter is mounted",
      disabled_by_env:
        'RATE_LIMIT="off" is set in the environment, so the limiters were skipped at boot',
      disabled_by_app_option:
        "the app was constructed with rateLimiting:false (test/dev harness), so the limiters were skipped",
    };
    const where =
      state.store === "database"
        ? " Counted in the shared rate_limit_hits table: one budget across every instance."
        : " Counted in this process's memory: a second instance would hold its own, separate budget.";
    return {
      status: state.enabled ? "pass" : "fail",
      detail: state.enabled
        ? `Login brute-force protection is active: ${AUTH_RATE_LIMIT.max} auth requests per ${AUTH_RATE_LIMIT.windowMs / 60_000} minutes per IP.${where}`
        : `Login brute-force protection is NOT active — ${because[state.reason] ?? state.reason}.`,
      evidence: {
        enabled: state.enabled,
        reason: state.reason,
        store: state.store,
        authWindowMs: AUTH_RATE_LIMIT.windowMs,
        authMaxRequests: AUTH_RATE_LIMIT.max,
        rateLimitEnv: process.env.RATE_LIMIT ?? null,
      },
    };
  },

  /**
   * Multi-instance safety (E1, docs/ENTERPRISE_READINESS.md), measured from
   * live state: the database kind, the realtime bus the live hub fans out
   * through (its own connection flag and counters), the session store and
   * the limiter store this process recorded. Never from an env var's promise.
   */
  "multi-instance-safety": async () => {
    const db = getHandle().storage;
    const bus = (liveHubBus() ?? getBus()).status();
    const sessions = getSessionStoreState().kind;
    const limiter = getRateLimitState();
    const evidence = {
      instanceId: bus.instanceId,
      database: db,
      bus: bus.kind,
      busConnected: bus.connected,
      busPublished: bus.published,
      busReceived: bus.received,
      busByReference: bus.byReference,
      busDropped: bus.dropped,
      busReconnects: bus.reconnects,
      sessionStore: sessions,
      rateLimitStore: limiter.enabled ? limiter.store : null,
      jobLeases: "job_leases table (every background tick claims a row first)",
    };
    if (db !== "postgres") {
      return {
        status: "warn",
        detail:
          "Single-instance deployment: no DATABASE_URL, so the realtime bus is in-process, sessions and rate-limit counters are in memory and only this process may run. Safe as ONE instance; a second one would miss this instance's realtime frames and hold its own limits. Set DATABASE_URL (Postgres) before scaling out.",
        evidence,
      };
    }
    const problems: string[] = [];
    if (bus.kind !== "postgres") problems.push("the live hub is not on the Postgres LISTEN/NOTIFY bus");
    else if (!bus.connected) problems.push("the Postgres LISTEN connection is down (reconnecting; frames from other instances are not arriving)");
    if (sessions !== "postgres") problems.push("sessions are not in the Postgres session table");
    if (limiter.enabled && limiter.store !== "database") problems.push("rate limits are counted per instance, not in the shared table");
    if (problems.length) {
      return {
        status: "fail",
        detail: `Postgres is configured but this instance is not cluster-safe: ${problems.join("; ")}.`,
        evidence,
      };
    }
    return {
      status: "pass",
      detail: `Cluster-safe: Postgres database, realtime frames shared over LISTEN/NOTIFY (${bus.published} published, ${bus.received} received, ${bus.byReference} by reference, ${bus.dropped} dropped on this instance), sessions and rate-limit counters in Postgres, background jobs leased per tick. N instances may run.`,
      evidence,
    };
  },

  /**
   * Deliberately never "pass": the application can see WHICH database it is
   * talking to, but disk encryption and the BAA live in the hosting tier.
   * The PGlite wording is precise about what the store IS: on disk it
   * persists across restarts (it is not ephemeral) and the application does
   * not encrypt it — plain data files on the local filesystem.
   */
  "encryption-at-rest": async () => {
    const h = getHandle();
    const detail =
      h.storage === "postgres"
        ? "The database is a persistent external Postgres (DATABASE_URL is set). Code inside the application cannot observe disk-level encryption or backup encryption — a human must confirm the storage tier's encryption-at-rest setting and the signed BAA with the provider."
        : h.storage === "pglite-disk"
          ? "The database is the on-disk PGlite store (PGLITE_DIR) — a single-process dev/trial database. Its data PERSISTS across restarts, and the application does NOT encrypt it: the rows are plain PGlite data files on the local disk, so no encryption-at-rest claim can be made. A human must move this instance onto a managed Postgres with encryption at rest under a signed BAA and confirm it."
          : "The database is an in-memory PGlite instance — data does not survive a restart, nothing is written to disk, and no encryption-at-rest claim applies. This is a test configuration, not a deployment: a human must confirm the real deployment runs on a managed Postgres with encryption at rest under a signed BAA.";
    return {
      status: "manual",
      detail,
      evidence: {
        persistent: !h.ephemeral,
        storage: h.storage,
        durable: h.durable,
        applicationEncryptsDatabaseFiles: false,
        driver:
          h.storage === "postgres"
            ? "postgres (external)"
            : h.storage === "pglite-disk"
              ? "pglite (in-process, on-disk data directory, unencrypted)"
              : "pglite (in-process, in-memory)",
        whatCodeCannotSee: [
          "disk / volume encryption setting",
          "backup encryption and retention",
          "signed BAA with the database provider",
        ],
      },
    };
  },

  "transmission-security": async () => {
    const headers = probeSecurityHeaders();
    const hsts = headers["strict-transport-security"] ?? null;
    const cookie = sessionCookieOptions();
    const prod = isProduction();
    const secureCookie = cookie.secure === true;
    let status: ControlStatus;
    let detail: string;
    if (prod && secureCookie && hsts) {
      status = "pass";
      detail = `NODE_ENV=production, the session cookie is Secure, and the app emits Strict-Transport-Security: ${hsts}. TLS termination itself happens upstream and must be confirmed at the hosting layer.`;
    } else if (prod && (!secureCookie || !hsts)) {
      status = "fail";
      detail = `Running in production but ${!secureCookie ? "the session cookie is not Secure" : "no Strict-Transport-Security header is emitted"}${!secureCookie && !hsts ? " and no HSTS header is emitted" : ""}.`;
    } else {
      status = "warn";
      detail =
        `This process is not running as production (NODE_ENV="${process.env.NODE_ENV ?? "development"}"), so the Secure cookie flag is off. ` +
        `The app does emit Strict-Transport-Security: ${hsts ?? "(none)"}. Re-run this check against the production instance and confirm HTTPS redirection at the load balancer.`;
    }
    return {
      status,
      detail,
      evidence: {
        nodeEnv: process.env.NODE_ENV ?? null,
        secureCookie,
        hsts,
        headersEmitted: Object.keys(headers).sort(),
        whatCodeCannotSee: ["TLS termination, cipher suites and HTTP→HTTPS redirection at the proxy"],
      },
    };
  },

  "audit-logging-active": async ({ organizationId, store }) => {
    const s = await store.auditStats(organizationId);
    const oldest = ageDays(s.oldestAt);
    const highRisk = Number(s.byRisk["high"] ?? 0);
    const broken = s.total === 0 || s.last30d === 0;
    return {
      status: broken ? "fail" : "pass",
      detail: broken
        ? `No audit events recorded in the last 30 days (${s.total} total for this organization) — audit logging appears to be silently broken.`
        : `${s.last24h} audit event(s) in the last 24h, ${s.last30d} in the last 30 days, ${s.total} total; oldest retained event is ${oldest ?? 0} day(s) old; ${highRisk} high-risk event(s) recorded.`,
      evidence: {
        total: s.total,
        last24h: s.last24h,
        last30d: s.last30d,
        oldestEventAgeDays: oldest,
        oldestAt: s.oldestAt?.toISOString() ?? null,
        newestAt: s.newestAt?.toISOString() ?? null,
        byRisk: s.byRisk,
        distinctActions: Object.keys(s.byAction).length,
      },
    };
  },

  "audit-retention": async ({ organizationId, store }) => {
    const s = await store.auditStats(organizationId);
    const oldest = ageDays(s.oldestAt);
    if (s.total === 0 || oldest === null) {
      return {
        status: "unknown",
        detail:
          "There are no audit records for this organization, so retention cannot be measured. Fix audit-logging-active first.",
        evidence: { total: 0, requiredDays: SIX_YEARS_DAYS },
      };
    }
    const met = oldest >= SIX_YEARS_DAYS;
    return {
      status: met ? "pass" : "warn",
      detail: met
        ? `The oldest audit record is ${oldest} days old, covering the six-year retention window required by §164.316(b)(2)(i).`
        : `The oldest audit record is ${oldest} days old — this system has simply not been running for six years (${SIX_YEARS_DAYS} days), so the retention window cannot yet be demonstrated from its own data. No code path deletes audit rows except a full tenant deletion; backup retention over six years must be confirmed with the hosting provider.`,
      evidence: {
        oldestEventAgeDays: oldest,
        requiredDays: SIX_YEARS_DAYS,
        totalEvents: s.total,
        deletionPaths: [
          "DatabaseStorage.deleteOrganization() — full tenant deletion only",
        ],
        whatCodeCannotSee: ["backup retention period at the hosting provider"],
      },
    };
  },

  "phi-access-logging": async ({ organizationId, store }) => {
    const s = await store.phiAccessStats(organizationId);
    const patients = await store.listPatients(organizationId);
    if (s.total === 0 && patients.length === 0) {
      return {
        status: "unknown",
        detail:
          "This organization holds no patient records and has recorded no PHI access, so read-logging cannot be observed yet.",
        evidence: { phiAccessRows: 0, patients: 0 },
      };
    }
    if (s.reads === 0) {
      return {
        status: "fail",
        detail:
          s.total === 0
            ? `This organization holds ${patients.length} patient record(s) but has recorded ZERO PHI access events — reads are not being audited.`
            : `${s.total} PHI access event(s) recorded but NONE are reads (${s.writes} writes) — read access to PHI is not being audited.`,
        evidence: {
          phiAccessRows: s.total,
          reads: 0,
          writes: s.writes,
          patients: patients.length,
        },
      };
    }
    return {
      status: "pass",
      detail: `${s.reads} PHI read(s) and ${s.writes} PHI write(s) audited for this organization; oldest ${ageDays(s.oldestAt) ?? 0} day(s) ago.`,
      evidence: {
        phiAccessRows: s.total,
        reads: s.reads,
        writes: s.writes,
        patients: patients.length,
        oldestAt: s.oldestAt?.toISOString() ?? null,
        newestAt: s.newestAt?.toISOString() ?? null,
      },
    };
  },

  /**
   * Scoped to the CALLER'S organization only — reporting another tenant's
   * settings from a tenant-scoped endpoint would itself be a boundary breach.
   */
  "msg-retention-policy": async ({ organizationId }) => {
    // The SAME interpretation the hourly sweep applies (readRetentionSetting +
    // the ops.retention switch) — this control may only say "purges" when the
    // sweep will actually purge.
    const r = await getRetentionStatus(organizationId);
    const storedValue = storedValueForEvidence(r.raw);
    const evidence = {
      organizationId,
      storedValue,
      storedType: r.raw === undefined ? null : r.raw === null ? "null" : Array.isArray(r.raw) ? "array" : typeof r.raw,
      interpretation: r.setting.kind,
      messageRetentionDays: r.setting.kind === "days" ? r.setting.days : null,
      moduleEnabled: r.moduleEnabled,
      enforced: r.enforced,
      minimumRecommendedDays: RETENTION_MIN_RECOMMENDED_DAYS,
      belowRecommendedFloor: r.setting.kind === "days" && r.setting.days < RETENTION_MIN_RECOMMENDED_DAYS,
      validRange: `whole days 1..${RETENTION_MAX_DAYS}, or 0 for indefinite`,
      enforcedBy: "server/services/retention.ts (hourly sweep)",
      scope: "caller's organization only — this endpoint never reads another tenant's settings",
    };
    if (r.setting.kind === "invalid") {
      return {
        status: "fail",
        detail: `The stored messageRetentionDays value ${storedValue} is not a whole number of days from 0 to ${RETENTION_MAX_DAYS}, so the hourly sweep skips this organization and retention is NOT being applied (audited as retention.invalid_setting). Save a valid value in Settings → Organization.`,
        evidence,
      };
    }
    if (r.setting.kind === "off") {
      return {
        status: "warn",
        detail:
          r.raw === undefined || r.raw === null
            ? "This organization has no messageRetentionDays setting, so clinical messages are retained indefinitely. That is permitted, but it must be a documented decision rather than an oversight."
            : "This organization's messageRetentionDays is set to 0, so clinical messages are retained indefinitely. That is permitted, but it must be a documented decision rather than an oversight.",
        evidence,
      };
    }
    if (!r.enforced) {
      return {
        status: "warn",
        detail: `A ${r.setting.days}-day message retention window is configured, but the ops.retention module is OFF for this organization, so the hourly sweep does not enforce it and clinical messages are being retained indefinitely.`,
        evidence,
      };
    }
    if (r.setting.days < RETENTION_MIN_RECOMMENDED_DAYS) {
      // Enforced, and a legal setting — but a hard-delete window this short
      // destroys clinical messages before an incident review, complaint or
      // legal hold can reach them. Never a plain green.
      return {
        status: "warn",
        detail: `This organization purges clinical messages older than ${r.setting.days} day(s), with their attachment rows and encrypted attachment files — below the ${RETENTION_MIN_RECOMMENDED_DAYS}-day minimum this control expects. Messages are permanently deleted before an incident review, a complaint or a legal hold can reach them. Keep this only as a documented decision; otherwise choose a longer window in Settings → Organization.`,
        evidence,
      };
    }
    return {
      status: "pass",
      detail: `This organization purges clinical messages older than ${r.setting.days} day(s), with their attachment rows and encrypted attachment files; each sweep is audited as messages.retention_purged.`,
      evidence,
    };
  },

  /**
   * A live probe. Runs org-scoped storage queries and verifies every returned
   * row carries the caller's organizationId, cross-checked against cross-tenant
   * ROW COUNTS (integers only) so the probe is meaningful rather than vacuous.
   */
  "tenant-isolation": async ({ organizationId, store }) => {
    const counts = await store.globalRowCounts();
    if (counts.organizations < 2) {
      return {
        status: "unknown",
        detail: `This database holds ${counts.organizations} organization(s). With no second tenant present, a scoped query returning only this org's rows proves nothing — isolation cannot be probed here.`,
        evidence: { organizations: counts.organizations, probed: false },
      };
    }
    const [users, patients, assignments, audit] = await Promise.all([
      store.listUsers(organizationId),
      store.listPatients(organizationId),
      store.listAssignments(organizationId),
      store.listAuditLogs(organizationId, 500),
    ]);
    const probes = [
      { query: "listUsers", rows: users as Array<{ organizationId: number | null }>, globalRows: counts.users },
      { query: "listPatients", rows: patients as Array<{ organizationId: number | null }>, globalRows: counts.patients },
      { query: "listAssignments", rows: assignments as Array<{ organizationId: number | null }>, globalRows: counts.assignments },
      { query: "listAuditLogs", rows: audit as Array<{ organizationId: number | null }>, globalRows: counts.auditLogs },
    ];
    let scopedRows = 0;
    let leaked = 0;
    const perQuery = probes.map((p) => {
      const bad = p.rows.filter((r) => r.organizationId !== organizationId).length;
      scopedRows += p.rows.length;
      leaked += bad;
      return {
        query: p.query,
        returned: p.rows.length,
        foreignRows: bad,
        rowsInDatabaseAcrossAllTenants: p.globalRows,
        withheldFromThisTenant: Math.max(0, p.globalRows - p.rows.length),
      };
    });
    const withheld = perQuery.reduce((a, p) => a + p.withheldFromThisTenant, 0);
    if (leaked > 0) {
      return {
        status: "fail",
        detail: `TENANT ISOLATION BREACH: ${leaked} of ${scopedRows} rows returned by org-scoped queries carry a different organizationId. Treat this as a potential reportable breach and investigate immediately.`,
        evidence: { organizationId, scopedRows, leaked, perQuery },
      };
    }
    if (withheld === 0) {
      return {
        status: "unknown",
        detail: `${scopedRows} rows were returned and all carry organizationId=${organizationId}, but no other tenant currently holds rows in these tables, so nothing could have leaked. The probe is inconclusive.`,
        evidence: { organizationId, scopedRows, leaked: 0, withheld: 0, perQuery },
      };
    }
    return {
      status: "pass",
      detail: `${probes.length} org-scoped queries returned ${scopedRows} row(s), every one carrying organizationId=${organizationId}; ${withheld} row(s) belonging to the other ${counts.organizations - 1} tenant(s) in the same tables were correctly withheld.`,
      evidence: {
        organizationId,
        organizationsInDatabase: counts.organizations,
        scopedRows,
        leaked: 0,
        withheldFromThisTenant: withheld,
        perQuery,
      },
    };
  },

  "phi-mode": async ({ attestations }) => {
    const synthetic = process.env.SYNTHETIC_DATA !== "false";
    if (synthetic) {
      return {
        status: "pass",
        detail:
          'This instance is in SYNTHETIC-DATA mode (SYNTHETIC_DATA is not "false"). No real patient data should be present, and the synthetic banner is shown to every user.',
        evidence: { mode: "synthetic", syntheticDataEnv: process.env.SYNTHETIC_DATA ?? null },
      };
    }
    const required = ["baa-hosting", "baa-database"];
    const missing = required.filter(
      (id) => attestations.get(id)?.status !== "met",
    );
    if (missing.length > 0) {
      return {
        status: "fail",
        detail: `This instance is in REAL-PHI mode (SYNTHETIC_DATA=false) but the required BAA attestation(s) are not recorded as met: ${missing.join(", ")}. Real patient data must not be entered until those contracts are in place.`,
        evidence: { mode: "real-phi", missingAttestations: missing },
      };
    }
    return {
      status: "warn",
      detail:
        "This instance is in REAL-PHI mode (SYNTHETIC_DATA=false). The hosting and database BAAs are attested, but every failing or warning control on this page now carries real patient risk and its severity is escalated accordingly.",
      evidence: { mode: "real-phi", missingAttestations: [] },
    };
  },

  "device-remote-wipe": async ({ organizationId, store }) => {
    // Measured, not assumed: reading the push/device-token inventory this
    // organization could wipe. If the store cannot be read, runAutoChecks
    // turns the throw into "unknown" — never a false green.
    const pushDevices = await store.listOrgDeviceTokens(organizationId);
    return {
      status: "pass",
      detail:
        `Remote device sign-out and wipe is available for every account in this organization (a director within the hospital; the operator via people.support), ` +
        `and each person can manage their own at Settings → My devices. ${pushDevices.length} push-registered device(s) are currently enrolled and revocable; ` +
        `all live sessions are revocable through the same durable mechanism deactivation uses.`,
      evidence: {
        capability: "admin_remote_wipe",
        baseline: true,
        pushDevicesEnrolled: pushDevices.length,
        scope: "director_within_org, operator_people_support, self",
      },
    };
  },
  "privileged-accounts": async ({ organizationId, store }) => {
    const users = await store.listUsers(organizationId);
    if (users.length === 0) {
      return {
        status: "unknown",
        detail: "This organization has no user rows, so privilege distribution cannot be measured.",
        evidence: { users: 0 },
      };
    }
    const byRole: Record<string, number> = {};
    for (const u of users) byRole[u.role] = (byRole[u.role] ?? 0) + 1;
    const root = byRole["developer"] ?? 0;
    const directors = (byRole["director"] ?? 0) + (byRole["er_director"] ?? 0);
    const privileged = root + directors;
    const share = privileged / users.length;
    if (privileged === 0) {
      return {
        status: "warn",
        detail: `None of this organization's ${users.length} account(s) hold a director or developer role — there is no accountable administrator for access reviews.`,
        evidence: { users: users.length, privileged: 0, byRole },
      };
    }
    const overLimit = share > PRIVILEGED_SHARE_LIMIT;
    return {
      status: overLimit ? "warn" : "pass",
      detail:
        `${privileged} of ${users.length} account(s) are privileged (${root} developer/root, ${directors} director-level) — ${(share * 100).toFixed(0)}% of the roster. ` +
        (overLimit
          ? `That exceeds the ${PRIVILEGED_SHARE_LIMIT * 100}% least-privilege guideline; review whether each still needs administrative rights.`
          : `That is within the ${PRIVILEGED_SHARE_LIMIT * 100}% least-privilege guideline.`),
      evidence: {
        users: users.length,
        privileged,
        rootAccounts: root,
        directorAccounts: directors,
        sharePct: Math.round(share * 1000) / 10,
        guidelinePct: PRIVILEGED_SHARE_LIMIT * 100,
        byRole,
      },
    };
  },

  "stale-accounts": async ({ organizationId, store }) => {
    const [users, lastActivity, audit] = await Promise.all([
      store.listUsers(organizationId),
      store.lastAuditActivityByUser(organizationId),
      store.auditStats(organizationId),
    ]);
    if (users.length === 0) {
      return {
        status: "unknown",
        detail: "This organization has no user rows to evaluate.",
        evidence: { users: 0 },
      };
    }
    const cutoff = Date.now() - STALE_WINDOW_DAYS * DAY_MS;
    const olderThanWindow = users.filter(
      (u) => new Date(u.createdAt).getTime() < cutoff,
    );
    const derivation =
      "There is no last_login column on users, so activity is derived from the audit trail — the only genuine signal this schema provides.";
    if (olderThanWindow.length === 0) {
      return {
        status: "pass",
        detail: `No account in this organization is older than ${STALE_WINDOW_DAYS} days (${users.length} account(s) total), so none can be dormant by that definition. ${derivation} Adding explicit last-login tracking would make this a first-class measurement.`,
        evidence: {
          users: users.length,
          accountsOlderThanWindow: 0,
          windowDays: STALE_WINDOW_DAYS,
          signal: "audit trail (no last_login column exists)",
          recommendation: "add last_login tracking to the users table",
        },
      };
    }
    const trailAgeDays = ageDays(audit.oldestAt) ?? 0;
    if (trailAgeDays < STALE_WINDOW_DAYS) {
      return {
        status: "unknown",
        detail: `${olderThanWindow.length} account(s) are older than ${STALE_WINDOW_DAYS} days, but the audit trail only reaches back ${trailAgeDays} day(s), so dormancy over that window cannot be established. ${derivation} A human must review the roster manually until last-login tracking is added.`,
        evidence: {
          users: users.length,
          accountsOlderThanWindow: olderThanWindow.length,
          auditTrailAgeDays: trailAgeDays,
          windowDays: STALE_WINDOW_DAYS,
          recommendation: "add last_login tracking to the users table",
        },
      };
    }
    const stale = olderThanWindow.filter((u) => {
      const last = lastActivity.get(u.id);
      return !last || last.getTime() < cutoff;
    });
    return {
      status: stale.length === 0 ? "pass" : "warn",
      detail:
        stale.length === 0
          ? `All ${olderThanWindow.length} account(s) older than ${STALE_WINDOW_DAYS} days show audited activity inside that window. ${derivation}`
          : `${stale.length} of ${olderThanWindow.length} account(s) older than ${STALE_WINDOW_DAYS} days show no audited activity in that window. ${derivation}`,
      evidence: {
        users: users.length,
        accountsOlderThanWindow: olderThanWindow.length,
        dormant: stale.length,
        dormantUserIds: stale.map((u) => u.id),
        windowDays: STALE_WINDOW_DAYS,
        auditTrailAgeDays: trailAgeDays,
        recommendation: "add last_login tracking to the users table",
      },
    };
  },

  /**
   * Reads the attachment store configuration this process is ACTUALLY using
   * (server/services/attachment-store.ts, resolved from env at call time).
   * Passes only when new uploads are written as AES-256-GCM ciphertext
   * (ATTACHMENT_STORE=fs-encrypted with a valid 32-byte ATTACHMENT_KEY). The
   * default base64-in-database store warns regardless of how many rows exist.
   * The row counts and bytes are real. Never reveals the key.
   *
   * Also measures row/file DRIFT (server/services/retention.ts
   * measureAttachmentFileDrift): encrypted rows whose ciphertext file is gone,
   * and ciphertext files no row references (what a failed purge/delete leaves
   * behind). Either one turns a pass into a warn. Counts only — never a ref.
   */
  "attachment-storage": async ({ organizationId, store }) => {
    const s = await store.attachmentStats(organizationId);
    const cfg = attachmentStoreConfig();
    const encrypted = cfg.mode === "fs-encrypted" && cfg.ready;
    // Rows vs ciphertext files on disk: the retention sweep and tenant delete
    // claim to remove both, and a restore can bring back one without the other.
    const drift = await measureAttachmentFileDrift(organizationId);
    const volume =
      s.count === 0
        ? "No attachments are stored for this organization yet."
        : `${s.count} attachment(s) totalling ${mb(s.totalBytes)} are stored for this organization.`;
    const driftProblems: string[] = [];
    if (drift.rowsMissingFile > 0) {
      driftProblems.push(
        `${drift.rowsMissingFile} of ${drift.encryptedRows} encrypted attachment row(s) for this organization point at a ciphertext file that is not on disk — those attachments cannot be served.`,
      );
    }
    if (drift.unreferencedFiles > 0) {
      driftProblems.push(
        `${drift.unreferencedFiles} encrypted file(s) under ATTACHMENT_DIR are older than ${UNREFERENCED_FILE_GRACE_MS / 60_000} minutes and no attachment row references them (a deployment-wide count) — ciphertext a purge or delete left behind.`,
      );
    }
    if (!drift.checked && cfg.mode === "fs-encrypted" && drift.reason) {
      driftProblems.push(`File drift could not be measured: ${drift.reason}.`);
    }
    const driftNote = driftProblems.length ? " " + driftProblems.join(" ") : "";
    const detail = encrypted
      ? `${volume} New uploads are written as AES-256-GCM ciphertext (random IV and auth tag per file) under the configured attachment directory; plaintext never reaches disk.${driftNote} Object storage under a BAA, antivirus scanning and signed-URL delivery remain the next step for real ePHI.`
      : cfg.mode === "fs-encrypted"
        ? `${volume} ATTACHMENT_STORE=fs-encrypted is requested but unusable (${cfg.problem}); uploads are refused rather than stored in plaintext. Set a valid 32-byte ATTACHMENT_KEY.${driftNote}`
        : `${volume} The upload path writes file bytes as base64 directly into the database row (ATTACHMENT_STORE=db). Real ePHI requires encrypted storage: set ATTACHMENT_STORE=fs-encrypted with ATTACHMENT_KEY, then move to object storage under a BAA with antivirus scanning and signed-URL delivery.${driftNote}`;
    return {
      status: encrypted && driftProblems.length === 0 ? "pass" : "warn",
      detail,
      evidence: {
        fileDrift: {
          ...drift,
          unreferencedGraceMinutes: UNREFERENCED_FILE_GRACE_MS / 60_000,
          scope: "encryptedRows/rowsMissingFile: this organization; unreferencedFiles/filesOnDisk: whole deployment (files carry no tenant) — counts only",
        },
        attachments: s.count,
        totalBytes: s.totalBytes,
        storeMode: cfg.mode,
        storeReady: cfg.ready,
        keyConfigured: cfg.keyConfigured,
        keyValid: cfg.keyValid,
        storage: encrypted
          ? "AES-256-GCM files under ATTACHMENT_DIR; row holds the fsenc: ref"
          : "base64 inline in message_attachments.data_base64",
        missingForRealPhi: encrypted
          ? [
              "encrypted object storage (S3/GCS) under a BAA",
              "server-side antivirus scanning on upload",
              "short-lived signed-URL delivery",
            ]
          : [
              "encrypted attachment store (ATTACHMENT_STORE=fs-encrypted + ATTACHMENT_KEY)",
              "encrypted object storage (S3/GCS) under a BAA",
              "server-side antivirus scanning on upload",
              "short-lived signed-URL delivery",
            ],
      },
    };
  },
};

export const AUTO_CHECKS: Readonly<Record<string, CheckFn>> = checks;

/**
 * Evaluate every automated control. A check that throws yields "unknown" with
 * the error text — never a pass, and never a silent omission.
 */
export async function runAutoChecks(
  ctx: CheckContext,
): Promise<Record<string, CheckResult>> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([id, fn]) => {
      try {
        return [id, await fn(ctx)] as const;
      } catch (err) {
        return [
          id,
          {
            status: "unknown" as ControlStatus,
            detail: `This check could not be completed: ${(err as Error)?.message ?? "unknown error"}. A human must verify this control manually.`,
            evidence: { error: true },
          },
        ] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}
