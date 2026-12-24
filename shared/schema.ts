import { relations, sql } from "drizzle-orm";
import { OPERATOR_ROLES } from "./operator-roles.js";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { z } from "zod";
import { MODULE_IDS } from "./modules.js";

/* ────────────────────────────────────────────────────────────────────────────
 * Enums (text columns with a fixed value set). `er_doctor` is canonical.
 * ──────────────────────────────────────────────────────────────────────────── */

export const ROLES = [
  "director",
  "er_director",
  "er_doctor",
  "hospitalist",
  // Nurses, technologists, pharmacists and other non-physician staff. They
  // message, see the on-call board, follow admissions and codes, and take
  // part in a code — and never route, accept or manage anything.
  "staff",
  "developer",
] as const;
export type Role = (typeof ROLES)[number];

export const ASSIGNMENT_STATUS = [
  "pending",
  "accepted",
  "rejected",
  "expired",
  "cancelled",
] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUS)[number];

export const ASSIGNMENT_VIA = ["round_robin", "manual"] as const;
export const PATIENT_STATUS = [
  "waiting",
  "assigned",
  "admitted",
  "discharged",
] as const;
export const CONVERSATION_TYPE = ["direct", "group", "emergency"] as const;
export const SHIFT_TYPE = ["day", "night", "swing"] as const;
export const RISK_LEVEL = ["low", "medium", "high"] as const;
export const SETTING_SCOPE = ["org", "user"] as const;
export const CREDENTIAL = ["MD", "DO", "NP", "PA", "RN"] as const;
// "acknowledged" = the consultant has seen it and will call / see the patient
// (an answer, but not yet an acceptance); "cancelled" = withdrawn by the
// requester or a director (kept, so the people involved can be told).
export const CONSULT_STATUS = ["requested", "acknowledged", "accepted", "declined", "active", "closed", "cancelled"] as const;
export const CONSULT_URGENCY = ["routine", "urgent", "stat"] as const;
/** "alerted": a signed-in account was told. "not_alerted": nobody was — call the service. */
export const CONSULT_DELIVERY = ["alerted", "not_alerted"] as const;

/**
 * Critical-results alert routing (services/critical-results.ts). A lab or
 * imaging result flagged critical/panic or significant is routed to the
 * patient's responsible clinician with guaranteed acknowledgement + escalation.
 */
export const RESULT_MODALITY = ["lab", "imaging", "micro", "cardiology", "pathology", "other"] as const;
/** "critical" = panic/critical value; "significant" = notable but not panic. */
export const RESULT_CRITICALITY = ["critical", "significant"] as const;
export const CRITICAL_RESULT_STATUS = ["pending", "acknowledged"] as const;
/** How the responsible clinician was resolved (ids/enums only — never PHI). */
export const RESULT_ROUTING = ["care_team", "covering", "director_fallback", "none"] as const;
/**
 * The ingress that produced the event. A real HL7v2/FHIR feed stays GATED
 * behind credentials/BAA and is NOT shipped here; only the labeled injector.
 */
export const RESULT_SOURCE = ["simulated", "manual"] as const;
export const BROADCAST_SEVERITY = ["info", "urgent", "critical"] as const;
/**
 * The roles a broadcast can be addressed to (FR-6.5). A broadcast with no
 * audience (null) goes to everyone in the org; otherwise only to the org's
 * active accounts holding one of these roles when it is sent.
 */
export const BROADCAST_AUDIENCE = ["hospitalist", "er_doctor", "er_director", "director", "staff"] as const;
export type BroadcastAudienceRole = (typeof BROADCAST_AUDIENCE)[number];
export const REGISTRATION_STATUS = ["pending", "approved", "rejected"] as const;

/* Billing (docs/BILLING.md). Kept here with the other enums so shared/billing.ts
 * can re-export them without a circular import. */
export const CONTRACT_TERMS = ["monthly", "annual"] as const;
export const CONTRACT_STATUSES = ["trial", "active", "past_due", "cancelled", "expired"] as const;
export const INVOICE_STATUSES = ["draft", "issued", "paid", "void"] as const;
/** ISO 4217, upper case. A contract's currency is fixed. */
export const BILLING_CURRENCIES = ["USD", "CAD", "EUR", "GBP"] as const;

/**
 * Roles a stranger may REQUEST through the public self-registration form.
 * Privileged roles (director, er_director, developer) are never
 * self-requested: an existing director/ER director provisions them through
 * POST /api/director/hospitalists, or the platform operator through
 * /api/dev/users — both authenticated, audited, and with a one-time password.
 */
export const SELF_REGISTRABLE_ROLES = ["hospitalist", "er_doctor"] as const;
export type SelfRegistrableRole = (typeof SELF_REGISTRABLE_ROLES)[number];

/**
 * Org code of the platform/operator tenant (seeded by server/seed.ts). It holds
 * the cross-tenant root account and never accepts public self-registration.
 */
export const PLATFORM_ORG_CODE = "DOCTURN";
/** Where an org stands on a MANUAL compliance control it must attest to. */
export const ATTESTATION_STATUS = [
  "met",
  "not_met",
  "in_progress",
  "na",
] as const;
export type AttestationStatus = (typeof ATTESTATION_STATUS)[number];

/* ────────────────────────────────────────────────────────────────────────────
 * Core tables — almost every table carries organization_id (the tenant boundary).
 * ──────────────────────────────────────────────────────────────────────────── */

export const organizations = pgTable("organizations", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  code: text("code").notNull().unique(),
  city: text("city"),
  state: text("state"),
  timezone: text("timezone").notNull().default("America/New_York"),
  assignmentTimeoutMin: integer("assignment_timeout_min").notNull().default(10),
  roundRobinShiftTypes: jsonb("round_robin_shift_types")
    .$type<string[]>()
    .notNull()
    .default(sql`'["day","night"]'::jsonb`),
  rotationMode: text("rotation_mode", { enum: ["lowest_census", "sequential"] })
    .notNull()
    .default("lowest_census"),
  rotationIndex: integer("rotation_index").notNull().default(0),
  // Operator suspension (developer console → Organizations). While set, nobody
  // in the org can sign in, its sessions do not resolve and its SCIM / ADT
  // tokens are refused (server/org-suspension.ts). The reason is the
  // operator's own short note — never PHI.
  suspendedAt: timestamp("suspended_at"),
  suspendedReason: text("suspended_reason"),
  // Scheduled deletion (owner's console → hospital → Danger zone). The
  // hospital is suspended at once; at `deletion_due_at` its clinical data is
  // erased (invoices, payments and the audit of the deletion are kept in the
  // retained archives). Cancellable until then. NULL = not scheduled.
  deletionScheduledAt: timestamp("deletion_scheduled_at"),
  deletionDueAt: timestamp("deletion_due_at"),
  deletionRequestedBy: integer("deletion_requested_by"),
});

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role", { enum: ROLES }).notNull(),
    displayName: text("display_name").notNull(),
    credential: text("credential", { enum: CREDENTIAL }),
    // What the person does, as the hospital words it ("Charge nurse, ED").
    // Shown beside their name; carries no permission.
    jobTitle: text("job_title"),
    phone: text("phone"),
    twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
    // Set on every provisioned / admin-reset account: the one-time credential
    // must be replaced before anything but /api/user, /api/logout and
    // /api/account/password works (server/auth.ts passwordChangeGate).
    mustChangePassword: boolean("must_change_password").notNull().default(false),
    // Workforce termination (HIPAA §164.308(a)(3)(ii)(C)): a disabled account
    // cannot sign in and its live sessions stop deserialising immediately.
    disabledAt: timestamp("disabled_at"),
    // Session generation marker. Every login stamps this value into the session
    // (server/auth.ts serializeUser); a self-service change or an administrative
    // reset moves it, so every OTHER session of the user stops deserialising and
    // its WebSocket is closed. NULL = never changed since provisioning.
    passwordChangedAt: timestamp("password_changed_at"),
    // "Sign out everywhere" (E2, module enterprise.sessionPolicy): every
    // session issued BEFORE this moment stops resolving — the same rule as
    // the platform-wide sign-out, per user. Deliberately a column on the user
    // row, not a decision recorded in `user_sessions`: it is then enforced by
    // server/auth.ts resolveSessionUser on every HTTP request and every
    // socket upgrade, on every instance, whatever the module is set to
    // afterwards. NULL = never.
    sessionsRevokedAt: timestamp("sessions_revoked_at"),
    // The first time this person really signed in (password, second factor
    // or single sign-on — never the operator's borrowed session). Billing
    // counts an account as a seat only once this is set (docs/BILLING.md §2):
    // an account nobody has ever used — a schedule-sync import, an invite
    // never taken up — is not charged for. NULL = never signed in.
    firstSignedInAt: timestamp("first_signed_in_at"),
    // Operator role (shared/operator-roles.ts) for a `developer` account:
    // owner | billing | support | readonly. NULL for everyone else.
    operatorRole: text("operator_role"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    usernamePerOrg: uniqueIndex("users_org_username_uniq").on(
      t.organizationId,
      t.username,
    ),
    // Usernames are case-insensitive (server/usernames.ts, A.CON-SHO-12/57):
    // one account per (org, lower(username)). Mirrored in server/db.ts, which
    // also repairs pre-existing case variants before building it.
    usernameCiPerOrg: uniqueIndex("users_org_username_ci_uniq").on(
      t.organizationId,
      sql`lower(${t.username})`,
    ),
  }),
);

export const hospitalists = pgTable("hospitalists", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  specialty: text("specialty").notNull().default("General"),
  currentPatientCount: integer("current_patient_count").notNull().default(0),
  patientCap: integer("patient_cap").notNull().default(12),
  rotationOrder: integer("rotation_order").notNull().default(0),
  working: boolean("working").notNull().default(false),
  shiftType: text("shift_type", { enum: SHIFT_TYPE }).notNull().default("day"),
  // Director's "Rotation / Off" switch: an on-shift provider can be taken out
  // of round-robin (never previewed, picked or cap-relieved) while staying on
  // shift for manual assignment and on-call (services/rotation.ts routablePool).
  inRotation: boolean("in_rotation").notNull().default(true),
  // A consultant (specialist): answers consults for a service and is NEVER
  // offered an admission — not by round-robin, not by a manual assign, not as
  // "Next hospitalist" (services/rotation.ts routablePool, assignments.ts
  // assertCanReceive).
  consultantOnly: boolean("consultant_only").notNull().default(false),
});

export const patients = pgTable("patients", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  initials: text("initials").notNull(),
  roomNumber: text("room_number"),
  issueSummary: text("issue_summary").notNull().default(""),
  specialty: text("specialty"),
  department: text("department"),
  // ESI triage level 1–5 (1 = resuscitation, 5 = non-urgent); null = unset.
  acuity: integer("acuity"),
  status: text("status", { enum: PATIENT_STATUS }).notNull().default("waiting"),
  erDoctorId: integer("er_doctor_id").references(() => users.id),
  assignedHospitalistId: integer("assigned_hospitalist_id").references(
    () => hospitalists.id,
  ),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // EHR identifier (MRN / CSN) for "Open in EHR" deep links. PHI: resolved
  // server-side only (GET /api/patients/:id/ehr-link) and never included in
  // push, SMS or WebSocket payloads.
  ehrId: text("ehr_id"),
  // Identity (module patients.identity). PHI: shown on patient rows to the
  // organization's own signed-in staff, and NEVER put in a push, a text
  // message, a realtime frame, an audit detail or a log line.
  fullName: text("full_name"),
  dateOfBirth: text("date_of_birth"), // YYYY-MM-DD
  mrn: text("mrn"),
  // "manual" (typed in DocTurn) or "adt" (arrived on the EHR admission feed).
  // A patient from the feed stays until the EHR says they were discharged.
  source: text("source").notNull().default("manual"),
  // Set by the charge nurse / staff once a bed is ready for the patient.
  bedUnit: text("bed_unit"),
  bedReadyAt: timestamp("bed_ready_at"),
  bedReadyBy: integer("bed_ready_by"),
  // When the directors were alerted that this admission is stuck (declined
  // or unanswered twice, or nobody left to ask). Once per patient.
  escalatedAt: timestamp("escalated_at"),
  // When the patient was discharged (in the app or by the EHR feed). Lets a
  // mistaken discharge be undone while the record is still here.
  dischargedAt: timestamp("discharged_at"),
  // A consult without an admission (see createPatientSchema.consultOnly).
  consultOnly: boolean("consult_only").notNull().default(false),
  // The sending screen's one-time key for "create and route" (POST
  // /api/admissions): a resend after a lost answer finds this patient instead
  // of entering them twice. Unique per organization.
  requestKey: text("request_key"),
  // Held: every hospitalist on a round-robin shift was at their cap when this
  // admission was sent (or handed back), so nobody is being asked. Caps are
  // never raised for it; the directors are alerted and decide. Cleared by the
  // next request made for the patient (storage.createAssignment).
  noRoomAt: timestamp("no_room_at"),
});

export const assignments = pgTable("assignments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  patientId: integer("patient_id")
    .notNull()
    .references(() => patients.id),
  hospitalistId: integer("hospitalist_id")
    .notNull()
    .references(() => hospitalists.id),
  erDoctorId: integer("er_doctor_id").references(() => users.id),
  status: text("status", { enum: ASSIGNMENT_STATUS })
    .notNull()
    .default("pending"),
  via: text("via", { enum: ASSIGNMENT_VIA }).notNull().default("round_robin"),
  acceptedByUserId: integer("accepted_by_user_id").references(() => users.id),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  resolvedAt: timestamp("resolved_at"),
  // When the request was accepted. Kept through a later discharge or move,
  // so reports count it as accepted and time-to-accept stays true.
  acceptedAt: timestamp("accepted_at"),
  // Why a request ended when it was not the hospitalist's own answer:
  // ASSIGNMENT_END_REASON. NULL on an expired row = it really timed out.
  endReason: text("end_reason"),
  // Database-held alert chase for a pending request (services/
  // notifications.ts): when to re-push, and when to text. Cleared when done.
  repushDueAt: timestamp("repush_due_at"),
  smsDueAt: timestamp("sms_due_at"),
});

/**
 * Why a request left its provider without them answering it. Reports count an
 * 'expired' request as Unanswered only when it has no end reason.
 */
export const ASSIGNMENT_END_REASON = [
  "discharged", // the patient left (in the app or by the EHR)
  "handed_off", // the doctor ended their shift and handed it on
  "rerouted", // a director or the sender moved it to someone else
  "deactivated", // the doctor's account was deactivated
  "off_shift", // a director took the doctor off shift
  "withdrawn", // the sender (or a director) withdrew the request
  "cancelled", // a director cancelled it
] as const;
export type AssignmentEndReason = (typeof ASSIGNMENT_END_REASON)[number];

/**
 * Admissions ledger: ONE row per patient the first time it is routed to a
 * hospitalist (storage.createAssignment inserts it; a re-route, decline or
 * hand-off is the same admission). It is what "Admissions since last reset"
 * and "Last 24 hours" count, so the counter does not drop when Clear 24h+ /
 * Clear all / Remove admission or the hourly auto-clean sweep deletes the
 * patient and its assignments (A.CON schedule #6). PHI-free on purpose — ids,
 * the route and the time only, no initials, room or complaint — so keeping it
 * after the patient is gone keeps no patient data. patient_id is a plain
 * number (no FK): the patient row may be purged. Removed with the tenant.
 */
export const admissionEvents = pgTable(
  "admission_events",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    patientId: integer("patient_id").notNull(),
    via: text("via", { enum: ASSIGNMENT_VIA }).notNull(),
    firstRoutedAt: timestamp("first_routed_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    patient: uniqueIndex("admission_events_patient_uniq").on(t.patientId),
    orgRouted: index("admission_events_org_routed_idx").on(t.organizationId, t.firstRoutedAt),
  }),
);
export type AdmissionEvent = typeof admissionEvents.$inferSelect;

/* ── Messaging ─────────────────────────────────────────────────────────────── */

export const conversations = pgTable("conversations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  type: text("type", { enum: CONVERSATION_TYPE }).notNull().default("direct"),
  name: text("name"),
  participantIds: jsonb("participant_ids").$type<number[]>().notNull(),
  // Patient-linked thread: the care-team conversation for one patient.
  patientId: integer("patient_id").references(() => patients.id),
  // Who created a group (they, or a director in it, may change its members).
  // NULL for direct threads and for groups created before this column.
  createdByUserId: integer("created_by_user_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const messages = pgTable("messages", {
  id: serial("id").primaryKey(),
  conversationId: integer("conversation_id")
    .notNull()
    .references(() => conversations.id),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  senderId: integer("sender_id")
    .notNull()
    .references(() => users.id),
  content: text("content").notNull(),
  // routine | urgent | stat — STAT messages demand an explicit acknowledgement
  // (see messageDeliveryStatus.acknowledgedAt), mirroring clinical-comms tools.
  priority: text("priority").notNull().default("routine"),
  // Provenance of a forwarded message: where it came from and who wrote it.
  // NULL for an original message. Ids + a display name + a timestamp only.
  forwardedFrom: jsonb("forwarded_from").$type<ForwardedFrom | null>(),
  // The sending device's own id for this message (POST /api/messaging/send
  // clientMessageId). A repeat of the same send — a Retry after the answer was
  // lost — returns the stored copy instead of storing it twice. Unique per
  // sender within the organization; NULL for server-made messages.
  clientMessageId: text("client_message_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  deletedAt: timestamp("deleted_at"),
}, (t) => ({
  // Send idempotency (finding 138); mirrored in server/db.ts.
  clientId: uniqueIndex("messages_client_id_uniq").on(t.organizationId, t.senderId, t.clientMessageId),
  // Thread pages are keyset-paginated by id (A.CON-SHO-65); mirrored in server/db.ts.
  conversationPage: index("messages_conversation_id_idx").on(t.conversationId, t.id),
  // Per-organization usage counts (developer console); mirrored in server/db.ts.
  orgCreated: index("messages_org_created_idx").on(t.organizationId, t.createdAt),
}));

/** Provenance stamped on a forwarded message (see messages.forwardedFrom). */
export interface ForwardedFrom {
  messageId: number;
  senderId: number;
  senderName: string;
  conversationId: number;
  sentAt: string;
}

export const messageDeliveryStatus = pgTable("message_delivery_status", {
  id: serial("id").primaryKey(),
  messageId: integer("message_id")
    .notNull()
    .references(() => messages.id),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  deliveredAt: timestamp("delivered_at"),
  readAt: timestamp("read_at"),
  // Explicit acknowledgement (distinct from read) — required for STAT messages.
  acknowledgedAt: timestamp("acknowledged_at"),
  // Escalation bookkeeping for unacknowledged STATs (set by the sweep so each
  // step fires exactly once): re-alert nudge, then covering-provider escalation.
  realertedAt: timestamp("realerted_at"),
  escalatedAt: timestamp("escalated_at"),
  // Who the escalation step actually handed the message to. NULL after
  // escalatedAt is set = the step ran and there was NO covering provider.
  escalatedToUserId: integer("escalated_to_user_id"),
}, (t) => ({
  // Receipts / unread counts are read per message; mirrored in server/db.ts.
  byMessage: index("message_delivery_status_message_idx").on(t.messageId),
}));

// Message attachments (images + files). SYNTHETIC-DATA PILOT ONLY: bytes live
// inline as base64 in `dataBase64`. Production PHI needs encrypted object storage
// (S3/GCS behind a BAA), AV scanning, and signed-URL fetch — not this inline store.
export const messageAttachments = pgTable("message_attachments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  // NULL until the attachment is linked to a message at send time.
  messageId: integer("message_id").references(() => messages.id),
  uploaderId: integer("uploader_id")
    .notNull()
    .references(() => users.id),
  fileName: text("file_name").notNull(),
  mimeType: text("mime_type").notNull(),
  byteSize: integer("byte_size").notNull(),
  dataBase64: text("data_base64").notNull(),
  // Playback length for audio (voice-message) attachments; NULL for images/docs.
  durationMs: integer("duration_ms"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Canned messages for the composer. ownerUserId NULL = org-wide template
// (directors/developers manage those); otherwise a personal template.
export const messageTemplates = pgTable("message_templates", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  ownerUserId: integer("owner_user_id").references(() => users.id),
  title: text("title").notNull(),
  body: text("body").notNull(),
  priority: text("priority").notNull().default("routine"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/* ── Audit, PHI access & security ──────────────────────────────────────────── */

export const auditLogs = pgTable("audit_logs", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  userId: integer("user_id").references(() => users.id),
  // The REAL operator when `user_id` is a borrowed identity: a developer who
  // entered an impersonated / managed-org session (server/audit.ts merges it
  // from the request context). NULL for an ordinary session. No FK on purpose:
  // the attribution must outlive the operator account and never block a
  // tenant or user delete.
  impersonatorUserId: integer("impersonator_user_id"),
  // The person whose screens an operator was viewing (read-only view-as) when
  // this row was written; `user_id` is then the operator. NULL otherwise.
  subjectUserId: integer("subject_user_id"),
  action: text("action").notNull(),
  resourceType: text("resource_type"),
  resourceId: integer("resource_id"),
  details: jsonb("details").$type<Record<string, unknown>>(),
  riskLevel: text("risk_level", { enum: RISK_LEVEL }).notNull().default("low"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const phiAccessLogs = pgTable("phi_access_logs", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  userId: integer("user_id").references(() => users.id),
  resource: text("resource").notNull(),
  // WHICH record was read. `resource` alone ("conversation-messages") cannot
  // answer §164.528 accounting-of-disclosures or scope a breach; these two ids
  // can. No FK on purpose: the row must outlive the record it refers to (and a
  // tenant deletion), and it must never carry clinical content — ids only.
  resourceId: integer("resource_id"),
  patientId: integer("patient_id"),
  // WHO was really at the keyboard when `user_id` is an impersonated identity
  // (§164.528 names the person, not the borrowed login). NULL otherwise; no FK.
  impersonatorUserId: integer("impersonator_user_id"),
  // The person whose screens the operator was viewing; `user_id` is then the
  // operator. NULL otherwise; no FK.
  subjectUserId: integer("subject_user_id"),
  method: text("method").notNull(),
  ip: text("ip"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/**
 * Six-year compliance archive (§164.316(b)(2)(i)). Audit / PHI-access / security
 * rows are FK-bound to organizations + users, so deleting a tenant would delete
 * exactly the records the rule says must be retained. Before a tenant cascade
 * we copy them here, denormalized to TEXT (org code/name, username, display
 * name) and with NO foreign keys, so the record survives its tenant intact and
 * still answers "who did this, to what, when". Ids/actions only — never PHI.
 */
export const retainedComplianceRecords = pgTable(
  "retained_compliance_records",
  {
    id: serial("id").primaryKey(),
    sourceTable: text("source_table").notNull(),
    sourceId: integer("source_id").notNull(),
    organizationId: integer("organization_id"),
    organizationCode: text("organization_code"),
    organizationName: text("organization_name"),
    userId: integer("user_id"),
    userUsername: text("user_username"),
    userDisplayName: text("user_display_name"),
    action: text("action").notNull(),
    resourceType: text("resource_type"),
    resourceId: integer("resource_id"),
    patientId: integer("patient_id"),
    method: text("method"),
    ip: text("ip"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    riskLevel: text("risk_level").notNull().default("low"),
    occurredAt: timestamp("occurred_at").notNull(),
    archivedAt: timestamp("archived_at").notNull().defaultNow(),
    archivedReason: text("archived_reason").notNull().default("organization_deleted"),
  },
);

export const securityIncidents = pgTable("security_incidents", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  userId: integer("user_id").references(() => users.id),
  type: text("type").notNull(),
  severity: text("severity", { enum: RISK_LEVEL }).notNull().default("medium"),
  description: text("description").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/* ── Configuration (C1–C3) ─────────────────────────────────────────────────── */

export const orgSettings = pgTable(
  "org_settings",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    key: text("key").notNull(),
    value: jsonb("value").$type<unknown>(),
    type: text("type"),
    updatedBy: integer("updated_by").references(() => users.id),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    keyPerOrg: uniqueIndex("org_settings_org_key_uniq").on(
      t.organizationId,
      t.key,
    ),
  }),
);

/**
 * A hospital's OWN credentials for an organization-scope integration (Amion
 * OCS feed, Epic backend app) — see server/integrations/. Write-only from the
 * API: the secret fields are one AES-256-GCM ciphertext (key from the
 * INTEGRATION_KEY env, AAD = org + integration + key version, so a row cannot
 * be replayed under another tenant). `summary` holds NON-secret display fields
 * only (e.g. the FHIR host). `updated_by` deliberately has no foreign key so a
 * credential row never blocks deleting a user or a tenant; the tenant cascade
 * (storage.deleteOrganization) removes the org's rows. Mirrored in
 * server/db.ts SCHEMA_SQL.
 */
export const orgIntegrationCredentials = pgTable(
  "org_integration_credentials",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    integrationId: text("integration_id").notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    summary: jsonb("summary").$type<Record<string, string>>(),
    updatedBy: integer("updated_by"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    perOrg: uniqueIndex("org_integration_credentials_org_integration_uniq").on(
      t.organizationId,
      t.integrationId,
    ),
  }),
);

export const userPreferences = pgTable(
  "user_preferences",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    key: text("key").notNull(),
    value: jsonb("value").$type<unknown>(),
  },
  (t) => ({
    keyPerUser: uniqueIndex("user_prefs_user_key_uniq").on(t.userId, t.key),
  }),
);

export const featureFlags = pgTable(
  "feature_flags",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    flag: text("flag").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    variant: text("variant"),
  },
  (t) => ({
    flagPerOrg: uniqueIndex("feature_flags_org_flag_uniq").on(
      t.organizationId,
      t.flag,
    ),
  }),
);

export const suggestions = pgTable("suggestions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  scope: text("scope", { enum: SETTING_SCOPE }).notNull().default("org"),
  key: text("key").notNull(),
  proposedValue: jsonb("proposed_value").$type<unknown>(),
  evidence: text("evidence"),
  status: text("status", { enum: ["pending", "accepted", "dismissed"] })
    .notNull()
    .default("pending"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/* ── MFA (M9) ──────────────────────────────────────────────────────────────── */

export const mfaCredentials = pgTable("mfa_credentials", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  secret: text("secret").notNull(),
  activated: boolean("activated").notNull().default(false),
  // Re-enrolment in progress: the NEW secret waits here until its first code
  // verifies, so the live `secret` keeps protecting sign-in meanwhile.
  pendingSecret: text("pending_secret"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const mfaBackupCodes = pgTable("mfa_backup_codes", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  codeHash: text("code_hash").notNull(),
  usedAt: timestamp("used_at"),
});

/* ── v2: care teams & patient board ────────────────────────────────────────── */

export const careTeamMembers = pgTable(
  "care_team_members",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    ownerUserId: integer("owner_user_id")
      .notNull()
      .references(() => users.id),
    memberUserId: integer("member_user_id")
      .notNull()
      .references(() => users.id),
    onCall: boolean("on_call").notNull().default(true),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    link: uniqueIndex("care_team_owner_member_uniq").on(
      t.ownerUserId,
      t.memberUserId,
    ),
  }),
);

export const patientConsults = pgTable("patient_consults", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  patientId: integer("patient_id")
    .notNull()
    .references(() => patients.id),
  specialty: text("specialty").notNull(),
  consultantUserId: integer("consultant_user_id").references(() => users.id),
  consultantName: text("consultant_name"),
  status: text("status", { enum: CONSULT_STATUS })
    .notNull()
    .default("requested"),
  respondedAt: timestamp("responded_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // Who asked (told when it is answered, declined, cancelled or unanswered).
  requestedByUserId: integer("requested_by_user_id").references(() => users.id),
  // The catalog service it was sent through (org setting "consultServices").
  serviceId: text("service_id"),
  // Whether anybody with an account was actually told. A consult nobody was
  // alerted for is never shown as an ordinary pending one.
  delivery: text("delivery", { enum: CONSULT_DELIVERY }).notNull().default("alerted"),
  urgency: text("urgency", { enum: CONSULT_URGENCY }).notNull().default("routine"),
  // PHI (free text about the patient): shown in the app to the people
  // involved; NEVER in a push, a realtime frame, a log line or an audit detail.
  reason: text("reason"),
  callbackNumber: text("callback_number"),
  declineReason: text("decline_reason"),
  // Set when the request went to a covering provider: who they cover.
  coverForUserId: integer("cover_for_user_id").references(() => users.id),
  // Sent to every provider of a specialty at once (no named on-call): the
  // first to accept takes it and the others are closed.
  fanout: boolean("fanout").notNull().default(false),
  acknowledgedAt: timestamp("acknowledged_at"),
  // The chase (services/consults.ts): when to re-alert the consultant and
  // when to tell the requester and the directors; each step fires once.
  realertAt: timestamp("realert_at"),
  escalateAt: timestamp("escalate_at"),
  realertedAt: timestamp("realerted_at"),
  escalatedAt: timestamp("escalated_at"),
  // Why a closed / released row ended ("taken" | "released" | "repointed"),
  // and who ended it (the colleague who accepted, the person who cancelled).
  closedReason: text("closed_reason"),
  closedByUserId: integer("closed_by_user_id").references(() => users.id),
  // The last change the requester has not yet seen (a lasting marker on
  // their screen until they dismiss it): accepted | acknowledged | declined |
  // cancelled | repointed | released | no_answer | sent_to_backup.
  requesterNotice: text("requester_notice"),
  // The sending screen's one-time key and this row's place in that send (one
  // send can alert several people): a resend after a lost answer finds these
  // rows instead of asking again. Unique per organization.
  requestKey: text("request_key"),
  requestSeq: integer("request_seq"),
});

/**
 * Critical lab / radiology results that must reach the responsible clinician
 * with a guaranteed acknowledgement, then escalate if unanswered. The RESULT
 * VALUE and any free-text note are PHI: they live here, server-side, and are
 * read only through an audited, access-controlled endpoint — never placed in a
 * push, a realtime frame, a log line or an audit detail. The alert carries ids
 * and coded fields (modality / criticality) only.
 */
export const criticalResults = pgTable("critical_results", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  // Resolved patient when the MRN matched; null when it did not (the result is
  // still kept and routed to the directors — never dropped).
  patientId: integer("patient_id").references(() => patients.id),
  // The reference the feed carried, so an unresolved result can still be
  // matched by hand. An MRN is an identifier: kept server-side, never in a frame.
  mrn: text("mrn"),
  // Minimum-necessary recognition data when there is no patient record yet.
  initials: text("initials"),
  modality: text("modality", { enum: RESULT_MODALITY }).notNull(),
  criticality: text("criticality", { enum: RESULT_CRITICALITY }).notNull().default("critical"),
  // Coded/labelled fields — shown in the in-app list so the clinician can
  // triage which result; kept out of every out-of-app alert.
  testName: text("test_name").notNull(),
  testCode: text("test_code"),
  abnormalFlag: text("abnormal_flag"),
  // PHI — the result value, units, reference range and any note. Read only
  // through the audited detail endpoint (a PHI read over TLS).
  value: text("value"),
  unit: text("unit"),
  referenceRange: text("reference_range"),
  note: text("note"),
  status: text("status", { enum: CRITICAL_RESULT_STATUS }).notNull().default("pending"),
  // The clinician the alert is routed to (null = routed to the directors).
  responsibleUserId: integer("responsible_user_id").references(() => users.id),
  routing: text("routing", { enum: RESULT_ROUTING }).notNull().default("none"),
  // Set when the responsible clinician was away and a covering provider was the
  // real target: who they cover for.
  coverForUserId: integer("cover_for_user_id").references(() => users.id),
  acknowledgedByUserId: integer("acknowledged_by_user_id").references(() => users.id),
  acknowledgedAt: timestamp("acknowledged_at"),
  // The guaranteed-acknowledgement chase (durable: held in the database, so a
  // restart never loses it). Each step fires exactly once.
  realertAt: timestamp("realert_at"),
  escalateAt: timestamp("escalate_at"),
  realertedAt: timestamp("realerted_at"),
  escalatedAt: timestamp("escalated_at"),
  // Who the escalation handed it to (the covering provider, else null = the
  // directors were told).
  escalatedToUserId: integer("escalated_to_user_id").references(() => users.id),
  source: text("source", { enum: RESULT_SOURCE }).notNull().default("simulated"),
  // The feed's own id for this result (accession / message control id):
  // idempotency, so a re-posted event never re-alerts. Unique per org.
  controlId: text("control_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/* ── M11: registration & developer tooling ─────────────────────────────────── */

export const pendingRegistrations = pgTable("pending_registrations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  username: text("username").notNull(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name").notNull(),
  requestedRole: text("requested_role", { enum: ROLES })
    .notNull()
    .default("hospitalist"),
  status: text("status", { enum: REGISTRATION_STATUS })
    .notNull()
    .default("pending"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/**
 * Self-registration requests that name an unknown org code or the platform org
 * (server/auth.ts POST /api/register). They are dropped — never queued — but
 * answered exactly like a real org's, so the endpoint is not an org-code
 * oracle. Only an opaque SHA-256 key of (upper-cased org code, username) is
 * kept, so a re-submission answers 409 request_pending like a real org's would.
 */
export const unroutedRegistrations = pgTable("unrouted_registrations", {
  id: serial("id").primaryKey(),
  requestKey: text("request_key").notNull().unique(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const landingPageSettings = pgTable("landing_page_settings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  heroTitle: text("hero_title").notNull().default("DocTurn"),
  heroSubtitle: text("hero_subtitle").notNull().default(""),
  body: jsonb("body").$type<Record<string, unknown>>(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const contactPageSettings = pgTable("contact_page_settings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  email: text("email").notNull().default(""),
  phone: text("phone").notNull().default(""),
  body: jsonb("body").$type<Record<string, unknown>>(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/* ── M12: resources, scheduling & broadcasts ───────────────────────────────── */

export const departments = pgTable("departments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  code: text("code").notNull(),
  name: text("name").notNull(),
  bedCapacity: integer("bed_capacity").notNull().default(0),
});

export const beds = pgTable("beds", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  departmentId: integer("department_id").references(() => departments.id),
  label: text("label").notNull(),
  occupied: boolean("occupied").notNull().default(false),
});

export const equipment = pgTable("equipment", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  name: text("name").notNull(),
  status: text("status", { enum: ["available", "in_use", "maintenance"] })
    .notNull()
    .default("available"),
});

export const emergencyBroadcasts = pgTable("emergency_broadcasts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  senderId: integer("sender_id")
    .notNull()
    .references(() => users.id),
  message: text("message").notNull(),
  severity: text("severity", { enum: BROADCAST_SEVERITY })
    .notNull()
    .default("urgent"),
  // Who it was addressed to: null = everyone in the org, else the roles
  // (BROADCAST_AUDIENCE) it was sent to.
  audience: jsonb("audience").$type<BroadcastAudienceRole[] | null>(),
  // The recipient set, frozen when it was sent (user ids). The ack tally's
  // denominator and who may acknowledge it. NULL on rows sent before it was
  // stored: those derive it from the roster at send time (broadcasts.ts).
  recipientIds: jsonb("recipient_ids").$type<number[] | null>(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const broadcastAcknowledgments = pgTable("broadcast_acknowledgments", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  broadcastId: integer("broadcast_id")
    .notNull()
    .references(() => emergencyBroadcasts.id),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id),
  acknowledgedAt: timestamp("acknowledged_at").notNull().defaultNow(),
});

/* ── M13: mobile / push ────────────────────────────────────────────────────── */

export const deviceTokens = pgTable(
  "device_tokens",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    token: text("token").notNull(),
    platform: text("platform", { enum: ["ios", "android", "web", "webpush", "expo"] })
      .notNull()
      .default("ios"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    // Whether alerts really reach this device (findings 55 / 88): when the
    // device last (re)registered, and when a push to it last went through or
    // was refused by the push service. Never the payload.
    lastSeenAt: timestamp("last_seen_at"),
    lastSuccessAt: timestamp("last_success_at"),
    lastFailureAt: timestamp("last_failure_at"),
  },
  (t) => ({
    tokenUniq: uniqueIndex("device_tokens_token_uniq").on(t.token),
  }),
);

export const smsHistory = pgTable("sms_history", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  userId: integer("user_id").references(() => users.id),
  toPhone: text("to_phone").notNull(),
  body: text("body").notNull(),
  carrier: text("carrier").notNull().default("console"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/* ── Continuous compliance monitoring ──────────────────────────────────────── */

/**
 * An organization's attestation for ONE control in the compliance catalog
 * (`server/compliance/controls.ts`). Only the controls code CANNOT verify —
 * BAAs, risk analysis, training, drills — are attested here; the automated
 * controls are recomputed from live system state on every read and are never
 * stored. One row per (organization, control).
 */
export const complianceAttestations = pgTable(
  "compliance_attestations",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    controlId: text("control_id").notNull(),
    status: text("status", { enum: ATTESTATION_STATUS })
      .notNull()
      .default("not_met"),
    owner: text("owner"),
    note: text("note"),
    evidenceUrl: text("evidence_url"),
    attestedAt: timestamp("attested_at"),
    reviewDue: timestamp("review_due"),
    updatedBy: integer("updated_by").references(() => users.id),
  },
  (t) => ({
    controlPerOrg: uniqueIndex("compliance_attestations_org_control_uniq").on(
      t.organizationId,
      t.controlId,
    ),
  }),
);

/* ────────────────────────────────────────────────────────────────────────────
 * PerfectServe-parity tables (docs/PERFECTSERVE_PARITY_BLUEPRINT.md). Every
 * row is per-organization AND per-user, same-org validated on write, and
 * cascaded by the tenant delete (server/storage.ts deleteOrganization) and the
 * user delete. Mirrored as idempotent DDL in server/db.ts SCHEMA_SQL.
 * ──────────────────────────────────────────────────────────────────────────── */

export const FAVORITE_TARGET_KINDS = ["user", "role"] as const;
export type FavoriteTargetKind = (typeof FAVORITE_TARGET_KINDS)[number];

/**
 * Directory favorites (module directory.favorites): a person (target_id = the
 * in-org user id, as text) or an on-call role (target_id = the role key
 * resolveOnCallTargets serves). No FK on target_id: a role is not a row, and a
 * favorited user who is deleted is removed by deleteUser.
 */
export const directoryFavorites = pgTable(
  "directory_favorites",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    targetKind: text("target_kind", { enum: FAVORITE_TARGET_KINDS }).notNull(),
    targetId: text("target_id").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    favoriteUniq: uniqueIndex("directory_favorites_uniq").on(
      t.organizationId,
      t.userId,
      t.targetKind,
      t.targetId,
    ),
  }),
);

/**
 * Per-user "Done" state of a conversation (module messaging.done). A thread is
 * done for that user while its newest live message id is <= through_message_id
 * (the newest message when it was marked; NULL = it had none) — a new message
 * re-opens it without any write, and no clock is compared.
 */
export const conversationDone = pgTable(
  "conversation_done",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    conversationId: integer("conversation_id")
      .notNull()
      .references(() => conversations.id),
    doneAt: timestamp("done_at").notNull().defaultNow(),
    throughMessageId: integer("through_message_id"),
  },
  (t) => ({
    donePerUser: uniqueIndex("conversation_done_user_convo_uniq").on(
      t.userId,
      t.conversationId,
    ),
  }),
);

/** Unread-message reminder opt-in (module messaging.unreadReminder). Off by default. */
export const REMINDER_INTERVALS_MIN = [5, 10, 15, 30] as const;
export const userReminderPrefs = pgTable(
  "user_reminder_prefs",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    enabled: boolean("enabled").notNull().default(false),
    intervalMin: integer("interval_min").notNull().default(10),
    /** When the sweep last reminded this user (null: never). */
    lastRemindedAt: timestamp("last_reminded_at"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    reminderPerUser: uniqueIndex("user_reminder_prefs_user_uniq").on(t.userId),
  }),
);

/** The in-app alert tones (generated by WebAudio in the client — no audio files). */
export const ALERT_SOUNDS = ["siren", "alarm", "chime", "ping", "soft", "none"] as const;
export type AlertSound = (typeof ALERT_SOUNDS)[number];
/** What each priority plays while the user has not chosen (a NULL column). */
export const ALERT_SOUND_DEFAULTS = { stat: "siren", urgent: "alarm", routine: "ping" } as const;

/**
 * In-app alert sound per priority (module messaging.alertSounds). NULL = the
 * built-in default tone for that priority. Played by the open app only.
 */
export const userSoundPrefs = pgTable(
  "user_sound_prefs",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    statSound: text("stat_sound"),
    urgentSound: text("urgent_sound"),
    routineSound: text("routine_sound"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    soundPerUser: uniqueIndex("user_sound_prefs_user_uniq").on(t.userId),
  }),
);

/**
 * PIN unlock (module security.pin, default off): a scrypt hash (the password
 * hasher) that re-opens an authenticated, LOCKED session — never a sign-in.
 */
export const userPins = pgTable(
  "user_pins",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    pinHash: text("pin_hash").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    pinPerUser: uniqueIndex("user_pins_user_uniq").on(t.userId),
  }),
);

/**
 * Wrong-PIN counter, one row per (user, SESSION) — the session is identified
 * by a SHA-256 of its id (or of a demo bearer token's connection id), never
 * the id itself. Per session by construction: one session's failures never
 * reset or spend another's. At PIN_MAX_FAILURES the PIN is disabled for that
 * session (disabled_at) and only the password re-opens it.
 */
export const pinUnlockFailures = pgTable(
  "pin_unlock_failures",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    sessionHash: text("session_hash").notNull(),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    disabledAt: timestamp("disabled_at"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    pinFailurePerSession: uniqueIndex("pin_unlock_failures_session_uniq").on(t.userId, t.sessionHash),
  }),
);

/* ────────────────────────────────────────────────────────────────────────────
 * Enterprise readiness (docs/ENTERPRISE_READINESS.md). Every table here is
 * mirrored in server/db.ts SCHEMA_SQL. The per-org ones are cascaded by the
 * tenant delete (storage.deleteOrganization); the per-user one by the user
 * delete as well. `updated_by` / `created_by` deliberately carry NO foreign
 * key (the org_integration_credentials pattern) so a row never blocks a
 * user or tenant delete.
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * Background-job leases (E1 multi-instance safety). One row per job name;
 * an instance runs a tick only after claiming the row
 * (`UPDATE … WHERE lease_until <= NOW()`), so N instances never run the same
 * tick twice and a crashed holder's lease is reclaimed once it lapses.
 * Not tenant data — no organization column.
 */
export const jobLeases = pgTable("job_leases", {
  name: text("name").primaryKey(),
  /** The instance id holding the lease (server/instance.ts), never a secret. */
  holder: text("holder").notNull(),
  leaseUntil: timestamp("lease_until").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  // Outcome of the job's runs (server/services/job-health.ts), shown to the
  // owner under "Needs attention". Times and counts only.
  lastSuccessAt: timestamp("last_success_at"),
  lastFailureAt: timestamp("last_failure_at"),
  failuresSinceSuccess: integer("failures_since_success").notNull().default(0),
  totalFailures: integer("total_failures").notNull().default(0),
});

/**
 * The non-secret half of an SSO connection (sso_connections.role_mapping).
 * `map` is an IdP group / claim VALUE → DocTurn role; `defaultRole` is what
 * someone no mapping matches gets (null = the sign-in is refused, which is
 * how a hospital keeps DocTurn to a named group).
 */
export interface SsoConnectionConfig {
  claim: string;
  defaultRole: string | null;
  map: Record<string, string>;
  scopes: string;
  acrMfaValue: string | null;
}

/**
 * Per-org OIDC single sign-on connection (module enterprise.sso). The client
 * secret (and anything else secret) is ONE AES-256-GCM ciphertext under
 * INTEGRATION_KEY (server/integrations/crypto.ts; AAD binds it to the org).
 * `issuer`, `client_id` and `role_mapping` are non-secret display /
 * routing fields; `sso_required` makes password sign-in refuse for the org.
 */
export const ssoConnections = pgTable(
  "sso_connections",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    issuer: text("issuer").notNull(),
    clientId: text("client_id").notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    /**
     * Non-secret configuration (E2.1): which claim carries the IdP's groups,
     * which value maps to which DocTurn role, the role for everyone else, the
     * scopes to request, and the `acr` value (if any) that the hospital's IdP
     * uses to say "this sign-in was multi-factor".
     */
    roleMapping: jsonb("role_mapping").$type<SsoConnectionConfig>(),
    ssoRequired: boolean("sso_required").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    updatedBy: integer("updated_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    onePerOrg: uniqueIndex("sso_connections_org_uniq").on(t.organizationId),
  }),
);

/**
 * Per-org SCIM 2.0 bearer tokens (module enterprise.scim). Only a SHA-256 of
 * the token is stored; the token itself is shown once at creation. A revoked
 * token keeps its row (revoked_at) for the audit trail.
 */
export const scimTokens = pgTable(
  "scim_tokens",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    tokenHash: text("token_hash").notNull(),
    label: text("label").notNull(),
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at"),
    revokedAt: timestamp("revoked_at"),
  },
  (t) => ({
    hashUniq: uniqueIndex("scim_tokens_hash_uniq").on(t.tokenHash),
    byOrg: index("scim_tokens_org_idx").on(t.organizationId),
  }),
);

/**
 * Password reuse history (org password policy, server/org-security.ts): the
 * scrypt hashes a person's password USED to have, newest last, so a policy
 * with "remember the last N" can refuse one of them. Hashes only — never a
 * password. Rows go with the user (ON DELETE CASCADE).
 */
export const passwordHistory = pgTable(
  "password_history",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    passwordHash: text("password_hash").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    byUser: index("password_history_user_idx").on(t.userId, t.id),
  }),
);

/**
 * Per-org session policy (module enterprise.sessionPolicy). NULL = the
 * platform default (SESSION_POLICY in server/config.ts). One row per org.
 */
export const orgSessionPolicy = pgTable(
  "org_session_policy",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    idleMinutes: integer("idle_minutes"),
    maxConcurrent: integer("max_concurrent"),
    absoluteHours: integer("absolute_hours"),
    updatedBy: integer("updated_by"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    onePerOrg: uniqueIndex("org_session_policy_org_uniq").on(t.organizationId),
  }),
);

/**
 * Live cookie sessions of one user (module enterprise.sessionPolicy). ONE row
 * per express-session id, written the first time that session makes an
 * authenticated request, so every sign-in path (password, second factor, SSO)
 * is covered without each one having to remember. Only a SHA-256 of the
 * session id is stored — the row can never be used to impersonate the
 * session it describes.
 *
 * What it is for: the maximum-concurrent-sessions rule (the oldest live
 * session is evicted, and the evicted row says WHY so the client can show
 * it) and the absolute session lifetime. "Sign out everywhere" does NOT use
 * this table — see users.sessions_revoked_at.
 */
export const userSessions = pgTable(
  "user_sessions",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    /** SHA-256 of the express-session id — never the id itself. */
    sidHash: text("sid_hash").notNull(),
    /**
     * The browser/app the session was opened from, as a raw User-Agent. Kept
     * server-side ONLY so "My devices" can show a sensible label (platform +
     * browser); it is never returned raw to a client — a coarse label is
     * derived from it at read time (server/routes/devices.ts). Not PHI; a
     * read-only operator never receives it (server/operator-gate.ts redacts
     * useragent). Nullable: rows written before this column, or by a transport
     * that sends no User-Agent, carry none.
     */
    userAgent: text("user_agent"),
    /** When this session was first seen: the absolute-lifetime clock. */
    issuedAt: timestamp("issued_at").notNull().defaultNow(),
    /** Touched at most once a minute; a row older than the idle window is dead. */
    lastSeenAt: timestamp("last_seen_at").notNull().defaultNow(),
    revokedAt: timestamp("revoked_at"),
    /** Why it was ended: the reason the client is given. */
    revokedReason: text("revoked_reason"),
  },
  (t) => ({
    sidUniq: uniqueIndex("user_sessions_sid_uniq").on(t.sidHash),
    byUser: index("user_sessions_user_idx").on(t.userId),
  }),
);

/**
 * The display presets a person may choose for themselves over their
 * organization's branding (module platform.userThemes). The ORGANIZATION keeps
 * appName / accent / radius / sidebar / contentWidth and its own `palette`
 * (classic | calm | warm) — "org" means "follow whatever my organization
 * chose", and is the default for everyone.
 *   classic / calm / warm — the three light canvases, picked for yourself
 *   night                 — a true dark canvas
 *   contrast              — high contrast (AA+ on every pair)
 */
export const THEME_PRESETS = ["org", "classic", "calm", "warm", "night", "contrast"] as const;
export type ThemePreset = (typeof THEME_PRESETS)[number];
/** Root text size. `large` scales the whole app up; it is not a font swap. */
export const THEME_TEXT_SIZES = ["default", "large"] as const;
export type ThemeTextSize = (typeof THEME_TEXT_SIZES)[number];
/**
 * The presets that can follow the device's `prefers-color-scheme`: only the
 * two with a light AND a dark reading ("org" → the org palette by day, night
 * by night; "night" → night only while the device is dark). Choosing warm or
 * high contrast is a deliberate choice the device must not override.
 */
export const THEME_FOLLOW_DEVICE_PRESETS = ["org", "night"] as const;
/** What a user sees while they have made no choice (a missing or NULL row). */
export const USER_THEME_DEFAULTS = { preset: "org", textSize: "default", followDevice: false } as const;

/**
 * Per-user display preferences over the org's branding (module
 * platform.userThemes): preset (org / classic / calm / warm / night /
 * contrast), text size (default / large) and whether it follows the device.
 * Not PHI; cleared with the user.
 */
export const userThemePrefs = pgTable(
  "user_theme_prefs",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    preset: text("preset"),
    textSize: text("text_size"),
    followDevice: boolean("follow_device").notNull().default(false),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    onePerUser: uniqueIndex("user_theme_prefs_user_uniq").on(t.userId),
  }),
);

/* ────────────────────────────────────────────────────────────────────────────
 * Billing (docs/BILLING.md). DocTurn the PLATFORM operator bills each tenant
 * hospital. Money is INTEGER CENTS; never a float. No PHI ever reaches these
 * tables: a seat count, a hospital's billing contact and a PO number are the
 * most personal things here.
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * One day's billable-seat count for one organization, written by the
 * `seat-snapshot` job lease. `snapshot_date` is the calendar day in the
 * ORGANIZATION's own timezone (organizations.timezone), because that is the
 * day a hospital argues about: an invoice line cites these dates, so
 * "you charged me for 47 seats on 3 March" can be answered from the row.
 */
export const seatSnapshots = pgTable(
  "seat_snapshots",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    /** YYYY-MM-DD in the org's timezone. */
    snapshotDate: text("snapshot_date").notNull(),
    seatCount: integer("seat_count").notNull(),
    /** role → count. Never a name. */
    breakdown: jsonb("breakdown").$type<Record<string, number>>().notNull(),
    /** The timezone the date was computed in, recorded so a later change is visible. */
    timezone: text("timezone").notNull(),
    /**
     * The hospital was SUSPENDED at every check that day. Such a day accrues
     * no billable seats (seat_count 0) and is not charged; a day on which it
     * was in service at any check is an ordinary day.
     */
    suspended: boolean("suspended").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    onePerOrgDay: uniqueIndex("seat_snapshots_org_date_uniq").on(t.organizationId, t.snapshotDate),
    byOrg: index("seat_snapshots_org_idx").on(t.organizationId),
  }),
);

/**
 * A plan the DocTurn OPERATOR sells: a code, a name, the module ids the plan
 * GRANTS, and a per-seat price in integer cents with a fixed currency.
 * Nothing is seeded — a price nobody typed would be demo data shown as real.
 * A plan only ever grants: it never switches an organization's module off.
 */
export const billingPlans = pgTable(
  "billing_plans",
  {
    id: serial("id").primaryKey(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    /** Module ids from shared/modules.ts that this plan includes. */
    moduleIds: jsonb("module_ids").$type<string[]>().notNull(),
    perSeatPriceCents: integer("per_seat_price_cents").notNull(),
    /**
     * Optional per-ROLE unit prices (role → integer cents per seat per month).
     * A role that is absent is charged the plan price; 0 means that role's
     * seats are free. Null / empty = one price for everybody.
     */
    rolePrices: jsonb("role_prices").$type<Record<string, number>>(),
    currency: text("currency").notNull().default("USD"),
    /** Listed on the public website's pricing section (/home). Off by default. */
    showOnWebsite: boolean("show_on_website").notNull().default(false),
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    archivedAt: timestamp("archived_at"),
  },
  (t) => ({
    codeUniq: uniqueIndex("billing_plans_code_uniq").on(t.code),
  }),
);

/**
 * ONE contract per hospital — the operator's own record of what was agreed.
 * Stripe, when it is configured at all, is only the collection rail: this row
 * is the source of truth. A trial is a plan with an END DATE, not a special
 * mode. `past_due_at` is when the clock started: the hospital's directors and
 * the operator are warned from that day, and nothing changes at all until
 * PAST_DUE_GRACE_DAYS have passed, when the only change is that a NEW SEAT is
 * refused (never messaging, never STAT, never sign-in).
 */
export const orgContracts = pgTable(
  "org_contracts",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    planId: integer("plan_id")
      .notNull()
      .references(() => billingPlans.id),
    term: text("term", { enum: ["monthly", "annual"] }).notNull(),
    /** YYYY-MM-DD. */
    startDate: text("start_date").notNull(),
    /** YYYY-MM-DD, or null for an open-ended contract. A trial has one. */
    endDate: text("end_date"),
    committedSeats: integer("committed_seats").notNull(),
    /** Overrides the plan's per-seat price for this hospital only. */
    priceOverrideCents: integer("price_override_cents"),
    /** Per-role prices for this hospital only; wins over the plan's role prices. */
    rolePriceOverrides: jsonb("role_price_overrides").$type<Record<string, number>>(),
    /**
     * While the contract's status is `trial`, days up to its end date are
     * invoiced at 0. Off by default: a trial is then billed like any period.
     */
    trialFree: boolean("trial_free").notNull().default(false),
    /**
     * The price per account per month while the status is `trial`, for the
     * days up to the end date. NULL = the trial is free: a trial creates no
     * charge unless the operator types a trial price. (`trial_free` above is
     * no longer read — kept so an older row still loads.)
     */
    trialPriceCents: integer("trial_price_cents"),
    /** Percentage off the seat charges, in basis points (1250 = 12.5%). */
    discountBps: integer("discount_bps").notNull().default(0),
    /** Tax added to the invoice subtotal, in basis points (825 = 8.25%). */
    taxRateBps: integer("tax_rate_bps").notNull().default(0),
    poNumber: text("po_number"),
    billingContactName: text("billing_contact_name"),
    billingContactEmail: text("billing_contact_email"),
    status: text("status", {
      enum: ["trial", "active", "past_due", "cancelled", "expired"],
    })
      .notNull()
      .default("active"),
    pastDueAt: timestamp("past_due_at"),
    /** The Stripe Customer for this hospital, once Stripe is configured. */
    stripeCustomerId: text("stripe_customer_id"),
    /**
     * Stripe's `send_invoice` makes STRIPE email the hospital. Off until the
     * operator opts this contract in explicitly.
     */
    stripeSendInvoiceEmail: boolean("stripe_send_invoice_email").notNull().default(false),
    /** Net terms: Stripe's days_until_due, and the manual path's due date. */
    daysUntilDue: integer("days_until_due").notNull().default(30),
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    onePerOrg: uniqueIndex("org_contracts_org_uniq").on(t.organizationId),
  }),
);


/**
 * One invoice. Generated from the contract and the seat snapshots, and it
 * CITES the snapshot dates each line counted (lines[].citedDates), so a
 * hospital can audit every number against `seat_snapshots`.
 *
 * `number` is gap-free and never reused: it is allocated from
 * `billing_counters` inside the SAME transaction as this row. An issued
 * invoice is immutable except for its status — the only correction is
 * void-and-reissue, and a void keeps its number forever.
 *
 * "Paid" has exactly two possible sources, both recorded: the operator's own
 * action (`paid_source` = 'operator', with their user id) or a Stripe webhook
 * event (`paid_source` = 'stripe', with the event id in `paid_reference`).
 * There is no third source and there are no mock invoices.
 */
export const billingInvoices = pgTable(
  "billing_invoices",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    /** The contract as it was when this invoice was generated. */
    contractId: integer("contract_id"),
    number: text("number").notNull(),
    /** Inclusive period, in the organization's own days (YYYY-MM-DD). */
    periodStart: text("period_start").notNull(),
    periodEnd: text("period_end").notNull(),
    currency: text("currency").notNull(),
    lines: jsonb("lines")
      .$type<
        Array<{
          description: string;
          quantity: number;
          unitCents: number;
          amountCents: number;
          citedDates: string[];
          /**
           * What the line is. Absent on older invoices = a seat charge.
           * `discount` and `tax` carry the rate they were computed at, so a
           * draft can be recomputed when an adjustment is added.
           */
          kind?: "seats" | "trial" | "discount" | "adjustment" | "tax";
          rateBps?: number;
        }>
      >()
      .notNull(),
    /** Everything except tax. `total_cents` = subtotal + the tax line. */
    subtotalCents: integer("subtotal_cents").notNull(),
    totalCents: integer("total_cents").notNull(),
    status: text("status", { enum: INVOICE_STATUSES }).notNull().default("draft"),
    issuedAt: timestamp("issued_at"),
    /** Net terms applied at issue (YYYY-MM-DD). */
    dueOn: text("due_on"),
    paidAt: timestamp("paid_at"),
    /** 'operator' | 'stripe' — never anything else. */
    paidSource: text("paid_source"),
    /** The operator who marked it paid, when paid_source = 'operator'. */
    paidByUserId: integer("paid_by_user_id"),
    /** The Stripe event id, or the operator's own reference (a cheque number). */
    paidReference: text("paid_reference"),
    stripeInvoiceId: text("stripe_invoice_id"),
    voidReason: text("void_reason"),
    /**
     * Money received against this invoice, net of reversed payments (the sum
     * of its live `payment` rows in billing_payments). The invoice is `paid`
     * once this reaches the total; partial payments leave it `issued` with a
     * balance.
     */
    paidCents: integer("paid_cents").notNull().default(0),
    /** Refunds and credit notes recorded against it (billing_payments). */
    refundedCents: integer("refunded_cents").notNull().default(0),
    /** Drafted by the server's monthly billing cycle, not by hand. */
    autoGenerated: boolean("auto_generated").notNull().default(false),
    /** When the server first found it issued and past its due date. */
    overdueNotedAt: timestamp("overdue_noted_at"),
    /**
     * Stripe reported a payment for this invoice AFTER it was voided here.
     * The money arrived; the owner has to decide what to do with it, so the
     * console lists it under "Needs your attention".
     */
    paidAfterVoidAt: timestamp("paid_after_void_at"),
    paidAfterVoidReference: text("paid_after_void_reference"),
    createdBy: integer("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    numberUniq: uniqueIndex("billing_invoices_number_uniq").on(t.number),
    byOrg: index("billing_invoices_org_idx").on(t.organizationId),
  }),
);

/**
 * Monotonic counters. One row, `invoice`, whose value is bumped inside the
 * invoice transaction so numbers are gap-free and never reused.
 */
export const billingCounters = pgTable("billing_counters", {
  name: text("name").primaryKey(),
  value: integer("value").notNull().default(0),
});

/**
 * Money movements against an invoice: a PAYMENT received (by hand or from
 * Stripe), a REFUND paid back, or a CREDIT NOTE issued against a paid
 * invoice. Nothing is ever deleted: a payment recorded by mistake is
 * REVERSED (reversed_at, who, why) and stops counting. No PHI — amounts,
 * dates and the payer's own reference.
 */
export const billingPayments = pgTable(
  "billing_payments",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id").notNull(),
    invoiceId: integer("invoice_id").notNull(),
    kind: text("kind", { enum: ["payment", "refund", "credit_note"] }).notNull(),
    /** Always positive; the kind says which way the money moved. */
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull(),
    /** The day the money arrived (or left), YYYY-MM-DD. */
    receivedOn: text("received_on").notNull(),
    /** Cheque / ACH / wire reference, or the Stripe event id. */
    reference: text("reference"),
    /** Why a refund or credit note was given. */
    note: text("note"),
    source: text("source", { enum: ["operator", "stripe"] }).notNull(),
    recordedBy: integer("recorded_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    reversedAt: timestamp("reversed_at"),
    reversedBy: integer("reversed_by"),
    reversalReason: text("reversal_reason"),
  },
  (t) => ({
    byInvoice: index("billing_payments_invoice_idx").on(t.invoiceId),
    byOrg: index("billing_payments_org_idx").on(t.organizationId),
  }),
);

/**
 * Invoices of a DELETED tenant. The seat history leaves with the tenant — a
 * count means nothing without it — but an invoice is a financial record of the
 * operator's own business, so it is copied here (no foreign keys,
 * denormalized) inside the delete transaction and only then removed, exactly
 * the way `retained_compliance_records` keeps the compliance trail.
 */
export const retainedInvoices = pgTable("retained_invoices", {
  id: serial("id").primaryKey(),
  sourceId: integer("source_id").notNull(),
  organizationId: integer("organization_id"),
  organizationCode: text("organization_code"),
  organizationName: text("organization_name"),
  number: text("number").notNull(),
  periodStart: text("period_start").notNull(),
  periodEnd: text("period_end").notNull(),
  currency: text("currency").notNull(),
  lines: jsonb("lines").$type<Record<string, unknown>[]>().notNull(),
  subtotalCents: integer("subtotal_cents").notNull(),
  totalCents: integer("total_cents").notNull(),
  status: text("status").notNull(),
  issuedAt: timestamp("issued_at"),
  dueOn: text("due_on"),
  paidAt: timestamp("paid_at"),
  paidSource: text("paid_source"),
  paidByUserId: integer("paid_by_user_id"),
  paidReference: text("paid_reference"),
  stripeInvoiceId: text("stripe_invoice_id"),
  archivedAt: timestamp("archived_at").notNull().defaultNow(),
  archivedReason: text("archived_reason").notNull().default("organization_deleted"),
});


/**
 * Every billing status transition, and every Stripe delivery.
 *
 * Two jobs in one table, on purpose:
 *   • IDEMPOTENCY. A Stripe delivery is recorded here FIRST, keyed on the
 *     Stripe EVENT ID under a unique index, before anything is applied. A
 *     redelivery of the same event is recognised and answered 200 without
 *     being applied twice — Stripe must not keep retrying a delivery we have
 *     already honoured.
 *   • HISTORY. Every status transition is appended too (`stripe_event_id`
 *     null), whoever caused it, so "when did this invoice become paid, and
 *     why" is answerable from one table.
 *
 * No PHI: ids, a type, two statuses and a small detail object.
 */
export const billingEvents = pgTable(
  "billing_events",
  {
    id: serial("id").primaryKey(),
    /** Null only for a delivery we could not attribute to a tenant. */
    organizationId: integer("organization_id"),
    invoiceId: integer("invoice_id"),
    /** The Stripe event id, or null for a transition we made ourselves. */
    stripeEventId: text("stripe_event_id"),
    type: text("type").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    actorUserId: integer("actor_user_id"),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    // A PLAIN unique index, not a partial one: Postgres treats NULLs as
    // distinct, so our own transitions (stripe_event_id NULL) never collide,
    // and `ON CONFLICT (stripe_event_id) DO NOTHING` can infer this index — a
    // partial index would make that statement fail with "no unique or
    // exclusion constraint matching the ON CONFLICT specification".
    stripeEventUniq: uniqueIndex("billing_events_stripe_event_uniq").on(t.stripeEventId),
    byOrg: index("billing_events_org_idx").on(t.organizationId),
    byInvoice: index("billing_events_invoice_idx").on(t.invoiceId),
  }),
);

/**
 * Shared rate-limit counters (E1): the Postgres-backed express-rate-limit
 * store, so N instances enforce ONE login / account / registration budget.
 * `key` = "<limiter>:<client key>"; a row is reset when its window lapses.
 * Not tenant data.
 */
export const rateLimitHits = pgTable("rate_limit_hits", {
  key: text("key").primaryKey(),
  windowStart: timestamp("window_start").notNull(),
  count: integer("count").notNull().default(0),
});

/* ────────────────────────────────────────────────────────────────────────────
 * Relations
 * ──────────────────────────────────────────────────────────────────────────── */

export const organizationsRelations = relations(organizations, ({ many }) => ({
  users: many(users),
  hospitalists: many(hospitalists),
  patients: many(patients),
  assignments: many(assignments),
}));

export const usersRelations = relations(users, ({ one }) => ({
  organization: one(organizations, {
    fields: [users.organizationId],
    references: [organizations.id],
  }),
  hospitalist: one(hospitalists, {
    fields: [users.id],
    references: [hospitalists.userId],
  }),
}));

export const hospitalistsRelations = relations(hospitalists, ({ one }) => ({
  user: one(users, {
    fields: [hospitalists.userId],
    references: [users.id],
  }),
}));

export const assignmentsRelations = relations(assignments, ({ one }) => ({
  patient: one(patients, {
    fields: [assignments.patientId],
    references: [patients.id],
  }),
  hospitalist: one(hospitalists, {
    fields: [assignments.hospitalistId],
    references: [hospitalists.id],
  }),
}));

export type CareTeamMember = typeof careTeamMembers.$inferSelect;
export type PatientConsult = typeof patientConsults.$inferSelect;
export type CriticalResult = typeof criticalResults.$inferSelect;
export type PendingRegistration = typeof pendingRegistrations.$inferSelect;
export type Department = typeof departments.$inferSelect;
export type Bed = typeof beds.$inferSelect;
export type Equipment = typeof equipment.$inferSelect;
export type EmergencyBroadcast = typeof emergencyBroadcasts.$inferSelect;
export type BroadcastAck = typeof broadcastAcknowledgments.$inferSelect;
export type DeviceToken = typeof deviceTokens.$inferSelect;
export type SmsHistory = typeof smsHistory.$inferSelect;
export type ComplianceAttestation = typeof complianceAttestations.$inferSelect;
export type DirectoryFavorite = typeof directoryFavorites.$inferSelect;
export type ConversationDone = typeof conversationDone.$inferSelect;
export type UserReminderPrefs = typeof userReminderPrefs.$inferSelect;
export type UserSoundPrefs = typeof userSoundPrefs.$inferSelect;
export type UserPin = typeof userPins.$inferSelect;
export type PinUnlockFailure = typeof pinUnlockFailures.$inferSelect;
export type JobLease = typeof jobLeases.$inferSelect;
export type SsoConnection = typeof ssoConnections.$inferSelect;
export type ScimToken = typeof scimTokens.$inferSelect;
export type OrgSessionPolicy = typeof orgSessionPolicy.$inferSelect;
export type UserSession = typeof userSessions.$inferSelect;
export type UserThemePrefs = typeof userThemePrefs.$inferSelect;
export type RateLimitHit = typeof rateLimitHits.$inferSelect;
export type SeatSnapshot = typeof seatSnapshots.$inferSelect;
export type InsertSeatSnapshot = typeof seatSnapshots.$inferInsert;
/**
 * An order request from the public website (/home). Hospitals cannot
 * click-buy: a purchase needs an order form and a signed BAA, so the website
 * files a request here and the operator converts it into a contract from the
 * developer console. Business contact details only — never patient data.
 */
export const purchaseRequests = pgTable("purchase_requests", {
  id: serial("id").primaryKey(),
  organizationName: text("organization_name").notNull(),
  contactName: text("contact_name").notNull(),
  contactTitle: text("contact_title"),
  email: text("email").notNull(),
  phone: text("phone"),
  planCode: text("plan_code"),
  seats: integer("seats").notNull(),
  term: text("term").notNull(),
  message: text("message"),
  status: text("status").notNull().default("new"),
  /** The organization the operator created from this request, once converted. */
  convertedOrgId: integer("converted_org_id"),
  sourceIp: text("source_ip"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
/**
 * A saved report (server/services/reporting.ts): which dataset, which columns,
 * filters, grouping and sort — never the rows themselves, so no PHI is stored
 * here. `owner_user_id` has no foreign key on purpose (a saved report never
 * blocks deleting a user); the tenant cascade removes the org's rows. Mirrored
 * in server/db.ts SCHEMA_SQL.
 */
export const reportDefinitions = pgTable("report_definitions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  ownerUserId: integer("owner_user_id").notNull(),
  name: text("name").notNull(),
  dataset: text("dataset").notNull(),
  config: jsonb("config").$type<Record<string, unknown>>().notNull(),
  shared: boolean("shared").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type ReportDefinition = typeof reportDefinitions.$inferSelect;
export type InsertReportDefinition = typeof reportDefinitions.$inferInsert;

/**
 * Invitations to the demo (server/demo-gate.ts). With the gate on, nobody
 * reaches the app — its screens or its code — without a link made here.
 * Only the SHA-256 of a link's token is stored. Platform-level (no tenant).
 * Mirrored in server/db.ts.
 */
export const demoInvites = pgTable("demo_invites", {
  id: serial("id").primaryKey(),
  tokenHash: text("token_hash").notNull(),
  label: text("label").notNull(),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  expiresAt: timestamp("expires_at").notNull(),
  revokedAt: timestamp("revoked_at"),
  firstUsedAt: timestamp("first_used_at"),
  lastSeenAt: timestamp("last_seen_at"),
  visits: integer("visits").notNull().default(0),
});
export type DemoInvite = typeof demoInvites.$inferSelect;

/**
 * Who each server holds a live realtime socket for (server/services/presence.ts),
 * so "who is online" is right with more than one server. Ids only; rows of a
 * server that stops refreshing age out. No foreign keys: a presence row must
 * never block deleting a user or a tenant. Mirrored in server/db.ts.
 */
export const userPresence = pgTable(
  "user_presence",
  {
    instanceId: text("instance_id").notNull(),
    userId: integer("user_id").notNull(),
    organizationId: integer("organization_id").notNull(),
    seenAt: timestamp("seen_at").notNull().defaultNow(),
  },
  (t) => ({ pk: uniqueIndex("user_presence_instance_user_uniq").on(t.instanceId, t.userId) }),
);

/**
 * What became of each admission request, kept after the patient and its
 * requests are removed, so trends cover more than the auto-clean window.
 * PHI-free on purpose: ids, the outcome and two times. Written when a
 * patient's rows are purged (storage.purgePatientRows); reports read these
 * plus the live requests. No foreign keys. Removed with the tenant.
 */
export const assignmentFacts = pgTable(
  "assignment_facts",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id").notNull(),
    assignmentId: integer("assignment_id").notNull(),
    hospitalistId: integer("hospitalist_id").notNull(),
    status: text("status").notNull(),
    via: text("via").notNull(),
    createdAt: timestamp("created_at").notNull(),
    resolvedAt: timestamp("resolved_at"),
    acceptedAt: timestamp("accepted_at"),
    endReason: text("end_reason"),
  },
  (t) => ({ uniq: uniqueIndex("assignment_facts_org_assignment_uniq").on(t.organizationId, t.assignmentId) }),
);

/**
 * Hand-off notes (server/routes/handoffs.ts): what the next physician needs
 * to know about one patient. A new row each time the note is saved; the
 * newest is the note. Clinical free text — PHI: removed with the patient
 * (storage.purgePatientRows) and with the tenant, never in a notification.
 * No foreign keys on the user columns. Mirrored in server/db.ts.
 */
export const HANDOFF_SEVERITY = ["stable", "watcher", "unstable"] as const;
export const patientHandoffs = pgTable("patient_handoffs", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  patientId: integer("patient_id").notNull(),
  fromUserId: integer("from_user_id").notNull(),
  toUserId: integer("to_user_id"),
  severity: text("severity", { enum: HANDOFF_SEVERITY }).notNull().default("stable"),
  summary: text("summary").notNull().default(""),
  todo: text("todo").notNull().default(""),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  acknowledgedAt: timestamp("acknowledged_at"),
});
export type PatientHandoff = typeof patientHandoffs.$inferSelect;

/* ── Code protocols (server/services/codes.ts) ────────────────────────────
 * A PROTOCOL is the hospital's standing plan for one kind of emergency (Code
 * Stroke, Code STEMI): who is on the team and which timed steps follow. An
 * ACTIVATION is one real event: the team resolved to the people holding those
 * roles at that moment (frozen in code_activation_members) and the steps
 * (frozen in code_activation_steps), each with its own timestamps. User ids
 * carry no foreign key so a code's history never blocks deleting an account;
 * the tenant cascade removes the org's rows. Mirrored in server/db.ts. */
export const CODE_STATUS = ["active", "completed", "stood_down"] as const;
export type CodeStatus = (typeof CODE_STATUS)[number];
export interface CodeTeamSlot { id: string; label: string; kind: "oncall" | "user"; ref: string }
export interface CodeStepDef { id: string; label: string; targetMin: number | null }

export const codeProtocols = pgTable("code_protocols", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  team: jsonb("team").$type<CodeTeamSlot[]>().notNull(),
  steps: jsonb("steps").$type<CodeStepDef[]>().notNull(),
  enabled: boolean("enabled").notNull().default(true),
  updatedBy: integer("updated_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const codeActivations = pgTable("code_activations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  protocolId: integer("protocol_id"),
  protocolName: text("protocol_name").notNull(),
  location: text("location").notNull(),
  note: text("note").notNull().default(""),
  patientId: integer("patient_id"),
  status: text("status", { enum: CODE_STATUS }).notNull().default("active"),
  activatedBy: integer("activated_by").notNull(),
  activatedAt: timestamp("activated_at").notNull().defaultNow(),
  closedBy: integer("closed_by"),
  closedAt: timestamp("closed_at"),
});

export const codeActivationMembers = pgTable("code_activation_members", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  activationId: integer("activation_id")
    .notNull()
    .references(() => codeActivations.id),
  label: text("label").notNull(),
  /** Who was alerted (the covering provider when the holder was on DND); null = nobody on DocTurn holds this role. */
  userId: integer("user_id"),
  /** The name the schedule gave, shown when nobody could be alerted. */
  holderName: text("holder_name"),
  /** Set when the alert went to a covering provider: who they cover. */
  coveringFor: text("covering_for"),
  alertCount: integer("alert_count").notNull().default(0),
  lastAlertAt: timestamp("last_alert_at"),
  acknowledgedAt: timestamp("acknowledged_at"),
  arrivedAt: timestamp("arrived_at"),
  /** When the one text-message fallback went out (never more than one). */
  smsSentAt: timestamp("sms_sent_at"),
});

export const codeActivationSteps = pgTable("code_activation_steps", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .notNull()
    .references(() => organizations.id),
  activationId: integer("activation_id")
    .notNull()
    .references(() => codeActivations.id),
  position: integer("position").notNull(),
  label: text("label").notNull(),
  targetMin: integer("target_min"),
  doneAt: timestamp("done_at"),
  doneBy: integer("done_by"),
});
export type CodeProtocol = typeof codeProtocols.$inferSelect;
export type CodeActivation = typeof codeActivations.$inferSelect;
export type CodeActivationMember = typeof codeActivationMembers.$inferSelect;
export type CodeActivationStep = typeof codeActivationSteps.$inferSelect;

export type PurchaseRequest = typeof purchaseRequests.$inferSelect;
export type InsertPurchaseRequest = typeof purchaseRequests.$inferInsert;
export const PURCHASE_TERMS = ["pilot", "annual", "multi_year"] as const;
export const PURCHASE_STATUSES = ["new", "contacted", "converted", "declined"] as const;
export const purchaseRequestCreateSchema = z.object({
  organizationName: z.string().trim().min(2).max(160),
  contactName: z.string().trim().min(2).max(120),
  contactTitle: z.string().trim().max(120).optional().or(z.literal("")),
  email: z.string().trim().max(200).email(),
  phone: z.string().trim().max(40).regex(/^[0-9+().\s-]*$/).optional().or(z.literal("")),
  planCode: z.string().trim().max(60).optional().or(z.literal("")),
  seats: z.number().int().min(1).max(100_000),
  term: z.enum(PURCHASE_TERMS),
  message: z.string().trim().max(2000).optional().or(z.literal("")),
  agreeTerms: z.literal(true),
  /** Honeypot: a hidden field people never fill. */
  website: z.string().max(200).optional(),
});
export const purchaseRequestPatchSchema = z
  .object({
    status: z.enum(PURCHASE_STATUSES),
    /** Only with `converted`: the organization created from this request. */
    orgId: z.number().int().positive().optional(),
  })
  .refine((v) => v.orgId == null || v.status === "converted", { message: "orgId only with converted", path: ["orgId"] });

export type BillingPlan = typeof billingPlans.$inferSelect;
export type InsertBillingPlan = typeof billingPlans.$inferInsert;
export type OrgContract = typeof orgContracts.$inferSelect;
export type InsertOrgContract = typeof orgContracts.$inferInsert;
export type BillingInvoice = typeof billingInvoices.$inferSelect;
export type InsertBillingInvoice = typeof billingInvoices.$inferInsert;
export type BillingCounter = typeof billingCounters.$inferSelect;
export type BillingPayment = typeof billingPayments.$inferSelect;
export type RetainedInvoice = typeof retainedInvoices.$inferSelect;
export type BillingEvent = typeof billingEvents.$inferSelect;

/* ── Schedule self-service (server/services/schedule-self-service.ts) ───────
 * Two clinician-driven schedule changes, both audited and PHI-free (ids,
 * enums, dates, slot NAMES only — never patient data). Mirrored in
 * server/db.ts SCHEMA_SQL. User ids carry no FK so a swap/time-off history
 * never blocks deleting an account; the tenant cascade removes the org's rows.
 *
 *   SWAP      — a clinician offers an on-call slot they currently hold (a
 *               director-maintained "manual" slot) to a named colleague, or
 *               leaves it open for any eligible colleague to claim. The
 *               colleague accepts or declines; on acceptance the slot's holder
 *               actually moves. Peer-to-peer (no director approval); the
 *               director is informed. On an Amion/Epic-synced org the request
 *               is refused (the external schedule is authoritative) — see the
 *               service for the full decision.
 *   TIME OFF  — a clinician asks to be unavailable over a date range; a
 *               director approves or declines. While an approved window is
 *               current the person is dropped from admission routing and
 *               on-call delivery, and shown off on the board.
 */
export const SCHEDULE_SWAP_STATUS = ["pending", "accepted", "declined", "cancelled", "expired"] as const;
export type ScheduleSwapStatus = (typeof SCHEDULE_SWAP_STATUS)[number];

export const scheduleSwaps = pgTable(
  "schedule_swaps",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    /** The director-maintained manual on-call slot being offered. */
    slotId: text("slot_id").notNull(),
    /** PHI-free snapshots of the slot for display and history. */
    slotLabel: text("slot_label").notNull().default(""),
    slotService: text("slot_service").notNull().default(""),
    /** The clinician who holds the slot and is offering it. */
    fromUserId: integer("from_user_id").notNull(),
    /** The named colleague the offer is for; null for an open offer. */
    toUserId: integer("to_user_id"),
    status: text("status", { enum: SCHEDULE_SWAP_STATUS }).notNull().default("pending"),
    /** Requester's free-text note (read through the API; never in a push / log / audit). */
    note: text("note").notNull().default(""),
    /** Who accepted/declined (the claimant for an open offer). */
    respondedByUserId: integer("responded_by_user_id"),
    respondedAt: timestamp("responded_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    orgIdx: index("schedule_swaps_org_idx").on(t.organizationId, t.status),
    toIdx: index("schedule_swaps_to_idx").on(t.organizationId, t.toUserId),
  }),
);
export type ScheduleSwap = typeof scheduleSwaps.$inferSelect;
export type InsertScheduleSwap = typeof scheduleSwaps.$inferInsert;

export const TIME_OFF_STATUS = ["pending", "approved", "declined", "cancelled"] as const;
export type TimeOffStatus = (typeof TIME_OFF_STATUS)[number];

export const timeOffRequests = pgTable(
  "time_off_requests",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizations.id),
    userId: integer("user_id").notNull(),
    /** Inclusive calendar days, YYYY-MM-DD (date-only; no time zone stored). */
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    /** Clinician's reason (read through the API; never in a push / log / audit). */
    reason: text("reason").notNull().default(""),
    status: text("status", { enum: TIME_OFF_STATUS }).notNull().default("pending"),
    reviewedByUserId: integer("reviewed_by_user_id"),
    reviewedAt: timestamp("reviewed_at"),
    reviewNote: text("review_note").notNull().default(""),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    orgIdx: index("time_off_org_idx").on(t.organizationId, t.status),
    userIdx: index("time_off_user_idx").on(t.organizationId, t.userId),
  }),
);
export type TimeOffRequest = typeof timeOffRequests.$inferSelect;
export type InsertTimeOffRequest = typeof timeOffRequests.$inferInsert;

/** A calendar day string, YYYY-MM-DD, that is a real date. */
const calendarDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  .refine((d) => {
    const t = new Date(d + "T00:00:00.000Z");
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
  }, "not a calendar day");

export const scheduleSwapInputSchema = z
  .object({
    slotId: z.string().trim().min(1).max(200),
    /** Omit for an open offer any eligible colleague can claim. */
    toUserId: z.number().int().positive().nullable().optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export const scheduleSwapRespondSchema = z
  .object({ decision: z.enum(["accept", "decline"]) })
  .strict();

export const timeOffInputSchema = z
  .object({
    startDate: calendarDay,
    endDate: calendarDay,
    reason: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine((v) => v.startDate <= v.endDate, { message: "end_before_start", path: ["endDate"] });
export const timeOffReviewSchema = z
  .object({
    decision: z.enum(["approve", "decline"]),
    reviewNote: z.string().trim().max(500).optional(),
    /** Set to proceed past a "leaves nobody covering" warning. */
    confirm: z.boolean().optional(),
  })
  .strict();

/* ── billing request bodies (every billing route safeParses one of these) ──
 * Integer cents only — `z.number().int()` rejects 18.5 outright, so a float
 * price can never reach the database. Module ids are checked against the
 * registry, so a plan can never grant something that does not exist.
 */
const moduleIdSchema = z.string().refine((id) => MODULE_IDS.includes(id), {
  message: "unknown_module",
});
/** A database id: a positive 32-bit integer. Anything larger is a clear 400, never a 500. */
const dbIdSchema = z.number().int().positive().max(2_147_483_647);
/** The largest amount of money a single invoice field can hold, in cents ($21,474,836.47). */
export const MAX_INVOICE_CENTS = 2_147_483_647;
const billingDaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD")
  // A real calendar day: 2026-02-30 would otherwise slide into March.
  .refine((d) => {
    const t = new Date(d + "T00:00:00.000Z");
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
  }, "not a calendar day");
/** role → integer cents per seat per month. Billable roles only (never `developer`). */
const rolePricesSchema = z
  .record(z.string(), z.number().int().min(0).max(100_000_000))
  .refine((m) => Object.keys(m).every((r) => r !== "developer" && (ROLES as readonly string[]).includes(r)), {
    message: "unknown_role",
  });
/** A percentage 0–100 with at most two decimals (stored as basis points). */
const percentSchema = z
  .number()
  .min(0)
  .max(100)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, { message: "at most two decimals" });

export const billingPlanCreateSchema = z.object({
  code: z.string().min(2).max(60).regex(/^[a-z0-9][a-z0-9._-]*$/, "lower-case code"),
  name: z.string().min(1).max(120),
  moduleIds: z.array(moduleIdSchema).max(MODULE_IDS.length),
  perSeatPriceCents: z.number().int().min(0).max(100_000_000),
  rolePrices: rolePricesSchema.nullable().optional(),
  currency: z.enum(BILLING_CURRENCIES),
  showOnWebsite: z.boolean().optional(),
});
export const billingPlanPatchSchema = billingPlanCreateSchema.partial().extend({
  archived: z.boolean().optional(),
  /**
   * A price change on a plan hospitals are on reprices every one of them.
   * The server refuses it (409 confirm_reprice, naming how many) unless the
   * request repeats that number here, so the operator has seen it.
   */
  confirmRepriceCount: z.number().int().min(0).max(1_000_000).optional(),
});

export const orgContractPutSchema = z
  .object({
    planId: dbIdSchema,
    term: z.enum(CONTRACT_TERMS),
    startDate: billingDaySchema,
    endDate: billingDaySchema.nullable().optional(),
    committedSeats: z.number().int().min(0).max(1_000_000),
    priceOverrideCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
    rolePriceOverrides: rolePricesSchema.nullable().optional(),
    /** Per account per month during a trial; null / absent = the trial is free. */
    trialPriceCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
    discountPercent: percentSchema.optional(),
    taxRatePercent: percentSchema.optional(),
    poNumber: z.string().max(80).nullable().optional(),
    billingContactName: z.string().max(120).nullable().optional(),
    billingContactEmail: z.string().email().max(200).nullable().optional(),
    status: z.enum(CONTRACT_STATUSES),
    daysUntilDue: z.number().int().min(0).max(180).optional(),
    stripeSendInvoiceEmail: z.boolean().optional(),
    /**
     * The contract's `updatedAt` the form was opened with. When it no longer
     * matches, someone else saved in between and the save is refused (409
     * contract_changed) instead of silently undoing their change.
     */
    expectedUpdatedAt: z.string().max(40).nullable().optional(),
  })
  .refine((c) => !c.endDate || c.endDate >= c.startDate, {
    message: "endDate must not precede startDate",
    path: ["endDate"],
  });

export const invoiceGenerateSchema = z
  .object({
    orgId: dbIdSchema,
    periodStart: billingDaySchema,
    periodEnd: billingDaySchema,
  })
  .refine((v) => v.periodEnd >= v.periodStart, { message: "periodEnd must not precede periodStart", path: ["periodEnd"] });

/** A one-off credit (negative) or charge (positive) on a DRAFT invoice. */
export const invoiceAdjustmentSchema = z.object({
  description: z.string().trim().min(3).max(200),
  amountCents: z
    .number()
    .int()
    .min(-100_000_000)
    .max(100_000_000)
    .refine((n) => n !== 0, { message: "must not be zero" }),
});

export const invoiceVoidSchema = z.object({ reason: z.string().min(3).max(300) });
/**
 * Record money received. The reference (cheque / ACH / wire) is required; the
 * amount defaults to the balance and may be less (a partial payment); the day
 * defaults to today.
 */
export const invoicePaidSchema = z.object({
  reference: z.string().trim().min(1).max(200),
  amountCents: z.number().int().min(1).max(MAX_INVOICE_CENTS).optional(),
  receivedOn: billingDaySchema.optional(),
});
/** Undo a payment recorded by mistake. The row stays, marked reversed. */
export const paymentReverseSchema = z.object({ reason: z.string().trim().min(3).max(300) });
/** A refund paid back, or a credit note issued, against a paid invoice. */
export const invoiceRefundSchema = z.object({
  kind: z.enum(["refund", "credit_note"]),
  amountCents: z.number().int().min(1).max(MAX_INVOICE_CENTS),
  reason: z.string().trim().min(3).max(300),
  reference: z.string().trim().max(200).nullable().optional(),
  on: billingDaySchema.optional(),
});
/** The operator's own business details, printed on every invoice. Empty = omitted. */
export const billingBusinessSchema = z.object({
  businessName: z.string().trim().max(160).nullable().optional(),
  address: z.string().trim().max(600).nullable().optional(),
  taxId: z.string().trim().max(60).nullable().optional(),
  paymentInstructions: z.string().trim().max(1500).nullable().optional(),
  billingEmail: z.union([z.literal(""), z.string().trim().email().max(200)]).nullable().optional(),
});
/** Month-end export: invoices issued and money moved between two days. */
export const billingExportQuerySchema = z
  .object({ from: billingDaySchema, to: billingDaySchema })
  .refine((v) => v.to >= v.from, { message: "the end must not be before the start", path: ["to"] })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= 400 * 86_400_000, { message: "at most about a year at a time", path: ["to"] });

/** What a DIRECTOR may change on their own contract: the billing contact. */
export const billingContactPatchSchema = z.object({
  billingContactName: z.string().max(120).nullable().optional(),
  billingContactEmail: z.string().email().max(200).nullable().optional(),
});

export type Organization = typeof organizations.$inferSelect;
export type User = typeof users.$inferSelect;
export type Hospitalist = typeof hospitalists.$inferSelect;
export type InsertHospitalist = Omit<typeof hospitalists.$inferInsert, "id">;
export type Patient = typeof patients.$inferSelect;
export type Assignment = typeof assignments.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type MessageTemplate = typeof messageTemplates.$inferSelect;
export type MessageDeliveryStatus = typeof messageDeliveryStatus.$inferSelect;
export type MessageAttachment = typeof messageAttachments.$inferSelect;
export type InsertMessageAttachment = typeof messageAttachments.$inferInsert;
export type AuditLog = typeof auditLogs.$inferSelect;
export type PhiAccessLog = typeof phiAccessLogs.$inferSelect;
export type RetainedComplianceRecord =
  typeof retainedComplianceRecords.$inferSelect;
export type OrgSetting = typeof orgSettings.$inferSelect;
export type OrgIntegrationCredential = typeof orgIntegrationCredentials.$inferSelect;
export type FeatureFlag = typeof featureFlags.$inferSelect;

/** A user object safe to return over the API — never includes the password hash. */
export type SafeUser = Pick<
  User,
  | "id"
  | "username"
  | "role"
  | "displayName"
  | "organizationId"
  | "credential"
  | "twoFactorEnabled"
  | "mustChangePassword"
> & { disabled: boolean };

export function toSafeUser(u: User): SafeUser {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    displayName: u.displayName,
    organizationId: u.organizationId,
    credential: u.credential,
    // Account-state flags the client needs to render truthfully: MFA badge,
    // forced password change, and deactivation. Never the hash.
    twoFactorEnabled: !!u.twoFactorEnabled,
    mustChangePassword: !!u.mustChangePassword,
    disabled: !!u.disabledAt,
  };
}

/* ── Request-body schemas shared by server validation and client forms ─────── */

/** Upper bounds on identity fields — every one is stored, hashed or shown. */
export const MAX_USERNAME_LENGTH = 64;
export const MAX_DISPLAY_NAME_LENGTH = 120;
export const MAX_PASSWORD_LENGTH = 256;
/**
 * What a NEW username may contain: letters, digits and . _ - @ + (so a work
 * e-mail address is a valid username, which is what an identity provider
 * sends). No spaces or control characters — a name two people would read as
 * the same must not be two accounts. Existing accounts are not re-validated.
 */
export const USERNAME_PATTERN = /^[A-Za-z0-9._@+-]+$/;

export const loginSchema = z.object({
  orgCode: z.string().min(1).max(64),
  username: z.string().min(1).max(MAX_USERNAME_LENGTH + 16),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

/** Minimum password length, shared by self-registration and password change. */
export const MIN_PASSWORD_LENGTH = 8;

export const registerSchema = z.object({
  orgCode: z.string().min(1).max(64),
  username: z.string().trim().min(3).max(MAX_USERNAME_LENGTH).regex(USERNAME_PATTERN),
  // Same floor as PATCH /api/account/password (server/auth.ts
  // isForbiddenPassword additionally refuses the demo password there and here).
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
  displayName: z.string().trim().min(1).max(MAX_DISPLAY_NAME_LENGTH),
  // Self-selected role; a director / ER director approves. Only clinical,
  // non-privileged roles can be requested (SELF_REGISTRABLE_ROLES) — a
  // director / ER director / developer account is provisioned by an existing
  // administrator, never by a stranger with an org code. Defaults to hospitalist.
  requestedRole: z.enum(SELF_REGISTRABLE_ROLES).optional(),
});

export const extractNoteSchema = z.object({
  note: z.string().min(1),
});

/** Name, date of birth and MRN (module patients.identity). All optional. */
const patientIdentityFields = {
  fullName: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f-\u009f]*$/).optional(),
  dateOfBirth: z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).optional(),
  mrn: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9._:-]+$/).optional(),
};
export const PATIENT_IDENTITY_KEYS = ["fullName", "dateOfBirth", "mrn"] as const;

/**
 * Length limits for a patient's free-text fields, shared by the server (a 400
 * with PATIENT_FIELD_LABEL's plain message) and the screens (maxLength). One
 * paste must not bloat the board every open screen re-reads.
 */
export const PATIENT_TEXT_MAX = { roomNumber: 40, issueSummary: 500, specialty: 80, department: 40 } as const;
export const PATIENT_FIELD_LABEL: Record<string, string> = {
  initials: "Initials", roomNumber: "Room", issueSummary: "Chief complaint", specialty: "Specialty", department: "Unit",
  acuity: "ESI", fullName: "Name", dateOfBirth: "Date of birth", mrn: "MRN", ehrId: "EHR number",
};
/** A plain sentence for the first problem in a patient body (never echoes the value). */
export function patientValidationMessage(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; code: string; maximum?: unknown }>): string {
  const first = issues[0];
  if (!first) return "Check the patient's details and try again.";
  const key = String(first.path[first.path.length - 1] ?? "");
  const label = PATIENT_FIELD_LABEL[key] ?? "A field";
  if (first.code === "too_big" && typeof first.maximum === "number") return `${label} is too long — ${first.maximum} characters at most.`;
  if (first.code === "too_small") return `${label} is required.`;
  return `${label} isn't valid. Check it and try again.`;
}

/** A sending screen's one-time key: random letters and digits, never patient data. */
export const requestKeySchema = z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/);
export const createPatientSchema = z.object({
  initials: z.string().min(1).max(8),
  roomNumber: z.string().max(PATIENT_TEXT_MAX.roomNumber).optional(),
  issueSummary: z.string().max(PATIENT_TEXT_MAX.issueSummary).default(""),
  specialty: z.string().max(PATIENT_TEXT_MAX.specialty).optional(),
  department: z.string().max(PATIENT_TEXT_MAX.department).optional(),
  acuity: z.number().int().min(1).max(5).optional(),
  // A consult WITHOUT an admission (advice, or a patient going home): the
  // patient is on the board for their consults only, never as an admission
  // waiting for a hospitalist.
  consultOnly: z.boolean().optional(),
  // Optional EHR identifier (MRN/CSN) — printable characters only, no spaces.
  ehrId: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  ...patientIdentityFields,
});

export const createAssignmentSchema = z.object({
  patientId: z.number().int().positive(),
  mode: z.enum(ASSIGNMENT_VIA),
  hospitalistId: z.number().int().positive().optional(),
});

/** A Postgres `integer` key: anything larger is a 400, never a database error. */
const dbId = z.number().int().positive().max(2_147_483_647);
/** Group conversation names (and a direct thread's addressing label). */
export const CONVERSATION_NAME_MAX = 80;
/** Members of one group conversation, the creator included. */
export const GROUP_MEMBERS_MAX = 100;
/** Zero-width / invisible characters: a message made only of these is empty. */
const INVISIBLE_CHARS = /[\u200B-\u200F\u2028-\u202F\u2060-\u2064\u206A-\u206F\uFEFF\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u3164\uFFA0]/g;
/** True when the text shows nothing: empty, whitespace or invisible characters only. */
export function isBlankText(s: string): boolean {
  return s.replace(INVISIBLE_CHARS, "").trim().length === 0;
}

export const createConversationSchema = z.object({
  type: z.enum(CONVERSATION_TYPE).default("direct"),
  name: z.string().trim().max(CONVERSATION_NAME_MAX).optional(),
  participantIds: z.array(dbId).min(1).max(GROUP_MEMBERS_MAX),
});
export const groupMemberSchema = z.object({ userId: dbId });

export const MESSAGE_PRIORITY = ["routine", "urgent", "stat"] as const;

/** A client-generated message id: 8–80 letters, digits, "-" or "_". */
export const CLIENT_MESSAGE_ID = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);

export const sendMessageSchema = z.object({
  conversationId: dbId,
  // Empty allowed so a message can be attachment-only. The send route rejects a
  // message that has NEITHER text nor attachments (400 empty_message).
  content: z.string().max(20_000).default(""),
  priority: z.enum(MESSAGE_PRIORITY).default("routine"),
  attachmentIds: z.array(dbId).max(10).optional(),
  // The device's own id for this message, repeated on Retry: the server stores
  // a message once per (sender, id) and answers a repeat with that message.
  clientMessageId: CLIENT_MESSAGE_ID.optional(),
});

// Base64 upload of a single attachment (see the attachments route's mime
// allowlist + 8 MB decoded-size cap).
export const attachmentUploadSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1),
  dataBase64: z.string().min(1),
  // Client-measured playback length for a voice message, in milliseconds.
  // Advisory metadata for the player chip; the server independently caps it.
  durationMs: z.number().int().positive().max(10 * 60 * 1000).optional(),
});

export const markReadSchema = z.object({
  messageIds: z.array(dbId).min(1).max(1000),
});

// Forward one message. Exactly one target: an existing conversation the caller
// is in, a set of people (a direct/group thread is created or reused), or an
// on-call role target id from /api/messaging/on-call-targets.
export const forwardMessageSchema = z
  .object({
    conversationId: dbId.optional(),
    participantIds: z.array(dbId).min(1).max(20).optional(),
    roleTarget: z.string().min(1).max(120).optional(),
    // Default routine; the forwarder may opt to keep the original priority.
    keepPriority: z.boolean().default(false),
    // Optional note prepended to the forwarded content.
    note: z.string().max(2000).optional(),
  })
  .refine(
    (v) =>
      [v.conversationId, v.participantIds, v.roleTarget].filter((x) => x != null)
        .length === 1,
    { message: "exactly one target is required" },
  );

export const createTemplateSchema = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(2000),
  priority: z.enum(MESSAGE_PRIORITY).default("routine"),
  // "org" (directors/developers only) or "mine" (default).
  scope: z.enum(["org", "mine"]).default("mine"),
});
export const updateTemplateSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    body: z.string().trim().min(1).max(2000).optional(),
    priority: z.enum(MESSAGE_PRIORITY).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "nothing to update" });

export const acknowledgeSchema = z.object({
  messageIds: z.array(dbId).min(1).max(1000),
});

export const mfaVerifySchema = z.object({ code: z.string().min(4).max(10) });
export const completeLoginSchema = z.object({ code: z.string().min(4).max(12) });

export const addCareTeamMemberSchema = z.object({
  memberUserId: z.number().int().positive(),
});
export const toggleOnCallSchema = z.object({ onCall: z.boolean() });

export const createConsultSchema = z.object({
  // The specialty the consult is filed under. Optional when a catalog
  // serviceId is given (the service's name is used).
  specialty: z.string().trim().min(1).max(120).optional(),
  // A consult SERVICE from the org's catalog: the SERVER resolves who is on
  // call for it at send time (never the browser's copy of the schedule).
  serviceId: z.string().trim().min(1).max(64).optional(),
  urgency: z.enum(CONSULT_URGENCY).optional(),
  // Short reason for the consult — PHI, shown in the app only.
  reason: z.string().trim().max(280).optional(),
  callbackNumber: z.string().trim().max(32).regex(/^[0-9+()\-.\sxX#*]*$/).optional(),
  consultantUserId: z.number().int().positive().optional(),
  // Optional explicit team to consult (the consult service's on-call + members),
  // so the requester records WHO was called by name even when a consultant has
  // no user account.
  consultants: z
    .array(z.object({ name: z.string().trim().min(1).max(120), userId: z.number().int().positive().optional() }))
    .max(20)
    .optional(),
  // One-time key of this send (see patientConsults.requestKey).
  requestKey: requestKeySchema.optional(),
}).refine((v) => !!v.specialty || !!v.serviceId, { message: "specialty or serviceId is required" });
export const updateConsultSchema = z.object({
  status: z.enum(CONSULT_STATUS).optional(),
  consultantUserId: z.number().int().positive().optional(),
  // Optional short reason with a decline, shown to the requester.
  declineReason: z.string().trim().max(200).optional(),
});

/**
 * The body a director/operator posts to the SIMULATED critical-result injector,
 * and the normalized shape a real HL7v2/FHIR feed would resolve to. PHI fields
 * (value / note) are accepted and stored server-side; they never leave in an
 * alert. `mrn` or `initials` lets the server match an existing patient.
 */
export const criticalResultEventSchema = z.object({
  mrn: z.string().trim().max(64).optional(),
  initials: z.string().trim().max(8).optional(),
  modality: z.enum(RESULT_MODALITY),
  criticality: z.enum(RESULT_CRITICALITY).default("critical"),
  testName: z.string().trim().min(1).max(120),
  testCode: z.string().trim().max(64).optional(),
  abnormalFlag: z.string().trim().max(8).optional(),
  // PHI — read in the app over TLS, never in a push/frame/log.
  value: z.string().trim().max(200).optional(),
  unit: z.string().trim().max(40).optional(),
  referenceRange: z.string().trim().max(80).optional(),
  note: z.string().trim().max(500).optional(),
  // The feed's id for this result (idempotency). One per org.
  controlId: z.string().trim().max(80).optional(),
});

export const censusOverrideSchema = z.object({
  currentPatientCount: z.number().int().min(0),
  reason: z.string().min(1),
});

/** A broadcast is bounded like any message (sendMessageSchema's limit). */
export const BROADCAST_MESSAGE_MAX = 20_000;
export const createBroadcastSchema = z.object({
  message: z.string().min(1).max(BROADCAST_MESSAGE_MAX),
  severity: z.enum(BROADCAST_SEVERITY).default("urgent"),
  // "all" (or absent) = everyone in the org; otherwise the roles to send to.
  audience: z
    .union([z.literal("all"), z.array(z.enum(BROADCAST_AUDIENCE)).min(1).max(BROADCAST_AUDIENCE.length)])
    .default("all"),
});

export const devCreateUserSchema = z.object({
  organizationId: z.number().int().positive(),
  role: z.enum(ROLES),
  displayName: z.string().min(1),
  username: z.string().min(3),
  phone: z.string().optional(),
  credential: z.enum(CREDENTIAL).optional(),
  // What the person does, as the hospital words it; grants nothing.
  jobTitle: z.string().trim().max(60).regex(/^[^\u0000-\u001f\u007f-\u009f]*$/).optional(),
  specialty: z.string().optional(),
  patientCap: z.number().int().min(1).max(50).optional(),
  shiftType: z.enum(SHIFT_TYPE).optional(),
  // When importing from a schedule (Amion/QGenda/etc.) the imported providers
  // are the active roster, so the importer marks them on-shift.
  working: z.boolean().optional(),
  // A new operator's role (shared/operator-roles.ts); only for role
  // `developer`, and Read-only when left out.
  operatorRole: z.enum(OPERATOR_ROLES).optional(),
});

export const deviceTokenSchema = z.object({
  token: z.string().min(1),
  platform: z.enum(["ios", "android", "web", "webpush", "expo"]).default("ios"),
});

export const notificationProfileSchema = z.object({
  mode: z.enum(["push", "push_sms", "push_sms_voice"]).default("push"),
  smsCarrier: z
    .enum(["twilio", "sns", "pinpoint", "messagebird", "vonage", "console"])
    .default("console"),
  ackTimeoutSec: z.number().int().min(10).max(3600).default(90),
  escalationTimeoutSec: z.number().int().min(10).max(7200).default(180),
});
export type NotificationProfile = z.infer<typeof notificationProfileSchema>;

/**
 * Upsert one MANUAL compliance attestation. Only manual controls are attestable
 * — the route rejects an id that is not in the catalog's manual set, so an org
 * can never "attest" an automated technical control into passing.
 */
/**
 * Per-org session policy (E2, module enterprise.sessionPolicy). Every field
 * is optional and nullable: null clears it back to the platform default. The
 * BOUNDS are the server's (server/session-policy.ts SESSION_POLICY_BOUNDS) —
 * repeated here as literals only because zod needs them at the edge, and
 * tests/session-policy.test.ts compares the two.
 */
export const sessionPolicySchema = z
  .object({
    idleMinutes: z.number().int().min(5).max(480).nullable().optional(),
    maxConcurrent: z.number().int().min(1).max(20).nullable().optional(),
    absoluteHours: z.number().int().min(1).max(720).nullable().optional(),
  })
  .strict();

export const attestationUpsertSchema = z.object({
  controlId: z.string().min(1).max(64),
  status: z.enum(ATTESTATION_STATUS),
  owner: z.string().max(120).optional(),
  note: z.string().max(4000).optional(),
  // Link to the artifact an auditor would ask for (policy PDF, signed BAA,
  // training roster). Empty string clears it.
  evidenceUrl: z.string().url().max(1000).or(z.literal("")).optional(),
  // ISO date (YYYY-MM-DD) or full ISO timestamp; "" clears the review date.
  reviewDue: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}([T ].*)?$/)
    .or(z.literal(""))
    .optional(),
});

/**
 * A clinician's mobile number for text escalation (finding 87), stored in
 * E.164 form ("+15551234567"). Accepts the usual ways people write one —
 * spaces, dashes, dots, brackets — and a 10-digit number without a country
 * code is taken as a US number. null = not a phone number.
 */
export function normalizeMobilePhone(raw: string): string | null {
  const t = raw.trim();
  if (!/^\+?[0-9().\s-]{7,24}$/.test(t)) return null;
  const digits = t.replace(/[^0-9]/g, "");
  let e164: string;
  if (t.startsWith("+")) e164 = "+" + digits;
  else if (digits.length === 10) e164 = "+1" + digits;
  else if (digits.length === 11 && digits.startsWith("1")) e164 = "+" + digits;
  else return null;
  return /^\+[1-9][0-9]{7,14}$/.test(e164) ? e164 : null;
}
/** "" clears the number; anything else must be a mobile number. */
export const mobilePhoneInput = z
  .string()
  .max(40)
  .transform((v, c) => {
    if (!v.trim()) return null;
    const n = normalizeMobilePhone(v);
    if (!n) { c.addIssue({ code: "custom", message: "not a phone number" }); return z.NEVER; }
    return n;
  });

/** A real IANA time zone ("America/Chicago", "UTC"). */
export function isIanaTimeZone(tz: string): boolean {
  if (tz !== "UTC" && !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2}$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/* The hospital's own units (finding 49): a list the director keeps, read by
 * the patient board's unit picker and filter. Each 1–20 characters (the
 * patient's department field), no repeats ignoring case, at most 40. */
export const DEFAULT_ORG_UNITS = ["MED", "ICU", "TELE", "ER", "SURG"] as const;
export const orgUnitsSchema = z.object({
  units: z
    .array(z.string().trim().min(1).max(20).regex(/^[^\u0000-\u001f\u007f-\u009f]*$/))
    .min(1)
    .max(40)
    .refine((a) => new Set(a.map((u) => u.toLowerCase())).size === a.length, { message: "duplicate unit" }),
}).strict();

export const orgConfigSchema = z
  .object({
    assignmentTimeoutMin: z.number().int().min(1).max(120).optional(),
    // The hospital's time zone (finding 48): its reports, shift buckets and
    // time stamps. A director may correct it; the operator sets it at creation.
    timezone: z.string().trim().refine(isIanaTimeZone).optional(),
    // Unanswered consults (services/consults.ts): minutes until the
    // consultant is re-alerted, and until the requester and the directors
    // are told (and the service's backup is sent it). Org settings.
    consultRealertMin: z.number().int().min(1).max(120).optional(),
    consultEscalateMin: z.number().int().min(1).max(240).optional(),
    // The org's ROUTABLE shift types (Settings → Shift types). Never empty — an
    // empty set would leave no one to route an admission to — and no repeats.
    roundRobinShiftTypes: z
      .array(z.enum(SHIFT_TYPE))
      .min(1)
      .refine((a) => new Set(a).size === a.length, { message: "duplicate shift type" })
      .optional(),
    rotationMode: z.enum(["lowest_census", "sequential"]).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "at least one field is required",
  });

/* ── Org theme (Settings → Appearance) ──────────────────────────────────────
 * PATCH /api/org/preferences { theme } is validated against this and MERGED
 * key by key into the stored theme, so two admins changing different keys
 * never undo each other. "Reset to defaults" writes ORG_THEME_DEFAULTS. */
export const ORG_THEME_DEFAULTS = {
  appName: "DocTurn",
  accent: "#2563EB",
  radius: 8,
  sidebar: "expanded",
  contentWidth: "standard",
  palette: "classic",
} as const;
export const orgThemePatchSchema = z
  .object({
    // Shown in the sidebar; printable characters only.
    appName: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .regex(/^[^\u0000-\u001f\u007f]*$/)
      .optional(),
    accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    radius: z.number().int().min(0).max(24).optional(),
    sidebar: z.enum(["expanded", "compact"]).optional(),
    contentWidth: z.enum(["standard", "wide", "full"]).optional(),
    palette: z.enum(["classic", "calm", "warm"]).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field is required" });

/* ── Consult-service catalog (Directory → Consult services) ─────────────────
 * Stored as org setting "consultServices" (read by the ER intake, the on-call
 * board and on-call message addressing) with a revision counter in
 * "consultServicesRev". Edited one item at a time (/api/org/consult-services). */
const consultServiceName = z.string().trim().min(1).max(80);
const consultPersonName = z.string().trim().min(1).max(120);
export const consultOnCallSchema = z
  .object({
    name: consultPersonName,
    avatar: z.string().trim().max(4).optional(),
    userId: z.number().int().positive().optional(),
  })
  .strict()
  .nullable();
export const consultServiceCreateSchema = z.object({ name: consultServiceName }).strict();
export const consultServicePatchSchema = z
  .object({
    name: consultServiceName.optional(),
    onCall: consultOnCallSchema.optional(),
    // Who an unanswered consult is sent on to (same shape as onCall).
    backup: consultOnCallSchema.optional(),
    // The service's phone line, shown wherever nobody could be alerted. "" clears it.
    phone: z.string().trim().max(32).regex(/^[0-9+()\-.\sxX#*]*$/).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field is required" });
export const consultMemberCreateSchema = z
  .object({
    name: consultPersonName,
    role: z.enum(["NP", "PA", "RN"]),
    avatar: z.string().trim().max(4).optional(),
  })
  .strict();
/** The legacy whole-catalog replace (PATCH /api/org/preferences { consultServices }). */
export const consultServicesArraySchema = z
  .array(z.object({ id: z.string().max(64).optional(), name: consultServiceName }).passthrough())
  .max(200);

/* ── Clinical screens (A.CON clinical) ────────────────────────────────────────
 * Bodies of the writes behind the ER director, director and patient-board
 * controls. Free text never carries control characters (C0, DEL, C1). */
const noControlChars = /^[^\u0000-\u001f\u007f-\u009f]*$/;

/** PUT /api/er/diversion — declare (true) or lift (false) ER diversion. */
export const erDiversionSchema = z.object({ active: z.boolean() }).strict();

/** PATCH /api/er/roster/:userId — an ER physician's on/off shift and shift. */
export const erRosterPatchSchema = z
  .object({ onShift: z.boolean().optional(), shiftType: z.enum(SHIFT_TYPE).optional() })
  .strict()
  .refine((v) => v.onShift !== undefined || v.shiftType !== undefined, { message: "at least one field is required" });

/** PATCH /api/patients/:id — the board's inline room / issue / unit edits (no status: it is derived from routing). */
export const patientPatchSchema = z
  .object({
    roomNumber: z.string().trim().min(1).max(PATIENT_TEXT_MAX.roomNumber).regex(noControlChars).optional(),
    issueSummary: z.string().trim().min(1).max(PATIENT_TEXT_MAX.issueSummary).regex(noControlChars).optional(),
    department: z.string().trim().min(1).max(PATIENT_TEXT_MAX.department).regex(noControlChars).optional(),
    // ESI 1–5: the sending ER physician corrects it while the request waits.
    acuity: z.number().int().min(1).max(5).optional(),
    ...patientIdentityFields,
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "at least one field is required" });

/** PATCH /api/hospitalists/:id/profile — the director's inline name / specialty edits. */
export const providerProfilePatchSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).regex(noControlChars).optional(),
    specialty: z.string().trim().min(1).max(80).regex(noControlChars).optional(),
  })
  .strict()
  .refine((v) => v.displayName !== undefined || v.specialty !== undefined, { message: "at least one field is required" });
