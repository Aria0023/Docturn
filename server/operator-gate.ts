import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { User } from "@shared/schema";
import {
  OPERATOR_ROLE_LABEL,
  operatorCan,
  operatorRoleOf,
  operatorSeesContactDetails,
  type OperatorCapability,
  type OperatorRole,
} from "@shared/operator-roles";
import { appendAudit } from "./audit.js";
import { sessionIsBorrowed } from "./auth.js";
import { gatePath } from "./modules.js";
import { storage } from "./storage.js";

/**
 * Two server-side gates for the owner's console (mounted in server/app.ts,
 * after the session, Passport and the actor context, before every route):
 *
 * 1. operatorGate — every request from a DocTurn operator (role `developer`)
 *    is checked against that operator's role (shared/operator-roles.ts). The
 *    table below names the capability each console, account and billing route
 *    needs; anything a table row does not name is Owner-only unless it is a
 *    read, or the operator's own account. It is one middleware so routes that
 *    other people change keep their role check without touching their files.
 *
 * 2. viewAsGate — a BORROWED session (an operator who opened a person's
 *    screens with "View as") is read-only. Every write is refused with a plain
 *    message, and a read receipt is answered as if it worked but changes
 *    nothing, so viewing never marks anything read for the person.
 */

type Rule = { methods?: readonly string[]; path: RegExp; cap: OperatorCapability };
const READ = ["GET", "HEAD"] as const;
const WRITE = ["POST", "PUT", "PATCH", "DELETE"] as const;

// First match wins. Paths are lower-cased with no trailing slash (gatePath).
const RULES: readonly Rule[] = [
  // ── the console's own home and the operator's own role ──
  { methods: READ, path: /^\/api\/dev\/(overview|me|sign-in-address)$/, cap: "console.read" },
  { methods: READ, path: /^\/api\/dev\/operators$/, cap: "console.read" },
  { methods: WRITE, path: /^\/api\/dev\/operators(\/|$)/, cap: "operators.manage" },
  // ── hospitals ──
  { methods: READ, path: /^\/api\/dev\/organizations\/[^/]+\/export$/, cap: "hospitals.delete" },
  { methods: READ, path: /^\/api\/dev\/organizations\/[^/]+\/(audit|trail)$/, cap: "audit.read" },
  { methods: READ, path: /^\/api\/dev\/(organizations|hospitals|org-usage|integrations|modules|modules-all)(\/|$)/, cap: "hospitals.read" },
  { methods: READ, path: /^\/api\/dev\/(org|ehr)\//, cap: "hospitals.read" },
  { methods: READ, path: /^\/api\/dev\/org-lookup$/, cap: "hospitals.write" },
  { methods: WRITE, path: /^\/api\/dev\/organizations\/[^/]+\/(schedule-deletion|cancel-deletion)$/, cap: "hospitals.delete" },
  { methods: ["DELETE"], path: /^\/api\/dev\/organizations\/[^/]+$/, cap: "hospitals.delete" },
  { methods: WRITE, path: /^\/api\/dev\/organizations\/[^/]+\/sessions\/revoke-all$/, cap: "people.support" },
  { methods: WRITE, path: /^\/api\/dev\/(modules|modules-all)(\/|$)/, cap: "hospitals.features" },
  { methods: WRITE, path: /^\/api\/dev\/(organizations|org|ehr)(\/|$)/, cap: "hospitals.write" },
  // ── people ──
  { methods: READ, path: /^\/api\/dev\/(users|people)(\/|$)/, cap: "people.read" },
  { methods: READ, path: /^\/api\/accounts$/, cap: "people.read" },
  { methods: WRITE, path: /^\/api\/dev\/users(\/|$)/, cap: "people.write" },
  { methods: WRITE, path: /^\/api\/accounts\/[^/]+\/(reset-password|reset-mfa|sessions\/revoke-all|devices\/wipe)$/, cap: "people.support" },
  { methods: WRITE, path: /^\/api\/accounts(\/|$)/, cap: "people.write" },
  { methods: ["POST"], path: /^\/api\/dev\/(impersonate|manage-org)$/, cap: "viewAs" },
  // ── billing (the console's and the hospital-facing routes alike) ──
  { methods: READ, path: /^\/api\/dev\/billing(\/|$)/, cap: "billing.read" },
  { methods: WRITE, path: /^\/api\/dev\/billing(\/|$)/, cap: "billing.write" },
  { methods: READ, path: /^\/api\/billing(\/|$)/, cap: "billing.read" },
  { methods: WRITE, path: /^\/api\/billing(\/|$)/, cap: "billing.write" },
  // ── website requests ──
  { methods: READ, path: /^\/api\/dev\/purchase-requests(\/|$)/, cap: "website.read" },
  { methods: WRITE, path: /^\/api\/dev\/purchase-requests(\/|$)/, cap: "website.write" },
  // ── security & compliance, system ──
  { methods: READ, path: /^\/api\/dev\/(audit|compliance-overview|compliance-archive)(\/|$)/, cap: "audit.read" },
  { methods: READ, path: /^\/api\/dev\/(platform-health|cluster|ai-diagnostics|jobs|hosting-settings|demo-invites)(\/|$)/, cap: "system.read" },
  { methods: WRITE, path: /^\/api\/dev\/(sessions|broadcasts|demo-invites)(\/|$)/, cap: "platform.write" },
];

/** The way back from a borrowed session, and the operator's own account. */
const SELF_SERVICE = [
  /^\/api\/logout$/,
  /^\/api\/user$/,
  /^\/api\/dev\/impersonate\/stop$/,
  /^\/api\/(2fa|mfa|account|me|session)(\/|$)/,
  /^\/api\/settings\/me$/,
  // Messages between DocTurn staff, inside the platform's own organization
  // (every messaging route is scoped to the caller's organization).
  /^\/api\/messaging\//,
  /^\/api\/mobile\/device-tokens(\/|$)/,
];

/**
 * POST /api/batch carries several READS (server/routes/batch.ts): GET only,
 * each replayed through the whole app — and so through these gates — on its
 * own. It is a read here too.
 */
const READ_ONLY_POSTS = [/^\/api\/batch$/];
export function isReadRequest(method: string, path: string): boolean {
  const m = method.toUpperCase();
  return m === "GET" || m === "HEAD" || m === "OPTIONS" || (m === "POST" && READ_ONLY_POSTS.some((re) => re.test(path)));
}

export function capabilityFor(method: string, path: string): OperatorCapability | "self" | null {
  const m = method.toUpperCase();
  if (SELF_SERVICE.some((re) => re.test(path))) return "self";
  for (const r of RULES) {
    if (r.path.test(path) && (!r.methods || r.methods.includes(m))) return r.cap;
  }
  return null;
}

/** Contact details a read-only operator never receives. */
const CONTACT_KEYS = new Set([
  "email",
  "phone",
  "mobile",
  "contactemail",
  "contactphone",
  "billingcontactemail",
  "billingcontactphone",
  "sourceip",
  "ip",
  "useragent",
]);
export function redactContactDetails(v: unknown, depth = 0): unknown {
  if (depth > 12 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => redactContactDetails(x, depth + 1));
  if (v instanceof Date) return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = CONTACT_KEYS.has(k.toLowerCase()) && val != null ? null : redactContactDetails(val, depth + 1);
  }
  return out;
}

export function refusedBody(role: OperatorRole) {
  return {
    error: "operator_forbidden",
    operatorRole: role,
    message: `Your operator role (${OPERATOR_ROLE_LABEL[role]}) can't do this. Ask the owner.`,
  };
}

/** The target account of a /api/accounts/:id/… or /api/dev/users/:id request, if any. */
async function targetUserOf(req: Request, path: string): Promise<User | undefined> {
  const m = /^\/api\/(?:accounts|dev\/users)\/(\d+)(?:\/|$)/.exec(path);
  let id: number | null = m ? Number(m[1]) : null;
  if (id == null && /^\/api\/dev\/impersonate$/.test(path)) {
    const raw = Number((req.body ?? {}).userId);
    id = Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (id == null || id > 2_147_483_647) return undefined;
  return storage().getUserById(id);
}

export function operatorGate(): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const path = gatePath(req);
      if (!path.startsWith("/api/")) return next();
      if (!req.isAuthenticated || !req.isAuthenticated()) return next();
      // A borrowed session is the viewed person's, and read-only (viewAsGate).
      if (sessionIsBorrowed(req.session)) return next();
      const me = req.user as unknown as User;
      const role = operatorRoleOf(me);
      if (!role) return next();
      const method = req.method.toUpperCase();
      const isRead = isReadRequest(method, path);
      const cap = isRead && method === "POST" ? "self" : capabilityFor(method, path);
      let allowed: boolean;
      if (cap === "self") allowed = true;
      else if (cap) allowed = operatorCan(role, cap);
      // Not named above: any operator may read; only an Owner may write.
      else allowed = isRead || role === "owner";
      if (allowed && cap !== "self") {
        // Operators are protected from each other: only an Owner may act on
        // (reset, sign out, deactivate, change, delete, view as) another
        // operator account.
        const target = await targetUserOf(req, path);
        if (target && target.role === "developer" && role !== "owner") allowed = false;
      }
      if (!allowed) {
        await appendAudit({
          organizationId: me.organizationId,
          userId: me.id,
          action: "dev.operator_refused",
          resourceType: "platform",
          resourceId: null,
          details: { method, path: path.replace(/\/\d+(?=\/|$)/g, "/:id"), operatorRole: role },
          riskLevel: "medium",
        });
        return res.status(403).json(refusedBody(role));
      }
      if (!operatorSeesContactDetails(role)) {
        const json = res.json.bind(res);
        res.json = ((body: unknown) => json(redactContactDetails(body))) as Response["json"];
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

/* ── read-only view-as ─────────────────────────────────────────────────── */

export const VIEW_ONLY_MESSAGE =
  "You are viewing this person's screens read-only. Nothing can be sent or changed from here. Go back to your console to make changes.";

/** Answered as if done, and nothing changes: opening a thread must not mark it read for the person. */
const RECEIPTS = [/^\/api\/messaging\/messages\/mark-read$/, /^\/api\/messaging\/messages\/delivered$/];

/** Still allowed in a borrowed session: the way back and signing out. */
const VIEW_AS_EXITS = [/^\/api\/dev\/impersonate\/stop$/, /^\/api\/logout$/, /^\/api\/session\/(lock|unlock-pin|heartbeat)$/];

export function viewAsGate(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const path = gatePath(req);
    if (isReadRequest(req.method, path)) return next();
    if (!path.startsWith("/api/")) return next();
    if (!sessionIsBorrowed(req.session)) return next();
    if (VIEW_AS_EXITS.some((re) => re.test(path))) return next();
    if (RECEIPTS.some((re) => re.test(path))) return res.status(204).end();
    return res.status(403).json({ error: "view_only", message: VIEW_ONLY_MESSAGE });
  };
}
