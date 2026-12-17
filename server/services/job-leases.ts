import { hostname } from "node:os";
import { INSTANCE_ID } from "../instance.js";
import { storage } from "../storage.js";
import { recordJobOutcome } from "./job-health.js";

/**
 * Background-job leases (E1 multi-instance safety, docs/ENTERPRISE_READINESS.md).
 *
 * Every per-process timer in server/index.ts — expiry, auto-clean, Amion and
 * Epic sync, STAT escalation, the unread reminder, retention — fires on each
 * instance, but a tick only RUNS after this instance has claimed the job's
 * row in `job_leases` (storage.claimJobLease: one atomic
 * `UPDATE … WHERE lease_until <= NOW()`). With N instances exactly one wins
 * each tick; the rest skip. A lease lasts 90 % of the job's interval
 * (LEASE_FRACTION): long enough that the other instances' timers for the
 * same tick find it held, short enough that the winner's own next tick finds
 * it lapsed. A holder that dies mid-lease simply loses it when it lapses — no
 * operator action, no leader election, no extra service. A tick is expected
 * to finish within its interval (every sweep here does by a wide margin);
 * the per-process `running` guard also stops one instance overlapping itself.
 *
 * The clock is the database's (NOW()), so instance clock skew is irrelevant.
 * On graceful shutdown the instance gives its leases back
 * (releaseInstanceLeases) so a sibling takes over at its next tick instead
 * of waiting for the lapse.
 */

export const JOB_NAMES = [
  "expiry",
  "autoclean",
  "amion-sync",
  "epic-sync",
  "stat-escalation",
  "unread-reminder",
  "retention",
  // Billing: one row per tenant per local day (server/billing/seats.ts).
  "seat-snapshot",
  // Billing: monthly drafts + overdue notes (server/billing/cycle.ts).
  "billing-cycle",
  // Hospitals whose deletion grace period has ended (owner's console).
  "hospital-deletion",
] as const;
export type JobName = (typeof JOB_NAMES)[number];

export const LEASE_FRACTION = 0.9;
/** How long a claim for a job that ticks every `intervalMs` is held. */
export function leaseMsFor(intervalMs: number): number {
  return Math.max(1, Math.floor(intervalMs * LEASE_FRACTION));
}

export type TickOutcome = "ran" | "skipped" | "failed" | "claim_failed";

/**
 * Run one tick of `name` if this holder can claim it. Never throws: a tick
 * that fails is logged (type only) and reported as "failed"; a claim that
 * fails (database unreachable) is "claim_failed" and the tick is not run —
 * it could not have done its database work anyway.
 */
export async function runLeasedTick(
  name: JobName,
  intervalMs: number,
  tick: () => unknown,
  holder: string = INSTANCE_ID,
): Promise<TickOutcome> {
  let claimed: boolean;
  try {
    claimed = await storage().claimJobLease(name, holder, leaseMsFor(intervalMs));
  } catch (err) {
    console.error(`[jobs] lease claim failed for ${name}`, err);
    return "claim_failed";
  }
  if (!claimed) return "skipped";
  try {
    await tick();
    await recordJobOutcome(name, true);
    return "ran";
  } catch (err) {
    console.error(`[jobs] ${name} tick failed`, err);
    // Kept for the owner's "Needs attention" (time and count only).
    await recordJobOutcome(name, false);
    return "failed";
  }
}

/**
 * Per-job health in this process (finding 83): when each job last finished a
 * tick, how it ended, and how many ticks overran their interval and were
 * abandoned. Read by /api/health and the developer console, so a stalled job
 * is visible instead of silently "operational".
 */
export interface JobHealth {
  name: JobName;
  intervalMs: number;
  lastOutcome: TickOutcome | "overran" | null;
  lastRanAt: string | null;
  lastSuccessAt: string | null;
  overruns: number;
  /** A tick is in progress and has run longer than its interval. */
  stalled: boolean;
}
const health = new Map<JobName, JobHealth & { startedAt: number | null }>();
export function jobHealth(): JobHealth[] {
  const now = Date.now();
  return [...health.values()]
    .map(({ startedAt, ...h }) => ({ ...h, stalled: startedAt != null && now - startedAt > h.intervalMs }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface LeasedTimer {
  name: JobName;
  stop(): void;
}

const active = new Map<JobName, LeasedTimer>();

/**
 * The ONE way a background loop is scheduled: an unref'd interval (plus an
 * optional one-shot boot run) whose every firing goes through runLeasedTick.
 * Idempotent per name — a second start returns the running timer.
 */
export function startLeasedInterval(
  name: JobName,
  intervalMs: number,
  tick: () => unknown,
  opts: { bootDelayMs?: number; holder?: string; onOutcome?: (o: TickOutcome) => void } = {},
): LeasedTimer {
  const existing = active.get(name);
  if (existing) return existing;
  const h: JobHealth & { startedAt: number | null } = { name, intervalMs, lastOutcome: null, lastRanAt: null, lastSuccessAt: null, overruns: 0, stalled: false, startedAt: null };
  health.set(name, h);
  // Each run gets a generation: a run abandoned by the watchdog may still
  // settle later, and must not then clear the guard of the run after it.
  let generation = 0;
  let running = false;
  const fire = () => {
    if (running) return; // never two overlapping runs in one process
    running = true;
    const mine = ++generation;
    h.startedAt = Date.now();
    // Watchdog: a tick that never finishes (a hung network call inside it)
    // used to block every later tick of this job for the life of the process
    // — the STAT sweep stopped for every hospital (finding 83). After one full
    // interval the run is abandoned (its lease has lapsed by then too), the
    // overrun is logged and counted, and the next tick runs on schedule.
    const watchdog = setTimeout(() => {
      if (generation !== mine || !running) return;
      h.overruns++;
      h.lastOutcome = "overran";
      console.error(`[jobs] ${name} tick did not finish within ${intervalMs} ms; abandoned so the next tick can run (overruns since start: ${h.overruns})`);
      running = false;
      h.startedAt = null;
    }, intervalMs);
    watchdog.unref?.();
    runLeasedTick(name, intervalMs, tick, opts.holder)
      .then((o) => {
        if (generation === mine) {
          h.lastOutcome = o;
          h.lastRanAt = new Date().toISOString();
          if (o === "ran" || o === "skipped") h.lastSuccessAt = h.lastRanAt;
        }
        opts.onOutcome?.(o);
      })
      .finally(() => {
        clearTimeout(watchdog);
        if (generation === mine) {
          running = false;
          h.startedAt = null;
        }
      });
  };
  const interval = setInterval(fire, intervalMs);
  interval.unref?.();
  const boot = opts.bootDelayMs != null ? setTimeout(fire, opts.bootDelayMs) : null;
  boot?.unref?.();
  const timer: LeasedTimer = {
    name,
    stop() {
      clearInterval(interval);
      if (boot) clearTimeout(boot);
      if (active.get(name) === timer) active.delete(name);
    },
  };
  active.set(name, timer);
  return timer;
}

/** Job names with a live timer in this process (the cluster view, tests). */
export function leasedTimers(): JobName[] {
  return [...active.keys()].sort();
}

/** Stop every timer (graceful shutdown). */
export function stopAllLeasedTimers(): void {
  for (const t of [...active.values()]) t.stop();
}

/**
 * At boot: give back leases a previous, now-dead process left behind, so the
 * jobs run at once instead of waiting out the dead holder's lease (finding
 * 100). Only holders this process can PROVE are gone are released: its own id
 * (a platform-assigned id that survived the restart — the old process is this
 * one's predecessor), or this host's `<host>-<pid>-…` id whose pid no longer
 * exists. A live sibling instance is never touched.
 */
export async function releaseDeadHolderLeases(selfId: string = INSTANCE_ID): Promise<number> {
  const now = Date.now();
  const host = hostname().slice(0, 40);
  const dead = new Set<string>();
  for (const l of await storage().listJobLeases()) {
    if (new Date(l.leaseUntil).getTime() <= now || !l.holder) continue;
    if (l.holder === selfId) { dead.add(l.holder); continue; }
    const m = l.holder.startsWith(host + "-") ? /^(\d+)-[0-9a-f]{8}$/.exec(l.holder.slice(host.length + 1)) : null;
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") dead.add(l.holder);
    }
  }
  let n = 0;
  for (const holder of dead) n += await storage().releaseJobLeases(holder);
  if (n) console.log(`[jobs] took over ${n} background-job lease(s) left by a process that is no longer running`);
  return n;
}

/** Give back every lease this instance holds (graceful shutdown). */
export function releaseInstanceLeases(): Promise<number> {
  return storage().releaseJobLeases(INSTANCE_ID);
}
