import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@shared/schema";

/**
 * DocTurn talks to Postgres through Drizzle. To honor "boots and tests with no
 * secrets", the default driver is in-process PGlite (a full Postgres compiled to
 * WASM). When DATABASE_URL is present we use a real `pg.Pool` instead — same
 * schema, same queries.
 */

export type DbType = ReturnType<typeof drizzlePg<typeof schema>>;

/**
 * Where the rows actually live. Spelled out because "ephemeral" alone was
 * misleading: an on-disk PGlite store DOES survive a restart — it is simply a
 * single-process, unencrypted dev/trial database, not a production one.
 *
 *  - postgres       external Postgres via DATABASE_URL (RDS etc.). Durable,
 *                   multi-instance, encryption-at-rest is the hosting tier's.
 *  - pglite-disk    PGlite data files under `dataDir` (PGLITE_DIR, default
 *                   ./.pglite). Durable across restarts, single process only,
 *                   NOT encrypted by the application — plain files on disk.
 *  - pglite-memory  PGlite with no directory (tests). Gone when the process
 *                   exits.
 */
export type DbStorageKind = "postgres" | "pglite-disk" | "pglite-memory";

export interface DbHandle {
  db: DbType;
  /** Whether we are running on in-process PGlite (true) or a real Postgres pool. */
  ephemeral: boolean;
  /** Precise description of the store (see DbStorageKind). */
  storage: DbStorageKind;
  /** PGlite data directory when storage === "pglite-disk". Never sent to clients. */
  dataDir?: string;
  /** Rows survive a process restart (postgres and pglite-disk). */
  durable: boolean;
  /** The pg.Pool behind a real Postgres handle (shared with the session store). */
  pool?: pg.Pool;
  /** Apply the schema (idempotent SCHEMA_SQL), for PGlite and Postgres alike. */
  ensureSchema: () => Promise<void>;
  close: () => Promise<void>;
}

let handle: DbHandle | null = null;

export function getDb(): DbType {
  return getHandle().db;
}

export function getHandle(): DbHandle {
  if (!handle) {
    handle = createDb({
      pgliteDir: process.env.DATABASE_URL
        ? undefined
        : (process.env.PGLITE_DIR ?? "./.pglite"),
    });
  }
  return handle;
}

/** Drop the cached handle so the next getHandle() rebuilds it (used in recovery). */
export function resetHandle(): void {
  handle = null;
}

/**
 * Point the global handle at a specific database. Used by tests so getDb() (e.g.
 * the health endpoint) hits the isolated in-memory test DB instead of the shared
 * on-disk ./.pglite, which parallel test workers would otherwise contend on.
 */
export function setHandle(h: DbHandle): void {
  handle = h;
}

let dbRecovery: { at: string; keptAt: string | null } | null = null;
/**
 * Set when this process found its on-disk trial database damaged at start-up
 * and replaced it (finding 141). The console and /api/health say so for the
 * life of the process — it is never silent.
 */
export function lastDbRecovery(): { at: string; keptAt: string | null } | null {
  return dbRecovery;
}

/** Thrown at start-up when the database cannot be opened and must not be replaced. */
export class DatabaseUnusableError extends Error {}

/**
 * Open the database and apply the schema, recovering a damaged on-disk PGlite
 * store on a SYNTHETIC (demo / trial) instance only. A hard kill of the dev
 * server can leave ./.pglite in a state where PGlite's WASM aborts on init
 * ("_pg_initdb"). Recovery MOVES the damaged directory aside to
 * `<dir>.damaged-<timestamp>` (never deletes it), logs the kept path at error
 * level, and records the event for /api/health and the console; the caller
 * reseeds the demo. On a real-patient instance (SYNTHETIC_DATA=false) nothing
 * is ever replaced: start-up stops with a plain explanation. Real Postgres
 * (DATABASE_URL) is never touched.
 */
export async function initDbWithRecovery(): Promise<{ handle: DbHandle; recovered: boolean }> {
  const dir = process.env.DATABASE_URL ? undefined : (process.env.PGLITE_DIR ?? "./.pglite");

  // Force Drizzle to resolve every schema-defined column on the core tables. A
  // store created by an older schema (data present, columns missing) opens fine
  // but throws "column ... does not exist" on these selects — which previously
  // surfaced as a 500 on login. Running it here lets recovery catch schema drift
  // the same way it catches a corrupt/uninitialized store. Uses a dummy org id
  // so it works even on an empty database.
  async function probeSchema(h: DbHandle): Promise<void> {
    const { DatabaseStorage } = await import("./storage.js");
    const s = new DatabaseStorage(h.db);
    await s.listOrganizations();
    await s.listUsers(0);
    await s.listHospitalists(0);
    await s.listPatients(0);
    await s.listAssignments(0);
    await s.listDepartments(0);
    await s.listBeds(0);
    await s.listEquipment(0);
  }

  try {
    const h = getHandle();
    await h.ensureSchema();
    await probeSchema(h);
    return { handle: h, recovered: false };
  } catch (err) {
    if (!dir) throw err; // real Postgres — don't touch the user's data
    try { await handle?.close(); } catch { /* the corrupt handle may throw on close */ }
    resetHandle();
    if (process.env.SYNTHETIC_DATA === "false") {
      throw new DatabaseUnusableError(
        `The database in ${dir} could not be opened (it may be damaged, or from a different version). ` +
          "This is a real-patient instance, so it was left exactly as it is and the server did not start. " +
          "Restore it from a backup, or move it aside yourself, then start again.",
      );
    }
    const { rename, stat } = await import("node:fs/promises");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let keptAt: string | null = `${dir}.damaged-${stamp}`;
    try {
      await stat(dir);
      await rename(dir, keptAt);
    } catch {
      keptAt = null; // nothing on disk to keep (or it could not be moved)
    }
    dbRecovery = { at: new Date().toISOString(), keptAt };
    console.error(
      "[db] ============================================================\n" +
        `[db] THE DEMO DATABASE IN ${dir} COULD NOT BE OPENED AND HAS BEEN REPLACED.\n` +
        (keptAt ? `[db] The damaged copy was kept at ${keptAt} — nothing was deleted.\n` : "") +
        "[db] A fresh demo database is being created; earlier messages and patients are not in it.\n" +
        "[db] ============================================================",
      (err as Error)?.message ?? err,
    );
    const h = getHandle();
    await h.ensureSchema();
    return { handle: h, recovered: true };
  }
}

export interface CreateDbOptions {
  databaseUrl?: string;
  /** PGlite data directory. Omit for an in-memory database (tests). */
  pgliteDir?: string;
}

/**
 * Session-level advisory lock key for the boot sequence (schema + first-boot
 * seed) on a real Postgres. N instances starting at the same moment take it
 * in turn: `CREATE TABLE IF NOT EXISTS` is NOT atomic across sessions (two
 * parallel runs on an empty database fail with "duplicate key value violates
 * unique constraint pg_type_typname_nsp_index"), and two first-boot seeds
 * would both try to insert the demo org. 0x444f4354 spells "DOCT".
 */
export const BOOT_LOCK_KEY = 0x444f4354;

/**
 * Run `fn` while holding the boot advisory lock (Postgres only; PGlite is a
 * single process, so `fn` simply runs). The lock lives on one dedicated
 * connection for exactly the duration of `fn` and is released even if `fn`
 * throws. Re-entrant across calls, not within one (do not nest).
 */
export async function withBootLock<T>(h: Pick<DbHandle, "pool">, fn: () => Promise<T>): Promise<T> {
  if (!h.pool) return fn();
  const client = await h.pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [BOOT_LOCK_KEY]);
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [BOOT_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

export function createDb(opts: CreateDbOptions = {}): DbHandle {
  const databaseUrl = opts.databaseUrl ?? process.env.DATABASE_URL;
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    const db = drizzlePg(pool, { schema }) as unknown as DbType;
    return {
      db,
      ephemeral: false,
      storage: "postgres",
      durable: true,
      pool,
      ensureSchema: async () => {
        // A fresh cloud Postgres (e.g. a new Render database) starts with zero
        // tables. Apply the SAME idempotent DDL we use for PGlite so the app
        // self-provisions on first boot instead of crashing on an empty schema.
        // SCHEMA_SQL is standard Postgres (CREATE TABLE IF NOT EXISTS + additive
        // ALTER … ADD COLUMN IF NOT EXISTS), so re-running it every start is a
        // no-op once provisioned.
        // Under the boot lock, so N instances starting together apply it one
        // after another instead of racing (tests/pg-boot.test.ts).
        await withBootLock({ pool }, async () => {
          await pool.query(SCHEMA_SQL);
        });
      },
      close: async () => {
        await pool.end();
      },
    };
  }

  // PGlite: on-disk directory for the app (so `seed` and `dev` share state and
  // data persists across restarts), in-memory for tests (isolation).
  const client = opts.pgliteDir ? new PGlite(opts.pgliteDir) : new PGlite();
  const db = drizzlePglite(client, { schema }) as unknown as DbType;
  return {
    db,
    ephemeral: true,
    storage: opts.pgliteDir ? "pglite-disk" : "pglite-memory",
    ...(opts.pgliteDir ? { dataDir: opts.pgliteDir } : {}),
    durable: Boolean(opts.pgliteDir),
    ensureSchema: async () => {
      await pushSchema(client);
    },
    close: async () => {
      await client.close();
    },
  };
}

/**
 * Build a fresh, isolated in-memory database handle. Used by tests so each suite
 * gets its own Postgres with the schema applied.
 */
export async function createTestDb(): Promise<DbHandle> {
  const h = createDb({ databaseUrl: "" });
  await h.ensureSchema();
  return h;
}

/**
 * Apply the schema to a PGlite instance. We generate DDL directly from the
 * Drizzle table definitions' shapes so dev/test never need a migration file.
 */
async function pushSchema(client: PGlite): Promise<void> {
  await client.exec(SCHEMA_SQL);
}

/**
 * Hand-maintained DDL mirroring shared/schema.ts. Kept in lockstep with the
 * Drizzle tables. This is the ONE way the schema is applied, for PGlite and
 * Postgres alike (there is no separate push/migrate command).
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS organizations (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  city TEXT,
  state TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/New_York',
  assignment_timeout_min INTEGER NOT NULL DEFAULT 10,
  round_robin_shift_types JSONB NOT NULL DEFAULT '["day","night"]'::jsonb,
  rotation_mode TEXT NOT NULL DEFAULT 'lowest_census',
  rotation_index INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMP;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS suspended_reason TEXT;
-- Scheduled deletion with a grace period (owner's console, Danger zone).
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_scheduled_at TIMESTAMP;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_due_at TIMESTAMP;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS deletion_requested_by INTEGER;

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  display_name TEXT NOT NULL,
  credential TEXT,
  phone TEXT,
  two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  disabled_at TIMESTAMP,
  password_changed_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_org_username_uniq ON users(organization_id, username);
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMP;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP;
-- "Sign out everywhere" (E2): every session issued before this stops resolving.
ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMP;
-- Operator roles (shared/operator-roles.ts). Every operator that existed
-- before roles keeps the power it had: Owner. Accounts created since always
-- carry a role, so this only ever touches those older rows.
ALTER TABLE users ADD COLUMN IF NOT EXISTS operator_role TEXT;
UPDATE users SET operator_role = 'owner' WHERE role = 'developer' AND operator_role IS NULL;

CREATE TABLE IF NOT EXISTS hospitalists (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  specialty TEXT NOT NULL DEFAULT 'General',
  current_patient_count INTEGER NOT NULL DEFAULT 0,
  patient_cap INTEGER NOT NULL DEFAULT 12,
  rotation_order INTEGER NOT NULL DEFAULT 0,
  working BOOLEAN NOT NULL DEFAULT FALSE,
  shift_type TEXT NOT NULL DEFAULT 'day'
);
-- Director's "Rotation / Off" switch (A.CON-SHO-29); additive, existing rows stay in rotation.
ALTER TABLE hospitalists ADD COLUMN IF NOT EXISTS in_rotation BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE hospitalists ADD COLUMN IF NOT EXISTS consultant_only BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS patients (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  initials TEXT NOT NULL,
  room_number TEXT,
  issue_summary TEXT NOT NULL DEFAULT '',
  specialty TEXT,
  department TEXT,
  acuity INTEGER,
  status TEXT NOT NULL DEFAULT 'waiting',
  er_doctor_id INTEGER REFERENCES users(id),
  assigned_hospitalist_id INTEGER REFERENCES hospitalists(id),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
ALTER TABLE patients ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS date_of_birth TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS mrn TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE patients ADD COLUMN IF NOT EXISTS bed_unit TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS bed_ready_at TIMESTAMP;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS bed_ready_by INTEGER;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMP;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS discharged_at TIMESTAMP;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS consult_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS request_key TEXT;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS no_room_at TIMESTAMP;
CREATE UNIQUE INDEX IF NOT EXISTS patients_org_request_key_uniq ON patients(organization_id, request_key) WHERE request_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS patients_org_mrn_idx ON patients(organization_id, mrn);
-- EHR identifier (MRN/CSN) for "Open in EHR" deep links; additive + nullable.
ALTER TABLE patients ADD COLUMN IF NOT EXISTS ehr_id TEXT;

CREATE TABLE IF NOT EXISTS assignments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  hospitalist_id INTEGER NOT NULL REFERENCES hospitalists(id),
  er_doctor_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending',
  via TEXT NOT NULL DEFAULT 'round_robin',
  accepted_by_user_id INTEGER REFERENCES users(id),
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMP
);
-- When a request was accepted (kept through discharge / moves), why it ended
-- when not by the doctor's own answer, and its database-held alert chase.
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP;
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS end_reason TEXT;
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS repush_due_at TIMESTAMP;
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS sms_due_at TIMESTAMP;
UPDATE assignments SET accepted_at = resolved_at WHERE accepted_at IS NULL AND status = 'accepted' AND resolved_at IS NOT NULL;

-- Admissions ledger (shared/schema.ts admissionEvents): one PHI-free row per
-- patient's FIRST routing, kept when purges delete the patient, so the
-- admissions counter does not drop (A.CON schedule #6). The INSERT backfills
-- patients routed before the ledger existed; idempotent (first routing wins).
CREATE TABLE IF NOT EXISTS admission_events (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  patient_id INTEGER NOT NULL,
  via TEXT NOT NULL,
  first_routed_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS admission_events_patient_uniq ON admission_events(patient_id);
CREATE INDEX IF NOT EXISTS admission_events_org_routed_idx ON admission_events(organization_id, first_routed_at);
INSERT INTO admission_events (organization_id, patient_id, via, first_routed_at)
  SELECT DISTINCT ON (patient_id) organization_id, patient_id, via, created_at
  FROM assignments ORDER BY patient_id, created_at ASC, id ASC
  ON CONFLICT (patient_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS conversations (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  type TEXT NOT NULL DEFAULT 'direct',
  name TEXT,
  participant_ids JSONB NOT NULL,
  patient_id INTEGER REFERENCES patients(id),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS patient_id INTEGER REFERENCES patients(id);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS created_by_user_id INTEGER;

CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  sender_id INTEGER NOT NULL REFERENCES users(id),
  content TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'routine',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMP
);
-- Additive columns for stores created before these fields existed (no-op on new).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'routine';
-- Forwarding provenance ({messageId, senderId, senderName, conversationId, sentAt}); NULL = original.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS forwarded_from JSONB;
-- Send idempotency (finding 138): the device's own id for a message; a Retry
-- with the same id returns the stored copy. NULLs never collide.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS client_message_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_id_uniq ON messages(organization_id, sender_id, client_message_id);
-- Thread pages are keyset-paginated by id within a conversation (A.CON-SHO-65).
CREATE INDEX IF NOT EXISTS messages_conversation_id_idx ON messages(conversation_id, id);

-- Composer templates: owner_user_id NULL = org-wide, else personal.
CREATE TABLE IF NOT EXISTS message_templates (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  owner_user_id INTEGER REFERENCES users(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'routine',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS message_delivery_status (
  id SERIAL PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  delivered_at TIMESTAMP,
  read_at TIMESTAMP,
  acknowledged_at TIMESTAMP,
  realerted_at TIMESTAMP,
  escalated_at TIMESTAMP
);
ALTER TABLE message_delivery_status ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP;
ALTER TABLE message_delivery_status ADD COLUMN IF NOT EXISTS realerted_at TIMESTAMP;
ALTER TABLE message_delivery_status ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMP;
ALTER TABLE message_delivery_status ADD COLUMN IF NOT EXISTS escalated_to_user_id INTEGER;
CREATE INDEX IF NOT EXISTS message_delivery_status_message_idx ON message_delivery_status(message_id);

-- Message attachments (images + files). SYNTHETIC-DATA PILOT ONLY: the bytes are
-- stored inline as base64 in the row. Production PHI requires encrypted object
-- storage (S3/GCS with a BAA), server-side AV scanning, and a signed-URL fetch
-- path — DO NOT ship this inline-base64 store for real patient data.
CREATE TABLE IF NOT EXISTS message_attachments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  message_id INTEGER REFERENCES messages(id),
  uploader_id INTEGER NOT NULL REFERENCES users(id),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  data_base64 TEXT NOT NULL,
  duration_ms INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
ALTER TABLE message_attachments ADD COLUMN IF NOT EXISTS duration_ms INTEGER;

CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id INTEGER,
  details JSONB,
  risk_level TEXT NOT NULL DEFAULT 'low',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS phi_access_logs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  user_id INTEGER REFERENCES users(id),
  resource TEXT NOT NULL,
  resource_id INTEGER,
  patient_id INTEGER,
  method TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
-- WHICH record was read (accounting of disclosures / breach scoping). Additive
-- and nullable so stores written before these columns existed keep their rows.
ALTER TABLE phi_access_logs ADD COLUMN IF NOT EXISTS resource_id INTEGER;
ALTER TABLE phi_access_logs ADD COLUMN IF NOT EXISTS patient_id INTEGER;
-- The real operator behind an impersonated / managed-org session (NULL for an
-- ordinary session; no FK so it outlives the operator account).
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS impersonator_user_id INTEGER;
ALTER TABLE phi_access_logs ADD COLUMN IF NOT EXISTS impersonator_user_id INTEGER;
-- Read-only view-as: the person whose screens the operator was viewing.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS subject_user_id INTEGER;
ALTER TABLE phi_access_logs ADD COLUMN IF NOT EXISTS subject_user_id INTEGER;

-- Six-year compliance archive: audit / PHI-access / security rows copied out of
-- a tenant before it is deleted, denormalized and WITHOUT foreign keys so they
-- survive the cascade. Ids + actions only, never clinical content.
CREATE TABLE IF NOT EXISTS retained_compliance_records (
  id SERIAL PRIMARY KEY,
  source_table TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  organization_id INTEGER,
  organization_code TEXT,
  organization_name TEXT,
  user_id INTEGER,
  user_username TEXT,
  user_display_name TEXT,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id INTEGER,
  patient_id INTEGER,
  method TEXT,
  ip TEXT,
  details JSONB,
  risk_level TEXT NOT NULL DEFAULT 'low',
  occurred_at TIMESTAMP NOT NULL,
  archived_at TIMESTAMP NOT NULL DEFAULT NOW(),
  archived_reason TEXT NOT NULL DEFAULT 'organization_deleted'
);
CREATE INDEX IF NOT EXISTS retained_compliance_org_idx ON retained_compliance_records(organization_id);

CREATE TABLE IF NOT EXISTS security_incidents (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  user_id INTEGER REFERENCES users(id),
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium',
  description TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS org_settings (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  key TEXT NOT NULL,
  value JSONB,
  type TEXT,
  updated_by INTEGER REFERENCES users(id),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS org_settings_org_key_uniq ON org_settings(organization_id, key);

-- A hospital's own credentials for an organization-scope integration (Amion,
-- Epic). Secrets are ONE AES-256-GCM ciphertext (key: INTEGRATION_KEY env);
-- summary = non-secret display fields only. updated_by has no FK on purpose
-- (never blocks a user/tenant delete). Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS org_integration_credentials (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  integration_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  summary JSONB,
  updated_by INTEGER,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS org_integration_credentials_org_integration_uniq
  ON org_integration_credentials(organization_id, integration_id);

CREATE TABLE IF NOT EXISTS user_preferences (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  key TEXT NOT NULL,
  value JSONB
);
CREATE UNIQUE INDEX IF NOT EXISTS user_prefs_user_key_uniq ON user_preferences(user_id, key);

CREATE TABLE IF NOT EXISTS feature_flags (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  flag TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  variant TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS feature_flags_org_flag_uniq ON feature_flags(organization_id, flag);

CREATE TABLE IF NOT EXISTS suggestions (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  scope TEXT NOT NULL DEFAULT 'org',
  key TEXT NOT NULL,
  proposed_value JSONB,
  evidence TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mfa_credentials (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  secret TEXT NOT NULL,
  activated BOOLEAN NOT NULL DEFAULT FALSE,
  pending_secret TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
ALTER TABLE mfa_credentials ADD COLUMN IF NOT EXISTS pending_secret TEXT;

CREATE TABLE IF NOT EXISTS mfa_backup_codes (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL,
  used_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS care_team_members (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  member_user_id INTEGER NOT NULL REFERENCES users(id),
  on_call BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS care_team_owner_member_uniq ON care_team_members(owner_user_id, member_user_id);

CREATE TABLE IF NOT EXISTS patient_consults (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  patient_id INTEGER NOT NULL REFERENCES patients(id),
  specialty TEXT NOT NULL,
  consultant_user_id INTEGER REFERENCES users(id),
  consultant_name TEXT,
  status TEXT NOT NULL DEFAULT 'requested',
  responded_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
-- Consult lifecycle (requester, delivery, urgency, the unanswered chase).
-- A consult with no account behind it was never alerted to anyone (an
-- invariant the routes keep; this also marks rows from before the column).
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS delivery TEXT NOT NULL DEFAULT 'alerted';
UPDATE patient_consults SET delivery = 'not_alerted' WHERE consultant_user_id IS NULL AND delivery = 'alerted';
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS requested_by_user_id INTEGER REFERENCES users(id);
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS service_id TEXT;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS urgency TEXT NOT NULL DEFAULT 'routine';
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS callback_number TEXT;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS decline_reason TEXT;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS cover_for_user_id INTEGER REFERENCES users(id);
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS fanout BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS realert_at TIMESTAMP;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS escalate_at TIMESTAMP;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS realerted_at TIMESTAMP;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMP;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS closed_reason TEXT;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS closed_by_user_id INTEGER REFERENCES users(id);
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS requester_notice TEXT;
-- One send of a consult request, made once: a resend finds these rows.
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS request_key TEXT;
ALTER TABLE patient_consults ADD COLUMN IF NOT EXISTS request_seq INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS patient_consults_request_key_uniq ON patient_consults(organization_id, request_key, request_seq) WHERE request_key IS NOT NULL;

-- Critical lab / radiology results (services/critical-results.ts). The value
-- and note are PHI: read only through the audited detail endpoint, never in an
-- alert. The realert/escalate columns drive the durable guaranteed-ack chase.
CREATE TABLE IF NOT EXISTS critical_results (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  patient_id INTEGER REFERENCES patients(id),
  mrn TEXT,
  initials TEXT,
  modality TEXT NOT NULL,
  criticality TEXT NOT NULL DEFAULT 'critical',
  test_name TEXT NOT NULL,
  test_code TEXT,
  abnormal_flag TEXT,
  value TEXT,
  unit TEXT,
  reference_range TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  responsible_user_id INTEGER REFERENCES users(id),
  routing TEXT NOT NULL DEFAULT 'none',
  cover_for_user_id INTEGER REFERENCES users(id),
  acknowledged_by_user_id INTEGER REFERENCES users(id),
  acknowledged_at TIMESTAMP,
  realert_at TIMESTAMP,
  escalate_at TIMESTAMP,
  realerted_at TIMESTAMP,
  escalated_at TIMESTAMP,
  escalated_to_user_id INTEGER REFERENCES users(id),
  source TEXT NOT NULL DEFAULT 'simulated',
  control_id TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS critical_results_control_id_uniq ON critical_results(organization_id, control_id) WHERE control_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS critical_results_due_idx ON critical_results(status) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS pending_registrations (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  requested_role TEXT NOT NULL DEFAULT 'hospitalist',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
-- At most ONE pending request per (org, username): /api/register answers 409
-- request_pending on a re-submission and this index closes the race between
-- concurrent submissions. Databases written before the index existed may hold
-- duplicates; keep the newest pending row (it carries the credential the
-- requester typed most recently) and retire the older ones first, so the
-- CREATE UNIQUE INDEX below can never fail the boot.
UPDATE pending_registrations p SET status = 'rejected'
  WHERE p.status = 'pending'
    AND EXISTS (
      SELECT 1 FROM pending_registrations q
       WHERE q.organization_id = p.organization_id
         AND q.username = p.username
         AND q.status = 'pending'
         AND q.id > p.id
    );
CREATE UNIQUE INDEX IF NOT EXISTS pending_registrations_org_username_pending_uniq
  ON pending_registrations(organization_id, username) WHERE status = 'pending';

-- Usernames are case- and surrounding-whitespace-insensitive (A.CON-SHO-12/57,
-- server/usernames.ts): stored trimmed, unique per (org, lower(username)).
-- A database written before that rule may hold variants of one name in one
-- org ("chen" + "Chen", "lopez" + "lopez "), every one of them able to sign
-- in. Repair before the index is built: the OLDEST account keeps the name;
-- every later variant is deactivated (its sessions stop resolving at once)
-- and renamed out of the way ("Chen~variant-30"), with a medium-risk audit
-- row naming it, so an administrator can review, reset or remove it. Then
-- surrounding whitespace is stripped from every stored name. Idempotent.
WITH ranked AS (
  SELECT id, row_number() OVER (
           PARTITION BY organization_id,
                        lower(regexp_replace(username, '^[[:space:]]+|[[:space:]]+$', '', 'g'))
           ORDER BY id) AS rn
    FROM users
), blocked AS (
  UPDATE users u
     SET disabled_at = COALESCE(u.disabled_at, NOW()),
         username = regexp_replace(u.username, '^[[:space:]]+|[[:space:]]+$', '', 'g') || '~variant-' || u.id
    FROM ranked r
   WHERE r.id = u.id AND r.rn > 1
  RETURNING u.id, u.organization_id, u.username
)
INSERT INTO audit_logs (organization_id, user_id, action, resource_type, resource_id, details, risk_level)
SELECT organization_id, NULL, 'user.username_variant_blocked', 'user', id,
       jsonb_build_object('renamedTo', username, 'reason', 'case_or_whitespace_variant_of_an_older_account'),
       'medium'
  FROM blocked;
UPDATE users SET username = regexp_replace(username, '^[[:space:]]+|[[:space:]]+$', '', 'g')
 WHERE username ~ '^[[:space:]]|[[:space:]]$';
CREATE UNIQUE INDEX IF NOT EXISTS users_org_username_ci_uniq ON users(organization_id, lower(username));
-- The same rule for the approval queue: one PENDING request per normalised
-- name (the newest wins, as above), stored trimmed.
UPDATE pending_registrations p SET status = 'rejected'
  WHERE p.status = 'pending'
    AND EXISTS (
      SELECT 1 FROM pending_registrations q
       WHERE q.organization_id = p.organization_id
         AND lower(btrim(q.username)) = lower(btrim(p.username))
         AND q.status = 'pending'
         AND q.id > p.id
    );
UPDATE pending_registrations SET username = btrim(username)
 WHERE status = 'pending' AND username <> btrim(username);
CREATE UNIQUE INDEX IF NOT EXISTS pending_registrations_org_username_ci_pending_uniq
  ON pending_registrations(organization_id, lower(username)) WHERE status = 'pending';

-- Requests naming an unknown org code or the platform org: dropped, but
-- answered like a real org's (201, then 409 on a re-submission) so POST
-- /api/register is not an org-code oracle. Only an opaque SHA-256 key of
-- (upper(org code), username) is stored — no code, name or credential.
CREATE TABLE IF NOT EXISTS unrouted_registrations (
  id SERIAL PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS landing_page_settings (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  hero_title TEXT NOT NULL DEFAULT 'DocTurn',
  hero_subtitle TEXT NOT NULL DEFAULT '',
  body JSONB,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS contact_page_settings (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  body JSONB,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS departments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  bed_capacity INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS beds (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  department_id INTEGER REFERENCES departments(id),
  label TEXT NOT NULL,
  occupied BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS equipment (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'available'
);

CREATE TABLE IF NOT EXISTS emergency_broadcasts (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  sender_id INTEGER NOT NULL REFERENCES users(id),
  message TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'urgent',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- A.CON comms-account #10: who a broadcast was addressed to (NULL = everyone)
-- and the recipient set frozen at send time.
ALTER TABLE emergency_broadcasts ADD COLUMN IF NOT EXISTS audience JSONB;
ALTER TABLE emergency_broadcasts ADD COLUMN IF NOT EXISTS recipient_ids JSONB;

CREATE TABLE IF NOT EXISTS broadcast_acknowledgments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  broadcast_id INTEGER NOT NULL REFERENCES emergency_broadcasts(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  acknowledged_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_tokens (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  token TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'ios',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS device_tokens_token_uniq ON device_tokens(token);
-- Alert reachability (findings 55 / 88): last registration, last push that went
-- through, last push the push service refused.
ALTER TABLE device_tokens ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP;
ALTER TABLE device_tokens ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMP;
ALTER TABLE device_tokens ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS sms_history (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  user_id INTEGER REFERENCES users(id),
  to_phone TEXT NOT NULL,
  body TEXT NOT NULL,
  carrier TEXT NOT NULL DEFAULT 'console',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Continuous compliance monitor: an org's attestation for ONE manual control.
-- Automated controls are recomputed from live state on every read and are never
-- persisted here (a stored "pass" could go stale and mislead an auditor).
CREATE TABLE IF NOT EXISTS compliance_attestations (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  control_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_met',
  owner TEXT,
  note TEXT,
  evidence_url TEXT,
  attested_at TIMESTAMP,
  review_due TIMESTAMP,
  updated_by INTEGER REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS compliance_attestations_org_control_uniq ON compliance_attestations(organization_id, control_id);

-- PerfectServe-parity tables (docs/PERFECTSERVE_PARITY_BLUEPRINT.md). Every
-- one is per-org + per-user and cascaded by the tenant delete. Mirrors
-- shared/schema.ts.
-- Directory favorites: a person (target_id = user id as text) or an on-call
-- role (target_id = the role key). No FK on target_id (a role is not a row).
CREATE TABLE IF NOT EXISTS directory_favorites (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS directory_favorites_uniq
  ON directory_favorites(organization_id, user_id, target_kind, target_id);

-- Per-user Done state: done while the thread's newest live message id is
-- <= through_message_id (NULL: it had none when marked).
CREATE TABLE IF NOT EXISTS conversation_done (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  done_at TIMESTAMP NOT NULL DEFAULT NOW(),
  through_message_id INTEGER
);
ALTER TABLE conversation_done ADD COLUMN IF NOT EXISTS through_message_id INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS conversation_done_user_convo_uniq
  ON conversation_done(user_id, conversation_id);

-- Unread-message reminder opt-in (off by default) + the sweep's last send.
CREATE TABLE IF NOT EXISTS user_reminder_prefs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  interval_min INTEGER NOT NULL DEFAULT 10,
  last_reminded_at TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_reminder_prefs_user_uniq ON user_reminder_prefs(user_id);

-- In-app alert sound per priority (NULL = built-in default tone).
CREATE TABLE IF NOT EXISTS user_sound_prefs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  stat_sound TEXT,
  urgent_sound TEXT,
  routine_sound TEXT,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_sound_prefs_user_uniq ON user_sound_prefs(user_id);

-- PIN unlock: scrypt hash + per-session failure state (failed_session is a
-- hash of the session id, never the id).
CREATE TABLE IF NOT EXISTS user_pins (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  pin_hash TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_pins_user_uniq ON user_pins(user_id);
-- Wrong-PIN counter per (user, session hash) — see shared/schema.ts.
CREATE TABLE IF NOT EXISTS pin_unlock_failures (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  session_hash TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  disabled_at TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS pin_unlock_failures_session_uniq ON pin_unlock_failures(user_id, session_hash);

-- Enterprise readiness (docs/ENTERPRISE_READINESS.md). Mirrors shared/schema.ts.
-- updated_by / created_by carry no FK on purpose (never block a delete).

-- Background-job leases: one row per job; a tick runs only after
-- UPDATE … WHERE lease_until <= NOW() claims the row (E1 multi-instance).
CREATE TABLE IF NOT EXISTS job_leases (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  lease_until TIMESTAMP NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
-- Job outcomes for the owner's "Needs attention" (server/services/job-health.ts).
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMP;
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMP;
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS failures_since_success INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS total_failures INTEGER NOT NULL DEFAULT 0;

-- Per-org OIDC SSO connection: secrets as one AES-256-GCM ciphertext under
-- INTEGRATION_KEY; issuer / client_id / role_mapping are non-secret.
CREATE TABLE IF NOT EXISTS sso_connections (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  role_mapping JSONB,
  sso_required BOOLEAN NOT NULL DEFAULT FALSE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS sso_connections_org_uniq ON sso_connections(organization_id);

-- Per-org SCIM bearer tokens (SHA-256 of the token only; revoked rows stay).
CREATE TABLE IF NOT EXISTS scim_tokens (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  token_hash TEXT NOT NULL,
  label TEXT NOT NULL,
  created_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMP,
  revoked_at TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS scim_tokens_hash_uniq ON scim_tokens(token_hash);
CREATE INDEX IF NOT EXISTS scim_tokens_org_idx ON scim_tokens(organization_id);

-- Password reuse history (org password policy): old scrypt hashes only.
CREATE TABLE IF NOT EXISTS password_history (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS password_history_user_idx ON password_history(user_id, id);

-- Live cookie sessions of one user (E2 session policy): a SHA-256 of the
-- session id only. Drives max-concurrent eviction and the absolute lifetime.
CREATE TABLE IF NOT EXISTS user_sessions (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  sid_hash TEXT NOT NULL,
  issued_at TIMESTAMP NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMP,
  revoked_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_sid_uniq ON user_sessions(sid_hash);
CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON user_sessions(user_id);
-- The browser/app a session was opened from, for the "My devices" label. Kept
-- server-side only; never returned raw to a client (a coarse label is derived).
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_agent TEXT;

-- Per-org session policy (NULL = platform default).
CREATE TABLE IF NOT EXISTS org_session_policy (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  idle_minutes INTEGER,
  max_concurrent INTEGER,
  absolute_hours INTEGER,
  updated_by INTEGER,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS org_session_policy_org_uniq ON org_session_policy(organization_id);

-- Per-user display preset over the org's branding (module platform.userThemes).
CREATE TABLE IF NOT EXISTS user_theme_prefs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  preset TEXT,
  text_size TEXT,
  follow_device BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_theme_prefs_user_uniq ON user_theme_prefs(user_id);

-- Billing (docs/BILLING.md) — one day's billable-seat count per organization.
-- snapshot_date is the calendar day in the ORG's own timezone; an invoice line
-- cites these dates. No PHI: a count and a role breakdown.
CREATE TABLE IF NOT EXISTS seat_snapshots (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  snapshot_date TEXT NOT NULL,
  seat_count INTEGER NOT NULL,
  breakdown JSONB NOT NULL,
  timezone TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS seat_snapshots_org_date_uniq ON seat_snapshots(organization_id, snapshot_date);
CREATE INDEX IF NOT EXISTS seat_snapshots_org_idx ON seat_snapshots(organization_id);

-- A plan the operator sells: the module ids it GRANTS and a per-seat price in
-- integer cents. Nothing is seeded.
CREATE TABLE IF NOT EXISTS billing_plans (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  module_ids JSONB NOT NULL,
  per_seat_price_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  created_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  archived_at TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_plans_code_uniq ON billing_plans(code);
ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS show_on_website BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE billing_plans ADD COLUMN IF NOT EXISTS role_prices JSONB;

-- Order requests from the public website (/home). Business contacts only.
-- Invitations to the demo: only a hash of each link's token. Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS demo_invites (
  id SERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL,
  label TEXT NOT NULL,
  created_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMP NOT NULL,
  revoked_at TIMESTAMP,
  first_used_at TIMESTAMP,
  last_seen_at TIMESTAMP,
  visits INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS demo_invites_token_uniq ON demo_invites(token_hash);

-- Who each server holds a live socket for. Ids only, no FKs. Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS user_presence (
  instance_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  organization_id INTEGER NOT NULL,
  seen_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_presence_instance_user_uniq ON user_presence(instance_id, user_id);
CREATE INDEX IF NOT EXISTS user_presence_org_idx ON user_presence(organization_id, seen_at);

-- Outcome of each admission request, kept after the patient is removed. Ids and times only.
CREATE TABLE IF NOT EXISTS assignment_facts (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL,
  assignment_id INTEGER NOT NULL,
  hospitalist_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  via TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL,
  resolved_at TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS assignment_facts_org_assignment_uniq ON assignment_facts(organization_id, assignment_id);
ALTER TABLE assignment_facts ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP;
ALTER TABLE assignment_facts ADD COLUMN IF NOT EXISTS end_reason TEXT;
CREATE INDEX IF NOT EXISTS assignment_facts_org_created_idx ON assignment_facts(organization_id, created_at);

-- Hand-off notes: clinical free text, removed with the patient. Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS patient_handoffs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  patient_id INTEGER NOT NULL,
  from_user_id INTEGER NOT NULL,
  to_user_id INTEGER,
  severity TEXT NOT NULL DEFAULT 'stable',
  summary TEXT NOT NULL DEFAULT '',
  todo TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS patient_handoffs_org_patient_idx ON patient_handoffs(organization_id, patient_id);
CREATE INDEX IF NOT EXISTS patient_handoffs_to_idx ON patient_handoffs(organization_id, to_user_id);

-- Code protocols and their activations. User ids have no FK on purpose.
-- Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS code_protocols (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  team JSONB NOT NULL,
  steps JSONB NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS code_protocols_org_idx ON code_protocols(organization_id);
CREATE TABLE IF NOT EXISTS code_activations (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  protocol_id INTEGER,
  protocol_name TEXT NOT NULL,
  location TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  patient_id INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  activated_by INTEGER NOT NULL,
  activated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  closed_by INTEGER,
  closed_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS code_activations_org_idx ON code_activations(organization_id, status, activated_at);
CREATE TABLE IF NOT EXISTS code_activation_members (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  activation_id INTEGER NOT NULL REFERENCES code_activations(id),
  label TEXT NOT NULL,
  user_id INTEGER,
  holder_name TEXT,
  covering_for TEXT,
  alert_count INTEGER NOT NULL DEFAULT 0,
  last_alert_at TIMESTAMP,
  acknowledged_at TIMESTAMP,
  arrived_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS code_activation_members_act_idx ON code_activation_members(activation_id);
ALTER TABLE code_activation_members ADD COLUMN IF NOT EXISTS sms_sent_at TIMESTAMP;
CREATE TABLE IF NOT EXISTS code_activation_steps (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  activation_id INTEGER NOT NULL REFERENCES code_activations(id),
  position INTEGER NOT NULL,
  label TEXT NOT NULL,
  target_min INTEGER,
  done_at TIMESTAMP,
  done_by INTEGER
);
CREATE INDEX IF NOT EXISTS code_activation_steps_act_idx ON code_activation_steps(activation_id);

-- Saved reports: the definition only (dataset, columns, filters), never rows.
-- owner_user_id has no FK on purpose. Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS report_definitions (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  owner_user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  dataset TEXT NOT NULL,
  config JSONB NOT NULL,
  shared BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS report_definitions_org_idx ON report_definitions(organization_id);

CREATE TABLE IF NOT EXISTS purchase_requests (
  id SERIAL PRIMARY KEY,
  organization_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  contact_title TEXT,
  email TEXT NOT NULL,
  phone TEXT,
  plan_code TEXT,
  seats INTEGER NOT NULL,
  term TEXT NOT NULL,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  source_ip TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
ALTER TABLE purchase_requests ADD COLUMN IF NOT EXISTS converted_org_id INTEGER;

-- ONE contract per hospital — the operator's own record of what was agreed.
-- Stripe is only the collection rail; this row is the source of truth.
CREATE TABLE IF NOT EXISTS org_contracts (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  plan_id INTEGER NOT NULL REFERENCES billing_plans(id),
  term TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT,
  committed_seats INTEGER NOT NULL,
  price_override_cents INTEGER,
  po_number TEXT,
  billing_contact_name TEXT,
  billing_contact_email TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  past_due_at TIMESTAMP,
  stripe_customer_id TEXT,
  stripe_send_invoice_email BOOLEAN NOT NULL DEFAULT FALSE,
  days_until_due INTEGER NOT NULL DEFAULT 30,
  created_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS org_contracts_org_uniq ON org_contracts(organization_id);
ALTER TABLE org_contracts ADD COLUMN IF NOT EXISTS role_price_overrides JSONB;
ALTER TABLE org_contracts ADD COLUMN IF NOT EXISTS trial_free BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE org_contracts ADD COLUMN IF NOT EXISTS discount_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE org_contracts ADD COLUMN IF NOT EXISTS tax_rate_bps INTEGER NOT NULL DEFAULT 0;

-- One invoice. Generated from the contract and the seat snapshots; each line
-- CITES the snapshot dates it counted (lines[].citedDates). The number is
-- gap-free and never reused — allocated from billing_counters inside the SAME
-- transaction as this row. "Paid" has exactly two sources, both recorded:
-- paid_source='operator' (with the operator's user id) or 'stripe' (with the
-- Stripe event id in paid_reference).
CREATE TABLE IF NOT EXISTS billing_invoices (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  contract_id INTEGER,
  number TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  currency TEXT NOT NULL,
  lines JSONB NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  issued_at TIMESTAMP,
  due_on TEXT,
  paid_at TIMESTAMP,
  paid_source TEXT,
  paid_by_user_id INTEGER,
  paid_reference TEXT,
  stripe_invoice_id TEXT,
  void_reason TEXT,
  created_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_invoices_number_uniq ON billing_invoices(number);
CREATE INDEX IF NOT EXISTS billing_invoices_org_idx ON billing_invoices(organization_id);

-- Monotonic counters. One row, 'invoice', bumped inside the invoice
-- transaction so numbers are gap-free and never reused.
CREATE TABLE IF NOT EXISTS billing_counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);

-- Invoices of a DELETED tenant. The seat history leaves with the tenant; a
-- financial record of the operator's own business does not, so each invoice is
-- copied here (no foreign keys, denormalized) inside the delete transaction
-- and only then removed — the retained_compliance_records pattern.
CREATE TABLE IF NOT EXISTS retained_invoices (
  id SERIAL PRIMARY KEY,
  source_id INTEGER NOT NULL,
  organization_id INTEGER,
  organization_code TEXT,
  organization_name TEXT,
  number TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  currency TEXT NOT NULL,
  lines JSONB NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  status TEXT NOT NULL,
  issued_at TIMESTAMP,
  due_on TEXT,
  paid_at TIMESTAMP,
  paid_source TEXT,
  paid_by_user_id INTEGER,
  paid_reference TEXT,
  stripe_invoice_id TEXT,
  archived_at TIMESTAMP NOT NULL DEFAULT NOW(),
  archived_reason TEXT NOT NULL DEFAULT 'organization_deleted'
);
CREATE INDEX IF NOT EXISTS retained_invoices_org_idx ON retained_invoices(organization_id);

-- Every billing status transition, and every Stripe delivery. The unique index
-- on stripe_event_id is the whole idempotency mechanism: a Stripe delivery is
-- recorded here BEFORE it is applied, so a redelivery of the same event is
-- recognised and answered 200 without being applied twice. It is a PLAIN
-- unique index (Postgres treats NULLs as distinct), so our own transitions,
-- which carry no Stripe event id, never collide with each other — and
-- ON CONFLICT (stripe_event_id) can infer it, which a partial index would
-- not allow.
CREATE TABLE IF NOT EXISTS billing_events (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER,
  invoice_id INTEGER,
  stripe_event_id TEXT,
  type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor_user_id INTEGER,
  detail JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_events_stripe_event_uniq
  ON billing_events(stripe_event_id);
CREATE INDEX IF NOT EXISTS billing_events_org_idx ON billing_events(organization_id);
CREATE INDEX IF NOT EXISTS billing_events_invoice_idx ON billing_events(invoice_id);

-- Money correctness (docs/BILLING.md §5–§6).
-- A day the hospital was suspended at every check accrues no billable seats.
ALTER TABLE seat_snapshots ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT FALSE;
-- A trial is free unless the operator types a trial price.
ALTER TABLE org_contracts ADD COLUMN IF NOT EXISTS trial_price_cents INTEGER;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS refunded_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS auto_generated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS overdue_noted_at TIMESTAMP;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS paid_after_void_at TIMESTAMP;
ALTER TABLE billing_invoices ADD COLUMN IF NOT EXISTS paid_after_void_reference TEXT;
-- Money received, refunded or credited against an invoice. Never deleted: a
-- payment recorded by mistake is reversed (who, when, why) and stops counting.
CREATE TABLE IF NOT EXISTS billing_payments (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL,
  invoice_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL,
  received_on TEXT NOT NULL,
  reference TEXT,
  note TEXT,
  source TEXT NOT NULL,
  recorded_by INTEGER,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  reversed_at TIMESTAMP,
  reversed_by INTEGER,
  reversal_reason TEXT
);
CREATE INDEX IF NOT EXISTS billing_payments_invoice_idx ON billing_payments(invoice_id);
CREATE INDEX IF NOT EXISTS billing_payments_org_idx ON billing_payments(organization_id);
-- ONE TIME, when paid_cents arrives: an invoice already marked paid before
-- payments were recorded individually gets one payment row for its total, so
-- its balance is 0 and the payment can still be reversed.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'billing_invoices' AND column_name = 'paid_cents'
  ) THEN
    ALTER TABLE billing_invoices ADD COLUMN paid_cents INTEGER NOT NULL DEFAULT 0;
    UPDATE billing_invoices SET paid_cents = total_cents WHERE status = 'paid';
    INSERT INTO billing_payments (organization_id, invoice_id, kind, amount_cents, currency, received_on, reference, source, recorded_by, created_at)
      SELECT organization_id, id, 'payment', total_cents, currency,
             to_char(COALESCE(paid_at, updated_at), 'YYYY-MM-DD'), paid_reference,
             CASE WHEN paid_source = 'stripe' THEN 'stripe' ELSE 'operator' END, paid_by_user_id, COALESCE(paid_at, updated_at)
      FROM billing_invoices WHERE status = 'paid';
  END IF;
END $$;
-- ONE TIME, when first_signed_in_at arrives: an account that has a completed
-- sign-in in the audit trail is marked as having signed in (billing counts an
-- account only once it has; docs/BILLING.md §2).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'first_signed_in_at'
  ) THEN
    ALTER TABLE users ADD COLUMN first_signed_in_at TIMESTAMP;
    UPDATE users u SET first_signed_in_at = s.first
      FROM (SELECT user_id, MIN(created_at) AS first FROM audit_logs
            WHERE action IN ('auth.login', 'auth.login_mfa', 'sso.login') AND user_id IS NOT NULL
            GROUP BY user_id) s
      WHERE u.id = s.user_id;
  END IF;
END $$;

-- Shared rate-limit counters for the Postgres-backed limiter store.
CREATE TABLE IF NOT EXISTS rate_limit_hits (
  key TEXT PRIMARY KEY,
  window_start TIMESTAMP NOT NULL,
  count INTEGER NOT NULL DEFAULT 0
);

-- Schedule self-service: shift/on-call swaps and time-off requests. User ids
-- have no FK on purpose. Mirrors shared/schema.ts.
CREATE TABLE IF NOT EXISTS schedule_swaps (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  slot_id TEXT NOT NULL,
  slot_label TEXT NOT NULL DEFAULT '',
  slot_service TEXT NOT NULL DEFAULT '',
  from_user_id INTEGER NOT NULL,
  to_user_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  responded_by_user_id INTEGER,
  responded_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS schedule_swaps_org_idx ON schedule_swaps(organization_id, status);
CREATE INDEX IF NOT EXISTS schedule_swaps_to_idx ON schedule_swaps(organization_id, to_user_id);

CREATE TABLE IF NOT EXISTS time_off_requests (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  user_id INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  reviewed_by_user_id INTEGER,
  reviewed_at TIMESTAMP,
  review_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS time_off_org_idx ON time_off_requests(organization_id, status);
CREATE INDEX IF NOT EXISTS time_off_user_idx ON time_off_requests(organization_id, user_id);

-- Indexes for the hot read paths (inbox, board, sweeps, audit screens).
CREATE INDEX IF NOT EXISTS conversations_participants_gin ON conversations USING GIN (participant_ids jsonb_path_ops);
CREATE INDEX IF NOT EXISTS conversations_org_idx ON conversations(organization_id);
CREATE INDEX IF NOT EXISTS mds_user_unread_idx ON message_delivery_status(user_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS mds_unacked_idx ON message_delivery_status(message_id) WHERE acknowledged_at IS NULL;
CREATE INDEX IF NOT EXISTS messages_stat_idx ON messages(id) WHERE priority = 'stat' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS assignments_org_status_idx ON assignments(organization_id, status);
CREATE INDEX IF NOT EXISTS assignments_hospitalist_status_idx ON assignments(hospitalist_id, status);
CREATE INDEX IF NOT EXISTS assignments_patient_idx ON assignments(patient_id);
CREATE INDEX IF NOT EXISTS patient_consults_patient_idx ON patient_consults(patient_id);
CREATE INDEX IF NOT EXISTS patient_consults_consultant_idx ON patient_consults(consultant_user_id, status);
CREATE INDEX IF NOT EXISTS hospitalists_org_idx ON hospitalists(organization_id);
CREATE INDEX IF NOT EXISTS patients_org_idx ON patients(organization_id);
CREATE INDEX IF NOT EXISTS audit_logs_org_id_idx ON audit_logs(organization_id, id);
-- Developer console → per-organization usage (storage.orgUsageSummary): the
-- last completed sign-in and the messages of the last 30 days, per org,
-- without scanning either table. The action list mirrors SIGN_IN_AUDIT_ACTIONS.
CREATE INDEX IF NOT EXISTS audit_logs_signin_idx ON audit_logs(organization_id, created_at)
  WHERE action IN ('auth.login', 'auth.login_mfa', 'sso.login');
CREATE INDEX IF NOT EXISTS messages_org_created_idx ON messages(organization_id, created_at);
CREATE INDEX IF NOT EXISTS phi_access_logs_org_id_idx ON phi_access_logs(organization_id, id);

-- A patient has at most ONE live request (pending or accepted). The service
-- checks first; this makes two simultaneous "Assign" taps impossible. If an
-- older database already holds a duplicate, the index is skipped (logged) and
-- the service check alone applies until the data is cleaned.
DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS assignments_one_live_per_patient
    ON assignments(patient_id) WHERE status IN ('pending', 'accepted');
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'assignments_one_live_per_patient not created: duplicate live assignments exist';
END $$;
`;
