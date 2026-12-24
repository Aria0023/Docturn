import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, lte, ne, or, sql } from "drizzle-orm";
import { openMfaSecret, sealMfaSecret } from "./services/mfa-secret-crypto.js";
import type { AuditInput } from "./audit.js";
import type { DbType } from "./db.js";
import { attachmentStoreFor, FS_REF_PREFIX } from "./services/attachment-store.js";
import { getDb } from "./db.js";
import { normalizeUsername, usernameKey } from "./usernames.js";
import {
  admissionEvents,
  assignments,
  auditLogs,
  beds,
  broadcastAcknowledgments,
  careTeamMembers,
  criticalResults,
  complianceAttestations,
  contactPageSettings,
  conversations,
  departments,
  conversationDone,
  deviceTokens,
  directoryFavorites,
  emergencyBroadcasts,
  equipment,
  featureFlags,
  hospitalists,
  landingPageSettings,
  mfaBackupCodes,
  mfaCredentials,
  messageAttachments,
  messageDeliveryStatus,
  messageTemplates,
  messages,
  orgIntegrationCredentials,
  orgSettings,
  organizations,
  patientConsults,
  patients,
  pendingRegistrations,
  unroutedRegistrations,
  phiAccessLogs,
  retainedComplianceRecords,
  securityIncidents,
  smsHistory,
  suggestions,
  userPins,
  pinUnlockFailures,
  userPreferences,
  userReminderPrefs,
  userSoundPrefs,
  users,
  jobLeases,
  ssoConnections,
  scimTokens,
  orgSessionPolicy,
  userSessions,
  userThemePrefs,
  rateLimitHits,
  seatSnapshots,
  billingPlans,
  orgContracts,
  billingInvoices,
  billingCounters,
  retainedInvoices,
  billingEvents,
  billingPayments,
  type BillingPayment,
  type JobLease,
  type SsoConnection,
  type ScimToken,
  type OrgSessionPolicy,
  type UserThemePrefs,
  type SeatSnapshot,
  type InsertSeatSnapshot,
  type BillingPlan,
  type InsertBillingPlan,
  purchaseRequests,
  reportDefinitions,
  userPresence,
  patientHandoffs,
  assignmentFacts,
  demoInvites,
  codeProtocols,
  codeActivations,
  codeActivationMembers,
  codeActivationSteps,
  scheduleSwaps,
  timeOffRequests,
  type ScheduleSwap,
  type InsertScheduleSwap,
  type TimeOffRequest,
  type InsertTimeOffRequest,
  type PurchaseRequest,
  type InsertPurchaseRequest,
  type OrgContract,
  type InsertOrgContract,
  type BillingInvoice,
  type InsertBillingInvoice,
  type RetainedInvoice,
  type BillingEvent,
  type DirectoryFavorite,
  type FavoriteTargetKind,
  type UserPin,
  type UserReminderPrefs,
  type UserSoundPrefs,
  type Assignment,
  type AssignmentStatus,
  type AuditLog,
  type Bed,
  type BroadcastAck,
  type AttestationStatus,
  type CareTeamMember,
  type ComplianceAttestation,
  type Conversation,
  type Department,
  type DeviceToken,
  type EmergencyBroadcast,
  type Equipment,
  type ForwardedFrom,
  type Hospitalist,
  type InsertHospitalist,
  type Message,
  type MessageTemplate,
  type MessageAttachment,
  type MessageDeliveryStatus,
  type Organization,
  type OrgIntegrationCredential,
  type PatientConsult,
  type CriticalResult,
  type PendingRegistration,
  type Patient,
  type RetainedComplianceRecord,
  type User,
} from "@shared/schema";

/** Insert shape for a patient — the EHR id (MRN/CSN) is optional. */
type PatientOptional = "ehrId" | "fullName" | "dateOfBirth" | "mrn" | "source" | "bedUnit" | "bedReadyAt" | "bedReadyBy" | "escalatedAt" | "dischargedAt" | "consultOnly" | "requestKey" | "noRoomAt";
export type NewPatient = Omit<Patient, "id" | "createdAt" | PatientOptional> & Partial<Pick<Patient, PatientOptional>>;

/** Insert shape for an assignment — the outcome / alert-chase columns start empty. */
type AssignmentOptional = "acceptedAt" | "endReason" | "repushDueAt" | "smsDueAt";
export type NewAssignment = Omit<Assignment, "id" | "createdAt" | "resolvedAt" | AssignmentOptional> & Partial<Pick<Assignment, AssignmentOptional>>;

/** The executor handed to a `db.transaction()` callback. */
type Tx = Parameters<Parameters<DbType["transaction"]>[0]>[0];

/** Insert shape for one row of the six-year retained compliance archive. */
export type NewRetainedComplianceRecord = Omit<RetainedComplianceRecord, "id" | "archivedAt">;

/**
 * WHERE clause selecting a tenant's rows in a table whose organization_id is
 * nullable but whose user_id is one of the tenant's users: `org = id OR
 * user_id IN (users)`. Used by the archive + cascade so a user-keyed row with
 * a NULL (or foreign) organization is still treated as the tenant's.
 */
function tenantRowsScope(orgId: number, userIds: number[]) {
  return (
    orgCol: typeof auditLogs.organizationId | typeof phiAccessLogs.organizationId | typeof securityIncidents.organizationId | typeof smsHistory.organizationId,
    userCol: typeof auditLogs.userId | typeof phiAccessLogs.userId | typeof securityIncidents.userId | typeof smsHistory.userId,
  ) => (userIds.length ? or(eq(orgCol, orgId), inArray(userCol, userIds))! : eq(orgCol, orgId));
}

/**
 * Normalize a timestamp aggregate. Depending on driver, `min()`/`max()` over a
 * timestamp column arrives as a Date or as an ISO string — accept both.
 */
function toDate(v: unknown): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Insert shape for an organization: a new tenant is never born suspended. */
export type NewOrganization = Omit<
  Organization,
  "id" | "suspendedAt" | "suspendedReason" | "deletionScheduledAt" | "deletionDueAt" | "deletionRequestedBy"
> &
  Partial<Pick<Organization, "suspendedAt" | "suspendedReason" | "deletionScheduledAt" | "deletionDueAt" | "deletionRequestedBy">>;

/**
 * The audit actions that record a COMPLETED sign-in (password, second factor,
 * single sign-on). Mirrored by the partial index audit_logs_signin_idx
 * (server/db.ts) — keep the two lists identical.
 */
export const SIGN_IN_AUDIT_ACTIONS = ["auth.login", "auth.login_mfa", "sso.login"] as const;

/** Insert shape for a message; forwarding provenance is optional (NULL = original). */
export type NewMessage = Omit<
  Message,
  "id" | "createdAt" | "deletedAt" | "forwardedFrom" | "clientMessageId"
> & { forwardedFrom?: ForwardedFrom | null; clientMessageId?: string | null };

/** Thread page size: default when a caller names none, and the hard cap. */
export const MESSAGE_PAGE_DEFAULT = 50;
export const MESSAGE_PAGE_MAX = 200;
export interface MessagePageOptions {
  limit?: number;
  beforeId?: number;
  afterId?: number;
}

/** One page of an audit / PHI-access trail, oldest first (E2 audit export). */
export interface TrailPageOptions {
  limit: number;
  /** Keyset cursor: only rows with a GREATER id. */
  afterId?: number;
  /** Inclusive range on created_at. */
  from?: Date | null;
  to?: Date | null;
  /** Only this user's own rows. */
  userId?: number | null;
}
function clampPage(limit: number | undefined): number {
  const n = Number.isFinite(limit) ? Math.floor(limit as number) : MESSAGE_PAGE_DEFAULT;
  return Math.min(MESSAGE_PAGE_MAX, Math.max(1, n));
}

/** Fields a director may set on a manual compliance attestation. */
export interface AttestationPatch {
  status: AttestationStatus;
  owner?: string | null;
  note?: string | null;
  evidenceUrl?: string | null;
  reviewDue?: Date | null;
}

/** Aggregate shape of one org's audit trail — counts and dates, never rows. */
export interface AuditStats {
  total: number;
  last24h: number;
  last30d: number;
  oldestAt: Date | null;
  newestAt: Date | null;
  byRisk: Record<string, number>;
  byAction: Record<string, number>;
}

/** Aggregate shape of one org's PHI-access trail. */
export interface PhiAccessStats {
  total: number;
  /** Reads = safe HTTP methods (GET/HEAD). */
  reads: number;
  writes: number;
  oldestAt: Date | null;
  newestAt: Date | null;
}

export interface AttachmentStats {
  count: number;
  totalBytes: number;
}

/**
 * Cross-tenant ROW COUNTS ONLY (integers — never rows, ids or content). The
 * tenant-isolation control needs to know that other tenants' rows exist in this
 * database, otherwise "the scoped query returned only my org's rows" proves
 * nothing on a single-tenant database. No caller may use this to read data.
 */
export interface GlobalRowCounts {
  organizations: number;
  users: number;
  patients: number;
  assignments: number;
  auditLogs: number;
}

/**
 * The single data-access surface. EVERY tenant-scoped method takes
 * `organizationId` as its first argument and filters by it — a route handler
 * literally cannot read another tenant's rows through this interface. The
 * `developer` role bypasses scoping at the route layer (audited), never here.
 */
/**
 * Remove the stored bytes behind attachment refs (a no-op for inline "db" refs,
 * an unlink for "fsenc:" files). Returns how many could NOT be removed; the
 * caller decides whether that is worth an audit row. Never throws.
 */
export async function deleteAttachmentFiles(refs: string[]): Promise<number> {
  let failures = 0;
  for (const ref of refs) {
    try {
      await attachmentStoreFor(ref).delete(ref);
    } catch {
      failures++;
    }
  }
  return failures;
}

/** What a retention purge removed for one org (audited by the sweep). */
export interface RetentionPurgeResult {
  messages: number;
  /** Attachment rows removed with those messages. */
  attachments: number;
  /** Encrypted attachment FILES the store could not remove (rows are gone). */
  fileDeleteFailures: number;
}

/** What an orphan (never-linked) attachment purge removed for one org. */
export interface OrphanPurgeResult {
  attachments: number;
  fileDeleteFailures: number;
}

/** What a patient purge removed, per table (audited by the callers). */
export interface PurgeResult {
  patients: number;
  assignments: number;
  consults: number;
  conversations: number;
  messages: number;
  attachments: number;
}

/** Another non-void invoice of this organization already covers part of the period. */
export class InvoicePeriodTakenError extends Error {
  constructor(public invoiceId: number) {
    super("period_already_invoiced");
  }
}

/**
 * A money movement refused inside its transaction (docs/BILLING.md §5). The
 * code is what the route answers; nothing was written.
 */
export class InvoiceMoneyError extends Error {
  constructor(
    public code:
      | "not_found"
      | "not_issued"
      | "is_void"
      | "already_paid"
      | "more_than_balance"
      | "not_paid"
      | "more_than_paid"
      | "payment_not_found"
      | "already_reversed"
      | "too_large",
    public detail: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface IStorage {
  // organizations
  getOrganization(id: number): Promise<Organization | undefined>;
  getOrganizationByCode(code: string): Promise<Organization | undefined>;
  updateOrganization(
    id: number,
    patch: Partial<Organization>,
  ): Promise<Organization | undefined>;
  createOrganization(org: NewOrganization): Promise<Organization>;

  // users
  getUser(orgId: number, id: number): Promise<User | undefined>;
  getUserById(id: number): Promise<User | undefined>;
  getUserByUsername(orgId: number, username: string): Promise<User | undefined>;
  listUsers(orgId: number): Promise<User[]>;
  createUser(user: Omit<User, "id" | "createdAt" | "mustChangePassword" | "disabledAt" | "passwordChangedAt" | "jobTitle" | "firstSignedInAt" | "operatorRole"> & Partial<Pick<User, "mustChangePassword" | "disabledAt" | "passwordChangedAt" | "jobTitle" | "firstSignedInAt" | "operatorRole">>): Promise<User>;

  // hospitalists
  getHospitalist(orgId: number, id: number): Promise<Hospitalist | undefined>;
  getHospitalistByUser(
    orgId: number,
    userId: number,
  ): Promise<Hospitalist | undefined>;
  listHospitalists(orgId: number): Promise<Hospitalist[]>;
  listWorkingHospitalists(orgId: number): Promise<Hospitalist[]>;
  createHospitalist(h: InsertHospitalist): Promise<Hospitalist>;
  updateHospitalist(
    orgId: number,
    id: number,
    patch: Partial<Hospitalist>,
  ): Promise<Hospitalist | undefined>;
  deleteHospitalist(orgId: number, id: number): Promise<void>;
  bulkSetWorking(orgId: number, working: boolean): Promise<void>;
  /** User ids whose APPROVED time-off window contains `dateStr` (YYYY-MM-DD). */
  activeTimeOffUserIds(orgId: number, dateStr: string): Promise<Set<number>>;

  // patients
  getPatient(orgId: number, id: number): Promise<Patient | undefined>;
  listPatients(orgId: number): Promise<Patient[]>;
  createPatient(p: NewPatient): Promise<Patient>;
  updatePatient(
    orgId: number,
    id: number,
    patch: Partial<Patient>,
  ): Promise<Patient | undefined>;

  // assignments
  getAssignment(orgId: number, id: number): Promise<Assignment | undefined>;
  listAssignments(orgId: number): Promise<Assignment[]>;
  listPendingForHospitalist(
    orgId: number,
    hospitalistId: number,
  ): Promise<Assignment[]>;
  listAcceptedForHospitalist(
    orgId: number,
    hospitalistId: number,
  ): Promise<Assignment[]>;
  listPendingExpired(now: Date, limit: number): Promise<Assignment[]>;
  hasPendingForHospitalist(
    orgId: number,
    hospitalistId: number,
  ): Promise<boolean>;
  createAssignment(
    a: NewAssignment,
  ): Promise<Assignment>;
  /** Admissions-ledger counts (PHI-free, survive purges): see admissionEvents. */
  countAdmissionEvents(
    orgId: number,
    opts: { since: Date | null; dayAgo: Date },
  ): Promise<{ since: number; sinceRemoved: number; last24h: number }>;
  /** Pending requests routed to any owner whose unit has `memberUserId` On call. */
  listPendingForUnitMember(orgId: number, memberUserId: number): Promise<Array<Assignment & { ownerUserId: number }>>;
  /** Assignments `userId` accepted on a unit owner's behalf (still accepted). */
  listAcceptedByUser(orgId: number, userId: number): Promise<Assignment[]>;
  updateAssignment(
    orgId: number,
    id: number,
    patch: Partial<Assignment>,
  ): Promise<Assignment | undefined>;

  // messaging
  listConversationsForUser(
    orgId: number,
    userId: number,
  ): Promise<Conversation[]>;
  getConversation(
    orgId: number,
    id: number,
  ): Promise<Conversation | undefined>;
  createConversation(
    c: Omit<Conversation, "id" | "createdAt" | "createdByUserId"> & { createdByUserId?: number | null },
  ): Promise<Conversation>;
  /** Replace a conversation's member list (group membership changes). */
  setConversationParticipants(
    orgId: number,
    conversationId: number,
    participantIds: number[],
  ): Promise<Conversation | undefined>;
  getConversationByPatient(
    orgId: number,
    patientId: number,
  ): Promise<Conversation | undefined>;
  purgeMessagesOlderThan(orgId: number, cutoff: Date): Promise<RetentionPurgeResult>;
  purgeUnlinkedAttachmentsOlderThan(
    orgId: number,
    cutoff: Date,
  ): Promise<OrphanPurgeResult>;
  /** File ids ("fsenc:" refs without the prefix) of this org's encrypted-file attachments. */
  listEncryptedAttachmentFileIds(orgId: number): Promise<string[]>;
  /**
   * The same across EVERY tenant — used only to decide whether a file on disk
   * is referenced at all (files carry no tenant). Never returned to a caller.
   */
  listAllEncryptedAttachmentFileIds(): Promise<string[]>;
  /** A covering/forward copy of `originalMessageId` already in `conversationId`, if any. */
  findForwardedCopy(
    orgId: number,
    conversationId: number,
    originalMessageId: number,
  ): Promise<Message | undefined>;
  /** Every covering copy (DND / escalation) made of an original message. */
  listCoveringCopies(orgId: number, originalMessageId: number): Promise<Message[]>;
  listConsultsForOrg(orgId: number): Promise<PatientConsult[]>;
  countMessagesSince(orgId: number, since: Date): Promise<number>;
  /** Assignment rows created in the org at or after `since` (developer console). */
  countAssignmentsSince(orgId: number, since: Date): Promise<number>;
  listStatAckLatencies(orgId: number): Promise<number[]>;
  /**
   * One bounded page of a thread, ascending by id (A.CON-SHO-65). Without a
   * cursor: the newest `limit`; `beforeId`: the newest `limit` older than it;
   * `afterId`: the oldest `limit` newer than it. `hasMore` = the server holds
   * more in that direction. `limit` is clamped to 1..MESSAGE_PAGE_MAX.
   */
  listMessagesPage(
    orgId: number,
    conversationId: number,
    opts?: MessagePageOptions,
  ): Promise<{ messages: Message[]; hasMore: boolean }>;
  /** The newest live message of each conversation (one indexed read). */
  lastMessagesFor(orgId: number, conversationIds: number[]): Promise<Map<number, Message>>;
  /** Per conversation: live messages whose delivery row for `userId` is unread. */
  unreadCountsFor(
    orgId: number,
    userId: number,
    conversationIds: number[],
  ): Promise<Map<number, number>>;
  /**
   * Live messages with id > afterId across `conversationIds`, ascending,
   * at most `limit` (reconnect resync).
   */
  listMessagesAfter(
    orgId: number,
    conversationIds: number[],
    afterId: number,
    limit: number,
  ): Promise<{ messages: Message[]; hasMore: boolean }>;
  /**
   * Recipient delivery rows (never the sender's own) of live messages with
   * id <= maxMessageId in `conversationIds` that were delivered, read,
   * acknowledged, STAT-re-alerted or STAT-escalated at/after `since` —
   * receipts a disconnected client missed.
   */
  listReceiptChangesSince(
    orgId: number,
    conversationIds: number[],
    since: Date,
    maxMessageId: number,
    limit: number,
  ): Promise<Array<MessageDeliveryStatus & { conversationId: number }>>;
  /** Messages in `conversationIds` recalled (soft-deleted) at/after `since`. */
  listRecalledSince(
    orgId: number,
    conversationIds: number[],
    since: Date,
    limit: number,
  ): Promise<Array<{ messageId: number; conversationId: number }>>;
  createMessage(m: NewMessage): Promise<Message>;
  getMessage(orgId: number, id: number): Promise<Message | undefined>;
  softDeleteMessage(orgId: number, id: number): Promise<void>;
  createDeliveryStatuses(
    rows: Array<Omit<MessageDeliveryStatus, "id" | "escalatedToUserId"> & { escalatedToUserId?: number | null }>,
  ): Promise<void>;
  markRead(userId: number, messageIds: number[]): Promise<void>;
  /**
   * Stamp delivered_at on this user's not-yet-delivered rows (the given
   * messages, or all of them): one of THEIR devices has now received the
   * message. Returns only the rows this call changed.
   */
  markDelivered(
    orgId: number,
    userId: number,
    messageIds?: number[],
  ): Promise<{ at: Date; rows: Array<{ messageId: number; conversationId: number; senderId: number }> }>;
  /** Who the escalation step handed a delivery row's message to. */
  setDeliveryEscalatedTo(deliveryId: number, userId: number): Promise<void>;
  /** STATs from others that `userId` has not acknowledged, oldest first: ids only. */
  statAwaitingDetailFor(
    orgId: number,
    userId: number,
    conversationIds: number[],
  ): Promise<Array<{ conversationId: number; messageId: number; senderId: number; createdAt: Date }>>;
  listDeliveryForMessages(
    messageIds: number[],
  ): Promise<MessageDeliveryStatus[]>;
  listUnackedStatDeliveries(): Promise<
    Array<{
      deliveryId: number;
      userId: number;
      realertedAt: Date | null;
      escalatedAt: Date | null;
      messageId: number;
      conversationId: number;
      organizationId: number;
      senderId: number;
      createdAt: Date;
    }>
  >;
  /** `at` (default now) is the time stored — the sweep sends the same value
   * in its STAT_REALERT / STAT_ESCALATED frames. */
  markDeliveryRealerted(deliveryId: number, at?: Date): Promise<boolean>;
  markDeliveryEscalated(deliveryId: number, at?: Date): Promise<boolean>;
  releaseDeliveryEscalation(deliveryId: number): Promise<void>;
  advanceRotationIndex(orgId: number): Promise<void>;
  pendingCountsByHospitalist(orgId: number): Promise<Map<number, number>>;

  // message attachments
  createAttachment(a: {
    organizationId: number;
    uploaderId: number;
    fileName: string;
    mimeType: string;
    byteSize: number;
    dataBase64: string;
    durationMs?: number | null;
  }): Promise<{ id: number }>;
  getAttachment(
    orgId: number,
    id: number,
  ): Promise<MessageAttachment | undefined>;
  linkAttachmentsToMessage(
    orgId: number,
    messageId: number,
    ids: number[],
    uploaderId: number,
  ): Promise<void>;
  listAttachmentsForMessages(
    orgId: number,
    messageIds: number[],
  ): Promise<
    Array<{
      id: number;
      messageId: number | null;
      fileName: string;
      mimeType: string;
      byteSize: number;
    }>
  >;

  addConversationParticipant(
    orgId: number,
    conversationId: number,
    userId: number,
  ): Promise<Conversation | undefined>;

  // config
  getOrgSetting(orgId: number, key: string): Promise<unknown>;
  setOrgSetting(
    orgId: number,
    key: string,
    value: unknown,
    updatedBy: number | null,
  ): Promise<void>;
  mutateOrgSettings<R>(
    orgId: number,
    keys: readonly string[],
    updatedBy: number | null,
    fn: (current: Record<string, unknown>) => { write?: Record<string, unknown>; result: R },
  ): Promise<R>;
  // per-hospital integration credentials (ciphertext only — server/integrations/)
  getIntegrationCredential(orgId: number, integrationId: string): Promise<OrgIntegrationCredential | undefined>;
  listIntegrationCredentials(integrationId?: string): Promise<OrgIntegrationCredential[]>;
  upsertIntegrationCredential(
    row: Omit<OrgIntegrationCredential, "id" | "updatedAt">,
  ): Promise<OrgIntegrationCredential>;
  deleteIntegrationCredential(orgId: number, integrationId: string): Promise<boolean>;
  getUserPreference(userId: number, key: string): Promise<unknown>;
  setUserPreference(
    orgId: number,
    userId: number,
    key: string,
    value: unknown,
  ): Promise<void>;

  // audit & phi
  /** Insert one audit row and return it (callers cross-reference its id). */
  appendAudit(row: AuditInput): Promise<AuditLog>;
  logPhiAccess(row: {
    organizationId: number;
    userId: number;
    /** The real operator when `userId` is an impersonated identity. */
    impersonatorUserId?: number | null;
    /** The person whose screens an operator was viewing (read-only view-as). */
    subjectUserId?: number | null;
    resource: string;
    /** Id of the specific record read (conversation id, patient id, …). */
    resourceId?: number | null;
    /** Patient the read concerns, when the record is patient-linked. */
    patientId?: number | null;
    method: string;
    ip?: string;
    userAgent?: string;
  }): Promise<void>;
  countPhiAccess(orgId: number, userId?: number): Promise<number>;
  /** Copy an org's audit/PHI/security rows into the six-year retained archive. */
  /** Write one record straight into the retained archive (e.g. the deletion of the tenant itself). */
  appendRetainedComplianceRecord(
    row: NewRetainedComplianceRecord,
  ): Promise<RetainedComplianceRecord>;
  listRetainedComplianceRecords(
    orgId?: number,
    limit?: number,
  ): Promise<RetainedComplianceRecord[]>;
  countRetainedComplianceRecords(orgId?: number): Promise<number>;

  // ── continuous compliance monitoring (org-scoped) ────────────────────────────
  listAttestations(orgId: number): Promise<ComplianceAttestation[]>;
  upsertAttestation(
    orgId: number,
    controlId: string,
    patch: AttestationPatch,
    userId: number,
  ): Promise<ComplianceAttestation>;
  auditStats(orgId: number): Promise<AuditStats>;
  phiAccessStats(orgId: number): Promise<PhiAccessStats>;
  attachmentStats(orgId: number): Promise<AttachmentStats>;
  lastAuditActivityByUser(orgId: number): Promise<Map<number, Date>>;
  globalRowCounts(): Promise<GlobalRowCounts>;

  // ── comms KPIs (org-scoped) ──────────────────────────────────────────────────
  avgStatAckSeconds(orgId: number, since: Date): Promise<number | null>;
  avgConsultResponseSeconds(orgId: number, since: Date): Promise<number | null>;

  // ── enterprise readiness (docs/ENTERPRISE_READINESS.md) ─────────────────────
  // Background-job leases (not tenant data). claimJobLease is ONE atomic
  // statement: it succeeds only when no unexpired lease exists.
  claimJobLease(name: string, holder: string, leaseMs: number): Promise<boolean>;
  releaseJobLeases(holder: string): Promise<number>;
  listJobLeases(): Promise<JobLease[]>;
  // Per-org OIDC SSO connection (ciphertext + non-secret fields only).
  getSsoConnection(orgId: number): Promise<SsoConnection | undefined>;
  upsertSsoConnection(row: Omit<SsoConnection, "id" | "createdAt" | "updatedAt">): Promise<SsoConnection>;
  deleteSsoConnection(orgId: number): Promise<boolean>;
  // Per-org SCIM bearer tokens (hash only).
  createScimToken(row: Omit<ScimToken, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ScimToken>;
  listScimTokens(orgId: number): Promise<ScimToken[]>;
  getScimTokenByHash(tokenHash: string): Promise<ScimToken | undefined>;
  touchScimToken(orgId: number, id: number, at: Date): Promise<void>;
  revokeScimToken(orgId: number, id: number): Promise<boolean>;
  // Per-org session policy.
  getOrgSessionPolicy(orgId: number): Promise<OrgSessionPolicy | undefined>;
  upsertOrgSessionPolicy(row: Omit<OrgSessionPolicy, "id" | "updatedAt">): Promise<OrgSessionPolicy>;
  deleteOrgSessionPolicy(orgId: number): Promise<boolean>;
  // Per-user display preset.
  getThemePrefs(orgId: number, userId: number): Promise<UserThemePrefs | undefined>;
  setThemePrefs(
    orgId: number,
    userId: number,
    patch: Partial<Pick<UserThemePrefs, "preset" | "textSize" | "followDevice">>,
  ): Promise<UserThemePrefs>;
  // Shared rate-limit counters (not tenant data).
  incrementRateLimitHit(key: string, windowMs: number): Promise<{ count: number; windowStart: Date }>;
  decrementRateLimitHit(key: string): Promise<void>;
  resetRateLimitKey(key: string): Promise<void>;
  resetRateLimitPrefix(prefix: string): Promise<void>;
  pruneRateLimitHits(olderThanMs: number): Promise<number>;
}

export class DatabaseStorage implements IStorage {
  constructor(private readonly db: DbType = getDb()) {}

  // ── organizations ──────────────────────────────────────────────────────────
  async getOrganization(id: number) {
    const [row] = await this.db
      .select()
      .from(organizations)
      .where(eq(organizations.id, id));
    return row;
  }
  async getOrganizationByCode(code: string) {
    const [row] = await this.db
      .select()
      .from(organizations)
      .where(eq(organizations.code, code.toUpperCase()));
    return row;
  }
  async updateOrganization(id: number, patch: Partial<Organization>) {
    const [row] = await this.db
      .update(organizations)
      .set(patch)
      .where(eq(organizations.id, id))
      .returning();
    return row;
  }
  async createOrganization(org: NewOrganization) {
    const [row] = await this.db.insert(organizations).values(org).returning();
    return row!;
  }
  /**
   * A new tenant together with its first account (developer console → New
   * tenant → "first director"), in ONE transaction: a refused account (a
   * constraint, a crash) leaves no half-provisioned organization behind.
   */
  async createOrganizationWithFirstUser(
    org: NewOrganization,
    first: { username: string; passwordHash: string; role: User["role"]; displayName: string },
  ): Promise<{ organization: Organization; user: User }> {
    return this.db.transaction(async (tx) => {
      const [organization] = await tx.insert(organizations).values(org).returning();
      const [user] = await tx
        .insert(users)
        .values({
          organizationId: organization!.id,
          username: normalizeUsername(first.username),
          passwordHash: first.passwordHash,
          role: first.role,
          displayName: first.displayName,
          credential: null,
          phone: null,
          twoFactorEnabled: false,
          mustChangePassword: true,
        })
        .returning();
      return { organization: organization!, user: user! };
    });
  }
  /**
   * End every session of every person in the org, durably: a session issued
   * before `at` never resolves again (server/auth.ts sessionsRevokedForUser).
   * Returns the ids, so the caller can close their live sockets.
   */
  async revokeOrgSessions(orgId: number, at: Date): Promise<number[]> {
    const rows = await this.db
      .update(users)
      .set({ sessionsRevokedAt: at })
      .where(eq(users.organizationId, orgId))
      .returning({ id: users.id });
    return rows.map((r) => r.id);
  }
  /**
   * Invoices that are part of the operator's books — issued or paid. While
   * any exists the tenant cannot be deleted (routes/dev.ts); drafts and voided
   * invoices do not count.
   */
  async countFinalInvoices(orgId: number): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, orgId), inArray(billingInvoices.status, ["issued", "paid"])));
    return Number(row?.n ?? 0);
  }
  /**
   * Per-organization usage for the developer console — COUNTS and one
   * timestamp, never a row or any content. Three grouped queries for the
   * whole platform: accounts (the users table), messages sent since `since`
   * (messages_org_created_idx) and the last successful sign-in as the audit
   * trail records it (audit_logs_signin_idx) — there is no last-login column.
   */
  async orgUsageSummary(since: Date): Promise<
    Array<{ organizationId: number; totalUsers: number; activeUsers: number; messagesSince: number; lastSignInAt: Date | null }>
  > {
    const [people, msgs, signIns] = await Promise.all([
      this.db
        .select({
          organizationId: users.organizationId,
          total: sql<number>`count(*)`,
          active: sql<number>`count(*) filter (where ${users.disabledAt} is null)`,
        })
        .from(users)
        .groupBy(users.organizationId),
      this.db
        .select({ organizationId: messages.organizationId, n: sql<number>`count(*)` })
        .from(messages)
        .where(gte(messages.createdAt, since))
        .groupBy(messages.organizationId),
      this.db
        .select({ organizationId: auditLogs.organizationId, last: sql<string | null>`max(${auditLogs.createdAt})` })
        .from(auditLogs)
        .where(inArray(auditLogs.action, [...SIGN_IN_AUDIT_ACTIONS]))
        .groupBy(auditLogs.organizationId),
    ]);
    const out = new Map<number, { organizationId: number; totalUsers: number; activeUsers: number; messagesSince: number; lastSignInAt: Date | null }>();
    const row = (id: number) => {
      let r = out.get(id);
      if (!r) out.set(id, (r = { organizationId: id, totalUsers: 0, activeUsers: 0, messagesSince: 0, lastSignInAt: null }));
      return r;
    };
    for (const p of people) Object.assign(row(p.organizationId), { totalUsers: Number(p.total), activeUsers: Number(p.active) });
    for (const m of msgs) row(m.organizationId).messagesSince = Number(m.n);
    for (const a of signIns) if (a.organizationId != null) row(a.organizationId).lastSignInAt = toDate(a.last);
    return [...out.values()];
  }

  // ── users ──────────────────────────────────────────────────────────────────
  async getUser(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(users)
      .where(and(eq(users.organizationId, orgId), eq(users.id, id)));
    return row;
  }
  /** The first real sign-in. Set once; never moved afterwards. */
  async markUserSignedIn(id: number, at: Date = new Date()): Promise<void> {
    await this.db
      .update(users)
      .set({ firstSignedInAt: at })
      .where(and(eq(users.id, id), isNull(users.firstSignedInAt)));
  }
  async getUserById(id: number) {
    const [row] = await this.db.select().from(users).where(eq(users.id, id));
    return row;
  }
  /**
   * Case- and surrounding-whitespace-insensitive (server/usernames.ts): "Chen"
   * and "chen " find the account "chen". The unique index on
   * (organization_id, lower(username)) guarantees at most one match.
   */
  async getUserByUsername(orgId: number, username: string) {
    const [row] = await this.db
      .select()
      .from(users)
      .where(
        and(eq(users.organizationId, orgId), sql`lower(${users.username}) = ${usernameKey(username)}`),
      );
    return row;
  }
  async listUsers(orgId: number) {
    return this.db
      .select()
      .from(users)
      .where(eq(users.organizationId, orgId))
      .orderBy(asc(users.id));
  }
  async createUser(user: Omit<User, "id" | "createdAt" | "mustChangePassword" | "disabledAt" | "passwordChangedAt" | "sessionsRevokedAt" | "jobTitle" | "firstSignedInAt" | "operatorRole"> & Partial<Pick<User, "mustChangePassword" | "disabledAt" | "passwordChangedAt" | "sessionsRevokedAt" | "jobTitle" | "firstSignedInAt" | "operatorRole">>) {
    // Stored trimmed; uniqueness is on lower(username) (server/db.ts).
    const [row] = await this.db.insert(users).values({ ...user, username: normalizeUsername(user.username) }).returning();
    return row!;
  }

  // ── hospitalists ─────────────────────────────────────────────────────────────
  async getHospitalist(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(hospitalists)
      .where(
        and(eq(hospitalists.organizationId, orgId), eq(hospitalists.id, id)),
      );
    return row;
  }
  async getHospitalistByUser(orgId: number, userId: number) {
    const [row] = await this.db
      .select()
      .from(hospitalists)
      .where(
        and(
          eq(hospitalists.organizationId, orgId),
          eq(hospitalists.userId, userId),
        ),
      );
    return row;
  }
  async listHospitalists(orgId: number) {
    return this.db
      .select()
      .from(hospitalists)
      .where(eq(hospitalists.organizationId, orgId))
      .orderBy(asc(hospitalists.rotationOrder), asc(hospitalists.id));
  }
  /**
   * On shift AND able to answer: the account can sign in (not deactivated)
   * and holds a role that may accept an admission (the same three the accept
   * route allows). Whatever a profile row says, nobody else is "working" —
   * this is what round-robin draws from, so the rule lives in the query, not
   * in every caller.
   */
  async listWorkingHospitalists(orgId: number) {
    return this.db
      .select()
      .from(hospitalists)
      .where(
        and(
          eq(hospitalists.organizationId, orgId),
          eq(hospitalists.working, true),
          sql`EXISTS (SELECT 1 FROM users u WHERE u.id = ${hospitalists.userId} AND u.disabled_at IS NULL AND u.role IN ('hospitalist', 'director', 'developer'))`,
        ),
      )
      .orderBy(asc(hospitalists.rotationOrder), asc(hospitalists.id));
  }
  async createHospitalist(h: InsertHospitalist) {
    const [row] = await this.db.insert(hospitalists).values(h).returning();
    return row!;
  }
  async updateHospitalist(
    orgId: number,
    id: number,
    patch: Partial<Hospitalist>,
  ) {
    const [row] = await this.db
      .update(hospitalists)
      .set(patch)
      .where(
        and(eq(hospitalists.organizationId, orgId), eq(hospitalists.id, id)),
      )
      .returning();
    return row;
  }
  async deleteHospitalist(orgId: number, id: number) {
    await this.db
      .delete(hospitalists)
      .where(
        and(eq(hospitalists.organizationId, orgId), eq(hospitalists.id, id)),
      );
  }
  /** "All on shift" never puts an account that cannot answer back on the rotation. */
  async bulkSetWorking(orgId: number, working: boolean) {
    await this.db
      .update(hospitalists)
      .set({ working })
      .where(
        working
          ? and(
              eq(hospitalists.organizationId, orgId),
              sql`EXISTS (SELECT 1 FROM users u WHERE u.id = ${hospitalists.userId} AND u.disabled_at IS NULL AND u.role IN ('hospitalist', 'director', 'developer'))`,
            )
          : eq(hospitalists.organizationId, orgId),
      );
  }

  // ── schedule self-service: swaps + time off ────────────────────────────────
  async createScheduleSwap(row: InsertScheduleSwap): Promise<ScheduleSwap> {
    const [r] = await this.db.insert(scheduleSwaps).values(row).returning();
    return r!;
  }
  async getScheduleSwap(orgId: number, id: number): Promise<ScheduleSwap | undefined> {
    const [r] = await this.db
      .select()
      .from(scheduleSwaps)
      .where(and(eq(scheduleSwaps.organizationId, orgId), eq(scheduleSwaps.id, id)));
    return r;
  }
  async listScheduleSwaps(orgId: number): Promise<ScheduleSwap[]> {
    return this.db
      .select()
      .from(scheduleSwaps)
      .where(eq(scheduleSwaps.organizationId, orgId))
      .orderBy(desc(scheduleSwaps.createdAt), desc(scheduleSwaps.id));
  }
  async updateScheduleSwap(
    orgId: number,
    id: number,
    patch: Partial<ScheduleSwap>,
  ): Promise<ScheduleSwap | undefined> {
    const [r] = await this.db
      .update(scheduleSwaps)
      .set(patch)
      .where(and(eq(scheduleSwaps.organizationId, orgId), eq(scheduleSwaps.id, id)))
      .returning();
    return r;
  }
  /**
   * Flip a swap pending→next ONLY if it is still pending, in one statement, so
   * two colleagues claiming the same open offer can never both win.
   */
  async claimScheduleSwap(
    orgId: number,
    id: number,
    patch: Partial<ScheduleSwap>,
  ): Promise<ScheduleSwap | undefined> {
    const [r] = await this.db
      .update(scheduleSwaps)
      .set(patch)
      .where(
        and(
          eq(scheduleSwaps.organizationId, orgId),
          eq(scheduleSwaps.id, id),
          eq(scheduleSwaps.status, "pending"),
        ),
      )
      .returning();
    return r;
  }

  async createTimeOff(row: InsertTimeOffRequest): Promise<TimeOffRequest> {
    const [r] = await this.db.insert(timeOffRequests).values(row).returning();
    return r!;
  }
  async getTimeOff(orgId: number, id: number): Promise<TimeOffRequest | undefined> {
    const [r] = await this.db
      .select()
      .from(timeOffRequests)
      .where(and(eq(timeOffRequests.organizationId, orgId), eq(timeOffRequests.id, id)));
    return r;
  }
  async listTimeOff(orgId: number): Promise<TimeOffRequest[]> {
    return this.db
      .select()
      .from(timeOffRequests)
      .where(eq(timeOffRequests.organizationId, orgId))
      .orderBy(desc(timeOffRequests.createdAt), desc(timeOffRequests.id));
  }
  async updateTimeOff(
    orgId: number,
    id: number,
    patch: Partial<TimeOffRequest>,
  ): Promise<TimeOffRequest | undefined> {
    const [r] = await this.db
      .update(timeOffRequests)
      .set(patch)
      .where(and(eq(timeOffRequests.organizationId, orgId), eq(timeOffRequests.id, id)))
      .returning();
    return r;
  }
  async activeTimeOffUserIds(orgId: number, dateStr: string): Promise<Set<number>> {
    const rows = await this.db
      .select({ userId: timeOffRequests.userId })
      .from(timeOffRequests)
      .where(
        and(
          eq(timeOffRequests.organizationId, orgId),
          eq(timeOffRequests.status, "approved"),
          lte(timeOffRequests.startDate, dateStr),
          gte(timeOffRequests.endDate, dateStr),
        ),
      );
    return new Set(rows.map((r) => r.userId));
  }

  // ── patients ─────────────────────────────────────────────────────────────────
  async getPatient(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(patients)
      .where(and(eq(patients.organizationId, orgId), eq(patients.id, id)));
    return row;
  }
  async listPatients(orgId: number) {
    return this.db
      .select()
      .from(patients)
      .where(eq(patients.organizationId, orgId))
      .orderBy(desc(patients.createdAt));
  }
  async createPatient(p: NewPatient) {
    const [row] = await this.db.insert(patients).values({ ...p, ehrId: p.ehrId ?? null }).returning();
    return row!;
  }
  /**
   * Delete patients older than `olderThanMs` (0 = all) along with their
   * assignments and consults, then recompute each hospitalist's census from the
   * accepted assignments that remain. Returns the number of patients removed.
   * Used by the manual "clear" controls and the daily auto-clean sweep.
   */
  /**
   * Purge patients older than the window (0 = all) together with EVERYTHING
   * that references them — assignments, consults, and patient-linked care-team
   * conversations with their messages, delivery rows and attachments — in ONE
   * transaction. Previously the patient delete FK-failed on a linked
   * conversation after assignments/consults were already gone (silent partial
   * delete, hung request, stalled auto-clean). Returns per-table counts so the
   * caller can audit exactly what left the system.
   */
  /** The organization's patient with this MRN (the newest, if a number was reused). */
  async findPatientByMrn(orgId: number, mrn: string) {
    const [row] = await this.db
      .select()
      .from(patients)
      .where(and(eq(patients.organizationId, orgId), eq(patients.mrn, mrn)))
      .orderBy(desc(patients.id))
      .limit(1);
    return row;
  }
  /** The organization's patient created with this one-time send key, if any. */
  async findPatientByRequestKey(orgId: number, requestKey: string) {
    const [row] = await this.db
      .select()
      .from(patients)
      .where(and(eq(patients.organizationId, orgId), eq(patients.requestKey, requestKey)))
      .limit(1);
    return row;
  }
  async purgeOldPatients(orgId: number, olderThanMs: number): Promise<PurgeResult> {
    const cutoff = olderThanMs > 0 ? new Date(Date.now() - olderThanMs) : null;
    // The age rule NEVER removes a patient who is still being cared for:
    //   • still admitted — an accepted request, or on a census as assigned /
    //     admitted — whatever their age (their hand-off notes and care-team
    //     thread go with them, so they must stay);
    //   • a request still waiting on a doctor, or a patient held because every
    //     hospitalist was at their cap (noRoomAt) and nobody has sent since;
    //   • a consult still open (requested, acknowledged, accepted, active).
    // It removes requests nobody ever accepted once they are older than the
    // window, and discharged patients once the window has passed since their
    // discharge. "Clear all" (no window) is the director's explicit reset.
    const live = sql`EXISTS (SELECT 1 FROM ${assignments} WHERE ${assignments.patientId} = ${patients.id} AND ${assignments.status} IN ('pending', 'accepted'))`;
    const openConsult = sql`EXISTS (SELECT 1 FROM ${patientConsults} WHERE ${patientConsults.patientId} = ${patients.id} AND ${patientConsults.status} IN ('requested', 'acknowledged', 'accepted', 'active'))`;
    const rows = await this.db
      .select({ id: patients.id })
      .from(patients)
      .where(
        cutoff
          ? and(
              eq(patients.organizationId, orgId),
              sql`NOT ${openConsult}`,
              or(
                and(
                  eq(patients.status, "discharged"),
                  or(lt(patients.dischargedAt, cutoff), and(sql`${patients.dischargedAt} IS NULL`, lt(patients.createdAt, cutoff))),
                ),
                and(
                  ne(patients.status, "discharged"),
                  ne(patients.status, "assigned"),
                  ne(patients.status, "admitted"),
                  lt(patients.createdAt, cutoff),
                  // A patient the EHR feed added stays until the EHR discharges them.
                  ne(patients.source, "adt"),
                  ne(patients.source, "demo"),
                  sql`NOT ${live}`,
                  isNull(patients.noRoomAt),
                ),
              ),
            )
          : eq(patients.organizationId, orgId),
      );
    const ids = rows.map((r) => r.id);
    const empty: PurgeResult = { patients: 0, assignments: 0, consults: 0, conversations: 0, messages: 0, attachments: 0 };
    if (!ids.length) return empty;

    const { result, acceptedHospitalistIds } = await this.purgePatientRows(orgId, ids);
    // Census moves exactly as it does for one removed patient: each provider
    // loses the accepted patients that just left, atomically. Nobody's census
    // is recomputed, so a director-entered census (patients not in DocTurn)
    // survives the hourly auto-clean.
    if (!cutoff) {
      // "Clear all": every patient is gone, so every census starts again at 0.
      await this.db.update(hospitalists).set({ currentPatientCount: 0 }).where(eq(hospitalists.organizationId, orgId));
      return result;
    }
    const drop = new Map<number, number>();
    for (const hid of acceptedHospitalistIds) drop.set(hid, (drop.get(hid) ?? 0) + 1);
    for (const [hid, n] of drop) await this.adjustCensus(orgId, hid, -n);
    return result;
  }

  /**
   * Remove ONE patient (the Patient board's "Remove admission") with the same
   * single transaction as the purge — assignments, consults, patient-linked
   * threads, their messages, delivery rows and attachment files. Census moves
   * the way the assignment state machine moves it (services/assignments.ts):
   * only a provider who had ACCEPTED this patient loses one; nobody else's
   * (possibly director-set) census is recomputed. Null when the patient is not
   * this org's.
   */
  async deletePatient(orgId: number, id: number): Promise<PurgeResult | null> {
    const patient = await this.getPatient(orgId, id);
    if (!patient) return null;
    const { result, acceptedHospitalistIds } = await this.purgePatientRows(orgId, [id]);
    const drop = new Map<number, number>();
    for (const hid of acceptedHospitalistIds) drop.set(hid, (drop.get(hid) ?? 0) + 1);
    for (const [hid, n] of drop) await this.adjustCensus(orgId, hid, -n);
    return result;
  }

  /** The shared transactional delete behind purgeOldPatients and deletePatient. */
  private async purgePatientRows(
    orgId: number,
    ids: number[],
  ): Promise<{ result: PurgeResult; acceptedHospitalistIds: number[] }> {
    const acceptedHospitalistIds: number[] = [];
    const attachmentRefs: string[] = [];
    const result = await this.db.transaction(async (tx) => {
      // Patient-linked threads and everything hanging off them, leaves first.
      const convoRows = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.organizationId, orgId), inArray(conversations.patientId, ids)));
      const convoIds = convoRows.map((c) => c.id);
      let messageCount = 0;
      if (convoIds.length) {
        const msgRows = await tx
          .select({ id: messages.id })
          .from(messages)
          .where(inArray(messages.conversationId, convoIds));
        const msgIds = msgRows.map((m) => m.id);
        if (msgIds.length) {
          const atts = await tx
            .select({ ref: messageAttachments.dataBase64 })
            .from(messageAttachments)
            .where(inArray(messageAttachments.messageId, msgIds));
          attachmentRefs.push(...atts.map((a) => a.ref));
          await tx.delete(messageAttachments).where(inArray(messageAttachments.messageId, msgIds));
          await tx.delete(messageDeliveryStatus).where(inArray(messageDeliveryStatus.messageId, msgIds));
          await tx.delete(messages).where(inArray(messages.id, msgIds));
          messageCount = msgIds.length;
        }
        await tx.delete(conversationDone).where(inArray(conversationDone.conversationId, convoIds));
        await tx.delete(conversations).where(inArray(conversations.id, convoIds));
      }
      // Hand-off notes are about the patient: they go with it.
      await tx.delete(patientHandoffs).where(and(eq(patientHandoffs.organizationId, orgId), inArray(patientHandoffs.patientId, ids)));
      const accepted = await tx
        .select({ hospitalistId: assignments.hospitalistId })
        .from(assignments)
        .where(and(eq(assignments.organizationId, orgId), inArray(assignments.patientId, ids), eq(assignments.status, "accepted")));
      acceptedHospitalistIds.push(...accepted.map((a) => a.hospitalistId));
      const gone = await tx
        .delete(assignments)
        .where(and(eq(assignments.organizationId, orgId), inArray(assignments.patientId, ids)))
        .returning();
      // Keep what became of each request (ids and times only) for trends.
      if (gone.length) {
        await tx
          .insert(assignmentFacts)
          .values(gone.map((a) => ({ organizationId: orgId, assignmentId: a.id, hospitalistId: a.hospitalistId, status: a.status, via: a.via, createdAt: a.createdAt, resolvedAt: a.resolvedAt, acceptedAt: a.acceptedAt, endReason: a.endReason })))
          .onConflictDoNothing();
      }
      const consultsGone = await tx
        .delete(patientConsults)
        .where(and(eq(patientConsults.organizationId, orgId), inArray(patientConsults.patientId, ids)))
        .returning({ id: patientConsults.id });
      await tx
        .delete(patients)
        .where(and(eq(patients.organizationId, orgId), inArray(patients.id, ids)));
      return {
        patients: ids.length,
        assignments: gone.length,
        consults: consultsGone.length,
        conversations: convoIds.length,
        messages: messageCount,
        attachments: attachmentRefs.length,
      } satisfies PurgeResult;
    });
    // Encrypted attachment files are removed only after the rows are committed
    // (best effort — an orphaned ciphertext file is unreadable without its row).
    for (const ref of attachmentRefs) {
      try { await attachmentStoreFor(ref).delete(ref); } catch { /* best effort */ }
    }
    return { result, acceptedHospitalistIds };
  }
  async updatePatient(orgId: number, id: number, patch: Partial<Patient>) {
    const [row] = await this.db
      .update(patients)
      .set(patch)
      .where(and(eq(patients.organizationId, orgId), eq(patients.id, id)))
      .returning();
    return row;
  }

  // ── assignments ──────────────────────────────────────────────────────────────
  async getAssignment(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(assignments)
      .where(
        and(eq(assignments.organizationId, orgId), eq(assignments.id, id)),
      );
    return row;
  }
  async listAssignments(orgId: number) {
    return this.db
      .select()
      .from(assignments)
      .where(eq(assignments.organizationId, orgId))
      .orderBy(desc(assignments.createdAt));
  }
  async listPendingForHospitalist(orgId: number, hospitalistId: number) {
    return this.db
      .select()
      .from(assignments)
      .where(
        and(
          eq(assignments.organizationId, orgId),
          eq(assignments.hospitalistId, hospitalistId),
          eq(assignments.status, "pending"),
        ),
      )
      .orderBy(desc(assignments.createdAt));
  }
  async listAcceptedForHospitalist(orgId: number, hospitalistId: number) {
    return this.db
      .select()
      .from(assignments)
      .where(
        and(
          eq(assignments.organizationId, orgId),
          eq(assignments.hospitalistId, hospitalistId),
          eq(assignments.status, "accepted"),
        ),
      )
      .orderBy(desc(assignments.createdAt));
  }
  async listPendingExpired(now: Date, limit: number) {
    return this.db
      .select()
      .from(assignments)
      .where(
        and(
          eq(assignments.status, "pending"),
          lte(assignments.expiresAt, now),
        ),
      )
      .orderBy(asc(assignments.expiresAt))
      .limit(limit);
  }
  async hasPendingForHospitalist(orgId: number, hospitalistId: number) {
    const rows = await this.db
      .select({ id: assignments.id })
      .from(assignments)
      .where(
        and(
          eq(assignments.organizationId, orgId),
          eq(assignments.hospitalistId, hospitalistId),
          eq(assignments.status, "pending"),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }
  async createAssignment(a: NewAssignment) {
    const [row] = await this.db.insert(assignments).values(a).returning();
    // Somebody is being asked again: the patient is no longer held for want of room.
    await this.db
      .update(patients)
      .set({ noRoomAt: null })
      .where(and(eq(patients.organizationId, a.organizationId), eq(patients.id, a.patientId), sql`${patients.noRoomAt} IS NOT NULL`));
    // The patient's FIRST routing enters the admissions ledger; a re-route,
    // decline or hand-off is the same admission (first one wins).
    await this.db
      .insert(admissionEvents)
      .values({ organizationId: row!.organizationId, patientId: row!.patientId, via: row!.via, firstRoutedAt: row!.createdAt })
      .onConflictDoNothing({ target: admissionEvents.patientId });
    return row!;
  }
  async countAdmissionEvents(orgId: number, opts: { since: Date | null; dayAgo: Date }) {
    const sinceCond = opts.since ? gte(admissionEvents.firstRoutedAt, opts.since) : sql`TRUE`;
    const [row] = await this.db
      .select({
        since: sql<number>`count(*) FILTER (WHERE ${sinceCond})::int`,
        sinceRemoved: sql<number>`count(*) FILTER (WHERE ${sinceCond} AND NOT EXISTS (SELECT 1 FROM ${patients} WHERE ${patients.id} = ${admissionEvents.patientId}))::int`,
        last24h: sql<number>`count(*) FILTER (WHERE ${gte(admissionEvents.firstRoutedAt, opts.dayAgo)})::int`,
      })
      .from(admissionEvents)
      .where(eq(admissionEvents.organizationId, orgId));
    return { since: Number(row?.since ?? 0), sinceRemoved: Number(row?.sinceRemoved ?? 0), last24h: Number(row?.last24h ?? 0) };
  }
  async listPendingForUnitMember(orgId: number, memberUserId: number) {
    const rows = await this.db
      .select({ a: assignments, ownerUserId: careTeamMembers.ownerUserId })
      .from(careTeamMembers)
      .innerJoin(hospitalists, and(eq(hospitalists.organizationId, orgId), eq(hospitalists.userId, careTeamMembers.ownerUserId)))
      .innerJoin(assignments, and(eq(assignments.organizationId, orgId), eq(assignments.hospitalistId, hospitalists.id), eq(assignments.status, "pending")))
      .where(and(eq(careTeamMembers.organizationId, orgId), eq(careTeamMembers.memberUserId, memberUserId), eq(careTeamMembers.onCall, true)))
      .orderBy(desc(assignments.createdAt));
    return rows.map((r) => ({ ...r.a, ownerUserId: r.ownerUserId }));
  }
  async listAcceptedByUser(orgId: number, userId: number) {
    return this.db
      .select()
      .from(assignments)
      .where(and(eq(assignments.organizationId, orgId), eq(assignments.acceptedByUserId, userId), eq(assignments.status, "accepted")))
      .orderBy(desc(assignments.createdAt));
  }
  async updateAssignment(
    orgId: number,
    id: number,
    patch: Partial<Assignment>,
  ) {
    const [row] = await this.db
      .update(assignments)
      .set(patch)
      .where(
        and(eq(assignments.organizationId, orgId), eq(assignments.id, id)),
      )
      .returning();
    return row;
  }

  /**
   * Move an assignment to a new state ONLY if it is still in one of `from`.
   * The check and the write are one statement, so two people answering the
   * same request at the same moment (the attending and an on-call unit
   * member, or an accept racing the expiry sweep) cannot both win. Returns
   * the updated row, or undefined when the assignment had already moved.
   */
  async transitionAssignment(
    orgId: number,
    id: number,
    from: AssignmentStatus[],
    patch: Partial<Assignment>,
  ) {
    const [row] = await this.db
      .update(assignments)
      .set(patch)
      .where(
        and(
          eq(assignments.organizationId, orgId),
          eq(assignments.id, id),
          inArray(assignments.status, from),
        ),
      )
      .returning();
    return row;
  }
  /** Write a waiting request's alert chase (re-push / SMS due times). */
  async scheduleAssignmentAlerts(orgId: number, id: number, repushDueAt: Date | null, smsDueAt: Date | null) {
    await this.db
      .update(assignments)
      .set({ repushDueAt, smsDueAt })
      .where(and(eq(assignments.organizationId, orgId), eq(assignments.id, id), eq(assignments.status, "pending")));
  }
  /**
   * Claim the waiting requests whose re-push is due: the due time is cleared
   * in the same statement that finds them, so each is re-pushed once, by one
   * server. A request no longer pending has its chase cleared too.
   */
  async claimDueAssignmentRepush(now: Date, limit: number): Promise<Assignment[]> {
    return this.claimDueAlert("repushDueAt", now, limit);
  }
  /** As claimDueAssignmentRepush, for the SMS step. */
  async claimDueAssignmentSms(now: Date, limit: number): Promise<Assignment[]> {
    return this.claimDueAlert("smsDueAt", now, limit);
  }
  private async claimDueAlert(col: "repushDueAt" | "smsDueAt", now: Date, limit: number): Promise<Assignment[]> {
    const due = assignments[col];
    // A request that ended carries no chase.
    await this.db.update(assignments).set({ [col]: null }).where(and(ne(assignments.status, "pending"), isNotNull(due)));
    const candidates = await this.db
      .select({ id: assignments.id, organizationId: assignments.organizationId })
      .from(assignments)
      .where(and(eq(assignments.status, "pending"), lte(due, now)))
      .orderBy(asc(due))
      .limit(limit);
    const out: Assignment[] = [];
    for (const c of candidates) {
      // The claim: only the one statement that clears it gets the row.
      const [row] = await this.db
        .update(assignments)
        .set({ [col]: null })
        .where(and(eq(assignments.organizationId, c.organizationId), eq(assignments.id, c.id), eq(assignments.status, "pending"), lte(due, now)))
        .returning();
      if (row) out.push(row);
    }
    return out;
  }
  /** The patient's pending or accepted assignment, if any (newest first). */
  async activeAssignmentForPatient(orgId: number, patientId: number) {
    const [row] = await this.db
      .select()
      .from(assignments)
      .where(
        and(
          eq(assignments.organizationId, orgId),
          eq(assignments.patientId, patientId),
          inArray(assignments.status, ["pending", "accepted"]),
        ),
      )
      .orderBy(desc(assignments.id))
      .limit(1);
    return row;
  }
  /**
   * Census ±1 as ONE statement (never read-then-write): two accepts for the
   * same provider landing together must both count. Floors at zero.
   */
  /** Advance the round-robin cursor atomically (two picks never share a slot). */
  async advanceRotationIndex(orgId: number) {
    await this.db.update(organizations).set({ rotationIndex: sql`${organizations.rotationIndex} + 1` }).where(eq(organizations.id, orgId));
  }
  /** Requests waiting on each provider right now: hospitalistId → count. */
  async pendingCountsByHospitalist(orgId: number): Promise<Map<number, number>> {
    const rows = await this.db
      .select({ hid: assignments.hospitalistId, n: sql<number>`count(*)::int` })
      .from(assignments)
      .where(and(eq(assignments.organizationId, orgId), eq(assignments.status, "pending")))
      .groupBy(assignments.hospitalistId);
    return new Map(rows.map((r) => [r.hid, Number(r.n)]));
  }
  async adjustCensus(orgId: number, hospitalistId: number, delta: number) {
    const [row] = await this.db
      .update(hospitalists)
      .set({ currentPatientCount: sql`GREATEST(0, ${hospitalists.currentPatientCount} + ${delta})` })
      .where(and(eq(hospitalists.organizationId, orgId), eq(hospitalists.id, hospitalistId)))
      .returning();
    return row;
  }

  // ── messaging ────────────────────────────────────────────────────────────────
  async listConversationsForUser(orgId: number, userId: number) {
    // Membership is decided by the database (GIN index on participant_ids),
    // not by loading every conversation in the hospital.
    return this.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.organizationId, orgId), sql`${conversations.participantIds} @> ${JSON.stringify([userId])}::jsonb`))
      .orderBy(desc(conversations.createdAt));
  }
  async getConversation(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.organizationId, orgId),
          eq(conversations.id, id),
        ),
      );
    return row;
  }
  async createConversation(
    c: Omit<Conversation, "id" | "createdAt" | "createdByUserId"> & { createdByUserId?: number | null },
  ) {
    const [row] = await this.db.insert(conversations).values(c).returning();
    return row!;
  }
  async setConversationParticipants(orgId: number, conversationId: number, participantIds: number[]) {
    const [row] = await this.db
      .update(conversations)
      .set({ participantIds: Array.from(new Set(participantIds)) })
      .where(and(eq(conversations.organizationId, orgId), eq(conversations.id, conversationId)))
      .returning();
    return row;
  }
  async listMessagesPage(orgId: number, conversationId: number, opts: MessagePageOptions = {}) {
    const limit = clampPage(opts.limit);
    const conds = [
      eq(messages.organizationId, orgId),
      eq(messages.conversationId, conversationId),
      isNull(messages.deletedAt),
    ];
    if (opts.afterId != null) {
      // Forwards: the oldest `limit` newer than the cursor.
      conds.push(gt(messages.id, opts.afterId));
      const rows = await this.db
        .select()
        .from(messages)
        .where(and(...conds))
        .orderBy(asc(messages.id))
        .limit(limit + 1);
      return { messages: rows.slice(0, limit), hasMore: rows.length > limit };
    }
    // Backwards (or the newest page): read newest-first, return ascending.
    if (opts.beforeId != null) conds.push(lt(messages.id, opts.beforeId));
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(desc(messages.id))
      .limit(limit + 1);
    return { messages: rows.slice(0, limit).reverse(), hasMore: rows.length > limit };
  }
  async lastMessagesFor(orgId: number, conversationIds: number[]) {
    const out = new Map<number, Message>();
    if (conversationIds.length === 0) return out;
    const rows = await this.db
      .selectDistinctOn([messages.conversationId])
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          isNull(messages.deletedAt),
        ),
      )
      .orderBy(messages.conversationId, desc(messages.id));
    for (const r of rows) out.set(r.conversationId, r);
    return out;
  }
  async unreadCountsFor(orgId: number, userId: number, conversationIds: number[]) {
    const out = new Map<number, number>();
    if (conversationIds.length === 0) return out;
    const rows = await this.db
      .select({ conversationId: messages.conversationId, n: sql<number>`count(*)` })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messages.id, messageDeliveryStatus.messageId))
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          isNull(messages.deletedAt),
          eq(messageDeliveryStatus.userId, userId),
          isNull(messageDeliveryStatus.readAt),
        ),
      )
      .groupBy(messages.conversationId);
    for (const r of rows) out.set(r.conversationId, Number(r.n));
    return out;
  }
  /**
   * Per conversation: STAT messages from someone else that THIS user has not
   * acknowledged. Lets the inbox mark a thread that still needs an
   * acknowledgement even when a later routine message is its newest — one
   * indexed read for the whole list, never a thread's content.
   */
  async statAwaitingFor(orgId: number, userId: number, conversationIds: number[]) {
    const out = new Map<number, number>();
    if (conversationIds.length === 0) return out;
    const rows = await this.db
      .select({ conversationId: messages.conversationId, n: sql<number>`count(*)` })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messages.id, messageDeliveryStatus.messageId))
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          isNull(messages.deletedAt),
          eq(messages.priority, "stat"),
          ne(messages.senderId, userId),
          eq(messageDeliveryStatus.userId, userId),
          isNull(messageDeliveryStatus.acknowledgedAt),
        ),
      )
      .groupBy(messages.conversationId);
    for (const r of rows) out.set(r.conversationId, Number(r.n));
    return out;
  }
  async listMessagesAfter(orgId: number, conversationIds: number[], afterId: number, limit: number) {
    if (conversationIds.length === 0) return { messages: [] as Message[], hasMore: false };
    const n = clampPage(limit);
    const rows = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          isNull(messages.deletedAt),
          gt(messages.id, afterId),
        ),
      )
      .orderBy(asc(messages.id))
      .limit(n + 1);
    return { messages: rows.slice(0, n), hasMore: rows.length > n };
  }
  async listReceiptChangesSince(
    orgId: number,
    conversationIds: number[],
    since: Date,
    maxMessageId: number,
    limit: number,
  ) {
    if (conversationIds.length === 0) return [];
    const rows = await this.db
      .select({ d: messageDeliveryStatus, conversationId: messages.conversationId })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messages.id, messageDeliveryStatus.messageId))
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          isNull(messages.deletedAt),
          lte(messages.id, maxMessageId),
          ne(messageDeliveryStatus.userId, messages.senderId),
          or(
            gte(messageDeliveryStatus.deliveredAt, since),
            gte(messageDeliveryStatus.readAt, since),
            gte(messageDeliveryStatus.acknowledgedAt, since),
            // The STAT sweep's steps: a device whose socket was down when the
            // STAT_REALERT / STAT_ESCALATED frame went out still moves its
            // countdown on at reconnect (A.CON-MIN-18).
            gte(messageDeliveryStatus.realertedAt, since),
            gte(messageDeliveryStatus.escalatedAt, since),
          ),
        ),
      )
      .orderBy(asc(messageDeliveryStatus.id))
      .limit(Math.max(1, Math.floor(limit)));
    return rows.map((r) => ({ ...r.d, conversationId: r.conversationId }));
  }
  async listRecalledSince(orgId: number, conversationIds: number[], since: Date, limit: number) {
    if (conversationIds.length === 0) return [];
    return this.db
      .select({ messageId: messages.id, conversationId: messages.conversationId })
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          gte(messages.deletedAt, since),
        ),
      )
      .orderBy(asc(messages.id))
      .limit(Math.max(1, Math.floor(limit)));
  }
  async createMessage(m: NewMessage) {
    const [row] = await this.db
      .insert(messages)
      .values({ ...m, forwardedFrom: m.forwardedFrom ?? null })
      .returning();
    return row!;
  }
  /**
   * A message, its attachments' link and every participant's delivery row,
   * written together or not at all. Without this a crash between the steps
   * left a message nobody had a delivery row for: never unread, never
   * re-alerted, never escalated. The sender's own row is read and acknowledged.
   */
  async createMessageDelivered(
    m: NewMessage,
    participantIds: number[],
    attachments?: { ids: number[]; uploaderId: number },
  ) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(messages)
        .values({ ...m, forwardedFrom: m.forwardedFrom ?? null, clientMessageId: m.clientMessageId ?? null })
        .returning();
      if (attachments?.ids.length) {
        await tx
          .update(messageAttachments)
          .set({ messageId: row!.id })
          .where(
            and(
              eq(messageAttachments.organizationId, m.organizationId),
              eq(messageAttachments.uploaderId, attachments.uploaderId),
              isNull(messageAttachments.messageId),
              inArray(messageAttachments.id, attachments.ids),
            ),
          );
      }
      const now = new Date();
      if (participantIds.length) {
        await tx.insert(messageDeliveryStatus).values(
          participantIds.map((uid) => ({
            messageId: row!.id,
            userId: uid,
            // "Delivered" is recorded when one of the recipient's devices
            // actually receives it (markDelivered) — never assumed at send.
            deliveredAt: uid === m.senderId ? now : null,
            readAt: uid === m.senderId ? now : null,
            acknowledgedAt: uid === m.senderId ? now : null,
            realertedAt: null,
            escalatedAt: null,
          })),
        );
      }
      return row!;
    });
  }
  /** The sender's own message carrying this client id (send idempotency). */
  async getMessageByClientId(orgId: number, senderId: number, clientMessageId: string) {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          eq(messages.senderId, senderId),
          eq(messages.clientMessageId, clientMessageId),
        ),
      );
    return row;
  }
  async getMessage(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.organizationId, orgId), eq(messages.id, id)));
    return row;
  }
  async softDeleteMessage(orgId: number, id: number) {
    await this.db
      .update(messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(messages.organizationId, orgId), eq(messages.id, id)));
  }
  async createDeliveryStatuses(
    rows: Array<Omit<MessageDeliveryStatus, "id" | "escalatedToUserId"> & { escalatedToUserId?: number | null }>,
  ) {
    if (rows.length === 0) return;
    await this.db.insert(messageDeliveryStatus).values(rows);
  }
  async markDelivered(orgId: number, userId: number, messageIds?: number[]) {
    const at = new Date();
    if (messageIds && messageIds.length === 0) return { at, rows: [] };
    const conds = [
      eq(messageDeliveryStatus.userId, userId),
      isNull(messageDeliveryStatus.deliveredAt),
      // Unread only: reading stamps delivered itself (markRead), and this
      // keeps the lookup on the per-user unread index.
      isNull(messageDeliveryStatus.readAt),
      eq(messages.organizationId, orgId),
      isNull(messages.deletedAt),
    ];
    if (messageIds) conds.push(inArray(messageDeliveryStatus.messageId, messageIds));
    const found = await this.db
      .select({
        deliveryId: messageDeliveryStatus.id,
        messageId: messages.id,
        conversationId: messages.conversationId,
        senderId: messages.senderId,
      })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messages.id, messageDeliveryStatus.messageId))
      .where(and(...conds))
      .limit(2000);
    if (found.length === 0) return { at, rows: [] };
    const changed = await this.db
      .update(messageDeliveryStatus)
      .set({ deliveredAt: at })
      .where(
        and(
          inArray(messageDeliveryStatus.id, found.map((r) => r.deliveryId)),
          isNull(messageDeliveryStatus.deliveredAt),
        ),
      )
      .returning({ id: messageDeliveryStatus.id });
    const ok = new Set(changed.map((r) => r.id));
    return {
      at,
      rows: found
        .filter((r) => ok.has(r.deliveryId))
        .map((r) => ({ messageId: r.messageId, conversationId: r.conversationId, senderId: r.senderId })),
    };
  }
  async setDeliveryEscalatedTo(deliveryId: number, userId: number) {
    await this.db
      .update(messageDeliveryStatus)
      .set({ escalatedToUserId: userId })
      .where(eq(messageDeliveryStatus.id, deliveryId));
  }
  async statAwaitingDetailFor(orgId: number, userId: number, conversationIds: number[]) {
    if (conversationIds.length === 0) return [];
    return this.db
      .select({
        conversationId: messages.conversationId,
        messageId: messages.id,
        senderId: messages.senderId,
        createdAt: messages.createdAt,
      })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messages.id, messageDeliveryStatus.messageId))
      .where(
        and(
          eq(messages.organizationId, orgId),
          inArray(messages.conversationId, conversationIds),
          isNull(messages.deletedAt),
          eq(messages.priority, "stat"),
          ne(messages.senderId, userId),
          eq(messageDeliveryStatus.userId, userId),
          isNull(messageDeliveryStatus.acknowledgedAt),
        ),
      )
      .orderBy(asc(messages.id))
      .limit(200);
  }
  async markRead(userId: number, messageIds: number[]) {
    if (messageIds.length === 0) return;
    const now = new Date();
    await this.db
      .update(messageDeliveryStatus)
      // Reading it is proof a device received it.
      .set({ readAt: now, deliveredAt: sql`coalesce(${messageDeliveryStatus.deliveredAt}, ${now})` })
      .where(
        and(
          eq(messageDeliveryStatus.userId, userId),
          inArray(messageDeliveryStatus.messageId, messageIds),
          isNull(messageDeliveryStatus.readAt),
        ),
      );
  }
  /**
   * Returns the ids whose acknowledgement THIS call recorded — the caller's
   * own delivery rows that were still unacknowledged. A sender has no
   * delivery row for their own message, and a repeat call changes nothing, so
   * neither comes back: the route announces only real acknowledgements.
   */
  async acknowledgeMessages(userId: number, messageIds: number[]): Promise<number[]> {
    if (messageIds.length === 0) return [];
    // Acknowledging also marks read (a STAT you acked was, by definition, seen).
    const rows = await this.db
      .update(messageDeliveryStatus)
      .set({ acknowledgedAt: new Date(), readAt: new Date() })
      .where(
        and(
          eq(messageDeliveryStatus.userId, userId),
          inArray(messageDeliveryStatus.messageId, messageIds),
          isNull(messageDeliveryStatus.acknowledgedAt),
        ),
      )
      .returning({ messageId: messageDeliveryStatus.messageId });
    return rows.map((r) => r.messageId);
  }
  async listDeliveryForMessages(messageIds: number[]) {
    if (messageIds.length === 0) return [];
    return this.db
      .select()
      .from(messageDeliveryStatus)
      .where(inArray(messageDeliveryStatus.messageId, messageIds));
  }
  /**
   * Recipient delivery rows for STAT messages still awaiting acknowledgement,
   * joined with the message so the escalation sweep can age + route them.
   * (Sender rows are auto-acked at send time, so they never appear here.)
   */
  async listUnackedStatDeliveries() {
    return this.db
      .select({
        deliveryId: messageDeliveryStatus.id,
        userId: messageDeliveryStatus.userId,
        realertedAt: messageDeliveryStatus.realertedAt,
        escalatedAt: messageDeliveryStatus.escalatedAt,
        messageId: messages.id,
        conversationId: messages.conversationId,
        organizationId: messages.organizationId,
        senderId: messages.senderId,
        createdAt: messages.createdAt,
      })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messageDeliveryStatus.messageId, messages.id))
      .where(
        and(
          eq(messages.priority, "stat"),
          isNull(messages.deletedAt),
          isNull(messageDeliveryStatus.acknowledgedAt),
          // Rows that already went through both steps have nothing left to do.
          or(isNull(messageDeliveryStatus.realertedAt), isNull(messageDeliveryStatus.escalatedAt)),
        ),
      );
  }
  /** Claim the re-alert step. False when another sweep (instance) already did. */
  async markDeliveryRealerted(deliveryId: number, at: Date = new Date()): Promise<boolean> {
    const rows = await this.db
      .update(messageDeliveryStatus)
      .set({ realertedAt: at })
      .where(and(eq(messageDeliveryStatus.id, deliveryId), isNull(messageDeliveryStatus.realertedAt)))
      .returning({ id: messageDeliveryStatus.id });
    return rows.length > 0;
  }
  /** Claim the escalation step. False when another sweep (instance) already did. */
  async markDeliveryEscalated(deliveryId: number, at: Date = new Date()): Promise<boolean> {
    const rows = await this.db
      .update(messageDeliveryStatus)
      .set({ escalatedAt: at })
      .where(and(eq(messageDeliveryStatus.id, deliveryId), isNull(messageDeliveryStatus.escalatedAt)))
      .returning({ id: messageDeliveryStatus.id });
    return rows.length > 0;
  }
  /** Give an escalation claim back so the next sweep retries it. */
  async releaseDeliveryEscalation(deliveryId: number) {
    await this.db.update(messageDeliveryStatus).set({ escalatedAt: null, escalatedToUserId: null }).where(eq(messageDeliveryStatus.id, deliveryId));
  }

  // ── Message attachments ──────────────────────────────────────────────────
  // SYNTHETIC-DATA PILOT ONLY: bytes are stored inline as base64. Production PHI
  // needs encrypted object storage (behind a BAA), AV scanning, and signed-URL
  // fetch — never this inline store.
  async createAttachment(a: {
    organizationId: number;
    uploaderId: number;
    fileName: string;
    mimeType: string;
    byteSize: number;
    dataBase64: string;
    durationMs?: number | null;
  }) {
    const [row] = await this.db
      .insert(messageAttachments)
      .values({ ...a, durationMs: a.durationMs ?? null, messageId: null })
      .returning({ id: messageAttachments.id });
    return row!;
  }
  async getAttachment(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(messageAttachments)
      .where(
        and(
          eq(messageAttachments.organizationId, orgId),
          eq(messageAttachments.id, id),
        ),
      );
    return row;
  }
  async linkAttachmentsToMessage(
    orgId: number,
    messageId: number,
    ids: number[],
    uploaderId: number,
  ) {
    if (ids.length === 0) return;
    // Only claim attachments that belong to this org + uploader and are still
    // unlinked — so an id can't be re-pointed at another message or stolen.
    await this.db
      .update(messageAttachments)
      .set({ messageId })
      .where(
        and(
          eq(messageAttachments.organizationId, orgId),
          eq(messageAttachments.uploaderId, uploaderId),
          isNull(messageAttachments.messageId),
          inArray(messageAttachments.id, ids),
        ),
      );
  }
  async listAttachmentsForMessages(orgId: number, messageIds: number[]) {
    if (messageIds.length === 0) return [];
    // Metadata only — never selects dataBase64 into a list response.
    return this.db
      .select({
        id: messageAttachments.id,
        messageId: messageAttachments.messageId,
        fileName: messageAttachments.fileName,
        mimeType: messageAttachments.mimeType,
        byteSize: messageAttachments.byteSize,
        durationMs: messageAttachments.durationMs,
      })
      .from(messageAttachments)
      .where(
        and(
          eq(messageAttachments.organizationId, orgId),
          inArray(messageAttachments.messageId, messageIds),
        ),
      );
  }
  /**
   * Hard-delete messages older than the cutoff (plus every row that references
   * them) for one org — the auditable retention purge. Returns the number
   * purged.
   *
   * FK-safe order matters: `message_attachments.message_id` and
   * `message_delivery_status.message_id` both point at `messages`, so both must
   * go first or Postgres rejects the message delete and the whole sweep no-ops.
   * (Attachments were previously omitted, which made retention silently fail for
   * any org that had ever attached a file.) These run as separate statements
   * rather than one transaction: nothing else in this storage layer uses
   * `db.transaction`, and the ordering above is already crash-safe — an
   * interrupted purge leaves orphan-free data (children gone, parents intact)
   * and the next sweep simply finishes the job.
   */
  async purgeMessagesOlderThan(orgId: number, cutoff: Date): Promise<RetentionPurgeResult> {
    const old = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(eq(messages.organizationId, orgId), lt(messages.createdAt, cutoff)),
      );
    const ids = old.map((m) => m.id);
    if (ids.length === 0) return { messages: 0, attachments: 0, fileDeleteFailures: 0 };
    // Collect store refs first so encrypted attachment FILES are removed too,
    // not just the rows (otherwise ciphertext lingers on disk past retention).
    const atts = await this.db
      .select({ ref: sql<string>`CASE WHEN ${messageAttachments.dataBase64} LIKE ${FS_REF_PREFIX + "%"} THEN ${messageAttachments.dataBase64} ELSE '' END` })
      .from(messageAttachments)
      .where(inArray(messageAttachments.messageId, ids));
    await this.db.transaction(async (tx) => {
      await tx.delete(messageAttachments).where(inArray(messageAttachments.messageId, ids));
      await tx.delete(messageDeliveryStatus).where(inArray(messageDeliveryStatus.messageId, ids));
      await tx.delete(messages).where(inArray(messages.id, ids));
    });
    const fileDeleteFailures = await deleteAttachmentFiles(atts.map((a) => a.ref));
    return { messages: ids.length, attachments: atts.length, fileDeleteFailures };
  }
  /**
   * Remove attachments that were uploaded but never linked to a message
   * (message_id NULL) before the cutoff — abandoned uploads whose bytes would
   * otherwise sit in the store forever. Rows first, then the encrypted files.
   */
  async purgeUnlinkedAttachmentsOlderThan(orgId: number, cutoff: Date): Promise<OrphanPurgeResult> {
    const gone = await this.db
      .delete(messageAttachments)
      .where(
        and(
          eq(messageAttachments.organizationId, orgId),
          isNull(messageAttachments.messageId),
          lt(messageAttachments.createdAt, cutoff),
        ),
      )
      .returning({ ref: messageAttachments.dataBase64 });
    if (gone.length === 0) return { attachments: 0, fileDeleteFailures: 0 };
    const fileDeleteFailures = await deleteAttachmentFiles(gone.map((a) => a.ref));
    return { attachments: gone.length, fileDeleteFailures };
  }
  async listEncryptedAttachmentFileIds(orgId: number) {
    const rows = await this.db
      .select({ ref: messageAttachments.dataBase64 })
      .from(messageAttachments)
      .where(
        and(
          eq(messageAttachments.organizationId, orgId),
          like(messageAttachments.dataBase64, `${FS_REF_PREFIX}%`),
        ),
      );
    return rows.map((r) => r.ref.slice(FS_REF_PREFIX.length));
  }
  async listAllEncryptedAttachmentFileIds() {
    const rows = await this.db
      .select({ ref: messageAttachments.dataBase64 })
      .from(messageAttachments)
      .where(like(messageAttachments.dataBase64, `${FS_REF_PREFIX}%`));
    return rows.map((r) => r.ref.slice(FS_REF_PREFIX.length));
  }
  async findForwardedCopy(orgId: number, conversationId: number, originalMessageId: number) {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          eq(messages.conversationId, conversationId),
          isNull(messages.deletedAt),
          sql`${messages.forwardedFrom}->>'messageId' = ${String(originalMessageId)}`,
        ),
      )
      .limit(1);
    return row;
  }
  async listCoveringCopies(orgId: number, originalMessageId: number) {
    return this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          isNull(messages.deletedAt),
          sql`${messages.forwardedFrom}->>'messageId' = ${String(originalMessageId)}`,
          sql`${messages.forwardedFrom}->>'coveringFor' IS NOT NULL`,
        ),
      );
  }
  /** All consult rows for an org (analytics). */
  /** Outcomes of requests whose patient has been removed, since a moment. */
  async listAssignmentFacts(orgId: number, since: Date) {
    return this.db.select().from(assignmentFacts).where(and(eq(assignmentFacts.organizationId, orgId), gte(assignmentFacts.createdAt, since)));
  }

  // ── hand-off notes (server/routes/handoffs.ts) ───────────────────────────
  async listHandoffs(orgId: number) {
    return this.db.select().from(patientHandoffs).where(eq(patientHandoffs.organizationId, orgId)).orderBy(desc(patientHandoffs.id));
  }
  async createHandoff(row: typeof patientHandoffs.$inferInsert) {
    const [saved] = await this.db.insert(patientHandoffs).values(row).returning();
    return saved!;
  }
  /** Address the given notes to a receiver (only notes not yet addressed to anyone). */
  /** Give these notes to `toUserId`: the unaddressed ones, and any that were given to `fromUserId` (who is handing over now). */
  async addressHandoffs(orgId: number, ids: number[], toUserId: number, fromUserId: number) {
    if (!ids.length) return [];
    return this.db
      .update(patientHandoffs)
      .set({ toUserId, acknowledgedAt: null })
      .where(and(eq(patientHandoffs.organizationId, orgId), inArray(patientHandoffs.id, ids), or(isNull(patientHandoffs.toUserId), eq(patientHandoffs.toUserId, fromUserId))))
      .returning({ id: patientHandoffs.id });
  }
  /** The receiver's acknowledgement; first one wins. */
  async ackHandoff(orgId: number, id: number, userId: number, at: Date) {
    const [row] = await this.db
      .update(patientHandoffs)
      .set({ acknowledgedAt: at })
      .where(and(eq(patientHandoffs.organizationId, orgId), eq(patientHandoffs.id, id), eq(patientHandoffs.toUserId, userId), isNull(patientHandoffs.acknowledgedAt)))
      .returning();
    return row;
  }

  // ── demo invitations (server/demo-gate.ts) ───────────────────────────────
  async listDemoInvites() {
    return this.db.select().from(demoInvites).orderBy(desc(demoInvites.id)).limit(200);
  }
  async createDemoInvite(row: typeof demoInvites.$inferInsert) {
    const [saved] = await this.db.insert(demoInvites).values(row).returning();
    return saved!;
  }
  async getDemoInvite(id: number) {
    const [row] = await this.db.select().from(demoInvites).where(eq(demoInvites.id, id));
    return row;
  }
  async getDemoInviteByHash(tokenHash: string) {
    const [row] = await this.db.select().from(demoInvites).where(eq(demoInvites.tokenHash, tokenHash));
    return row;
  }
  async revokeDemoInvite(id: number, at: Date) {
    const [row] = await this.db.update(demoInvites).set({ revokedAt: at }).where(and(eq(demoInvites.id, id), isNull(demoInvites.revokedAt))).returning();
    return row;
  }
  /** A link was opened: count the visit. */
  async recordDemoVisit(id: number, at: Date) {
    await this.db
      .update(demoInvites)
      .set({ visits: sql`${demoInvites.visits} + 1`, lastSeenAt: at, firstUsedAt: sql`COALESCE(${demoInvites.firstUsedAt}, ${at})` })
      .where(eq(demoInvites.id, id));
  }
  async touchDemoInvite(id: number, at: Date) {
    await this.db.update(demoInvites).set({ lastSeenAt: at }).where(eq(demoInvites.id, id));
  }

  // ── shared presence (server/services/presence.ts) ────────────────────────
  async replacePresence(instanceId: string, entries: Array<{ userId: number; organizationId: number }>, now: Date, dropOlderThan: Date) {
    await this.db.transaction(async (tx) => {
      await tx.delete(userPresence).where(eq(userPresence.instanceId, instanceId));
      if (entries.length) {
        await tx.insert(userPresence).values(entries.map((e) => ({ instanceId, userId: e.userId, organizationId: e.organizationId, seenAt: now })));
      }
      await tx.delete(userPresence).where(lt(userPresence.seenAt, dropOlderThan));
    });
  }
  async listPresenceElsewhere(orgId: number, instanceId: string, since: Date) {
    const rows = await this.db
      .selectDistinct({ userId: userPresence.userId })
      .from(userPresence)
      .where(and(eq(userPresence.organizationId, orgId), ne(userPresence.instanceId, instanceId), gt(userPresence.seenAt, since)));
    return rows.map((r) => r.userId);
  }

  // ── code protocols and activations (server/services/codes.ts) ─────────────
  async listCodeProtocols(orgId: number) {
    return this.db.select().from(codeProtocols).where(eq(codeProtocols.organizationId, orgId)).orderBy(asc(codeProtocols.name), asc(codeProtocols.id));
  }
  async getCodeProtocol(orgId: number, id: number) {
    const [row] = await this.db.select().from(codeProtocols).where(and(eq(codeProtocols.organizationId, orgId), eq(codeProtocols.id, id)));
    return row;
  }
  async createCodeProtocol(row: typeof codeProtocols.$inferInsert) {
    const [saved] = await this.db.insert(codeProtocols).values(row).returning();
    return saved!;
  }
  async updateCodeProtocol(orgId: number, id: number, patch: Partial<typeof codeProtocols.$inferInsert>) {
    const [saved] = await this.db
      .update(codeProtocols)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(codeProtocols.organizationId, orgId), eq(codeProtocols.id, id)))
      .returning();
    return saved;
  }
  async deleteCodeProtocol(orgId: number, id: number) {
    await this.db.delete(codeProtocols).where(and(eq(codeProtocols.organizationId, orgId), eq(codeProtocols.id, id)));
  }
  /** One activation with its frozen team and steps, written together or not at all. */
  async createCodeActivation(
    row: typeof codeActivations.$inferInsert,
    members: Array<Omit<typeof codeActivationMembers.$inferInsert, "activationId" | "organizationId">>,
    steps: Array<Omit<typeof codeActivationSteps.$inferInsert, "activationId" | "organizationId">>,
  ) {
    return this.db.transaction(async (tx) => {
      const [act] = await tx.insert(codeActivations).values(row).returning();
      if (members.length) {
        await tx.insert(codeActivationMembers).values(members.map((m) => ({ ...m, activationId: act!.id, organizationId: row.organizationId })));
      }
      if (steps.length) {
        await tx.insert(codeActivationSteps).values(steps.map((s) => ({ ...s, activationId: act!.id, organizationId: row.organizationId })));
      }
      return act!;
    });
  }
  async getCodeActivation(orgId: number, id: number) {
    const [row] = await this.db.select().from(codeActivations).where(and(eq(codeActivations.organizationId, orgId), eq(codeActivations.id, id)));
    return row;
  }
  /** Every active code, plus the most recent closed ones. */
  async listCodeActivations(orgId: number, closedLimit = 20) {
    const active = await this.db
      .select()
      .from(codeActivations)
      .where(and(eq(codeActivations.organizationId, orgId), eq(codeActivations.status, "active")))
      .orderBy(desc(codeActivations.activatedAt));
    const closed = await this.db
      .select()
      .from(codeActivations)
      .where(and(eq(codeActivations.organizationId, orgId), ne(codeActivations.status, "active")))
      .orderBy(desc(codeActivations.activatedAt))
      .limit(closedLimit);
    return [...active, ...closed];
  }
  /** Every code the organization has called, newest first (reports). */
  /** Counted by the database, so a busy month is never cut short by a row limit. */
  async countAuditByAction(orgId: number, action: string, since: Date): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(auditLogs)
      .where(and(eq(auditLogs.organizationId, orgId), eq(auditLogs.action, action), gte(auditLogs.createdAt, since)));
    return Number(row?.n ?? 0);
  }
  async listAllCodeActivations(orgId: number, limit = 2000, since?: Date) {
    return this.db
      .select()
      .from(codeActivations)
      .where(since ? and(eq(codeActivations.organizationId, orgId), gte(codeActivations.activatedAt, since)) : eq(codeActivations.organizationId, orgId))
      .orderBy(desc(codeActivations.activatedAt))
      .limit(limit);
  }
  async listCodeMembers(orgId: number, activationIds: number[]) {
    if (!activationIds.length) return [];
    return this.db
      .select()
      .from(codeActivationMembers)
      .where(and(eq(codeActivationMembers.organizationId, orgId), inArray(codeActivationMembers.activationId, activationIds)))
      .orderBy(asc(codeActivationMembers.id));
  }
  async listCodeSteps(orgId: number, activationIds: number[]) {
    if (!activationIds.length) return [];
    return this.db
      .select()
      .from(codeActivationSteps)
      .where(and(eq(codeActivationSteps.organizationId, orgId), inArray(codeActivationSteps.activationId, activationIds)))
      .orderBy(asc(codeActivationSteps.position), asc(codeActivationSteps.id));
  }
  /** First acknowledgement / arrival wins; a repeat changes nothing. Returns rows changed. */
  async markCodeMember(orgId: number, activationId: number, userId: number, what: "ack" | "arrived", at: Date) {
    const mine = and(
      eq(codeActivationMembers.organizationId, orgId),
      eq(codeActivationMembers.activationId, activationId),
      eq(codeActivationMembers.userId, userId),
    );
    // Arriving is also an acknowledgement.
    const acked = await this.db
      .update(codeActivationMembers)
      .set({ acknowledgedAt: at })
      .where(and(mine, isNull(codeActivationMembers.acknowledgedAt)))
      .returning({ id: codeActivationMembers.id });
    if (what === "ack") return acked.length;
    const arrived = await this.db
      .update(codeActivationMembers)
      .set({ arrivedAt: at })
      .where(and(mine, isNull(codeActivationMembers.arrivedAt)))
      .returning({ id: codeActivationMembers.id });
    return acked.length + arrived.length;
  }
  async setCodeStep(orgId: number, activationId: number, stepId: number, done: { at: Date; by: number } | null) {
    const [row] = await this.db
      .update(codeActivationSteps)
      .set({ doneAt: done ? done.at : null, doneBy: done ? done.by : null })
      .where(
        and(
          eq(codeActivationSteps.organizationId, orgId),
          eq(codeActivationSteps.activationId, activationId),
          eq(codeActivationSteps.id, stepId),
          done ? isNull(codeActivationSteps.doneAt) : isNotNull(codeActivationSteps.doneAt),
        ),
      )
      .returning();
    return row;
  }
  /** Close an ACTIVE code. Undefined when it was already closed (someone else got there first). */
  async closeCodeActivation(orgId: number, id: number, status: "completed" | "stood_down", by: number, at: Date) {
    const [row] = await this.db
      .update(codeActivations)
      .set({ status, closedBy: by, closedAt: at })
      .where(and(eq(codeActivations.organizationId, orgId), eq(codeActivations.id, id), eq(codeActivations.status, "active")))
      .returning();
    return row;
  }
  /** Team members of active codes (any org) alerted before `before`, still unacknowledged, under `maxAlerts`. */
  async listCodeMembersDueRealert(before: Date, maxAlerts: number) {
    return this.db
      .select({ member: codeActivationMembers, protocolName: codeActivations.protocolName })
      .from(codeActivationMembers)
      .innerJoin(codeActivations, eq(codeActivations.id, codeActivationMembers.activationId))
      .where(
        and(
          eq(codeActivations.status, "active"),
          isNotNull(codeActivationMembers.userId),
          isNull(codeActivationMembers.acknowledgedAt),
          lt(codeActivationMembers.alertCount, maxAlerts),
          lte(codeActivationMembers.lastAlertAt, before),
        ),
      );
  }
  /** Claim the one text for a member: true for exactly one caller. */
  async claimCodeSms(memberId: number, at: Date) {
    const rows = await this.db
      .update(codeActivationMembers)
      .set({ smsSentAt: at })
      .where(and(eq(codeActivationMembers.id, memberId), isNull(codeActivationMembers.smsSentAt), isNull(codeActivationMembers.acknowledgedAt)))
      .returning({ id: codeActivationMembers.id });
    return rows.length === 1;
  }
  /** The text could not be sent: give the claim back so the board never says it was. */
  async releaseCodeSms(memberId: number) {
    await this.db.update(codeActivationMembers).set({ smsSentAt: null }).where(eq(codeActivationMembers.id, memberId));
  }
  /** Claim one re-alert: only the caller whose view of alert_count is current wins. */
  async claimCodeRealert(memberId: number, seenCount: number, at: Date) {
    const rows = await this.db
      .update(codeActivationMembers)
      .set({ alertCount: seenCount + 1, lastAlertAt: at })
      .where(
        and(
          eq(codeActivationMembers.id, memberId),
          eq(codeActivationMembers.alertCount, seenCount),
          isNull(codeActivationMembers.acknowledgedAt),
        ),
      )
      .returning({ id: codeActivationMembers.id });
    return rows.length === 1;
  }

  // ── saved reports (definitions only; server/services/reporting.ts) ────────
  async listReportDefinitions(orgId: number) {
    return this.db
      .select()
      .from(reportDefinitions)
      .where(eq(reportDefinitions.organizationId, orgId))
      .orderBy(asc(reportDefinitions.name), asc(reportDefinitions.id));
  }
  async getReportDefinition(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(reportDefinitions)
      .where(and(eq(reportDefinitions.organizationId, orgId), eq(reportDefinitions.id, id)));
    return row;
  }
  async createReportDefinition(row: typeof reportDefinitions.$inferInsert) {
    const [saved] = await this.db.insert(reportDefinitions).values(row).returning();
    return saved!;
  }
  async updateReportDefinition(
    orgId: number,
    id: number,
    patch: Partial<Pick<typeof reportDefinitions.$inferInsert, "name" | "dataset" | "config" | "shared">>,
  ) {
    const [saved] = await this.db
      .update(reportDefinitions)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(reportDefinitions.organizationId, orgId), eq(reportDefinitions.id, id)))
      .returning();
    return saved;
  }
  async deleteReportDefinition(orgId: number, id: number) {
    await this.db
      .delete(reportDefinitions)
      .where(and(eq(reportDefinitions.organizationId, orgId), eq(reportDefinitions.id, id)));
  }

  async listConsultsForOrg(orgId: number) {
    return this.db
      .select()
      .from(patientConsults)
      .where(eq(patientConsults.organizationId, orgId));
  }
  /** Message count since a moment (analytics; soft-deleted excluded). */
  async countMessagesSince(orgId: number, since: Date) {
    const rows = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, orgId),
          gte(messages.createdAt, since),
          isNull(messages.deletedAt),
        ),
      );
    return rows.length;
  }
  /** Assignment rows created in the org at or after `since` (developer console). */
  async countAssignmentsSince(orgId: number, since: Date) {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(assignments)
      .where(and(eq(assignments.organizationId, orgId), gte(assignments.createdAt, since)));
    return Number(row?.n ?? 0);
  }
  /** Ack latencies (ms) for acknowledged STAT deliveries, excluding senders. */
  async listStatAckLatencies(orgId: number) {
    const rows = await this.db
      .select({
        createdAt: messages.createdAt,
        acknowledgedAt: messageDeliveryStatus.acknowledgedAt,
        userId: messageDeliveryStatus.userId,
        senderId: messages.senderId,
      })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messageDeliveryStatus.messageId, messages.id))
      .where(
        and(
          eq(messages.organizationId, orgId),
          eq(messages.priority, "stat"),
        ),
      );
    return rows
      .filter((r) => r.acknowledgedAt && r.userId !== r.senderId)
      .map(
        (r) =>
          new Date(r.acknowledgedAt as Date).getTime() -
          new Date(r.createdAt).getTime(),
      );
  }
  /** The (single) patient-linked care-team thread for a patient, if it exists. */
  async getConversationByPatient(orgId: number, patientId: number) {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.organizationId, orgId),
          eq(conversations.patientId, patientId),
        ),
      );
    return row;
  }
  /** Idempotently add a user to a conversation's participant list. */
  async addConversationParticipant(
    orgId: number,
    conversationId: number,
    userId: number,
  ) {
    const convo = await this.getConversation(orgId, conversationId);
    if (!convo || convo.participantIds.includes(userId)) return convo;
    const [row] = await this.db
      .update(conversations)
      .set({ participantIds: [...convo.participantIds, userId] })
      .where(
        and(
          eq(conversations.organizationId, orgId),
          eq(conversations.id, conversationId),
        ),
      )
      .returning();
    return row;
  }

  // ── config ───────────────────────────────────────────────────────────────────
  async getOrgSetting(orgId: number, key: string) {
    const [row] = await this.db
      .select()
      .from(orgSettings)
      .where(
        and(eq(orgSettings.organizationId, orgId), eq(orgSettings.key, key)),
      );
    return row?.value;
  }
  async setOrgSetting(
    orgId: number,
    key: string,
    value: unknown,
    updatedBy: number | null,
  ) {
    await this.db
      .insert(orgSettings)
      .values({ organizationId: orgId, key, value, updatedBy })
      .onConflictDoUpdate({
        target: [orgSettings.organizationId, orgSettings.key],
        set: { value, updatedBy, updatedAt: new Date() },
      });
  }
  /**
   * Atomic read-modify-write of org settings that several admins edit at once
   * (the consult-service catalog, the org theme). Inside ONE transaction the
   * rows are locked (SELECT … FOR UPDATE; a missing row is created empty first
   * so there is something to lock), `fn` sees the CURRENT values and returns
   * what to write. Concurrent writers are serialized, so neither overwrites a
   * change it never saw. `fn` must be synchronous and side-effect free; a
   * `write` of undefined (or omitted keys) leaves those values untouched.
   */
  async mutateOrgSettings<R>(
    orgId: number,
    keys: readonly string[],
    updatedBy: number | null,
    fn: (current: Record<string, unknown>) => { write?: Record<string, unknown>; result: R },
  ): Promise<R> {
    return this.db.transaction(async (tx) => {
      for (const key of keys) {
        await tx
          .insert(orgSettings)
          .values({ organizationId: orgId, key, value: null, updatedBy: null })
          .onConflictDoNothing({ target: [orgSettings.organizationId, orgSettings.key] });
      }
      const rows = await tx
        .select()
        .from(orgSettings)
        .where(and(eq(orgSettings.organizationId, orgId), inArray(orgSettings.key, [...keys])))
        .for("update");
      const current: Record<string, unknown> = {};
      for (const r of rows) current[r.key] = r.value ?? undefined;
      const { write, result } = fn(current);
      for (const [key, value] of Object.entries(write ?? {})) {
        if (!keys.includes(key)) throw new Error("mutateOrgSettings: unlocked key " + key);
        await tx
          .update(orgSettings)
          .set({ value, updatedBy, updatedAt: new Date() })
          .where(and(eq(orgSettings.organizationId, orgId), eq(orgSettings.key, key)));
      }
      return result;
    });
  }
  // ── per-hospital integration credentials ─────────────────────────────────────
  // Rows hold ciphertext + non-secret summary only; encryption/decryption is
  // server/integrations/crypto.ts's job, never this layer's.
  async getIntegrationCredential(orgId: number, integrationId: string) {
    const [row] = await this.db
      .select()
      .from(orgIntegrationCredentials)
      .where(
        and(
          eq(orgIntegrationCredentials.organizationId, orgId),
          eq(orgIntegrationCredentials.integrationId, integrationId),
        ),
      );
    return row;
  }
  async listIntegrationCredentials(integrationId?: string) {
    const q = this.db.select().from(orgIntegrationCredentials);
    const rows = integrationId
      ? await q.where(eq(orgIntegrationCredentials.integrationId, integrationId))
      : await q;
    return rows.sort((a, b) => a.organizationId - b.organizationId);
  }
  async upsertIntegrationCredential(row: Omit<OrgIntegrationCredential, "id" | "updatedAt">) {
    const set = {
      ciphertext: row.ciphertext,
      iv: row.iv,
      authTag: row.authTag,
      keyVersion: row.keyVersion,
      summary: row.summary,
      updatedBy: row.updatedBy,
      updatedAt: new Date(),
    };
    const [saved] = await this.db
      .insert(orgIntegrationCredentials)
      .values({ ...row, updatedAt: set.updatedAt })
      .onConflictDoUpdate({
        target: [orgIntegrationCredentials.organizationId, orgIntegrationCredentials.integrationId],
        set,
      })
      .returning();
    return saved!;
  }
  async deleteIntegrationCredential(orgId: number, integrationId: string) {
    const gone = await this.db
      .delete(orgIntegrationCredentials)
      .where(
        and(
          eq(orgIntegrationCredentials.organizationId, orgId),
          eq(orgIntegrationCredentials.integrationId, integrationId),
        ),
      )
      .returning({ id: orgIntegrationCredentials.id });
    return gone.length > 0;
  }
  async getUserPreference(userId: number, key: string) {
    const [row] = await this.db
      .select()
      .from(userPreferences)
      .where(
        and(
          eq(userPreferences.userId, userId),
          eq(userPreferences.key, key),
        ),
      );
    return row?.value;
  }
  async setUserPreference(
    orgId: number,
    userId: number,
    key: string,
    value: unknown,
  ) {
    await this.db
      .insert(userPreferences)
      .values({ organizationId: orgId, userId, key, value })
      .onConflictDoUpdate({
        target: [userPreferences.userId, userPreferences.key],
        set: { value },
      });
  }

  // ── audit & phi ──────────────────────────────────────────────────────────────
  async appendAudit(row: AuditInput): Promise<AuditLog> {
    const [stored] = await this.db
      .insert(auditLogs)
      .values({ ...row, impersonatorUserId: row.impersonatorUserId ?? null })
      .returning();
    return stored!;
  }
  async logPhiAccess(row: {
    organizationId: number;
    userId: number;
    impersonatorUserId?: number | null;
    subjectUserId?: number | null;
    resource: string;
    resourceId?: number | null;
    patientId?: number | null;
    method: string;
    ip?: string;
    userAgent?: string;
  }) {
    await this.db.insert(phiAccessLogs).values({
      ...row,
      impersonatorUserId: row.impersonatorUserId ?? null,
      subjectUserId: row.subjectUserId ?? null,
      resourceId: row.resourceId ?? null,
      patientId: row.patientId ?? null,
    });
  }
  // The trail readers below take an optional `userId`: set, they read only
  // that user's own rows (GET /api/audit/mine — A.CON comms-account #9).
  async countPhiAccess(orgId: number, userId?: number) {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(phiAccessLogs)
      .where(
        userId == null
          ? eq(phiAccessLogs.organizationId, orgId)
          : and(eq(phiAccessLogs.organizationId, orgId), eq(phiAccessLogs.userId, userId)),
      );
    return Number(row?.n ?? 0);
  }
  async countAuditLogs(orgId: number, userId?: number) {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(auditLogs)
      .where(
        userId == null
          ? eq(auditLogs.organizationId, orgId)
          : and(eq(auditLogs.organizationId, orgId), eq(auditLogs.userId, userId)),
      );
    return Number(row?.n ?? 0);
  }
  async listAuditLogs(orgId: number, limit = 100, userId?: number) {
    return this.db
      .select()
      .from(auditLogs)
      .where(
        userId == null
          ? eq(auditLogs.organizationId, orgId)
          : and(eq(auditLogs.organizationId, orgId), eq(auditLogs.userId, userId)),
      )
      .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
      .limit(limit);
  }
  async listPhiAccess(orgId: number, limit = 50, userId?: number) {
    return this.db
      .select()
      .from(phiAccessLogs)
      .where(
        userId == null
          ? eq(phiAccessLogs.organizationId, orgId)
          : and(eq(phiAccessLogs.organizationId, orgId), eq(phiAccessLogs.userId, userId)),
      )
      .orderBy(desc(phiAccessLogs.createdAt), desc(phiAccessLogs.id))
      .limit(limit);
  }

  /* ── streaming trail readers (E2 audit export) ─────────────────────────────
   * Keyset pagination by `id` ASCENDING, oldest first: both trails are
   * append-only, so the id order IS the chronological order, and `id >
   * afterId` lets a six-year export be written page by page without ever
   * holding it in memory (and without OFFSET re-scanning what was sent).
   */
  async pageAuditLogs(orgId: number, opts: TrailPageOptions) {
    const where = [eq(auditLogs.organizationId, orgId)];
    if (opts.userId != null) where.push(eq(auditLogs.userId, opts.userId));
    if (opts.from) where.push(gte(auditLogs.createdAt, opts.from));
    if (opts.to) where.push(lte(auditLogs.createdAt, opts.to));
    if (opts.afterId != null) where.push(gt(auditLogs.id, opts.afterId));
    return this.db
      .select()
      .from(auditLogs)
      .where(and(...where))
      .orderBy(asc(auditLogs.id))
      .limit(opts.limit);
  }
  async pagePhiAccess(orgId: number, opts: TrailPageOptions) {
    const where = [eq(phiAccessLogs.organizationId, orgId)];
    if (opts.userId != null) where.push(eq(phiAccessLogs.userId, opts.userId));
    if (opts.from) where.push(gte(phiAccessLogs.createdAt, opts.from));
    if (opts.to) where.push(lte(phiAccessLogs.createdAt, opts.to));
    if (opts.afterId != null) where.push(gt(phiAccessLogs.id, opts.afterId));
    return this.db
      .select()
      .from(phiAccessLogs)
      .where(and(...where))
      .orderBy(asc(phiAccessLogs.id))
      .limit(opts.limit);
  }

  /**
   * The archive step proper, on a caller-supplied transaction so the tenant
   * cascade can commit "archived AND deleted" atomically. Rows are selected by
   * `organization_id = org OR user_id IN (the org's users)`: a row filed under
   * a NULL org but keyed to a tenant user (the historical mfa.failed shape)
   * is still that tenant's history, must be retained with it — and must leave
   * with it, or its users FK blocks the delete.
   */
  /**
   * Copy a tenant's INVOICES into `retained_invoices` — no foreign keys,
   * denormalized with the organization's code and name — on a caller-supplied
   * transaction, so "archived AND deleted" commits atomically. Unlike the seat
   * snapshots (which mean nothing without the tenant), an invoice is a
   * financial record of the operator's own business and must outlive it.
   * docs/BILLING.md records the decision.
   */
  private async archiveInvoicesIn(tx: Tx, orgId: number, reason: string) {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, orgId));
    const rows = await tx.select().from(billingInvoices).where(eq(billingInvoices.organizationId, orgId));
    if (rows.length === 0) return 0;
    await tx.insert(retainedInvoices).values(
      rows.map((i) => ({
        sourceId: i.id,
        organizationId: orgId,
        organizationCode: org?.code ?? null,
        organizationName: org?.name ?? null,
        number: i.number,
        periodStart: i.periodStart,
        periodEnd: i.periodEnd,
        currency: i.currency,
        lines: i.lines as unknown as Record<string, unknown>[],
        subtotalCents: i.subtotalCents,
        totalCents: i.totalCents,
        status: i.status,
        issuedAt: i.issuedAt,
        dueOn: i.dueOn,
        paidAt: i.paidAt,
        paidSource: i.paidSource,
        paidByUserId: i.paidByUserId,
        paidReference: i.paidReference,
        stripeInvoiceId: i.stripeInvoiceId,
        archivedReason: reason,
      })),
    );
    return rows.length;
  }

  // ── six-year compliance archive (§164.316(b)(2)(i)) ──────────────────────────
  /**
   * Copy an org's audit / PHI-access / security rows into the retained archive
   * before anything deletes them. Denormalizes the org and actor to TEXT so the
   * record still says WHO did WHAT after the org and its users are gone, and
   * carries no foreign keys so nothing can cascade it away. Re-archiving would
   * duplicate rows, so it is called only from the tenant-delete path.
   */
  private async archiveComplianceRecordsIn(tx: Tx, orgId: number, reason: string) {
    const [org] = await tx
      .select()
      .from(organizations)
      .where(eq(organizations.id, orgId));
    const orgUsers = await tx
      .select()
      .from(users)
      .where(eq(users.organizationId, orgId));
    const userIds = orgUsers.map((u) => u.id);
    const userById = new Map(orgUsers.map((u) => [u.id, u]));
    const who = (userId: number | null) => {
      const u = userId != null ? userById.get(userId) : undefined;
      return {
        userId: userId ?? null,
        userUsername: u?.username ?? null,
        userDisplayName: u?.displayName ?? null,
      };
    };
    const common = {
      organizationId: orgId,
      organizationCode: org?.code ?? null,
      organizationName: org?.name ?? null,
      archivedReason: reason,
    };
    const scope = tenantRowsScope(orgId, userIds);

    const audits = await tx.select().from(auditLogs).where(scope(auditLogs.organizationId, auditLogs.userId));
    const phi = await tx
      .select()
      .from(phiAccessLogs)
      .where(scope(phiAccessLogs.organizationId, phiAccessLogs.userId));
    const incidents = await tx
      .select()
      .from(securityIncidents)
      .where(scope(securityIncidents.organizationId, securityIncidents.userId));

    // Keep the operator attribution of impersonated rows in the archive too:
    // the archive has no column for it, so it travels in `details`.
    const withOperator = (
      details: Record<string, unknown> | null,
      operator: number | null,
    ): Record<string, unknown> | null =>
      operator != null ? { ...(details ?? {}), onBehalfOf: operator } : details;

    const rows = [
      ...audits.map((a) => ({
        ...common,
        ...who(a.userId),
        sourceTable: "audit_logs",
        sourceId: a.id,
        action: a.action,
        resourceType: a.resourceType ?? null,
        resourceId: a.resourceId ?? null,
        patientId: null,
        method: null,
        ip: null,
        details: withOperator(a.details ?? null, a.impersonatorUserId),
        riskLevel: a.riskLevel,
        occurredAt: a.createdAt,
      })),
      ...phi.map((p) => ({
        ...common,
        ...who(p.userId),
        sourceTable: "phi_access_logs",
        sourceId: p.id,
        action: "phi.read",
        resourceType: p.resource,
        resourceId: p.resourceId ?? null,
        patientId: p.patientId ?? null,
        method: p.method,
        ip: p.ip ?? null,
        details: withOperator(null, p.impersonatorUserId),
        riskLevel: "medium",
        occurredAt: p.createdAt,
      })),
      ...incidents.map((s) => ({
        ...common,
        ...who(s.userId),
        sourceTable: "security_incidents",
        sourceId: s.id,
        action: "security." + s.type,
        resourceType: "security_incident",
        resourceId: null,
        patientId: null,
        method: null,
        ip: null,
        details: { description: s.description } as Record<string, unknown>,
        riskLevel: s.severity,
        occurredAt: s.createdAt,
      })),
    ];
    if (!rows.length) return 0;
    await tx.insert(retainedComplianceRecords).values(rows);
    return rows.length;
  }
  async appendRetainedComplianceRecord(row: NewRetainedComplianceRecord) {
    const [stored] = await this.db.insert(retainedComplianceRecords).values(row).returning();
    return stored!;
  }
  /** Retained compliance history, optionally for one (possibly deleted) org. */
  async listRetainedComplianceRecords(orgId?: number, limit = 500) {
    const q = this.db.select().from(retainedComplianceRecords);
    const rows = await (orgId != null
      ? q.where(eq(retainedComplianceRecords.organizationId, orgId))
      : q
    )
      .orderBy(desc(retainedComplianceRecords.occurredAt))
      .limit(limit);
    return rows;
  }
  async countRetainedComplianceRecords(orgId?: number) {
    const [row] = await (orgId != null
      ? this.db
          .select({ n: sql<number>`count(*)` })
          .from(retainedComplianceRecords)
          .where(eq(retainedComplianceRecords.organizationId, orgId))
      : this.db
          .select({ n: sql<number>`count(*)` })
          .from(retainedComplianceRecords));
    return Number(row?.n ?? 0);
  }

  // ── continuous compliance monitoring ─────────────────────────────────────────
  async listAttestations(orgId: number) {
    return this.db
      .select()
      .from(complianceAttestations)
      .where(eq(complianceAttestations.organizationId, orgId))
      .orderBy(asc(complianceAttestations.controlId));
  }
  async upsertAttestation(
    orgId: number,
    controlId: string,
    patch: AttestationPatch,
    userId: number,
  ) {
    const values = {
      organizationId: orgId,
      controlId,
      status: patch.status,
      owner: patch.owner ?? null,
      note: patch.note ?? null,
      evidenceUrl: patch.evidenceUrl ?? null,
      // The attestation date is server-set — an org attests "as of now", it does
      // not get to backdate its own evidence.
      attestedAt: new Date(),
      reviewDue: patch.reviewDue ?? null,
      updatedBy: userId,
    };
    const [row] = await this.db
      .insert(complianceAttestations)
      .values(values)
      .onConflictDoUpdate({
        target: [
          complianceAttestations.organizationId,
          complianceAttestations.controlId,
        ],
        set: {
          status: values.status,
          owner: values.owner,
          note: values.note,
          evidenceUrl: values.evidenceUrl,
          attestedAt: values.attestedAt,
          reviewDue: values.reviewDue,
          updatedBy: values.updatedBy,
        },
      })
      .returning();
    return row!;
  }
  async auditStats(orgId: number): Promise<AuditStats> {
    const now = Date.now();
    const day = new Date(now - 86_400_000);
    const month = new Date(now - 30 * 86_400_000);
    const [totals] = await this.db
      .select({
        n: sql<number>`count(*)`,
        oldest: sql<string | null>`min(${auditLogs.createdAt})`,
        newest: sql<string | null>`max(${auditLogs.createdAt})`,
      })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, orgId));
    const [d1] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(auditLogs)
      .where(
        and(eq(auditLogs.organizationId, orgId), gte(auditLogs.createdAt, day)),
      );
    const [d30] = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, orgId),
          gte(auditLogs.createdAt, month),
        ),
      );
    const riskRows = await this.db
      .select({ k: auditLogs.riskLevel, n: sql<number>`count(*)` })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, orgId))
      .groupBy(auditLogs.riskLevel);
    const actionRows = await this.db
      .select({ k: auditLogs.action, n: sql<number>`count(*)` })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, orgId))
      .groupBy(auditLogs.action);
    return {
      total: Number(totals?.n ?? 0),
      last24h: Number(d1?.n ?? 0),
      last30d: Number(d30?.n ?? 0),
      oldestAt: toDate(totals?.oldest),
      newestAt: toDate(totals?.newest),
      byRisk: Object.fromEntries(riskRows.map((r) => [r.k, Number(r.n)])),
      byAction: Object.fromEntries(actionRows.map((r) => [r.k, Number(r.n)])),
    };
  }
  async phiAccessStats(orgId: number): Promise<PhiAccessStats> {
    const rows = await this.db
      .select({ k: phiAccessLogs.method, n: sql<number>`count(*)` })
      .from(phiAccessLogs)
      .where(eq(phiAccessLogs.organizationId, orgId))
      .groupBy(phiAccessLogs.method);
    const [span] = await this.db
      .select({
        oldest: sql<string | null>`min(${phiAccessLogs.createdAt})`,
        newest: sql<string | null>`max(${phiAccessLogs.createdAt})`,
      })
      .from(phiAccessLogs)
      .where(eq(phiAccessLogs.organizationId, orgId));
    let reads = 0;
    let writes = 0;
    for (const r of rows) {
      const m = String(r.k ?? "").toUpperCase();
      if (m === "GET" || m === "HEAD") reads += Number(r.n);
      else writes += Number(r.n);
    }
    return {
      total: reads + writes,
      reads,
      writes,
      oldestAt: toDate(span?.oldest),
      newestAt: toDate(span?.newest),
    };
  }
  async attachmentStats(orgId: number): Promise<AttachmentStats> {
    const [row] = await this.db
      .select({
        n: sql<number>`count(*)`,
        bytes: sql<string>`coalesce(sum(${messageAttachments.byteSize}), 0)`,
      })
      .from(messageAttachments)
      .where(eq(messageAttachments.organizationId, orgId));
    return { count: Number(row?.n ?? 0), totalBytes: Number(row?.bytes ?? 0) };
  }
  /**
   * Last recorded audit activity per user in this org. DocTurn has no
   * `last_login` column, so this is the ONLY genuine activity signal available —
   * the stale-accounts control says so explicitly rather than inventing one.
   */
  async lastAuditActivityByUser(orgId: number): Promise<Map<number, Date>> {
    const rows = await this.db
      .select({
        userId: auditLogs.userId,
        last: sql<string | null>`max(${auditLogs.createdAt})`,
      })
      .from(auditLogs)
      .where(
        and(eq(auditLogs.organizationId, orgId), isNotNull(auditLogs.userId)),
      )
      .groupBy(auditLogs.userId);
    const out = new Map<number, Date>();
    for (const r of rows) {
      const at = toDate(r.last);
      if (r.userId != null && at) out.set(r.userId, at);
    }
    return out;
  }
  /** See {@link GlobalRowCounts} — integers only, deliberately no rows. */
  async globalRowCounts(): Promise<GlobalRowCounts> {
    const [orgs] = await this.db.select({ n: sql<number>`count(*)` }).from(organizations);
    const [us] = await this.db.select({ n: sql<number>`count(*)` }).from(users);
    const [pt] = await this.db.select({ n: sql<number>`count(*)` }).from(patients);
    const [asg] = await this.db.select({ n: sql<number>`count(*)` }).from(assignments);
    const [al] = await this.db.select({ n: sql<number>`count(*)` }).from(auditLogs);
    return {
      organizations: Number(orgs?.n ?? 0),
      users: Number(us?.n ?? 0),
      patients: Number(pt?.n ?? 0),
      assignments: Number(asg?.n ?? 0),
      auditLogs: Number(al?.n ?? 0),
    };
  }

  // ── comms KPIs ─────────────────────────────────────────────────────────────
  // Average seconds from a STAT message being sent to the EARLIEST recipient
  // acknowledgement (excluding the sender's own delivery row). Null when no STAT
  // message in the window has been acknowledged. Durations are averaged in JS to
  // stay dialect-agnostic (pglite in tests, Postgres in prod).
  async avgStatAckSeconds(orgId: number, since: Date) {
    const rows = await this.db
      .select({
        createdAt: messages.createdAt,
        ackAt: sql<string | Date>`min(${messageDeliveryStatus.acknowledgedAt})`,
      })
      .from(messages)
      .innerJoin(
        messageDeliveryStatus,
        eq(messageDeliveryStatus.messageId, messages.id),
      )
      .where(
        and(
          eq(messages.organizationId, orgId),
          eq(messages.priority, "stat"),
          gte(messages.createdAt, since),
          isNull(messages.deletedAt),
          isNotNull(messageDeliveryStatus.acknowledgedAt),
          sql`${messageDeliveryStatus.userId} <> ${messages.senderId}`,
        ),
      )
      .groupBy(messages.id, messages.createdAt);
    const durs = rows
      .filter((r) => r.ackAt != null)
      .map(
        (r) =>
          (new Date(r.ackAt as string | Date).getTime() -
            new Date(r.createdAt).getTime()) /
          1000,
      )
      .filter((s) => s >= 0);
    if (!durs.length) return null;
    return Math.round(durs.reduce((a, b) => a + b, 0) / durs.length);
  }
  // Average seconds from a consult being requested (createdAt) to the consultant
  // responding (respondedAt). Null when no consult in the window has a response.
  async avgConsultResponseSeconds(orgId: number, since: Date) {
    const rows = await this.db
      .select({
        createdAt: patientConsults.createdAt,
        respondedAt: patientConsults.respondedAt,
      })
      .from(patientConsults)
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          gte(patientConsults.createdAt, since),
          isNotNull(patientConsults.respondedAt),
        ),
      );
    const durs = rows
      .filter((r) => r.respondedAt != null)
      .map(
        (r) =>
          (new Date(r.respondedAt as Date).getTime() -
            new Date(r.createdAt).getTime()) /
          1000,
      )
      .filter((s) => s >= 0);
    if (!durs.length) return null;
    return Math.round(durs.reduce((a, b) => a + b, 0) / durs.length);
  }

  // ── users (extended) ─────────────────────────────────────────────────────────
  async updateUser(id: number, patch: Partial<User>) {
    const [row] = await this.db
      .update(users)
      .set(patch)
      .where(eq(users.id, id))
      .returning();
    return row;
  }
  async listOrganizations() {
    return this.db.select().from(organizations).orderBy(asc(organizations.id));
  }
  async deleteOrganization(id: number) {
    // Full cascade: remove every org-scoped row (and the user-dependent rows
    // those imply) in FK-safe order — children before parents — then the users
    // and finally the org itself. This lets a developer delete an entire tenant
    // from the Danger Zone, matching how platforms (GitHub/Stripe) delete orgs.
    //
    // ONE transaction: either the whole tenant leaves (archived first) or
    // nothing does. The statement-by-statement version could stop halfway on a
    // foreign key the cascade did not cover, leaving an org with its users and
    // messages gone but its row still present — half-deleted and, since every
    // retry hit the same FK, undeletable.
    //
    // EXCEPT the compliance trail: audit_logs / phi_access_logs /
    // security_incidents are FK-bound to organizations + users, so they cannot
    // stay behind — but §164.316(b)(2)(i) requires six years of retention. They
    // are copied into `retained_compliance_records` FIRST (denormalized, no FKs)
    // inside the same transaction and only then deleted, so the history
    // outlives the tenant and a rolled-back attempt leaves no duplicate copy.
    const attachmentRefs: string[] = [];
    await this.db.transaction(async (tx) => {
      await this.archiveComplianceRecordsIn(tx, id, "organization_deleted");

      const orgUsers = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.organizationId, id));
      const userIds = orgUsers.map((u) => u.id);
      const orgMessages = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.organizationId, id));
      const messageIds = orgMessages.map((m) => m.id);
      const scope = tenantRowsScope(id, userIds);

      // leaf rows that point at messages / broadcasts / assignments
      // Attachments reference messages(id) — delete them before the messages, or
      // the whole cascade fails with a FK violation (surfaced as 409
      // org_has_linked_records for any tenant that ever uploaded a file).
      // Collect the encrypted-store refs so the ciphertext FILES go too, once
      // the rows are committed.
      const atts = await tx
        .select({ ref: messageAttachments.dataBase64 })
        .from(messageAttachments)
        .where(
          messageIds.length
            ? or(eq(messageAttachments.organizationId, id), inArray(messageAttachments.messageId, messageIds))!
            : eq(messageAttachments.organizationId, id),
        );
      attachmentRefs.push(...atts.map((a) => a.ref));
      await tx.delete(messageAttachments).where(eq(messageAttachments.organizationId, id));
      if (messageIds.length) {
        // Belt and braces: an attachment uploaded by a since-moved user could
        // carry a different organization_id while still pointing at this org's
        // message. Clear those by message id too.
        await tx.delete(messageAttachments).where(inArray(messageAttachments.messageId, messageIds));
        await tx.delete(messageDeliveryStatus).where(inArray(messageDeliveryStatus.messageId, messageIds));
      }
      if (userIds.length) {
        // Delivery rows are keyed by user, not org.
        await tx.delete(messageDeliveryStatus).where(inArray(messageDeliveryStatus.userId, userIds));
      }
      await tx.delete(broadcastAcknowledgments).where(eq(broadcastAcknowledgments.organizationId, id));
      await tx.delete(reportDefinitions).where(eq(reportDefinitions.organizationId, id));
      await tx.delete(patientHandoffs).where(eq(patientHandoffs.organizationId, id));
      await tx.delete(assignmentFacts).where(eq(assignmentFacts.organizationId, id));
      await tx.delete(codeActivationMembers).where(eq(codeActivationMembers.organizationId, id));
      await tx.delete(codeActivationSteps).where(eq(codeActivationSteps.organizationId, id));
      await tx.delete(codeActivations).where(eq(codeActivations.organizationId, id));
      await tx.delete(codeProtocols).where(eq(codeProtocols.organizationId, id));
      await tx.delete(assignments).where(eq(assignments.organizationId, id));
      await tx.delete(admissionEvents).where(eq(admissionEvents.organizationId, id));
      await tx.delete(patientConsults).where(eq(patientConsults.organizationId, id));
      await tx.delete(messages).where(eq(messages.organizationId, id));
      // Per-user Done rows reference conversations AND users.
      await tx
        .delete(conversationDone)
        .where(
          userIds.length
            ? or(eq(conversationDone.organizationId, id), inArray(conversationDone.userId, userIds))!
            : eq(conversationDone.organizationId, id),
        );
      await tx.delete(conversations).where(eq(conversations.organizationId, id));
      await tx.delete(emergencyBroadcasts).where(eq(emergencyBroadcasts.organizationId, id));
      // Composer templates reference organizations AND (personal ones) users.
      // This was the one table missing from the cascade, so any tenant that
      // had saved a template could never be deleted.
      await tx
        .delete(messageTemplates)
        .where(
          userIds.length
            ? or(eq(messageTemplates.organizationId, id), inArray(messageTemplates.ownerUserId, userIds))!
            : eq(messageTemplates.organizationId, id),
        );
      // patients reference hospitalists + users(er_doctor); delete before both
      await tx.delete(patients).where(eq(patients.organizationId, id));
      await tx.delete(hospitalists).where(eq(hospitalists.organizationId, id));
      await tx.delete(careTeamMembers).where(eq(careTeamMembers.organizationId, id));
      await tx.delete(deviceTokens).where(eq(deviceTokens.organizationId, id));
      await tx.delete(userPreferences).where(eq(userPreferences.organizationId, id));
      // PerfectServe-parity per-user rows (favorites, reminder / sound prefs,
      // PIN): by org, and by user in case a row's org ever disagreed.
      for (const [t, orgCol, userCol] of [
        [directoryFavorites, directoryFavorites.organizationId, directoryFavorites.userId],
        [userReminderPrefs, userReminderPrefs.organizationId, userReminderPrefs.userId],
        [userSoundPrefs, userSoundPrefs.organizationId, userSoundPrefs.userId],
        [userPins, userPins.organizationId, userPins.userId],
        [pinUnlockFailures, pinUnlockFailures.organizationId, pinUnlockFailures.userId],
        // Per-user display preset (enterprise skeleton; module platform.userThemes).
        [userThemePrefs, userThemePrefs.organizationId, userThemePrefs.userId],
      ] as const) {
        await tx.delete(t).where(userIds.length ? or(eq(orgCol, id), inArray(userCol, userIds))! : eq(orgCol, id));
      }
      // Enterprise per-org rows (docs/ENTERPRISE_READINESS.md): the SSO
      // connection ciphertext, SCIM token hashes (revoked ones included) and
      // the session policy leave with the tenant. Their created_by /
      // updated_by columns have no FK, so order against users is free.
      await tx.delete(ssoConnections).where(eq(ssoConnections.organizationId, id));
      await tx.delete(scimTokens).where(eq(scimTokens.organizationId, id));
      await tx.delete(orgSessionPolicy).where(eq(orgSessionPolicy.organizationId, id));
      await tx.delete(userSessions).where(eq(userSessions.organizationId, id));
      // Billing (docs/BILLING.md): the tenant's seat history leaves with it —
      // a seat count is only meaningful while the tenant exists. INVOICES do
      // NOT: they are archived first, like the compliance trail (see below).
      await tx.delete(seatSnapshots).where(eq(seatSnapshots.organizationId, id));
      await tx.delete(orgContracts).where(eq(orgContracts.organizationId, id));
      // INVOICES are not cascaded: a financial record of the operator's own
      // business outlives the tenant it describes. Each one is copied into
      // `retained_invoices` (no foreign keys, denormalized, carrying the org's
      // code and name) INSIDE this transaction and only then deleted — exactly
      // the way the compliance trail is archived above, so a rolled-back
      // attempt leaves no duplicate copy. docs/BILLING.md states the decision.
      // The tenant's billing EVENTS (its Stripe deliveries and status
      // transitions) leave with it: they describe rows that are going.
      await tx.delete(billingEvents).where(eq(billingEvents.organizationId, id));
      await this.archiveInvoicesIn(tx, id, "organization_deleted");
      await tx.delete(billingInvoices).where(eq(billingInvoices.organizationId, id));
      // user-keyed rows with no org column
      if (userIds.length) {
        await tx.delete(mfaBackupCodes).where(inArray(mfaBackupCodes.userId, userIds));
        await tx.delete(mfaCredentials).where(inArray(mfaCredentials.userId, userIds));
      }
      // org-scoped config / logs (some reference users via updated_by / user_id)
      await tx
        .delete(complianceAttestations)
        .where(eq(complianceAttestations.organizationId, id));
      await tx.delete(suggestions).where(eq(suggestions.organizationId, id));
      await tx.delete(featureFlags).where(eq(featureFlags.organizationId, id));
      await tx.delete(orgSettings).where(eq(orgSettings.organizationId, id));
      // The hospital's own integration credentials (ciphertext) leave with it.
      await tx.delete(orgIntegrationCredentials).where(eq(orgIntegrationCredentials.organizationId, id));
      await tx.delete(equipment).where(eq(equipment.organizationId, id));
      await tx.delete(beds).where(eq(beds.organizationId, id));
      await tx.delete(departments).where(eq(departments.organizationId, id));
      // Nullable-org, user-keyed tables: take the user-keyed rows too (they
      // were archived above under this tenant), or the users delete FK-fails.
      await tx.delete(smsHistory).where(scope(smsHistory.organizationId, smsHistory.userId));
      await tx.delete(phiAccessLogs).where(scope(phiAccessLogs.organizationId, phiAccessLogs.userId));
      await tx.delete(securityIncidents).where(scope(securityIncidents.organizationId, securityIncidents.userId));
      await tx.delete(auditLogs).where(scope(auditLogs.organizationId, auditLogs.userId));
      await tx.delete(pendingRegistrations).where(eq(pendingRegistrations.organizationId, id));
      await tx.delete(landingPageSettings).where(eq(landingPageSettings.organizationId, id));
      await tx.delete(contactPageSettings).where(eq(contactPageSettings.organizationId, id));
      // now the users, then the org
      await tx.delete(users).where(eq(users.organizationId, id));
      await tx.delete(organizations).where(eq(organizations.id, id));
    });
    // Rows are committed; now the encrypted attachment files (best effort — a
    // failure leaves unreadable ciphertext behind, never tenant data). An
    // attachment matched both by org and by message id is listed once.
    const failures = await deleteAttachmentFiles([...new Set(attachmentRefs)]);
    if (failures) console.error(`[storage] org ${id} deleted but ${failures} attachment file(s) could not be removed`);
  }
  async countOrgUsers(orgId: number): Promise<number> {
    const rows = await this.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.organizationId, orgId));
    return rows.length;
  }
  /** Every user across all tenants (developer cross-tenant view). */
  async listAllUsers(): Promise<User[]> {
    return this.db.select().from(users).orderBy(asc(users.organizationId), asc(users.id));
  }
  async listAllHospitalists(): Promise<Hospitalist[]> {
    return this.db.select().from(hospitalists);
  }
  /**
   * Delete a user and their cheap dependents (provider profile, care-team links,
   * device tokens, preferences, MFA). Throws on FK if the user authored content
   * (assignments/messages) — callers convert that to a 409.
   */
  async deleteUser(id: number): Promise<void> {
    await this.db.delete(careTeamMembers).where(eq(careTeamMembers.ownerUserId, id));
    await this.db.delete(careTeamMembers).where(eq(careTeamMembers.memberUserId, id));
    await this.db.delete(deviceTokens).where(eq(deviceTokens.userId, id));
    await this.db.delete(userPreferences).where(eq(userPreferences.userId, id));
    await this.db.delete(directoryFavorites).where(eq(directoryFavorites.userId, id));
    // Other people's favorites of this user point at nothing once it is gone.
    await this.db
      .delete(directoryFavorites)
      .where(and(eq(directoryFavorites.targetKind, "user"), eq(directoryFavorites.targetId, String(id))));
    await this.db.delete(conversationDone).where(eq(conversationDone.userId, id));
    await this.db.delete(userReminderPrefs).where(eq(userReminderPrefs.userId, id));
    await this.db.delete(userSoundPrefs).where(eq(userSoundPrefs.userId, id));
    await this.db.delete(userPins).where(eq(userPins.userId, id));
    await this.db.delete(pinUnlockFailures).where(eq(pinUnlockFailures.userId, id));
    await this.db.delete(userThemePrefs).where(eq(userThemePrefs.userId, id));
    await this.db.delete(userSessions).where(eq(userSessions.userId, id));
    await this.db.delete(mfaBackupCodes).where(eq(mfaBackupCodes.userId, id));
    await this.db.delete(mfaCredentials).where(eq(mfaCredentials.userId, id));
    await this.db.delete(hospitalists).where(eq(hospitalists.userId, id));
    await this.db.delete(users).where(eq(users.id, id));
  }

  // ── MFA ──────────────────────────────────────────────────────────────────────
  /** The credential with its secrets OPENED (sealed at rest — services/mfa-secret-crypto.ts). */
  async getMfaCredential(userId: number) {
    const [row] = await this.db
      .select()
      .from(mfaCredentials)
      .where(eq(mfaCredentials.userId, userId));
    if (!row) return row;
    return {
      ...row,
      secret: openMfaSecret(userId, row.secret),
      pendingSecret: row.pendingSecret == null ? null : openMfaSecret(userId, row.pendingSecret),
    };
  }
  /**
   * Start (or restart) TOTP enrolment. An ACTIVE credential is never replaced
   * here: the new secret is parked in pending_secret and only promoted by
   * promotePendingMfaSecret() once its first code verifies — so a re-enrolment
   * that is abandoned halfway leaves the user's existing authenticator working.
   */
  async upsertMfaCredential(userId: number, plainSecret: string) {
    const secret = sealMfaSecret(userId, plainSecret);
    const [existing] = await this.db.select().from(mfaCredentials).where(eq(mfaCredentials.userId, userId));
    if (existing?.activated) {
      const [row] = await this.db
        .update(mfaCredentials)
        .set({ pendingSecret: secret })
        .where(eq(mfaCredentials.userId, userId))
        .returning();
      return row!;
    }
    await this.db.delete(mfaCredentials).where(eq(mfaCredentials.userId, userId));
    const [row] = await this.db
      .insert(mfaCredentials)
      .values({ userId, secret, activated: false, pendingSecret: null })
      .returning();
    return row!;
  }
  async activateMfaCredential(userId: number) {
    await this.db
      .update(mfaCredentials)
      .set({ activated: true, pendingSecret: null })
      .where(eq(mfaCredentials.userId, userId));
  }
  /** Re-enrolment verified: the pending secret becomes the live one. */
  async promotePendingMfaSecret(userId: number) {
    // The stored (sealed) value moves as it is: it is bound to the same user.
    const [cred] = await this.db.select().from(mfaCredentials).where(eq(mfaCredentials.userId, userId));
    if (!cred?.pendingSecret) return false;
    await this.db
      .update(mfaCredentials)
      .set({ secret: cred.pendingSecret, pendingSecret: null, activated: true })
      .where(eq(mfaCredentials.userId, userId));
    return true;
  }
  /** Remove every second factor for a user (self-disable or admin reset). */
  async clearMfa(userId: number) {
    await this.db.delete(mfaBackupCodes).where(eq(mfaBackupCodes.userId, userId));
    await this.db.delete(mfaCredentials).where(eq(mfaCredentials.userId, userId));
    await this.db.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, userId));
  }
  async replaceBackupCodes(userId: number, hashes: string[]) {
    await this.db.delete(mfaBackupCodes).where(eq(mfaBackupCodes.userId, userId));
    if (hashes.length === 0) return;
    await this.db
      .insert(mfaBackupCodes)
      .values(hashes.map((codeHash) => ({ userId, codeHash })));
  }
  async consumeBackupCode(userId: number, codeHash: string): Promise<boolean> {
    const [row] = await this.db
      .select()
      .from(mfaBackupCodes)
      .where(
        and(
          eq(mfaBackupCodes.userId, userId),
          eq(mfaBackupCodes.codeHash, codeHash),
          isNull(mfaBackupCodes.usedAt),
        ),
      );
    if (!row) return false;
    await this.db
      .update(mfaBackupCodes)
      .set({ usedAt: new Date() })
      .where(eq(mfaBackupCodes.id, row.id));
    return true;
  }

  // ── care teams ─────────────────────────────────────────────────────────────────
  async listCareTeamOwnedBy(orgId: number, ownerUserId: number) {
    return this.db
      .select()
      .from(careTeamMembers)
      .where(
        and(
          eq(careTeamMembers.organizationId, orgId),
          eq(careTeamMembers.ownerUserId, ownerUserId),
        ),
      );
  }
  async getCareTeamMember(
    orgId: number,
    ownerUserId: number,
    memberUserId: number,
  ) {
    const [row] = await this.db
      .select()
      .from(careTeamMembers)
      .where(
        and(
          eq(careTeamMembers.organizationId, orgId),
          eq(careTeamMembers.ownerUserId, ownerUserId),
          eq(careTeamMembers.memberUserId, memberUserId),
        ),
      );
    return row;
  }
  async addCareTeamMember(row: Omit<CareTeamMember, "id" | "createdAt">) {
    const [created] = await this.db
      .insert(careTeamMembers)
      .values(row)
      .returning();
    return created!;
  }
  async updateCareTeamMember(
    orgId: number,
    ownerUserId: number,
    memberUserId: number,
    patch: Partial<CareTeamMember>,
  ) {
    const [row] = await this.db
      .update(careTeamMembers)
      .set(patch)
      .where(
        and(
          eq(careTeamMembers.organizationId, orgId),
          eq(careTeamMembers.ownerUserId, ownerUserId),
          eq(careTeamMembers.memberUserId, memberUserId),
        ),
      )
      .returning();
    return row;
  }
  async deleteCareTeamMember(
    orgId: number,
    ownerUserId: number,
    memberUserId: number,
  ) {
    await this.db
      .delete(careTeamMembers)
      .where(
        and(
          eq(careTeamMembers.organizationId, orgId),
          eq(careTeamMembers.ownerUserId, ownerUserId),
          eq(careTeamMembers.memberUserId, memberUserId),
        ),
      );
  }
  /** The on-call unit user ids for an attending: {owner} ∪ on-call members. */
  async unitUserIds(orgId: number, ownerUserId: number): Promise<number[]> {
    const members = await this.listCareTeamOwnedBy(orgId, ownerUserId);
    return [
      ownerUserId,
      ...members.filter((m) => m.onCall).map((m) => m.memberUserId),
    ];
  }

  // ── consults ─────────────────────────────────────────────────────────────────
  async listConsultsForPatient(orgId: number, patientId: number) {
    return this.db
      .select()
      .from(patientConsults)
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          eq(patientConsults.patientId, patientId),
        ),
      );
  }
  /**
   * Consults addressed to ONE person that still await their answer, with the
   * minimum of the patient needed to recognise them (initials, room, the
   * admission's issue) and who admitted the patient.
   */
  async listConsultRequestsFor(orgId: number, userId: number) {
    return this.db
      .select({
        id: patientConsults.id,
        patientId: patientConsults.patientId,
        specialty: patientConsults.specialty,
        status: patientConsults.status,
        createdAt: patientConsults.createdAt,
        acknowledgedAt: patientConsults.acknowledgedAt,
        urgency: patientConsults.urgency,
        reason: patientConsults.reason,
        callbackNumber: patientConsults.callbackNumber,
        requestedByUserId: patientConsults.requestedByUserId,
        coverForUserId: patientConsults.coverForUserId,
        initials: patients.initials,
        roomNumber: patients.roomNumber,
        issueSummary: patients.issueSummary,
        acuity: patients.acuity,
        erDoctorId: patients.erDoctorId,
      })
      .from(patientConsults)
      .innerJoin(patients, and(eq(patients.id, patientConsults.patientId), eq(patients.organizationId, patientConsults.organizationId)))
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          eq(patientConsults.consultantUserId, userId),
          inArray(patientConsults.status, ["requested", "acknowledged"]),
        ),
      )
      .orderBy(desc(patientConsults.createdAt));
  }
  /**
   * The consults ONE person asked for that are still open, or carry a change
   * they have not yet seen — with the minimum of the patient to recognise them.
   */
  async listConsultsRequestedBy(orgId: number, userId: number) {
    return this.db
      .select({
        consult: patientConsults,
        initials: patients.initials,
        roomNumber: patients.roomNumber,
      })
      .from(patientConsults)
      .innerJoin(patients, and(eq(patients.id, patientConsults.patientId), eq(patients.organizationId, patientConsults.organizationId)))
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          eq(patientConsults.requestedByUserId, userId),
          ne(patients.status, "discharged"),
          or(
            inArray(patientConsults.status, ["requested", "acknowledged"]),
            isNotNull(patientConsults.requesterNotice),
          ),
        ),
      )
      .orderBy(desc(patientConsults.createdAt));
  }
  /** Open requests (not yet accepted or declined) addressed to one account. */
  async listOpenConsultsForConsultant(orgId: number, userId: number) {
    return this.db
      .select()
      .from(patientConsults)
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          eq(patientConsults.consultantUserId, userId),
          inArray(patientConsults.status, ["requested", "acknowledged"]),
        ),
      );
  }
  /**
   * Unanswered, alerted consults with a chase step due (every org — the sweep
   * handles each row inside its own organization).
   */
  async listConsultsDue(now: Date, limit: number) {
    return this.db
      .select()
      .from(patientConsults)
      .where(
        and(
          eq(patientConsults.status, "requested"),
          eq(patientConsults.delivery, "alerted"),
          or(
            and(isNull(patientConsults.realertedAt), lte(patientConsults.realertAt, now)),
            and(isNull(patientConsults.escalatedAt), lte(patientConsults.escalateAt, now)),
          ),
        ),
      )
      .orderBy(asc(patientConsults.createdAt))
      .limit(limit);
  }
  /** Open consults still addressed to an account that can no longer sign in. */
  async listOpenConsultsOfDisabledUsers(limit: number) {
    const rows = await this.db
      .select({ consult: patientConsults })
      .from(patientConsults)
      .innerJoin(users, eq(users.id, patientConsults.consultantUserId))
      .where(and(inArray(patientConsults.status, ["requested", "acknowledged"]), isNotNull(users.disabledAt)))
      .limit(limit);
    return rows.map((r) => r.consult);
  }
  /**
   * Claim one chase step exactly once: stamps the step's time only if it is
   * still unstamped and the consult is still unanswered. Null = someone else
   * (another instance, or an answer) got there first.
   */
  async claimConsultStep(orgId: number, id: number, step: "realert" | "escalate", at: Date) {
    const col = step === "realert" ? patientConsults.realertedAt : patientConsults.escalatedAt;
    const [row] = await this.db
      .update(patientConsults)
      .set(step === "realert" ? { realertedAt: at } : { escalatedAt: at })
      .where(and(eq(patientConsults.organizationId, orgId), eq(patientConsults.id, id), eq(patientConsults.status, "requested"), isNull(col)))
      .returning();
    return row ?? null;
  }
  /** Change a consult only if it is still in one of `from` (first answer wins). */
  async transitionConsult(orgId: number, id: number, from: PatientConsult["status"][], patch: Partial<PatientConsult>) {
    const [row] = await this.db
      .update(patientConsults)
      .set(patch)
      .where(and(eq(patientConsults.organizationId, orgId), eq(patientConsults.id, id), inArray(patientConsults.status, from)))
      .returning();
    return row ?? null;
  }
  async listActiveConsults(orgId: number) {
    // Include accepted/declined so the board can show who responded (and who
    // hasn't) — only fully closed consults drop off.
    return this.db
      .select()
      .from(patientConsults)
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          inArray(patientConsults.status, ["requested", "acknowledged", "accepted", "declined", "active"]),
        ),
      );
  }
  async createConsult(
    row: Pick<PatientConsult, "organizationId" | "patientId" | "specialty" | "consultantUserId" | "status">
      & Partial<Omit<PatientConsult, "id" | "organizationId" | "patientId" | "specialty" | "consultantUserId" | "status">>,
  ) {
    const [created] = await this.db
      .insert(patientConsults)
      .values({ ...row, delivery: row.delivery ?? (row.consultantUserId == null ? "not_alerted" : "alerted") })
      .returning();
    return created!;
  }
  /** Every row of ONE consult send, in one statement: all of them or none. */
  async createConsults(rows: Array<Parameters<DatabaseStorage["createConsult"]>[0]>) {
    if (!rows.length) return [];
    return this.db
      .insert(patientConsults)
      .values(rows.map((row) => ({ ...row, delivery: row.delivery ?? (row.consultantUserId == null ? ("not_alerted" as const) : ("alerted" as const)) })))
      .returning();
  }
  /** The rows an earlier send with this one-time key made. */
  async listConsultsByRequestKey(orgId: number, requestKey: string) {
    return this.db
      .select()
      .from(patientConsults)
      .where(and(eq(patientConsults.organizationId, orgId), eq(patientConsults.requestKey, requestKey)))
      .orderBy(patientConsults.requestSeq);
  }
  async getConsult(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(patientConsults)
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          eq(patientConsults.id, id),
        ),
      );
    return row;
  }
  async deleteConsult(orgId: number, id: number) {
    const [row] = await this.db
      .delete(patientConsults)
      .where(and(eq(patientConsults.organizationId, orgId), eq(patientConsults.id, id)))
      .returning();
    return row;
  }
  async updateConsult(orgId: number, id: number, patch: Partial<PatientConsult>) {
    const [row] = await this.db
      .update(patientConsults)
      .set(patch)
      .where(
        and(
          eq(patientConsults.organizationId, orgId),
          eq(patientConsults.id, id),
        ),
      )
      .returning();
    return row;
  }
  // ── critical results (services/critical-results.ts) ─────────────────────────
  async createCriticalResult(
    row: Pick<CriticalResult, "organizationId" | "modality" | "testName">
      & Partial<Omit<CriticalResult, "id" | "createdAt">>,
  ) {
    const [created] = await this.db.insert(criticalResults).values(row).returning();
    return created!;
  }
  async getCriticalResult(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(criticalResults)
      .where(and(eq(criticalResults.organizationId, orgId), eq(criticalResults.id, id)));
    return row;
  }
  async findCriticalResultByControlId(orgId: number, controlId: string) {
    const [row] = await this.db
      .select()
      .from(criticalResults)
      .where(and(eq(criticalResults.organizationId, orgId), eq(criticalResults.controlId, controlId)))
      .limit(1);
    return row;
  }
  async updateCriticalResult(orgId: number, id: number, patch: Partial<CriticalResult>) {
    const [row] = await this.db
      .update(criticalResults)
      .set(patch)
      .where(and(eq(criticalResults.organizationId, orgId), eq(criticalResults.id, id)))
      .returning();
    return row;
  }
  /**
   * Pending results with a chase step due, across every org (the sweep handles
   * each inside its own organization). Mirrors listConsultsDue.
   */
  async listCriticalResultsDue(now: Date, limit: number) {
    return this.db
      .select()
      .from(criticalResults)
      .where(
        and(
          eq(criticalResults.status, "pending"),
          or(
            and(isNull(criticalResults.realertedAt), lte(criticalResults.realertAt, now)),
            and(isNull(criticalResults.escalatedAt), lte(criticalResults.escalateAt, now)),
          ),
        ),
      )
      .orderBy(asc(criticalResults.createdAt))
      .limit(limit);
  }
  /**
   * Claim one chase step exactly once: stamps the step's time only if it is
   * still unstamped and the result is still pending. Null = someone else
   * (another instance, or an acknowledgement) got there first. This is what
   * makes the chase fire ONCE and survive a restart (the claim lives in the DB).
   */
  async claimCriticalResultStep(orgId: number, id: number, step: "realert" | "escalate", at: Date) {
    const col = step === "realert" ? criticalResults.realertedAt : criticalResults.escalatedAt;
    const [row] = await this.db
      .update(criticalResults)
      .set(step === "realert" ? { realertedAt: at } : { escalatedAt: at })
      .where(and(eq(criticalResults.organizationId, orgId), eq(criticalResults.id, id), eq(criticalResults.status, "pending"), isNull(col)))
      .returning();
    return row ?? null;
  }
  /** Acknowledge only if still pending (first ack wins); stops the chase. */
  async acknowledgeCriticalResultRow(orgId: number, id: number, byUserId: number, at: Date) {
    const [row] = await this.db
      .update(criticalResults)
      .set({ status: "acknowledged", acknowledgedByUserId: byUserId, acknowledgedAt: at, realertAt: null, escalateAt: null })
      .where(and(eq(criticalResults.organizationId, orgId), eq(criticalResults.id, id), eq(criticalResults.status, "pending")))
      .returning();
    return row ?? null;
  }
  async setCriticalResultEscalatedTo(orgId: number, id: number, userId: number) {
    await this.db
      .update(criticalResults)
      .set({ escalatedToUserId: userId })
      .where(and(eq(criticalResults.organizationId, orgId), eq(criticalResults.id, id)));
  }
  /**
   * Critical results in the given statuses with the minimum of the patient
   * needed to recognise them (initials, room). The VALUE is NOT selected — it
   * is read only through the audited detail endpoint.
   */
  async listCriticalResultsSummary(orgId: number, statuses: CriticalResult["status"][]) {
    if (!statuses.length) return [];
    return this.db
      .select({
        id: criticalResults.id,
        patientId: criticalResults.patientId,
        initials: criticalResults.initials,
        roomNumber: patients.roomNumber,
        modality: criticalResults.modality,
        criticality: criticalResults.criticality,
        testName: criticalResults.testName,
        abnormalFlag: criticalResults.abnormalFlag,
        status: criticalResults.status,
        routing: criticalResults.routing,
        responsibleUserId: criticalResults.responsibleUserId,
        coverForUserId: criticalResults.coverForUserId,
        escalatedToUserId: criticalResults.escalatedToUserId,
        acknowledgedByUserId: criticalResults.acknowledgedByUserId,
        acknowledgedAt: criticalResults.acknowledgedAt,
        realertedAt: criticalResults.realertedAt,
        escalatedAt: criticalResults.escalatedAt,
        source: criticalResults.source,
        createdAt: criticalResults.createdAt,
      })
      .from(criticalResults)
      .leftJoin(patients, and(eq(patients.id, criticalResults.patientId), eq(patients.organizationId, criticalResults.organizationId)))
      .where(and(eq(criticalResults.organizationId, orgId), inArray(criticalResults.status, statuses)))
      .orderBy(desc(criticalResults.createdAt));
  }

  /** All non-terminal assignments for the org's patients (board "responsible"). */
  async latestAssignmentByPatient(orgId: number) {
    const rows = await this.listAssignments(orgId); // already newest-first
    const map = new Map<number, Assignment>();
    for (const a of rows) if (!map.has(a.patientId)) map.set(a.patientId, a);
    return map;
  }

  // ── registrations ────────────────────────────────────────────────────────────
  async createPendingRegistration(
    row: Omit<PendingRegistration, "id" | "createdAt">,
  ) {
    const [created] = await this.db
      .insert(pendingRegistrations)
      .values({ ...row, username: normalizeUsername(row.username) })
      .returning();
    return created!;
  }
  /**
   * Remember an unrouted registration (unknown org / platform org) by its
   * opaque key. True when this is the first time the key is seen; false when
   * it was already claimed (the caller answers 409 request_pending, like a
   * duplicate pending request at a real org). Atomic under concurrency.
   */
  async claimUnroutedRegistration(requestKey: string): Promise<boolean> {
    const rows = await this.db
      .insert(unroutedRegistrations)
      .values({ requestKey })
      .onConflictDoNothing({ target: unroutedRegistrations.requestKey })
      .returning({ id: unroutedRegistrations.id });
    return rows.length > 0;
  }
  async listPendingRegistrations(orgId: number) {
    return this.db
      .select()
      .from(pendingRegistrations)
      .where(
        and(
          eq(pendingRegistrations.organizationId, orgId),
          eq(pendingRegistrations.status, "pending"),
        ),
      );
  }
  async getPendingRegistration(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(pendingRegistrations)
      .where(
        and(
          eq(pendingRegistrations.organizationId, orgId),
          eq(pendingRegistrations.id, id),
        ),
      );
    return row;
  }
  async updatePendingRegistration(
    orgId: number,
    id: number,
    patch: Partial<PendingRegistration>,
  ) {
    const [row] = await this.db
      .update(pendingRegistrations)
      .set(patch)
      .where(
        and(
          eq(pendingRegistrations.organizationId, orgId),
          eq(pendingRegistrations.id, id),
        ),
      )
      .returning();
    return row;
  }

  // ── resources ──────────────────────────────────────────────────────────────────
  async listDepartments(orgId: number): Promise<Department[]> {
    return this.db
      .select()
      .from(departments)
      .where(eq(departments.organizationId, orgId));
  }
  async createDepartment(row: Omit<Department, "id">) {
    const [created] = await this.db.insert(departments).values(row).returning();
    return created!;
  }
  async listBeds(orgId: number): Promise<Bed[]> {
    return this.db.select().from(beds).where(eq(beds.organizationId, orgId));
  }
  async listEquipment(orgId: number): Promise<Equipment[]> {
    return this.db
      .select()
      .from(equipment)
      .where(eq(equipment.organizationId, orgId));
  }

  // ── broadcasts ───────────────────────────────────────────────────────────────
  async createBroadcast(row: Omit<EmergencyBroadcast, "id" | "createdAt">) {
    const [created] = await this.db
      .insert(emergencyBroadcasts)
      .values(row)
      .returning();
    return created!;
  }
  async getBroadcast(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(emergencyBroadcasts)
      .where(
        and(
          eq(emergencyBroadcasts.organizationId, orgId),
          eq(emergencyBroadcasts.id, id),
        ),
      );
    return row;
  }
  async ackBroadcast(
    row: Omit<BroadcastAck, "id" | "acknowledgedAt">,
  ): Promise<void> {
    await this.db.insert(broadcastAcknowledgments).values(row);
  }
  async listBroadcastAcks(orgId: number, broadcastId: number) {
    return this.db
      .select()
      .from(broadcastAcknowledgments)
      .where(
        and(
          eq(broadcastAcknowledgments.organizationId, orgId),
          eq(broadcastAcknowledgments.broadcastId, broadcastId),
        ),
      );
  }

  // ── device tokens & sms ──────────────────────────────────────────────────────
  async upsertDeviceToken(row: Pick<DeviceToken, "organizationId" | "userId" | "token" | "platform">) {
    const now = new Date();
    await this.db
      .insert(deviceTokens)
      .values({ ...row, lastSeenAt: now })
      .onConflictDoUpdate({
        target: deviceTokens.token,
        // The device now belongs to this account — and to ITS organization: a
        // subscription re-registered by a user of another tenant must not keep
        // the previous tenant's organizationId (A.CON-SHO-68).
        set: { userId: row.userId, organizationId: row.organizationId, platform: row.platform, lastSeenAt: now },
      });
  }
  /** How the last push to one device went (alert reachability, findings 55 / 88). */
  async markDeviceTokenResult(id: number, ok: boolean) {
    await this.db
      .update(deviceTokens)
      .set(ok ? { lastSuccessAt: new Date() } : { lastFailureAt: new Date() })
      .where(eq(deviceTokens.id, id));
  }
  /** Every device token of one organization (alert reachability report). */
  async listOrgDeviceTokens(orgId: number) {
    return this.db.select().from(deviceTokens).where(eq(deviceTokens.organizationId, orgId));
  }
  async deleteDeviceToken(userId: number, token: string) {
    await this.db
      .delete(deviceTokens)
      .where(
        and(eq(deviceTokens.userId, userId), eq(deviceTokens.token, token)),
      );
  }
  async listDeviceTokens(userId: number) {
    return this.db
      .select()
      .from(deviceTokens)
      .where(eq(deviceTokens.userId, userId));
  }
  /**
   * Remove EVERY push/device token of one user — the "wipe" half of a remote
   * device wipe: no further content-free alert, and no cached-content wake,
   * reaches a lost phone once this returns. Returns how many were removed.
   */
  async deleteUserDeviceTokens(userId: number): Promise<number> {
    const rows = await this.db
      .delete(deviceTokens)
      .where(eq(deviceTokens.userId, userId))
      .returning({ id: deviceTokens.id });
    return rows.length;
  }
  async appendSmsHistory(row: {
    organizationId: number | null;
    userId: number | null;
    toPhone: string;
    body: string;
    carrier: string;
  }) {
    await this.db.insert(smsHistory).values(row);
  }
  async listSmsHistory(orgId: number) {
    return this.db
      .select()
      .from(smsHistory)
      .where(eq(smsHistory.organizationId, orgId))
      .orderBy(desc(smsHistory.createdAt));
  }

  // ── feature flags (C2) ───────────────────────────────────────────────────────

  // ── suggestions (C3) ─────────────────────────────────────────────────────────

  // ── CMS ────────────────────────────────────────────────────────────────────────

  // ── attachment metadata by id (forwarded references) ──────────────────────
  /** Metadata only (never dataBase64) for a set of attachment ids in one org. */
  async listAttachmentMetaByIds(orgId: number, ids: number[]) {
    if (ids.length === 0) return [];
    return this.db
      .select({
        id: messageAttachments.id,
        messageId: messageAttachments.messageId,
        fileName: messageAttachments.fileName,
        mimeType: messageAttachments.mimeType,
        byteSize: messageAttachments.byteSize,
        durationMs: messageAttachments.durationMs,
      })
      .from(messageAttachments)
      .where(
        and(
          eq(messageAttachments.organizationId, orgId),
          inArray(messageAttachments.id, ids),
        ),
      );
  }

  // ── broadcast acks (org-wide listing) ─────────────────────────────────────
  /** Every ack for a set of broadcasts in one org (for the catch-up list). */
  async listBroadcastAcksForBroadcasts(orgId: number, broadcastIds: number[]) {
    if (broadcastIds.length === 0) return [];
    return this.db
      .select()
      .from(broadcastAcknowledgments)
      .where(
        and(
          eq(broadcastAcknowledgments.organizationId, orgId),
          inArray(broadcastAcknowledgments.broadcastId, broadcastIds),
        ),
      );
  }
  /** Last N broadcasts for an org, newest first. */
  async listRecentBroadcasts(orgId: number, limit: number) {
    return this.db
      .select()
      .from(emergencyBroadcasts)
      .where(eq(emergencyBroadcasts.organizationId, orgId))
      .orderBy(desc(emergencyBroadcasts.createdAt), desc(emergencyBroadcasts.id))
      .limit(limit);
  }

  // ── message templates ─────────────────────────────────────────────────────
  /** Org-wide templates plus the caller's personal ones. */
  async listMessageTemplates(orgId: number, userId: number): Promise<MessageTemplate[]> {
    const rows = await this.db
      .select()
      .from(messageTemplates)
      .where(eq(messageTemplates.organizationId, orgId))
      .orderBy(asc(messageTemplates.title), asc(messageTemplates.id));
    return rows.filter((t) => t.ownerUserId == null || t.ownerUserId === userId);
  }
  async getMessageTemplate(orgId: number, id: number) {
    const [row] = await this.db
      .select()
      .from(messageTemplates)
      .where(
        and(eq(messageTemplates.organizationId, orgId), eq(messageTemplates.id, id)),
      );
    return row;
  }
  async createMessageTemplate(t: Omit<MessageTemplate, "id" | "createdAt">) {
    const [row] = await this.db.insert(messageTemplates).values(t).returning();
    return row!;
  }
  async updateMessageTemplate(
    orgId: number,
    id: number,
    patch: Partial<Pick<MessageTemplate, "title" | "body" | "priority">>,
  ) {
    const [row] = await this.db
      .update(messageTemplates)
      .set(patch)
      .where(
        and(eq(messageTemplates.organizationId, orgId), eq(messageTemplates.id, id)),
      )
      .returning();
    return row;
  }
  async deleteMessageTemplate(orgId: number, id: number) {
    await this.db
      .delete(messageTemplates)
      .where(
        and(eq(messageTemplates.organizationId, orgId), eq(messageTemplates.id, id)),
      );
  }

  // ── PerfectServe parity: per-user rows (all scoped by org AND user) ───────
  // Callers validate that every referenced id is in `orgId` before writing.

  /** The caller's directory favorites, oldest first. */
  async listFavorites(orgId: number, userId: number): Promise<DirectoryFavorite[]> {
    return this.db
      .select()
      .from(directoryFavorites)
      .where(and(eq(directoryFavorites.organizationId, orgId), eq(directoryFavorites.userId, userId)))
      .orderBy(asc(directoryFavorites.createdAt), asc(directoryFavorites.id));
  }
  /** Idempotent: returns true when a new row was written. */
  async addFavorite(orgId: number, userId: number, targetKind: FavoriteTargetKind, targetId: string): Promise<boolean> {
    const rows = await this.db
      .insert(directoryFavorites)
      .values({ organizationId: orgId, userId, targetKind, targetId })
      .onConflictDoNothing()
      .returning({ id: directoryFavorites.id });
    return rows.length > 0;
  }
  async removeFavorite(orgId: number, userId: number, targetKind: FavoriteTargetKind, targetId: string): Promise<boolean> {
    const rows = await this.db
      .delete(directoryFavorites)
      .where(
        and(
          eq(directoryFavorites.organizationId, orgId),
          eq(directoryFavorites.userId, userId),
          eq(directoryFavorites.targetKind, targetKind),
          eq(directoryFavorites.targetId, targetId),
        ),
      )
      .returning({ id: directoryFavorites.id });
    return rows.length > 0;
  }

  /** conversationId → the caller's Done row (when, and through which message) among `conversationIds`. */
  async doneStatesFor(
    orgId: number,
    userId: number,
    conversationIds: number[],
  ): Promise<Map<number, { doneAt: Date; throughMessageId: number | null }>> {
    const out = new Map<number, { doneAt: Date; throughMessageId: number | null }>();
    if (!conversationIds.length) return out;
    const rows = await this.db
      .select()
      .from(conversationDone)
      .where(
        and(
          eq(conversationDone.organizationId, orgId),
          eq(conversationDone.userId, userId),
          inArray(conversationDone.conversationId, conversationIds),
        ),
      );
    for (const r of rows) out.set(r.conversationId, { doneAt: r.doneAt, throughMessageId: r.throughMessageId });
    return out;
  }
  /** Mark done through `throughMessageId` (the thread's newest message now; null = none). */
  async setConversationDone(
    orgId: number,
    userId: number,
    conversationId: number,
    throughMessageId: number | null = null,
  ): Promise<Date> {
    const doneAt = new Date();
    const [row] = await this.db
      .insert(conversationDone)
      .values({ organizationId: orgId, userId, conversationId, doneAt, throughMessageId })
      .onConflictDoUpdate({
        target: [conversationDone.userId, conversationDone.conversationId],
        set: { doneAt, throughMessageId, organizationId: orgId },
      })
      .returning();
    return row!.doneAt;
  }
  async clearConversationDone(orgId: number, userId: number, conversationId: number): Promise<boolean> {
    const rows = await this.db
      .delete(conversationDone)
      .where(
        and(
          eq(conversationDone.organizationId, orgId),
          eq(conversationDone.userId, userId),
          eq(conversationDone.conversationId, conversationId),
        ),
      )
      .returning({ id: conversationDone.id });
    return rows.length > 0;
  }

  async getReminderPrefs(orgId: number, userId: number): Promise<UserReminderPrefs | undefined> {
    const [row] = await this.db
      .select()
      .from(userReminderPrefs)
      .where(and(eq(userReminderPrefs.organizationId, orgId), eq(userReminderPrefs.userId, userId)));
    return row;
  }
  async setReminderPrefs(
    orgId: number,
    userId: number,
    patch: { enabled: boolean; intervalMin: number },
  ): Promise<UserReminderPrefs> {
    const now = new Date();
    const [row] = await this.db
      .insert(userReminderPrefs)
      .values({ organizationId: orgId, userId, ...patch, updatedAt: now })
      .onConflictDoUpdate({ target: [userReminderPrefs.userId], set: { ...patch, organizationId: orgId, updatedAt: now } })
      .returning();
    return row!;
  }
  /** Every opted-in user of one org (the reminder sweep's per-org read). */
  async listReminderOptIns(orgId: number): Promise<UserReminderPrefs[]> {
    return this.db
      .select()
      .from(userReminderPrefs)
      .where(and(eq(userReminderPrefs.organizationId, orgId), eq(userReminderPrefs.enabled, true)));
  }
  async markReminded(orgId: number, userId: number, at: Date): Promise<void> {
    await this.db
      .update(userReminderPrefs)
      .set({ lastRemindedAt: at })
      .where(and(eq(userReminderPrefs.organizationId, orgId), eq(userReminderPrefs.userId, userId)));
  }

  /**
   * The creation time of the user's OLDEST unread live message created at or
   * before `notAfter` (the unread-reminder sweep's read), or null. With
   * `respectDone`, a thread the user marked Done counts for nothing while its
   * newest live message is still the one it was done through — the same rule
   * the conversation list applies; a newer message re-opens it and every
   * unread message in it counts again. Ids / times only.
   */
  async oldestUnreadFor(orgId: number, userId: number, notAfter: Date, respectDone: boolean): Promise<Date | null> {
    const doneClause = respectDone
      ? sql`AND NOT EXISTS (
          SELECT 1 FROM ${conversationDone} cd
          WHERE cd.organization_id = ${orgId} AND cd.user_id = ${userId}
            AND cd.conversation_id = ${messages.conversationId}
            AND cd.through_message_id IS NOT NULL
            AND cd.through_message_id >= (
              SELECT max(m2.id) FROM ${messages} m2
              WHERE m2.conversation_id = ${messages.conversationId} AND m2.deleted_at IS NULL))`
      : sql``;
    const [row] = await this.db
      .select({ oldest: sql<Date | string | null>`min(${messages.createdAt})` })
      .from(messageDeliveryStatus)
      .innerJoin(messages, eq(messages.id, messageDeliveryStatus.messageId))
      .where(
        sql`${messages.organizationId} = ${orgId}
          AND ${messageDeliveryStatus.userId} = ${userId}
          AND ${messageDeliveryStatus.readAt} IS NULL
          AND ${messages.deletedAt} IS NULL
          AND ${messages.senderId} <> ${userId}
          AND ${lte(messages.createdAt, notAfter)}
          ${doneClause}`,
      );
    const v = row?.oldest;
    return v == null ? null : new Date(v);
  }

  /**
   * End shift (module shift.handoff) — ONE transaction: the caller's pending
   * incoming requests are handed to the covering provider's rotation profile
   * (each released as `expired`, re-offered `pending` / `manual`, exactly the
   * shape a director's re-route of a pending request takes), the profile goes
   * off shift, the covering / DND / away-message preferences are written and
   * the one audit row is inserted. Accepted assignments are never touched.
   * Refusals discovered inside the transaction (already off shift; pending
   * requests but nobody to hand them to) roll everything back.
   */
  async endShift(input: {
    orgId: number;
    userId: number;
    hospitalistId: number;
    /** Written as the covering preference when a number; left alone otherwise. */
    coveringUserId?: number;
    /** The covering provider's rotation profile (required when requests are pending). */
    handOffToHospitalistId: number | null;
    timeoutMin: number;
    dnd?: boolean;
    awayMessage?: string;
    audit: (outcome: { handedOff: number; acceptedKept: number }) => AuditInput;
  }): Promise<
    | { ok: true; handedOff: Assignment[]; released: number[]; acceptedKept: number }
    | { ok: false; error: "not_on_shift" | "covering_required"; pendingCount: number }
  > {
    const { orgId, userId, hospitalistId } = input;
    class Refused extends Error {
      constructor(readonly error: "not_on_shift" | "covering_required", readonly pendingCount: number) {
        super(error);
      }
    }
    try {
      return await this.db.transaction(async (tx) => {
        const pending = await tx
          .select()
          .from(assignments)
          .where(and(eq(assignments.organizationId, orgId), eq(assignments.hospitalistId, hospitalistId), eq(assignments.status, "pending")));
        const [off] = await tx
          .update(hospitalists)
          .set({ working: false })
          .where(and(eq(hospitalists.organizationId, orgId), eq(hospitalists.id, hospitalistId), eq(hospitalists.working, true)))
          .returning({ id: hospitalists.id });
        if (!off) throw new Refused("not_on_shift", pending.length);
        const target = input.handOffToHospitalistId;
        if (pending.length && target == null) throw new Refused("covering_required", pending.length);
        const now = new Date();
        const handedOff: Assignment[] = [];
        for (const a of pending) {
          // Still pending? A unit member may have accepted it a moment ago.
          // Handed on, not timed out: never an "Unanswered" for the doctor.
          const moved = await tx.update(assignments).set({ status: "expired", resolvedAt: now, endReason: "handed_off", repushDueAt: null, smsDueAt: null })
            .where(and(eq(assignments.organizationId, orgId), eq(assignments.id, a.id), eq(assignments.status, "pending")))
            .returning({ id: assignments.id });
          if (!moved.length) continue;
          const [created] = await tx
            .insert(assignments)
            .values({
              organizationId: orgId,
              patientId: a.patientId,
              hospitalistId: target!,
              erDoctorId: a.erDoctorId,
              status: "pending",
              via: "manual",
              acceptedByUserId: null,
              expiresAt: new Date(now.getTime() + input.timeoutMin * 60_000),
            })
            .returning();
          handedOff.push(created!);
        }
        const [{ n: acceptedKept } = { n: 0 }] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(assignments)
          .where(and(eq(assignments.organizationId, orgId), eq(assignments.hospitalistId, hospitalistId), eq(assignments.status, "accepted")));
        const prefs: Array<[string, unknown]> = [];
        if (input.coveringUserId !== undefined) prefs.push(["coveringUserId", input.coveringUserId]);
        if (input.dnd !== undefined) prefs.push(["dnd", input.dnd]);
        if (input.awayMessage !== undefined) prefs.push(["awayMessage", input.awayMessage]);
        for (const [key, value] of prefs) {
          await tx
            .insert(userPreferences)
            .values({ organizationId: orgId, userId, key, value })
            .onConflictDoUpdate({ target: [userPreferences.userId, userPreferences.key], set: { value } });
        }
        const row = input.audit({ handedOff: handedOff.length, acceptedKept: Number(acceptedKept) });
        await tx.insert(auditLogs).values({ ...row, impersonatorUserId: row.impersonatorUserId ?? null });
        return { ok: true as const, handedOff, released: pending.map((a) => a.id), acceptedKept: Number(acceptedKept) };
      });
    } catch (err) {
      if (err instanceof Refused) return { ok: false, error: err.error, pendingCount: err.pendingCount };
      throw err;
    }
  }

  /** Start shift — the inverse, one transaction: on shift, DND off, one audit row. */
  async startShift(input: { orgId: number; userId: number; hospitalistId: number; audit: AuditInput }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [on] = await tx
        .update(hospitalists)
        .set({ working: true })
        .where(and(eq(hospitalists.organizationId, input.orgId), eq(hospitalists.id, input.hospitalistId), eq(hospitalists.working, false)))
        .returning({ id: hospitalists.id });
      if (!on) return false;
      await tx
        .insert(userPreferences)
        .values({ organizationId: input.orgId, userId: input.userId, key: "dnd", value: false })
        .onConflictDoUpdate({ target: [userPreferences.userId, userPreferences.key], set: { value: false } });
      await tx.insert(auditLogs).values({ ...input.audit, impersonatorUserId: input.audit.impersonatorUserId ?? null });
      return true;
    });
  }

  async getSoundPrefs(orgId: number, userId: number): Promise<UserSoundPrefs | undefined> {
    const [row] = await this.db
      .select()
      .from(userSoundPrefs)
      .where(and(eq(userSoundPrefs.organizationId, orgId), eq(userSoundPrefs.userId, userId)));
    return row;
  }
  async setSoundPrefs(
    orgId: number,
    userId: number,
    patch: Partial<Pick<UserSoundPrefs, "statSound" | "urgentSound" | "routineSound">>,
  ): Promise<UserSoundPrefs> {
    const now = new Date();
    const [row] = await this.db
      .insert(userSoundPrefs)
      .values({ organizationId: orgId, userId, ...patch, updatedAt: now })
      .onConflictDoUpdate({ target: [userSoundPrefs.userId], set: { ...patch, organizationId: orgId, updatedAt: now } })
      .returning();
    return row!;
  }

  async getUserPin(orgId: number, userId: number): Promise<UserPin | undefined> {
    const [row] = await this.db
      .select()
      .from(userPins)
      .where(and(eq(userPins.organizationId, orgId), eq(userPins.userId, userId)));
    return row;
  }
  /** Set / replace the PIN hash; a new PIN starts with no failures anywhere. */
  async setUserPin(orgId: number, userId: number, pinHash: string): Promise<UserPin> {
    const now = new Date();
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(userPins)
        .values({ organizationId: orgId, userId, pinHash, updatedAt: now })
        .onConflictDoUpdate({ target: [userPins.userId], set: { pinHash, organizationId: orgId, updatedAt: now } })
        .returning();
      await tx.delete(pinUnlockFailures).where(eq(pinUnlockFailures.userId, userId));
      return row!;
    });
  }
  /**
   * Spend one PIN attempt for this (user, session) BEFORE the hash is checked
   * — one atomic upsert, so parallel guesses cannot all see the same count.
   * Returns the attempt number (1-based) and whether the session is already
   * past the limit / disabled (then the hash must not be checked at all).
   * Rows a day old are pruned (a lock lives at most one idle window).
   */
  async reservePinAttempt(
    orgId: number,
    userId: number,
    sessionHash: string,
    limit: number,
  ): Promise<{ attempt: number; disabled: boolean }> {
    const now = new Date();
    await this.db
      .delete(pinUnlockFailures)
      .where(and(eq(pinUnlockFailures.userId, userId), lt(pinUnlockFailures.updatedAt, new Date(now.getTime() - 24 * 3600 * 1000))));
    const [row] = await this.db
      .insert(pinUnlockFailures)
      .values({ organizationId: orgId, userId, sessionHash, failedAttempts: 1, updatedAt: now })
      .onConflictDoUpdate({
        target: [pinUnlockFailures.userId, pinUnlockFailures.sessionHash],
        set: { failedAttempts: sql`${pinUnlockFailures.failedAttempts} + 1`, updatedAt: now },
      })
      .returning();
    return { attempt: row!.failedAttempts, disabled: row!.failedAttempts > limit || row!.disabledAt != null };
  }
  /** The session reached the failure limit: the PIN is off for it. */
  async markPinDisabled(orgId: number, userId: number, sessionHash: string): Promise<void> {
    await this.db
      .update(pinUnlockFailures)
      .set({ disabledAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(pinUnlockFailures.organizationId, orgId),
          eq(pinUnlockFailures.userId, userId),
          eq(pinUnlockFailures.sessionHash, sessionHash),
          isNull(pinUnlockFailures.disabledAt),
        ),
      );
  }
  /** Is the PIN disabled for this session (it hit the failure limit)? */
  async pinDisabledFor(orgId: number, userId: number, sessionHash: string): Promise<boolean> {
    const [row] = await this.db
      .select({ disabledAt: pinUnlockFailures.disabledAt })
      .from(pinUnlockFailures)
      .where(
        and(
          eq(pinUnlockFailures.organizationId, orgId),
          eq(pinUnlockFailures.userId, userId),
          eq(pinUnlockFailures.sessionHash, sessionHash),
        ),
      );
    return !!row?.disabledAt;
  }
  /** A correct PIN: this session's failure count starts again. */
  async clearPinFailures(orgId: number, userId: number, sessionHash: string): Promise<void> {
    await this.db
      .delete(pinUnlockFailures)
      .where(
        and(
          eq(pinUnlockFailures.organizationId, orgId),
          eq(pinUnlockFailures.userId, userId),
          eq(pinUnlockFailures.sessionHash, sessionHash),
          isNull(pinUnlockFailures.disabledAt),
        ),
      );
  }
  async deleteUserPin(orgId: number, userId: number): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx
        .delete(pinUnlockFailures)
        .where(and(eq(pinUnlockFailures.organizationId, orgId), eq(pinUnlockFailures.userId, userId)));
      const rows = await tx
        .delete(userPins)
        .where(and(eq(userPins.organizationId, orgId), eq(userPins.userId, userId)))
        .returning({ id: userPins.id });
      return rows.length > 0;
    });
  }

  // ── enterprise readiness ─────────────────────────────────────────────────────
  // ── background-job leases (E1 multi-instance safety) ────────────────────────
  /**
   * Claim the lease `name` for `leaseMs`. ONE atomic statement — the UPDATE
   * only matches while no unexpired lease exists (`lease_until <= NOW()`), so
   * of N instances racing for a tick exactly one wins, and a holder that died
   * mid-lease loses it the moment it lapses. A missing row is created
   * expired-in-the-past (ON CONFLICT DO NOTHING) and the claim retried once.
   */
  async claimJobLease(name: string, holder: string, leaseMs: number): Promise<boolean> {
    const secs = Math.max(0.001, leaseMs / 1000);
    const claim = async () =>
      (
        await this.db
          .update(jobLeases)
          .set({
            holder,
            leaseUntil: sql`NOW() + make_interval(secs => ${secs})`,
            updatedAt: sql`NOW()`,
          })
          .where(and(eq(jobLeases.name, name), sql`${jobLeases.leaseUntil} <= NOW()`))
          .returning({ name: jobLeases.name })
      ).length > 0;
    if (await claim()) return true;
    const inserted = await this.db
      .insert(jobLeases)
      .values({ name, holder, leaseUntil: sql`NOW() + make_interval(secs => ${secs})` })
      .onConflictDoNothing()
      .returning({ name: jobLeases.name });
    if (inserted.length > 0) return true;
    return claim();
  }
  /** Give back every lease `holder` holds (graceful shutdown): they lapse now. */
  async releaseJobLeases(holder: string): Promise<number> {
    const rows = await this.db
      .update(jobLeases)
      .set({ leaseUntil: sql`NOW()`, updatedAt: sql`NOW()` })
      .where(and(eq(jobLeases.holder, holder), sql`${jobLeases.leaseUntil} > NOW()`))
      .returning({ name: jobLeases.name });
    return rows.length;
  }
  async listJobLeases(): Promise<JobLease[]> {
    return this.db.select().from(jobLeases).orderBy(asc(jobLeases.name));
  }

  /* ── billing: seat snapshots (docs/BILLING.md) ───────────────────────────
   * One row per organization per CALENDAR DAY IN THE ORG'S OWN TIMEZONE. The
   * writer is idempotent on (organization_id, snapshot_date) so the hourly
   * sweep can run on every instance and re-run after a deactivation without
   * ever producing two rows for one day — an invoice line cites the date, so
   * a duplicate would make the count unanswerable.
   */
  async upsertSeatSnapshot(row: InsertSeatSnapshot): Promise<SeatSnapshot> {
    const updatedAt = new Date();
    const [saved] = await this.db
      .insert(seatSnapshots)
      .values({ ...row, updatedAt })
      .onConflictDoUpdate({
        target: [seatSnapshots.organizationId, seatSnapshots.snapshotDate],
        // A day is a SUSPENDED day only if the hospital was suspended at
        // every check that day: a suspended check never overwrites the count
        // of a check that found it in service.
        set: row.suspended
          ? {
              seatCount: sql`CASE WHEN ${seatSnapshots.suspended} THEN 0 ELSE ${seatSnapshots.seatCount} END`,
              timezone: row.timezone,
              updatedAt,
            }
          : {
              seatCount: row.seatCount,
              breakdown: row.breakdown,
              timezone: row.timezone,
              suspended: false,
              updatedAt,
            },
      })
      .returning();
    return saved!;
  }
  async getSeatSnapshot(orgId: number, day: string): Promise<SeatSnapshot | undefined> {
    const [row] = await this.db
      .select()
      .from(seatSnapshots)
      .where(and(eq(seatSnapshots.organizationId, orgId), eq(seatSnapshots.snapshotDate, day)));
    return row;
  }
  /** Newest day first. */
  async listSeatSnapshots(orgId: number, limit = 90): Promise<SeatSnapshot[]> {
    return this.db
      .select()
      .from(seatSnapshots)
      .where(eq(seatSnapshots.organizationId, orgId))
      .orderBy(desc(seatSnapshots.snapshotDate))
      .limit(limit);
  }
  /** Oldest day first, both bounds inclusive — what an invoice period cites. */
  async listSeatSnapshotsInRange(orgId: number, from: string, to: string): Promise<SeatSnapshot[]> {
    return this.db
      .select()
      .from(seatSnapshots)
      .where(
        and(
          eq(seatSnapshots.organizationId, orgId),
          gte(seatSnapshots.snapshotDate, from),
          lte(seatSnapshots.snapshotDate, to),
        ),
      )
      .orderBy(asc(seatSnapshots.snapshotDate));
  }
  async latestSeatSnapshot(orgId: number): Promise<SeatSnapshot | undefined> {
    const [row] = await this.listSeatSnapshots(orgId, 1);
    return row;
  }

  /* ── website order requests (platform-wide, operator-managed) ────────── */
  async createPurchaseRequest(row: InsertPurchaseRequest): Promise<PurchaseRequest> {
    const [saved] = await this.db.insert(purchaseRequests).values(row).returning();
    return saved!;
  }
  async listPurchaseRequests(): Promise<PurchaseRequest[]> {
    return this.db.select().from(purchaseRequests).orderBy(desc(purchaseRequests.createdAt), desc(purchaseRequests.id));
  }
  async getPurchaseRequest(id: number): Promise<PurchaseRequest | undefined> {
    const [row] = await this.db.select().from(purchaseRequests).where(eq(purchaseRequests.id, id));
    return row;
  }
  async setPurchaseRequestStatus(
    id: number,
    status: string,
    convertedOrgId?: number,
  ): Promise<PurchaseRequest | undefined> {
    const [saved] = await this.db
      .update(purchaseRequests)
      .set({ status, updatedAt: new Date(), ...(convertedOrgId != null ? { convertedOrgId } : {}) })
      .where(eq(purchaseRequests.id, id))
      .returning();
    return saved;
  }

  /* ── billing: plans (platform-wide, operator-managed) ──────────────────── */
  async listBillingPlans(includeArchived = false): Promise<BillingPlan[]> {
    const rows = await this.db.select().from(billingPlans).orderBy(asc(billingPlans.code));
    return includeArchived ? rows : rows.filter((p) => !p.archivedAt);
  }
  async getBillingPlan(id: number): Promise<BillingPlan | undefined> {
    const [row] = await this.db.select().from(billingPlans).where(eq(billingPlans.id, id));
    return row;
  }
  async getBillingPlanByCode(code: string): Promise<BillingPlan | undefined> {
    const [row] = await this.db.select().from(billingPlans).where(eq(billingPlans.code, code));
    return row;
  }
  async createBillingPlan(row: InsertBillingPlan): Promise<BillingPlan> {
    const [saved] = await this.db.insert(billingPlans).values(row).returning();
    return saved!;
  }
  async updateBillingPlan(id: number, patch: Partial<InsertBillingPlan>): Promise<BillingPlan | undefined> {
    const [saved] = await this.db
      .update(billingPlans)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(billingPlans.id, id))
      .returning();
    return saved;
  }
  /** Contracts that point at a plan (so a plan in use is never deleted). */
  async countContractsOnPlan(planId: number): Promise<number> {
    const rows = await this.db
      .select({ id: orgContracts.id })
      .from(orgContracts)
      .where(eq(orgContracts.planId, planId));
    return rows.length;
  }

  /* ── billing: one contract per organization ────────────────────────────── */
  async getOrgContract(orgId: number): Promise<OrgContract | undefined> {
    const [row] = await this.db.select().from(orgContracts).where(eq(orgContracts.organizationId, orgId));
    return row;
  }
  async listOrgContracts(): Promise<OrgContract[]> {
    return this.db.select().from(orgContracts).orderBy(asc(orgContracts.organizationId));
  }
  /** Create or replace the organization's one contract. */
  async upsertOrgContract(row: InsertOrgContract): Promise<OrgContract> {
    const updatedAt = new Date();
    const [saved] = await this.db
      .insert(orgContracts)
      .values({ ...row, updatedAt })
      .onConflictDoUpdate({
        target: [orgContracts.organizationId],
        set: {
          planId: row.planId,
          term: row.term,
          startDate: row.startDate,
          endDate: row.endDate ?? null,
          committedSeats: row.committedSeats,
          priceOverrideCents: row.priceOverrideCents ?? null,
          rolePriceOverrides: row.rolePriceOverrides ?? null,
          trialFree: row.trialFree ?? false,
          trialPriceCents: row.trialPriceCents ?? null,
          discountBps: row.discountBps ?? 0,
          taxRateBps: row.taxRateBps ?? 0,
          poNumber: row.poNumber ?? null,
          billingContactName: row.billingContactName ?? null,
          billingContactEmail: row.billingContactEmail ?? null,
          status: row.status,
          pastDueAt: row.pastDueAt ?? null,
          stripeCustomerId: row.stripeCustomerId ?? null,
          stripeSendInvoiceEmail: row.stripeSendInvoiceEmail ?? false,
          daysUntilDue: row.daysUntilDue ?? 30,
          updatedAt,
        },
      })
      .returning();
    return saved!;
  }
  async updateOrgContract(orgId: number, patch: Partial<InsertOrgContract>): Promise<OrgContract | undefined> {
    const [saved] = await this.db
      .update(orgContracts)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(orgContracts.organizationId, orgId))
      .returning();
    return saved;
  }
  async deleteOrgContract(orgId: number): Promise<void> {
    await this.db.delete(orgContracts).where(eq(orgContracts.organizationId, orgId));
  }

  /* ── billing: invoices ─────────────────────────────────────────────────────
   * INVOICE NUMBERS ARE GAP-FREE AND NEVER REUSED. The number is allocated
   * from `billing_counters` INSIDE THE SAME TRANSACTION as the invoice row:
   * `UPDATE … SET value = value + 1 RETURNING value` takes a row lock, so two
   * concurrent generations serialise instead of racing, and a transaction that
   * rolls back gives its number back. Nothing outside this method allocates a
   * number.
   */
  async createInvoiceWithNumber(
    row: Omit<InsertBillingInvoice, "number">,
  ): Promise<BillingInvoice> {
    return this.db.transaction(async (tx) => {
      // Create the counter row on first use, then claim the next value. Both
      // statements are inside this transaction, so a rollback un-claims it.
      await tx.insert(billingCounters).values({ name: "invoice", value: 0 }).onConflictDoNothing();
      const [counter] = await tx
        .update(billingCounters)
        .set({ value: sql`${billingCounters.value} + 1` })
        .where(eq(billingCounters.name, "invoice"))
        .returning({ value: billingCounters.value });
      // Holding the counter's row lock, look again for an invoice that already
      // covers any day of this period. Two requests for the same period (a
      // double click, a retry, two servers) pass the route's own check
      // together; only one gets past this one. The loser's number is given
      // back with the rollback.
      const clash = await tx
        .select({ id: billingInvoices.id })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, row.organizationId),
            ne(billingInvoices.status, "void"),
            lte(billingInvoices.periodStart, row.periodEnd),
            gte(billingInvoices.periodEnd, row.periodStart),
          ),
        )
        .limit(1);
      if (clash.length) throw new InvoicePeriodTakenError(clash[0]!.id);
      const number = "DT-" + String(counter!.value).padStart(6, "0");
      const [created] = await tx.insert(billingInvoices).values({ ...row, number }).returning();
      return created!;
    });
  }
  async getInvoice(id: number): Promise<BillingInvoice | undefined> {
    const [row] = await this.db.select().from(billingInvoices).where(eq(billingInvoices.id, id));
    return row;
  }
  /** Scoped read: another tenant's invoice is simply not found. */
  async getOrgInvoice(orgId: number, id: number): Promise<BillingInvoice | undefined> {
    const [row] = await this.db
      .select()
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, orgId), eq(billingInvoices.id, id)));
    return row;
  }
  async listOrgInvoices(orgId: number, limit = 100): Promise<BillingInvoice[]> {
    return this.db
      .select()
      .from(billingInvoices)
      .where(eq(billingInvoices.organizationId, orgId))
      .orderBy(desc(billingInvoices.id))
      .limit(limit);
  }
  async listAllInvoices(limit = 500): Promise<BillingInvoice[]> {
    return this.db.select().from(billingInvoices).orderBy(desc(billingInvoices.id)).limit(limit);
  }
  async updateInvoice(id: number, patch: Partial<InsertBillingInvoice>): Promise<BillingInvoice | undefined> {
    const [saved] = await this.db
      .update(billingInvoices)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(billingInvoices.id, id))
      .returning();
    return saved;
  }
  /**
   * ATOMIC status change: the row is updated only while its status is still
   * one of `from`, in one statement (UPDATE … WHERE id = $1 AND status IN …).
   * Undefined means someone else changed it first — the caller answers 409.
   * Two operators, or an operator and a Stripe webhook, can never both win.
   */
  async transitionInvoice(
    id: number,
    from: readonly BillingInvoice["status"][],
    patch: Partial<InsertBillingInvoice>,
  ): Promise<BillingInvoice | undefined> {
    const [saved] = await this.db
      .update(billingInvoices)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(billingInvoices.id, id), inArray(billingInvoices.status, [...from])))
      .returning();
    return saved;
  }

  /**
   * Record money RECEIVED against an issued invoice, in one transaction with
   * the invoice row locked (SELECT … FOR UPDATE), so two payments — or a
   * payment and a void — are applied one after the other, never interleaved.
   * The amount defaults to the balance; less is a partial payment and the
   * invoice stays issued; reaching the total makes it paid.
   */
  async recordInvoicePayment(args: {
    invoiceId: number;
    amountCents?: number;
    receivedOn: string;
    reference: string | null;
    source: "operator" | "stripe";
    recordedBy: number | null;
  }): Promise<{ invoice: BillingInvoice; payment: BillingPayment; previousStatus: string }> {
    return this.db.transaction(async (tx) => {
      const [inv] = await tx.select().from(billingInvoices).where(eq(billingInvoices.id, args.invoiceId)).for("update");
      if (!inv) throw new InvoiceMoneyError("not_found");
      if (inv.status === "void") throw new InvoiceMoneyError("is_void");
      if (inv.status === "draft") throw new InvoiceMoneyError("not_issued");
      const balance = inv.totalCents - inv.paidCents;
      if (inv.status === "paid" || balance <= 0) throw new InvoiceMoneyError("already_paid");
      const amount = args.amountCents ?? balance;
      if (amount > balance) throw new InvoiceMoneyError("more_than_balance", { balanceCents: balance });
      const [payment] = await tx
        .insert(billingPayments)
        .values({
          organizationId: inv.organizationId,
          invoiceId: inv.id,
          kind: "payment",
          amountCents: amount,
          currency: inv.currency,
          receivedOn: args.receivedOn,
          reference: args.reference,
          source: args.source,
          recordedBy: args.recordedBy,
        })
        .returning();
      const paidCents = inv.paidCents + amount;
      const full = paidCents >= inv.totalCents;
      const [saved] = await tx
        .update(billingInvoices)
        .set({
          paidCents,
          updatedAt: new Date(),
          ...(full
            ? {
                status: "paid" as const,
                paidAt: new Date(),
                paidSource: args.source,
                paidByUserId: args.source === "operator" ? args.recordedBy : null,
                paidReference: args.reference,
              }
            : {}),
        })
        .where(eq(billingInvoices.id, inv.id))
        .returning();
      return { invoice: saved!, payment: payment!, previousStatus: inv.status };
    });
  }

  /**
   * REVERSE a payment recorded by mistake. The row stays (who, when, why);
   * it stops counting, and a paid invoice whose payments no longer reach its
   * total goes back to issued.
   */
  async reverseInvoicePayment(args: {
    invoiceId: number;
    paymentId: number;
    reversedBy: number;
    reason: string;
  }): Promise<{ invoice: BillingInvoice; payment: BillingPayment; previousStatus: string }> {
    return this.db.transaction(async (tx) => {
      const [inv] = await tx.select().from(billingInvoices).where(eq(billingInvoices.id, args.invoiceId)).for("update");
      if (!inv) throw new InvoiceMoneyError("not_found");
      const [p] = await tx
        .select()
        .from(billingPayments)
        .where(and(eq(billingPayments.id, args.paymentId), eq(billingPayments.invoiceId, inv.id)));
      if (!p) throw new InvoiceMoneyError("payment_not_found");
      if (p.reversedAt) throw new InvoiceMoneyError("already_reversed");
      const [payment] = await tx
        .update(billingPayments)
        .set({ reversedAt: new Date(), reversedBy: args.reversedBy, reversalReason: args.reason })
        .where(eq(billingPayments.id, p.id))
        .returning();
      let patch: Partial<InsertBillingInvoice> = {};
      if (p.kind === "payment") {
        const paidCents = Math.max(0, inv.paidCents - p.amountCents);
        patch =
          inv.status === "paid" && paidCents < inv.totalCents
            ? { paidCents, status: "issued", paidAt: null, paidSource: null, paidByUserId: null, paidReference: null }
            : { paidCents };
      } else {
        patch = { refundedCents: Math.max(0, inv.refundedCents - p.amountCents) };
      }
      const [saved] = await tx
        .update(billingInvoices)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(billingInvoices.id, inv.id))
        .returning();
      return { invoice: saved!, payment: payment!, previousStatus: inv.status };
    });
  }

  /**
   * A REFUND paid back, or a CREDIT NOTE issued, against money already
   * received. Never more than what was received and not yet refunded. The
   * invoice's status does not change: it was paid; this records what was
   * given back.
   */
  async recordInvoiceRefund(args: {
    invoiceId: number;
    kind: "refund" | "credit_note";
    amountCents: number;
    on: string;
    reference: string | null;
    note: string;
    recordedBy: number;
  }): Promise<{ invoice: BillingInvoice; payment: BillingPayment }> {
    return this.db.transaction(async (tx) => {
      const [inv] = await tx.select().from(billingInvoices).where(eq(billingInvoices.id, args.invoiceId)).for("update");
      if (!inv) throw new InvoiceMoneyError("not_found");
      if (inv.paidCents <= 0) throw new InvoiceMoneyError("not_paid");
      const room = inv.paidCents - inv.refundedCents;
      if (args.amountCents > room) throw new InvoiceMoneyError("more_than_paid", { availableCents: room });
      const [payment] = await tx
        .insert(billingPayments)
        .values({
          organizationId: inv.organizationId,
          invoiceId: inv.id,
          kind: args.kind,
          amountCents: args.amountCents,
          currency: inv.currency,
          receivedOn: args.on,
          reference: args.reference,
          note: args.note,
          source: "operator",
          recordedBy: args.recordedBy,
        })
        .returning();
      const [saved] = await tx
        .update(billingInvoices)
        .set({ refundedCents: inv.refundedCents + args.amountCents, updatedAt: new Date() })
        .where(eq(billingInvoices.id, inv.id))
        .returning();
      return { invoice: saved!, payment: payment! };
    });
  }

  async listInvoicePayments(invoiceIds: readonly number[]): Promise<BillingPayment[]> {
    if (invoiceIds.length === 0) return [];
    return this.db
      .select()
      .from(billingPayments)
      .where(inArray(billingPayments.invoiceId, [...invoiceIds]))
      .orderBy(asc(billingPayments.id));
  }
  /** Every money movement whose day falls in [from, to] — the accountant's export. */
  async listPaymentsBetween(from: string, to: string): Promise<BillingPayment[]> {
    return this.db
      .select()
      .from(billingPayments)
      .where(and(gte(billingPayments.receivedOn, from), lte(billingPayments.receivedOn, to)))
      .orderBy(asc(billingPayments.receivedOn), asc(billingPayments.id));
  }
  async listAllRetainedInvoices(limit = 2000): Promise<RetainedInvoice[]> {
    return this.db.select().from(retainedInvoices).orderBy(desc(retainedInvoices.id)).limit(limit);
  }

  async getInvoiceByStripeId(stripeInvoiceId: string): Promise<BillingInvoice | undefined> {
    const [row] = await this.db
      .select()
      .from(billingInvoices)
      .where(eq(billingInvoices.stripeInvoiceId, stripeInvoiceId));
    return row;
  }

  /* ── billing: events + idempotency ─────────────────────────────────────────
   * A Stripe delivery is CLAIMED here before it is applied. The unique index
   * on stripe_event_id is the whole mechanism: ON CONFLICT DO NOTHING returns
   * no row for an event we have already seen, so the caller answers 200
   * without applying it a second time.
   */
  /** Undo recordStripeEvent when the work behind it failed, so Stripe's retry is processed. */
  async releaseStripeEvent(stripeEventId: string) {
    await this.db.delete(billingEvents).where(eq(billingEvents.stripeEventId, stripeEventId));
  }
  async recordStripeEvent(row: {
    organizationId: number | null;
    invoiceId: number | null;
    stripeEventId: string;
    type: string;
    detail?: Record<string, unknown>;
  }): Promise<boolean> {
    const inserted = await this.db
      .insert(billingEvents)
      .values({
        organizationId: row.organizationId,
        invoiceId: row.invoiceId,
        stripeEventId: row.stripeEventId,
        type: row.type,
        detail: row.detail ?? {},
      })
      .onConflictDoNothing({ target: billingEvents.stripeEventId })
      .returning({ id: billingEvents.id });
    return inserted.length > 0;
  }
  /** Append one status transition (ours or Stripe's). Never deduplicated. */
  async recordBillingTransition(row: {
    organizationId: number | null;
    invoiceId: number | null;
    stripeEventId: string | null;
    type: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    actorUserId?: number | null;
    detail?: Record<string, unknown>;
  }): Promise<BillingEvent> {
    const [saved] = await this.db
      .insert(billingEvents)
      .values({
        organizationId: row.organizationId,
        invoiceId: row.invoiceId,
        stripeEventId: row.stripeEventId,
        type: row.type,
        fromStatus: row.fromStatus ?? null,
        toStatus: row.toStatus ?? null,
        actorUserId: row.actorUserId ?? null,
        detail: row.detail ?? {},
      })
      .returning();
    return saved!;
  }
  async listBillingEvents(orgId: number, limit = 100): Promise<BillingEvent[]> {
    return this.db
      .select()
      .from(billingEvents)
      .where(eq(billingEvents.organizationId, orgId))
      .orderBy(desc(billingEvents.id))
      .limit(limit);
  }
  async getBillingEventByStripeId(stripeEventId: string): Promise<BillingEvent | undefined> {
    const [row] = await this.db
      .select()
      .from(billingEvents)
      .where(eq(billingEvents.stripeEventId, stripeEventId));
    return row;
  }

  /** The platform's archive of a deleted tenant's invoices. */
  async listRetainedInvoices(orgId: number): Promise<RetainedInvoice[]> {
    return this.db
      .select()
      .from(retainedInvoices)
      .where(eq(retainedInvoices.organizationId, orgId))
      .orderBy(asc(retainedInvoices.number));
  }

  /** The contract that owns a Stripe Customer (the webhook's only way in). */
  async getOrgContractByStripeCustomer(customerId: string): Promise<OrgContract | undefined> {
    const [row] = await this.db
      .select()
      .from(orgContracts)
      .where(eq(orgContracts.stripeCustomerId, customerId));
    return row;
  }

  // ── per-org SSO connection (ciphertext + non-secret fields only) ────────────
  async getSsoConnection(orgId: number) {
    const [row] = await this.db.select().from(ssoConnections).where(eq(ssoConnections.organizationId, orgId));
    return row;
  }
  async upsertSsoConnection(row: Omit<SsoConnection, "id" | "createdAt" | "updatedAt">) {
    const updatedAt = new Date();
    const [saved] = await this.db
      .insert(ssoConnections)
      .values({ ...row, updatedAt })
      .onConflictDoUpdate({
        target: [ssoConnections.organizationId],
        set: {
          issuer: row.issuer,
          clientId: row.clientId,
          ciphertext: row.ciphertext,
          iv: row.iv,
          authTag: row.authTag,
          keyVersion: row.keyVersion,
          roleMapping: row.roleMapping,
          ssoRequired: row.ssoRequired,
          enabled: row.enabled,
          updatedBy: row.updatedBy,
          updatedAt,
        },
      })
      .returning();
    return saved!;
  }
  async deleteSsoConnection(orgId: number) {
    const gone = await this.db
      .delete(ssoConnections)
      .where(eq(ssoConnections.organizationId, orgId))
      .returning({ id: ssoConnections.id });
    return gone.length > 0;
  }

  // ── per-org SCIM tokens (hash only) ─────────────────────────────────────────
  async createScimToken(row: Omit<ScimToken, "id" | "createdAt" | "lastUsedAt" | "revokedAt">) {
    const [saved] = await this.db.insert(scimTokens).values(row).returning();
    return saved!;
  }
  async listScimTokens(orgId: number) {
    return this.db.select().from(scimTokens).where(eq(scimTokens.organizationId, orgId)).orderBy(asc(scimTokens.id));
  }
  async getScimTokenByHash(tokenHash: string) {
    const [row] = await this.db.select().from(scimTokens).where(eq(scimTokens.tokenHash, tokenHash));
    return row;
  }
  async touchScimToken(orgId: number, id: number, at: Date) {
    await this.db
      .update(scimTokens)
      .set({ lastUsedAt: at })
      .where(and(eq(scimTokens.organizationId, orgId), eq(scimTokens.id, id)));
  }
  async revokeScimToken(orgId: number, id: number) {
    const rows = await this.db
      .update(scimTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(scimTokens.organizationId, orgId), eq(scimTokens.id, id), isNull(scimTokens.revokedAt)))
      .returning({ id: scimTokens.id });
    return rows.length > 0;
  }

  /* ── live cookie sessions of one user (E2 session policy) ──────────────────
   * Keyed by a SHA-256 of the express-session id. A row is LIVE while it has
   * no revoked_at and its last_seen_at is inside the org's idle window: once
   * the window has passed the session's cookie has expired in the store too,
   * so counting it would evict a session that is actually in use.
   */
  async upsertUserSession(row: { organizationId: number; userId: number; sidHash: string; userAgent?: string | null }) {
    const now = new Date();
    const ua = row.userAgent ?? null;
    const [saved] = await this.db
      .insert(userSessions)
      .values({ organizationId: row.organizationId, userId: row.userId, sidHash: row.sidHash, userAgent: ua, issuedAt: now, lastSeenAt: now })
      // Keep the first-seen User-Agent; only refresh it when the row never had
      // one (a session first seen before this column existed, now re-seen).
      .onConflictDoUpdate({
        target: [userSessions.sidHash],
        set: ua ? { lastSeenAt: now, userAgent: sql`COALESCE(${userSessions.userAgent}, ${ua})` } : { lastSeenAt: now },
      })
      .returning();
    return saved!;
  }
  /** A person's live (not-revoked) sessions, most-recently-seen first — the "My devices" list. */
  async listUserSessionsForDisplay(userId: number) {
    return this.db
      .select()
      .from(userSessions)
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)))
      .orderBy(desc(userSessions.lastSeenAt), desc(userSessions.id));
  }
  async getUserSession(sidHash: string) {
    const [row] = await this.db.select().from(userSessions).where(eq(userSessions.sidHash, sidHash));
    return row;
  }
  async touchUserSession(sidHash: string) {
    await this.db.update(userSessions).set({ lastSeenAt: new Date() }).where(eq(userSessions.sidHash, sidHash));
  }
  /** Live sessions of a user, OLDEST FIRST (the eviction order). */
  async listLiveUserSessions(userId: number, seenSince: Date) {
    return this.db
      .select()
      .from(userSessions)
      .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt), gte(userSessions.lastSeenAt, seenSince)))
      .orderBy(asc(userSessions.issuedAt), asc(userSessions.id));
  }
  async revokeUserSessionById(id: number, reason: string) {
    const rows = await this.db
      .update(userSessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(eq(userSessions.id, id), isNull(userSessions.revokedAt)))
      .returning({ id: userSessions.id, sidHash: userSessions.sidHash });
    return rows[0];
  }
  /** Mark every live session of a user revoked; returns how many. */
  async revokeUserSessions(userId: number, reason: string, exceptSidHash?: string) {
    const where = [eq(userSessions.userId, userId), isNull(userSessions.revokedAt)];
    if (exceptSidHash) where.push(ne(userSessions.sidHash, exceptSidHash));
    const rows = await this.db
      .update(userSessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(...where))
      .returning({ id: userSessions.id });
    return rows.length;
  }
  /** Opportunistic cleanup: rows no cookie can belong to any more. */
  async pruneUserSessions(before: Date) {
    await this.db.delete(userSessions).where(lt(userSessions.lastSeenAt, before));
  }
  /** "Sign out everywhere": every session issued before `at` stops resolving. */
  async setUserSessionsRevokedAt(userId: number, at: Date) {
    await this.db.update(users).set({ sessionsRevokedAt: at }).where(eq(users.id, userId));
  }

  // ── per-org session policy ──────────────────────────────────────────────────
  async getOrgSessionPolicy(orgId: number) {
    const [row] = await this.db.select().from(orgSessionPolicy).where(eq(orgSessionPolicy.organizationId, orgId));
    return row;
  }
  async upsertOrgSessionPolicy(row: Omit<OrgSessionPolicy, "id" | "updatedAt">) {
    const updatedAt = new Date();
    const [saved] = await this.db
      .insert(orgSessionPolicy)
      .values({ ...row, updatedAt })
      .onConflictDoUpdate({
        target: [orgSessionPolicy.organizationId],
        set: {
          idleMinutes: row.idleMinutes,
          maxConcurrent: row.maxConcurrent,
          absoluteHours: row.absoluteHours,
          updatedBy: row.updatedBy,
          updatedAt,
        },
      })
      .returning();
    return saved!;
  }
  async deleteOrgSessionPolicy(orgId: number) {
    const gone = await this.db
      .delete(orgSessionPolicy)
      .where(eq(orgSessionPolicy.organizationId, orgId))
      .returning({ id: orgSessionPolicy.id });
    return gone.length > 0;
  }

  // ── per-user display preset ─────────────────────────────────────────────────
  async getThemePrefs(orgId: number, userId: number) {
    const [row] = await this.db
      .select()
      .from(userThemePrefs)
      .where(and(eq(userThemePrefs.organizationId, orgId), eq(userThemePrefs.userId, userId)));
    return row;
  }
  async setThemePrefs(
    orgId: number,
    userId: number,
    patch: Partial<Pick<UserThemePrefs, "preset" | "textSize" | "followDevice">>,
  ) {
    const set = { ...patch, updatedAt: new Date() };
    const [saved] = await this.db
      .insert(userThemePrefs)
      .values({ organizationId: orgId, userId, ...set })
      .onConflictDoUpdate({ target: [userThemePrefs.userId], set })
      .returning();
    return saved!;
  }

  // ── shared rate-limit counters (E1) ─────────────────────────────────────────
  /**
   * Count one hit for `key` in a window of `windowMs`: ONE upsert that starts
   * a fresh window when the stored one has lapsed, so N instances share one
   * budget with no read-modify-write race.
   */
  async incrementRateLimitHit(key: string, windowMs: number): Promise<{ count: number; windowStart: Date }> {
    const secs = Math.max(0.001, windowMs / 1000);
    const lapsed = sql`${rateLimitHits.windowStart} + make_interval(secs => ${secs}) <= NOW()`;
    const [row] = await this.db
      .insert(rateLimitHits)
      .values({ key, windowStart: sql`NOW()`, count: 1 })
      .onConflictDoUpdate({
        target: [rateLimitHits.key],
        set: {
          count: sql`CASE WHEN ${lapsed} THEN 1 ELSE ${rateLimitHits.count} + 1 END`,
          windowStart: sql`CASE WHEN ${lapsed} THEN NOW() ELSE ${rateLimitHits.windowStart} END`,
        },
      })
      .returning({ count: rateLimitHits.count, windowStart: rateLimitHits.windowStart });
    return { count: row!.count, windowStart: toDate(row!.windowStart) ?? new Date() };
  }
  async decrementRateLimitHit(key: string): Promise<void> {
    await this.db
      .update(rateLimitHits)
      .set({ count: sql`GREATEST(${rateLimitHits.count} - 1, 0)` })
      .where(eq(rateLimitHits.key, key));
  }
  async resetRateLimitKey(key: string): Promise<void> {
    await this.db.delete(rateLimitHits).where(eq(rateLimitHits.key, key));
  }
  async resetRateLimitPrefix(prefix: string): Promise<void> {
    await this.db.delete(rateLimitHits).where(like(rateLimitHits.key, prefix.replace(/[%_\\]/g, "\\$&") + "%"));
  }
  async pruneRateLimitHits(olderThanMs: number): Promise<number> {
    const secs = Math.max(0.001, olderThanMs / 1000);
    const rows = await this.db
      .delete(rateLimitHits)
      .where(sql`${rateLimitHits.windowStart} + make_interval(secs => ${secs}) <= NOW()`)
      .returning({ key: rateLimitHits.key });
    return rows.length;
  }
}

/** Default singleton bound to the process database. Tests construct their own. */
let _storage: DatabaseStorage | null = null;
export function storage(): DatabaseStorage {
  if (!_storage) _storage = new DatabaseStorage();
  return _storage;
}
export function setStorage(s: DatabaseStorage) {
  _storage = s;
}
