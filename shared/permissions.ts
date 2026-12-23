/**
 * The capability table — the ONE place that says what each of the six roles
 * may do. The "Roles & permissions" screen is generated from it
 * (GET /api/permissions), and tests/permissions-matrix.test.ts signs in as
 * every role and calls each capability's `routes` on the real app: if a
 * route's role guard changes without this table (or the table without the
 * route), that test fails. So the screen cannot drift from the code.
 *
 * `roles` is what the CODE allows — the ceiling. A hospital can only ever be
 * NARROWER than this: for the capabilities marked `restrictable`, the
 * operator (any organization) or the hospital's own director may REMOVE the
 * capability from a role for that organization (server/capabilities.ts). A
 * role in `locked` can never have it removed — the developer always, and the
 * hospitalist director, who administers the organization. Nothing here can
 * grant a role something the code does not.
 */
import { ROLES, type Role } from "./schema.js";

export type CapabilityGroup = "Admissions & patients" | "Communication" | "Reports & compliance" | "Administration" | "Platform";

export interface CapabilityRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** An Express path; `:id`-style segments are filled with a number by the test. */
  path: string;
  /** Feature modules that must be on for the route to be served at all. */
  modules?: readonly string[];
}

export interface CapabilityDef {
  id: string;
  group: CapabilityGroup;
  label: string;
  /** One plain sentence: what the role can do. */
  does: string;
  /** Roles the route guards allow. */
  roles: readonly Role[];
  /** Routes that enforce it; every one is checked against `roles` by the test. */
  routes: readonly CapabilityRoute[];
  /** May an organization remove this from a role? Enforced by requireCapability on `routes`. */
  restrictable?: boolean;
  /** Roles that can never lose it (only meaningful when `restrictable`). */
  locked?: readonly Role[];
}

const ADMIN: readonly Role[] = ["director", "er_director", "developer"];
const DIRECTOR_ONLY: readonly Role[] = ["director", "developer"];
const EVERYONE: readonly Role[] = [...ROLES];
const LOCKED: readonly Role[] = ["director", "developer"];

export const CAPABILITIES: readonly CapabilityDef[] = [
  // ── Admissions & patients ────────────────────────────────────────────────
  {
    id: "admission.send", group: "Admissions & patients", label: "Send an admission",
    does: "Admit a patient and route the request to the next hospitalist in rotation.",
    roles: ["er_doctor", "er_director", "director", "developer"],
    routes: [{ method: "POST", path: "/api/assignments", modules: ["routing.assignments"] }],
  },
  {
    id: "admission.respond", group: "Admissions & patients", label: "Accept or decline an admission",
    does: "Answer an admission request sent to them.",
    roles: ["hospitalist", "director", "developer"],
    routes: [
      { method: "PATCH", path: "/api/assignments/:id/accept", modules: ["routing.assignments"] },
      { method: "PATCH", path: "/api/assignments/:id/reject", modules: ["routing.assignments"] },
    ],
  },
  {
    id: "admission.reassign", group: "Admissions & patients", label: "Reassign an admission",
    does: "Move a pending admission to another hospitalist.",
    roles: ["director", "er_director", "er_doctor", "developer"],
    routes: [{ method: "PATCH", path: "/api/assignments/:id/reassign", modules: ["routing.assignments"] }],
  },
  {
    id: "admission.cancel", group: "Admissions & patients", label: "Cancel an admission",
    does: "Withdraw an admission request.",
    roles: DIRECTOR_ONLY,
    routes: [{ method: "PATCH", path: "/api/assignments/:id/cancel", modules: ["routing.assignments"] }],
  },
  {
    id: "patient.boardEdit", group: "Admissions & patients", label: "Edit a patient's details",
    does: "Change a patient row on the patient board. An ER physician only corrects room, complaint and ESI on their own patient while its request is still waiting.",
    roles: ["director", "er_director", "er_doctor"],
    routes: [
      { method: "PATCH", path: "/api/patients/:id" },
    ],
  },
  {
    id: "patient.boardRemove", group: "Admissions & patients", label: "Remove a patient from the board",
    does: "Take a patient row off the patient board.",
    roles: ["director", "er_director"],
    routes: [
      { method: "DELETE", path: "/api/patients/:id" },
    ],
  },
  {
    id: "patient.discharge", group: "Admissions & patients", label: "Discharge a patient",
    does: "Mark a patient discharged (a hospitalist: their own patients, and those of an off-shift colleague they are covering) and undo it within a day.",
    roles: ["hospitalist", "director", "er_director"],
    routes: [
      { method: "POST", path: "/api/patients/:id/discharge" },
      { method: "POST", path: "/api/patients/:id/undo-discharge" },
    ],
    restrictable: true, locked: LOCKED,
  },
  {
    id: "patient.purge", group: "Admissions & patients", label: "Clear old patients",
    does: "Permanently remove old patients with their assignments and consults.",
    roles: ADMIN,
    routes: [{ method: "POST", path: "/api/maintenance/purge", modules: ["ops.retention"] }],
    restrictable: true, locked: LOCKED,
  },
  // ── Communication ────────────────────────────────────────────────────────
  {
    id: "broadcast.send", group: "Communication", label: "Send a broadcast",
    does: "Send an emergency broadcast to the whole organization or to chosen roles.",
    roles: ADMIN,
    routes: [{ method: "POST", path: "/api/broadcasts", modules: ["broadcasts"] }],
    restrictable: true, locked: LOCKED,
  },
  {
    id: "codes.activate", group: "Communication", label: "Activate a code",
    does: "Start a code protocol (Code Stroke, Code STEMI, …), which alerts the team on call.",
    roles: EVERYONE,
    routes: [{ method: "POST", path: "/api/codes/activate", modules: ["codes.protocols"] }],
    restrictable: true, locked: LOCKED,
  },
  {
    id: "codes.manage", group: "Communication", label: "Edit code protocols",
    does: "Create, change and remove the organization's code protocols.",
    roles: ADMIN,
    routes: [{ method: "POST", path: "/api/codes/protocols", modules: ["codes.protocols"] }],
  },
  {
    id: "handoff.notes", group: "Communication", label: "Write hand-off notes",
    does: "Write and acknowledge the per-patient note for the next physician.",
    roles: ["hospitalist", "director"],
    routes: [{ method: "PUT", path: "/api/handoffs/:id", modules: ["shift.handoffNotes"] }],
  },
  // ── Reports & compliance ─────────────────────────────────────────────────
  {
    id: "reports.run", group: "Reports & compliance", label: "Run reports",
    does: "Run the built-in and saved reports on screen.",
    roles: EVERYONE,
    routes: [{ method: "POST", path: "/api/reporting/run", modules: ["ops.reports"] }],
  },
  {
    id: "reports.export", group: "Reports & compliance", label: "Export a report as a file",
    does: "Download a report as a CSV file.",
    roles: EVERYONE,
    routes: [{ method: "POST", path: "/api/reporting/export", modules: ["ops.reports"] }],
    restrictable: true, locked: LOCKED,
  },
  {
    id: "analytics.view", group: "Reports & compliance", label: "See operations analytics",
    does: "See response times, volumes and message analytics for the organization.",
    roles: ADMIN,
    routes: [
      { method: "GET", path: "/api/reports/ops", modules: ["ops.analytics"] },
      { method: "GET", path: "/api/metrics/comms", modules: ["ops.analytics"] },
    ],
  },
  {
    id: "audit.view", group: "Reports & compliance", label: "See the organization's audit trail",
    does: "Read the audit trail, the PHI-access log and the compliance monitor.",
    roles: ADMIN,
    routes: [
      { method: "GET", path: "/api/audit" },
      { method: "GET", path: "/api/compliance/status" },
    ],
  },
  {
    id: "audit.export", group: "Reports & compliance", label: "Export the audit trail",
    does: "Download the organization's audit trail or PHI-access log as a file.",
    roles: ADMIN,
    routes: [{ method: "GET", path: "/api/audit/export?trail=audit&scope=org" }],
    restrictable: true, locked: LOCKED,
  },
  {
    id: "compliance.evidence", group: "Reports & compliance", label: "Export the compliance evidence pack",
    does: "Download the auditor evidence pack (control results and attestations; no PHI).",
    roles: ADMIN,
    routes: [{ method: "GET", path: "/api/compliance/evidence" }],
    restrictable: true, locked: LOCKED,
  },
  // ── Administration ───────────────────────────────────────────────────────
  {
    id: "staff.add", group: "Administration", label: "Add accounts",
    does: "Create an account for a clinician or staff member (an ER director: ER physicians only).",
    roles: ADMIN,
    routes: [{ method: "POST", path: "/api/director/hospitalists" }],
    restrictable: true, locked: LOCKED,
  },
  {
    id: "staff.manage", group: "Administration", label: "Manage accounts",
    does: "See the organization's accounts, deactivate or reactivate one, and reset a password.",
    roles: ADMIN,
    routes: [{ method: "GET", path: "/api/accounts" }],
  },
  {
    id: "registrations.review", group: "Administration", label: "Review sign-up requests",
    does: "Approve or deny people who asked for an account.",
    roles: ADMIN,
    routes: [{ method: "GET", path: "/api/registrations" }],
  },
  {
    id: "rotation.manage", group: "Administration", label: "Manage the rotation",
    does: "Set the rotation order, who is working, caps and shifts.",
    roles: DIRECTOR_ONLY,
    routes: [
      { method: "PATCH", path: "/api/hospitalists/rotation-order" },
      { method: "POST", path: "/api/round-robin/reset" },
    ],
  },
  {
    id: "org.settings", group: "Administration", label: "Change organization settings",
    does: "Change the organization's rules, message retention, on-call source and integrations.",
    roles: DIRECTOR_ONLY,
    routes: [
      { method: "PATCH", path: "/api/settings/org" },
      { method: "PATCH", path: "/api/org/config" },
      { method: "PATCH", path: "/api/integrations/:integrationId" },
    ],
  },
  {
    id: "org.signin", group: "Administration", label: "Set sign-in and security controls",
    does: "Session policy, password policy, MFA scope, network restriction, single sign-on and SCIM tokens.",
    roles: DIRECTOR_ONLY,
    routes: [
      { method: "GET", path: "/api/org/security" },
      { method: "GET", path: "/api/org/session-policy", modules: ["enterprise.sessionPolicy"] },
      { method: "GET", path: "/api/org/sso", modules: ["enterprise.sso"] },
      { method: "GET", path: "/api/org/scim-tokens", modules: ["enterprise.scim"] },
      { method: "PUT", path: "/api/permissions/restrictions" },
    ],
  },
  // ── Platform ─────────────────────────────────────────────────────────────
  {
    id: "platform.modules", group: "Platform", label: "Switch feature modules",
    does: "Turn a feature module on or off for an organization, or for all of them.",
    roles: ["developer"],
    routes: [
      { method: "PATCH", path: "/api/dev/modules/:orgId" },
      { method: "POST", path: "/api/dev/modules-all" },
    ],
  },
  {
    id: "platform.operate", group: "Platform", label: "Operate the platform",
    does: "See every organization and its users, read any organization's audit trail, sign an organization out, and send a platform notice.",
    roles: ["developer"],
    routes: [
      { method: "GET", path: "/api/dev/users" },
      { method: "GET", path: "/api/dev/audit" },
      { method: "POST", path: "/api/dev/organizations/:id/sessions/revoke-all" },
      { method: "POST", path: "/api/dev/broadcasts" },
    ],
  },
];

export const CAPABILITY_IDS: readonly string[] = CAPABILITIES.map((c) => c.id);
const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

export function capabilityDef(id: string): CapabilityDef | undefined {
  return BY_ID.get(id);
}

/** Roles an organization may remove this capability from (empty when it is not restrictable). */
export function removableRoles(def: CapabilityDef): Role[] {
  if (!def.restrictable) return [];
  const locked = new Set<Role>(def.locked ?? LOCKED);
  locked.add("developer");
  return def.roles.filter((r) => !locked.has(r));
}

/** Stored shape: { [capabilityId]: roles it was removed from }. */
export type CapabilityRestrictions = Record<string, Role[]>;

/**
 * Read a stored restriction map defensively: unknown capabilities, roles the
 * code does not allow anyway, and locked roles are dropped — so a stored row
 * can never widen access or lock an administrator out.
 */
export function normalizeRestrictions(raw: unknown): CapabilityRestrictions {
  const out: CapabilityRestrictions = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
    const def = BY_ID.get(id);
    if (!def || !Array.isArray(list)) continue;
    const removable = removableRoles(def);
    const roles = removable.filter((r) => list.includes(r));
    if (roles.length) out[id] = roles;
  }
  return out;
}

/** The roles that hold a capability in an organization with these restrictions. */
export function effectiveRoles(def: CapabilityDef, restrictions: CapabilityRestrictions): Role[] {
  const removed = new Set(restrictions[def.id] ?? []);
  return def.roles.filter((r) => !removed.has(r));
}
