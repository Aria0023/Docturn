import type { Express } from "express";
import { requireAuth } from "../rbac.js";

/**
 * Several reads in one round trip.
 *
 *   POST /api/batch   { paths: ["/api/hospitalists", "/api/patient-board", …] }
 *                     → { results: [{ status, body }, …] }   (same order)
 *
 * Signing in used to cost two dozen separate requests, each paying the
 * network's latency. Here they travel together. Each path is then asked of
 * THIS server over its own loopback address, with the caller's cookies, so it
 * passes through the whole application exactly as if the browser had asked
 * for it by itself — the same session, role checks, module switches, rate
 * limit and patient-access log. A batch can never read anything a single
 * request could not. Reads only (GET), this app's own /api paths only.
 */
const PATH_OK = /^\/api\/[A-Za-z0-9._~\-/]+(?:\?[A-Za-z0-9._~\-=&%+,:]*)?$/;
const MAX_PATHS = 40;
const FORWARDED = ["cookie", "authorization", "user-agent", "accept-language"] as const;

export function batchPathAllowed(p: unknown): p is string {
  return typeof p === "string" && p.length <= 300 && PATH_OK.test(p) && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(p) && !p.includes("//")
    && !/^\/api\/(?:batch|login|logout)(?:[/?]|$)/.test(p);
}

export function registerBatchRoutes(app: Express) {
  app.post("/api/batch", requireAuth, async (req, res) => {
    const paths = (req.body as { paths?: unknown } | undefined)?.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_PATHS || !paths.every(batchPathAllowed)) {
      return res.status(400).json({ error: "validation_error" });
    }
    const headers: Record<string, string> = { accept: "application/json" };
    for (const h of FORWARDED) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    // The inner requests arrive from this machine, so they say who the real
    // caller is the way a front door would (honoured only from a trusted peer).
    if (req.ip) headers["x-forwarded-for"] = req.ip;
    headers["x-forwarded-proto"] = req.protocol;
    if (typeof req.headers.host === "string") headers["x-forwarded-host"] = req.headers.host;
    const port = req.socket.localPort;
    if (!port) return res.status(503).json({ error: "batch_unavailable" });
    const base = `http://127.0.0.1:${port}`;
    const results = await Promise.all(
      (paths as string[]).map(async (url) => {
        try {
          const r = await fetch(base + url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(25_000) });
          const text = await r.text();
          let body: unknown = null;
          if (text) {
            try {
              body = JSON.parse(text);
            } catch {
              body = { error: "not_json" };
            }
          }
          return { status: r.status, body };
        } catch {
          return { status: 502, body: { error: "batch_read_failed" } };
        }
      }),
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ results });
  });
}
