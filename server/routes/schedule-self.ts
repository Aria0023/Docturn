import type { Express } from "express";
import {
  scheduleSwapInputSchema,
  scheduleSwapRespondSchema,
  timeOffInputSchema,
  timeOffReviewSchema,
} from "@shared/schema";
import { currentUser, requireAuth, requireRole } from "../rbac.js";
import { parseId } from "../params.js";
import { storage } from "../storage.js";
import {
  buildApprovals,
  buildSelfView,
  cancelSwap,
  cancelTimeOff,
  requestSwap,
  requestTimeOff,
  respondSwap,
  reviewTimeOff,
} from "../services/schedule-self-service.js";

/**
 * Schedule self-service (module schedule.selfService — gated centrally in
 * server/modules.ts GATE_TABLE for the whole /api/schedule surface, off by
 * default).
 *
 *   GET  /api/schedule/self                  the clinician's own view
 *   POST /api/schedule/swaps                 { slotId, toUserId?, note? }
 *   POST /api/schedule/swaps/:id/respond     { decision: accept|decline }
 *   POST /api/schedule/swaps/:id/cancel      requester withdraws
 *   GET  /api/schedule/time-off              my requests
 *   POST /api/schedule/time-off              { startDate, endDate, reason? }
 *   POST /api/schedule/time-off/:id/cancel   requester withdraws
 *   GET  /api/schedule/approvals             director: pending + coverage warning
 *   POST /api/schedule/time-off/:id/review   director: { decision, reviewNote?, confirm? }
 *
 * Every read/write is org-scoped through currentUser(req); a swap or time-off
 * of another tenant answers exactly like one that does not exist. The service
 * keeps the whole thing REAL and audited; nothing here carries PHI.
 */

const SWAP_ROLES = ["hospitalist", "director", "er_director", "er_doctor"] as const;
const TIMEOFF_ROLES = ["hospitalist", "director", "er_director", "er_doctor", "staff"] as const;
const DIRECTOR_ROLES = ["director", "er_director"] as const;

function fail(res: import("express").Response, r: { error: string; status: number; extra?: Record<string, unknown> }) {
  return res.status(r.status).json({ error: r.error, ...(r.extra ?? {}) });
}

export function registerScheduleSelfRoutes(app: Express) {
  app.get("/api/schedule/self", requireAuth, async (req, res) => {
    const me = currentUser(req);
    res.json(await buildSelfView(storage(), me));
  });

  // ── swaps ──
  app.post("/api/schedule/swaps", requireAuth, requireRole(...SWAP_ROLES), async (req, res) => {
    const parsed = scheduleSwapInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const r = await requestSwap(storage(), currentUser(req), parsed.data);
    if (!r.ok) return fail(res, r);
    res.status(201).json({ swap: r.value.swap, notified: r.value.notified.length });
  });

  app.post("/api/schedule/swaps/:id/respond", requireAuth, requireRole(...SWAP_ROLES), async (req, res) => {
    const id = parseId(req.params.id);
    if (id == null) return res.status(400).json({ error: "validation_error" });
    const parsed = scheduleSwapRespondSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const r = await respondSwap(storage(), currentUser(req), id, parsed.data.decision);
    if (!r.ok) return fail(res, r);
    res.json({ swap: r.value.swap, slotMoved: r.value.slotMoved });
  });

  app.post("/api/schedule/swaps/:id/cancel", requireAuth, requireRole(...SWAP_ROLES), async (req, res) => {
    const id = parseId(req.params.id);
    if (id == null) return res.status(400).json({ error: "validation_error" });
    const r = await cancelSwap(storage(), currentUser(req), id);
    if (!r.ok) return fail(res, r);
    res.json({ swap: r.value.swap });
  });

  // ── time off ──
  app.get("/api/schedule/time-off", requireAuth, async (req, res) => {
    const me = currentUser(req);
    const mine = (await storage().listTimeOff(me.organizationId)).filter((r) => r.userId === me.id);
    res.json(mine);
  });

  app.post("/api/schedule/time-off", requireAuth, requireRole(...TIMEOFF_ROLES), async (req, res) => {
    const parsed = timeOffInputSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const r = await requestTimeOff(storage(), currentUser(req), parsed.data);
    if (!r.ok) return fail(res, r);
    res.status(201).json({ request: r.value.request, notified: r.value.notified.length });
  });

  app.post("/api/schedule/time-off/:id/cancel", requireAuth, requireRole(...TIMEOFF_ROLES), async (req, res) => {
    const id = parseId(req.params.id);
    if (id == null) return res.status(400).json({ error: "validation_error" });
    const r = await cancelTimeOff(storage(), currentUser(req), id);
    if (!r.ok) return fail(res, r);
    res.json({ request: r.value.request });
  });

  // ── director approvals ──
  app.get("/api/schedule/approvals", requireAuth, requireRole(...DIRECTOR_ROLES), async (req, res) => {
    const me = currentUser(req);
    res.json(await buildApprovals(storage(), me.organizationId));
  });

  app.post("/api/schedule/time-off/:id/review", requireAuth, requireRole(...DIRECTOR_ROLES), async (req, res) => {
    const id = parseId(req.params.id);
    if (id == null) return res.status(400).json({ error: "validation_error" });
    const parsed = timeOffReviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "validation_error" });
    const r = await reviewTimeOff(storage(), currentUser(req), id, parsed.data);
    if (!r.ok) return fail(res, r);
    res.json({ request: r.value.request, warning: r.value.warning });
  });
}
