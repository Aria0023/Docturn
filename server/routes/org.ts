import type { Express } from "express";
import { consultServicesArraySchema, orgConfigSchema, orgThemePatchSchema } from "@shared/schema";
import { appendAudit } from "../audit.js";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { broadcastRotationChange, broadcastShiftsChange } from "../services/notifications.js";
import {
  getShiftDefinitions,
  isShiftId,
  shiftDefinitionPatchSchema,
  updateShiftDefinition,
} from "../services/shift-definitions.js";
import { storage } from "../storage.js";
import { orgUnits } from "./hospital-setup.js";
import { catalogOf, CONSULT_KEY, CONSULT_REV_KEY, revOf } from "./consult-services.js";
import { announceCatalogChange, CONSULT_ESCALATE_KEY, CONSULT_REALERT_KEY, consultTimings, liveCatalog } from "../services/consults.js";

export function registerOrgRoutes(app: Express) {
  app.get("/api/org/config", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const org = await storage().getOrganization(me.organizationId);
    if (!org) return res.status(404).json({ error: "not_found" });
    // Per-organization preferences (individualized): consult-service catalog and
    // appearance/theme live in org settings so each tenant has its own.
    const [consultServices, consultRev, theme, shifts, timings, units] = await Promise.all([
      storage().getOrgSetting(me.organizationId, CONSULT_KEY),
      storage().getOrgSetting(me.organizationId, CONSULT_REV_KEY),
      storage().getOrgSetting(me.organizationId, "theme"),
      getShiftDefinitions(storage(), me.organizationId),
      consultTimings(storage(), me.organizationId),
      orgUnits(me.organizationId),
    ]);
    res.json({
      // The caller's own organization's identity (Settings header). Editing
      // it is developer-only (PATCH /api/dev/organizations/:id).
      name: org.name,
      code: org.code,
      assignmentTimeoutMin: org.assignmentTimeoutMin,
      // Unanswered consults: minutes until the consultant is re-alerted, and
      // until the requester and the directors are told.
      consultRealertMin: timings.realertMin,
      consultEscalateMin: timings.escalateMin,
      roundRobinShiftTypes: org.roundRobinShiftTypes,
      rotationMode: org.rotationMode,
      rotationIndex: org.rotationIndex,
      timezone: org.timezone,
      // The hospital's own units (finding 49) — the patient board's choices.
      units,
      // With who is REALLY on call for each service right now ("live"),
      // decided here — never by the browser's copy of the schedule.
      consultServices: consultServices == null ? null : await liveCatalog(storage(), me.organizationId, consultServices),
      // Revision of the catalog: a whole-catalog PATCH must quote it
      // (consultServicesVersion) or it is refused as stale (409).
      consultServicesVersion: revOf(consultRev),
      theme: theme ?? null,
      // The org's names + published hours for Day / Swing / Night
      // (services/shift-definitions.ts) — defaults carry no hours.
      shifts,
    });
  });

  // The org's shift names and published hours (Director dashboard → Provider
  // management). Everyone in the org reads them; a director or developer
  // changes ONE shift at a time — validated, merged under the settings row
  // lock, audited, announced as SHIFTS_UPDATED. They label shifts; nothing
  // switches a provider on or off shift by these hours.
  app.get("/api/org/shifts", requireAuth, async (req, res) => {
    const me = currentUser(req);
    res.json({ shifts: await getShiftDefinitions(storage(), me.organizationId) });
  });

  app.patch(
    "/api/org/shifts/:shiftId",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const id = String(req.params.shiftId);
      if (!isShiftId(id)) return res.status(404).json({ error: "not_found" });
      const parsed = shiftDefinitionPatchSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const shifts = await updateShiftDefinition(storage(), me.organizationId, id, parsed.data, me.id);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "org.shift_update",
        resourceType: "organization",
        resourceId: me.organizationId,
        // A shift name / hours — org configuration, never clinical content.
        details: { shift: id, changed: parsed.data },
        riskLevel: "low",
      });
      broadcastShiftsChange(me.organizationId);
      res.json({ shifts });
    },
  );

  // Per-organization preferences: consult-service catalog + appearance/theme.
  // Each is stored per tenant, so editing one org never affects another.
  //   theme            validated (orgThemePatchSchema) and MERGED key by key
  //                    into the stored theme under a row lock, so an admin who
  //                    changes the accent never undoes another admin's radius.
  //                    Gated by platform.appearance (server/modules.ts).
  //   consultServices  the legacy whole-catalog replace (director / developer
  //                    only — it can remove services). The screens edit one
  //                    item at a time (server/routes/consult-services.ts); a
  //                    caller replacing the whole list may quote the revision it
  //                    read (consultServicesVersion) and is refused with 409
  //                    and the current list when it is stale.
  app.patch(
    "/api/org/preferences",
    requireAuth,
    requireRole("director", "er_director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const b = req.body ?? {};
      const hasCatalog = b.consultServices !== undefined;
      const hasTheme = b.theme !== undefined;
      if (!hasCatalog && !hasTheme) return res.status(400).json({ error: "validation_error" });
      // Replacing the whole catalog can remove services, which only a
      // director or developer may do (DELETE /api/org/consult-services/:id).
      if (hasCatalog && me.role !== "director" && me.role !== "developer") {
        return res.status(403).json({ error: "forbidden" });
      }
      const catalog = hasCatalog ? consultServicesArraySchema.safeParse(b.consultServices) : null;
      const theme = hasTheme ? orgThemePatchSchema.safeParse(b.theme) : null;
      const quoted = b.consultServicesVersion;
      if ((catalog && !catalog.success) || (theme && !theme.success)) {
        return res.status(400).json({ error: "validation_error" });
      }
      if (quoted !== undefined && !(typeof quoted === "number" && Number.isInteger(quoted) && quoted >= 0)) {
        return res.status(400).json({ error: "validation_error" });
      }
      type Out =
        | { ok: true; theme?: Record<string, unknown>; version?: number }
        | { ok: false; services: unknown[]; version: number };
      const out = await storage().mutateOrgSettings<Out>(
        me.organizationId,
        ["theme", CONSULT_KEY, CONSULT_REV_KEY],
        me.id,
        (cur) => {
          const write: Record<string, unknown> = {};
          const result: Out = { ok: true };
          if (catalog && catalog.success) {
            const rev = revOf(cur[CONSULT_REV_KEY]);
            if (quoted !== undefined && quoted !== rev) {
              return { result: { ok: false, services: catalogOf(cur[CONSULT_KEY]), version: rev } };
            }
            // "live" (who is on call now) is computed on read, never stored.
            write[CONSULT_KEY] = catalog.data.map(({ live: _live, ...rest }) => rest);
            write[CONSULT_REV_KEY] = rev + 1;
            result.version = rev + 1;
          }
          if (theme && theme.success) {
            const stored = cur.theme && typeof cur.theme === "object" ? (cur.theme as Record<string, unknown>) : {};
            write.theme = { ...stored, ...theme.data };
            result.theme = write.theme as Record<string, unknown>;
          }
          return { write, result };
        },
      );
      if (!out.ok) {
        return res.status(409).json({ error: "version_conflict", consultServices: out.services, consultServicesVersion: out.version });
      }
      const changed = [hasCatalog ? "consultServices" : null, hasTheme ? "theme" : null].filter(Boolean) as string[];
      if (hasCatalog) announceCatalogChange(me.organizationId, out.version);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "org.preferences_update",
        resourceType: "organization",
        resourceId: me.organizationId,
        details: { changed, ...(theme && theme.success ? { themeKeys: Object.keys(theme.data) } : {}) },
        riskLevel: "low",
      });
      const body: Record<string, unknown> = { ok: true, changed };
      if (out.theme) body.theme = out.theme;
      if (out.version !== undefined) body.consultServicesVersion = out.version;
      res.json(body);
    },
  );

  app.patch(
    "/api/org/config",
    requireAuth,
    requireRole("director", "developer"),
    async (req, res) => {
      const me = currentUser(req);
      const parsed = orgConfigSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "validation_error" });
      const { consultRealertMin, consultEscalateMin, ...orgPatch } = parsed.data;
      // The consult timings are org settings; "tell the requester" can never
      // come before "re-alert the consultant".
      if (consultRealertMin !== undefined || consultEscalateMin !== undefined) {
        const cur = await consultTimings(storage(), me.organizationId);
        const r = consultRealertMin ?? cur.realertMin;
        const e = consultEscalateMin ?? cur.escalateMin;
        if (e < r) return res.status(400).json({ error: "escalate_before_realert" });
        await storage().setOrgSetting(me.organizationId, CONSULT_REALERT_KEY, r, me.id);
        await storage().setOrgSetting(me.organizationId, CONSULT_ESCALATE_KEY, e, me.id);
      }
      const updated = Object.keys(orgPatch).length
        ? await storage().updateOrganization(me.organizationId, orgPatch)
        : await storage().getOrganization(me.organizationId);
      const after = await consultTimings(storage(), me.organizationId);
      await appendAudit({
        organizationId: me.organizationId,
        userId: me.id,
        action: "org.config_update",
        resourceType: "organization",
        resourceId: me.organizationId,
        details: parsed.data,
        riskLevel: "low",
      });
      // Rotation mode / round-robin shifts decide who is next for everyone.
      if (parsed.data.rotationMode !== undefined || parsed.data.roundRobinShiftTypes !== undefined) {
        broadcastRotationChange(me.organizationId);
      }
      res.json({ ...updated, consultRealertMin: after.realertMin, consultEscalateMin: after.escalateMin });
    },
  );
}
