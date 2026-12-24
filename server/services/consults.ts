import type { PatientConsult, User } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { catalogOf, CONSULT_KEY, type ConsultService } from "../routes/consult-services.js";
import type { DatabaseStorage } from "../storage.js";
import { isDnd, resolveCovering } from "./escalation.js";
import { notificationDeps } from "./notifications.js";

/**
 * The consult lifecycle. Everything that decides WHO a consult goes to, who is
 * told what, and what happens when nobody answers lives here, on the server:
 *
 *   request   → the server resolves the service's on-call consultant at send
 *               time (or takes the physician the requester chose), redirects
 *               to a named cover when that person is off shift / on DND, and
 *               records for every row whether anybody was actually alerted.
 *   answer    → acknowledged ("will call / see"), accepted or declined — by
 *               the addressed consultant only. The requester is told each time.
 *   chase     → an alerted consult nobody answers is re-alerted to the
 *               consultant after `consultRealertMin`, and after
 *               `consultEscalateMin` the requester and the directors are told
 *               and the service's backup (if it has one) is sent the request.
 *   release   → a consultant whose account is deactivated keeps no open
 *               requests: they become "not alerted" and the requesters are told.
 *
 * No PHI leaves in a push, a realtime frame, a log line or an audit detail:
 * ids, states and urgency only. The free-text reason is read through the API.
 */

type Storage = DatabaseStorage;
type Actor = Pick<User, "id" | "organizationId" | "role">;

export const CONSULT_REALERT_DEFAULT_MIN = 5;
export const CONSULT_ESCALATE_DEFAULT_MIN = 10;
export const CONSULT_REALERT_KEY = "consultRealertMin";
export const CONSULT_ESCALATE_KEY = "consultEscalateMin";

/** Still in play: blocks a duplicate request to the same person. */
const LIVE: PatientConsult["status"][] = ["requested", "acknowledged", "accepted", "active"];
/** Awaiting the consultant's answer. */
const OPEN: PatientConsult["status"][] = ["requested", "acknowledged"];
const BOARD_ROLES = ["hospitalist", "er_doctor", "er_director", "director", "staff"];

const lc = (v: string | null | undefined) => (v || "").trim().toLowerCase();

/** The org's unanswered-consult timings (minutes), with the defaults. */
export async function consultTimings(storage: Storage, orgId: number): Promise<{ realertMin: number; escalateMin: number }> {
  const [r, e] = await Promise.all([
    storage.getOrgSetting(orgId, CONSULT_REALERT_KEY),
    storage.getOrgSetting(orgId, CONSULT_ESCALATE_KEY),
  ]);
  const realertMin = typeof r === "number" && r >= 1 ? r : CONSULT_REALERT_DEFAULT_MIN;
  const escalateMin = typeof e === "number" && e >= 1 ? e : CONSULT_ESCALATE_DEFAULT_MIN;
  return { realertMin, escalateMin: Math.max(escalateMin, realertMin) };
}

function activeUsers(users: User[]): User[] {
  return users.filter((u) => !u.disabledAt);
}

/**
 * Consult changes are shown on the patient board, so the refresh frame goes
 * to the people who can open it (and anyone named in `also`) — not to every
 * socket in the organization. Content-free: the patient id only.
 */
export async function announceConsultChange(storage: Storage, orgId: number, patientId: number, also: number[] = []) {
  try {
    const viewers = activeUsers(await storage.listUsers(orgId)).filter((u) => BOARD_ROLES.includes(u.role)).map((u) => u.id);
    const ids = [...new Set([...viewers, ...also])];
    if (ids.length) notificationDeps().ws.sendToUsers(ids, { type: "CONSULT_UPDATED", patientId });
  } catch (err) {
    console.error("[consult] refresh frame failed", (err as Error).message);
  }
}

/** The catalog or who is on call changed: every open screen re-reads it. */
export function announceCatalogChange(orgId: number, version?: number) {
  try {
    notificationDeps().ws.broadcast(orgId, { type: "CONSULT_SERVICES_UPDATED", ...(version !== undefined ? { version } : {}) });
  } catch (err) {
    console.error("[consult] catalog frame failed", (err as Error).message);
  }
}

function tell(userIds: Array<number | null | undefined>, frame: Record<string, unknown>, pushTitle?: string) {
  const ids = [...new Set(userIds.filter((id): id is number => typeof id === "number"))];
  if (!ids.length) return;
  const { ws, push } = notificationDeps();
  try {
    ws.sendToUsers(ids, frame);
  } catch (err) {
    console.error("[consult] ws alert failed", (err as Error).message);
  }
  if (pushTitle) for (const id of ids) void push.send(id, { title: pushTitle }).catch(() => {});
}

// ── who is on call ───────────────────────────────────────────────────────────

export type HolderState = "covered" | "no_on_call" | "no_account" | "inactive";
export interface Holder {
  state: HolderState;
  /** The name the catalog lists (kept even when nobody can be alerted). */
  name: string | null;
  /** The listed person's account, when it is an active one. */
  userId: number | null;
}

/**
 * Resolve one catalog entry (on-call or backup) against the org's CURRENT
 * accounts: an explicit userId, else the display name. A deactivated or
 * unknown account covers nobody.
 */
export function holderOf(entry: { name?: unknown; userId?: unknown } | null | undefined, users: User[]): Holder {
  const name = entry && typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null;
  if (!entry || !name) return { state: "no_on_call", name: null, userId: null };
  let u: User | undefined;
  if (typeof entry.userId === "number") u = users.find((x) => x.id === entry.userId);
  else u = users.find((x) => lc(x.displayName) === lc(name));
  if (!u) return { state: "no_account", name, userId: null };
  if (u.disabledAt) return { state: "inactive", name, userId: null };
  return { state: "covered", name: u.displayName, userId: u.id };
}

/**
 * Where a request for `userId` really goes: to their named cover when they
 * are off shift (a provider not marked working) or on Do Not Disturb and the
 * cover is an active account; otherwise to them.
 */
/**
 * The consult services where this person is the on-call or the backup
 * (finding 51): removing their access leaves the first kind with nobody to
 * alert. Names and ids of services only.
 */
export async function onCallPinsFor(storage: Storage, orgId: number, user: User): Promise<Array<{ id: string; name: string; as: "on_call" | "backup" }>> {
  const list = catalogOf(await storage.getOrgSetting(orgId, CONSULT_KEY));
  if (!list.length) return [];
  const users = await storage.listUsers(orgId);
  // Matched as the live screens match it (holderOf), with this person counted active.
  const asActive = users.map((u) => (u.id === user.id ? { ...u, disabledAt: null } : u));
  const out: Array<{ id: string; name: string; as: "on_call" | "backup" }> = [];
  for (const svc of list) {
    if (holderOf(svc.onCall as never, asActive).userId === user.id) out.push({ id: svc.id, name: svc.name, as: "on_call" });
    else if (svc.backup && holderOf(svc.backup as never, asActive).userId === user.id) out.push({ id: svc.id, name: svc.name, as: "backup" });
  }
  return out;
}

export async function deliveryFor(storage: Storage, orgId: number, userId: number, requesterId: number | null): Promise<{ userId: number; coverForUserId: number | null }> {
  const prof = await storage.getHospitalistByUser(orgId, userId);
  // A provider on approved time-off (window contains today) is away for on-call
  // delivery too, so a consult routes to their cover (schedule self-service).
  const onTimeOff = (await storage.activeTimeOffUserIds(orgId, new Date().toISOString().slice(0, 10))).has(userId);
  const away = (prof && !prof.working) || onTimeOff || (await isDnd(storage, userId));
  if (away) {
    const cover = await resolveCovering(storage, orgId, userId);
    if (cover != null && cover !== requesterId) return { userId: cover, coverForUserId: userId };
  }
  return { userId, coverForUserId: null };
}

export interface LiveService extends ConsultService {
  live: {
    state: HolderState;
    name: string | null;
    userId: number | null;
    /** Who a request sent now would alert (the cover when the on-call is away). */
    alert: { userId: number; name: string; coveringFor: string | null } | null;
    backup: { name: string | null; userId: number | null; state: HolderState } | null;
  };
}

/** The catalog with who is REALLY on call right now, decided by the server. */
export async function liveCatalog(storage: Storage, orgId: number, raw?: unknown): Promise<LiveService[]> {
  const list = catalogOf(raw === undefined ? await storage.getOrgSetting(orgId, CONSULT_KEY) : raw);
  if (!list.length) return [];
  const users = await storage.listUsers(orgId);
  const byId = new Map(users.map((u) => [u.id, u]));
  const out: LiveService[] = [];
  for (const svc of list) {
    const h = holderOf(svc.onCall as never, users);
    let alert: LiveService["live"]["alert"] = null;
    if (h.userId != null) {
      const d = await deliveryFor(storage, orgId, h.userId, null);
      const to = byId.get(d.userId);
      if (to) alert = { userId: to.id, name: to.displayName, coveringFor: d.coverForUserId != null ? h.name : null };
    }
    const b = svc.backup ? holderOf(svc.backup as never, users) : null;
    out.push({ ...svc, live: { state: h.state, name: h.name, userId: h.userId, alert, backup: b ? { name: b.name, userId: b.userId, state: b.state } : null } });
  }
  return out;
}

function findService(list: ConsultService[], q: { serviceId?: string; specialty?: string }): ConsultService | null {
  if (q.serviceId) return list.find((s) => s.id === q.serviceId) ?? null;
  if (q.specialty) return list.find((s) => lc(s.name) === lc(q.specialty)) ?? null;
  return null;
}
const phoneOf = (svc: ConsultService | null | undefined) => (svc && typeof svc.phone === "string" && svc.phone.trim() ? svc.phone.trim() : null);

// ── request ──────────────────────────────────────────────────────────────────

export interface ConsultRequestInput {
  specialty?: string;
  serviceId?: string;
  urgency?: PatientConsult["urgency"];
  reason?: string;
  callbackNumber?: string;
  consultantUserId?: number;
  consultants?: Array<{ name: string; userId?: number }>;
  /** One-time key of this send: a resend answers with what the first one did. */
  requestKey?: string;
}
export type ConsultOut = PatientConsult & {
  /** The addressed person's current display name (or the recorded name). */
  consultantDisplayName: string | null;
  coverForName: string | null;
  servicePhone: string | null;
};
export type ConsultResult<T> = { ok: true; value: T; repeat?: true } | { ok: false; status: number; error: string; extra?: Record<string, unknown> };

const fail = (status: number, error: string, extra?: Record<string, unknown>) => ({ ok: false as const, status, error, extra });

function decorate(c: PatientConsult, byId: Map<number, User>, phone: string | null): ConsultOut {
  return {
    ...c,
    consultantDisplayName: (c.consultantUserId != null ? byId.get(c.consultantUserId)?.displayName : null) ?? c.consultantName ?? null,
    coverForName: c.coverForUserId != null ? byId.get(c.coverForUserId)?.displayName ?? null : null,
    servicePhone: phone,
  };
}

interface Target { userId: number | null; name: string; coverForUserId: number | null; fanout: boolean }

/**
 * Request a consult. The caller may name a specific physician
 * (`consultantUserId`, or people in `consultants`); otherwise the server
 * decides: the catalog service's on-call consultant as of NOW, else every
 * provider listed under that specialty, else a "nobody alerted" record.
 */
export async function requestConsults(storage: Storage, me: Actor, patientId: number, data: ConsultRequestInput): Promise<ConsultResult<ConsultOut[]>> {
  const orgId = me.organizationId;
  const patient = await storage.getPatient(orgId, patientId);
  if (!patient) return fail(404, "not_found");

  const users = await storage.listUsers(orgId);
  const byId = new Map(users.map((u) => [u.id, u]));
  // A resend of a send whose answer was lost: what the first one did, and
  // nobody is alerted a second time.
  const earlier = async (): Promise<ConsultResult<ConsultOut[]> | null> => {
    if (!data.requestKey) return null;
    const rows = await storage.listConsultsByRequestKey(orgId, data.requestKey);
    if (!rows.length) return null;
    if (rows.some((r) => r.patientId !== patientId || r.requestedByUserId !== me.id)) return fail(409, "conflict");
    const phones = await servicePhones(storage, orgId);
    return { ok: true, repeat: true, value: rows.map((r) => decorate(r, byId, (r.serviceId && phones.byId.get(r.serviceId)) || null)) };
  };
  const done = await earlier();
  if (done) return done;
  if (patient.status === "discharged") return fail(409, "patient_discharged");

  const catalog = catalogOf(await storage.getOrgSetting(orgId, CONSULT_KEY));
  const service = findService(catalog, { serviceId: data.serviceId, specialty: data.specialty });
  if (data.serviceId && !service) return fail(400, "unknown_service");
  const specialty = (data.specialty || service?.name || "").trim();
  if (!specialty) return fail(400, "validation_error");
  const spec = lc(specialty);

  // A named consultant must be an ACTIVE account of THIS org: a userId from
  // another tenant (or a deactivated one) is refused, never stored or alerted.
  const namedIds = new Set<number>();
  if (data.consultantUserId != null) namedIds.add(data.consultantUserId);
  for (const t of data.consultants ?? []) if (t.userId != null) namedIds.add(t.userId);
  // Nobody consults themselves: an accepted consultant joins the patient's
  // care-team thread, so a self-addressed consult would be a way to read a
  // thread the caller was never added to.
  if (namedIds.has(me.id)) return fail(400, "cannot_consult_self");
  for (const id of namedIds) {
    const u = byId.get(id);
    if (!u || u.disabledAt) return fail(400, "unknown_consultant");
  }

  // Who it goes to, before cover redirection.
  const wanted: Array<{ userId: number | null; name: string; fanout: boolean }> = [];
  const named = Array.isArray(data.consultants) ? data.consultants : [];
  const serverResolves = data.consultantUserId == null && (!!data.serviceId || named.length === 0);
  if (data.consultantUserId != null) {
    wanted.push({ userId: data.consultantUserId, name: byId.get(data.consultantUserId)!.displayName, fanout: false });
  }
  if (serverResolves && service) {
    const h = holderOf(service.onCall as never, users);
    if (h.userId === me.id) return fail(400, "cannot_consult_self");
    if (h.userId != null) wanted.push({ userId: h.userId, name: h.name!, fanout: false });
    // Listed but unreachable (no account / deactivated), or nobody listed:
    // recorded honestly as "nobody alerted" unless someone else is named.
    else if (named.length === 0) wanted.push({ userId: null, name: h.name ?? specialty + " on-call", fanout: false });
  } else if (serverResolves) {
    const hosps = (await storage.listHospitalists(orgId)).filter((h) => lc(h.specialty) === spec && h.userId !== me.id);
    const reachable = hosps.map((h) => byId.get(h.userId)).filter((u): u is User => !!u && !u.disabledAt);
    for (const u of reachable) wanted.push({ userId: u.id, name: u.displayName, fanout: reachable.length > 1 });
    if (!reachable.length) wanted.push({ userId: null, name: specialty + " on-call", fanout: false });
  }
  for (const t of named) wanted.push({ userId: t.userId ?? null, name: t.userId != null ? byId.get(t.userId)!.displayName : t.name.trim(), fanout: false });

  // Off shift / DND with a named cover → the cover is who gets it.
  const targets: Target[] = [];
  for (const w of wanted) {
    if (w.userId == null) { targets.push({ ...w, coverForUserId: null }); continue; }
    const d = await deliveryFor(storage, orgId, w.userId, me.id);
    const to = byId.get(d.userId);
    targets.push(to && !to.disabledAt
      ? { userId: to.id, name: to.displayName, coverForUserId: d.coverForUserId, fanout: w.fanout }
      : { ...w, coverForUserId: null });
  }

  // One live request per person per specialty. A declined, cancelled or
  // closed one does not block asking again.
  const existing = await storage.listConsultsForPatient(orgId, patientId);
  const sameSpec = (c: PatientConsult) => lc(c.specialty) === spec;
  const live = existing.filter((c) => sameSpec(c) && LIVE.includes(c.status));
  const haveUid = new Set(live.map((c) => c.consultantUserId).filter((v): v is number => v != null));
  const haveName = new Set(live.filter((c) => c.consultantUserId == null).map((c) => lc(c.consultantName)).filter(Boolean));
  const fresh: Target[] = [];
  for (const t of targets) {
    if (t.userId != null ? haveUid.has(t.userId) : haveName.has(lc(t.name))) continue;
    if (t.userId != null) haveUid.add(t.userId); else haveName.add(lc(t.name));
    fresh.push(t);
  }
  // A bare "<Specialty> on-call" placeholder is pointless beside a live
  // request for the same specialty.
  const placeholder = (n: string | null | undefined) => !n || / on-call$/i.test(n);
  const toCreate = fresh.filter((t) => !(t.userId == null && placeholder(t.name) && live.length > 0));
  if (!toCreate.length) {
    // The same send racing itself: the other copy has just made the rows.
    const twin = await earlier();
    if (twin) return twin;
    return fail(409, "already_requested", { existing: live.map((c) => c.id) });
  }

  const { realertMin, escalateMin } = await consultTimings(storage, orgId);
  const now = Date.now();
  let created: PatientConsult[];
  try {
   created = await storage.createConsults(toCreate.map((t, i) => {
    const alerted = t.userId != null;
    return {
      organizationId: orgId,
      patientId,
      specialty,
      consultantUserId: t.userId,
      consultantName: t.name,
      status: "requested",
      requestedByUserId: me.id,
      serviceId: service?.id ?? null,
      delivery: alerted ? "alerted" : "not_alerted",
      urgency: data.urgency ?? "routine",
      reason: data.reason ? data.reason : null,
      callbackNumber: data.callbackNumber ? data.callbackNumber : null,
      coverForUserId: t.coverForUserId,
      fanout: t.fanout,
      realertAt: alerted ? new Date(now + realertMin * 60_000) : null,
      escalateAt: alerted ? new Date(now + escalateMin * 60_000) : null,
      requestKey: data.requestKey ?? null,
      requestSeq: data.requestKey ? i : null,
    };
   }));
  } catch (err) {
    // The other copy of this same send got there first (unique key).
    const twin = await earlier();
    if (twin) return twin;
    throw err;
  }

  // A NAMED consultant replaces that specialty's unassigned placeholder —
  // the specific provider is the consult, not a second line beside it.
  if (created.some((c) => c.consultantUserId != null || !placeholder(c.consultantName))) {
    for (const c of existing) {
      if (sameSpec(c) && c.consultantUserId == null && c.status === "requested" && placeholder(c.consultantName)) {
        await storage.deleteConsult(orgId, c.id);
      }
    }
  }

  const alertedRows = created.filter((c) => c.consultantUserId != null);
  const urgency = data.urgency ?? "routine";
  tell(alertedRows.map((c) => c.consultantUserId), {
    type: "CONSULT_REQUESTED",
    patientId,
    consultIds: alertedRows.map((c) => c.id),
    urgency,
  }, urgency === "stat" ? "STAT consult request" : urgency === "urgent" ? "Urgent consult request" : "New consult request");
  await announceConsultChange(storage, orgId, patientId, alertedRows.map((c) => c.consultantUserId!));

  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "consult.request",
    resourceType: "patient",
    resourceId: patientId,
    details: {
      created: created.length,
      alerted: alertedRows.length,
      notAlerted: created.length - alertedRows.length,
      consultIds: created.map((c) => c.id),
      urgency,
      serviceId: service?.id ?? null,
      viaCover: created.filter((c) => c.coverForUserId != null).length,
      hasReason: !!data.reason,
    },
    riskLevel: alertedRows.length ? "low" : "medium",
  });
  return { ok: true, value: created.map((c) => decorate(c, byId, phoneOf(service))) };
}

// ── answer / re-point ────────────────────────────────────────────────────────

const ANSWER_PUSH: Record<string, string> = {
  accepted: "A consult request was accepted",
  acknowledged: "A consult request was acknowledged",
  declined: "A consult request was declined",
  cancelled: "A consult request was cancelled",
  repointed: "A consult request was sent to someone else",
  released: "A consult request needs another consultant",
  no_answer: "No answer to a consult request",
  sent_to_backup: "A consult request was sent to the backup",
};

/** Tell the requester what became of their consult (frame + push + lasting marker is on the row). */
function tellRequester(c: PatientConsult, status: string, byUserId: number | null, except?: number) {
  if (c.requestedByUserId == null || c.requestedByUserId === except) return;
  tell([c.requestedByUserId], { type: "CONSULT_ANSWERED", consultId: c.id, patientId: c.patientId, status, byUserId }, ANSWER_PUSH[status]);
}

export interface ConsultUpdateInput { status?: PatientConsult["status"]; consultantUserId?: number; declineReason?: string }

export async function updateConsult(storage: Storage, me: Actor, id: number, data: ConsultUpdateInput): Promise<ConsultResult<PatientConsult>> {
  const orgId = me.organizationId;
  const before = await storage.getConsult(orgId, id);
  if (!before || before.status === "cancelled") return fail(404, "not_found");
  const repoint = data.consultantUserId !== undefined && data.consultantUserId !== before.consultantUserId;
  let target: User | undefined;
  if (data.consultantUserId !== undefined) {
    if (repoint && data.consultantUserId === me.id) return fail(400, "cannot_consult_self");
    target = await storage.getUser(orgId, data.consultantUserId);
    if (!target || target.disabledAt) return fail(400, "unknown_consultant");
    // Re-pointing and answering are different acts by different people.
    if (repoint && data.status !== undefined) return fail(400, "validation_error");
  }
  if (data.declineReason !== undefined && data.status !== "declined") return fail(400, "validation_error");
  // An answer never goes back to "requested" (re-pointing is how a consult
  // is asked again), and withdrawing one is DELETE, not a status.
  if (data.status === "requested" || data.status === "cancelled") return fail(400, "validation_error");

  let updated: PatientConsult | null | undefined;
  const isAnswer = data.status === "accepted" || data.status === "declined" || data.status === "acknowledged";

  if (repoint) {
    // Who may send someone's consult to another person: whoever asked for
    // it, or a director / ER director.
    const mayRepoint = me.role === "director" || me.role === "er_director" || before.requestedByUserId == null || before.requestedByUserId === me.id;
    if (!mayRepoint) return fail(403, "not_your_consult");
    const d = await deliveryFor(storage, orgId, target!.id, me.id);
    const to = d.userId === target!.id ? target! : (await storage.getUser(orgId, d.userId)) ?? target!;
    const { realertMin, escalateMin } = await consultTimings(storage, orgId);
    const now = Date.now();
    // A re-pointed consult is a NEW request to a different person: the
    // previous consultant's answer does not carry over to them.
    updated = await storage.updateConsult(orgId, id, {
      consultantUserId: to.id,
      consultantName: to.displayName,
      coverForUserId: to.id === target!.id ? null : target!.id,
      status: "requested",
      delivery: "alerted",
      respondedAt: null,
      acknowledgedAt: null,
      declineReason: null,
      closedReason: null,
      closedByUserId: null,
      fanout: false,
      realertAt: new Date(now + realertMin * 60_000),
      escalateAt: new Date(now + escalateMin * 60_000),
      realertedAt: null,
      escalatedAt: null,
      requesterNotice: before.requestedByUserId != null && before.requestedByUserId !== me.id ? "repointed" : null,
    });
    if (!updated) return fail(404, "not_found");
    tell([to.id], { type: "CONSULT_REQUESTED", patientId: before.patientId, consultIds: [id], urgency: updated.urgency },
      updated.urgency === "stat" ? "STAT consult request" : "New consult request");
    if (before.consultantUserId != null && before.consultantUserId !== me.id) {
      tell([before.consultantUserId], { type: "CONSULT_CLOSED", consultIds: [id], patientId: before.patientId, reason: "repointed", byUserId: me.id }, "A consult request was sent to someone else");
    }
    tellRequester(updated, "repointed", me.id, me.id);
  } else if (isAnswer) {
    // The ANSWER is the consultant's alone. Whoever requested a consult can
    // add, re-point or cancel one, but answering for the consultant would put
    // an answer on the chart that nobody gave.
    if (before.consultantUserId !== me.id) return fail(403, "only_consultant_can_answer");
    const from: PatientConsult["status"][] =
      data.status === "acknowledged" ? ["requested"]
      : data.status === "accepted" ? ["requested", "acknowledged", "declined"]
      : ["requested", "acknowledged", "accepted"];
    const at = new Date();
    updated = await storage.transitionConsult(orgId, id, from, {
      status: data.status!,
      ...(data.status === "acknowledged" ? { acknowledgedAt: at } : { respondedAt: at }),
      declineReason: data.status === "declined" ? (data.declineReason || null) : null,
      // Answered: the chase stops.
      realertAt: null,
      escalateAt: null,
      requesterNotice: before.requestedByUserId != null && before.requestedByUserId !== me.id ? data.status! : before.requesterNotice,
    });
    if (!updated) {
      return before.status === data.status ? { ok: true, value: before } : fail(409, "already_answered", { status: before.status });
    }
    tellRequester(updated, data.status!, me.id, me.id);
    // Sent to everyone of a specialty: the first to accept takes it, the
    // others are closed and told who took it.
    if (data.status === "accepted" && before.fanout) {
      const others = (await storage.listConsultsForPatient(orgId, before.patientId))
        .filter((c) => c.id !== id && c.fanout && lc(c.specialty) === lc(before.specialty) && OPEN.includes(c.status));
      const closed: PatientConsult[] = [];
      for (const o of others) {
        const done = await storage.transitionConsult(orgId, o.id, OPEN, { status: "closed", closedReason: "taken", closedByUserId: me.id, realertAt: null, escalateAt: null });
        if (done) closed.push(done);
      }
      for (const o of closed) {
        tell([o.consultantUserId], { type: "CONSULT_CLOSED", consultIds: [o.id], patientId: o.patientId, reason: "taken", byUserId: me.id }, "A consult request was taken by a colleague");
      }
    }
  } else if (data.status !== undefined) {
    // "active" / "closed": the consultant's (or, to close one out, a director's).
    if (before.consultantUserId !== me.id && me.role !== "director") return fail(403, "only_consultant_can_answer");
    updated = await storage.updateConsult(orgId, id, { status: data.status, realertAt: null, escalateAt: null });
  } else {
    updated = before;
  }
  if (!updated) return fail(404, "not_found");

  if (data.status !== undefined || data.consultantUserId !== undefined) {
    // Ids and states only — no specialty, no patient text, no reason.
    await appendAudit({
      organizationId: orgId,
      userId: me.id,
      action: "consult.update",
      resourceType: "patient",
      resourceId: before.patientId,
      details: {
        consultId: id,
        ...(data.status !== undefined ? { from: before.status, to: data.status } : {}),
        ...(data.consultantUserId !== undefined ? { consultantUserId: updated.consultantUserId, previousConsultantUserId: before.consultantUserId, viaCover: updated.coverForUserId != null } : {}),
        ...(data.status === "declined" ? { hasReason: !!data.declineReason } : {}),
        byNamedConsultant: before.consultantUserId != null && before.consultantUserId === me.id,
      },
      riskLevel: "low",
    });
    await announceConsultChange(storage, orgId, before.patientId, [before.consultantUserId, updated.consultantUserId, before.requestedByUserId].filter((v): v is number => v != null));
  }
  return { ok: true, value: updated };
}

// ── cancel ───────────────────────────────────────────────────────────────────

/**
 * Withdraw a consult: whoever asked for it, or a director / ER director. The
 * addressed consultant declines instead (that is their answer, and the
 * requester is told). The consultant is told it was withdrawn.
 */
export async function cancelConsult(storage: Storage, me: Actor, id: number): Promise<ConsultResult<{ ok: true; id: number }>> {
  const orgId = me.organizationId;
  const before = await storage.getConsult(orgId, id);
  if (!before || before.status === "cancelled") return fail(404, "not_found");
  const isDirector = me.role === "director" || me.role === "er_director";
  // Rows from before requesters were recorded have nobody to ask: any
  // clinical role may clear those, as before.
  const mine = before.requestedByUserId == null || before.requestedByUserId === me.id;
  if (!isDirector && !mine) {
    return fail(403, before.consultantUserId === me.id ? "decline_instead" : "not_your_consult");
  }
  const removed = await storage.transitionConsult(orgId, id, ["requested", "acknowledged", "accepted", "declined", "active", "closed"], {
    status: "cancelled",
    closedReason: "cancelled",
    closedByUserId: me.id,
    realertAt: null,
    escalateAt: null,
    requesterNotice: before.requestedByUserId != null && before.requestedByUserId !== me.id ? "cancelled" : null,
  });
  if (!removed) return fail(404, "not_found");
  await appendAudit({
    organizationId: orgId,
    userId: me.id,
    action: "consult.remove",
    resourceType: "patient",
    resourceId: before.patientId,
    details: { consultId: id, status: before.status, hadAccount: before.consultantUserId != null, byRequester: before.requestedByUserId === me.id },
    riskLevel: "medium",
  });
  // The consultant hears about it whenever they could still have been acting on it.
  if (before.consultantUserId != null && before.consultantUserId !== me.id && before.status !== "declined" && before.status !== "closed") {
    tell([before.consultantUserId], { type: "CONSULT_CLOSED", consultIds: [id], patientId: before.patientId, reason: "cancelled", byUserId: me.id }, "A consult request was withdrawn");
  }
  tellRequester(removed, "cancelled", me.id, me.id);
  await announceConsultChange(storage, orgId, before.patientId, [before.consultantUserId, before.requestedByUserId].filter((v): v is number => v != null));
  return { ok: true, value: { ok: true, id } };
}

/** The requester has seen the change: the lasting marker clears. */
export async function markConsultSeen(storage: Storage, me: Actor, id: number): Promise<ConsultResult<{ ok: true }>> {
  const c = await storage.getConsult(me.organizationId, id);
  if (!c || c.requestedByUserId !== me.id) return fail(404, "not_found");
  if (c.requesterNotice != null) await storage.updateConsult(me.organizationId, id, { requesterNotice: null });
  return { ok: true, value: { ok: true } };
}

// ── release (the consultant's access ended) ──────────────────────────────────

/**
 * A consultant who can no longer sign in keeps no open requests: each becomes
 * "nobody alerted" (so every board says to call the service) and whoever
 * asked is told. Consults they had already ACCEPTED stay on the record.
 */
export async function releaseConsultsForUser(storage: Storage, orgId: number, userId: number): Promise<number> {
  const rows = await storage.listOpenConsultsForConsultant(orgId, userId);
  const u = await storage.getUser(orgId, userId);
  let released = 0;
  for (const c of rows) {
    const done = await storage.transitionConsult(orgId, c.id, OPEN, {
      consultantUserId: null,
      consultantName: c.consultantName ?? u?.displayName ?? null,
      coverForUserId: null,
      status: "requested",
      delivery: "not_alerted",
      acknowledgedAt: null,
      realertAt: null,
      escalateAt: null,
      closedReason: "released",
      requesterNotice: c.requestedByUserId != null ? "released" : null,
    });
    if (!done) continue;
    released++;
    await appendAudit({
      organizationId: orgId, userId: null, action: "consult.release", resourceType: "patient", resourceId: c.patientId,
      details: { consultId: c.id, reason: "consultant_deactivated", previousConsultantUserId: userId }, riskLevel: "medium",
    });
    tellRequester(done, "released", null);
    await announceConsultChange(storage, orgId, c.patientId);
  }
  // Whoever lists them on call now shows the service as uncovered.
  announceCatalogChange(orgId);
  return released;
}

// ── the chase (unanswered consults) ──────────────────────────────────────────

export async function runConsultSweep(storage: Storage, now: Date = new Date(), limit = 100): Promise<{ realerted: number; escalated: number; released: number; backups: number }> {
  let realerted = 0, escalated = 0, released = 0, backups = 0;

  // Safety net for release: an account disabled by a path that did not call
  // releaseConsultsForUser (identity provider, a direct update).
  try {
    const orphans = await storage.listOpenConsultsOfDisabledUsers(limit);
    const seen = new Set<string>();
    for (const c of orphans) {
      const k = c.organizationId + ":" + c.consultantUserId;
      if (seen.has(k) || c.consultantUserId == null) continue;
      seen.add(k);
      released += await releaseConsultsForUser(storage, c.organizationId, c.consultantUserId);
    }
  } catch (err) {
    console.error("[consult] release sweep failed", (err as Error).message);
  }

  const due = await storage.listConsultsDue(now, limit);
  for (const c of due) {
    try {
      const orgId = c.organizationId;
      // Step 1 — nudge the consultant again.
      if (c.realertedAt == null && c.realertAt != null && c.realertAt <= now) {
        const claimed = await storage.claimConsultStep(orgId, c.id, "realert", now);
        if (claimed) {
          realerted++;
          tell([c.consultantUserId], { type: "CONSULT_REALERT", consultId: c.id, patientId: c.patientId, urgency: c.urgency }, "A consult request is still waiting for you");
          tell([c.requestedByUserId], { type: "CONSULT_CHASED", consultId: c.id, patientId: c.patientId, step: "realert" });
          await appendAudit({
            organizationId: orgId, userId: null, action: "consult.realert", resourceType: "patient", resourceId: c.patientId,
            details: { consultId: c.id, consultantUserId: c.consultantUserId }, riskLevel: "low",
          });
        }
      }
      // Step 2 — tell the requester and the directors; send it to the backup.
      if (c.escalatedAt == null && c.escalateAt != null && c.escalateAt <= now) {
        const claimed = await storage.claimConsultStep(orgId, c.id, "escalate", now);
        if (!claimed) continue;
        escalated++;
        // Sent to everyone of a specialty at once: the requester and the
        // directors hear "no answer" ONCE for the request, not once per person.
        if (c.fanout) {
          const told = (await storage.listConsultsForPatient(orgId, c.patientId))
            .some((x) => x.id !== c.id && x.fanout && lc(x.specialty) === lc(c.specialty) && x.escalatedAt != null && Math.abs(x.createdAt.getTime() - c.createdAt.getTime()) < 10_000);
          if (told) continue;
        }
        const users = await storage.listUsers(orgId);
        const directors = activeUsers(users).filter((u) => u.role === "director" || u.role === "er_director").map((u) => u.id);
        // The service's backup, when it has one who can answer and has not
        // already been asked about this patient.
        let backupRow: PatientConsult | null = null;
        const svc = c.serviceId ? findService(catalogOf(await storage.getOrgSetting(orgId, CONSULT_KEY)), { serviceId: c.serviceId }) : null;
        const b = svc?.backup ? holderOf(svc.backup as never, users) : null;
        if (b?.userId != null && b.userId !== c.consultantUserId && b.userId !== c.requestedByUserId) {
          const d = await deliveryFor(storage, orgId, b.userId, c.requestedByUserId);
          const asked = (await storage.listConsultsForPatient(orgId, c.patientId))
            .some((x) => lc(x.specialty) === lc(c.specialty) && x.consultantUserId === d.userId && x.status !== "cancelled" && x.status !== "closed");
          const to = users.find((u) => u.id === d.userId && !u.disabledAt);
          if (!asked && to) {
            const { realertMin, escalateMin } = await consultTimings(storage, orgId);
            backupRow = await storage.createConsult({
              organizationId: orgId, patientId: c.patientId, specialty: c.specialty,
              consultantUserId: to.id, consultantName: to.displayName, status: "requested",
              requestedByUserId: c.requestedByUserId, serviceId: c.serviceId, delivery: "alerted",
              urgency: c.urgency, reason: c.reason, callbackNumber: c.callbackNumber,
              coverForUserId: d.coverForUserId,
              realertAt: new Date(now.getTime() + realertMin * 60_000),
              escalateAt: new Date(now.getTime() + escalateMin * 60_000),
            });
            backups++;
            tell([to.id], { type: "CONSULT_REQUESTED", patientId: c.patientId, consultIds: [backupRow.id], urgency: c.urgency },
              c.urgency === "stat" ? "STAT consult request" : "New consult request");
          }
        }
        const notice = backupRow ? "sent_to_backup" : "no_answer";
        if (c.requestedByUserId != null) await storage.updateConsult(orgId, c.id, { requesterNotice: notice });
        tellRequester(c, notice, null);
        tell(directors.filter((id) => id !== c.requestedByUserId), { type: "CONSULT_ESCALATED", consultId: c.id, patientId: c.patientId }, "A consult request has gone unanswered");
        await appendAudit({
          organizationId: orgId, userId: null, action: "consult.escalate", resourceType: "patient", resourceId: c.patientId,
          details: { consultId: c.id, consultantUserId: c.consultantUserId, directorsAlerted: directors.length, requesterTold: c.requestedByUserId != null, backupConsultId: backupRow?.id ?? null },
          riskLevel: "medium",
        });
        await announceConsultChange(storage, orgId, c.patientId, backupRow?.consultantUserId != null ? [backupRow.consultantUserId] : []);
      }
    } catch (err) {
      // One failing row never stops the rest.
      console.error(`[consult] chase of consult ${c.id} failed; continuing`, (err as Error).message);
    }
  }
  return { realerted, escalated, released, backups };
}

// ── reads ────────────────────────────────────────────────────────────────────

/** Service id → phone, for "nobody alerted — call the service". */
export async function servicePhones(storage: Storage, orgId: number): Promise<{ byId: Map<string, string>; byName: Map<string, string> }> {
  const byId = new Map<string, string>(), byName = new Map<string, string>();
  for (const s of catalogOf(await storage.getOrgSetting(orgId, CONSULT_KEY))) {
    const p = phoneOf(s);
    if (p) { byId.set(s.id, p); byName.set(lc(s.name), p); }
  }
  return { byId, byName };
}
