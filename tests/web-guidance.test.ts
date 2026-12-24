/**
 * Web-platform hardening:
 *   - the live connection refuses a page on another origin
 *   - the public website is served under a policy with no inline script
 */
import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import supertest from "supertest";
import { createTestApp } from "./helpers.js";
import { originAllowed } from "../server/ws/index.js";

const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

describe("live connection origin", () => {
  it("admits the app's own page and clients that are not browsers", () => {
    expect(originAllowed(req({ host: "docturn.example" }))).toBe(true);
    expect(originAllowed(req({ host: "docturn.example", origin: "https://docturn.example" }))).toBe(true);
    expect(originAllowed(req({ host: "127.0.0.1:5000", origin: "http://127.0.0.1:5000" }))).toBe(true);
    expect(originAllowed(req({ host: "10.0.0.4:10000", "x-forwarded-host": "docturn.example", origin: "https://docturn.example" }))).toBe(true);
  });

  it("refuses another site, a look-alike host and a malformed origin", () => {
    expect(originAllowed(req({ host: "docturn.example", origin: "https://evil.example" }))).toBe(false);
    expect(originAllowed(req({ host: "docturn.example", origin: "https://docturn.example.evil.test" }))).toBe(false);
    expect(originAllowed(req({ host: "docturn.example", origin: "https://docturn.example:8443" }))).toBe(false);
    expect(originAllowed(req({ host: "docturn.example", origin: "null" }))).toBe(false);
    expect(originAllowed(req({ host: "docturn.example", origin: "not a url" }))).toBe(false);
  });

  it("admits an extra host only when it is listed", () => {
    const r = req({ host: "internal:10000", origin: "https://app.hospital.example" });
    expect(originAllowed(r)).toBe(false);
    process.env.WS_ALLOWED_ORIGINS = "other.example, app.hospital.example";
    try {
      expect(originAllowed(r)).toBe(true);
    } finally {
      delete process.env.WS_ALLOWED_ORIGINS;
    }
  });
});

describe("page policies", () => {
  it("serves the website with no inline script allowed, and its script as a file", async () => {
    const ctx = await createTestApp();
    const app = ctx.app;
    try {
    const home = await supertest(app).get("/home");
    expect(home.status).toBe(200);
    const csp = String(home.headers["content-security-policy"]);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("base-uri 'self'");
    expect(home.text).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(home.text).not.toMatch(/\son[a-z]+="/i);
    expect(home.text).toContain('<script src="/site/site.js" defer></script>');
    const js = await supertest(app).get("/site/site.js");
    expect(js.status).toBe(200);
    expect(String(js.headers["content-type"])).toMatch(/javascript/);
    } finally {
      await ctx.handle.close();
    }
  });
});

describe("one spelling per path", () => {
  it("refuses dot segments, doubled or encoded slashes and needlessly encoded letters", async () => {
    const { canonicalPath } = await import("../server/app.js");
    const run = (url: string) => {
      let status = 0, passed = false;
      const res = { setHeader() {}, status(s: number) { status = s; return this; }, type() { return this; }, send() { return this; } };
      canonicalPath({ originalUrl: url, url } as never, res as never, () => { passed = true; });
      return passed ? 200 : status;
    };
    for (const ok of ["/", "/home", "/site/site.js", "/api/patients/12?x=%2e%2e", "/.well-known/security.txt", "/api/users/a%20b", "/demo-access/abc.123.def-_", "/api/devices/https%3A%2F%2Fpush.example%2Fabc", "/api/x/%zz"]) {
      expect(run(ok), ok).toBe(200);
    }
    for (const bad of ["/site/../api-bridge.js", "/site/%2e%2e/api-bridge.js", "/site/..%2fapi-bridge.js", "//PatientBoard.jsx", "/./PatientBoard.jsx",
      "/PatientBoard%2Ejsx", "/api%2Dbridge.js", "/dist/..", "/a\\b", "/%zz", "/site/%00", "/api/public/../store.js", "/api/public/%2e%2e/store.js", "/api/health/..", "/API/public/.%2E/x"]) {
      expect(run(bad), bad).toBe(400);
    }
  });
});
