import type { Express } from "express";
import { z } from "zod";
import { DEFAULT_ORG_UNITS, orgUnitsSchema, PLATFORM_ORG_CODE } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { isDemoOrganization } from "../demo-orgs.js";
import { isModuleEnabled } from "../modules.js";
import { SECURITY_SETTING_KEY } from "../org-security.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { liveCatalog } from "../services/consults.js";
import { getShiftDefinitions } from "../services/shift-definitions.js";
import { storage } from "../storage.js";
import { alertSummary } from "./alert-reach.js";

/**
 * Setting up and running a hospital (package 5 of the audit fixes).
 *
 *   PUT  /api/org/units                    the hospital's unit list (director)            — finding 49
 *   GET  /api/org/setup-checklist          a new hospital's set-up steps, from server state — finding 43
 *   POST /api/org/setup-checklist/dismiss  hide it for this hospital (stored server-side)
 *   GET  /api/support-contact              DocTurn's support e-mail / phone (anyone)       — finding 126
 *   PUT  /api/dev/support-contact          set it (the operator only)
 */
export const UNITS_KEY = "units";
export const CHECKLIST_DISMISSED_KEY = "setupChecklistDismissed";
const SUPPORT_KEY = "supportContact";
const DEFAULT_CAP = 12;

/** The hospital's units: what the director saved, else the original five. */
export async function orgUnits(orgId: number): Promise<string[]> {
  const v = await storage().getOrgSetting(orgId, UNITS_KEY);
  return Array.isArray(v) && v.length && v.every((x) => typeof x === "string") ? (v as string[]) : [...DEFAULT_ORG_UNITS];
}

const supportBody = z
  .object({
    email: z.union([z.literal(""), z.string().trim().max(120).email()]),
    phone: z.union([z.literal(""), z.string().trim().max(32).regex(/^\+?[0-9().\s-]{7,32}$/)]),
  })
  .strict();

async function platformOrgId(): Promise<number | null> {
  return (await storage().getOrganizationByCode(PLATFORM_ORG_CODE))?.id ?? null;
}

const CLINICAL_ROLES = new Set(["hospitalist", "er_doctor", "er_director", "director", "staff", "consultant"]);

export function registerHospitalSetupRoutes(app: Express) {
  app.put("/api/org/units", requireAuth, requireRole("director", "developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = orgUnitsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error", field: "units" });
    await storage().setOrgSetting(me.organizationId, UNITS_KEY, parsed.data.units, me.id);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "org.units_update",
      resourceType: "organization",
      resourceId: me.organizationId,
      details: { count: parsed.data.units.length },
      riskLevel: "low",
    });
    res.json({ units: parsed.data.units });
  });

  // Each step is ticked by what the server holds for this hospital — never by
  // a click on the card. Never shown in a demo hospital.
  app.get("/api/org/setup-checklist", requireAuth, requireRole("director"), async (req, res) => {
    const me = currentUser(req);
    res.setHeader("Cache-Control", "no-store");
    const org = await storage().getOrganization(me.organizationId);
    if (!org || isDemoOrganization(org)) return res.json({ show: false, demo: true, dismissed: false, items: [] });
    const orgId = org.id;
    const [users, profiles, shifts, services, security, mfaOn, tokens, capEdits, assignments, dismissed] = await Promise.all([
      storage().listUsers(orgId),
      storage().listHospitalists(orgId),
      getShiftDefinitions(storage(), orgId),
      liveCatalog(storage(), orgId),
      storage().getOrgSetting(orgId, SECURITY_SETTING_KEY),
      isModuleEnabled(orgId, "security.mfaRequired"),
      storage().listOrgDeviceTokens(orgId),
      storage().countAuditByAction(orgId, "hospitalist.cap_bulk", new Date(0)),
      storage().countAssignmentsSince(orgId, new Date(0)),
      storage().getOrgSetting(orgId, CHECKLIST_DISMISSED_KEY),
    ]);
    const active = users.filter((u) => !u.disabledAt && CLINICAL_ROLES.has(u.role));
    const hospitalists = active.filter((u) => u.role === "hospitalist");
    const erDoctors = active.filter((u) => u.role === "er_doctor");
    // Nurses and other non-physician staff are first-class clinical users, so
    // the roster count names them too (they never gate set-up "done": a new
    // hospital is running once it has a hospitalist and an ER physician).
    const staff = active.filter((u) => u.role === "staff");
    const shiftHours = shifts.filter((s) => s.start && s.end).length;
    const capsSet = capEdits > 0 || profiles.some((p) => p.patientCap !== DEFAULT_CAP);
    const covered = services.filter((s) => s.live.state === "covered").length;
    const byUser = new Map<number, typeof tokens>();
    for (const t of tokens) (byUser.get(t.userId) ?? byUser.set(t.userId, []).get(t.userId)!).push(t);
    const reachable = active.filter((u) => alertSummary(byUser.get(u.id) ?? []).status === "on").length;
    const items = [
      {
        id: "people",
        label: "Add your people",
        detail: `${hospitalists.length} hospitalist${hospitalists.length === 1 ? "" : "s"}, ${erDoctors.length} ER physician${erDoctors.length === 1 ? "" : "s"} and ${staff.length} nurse/staff so far.`,
        done: hospitalists.length > 0 && erDoctors.length > 0,
        nav: "people",
      },
      {
        id: "shifts",
        label: "Set shift hours and the rotation",
        detail: shiftHours ? `${shiftHours} shift${shiftHours === 1 ? " has" : "s have"} hours; ${profiles.length} in the rotation.` : "No shift hours set yet.",
        done: shiftHours > 0 && profiles.length > 0,
        nav: "dashboard",
      },
      {
        id: "caps",
        label: "Set patient caps",
        detail: capsSet ? "Caps have been set." : `Everyone still has the starting cap of ${DEFAULT_CAP}.`,
        done: capsSet,
        nav: "dashboard",
      },
      {
        id: "consults",
        label: "Consult services and who is on call",
        detail: services.length ? `${covered} of ${services.length} service${services.length === 1 ? "" : "s"} have someone on call.` : "No consult services yet.",
        done: services.length > 0 && covered === services.length,
        nav: "consult",
      },
      {
        id: "security",
        label: "Review sign-in security",
        detail: security != null || mfaOn ? "Reviewed." : "Password rules and two-step sign-in are still the starting settings.",
        done: security != null || mfaOn,
        nav: "security",
      },
      {
        id: "alerts",
        label: "Ask everyone to turn on alerts",
        detail: `${reachable} of ${active.length} people will be alerted when the app is closed.`,
        done: active.length > 0 && reachable === active.length,
        nav: "alerts",
      },
      {
        id: "test",
        label: "Send a test admission",
        detail: assignments ? "An admission has been sent." : "No admission has been sent yet.",
        done: assignments > 0,
        nav: "board",
      },
    ];
    const allDone = items.every((i) => i.done);
    res.json({ show: !dismissed && !allDone, demo: false, dismissed: !!dismissed, allDone, items });
  });

  app.post("/api/org/setup-checklist/dismiss", requireAuth, requireRole("director"), async (req, res) => {
    const me = currentUser(req);
    await storage().setOrgSetting(me.organizationId, CHECKLIST_DISMISSED_KEY, { at: new Date().toISOString(), by: me.id }, me.id);
    await appendAudit({
      organizationId: me.organizationId,
      userId: me.id,
      action: "org.setup_checklist_dismissed",
      resourceType: "organization",
      resourceId: me.organizationId,
      details: {},
      riskLevel: "low",
    });
    res.json({ ok: true });
  });

  // DocTurn's own support contact, set by the operator; shown on Help and the
  // sign-in screen's "Forgot password?". Public: it is the vendor's address.
  app.get("/api/support-contact", async (_req, res) => {
    const pid = await platformOrgId();
    const v = pid ? ((await storage().getOrgSetting(pid, SUPPORT_KEY)) as { email?: string; phone?: string } | null) : null;
    res.setHeader("Cache-Control", "no-store");
    res.json({ email: v?.email || null, phone: v?.phone || null });
  });

  app.put("/api/dev/support-contact", requireAuth, requireRole("developer"), async (req, res) => {
    const me = currentUser(req);
    const parsed = supportBody.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error", field: String(parsed.error.issues[0]?.path[0] ?? "") });
    const pid = await platformOrgId();
    if (!pid) return res.status(404).json({ error: "not_found" });
    const value = { email: parsed.data.email.trim(), phone: parsed.data.phone.trim() };
    await storage().setOrgSetting(pid, SUPPORT_KEY, value, me.id);
    await appendAudit({
      organizationId: pid,
      userId: me.id,
      action: "dev.support_contact_set",
      resourceType: "organization",
      resourceId: pid,
      details: { email: !!value.email, phone: !!value.phone },
      riskLevel: "low",
    });
    res.json({ email: value.email || null, phone: value.phone || null });
  });
}
