/**
 * Per-organization sign-in security, beyond the session policy:
 *
 *   • password policy — minimum length (8–64), mixed character classes,
 *     maximum age (0 = never expires), reuse history (0–10 previous
 *     passwords). Enforced wherever a person CHOOSES a password
 *     (PATCH /api/account/password, POST /api/register) and, for the maximum
 *     age, at sign-in (the account is flagged must-change). It can only ever
 *     be STRICTER than the platform floor (8 characters, never the demo
 *     password — server/auth.ts isForbiddenPassword still applies first).
 *   • MFA scope — who must enrol a second factor while the
 *     `security.mfaRequired` module is on: privileged roles (the default, and
 *     the behaviour before this setting existed) or everyone.
 *   • network restriction — an optional allow-list of CIDR blocks (IPv4 and
 *     IPv6). Empty = no restriction. Enforced at sign-in and on every
 *     authenticated /api request of that organization's users; a developer's
 *     borrowed (impersonated / managed-org) session is exempt.
 *
 * Stored as ONE org setting ("security"); an organization that never saved
 * one gets DEFAULT_SECURITY, which is exactly the behaviour before this file.
 */
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Request, RequestHandler } from "express";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { passwordHistory, type User } from "@shared/schema";
import { getDb } from "./db.js";
import { storage } from "./storage.js";

export const SECURITY_SETTING_KEY = "security";

export const PASSWORD_POLICY_BOUNDS = {
  minLength: { min: 8, max: 64 },
  maxAgeDays: { min: 0, max: 730 },
  history: { min: 0, max: 10 },
} as const;
export const MAX_ALLOW_LIST_ENTRIES = 50;
export const MFA_SCOPES = ["privileged", "everyone"] as const;
export type MfaScope = (typeof MFA_SCOPES)[number];

export interface PasswordPolicy {
  minLength: number;
  /** Upper case, lower case and a digit or symbol are all required. */
  requireMixed: boolean;
  /** Days until a password must be replaced; 0 = never. */
  maxAgeDays: number;
  /** How many previous passwords may not be reused; 0 = no check. */
  history: number;
}
export interface OrgSecurity {
  password: PasswordPolicy;
  mfaScope: MfaScope;
  ipAllowList: string[];
}

export const DEFAULT_SECURITY: OrgSecurity = {
  password: { minLength: 8, requireMixed: false, maxAgeDays: 0, history: 0 },
  mfaScope: "privileged",
  ipAllowList: [],
};

export const passwordPolicySchema = z
  .object({
    minLength: z.number().int().min(PASSWORD_POLICY_BOUNDS.minLength.min).max(PASSWORD_POLICY_BOUNDS.minLength.max),
    requireMixed: z.boolean(),
    maxAgeDays: z.number().int().min(PASSWORD_POLICY_BOUNDS.maxAgeDays.min).max(PASSWORD_POLICY_BOUNDS.maxAgeDays.max),
    history: z.number().int().min(PASSWORD_POLICY_BOUNDS.history.min).max(PASSWORD_POLICY_BOUNDS.history.max),
  })
  .strict();

/* ── CIDR handling ─────────────────────────────────────────────────────── */

/**
 * One allow-list entry in canonical form ("203.0.113.0/24", "2001:db8::/32"),
 * or null when it is not a valid address or block. A bare address is a /32
 * (or /128). Zone ids, ports and IPv4-mapped IPv6 are refused — the request
 * address is normalised to plain IPv4 before matching.
 */
export function normalizeCidr(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  if (!text || text.length > 64) return null;
  const [addr = "", bits, extra] = text.split("/");
  if (extra !== undefined) return null;
  const kind = isIP(addr);
  if (kind === 0) return null;
  if (kind === 6 && /^::ffff:/.test(addr)) return null;
  const max = kind === 4 ? 32 : 128;
  let prefix = max;
  if (bits !== undefined) {
    if (!/^\d{1,3}$/.test(bits)) return null;
    prefix = Number(bits);
    if (prefix > max) return null;
    // /0 would allow the whole internet: that is "no restriction", which is
    // an EMPTY list — never an entry that looks like a restriction.
    if (prefix === 0) return null;
  }
  return `${addr}/${prefix}`;
}

function blockListOf(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const e of entries) {
    const [addr = "", bits = ""] = e.split("/");
    const kind = isIP(addr);
    if (kind === 0) continue;
    list.addSubnet(addr, Number(bits), kind === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** Is `ip` inside one of the (already normalised) blocks? An empty list allows everyone. */
export function ipAllowed(ip: string, entries: readonly string[]): boolean {
  if (entries.length === 0) return true;
  const kind = isIP(ip);
  if (kind === 0) return false;
  return blockListOf(entries).check(ip, kind === 4 ? "ipv4" : "ipv6");
}

/**
 * The client address as Express resolved it under the app's `trust proxy`
 * setting (server/config.ts) — the same derivation the rate limiters use
 * (clientIpKey), but the WHOLE address: an IPv4-mapped IPv6 address collapses
 * to its IPv4, and an IPv6 address is not bucketed. A spoofed X-Forwarded-For
 * from an untrusted peer is ignored by Express, so it is ignored here.
 */
export function clientIp(req: Pick<Request, "ip" | "socket">): string {
  const raw = req.ip || req.socket?.remoteAddress || "";
  return (raw.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1").split("%")[0] ?? "").toLowerCase();
}

/* ── the stored setting ────────────────────────────────────────────────── */

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** Read a stored row defensively: anything out of bounds falls back to the safe default. */
export function normalizeSecurity(raw: unknown): OrgSecurity {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const p = (r.password && typeof r.password === "object" ? r.password : {}) as Record<string, unknown>;
  const B = PASSWORD_POLICY_BOUNDS;
  const list = Array.isArray(r.ipAllowList) ? r.ipAllowList : [];
  const ips: string[] = [];
  for (const e of list) {
    const n = normalizeCidr(e);
    if (n && !ips.includes(n)) ips.push(n);
  }
  return {
    password: {
      minLength: clampInt(p.minLength, B.minLength.min, B.minLength.max, DEFAULT_SECURITY.password.minLength),
      requireMixed: p.requireMixed === true,
      maxAgeDays: clampInt(p.maxAgeDays, B.maxAgeDays.min, B.maxAgeDays.max, 0),
      history: clampInt(p.history, B.history.min, B.history.max, 0),
    },
    mfaScope: r.mfaScope === "everyone" ? "everyone" : "privileged",
    ipAllowList: ips.slice(0, MAX_ALLOW_LIST_ENTRIES),
  };
}

// The network gate reads this on every authenticated request, so it is cached
// briefly per process — the same 5 s the module map uses (server/modules.ts).
const cache = new Map<number, { at: number; value: OrgSecurity }>();
const TTL_MS = 5_000;

export async function getOrgSecurity(orgId: number): Promise<OrgSecurity> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = normalizeSecurity(await storage().getOrgSetting(orgId, SECURITY_SETTING_KEY));
  cache.set(orgId, { at: Date.now(), value });
  return value;
}

export async function saveOrgSecurity(orgId: number, next: OrgSecurity, updatedBy: number | null): Promise<OrgSecurity> {
  const clean = normalizeSecurity(next);
  await storage().setOrgSetting(orgId, SECURITY_SETTING_KEY, clean, updatedBy);
  cache.delete(orgId);
  return clean;
}

export function invalidateOrgSecurity(orgId?: number): void {
  if (orgId == null) cache.clear();
  else cache.delete(orgId);
}

/* ── password policy ───────────────────────────────────────────────────── */

export type PasswordProblem = "too_short" | "needs_mixed" | "reused";

/** What the policy asks for, in the words the change-password screen shows. */
export function describePasswordPolicy(p: PasswordPolicy): string {
  const parts = [`at least ${p.minLength} characters`];
  if (p.requireMixed) parts.push("an upper-case letter, a lower-case letter and a number or symbol");
  if (p.history > 0) parts.push(`not one of your last ${p.history} passwords`);
  return "Use " + parts.join(", ") + ".";
}

/** Length and character classes only (no database). */
export function passwordShapeProblem(pw: string, p: PasswordPolicy): PasswordProblem | null {
  if (pw.length < p.minLength) return "too_short";
  if (p.requireMixed && !(/[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[^A-Za-z]/.test(pw))) return "needs_mixed";
  return null;
}

/**
 * Does `pw` satisfy the organization's policy? `user` (with the verifier) adds
 * the reuse check against that person's remembered hashes. Returns null when
 * the password is acceptable.
 */
export async function passwordPolicyProblem(
  orgId: number,
  pw: string,
  reuse?: { userId: number; verify: (pw: string, hash: string) => Promise<boolean> },
): Promise<{ problem: PasswordProblem; policy: PasswordPolicy; message: string } | null> {
  const { password: policy } = await getOrgSecurity(orgId);
  let problem = passwordShapeProblem(pw, policy);
  if (!problem && reuse && policy.history > 0) {
    const rows = await getDb()
      .select({ hash: passwordHistory.passwordHash })
      .from(passwordHistory)
      .where(eq(passwordHistory.userId, reuse.userId))
      .orderBy(desc(passwordHistory.id))
      .limit(policy.history);
    for (const r of rows) {
      if (await reuse.verify(pw, r.hash)) {
        problem = "reused";
        break;
      }
    }
  }
  return problem ? { problem, policy, message: describePasswordPolicy(policy) } : null;
}

/** How many old hashes are kept per person, whatever the policy says today. */
const HISTORY_KEEP = PASSWORD_POLICY_BOUNDS.history.max;

/**
 * Remember the hash a person's password HAD (called when they replace it).
 * Always recorded, so switching the history rule on later already knows the
 * recent passwords; pruned to the newest HISTORY_KEEP.
 */
export async function rememberPasswordHash(user: Pick<User, "id" | "organizationId">, oldHash: string): Promise<void> {
  if (!oldHash) return;
  const db = getDb();
  await db.insert(passwordHistory).values({ organizationId: user.organizationId, userId: user.id, passwordHash: oldHash });
  const rows = await db
    .select({ id: passwordHistory.id })
    .from(passwordHistory)
    .where(eq(passwordHistory.userId, user.id))
    .orderBy(asc(passwordHistory.id));
  const extra = rows.length - HISTORY_KEEP;
  if (extra > 0) {
    await db.delete(passwordHistory).where(inArray(passwordHistory.id, rows.slice(0, extra).map((r) => r.id)));
  }
}

/** Is this person's password older than the organization allows? */
export async function passwordExpired(
  user: Pick<User, "organizationId" | "passwordChangedAt" | "createdAt">,
  now = Date.now(),
): Promise<boolean> {
  const { password } = await getOrgSecurity(user.organizationId);
  if (password.maxAgeDays <= 0) return false;
  const since = user.passwordChangedAt ?? user.createdAt;
  const at = since ? new Date(since).getTime() : 0;
  return now - at > password.maxAgeDays * 86_400_000;
}

/* ── MFA scope ─────────────────────────────────────────────────────────── */

export async function mfaScopeFor(orgId: number): Promise<MfaScope> {
  return (await getOrgSecurity(orgId)).mfaScope;
}

/* ── network restriction ───────────────────────────────────────────────── */

/** May a user of `orgId` use the app from this request's address? */
export async function networkAllowed(orgId: number, req: Pick<Request, "ip" | "socket">): Promise<boolean> {
  const { ipAllowList } = await getOrgSecurity(orgId);
  if (ipAllowList.length === 0) return true;
  return ipAllowed(clientIp(req), ipAllowList);
}

/**
 * The WebSocket upgrade is not an Express request, so there is no `req.ip`.
 * The app's compiled trust-proxy function is remembered from the HTTP gate
 * (every socket follows an HTTP sign-in) and applied to the upgrade request
 * the same way Express applies it. Until one has been seen, only the TCP peer
 * is believed — the strict reading.
 */
let trustProxyFn: ((addr: string, i: number) => boolean) | null = null;

/** May a user of `orgId` open a realtime socket from this upgrade request's address? */
export async function upgradeNetworkAllowed(orgId: number, req: IncomingMessage): Promise<boolean> {
  const { ipAllowList } = await getOrgSecurity(orgId);
  if (ipAllowList.length === 0) return true;
  // Express's own rule (proxy-addr): start at the TCP peer and step back
  // through X-Forwarded-For only while each hop is a trusted proxy.
  const peer = req.socket?.remoteAddress ?? "";
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((v) => v.trim()).filter(Boolean).reverse();
  const hops = [peer, ...forwarded];
  let ip = hops[hops.length - 1] ?? "";
  for (let i = 0; i < hops.length - 1; i++) {
    if (!trustProxyFn || !trustProxyFn(hops[i]!, i)) {
      ip = hops[i]!;
      break;
    }
  }
  return ipAllowed(clientIp({ ip, socket: req.socket } as Pick<Request, "ip" | "socket">), ipAllowList);
}

/** Paths (relative to /api) a session outside its organization's network may still use. */
const NETWORK_GATE_EXEMPT: readonly RegExp[] = [/^\/user\/?$/, /^\/session\/?$/, /^\/logout\/?$/, /^\/config\/?$/, /^\/dev\/impersonate\/stop\/?$/];

/**
 * Express middleware (mounted at /api after the session is resolved): a
 * signed-in user whose organization has an allow-list is refused with
 * 403 { error: "network_not_allowed" } from any address outside it. Read live
 * on every request, so a changed list takes effect within seconds. A
 * developer's borrowed session is exempt — the operator supports the hospital
 * from the operator's own network.
 */
export function networkGate(): RequestHandler {
  return async (req, res, next) => {
    try {
      const fn = req.app?.get("trust proxy fn") as unknown;
      if (typeof fn === "function") trustProxyFn = fn as (addr: string, i: number) => boolean;
      const me = req.user as unknown as User | undefined;
      if (!me) return next();
      if (NETWORK_GATE_EXEMPT.some((re) => re.test(req.path))) return next();
      if (typeof (req.session as { impersonatorId?: unknown } | undefined)?.impersonatorId === "number") return next();
      if (await networkAllowed(me.organizationId, req)) return next();
      return res.status(403).json({ error: "network_not_allowed" });
    } catch (err) {
      return next(err);
    }
  };
}
