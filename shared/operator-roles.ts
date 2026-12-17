/**
 * Operator roles: what each DocTurn staff account (role `developer`, the
 * platform organization's people) may do in the owner's console.
 *
 * The SERVER enforces this table on every /api/dev*, /api/accounts and
 * billing route (server/operator-gate.ts); the console only uses it to hide
 * buttons a role could not use anyway.
 *
 *   owner     everything, and the only role that may manage operators
 *   billing   customers' contracts, invoices, payments and website requests;
 *             the hospital list read-only
 *   support   find people, reset a password or two-step sign-in, sign people
 *             out, view a hospital's settings, view a person's screens
 *             read-only; no billing changes, no deletes, no feature changes
 *   readonly  sees what an operator sees, minus personal contact details;
 *             changes nothing
 */

export const OPERATOR_ROLES = ["owner", "billing", "support", "readonly"] as const;
export type OperatorRole = (typeof OPERATOR_ROLES)[number];

export const OPERATOR_ROLE_LABEL: Record<OperatorRole, string> = {
  owner: "Owner",
  billing: "Billing",
  support: "Support",
  readonly: "Read-only",
};

export const OPERATOR_ROLE_SUMMARY: Record<OperatorRole, string> = {
  owner: "Everything, including adding and removing operators.",
  billing: "Contracts, invoices, payments and website requests. Sees the hospital list but cannot change it.",
  support: "Finds people, resets passwords and two-step sign-in, signs people out, views a hospital's settings and views a person's screens read-only. No billing changes, deletes or feature changes.",
  readonly: "Sees everything an operator sees except personal contact details. Changes nothing.",
};

export const OPERATOR_CAPABILITIES = [
  "console.read", // the home page and one's own operator info
  "hospitals.read",
  "hospitals.write", // create, edit, suspend, settings, security set-up
  "hospitals.features", // switch features on or off
  "hospitals.delete", // export for hand-back, schedule or cancel deletion
  "people.read",
  "people.support", // reset password / two-step, sign out
  "people.write", // add, edit, deactivate, change role, delete
  "viewAs",
  "billing.read",
  "billing.write",
  "website.read",
  "website.write",
  "audit.read",
  "system.read",
  "platform.write", // platform-wide switches, notices, sign everyone out, demo access
  "operators.manage",
] as const;
export type OperatorCapability = (typeof OPERATOR_CAPABILITIES)[number];

const READS: OperatorCapability[] = [
  "console.read",
  "hospitals.read",
  "people.read",
  "billing.read",
  "website.read",
  "audit.read",
  "system.read",
];

export const OPERATOR_GRANTS: Record<OperatorRole, readonly OperatorCapability[]> = {
  owner: OPERATOR_CAPABILITIES,
  billing: ["console.read", "hospitals.read", "billing.read", "billing.write", "website.read", "website.write"],
  support: [
    "console.read",
    "hospitals.read",
    "people.read",
    "people.support",
    "viewAs",
    "billing.read",
    "audit.read",
    "system.read",
  ],
  readonly: READS,
};

export function isOperatorRole(v: unknown): v is OperatorRole {
  return typeof v === "string" && (OPERATOR_ROLES as readonly string[]).includes(v);
}

/**
 * The operator role a user account acts with. A developer account with no
 * stored role gets the least power (read-only): the database migration gives
 * every operator that existed before roles were introduced the Owner role, and
 * every account created since carries one, so this only guards a row written
 * some other way.
 */
export function operatorRoleOf(u: { role?: string | null; operatorRole?: string | null } | null | undefined): OperatorRole | null {
  if (!u || u.role !== "developer") return null;
  return isOperatorRole(u.operatorRole) ? u.operatorRole : "readonly";
}

export function operatorCan(role: OperatorRole | null, cap: OperatorCapability): boolean {
  if (!role) return false;
  return OPERATOR_GRANTS[role].includes(cap);
}

/** Read-only operators do not see personal contact details. */
export function operatorSeesContactDetails(role: OperatorRole | null): boolean {
  return role !== null && role !== "readonly";
}
