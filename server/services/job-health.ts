import { sql } from "drizzle-orm";
import { getDb } from "../db.js";

/**
 * Outcome of every background-job run, kept on the job's `job_leases` row:
 * when it last succeeded, when it last failed, and how many runs in a row
 * have failed. Times and counts only — never what the job was working on.
 * The owner's console lists a failing job under "Needs attention".
 */
export async function recordJobOutcome(name: string, ok: boolean, at = new Date()): Promise<void> {
  try {
    if (ok) {
      await getDb().execute(
        sql`UPDATE job_leases SET last_success_at = ${at}, failures_since_success = 0 WHERE name = ${name}`,
      );
    } else {
      await getDb().execute(
        sql`UPDATE job_leases SET last_failure_at = ${at}, failures_since_success = failures_since_success + 1, total_failures = total_failures + 1 WHERE name = ${name}`,
      );
    }
  } catch (err) {
    // Recording must never break the job itself.
    console.error("[jobs] could not record outcome for", name, (err as Error)?.message ?? err);
  }
}

export interface JobHealthRow {
  name: string;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  failuresSinceSuccess: number;
  totalFailures: number;
}

function toDate(v: unknown): Date | null {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function listJobHealth(): Promise<JobHealthRow[]> {
  const res = (await getDb().execute(
    sql`SELECT name, last_success_at, last_failure_at, failures_since_success, total_failures FROM job_leases ORDER BY name`,
  )) as unknown as { rows: Array<Record<string, unknown>> };
  return (res.rows ?? []).map((r) => ({
    name: String(r.name),
    lastSuccessAt: toDate(r.last_success_at),
    lastFailureAt: toDate(r.last_failure_at),
    failuresSinceSuccess: Number(r.failures_since_success ?? 0),
    totalFailures: Number(r.total_failures ?? 0),
  }));
}

/** What each background job does, in the owner's words. */
export const JOB_LABELS: Record<string, string> = {
  expiry: "Moving unanswered patient requests to the next doctor",
  autoclean: "Clearing finished patients off the board",
  "amion-sync": "Reading on-call schedules from Amion",
  "epic-sync": "Reading on-call schedules from Epic",
  "stat-escalation": "Escalating unanswered STAT messages",
  "unread-reminder": "Reminding people about unread messages",
  retention: "Deleting messages past the keep-for period",
  "seat-snapshot": "Counting accounts for invoices",
  "hospital-deletion": "Deleting hospitals whose grace period has ended",
};
