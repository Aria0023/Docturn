import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { storage } from "../storage.js";
import { appendAudit } from "../audit.js";
import { isModuleEnabled } from "../modules.js";
import { attachmentStoreConfig } from "./attachment-store.js";
import { startLeasedInterval, type LeasedTimer } from "./job-leases.js";

/**
 * Per-org message retention: when an org sets `messageRetentionDays` (> 0) and
 * has the `ops.retention` module on, messages older than that window are
 * HARD-deleted (with their delivery rows, attachment rows AND the encrypted
 * attachment files) and the purge is audited with counts — the compliance
 * behavior buyers ask for, and the only honest basis for any "auto-deletes"
 * claim in the UI. Unset / 0 = retain indefinitely (default: never
 * surprise-delete data). With ops.retention off nothing is purged, and the
 * settings route refuses to set a NEW window (404 module_disabled) — a window
 * the director saves must be one the sweep applies; clearing it (0) is allowed.
 *
 * The same hourly sweep also removes ORPHAN uploads: attachments that were
 * uploaded but never linked to a message within ORPHAN_ATTACHMENT_MAX_AGE_MS.
 * An abandoned upload is not a clinical record (no one but the uploader could
 * ever fetch it, and no client lists them), so this runs for every org
 * regardless of the retention window or the module switch — otherwise their
 * ciphertext would sit in the store forever.
 */

/** Upper bound for a retention window (10 years); larger values are invalid. */
export const RETENTION_MAX_DAYS = 3650;
/**
 * The sane floor. A window of 1..6 days is a valid, deliberate setting and the
 * sweep honours it, but it hard-deletes clinical messages before an incident
 * review, a complaint or a legal hold can reach them — so the
 * msg-retention-policy control WARNS (never a plain pass) and the settings API
 * flags it. The web UI offers 30 days and up; shorter windows only arrive
 * through the API.
 */
export const RETENTION_MIN_RECOMMENDED_DAYS = 7;
/** Never-linked uploads older than this are removed by the sweep. */
export const ORPHAN_ATTACHMENT_MAX_AGE_MS = 24 * 3600_000;

export type RetentionSetting =
  | { kind: "off" }
  | { kind: "days"; days: number }
  | { kind: "invalid" };

/**
 * Interpret the stored `messageRetentionDays` value. The settings route only
 * stores 0..RETENTION_MAX_DAYS integers now, but older rows (or a direct DB
 * edit) can hold anything: a fraction, `true`, a huge number, a string. Those
 * are INVALID — never "purge at 1 day" (what `true` used to mean) and never
 * "purge everything" (what 0.5 used to mean).
 */
export function readRetentionSetting(raw: unknown): RetentionSetting {
  if (raw == null || raw === false || raw === 0 || raw === "") return { kind: "off" };
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d{1,5}$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isInteger(n) || n < 0 || n > RETENTION_MAX_DAYS) return { kind: "invalid" };
  return n === 0 ? { kind: "off" } : { kind: "days", days: n };
}

/**
 * A short rendering of a stored setting value for audit details and control
 * evidence (a setting value, never clinical content). null when unset.
 */
export function storedValueForEvidence(raw: unknown): string | null {
  if (raw === undefined) return null;
  let s: string;
  try {
    s = JSON.stringify(raw) ?? String(raw);
  } catch {
    s = String(raw);
  }
  return s.length > 64 ? s.slice(0, 61) + "..." : s;
}

export interface RetentionStatus {
  /** The value exactly as stored (undefined when the org never set one). */
  raw: unknown;
  setting: RetentionSetting;
  /** The ops.retention module switch for this org. */
  moduleEnabled: boolean;
  /** True only when the hourly sweep will actually purge for this org. */
  enforced: boolean;
}

/**
 * What the sweep will do for one org — the SAME interpretation the sweep
 * itself applies (readRetentionSetting + the ops.retention switch). The
 * compliance control reads this, so it can never report a window the sweep
 * is skipping (a legacy 0.00001 / true / 1e9 used to read as a green "purges
 * older than N day(s)" while the sweep refused to touch the org).
 */
export async function getRetentionStatus(orgId: number): Promise<RetentionStatus> {
  const raw = await storage().getOrgSetting(orgId, "messageRetentionDays");
  const setting = readRetentionSetting(raw);
  const moduleEnabled = await isModuleEnabled(orgId, "ops.retention");
  return { raw, setting, moduleEnabled, enforced: setting.kind === "days" && moduleEnabled };
}

/** What the settings API reports about retention (GET /api/settings, PATCH answer). */
export interface RetentionSummary {
  /** The window the sweep reads: whole days, 0 when off / unset / invalid. */
  days: number;
  /** The ops.retention module switch for this org. */
  moduleEnabled: boolean;
  /** True only when the hourly sweep will actually purge. */
  enforced: boolean;
  /** True when the stored value is one the sweep refuses (it skips the org). */
  invalid: boolean;
  minimumRecommendedDays: number;
  /** A window under the floor (1..6 days): enforced, but the control warns. */
  belowRecommendedFloor: boolean;
}

export function summarizeRetention(status: RetentionStatus): RetentionSummary {
  const days = status.setting.kind === "days" ? status.setting.days : 0;
  return {
    days,
    moduleEnabled: status.moduleEnabled,
    enforced: status.enforced,
    invalid: status.setting.kind === "invalid",
    minimumRecommendedDays: RETENTION_MIN_RECOMMENDED_DAYS,
    belowRecommendedFloor: days > 0 && days < RETENTION_MIN_RECOMMENDED_DAYS,
  };
}

/** A ciphertext file younger than this may be an upload whose row is not inserted yet. */
export const UNREFERENCED_FILE_GRACE_MS = 10 * 60_000;
const FS_FILE_RE = /^([0-9a-f]{32})\.bin$/;

export interface AttachmentFileDrift {
  /** False when there is nothing to compare (db store, no encrypted rows) or the directory could not be read. */
  checked: boolean;
  reason: string | null;
  /** This org's attachment rows whose bytes live in the encrypted file store. */
  encryptedRows: number;
  /** ...of which the ciphertext file is not on disk (cannot be served). */
  rowsMissingFile: number;
  /**
   * DEPLOYMENT-WIDE count of ciphertext files under ATTACHMENT_DIR that no
   * attachment row of any tenant references and that are older than the grace
   * period — bytes a purge or delete left behind. Files carry no tenant, so
   * this cannot be narrowed to one org; it is an integer only, never a name.
   */
  unreferencedFiles: number;
  /** Ciphertext files currently under ATTACHMENT_DIR (deployment-wide count). */
  filesOnDisk: number;
}

/**
 * Measure drift between attachment rows and the encrypted files on disk. The
 * retention sweep and tenant deletion remove both; this is how an operator
 * sees whether that actually held (a failed unlink, a restore that brought
 * back rows without files or files without rows). Counts only.
 */
export async function measureAttachmentFileDrift(orgId: number): Promise<AttachmentFileDrift> {
  const cfg = attachmentStoreConfig();
  const orgIds = await storage().listEncryptedAttachmentFileIds(orgId);
  const empty = { encryptedRows: orgIds.length, rowsMissingFile: 0, unreferencedFiles: 0, filesOnDisk: 0 };
  if (cfg.mode !== "fs-encrypted" && orgIds.length === 0) {
    return { checked: false, reason: "ATTACHMENT_STORE=db and no encrypted-file attachments exist for this organization", ...empty };
  }
  let names: string[];
  try {
    names = await readdir(cfg.dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      return { checked: false, reason: `ATTACHMENT_DIR could not be listed (${code ?? "error"})`, ...empty };
    }
    names = [];
  }
  const onDisk = new Set<string>();
  for (const n of names) {
    const m = FS_FILE_RE.exec(n);
    if (m) onDisk.add(m[1]!);
  }
  const rowsMissingFile = orgIds.filter((id) => !onDisk.has(id)).length;
  const referenced = new Set(await storage().listAllEncryptedAttachmentFileIds());
  const cutoff = Date.now() - UNREFERENCED_FILE_GRACE_MS;
  let unreferencedFiles = 0;
  for (const id of onDisk) {
    if (referenced.has(id)) continue;
    try {
      const st = await stat(join(cfg.dir, id + ".bin"));
      if (st.mtimeMs < cutoff) unreferencedFiles++;
    } catch {
      // Removed between readdir and stat — not drift.
    }
  }
  return {
    checked: true,
    reason: null,
    encryptedRows: orgIds.length,
    rowsMissingFile,
    unreferencedFiles,
    filesOnDisk: onDisk.size,
  };
}

// Orgs already audited this process for an invalid setting / module-off state,
// so an hourly sweep does not write the same row forever.
const invalidAudited = new Set<number>();
const moduleOffLogged = new Set<number>();

export async function runMessageRetentionSweep(): Promise<number> {
  let total = 0;
  let orgs: Awaited<ReturnType<ReturnType<typeof storage>["listOrganizations"]>>;
  try {
    orgs = await storage().listOrganizations();
  } catch (err) {
    // Only a total failure to enumerate tenants aborts the sweep.
    console.error("[retention] could not list organizations", err);
    return 0;
  }
  for (const o of orgs) {
    // Per-org isolation: one tenant's failure must never silently cancel the
    // sweep for every tenant after it (which is what a loop-wide try/catch did
    // — a single FK violation stopped retention platform-wide and nothing
    // surfaced it). Failures are recorded as a HIGH-risk audit event, then the
    // sweep continues.
    try {
      // 1) Orphan uploads (never sent). Rows + encrypted files.
      const orphans = await storage().purgeUnlinkedAttachmentsOlderThan(
        o.id,
        new Date(Date.now() - ORPHAN_ATTACHMENT_MAX_AGE_MS),
      );
      if (orphans.attachments > 0) {
        await appendAudit({
          organizationId: o.id,
          userId: null,
          action: "attachments.orphans_purged",
          resourceType: "attachment",
          resourceId: null,
          details: {
            count: orphans.attachments,
            fileDeleteFailures: orphans.fileDeleteFailures,
            maxAgeHours: ORPHAN_ATTACHMENT_MAX_AGE_MS / 3600_000,
          },
          riskLevel: orphans.fileDeleteFailures ? "high" : "low",
        });
      }

      // 2) The retention window itself — read through getRetentionStatus, the
      // same function the msg-retention-policy compliance control reports.
      const status = await getRetentionStatus(o.id);
      const setting = status.setting;
      if (setting.kind === "invalid") {
        // Skip rather than guess — and say so where an auditor will see it.
        if (!invalidAudited.has(o.id)) {
          invalidAudited.add(o.id);
          await appendAudit({
            organizationId: o.id,
            userId: null,
            action: "retention.invalid_setting",
            resourceType: "organization",
            resourceId: o.id,
            details: {
              setting: "messageRetentionDays",
              storedValue: storedValueForEvidence(status.raw),
              reason: `must be an integer 0..${RETENTION_MAX_DAYS}; retention is NOT being applied`,
            },
            riskLevel: "high",
          });
        }
        continue;
      }
      invalidAudited.delete(o.id);
      if (setting.kind === "off") continue;
      // The module switch: with ops.retention off the window is configured but
      // not enforced — honour the switch and leave the data alone.
      if (!status.moduleEnabled) {
        if (!moduleOffLogged.has(o.id)) {
          moduleOffLogged.add(o.id);
          console.log(`[retention] ops.retention is off for org ${o.id}: retention window not enforced`);
        }
        continue;
      }
      moduleOffLogged.delete(o.id);
      const cutoff = new Date(Date.now() - setting.days * 86_400_000);
      const purged = await storage().purgeMessagesOlderThan(o.id, cutoff);
      if (purged.messages > 0) {
        total += purged.messages;
        await appendAudit({
          organizationId: o.id,
          userId: null,
          action: "messages.retention_purged",
          resourceType: "message",
          resourceId: null,
          details: {
            count: purged.messages,
            attachments: purged.attachments,
            fileDeleteFailures: purged.fileDeleteFailures,
            retentionDays: setting.days,
          },
          // Rows are gone either way; ciphertext left behind is an operator
          // problem worth a high-risk row, not a silent counter.
          riskLevel: purged.fileDeleteFailures ? "high" : "medium",
        });
      }
    } catch (err) {
      console.error(`[retention] sweep failed for org ${o.id}`, err);
      await appendAudit({
        organizationId: o.id,
        userId: null,
        action: "retention.sweep_failed",
        resourceType: "organization",
        resourceId: o.id,
        // Error text only — never a message body or any other clinical content.
        details: { error: String((err as Error)?.message ?? err).slice(0, 300) },
        riskLevel: "high",
      });
    }
  }
  if (total) console.log(`[retention] purged ${total} expired message(s)`);
  return total;
}

let timer: LeasedTimer | null = null;
/** Hourly; each tick claims the "retention" lease first (one instance purges). */
export function startRetentionLoop(intervalMs = 3600_000) {
  if (timer) return;
  // A boot run (finding 100): a host that restarts more often than hourly
  // would otherwise never purge.
  timer = startLeasedInterval("retention", intervalMs, () => runMessageRetentionSweep(), { bootDelayMs: Math.min(90_000, intervalMs) });
}
export function stopRetentionLoop() {
  if (timer) {
    timer.stop();
    timer = null;
  }
}
