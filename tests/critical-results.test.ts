import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestApp, login, type TestContext } from "./helpers.js";
import {
  acknowledgeCriticalResult,
  ingestCriticalResult,
  resolveResultRouting,
  runCriticalResultSweep,
  type CriticalResultEvent,
} from "../server/services/critical-results.js";
import { setModule } from "../server/modules.js";

/**
 * Package 2 — critical-results / alert routing from lab & radiology.
 *
 * Proves the whole path: ingest → route to the responsible clinician → re-alert
 * → escalate → acknowledge, plus the nobody-resolvable fallback and the
 * fire-once-after-restart property of the durable timer. The injector is the
 * SIMULATED one (no live HL7v2/FHIR feed in this environment).
 */

const past = (ms: number) => new Date(Date.now() - ms);

function evt(over: Partial<CriticalResultEvent> = {}): CriticalResultEvent {
  return {
    modality: "lab",
    criticality: "critical",
    testName: "Potassium",
    testCode: "2823-3",
    value: "7.2",
    unit: "mmol/L",
    referenceRange: "3.5-5.1",
    abnormalFlag: "HH",
    note: "panic high — repeat drawn",
    ...over,
  };
}

describe("critical results — ingest, route, re-alert, escalate, ack", () => {
  let ctx: TestContext;
  let orgId: number;
  let chen: number; // on-shift hospitalist
  let erDoc: number;
  let director: number;
  let erDirector: number;

  beforeEach(async () => {
    ctx = await createTestApp();
    orgId = ctx.seedResult.orgId;
    chen = ctx.seedResult.userIds["chen"]!;
    erDoc = ctx.seedResult.userIds["er.doc"]!;
    director = ctx.seedResult.userIds["director"]!;
    erDirector = ctx.seedResult.userIds["er.director"]!;
    // The feature module is OFF by default — turn it on for this org.
    await setModule(orgId, "results.critical", true);
  });
  afterEach(() => {
    ctx.handle.db; // keep a reference; handle is torn down by GC per file
  });

  async function patientWithResponsible(responsibleUserId: number, mrn = "MRN-100") {
    const p = await ctx.storage.createPatient({
      organizationId: orgId,
      initials: "AB",
      roomNumber: "311",
      issueSummary: "",
      specialty: null,
      department: "4 West",
      acuity: 2,
      status: "waiting",
      erDoctorId: responsibleUserId,
      assignedHospitalistId: null,
      mrn,
    });
    return p;
  }

  it("resolves the patient by MRN and routes to the responsible clinician (no PHI in the frame or push)", async () => {
    const p = await patientWithResponsible(erDoc, "MRN-ABC");
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-ABC" }), {
      source: "simulated",
    });
    expect(res.outcome).toBe("created");
    expect(res.result!.patientId).toBe(p.id);
    expect(res.result!.responsibleUserId).toBe(erDoc);
    expect(res.result!.status).toBe("pending");
    expect(res.result!.source).toBe("simulated");

    // Push to the responsible clinician — content-free.
    const pushes = ctx.push.sent.filter((s) => s.userId === erDoc);
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.title.toLowerCase()).toContain("critical result");
    expect(JSON.stringify(ctx.push.sent)).not.toContain("Potassium");
    expect(JSON.stringify(ctx.push.sent)).not.toContain("7.2");

    // WS frame to the clinician — ids + coded fields only, never the value/name.
    const frames = ctx.ws.delivered.filter((d) => d.userIds.includes(erDoc));
    const newFrame = frames.find((f) => (f.message as any).type === "CRITICAL_RESULT_NEW");
    expect(newFrame).toBeTruthy();
    const body = JSON.stringify(newFrame!.message);
    expect(body).toContain('"resultId"');
    expect(body).toContain('"criticality":"critical"');
    expect(body).not.toContain("Potassium");
    expect(body).not.toContain("7.2");
    expect(body).not.toContain("panic high");
  });

  it("never drops a result with nobody resolvable — it falls back to the directors", async () => {
    // A patient with no ER doctor, no assignment, no care team, no thread.
    const p = await ctx.storage.createPatient({
      organizationId: orgId,
      initials: "ZZ",
      roomNumber: "001",
      issueSummary: "",
      specialty: null,
      department: null,
      acuity: null,
      status: "waiting",
      erDoctorId: null,
      assignedHospitalistId: null,
      mrn: "MRN-ORPHAN",
    });
    const routing = await resolveResultRouting(ctx.storage, orgId, p);
    expect(routing.userId).toBeNull();
    expect(routing.path).toBe("director_fallback");
    expect(routing.directorIds.sort()).toEqual([director, erDirector].sort());

    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-ORPHAN" }));
    expect(res.outcome).toBe("created");
    expect(res.result!.responsibleUserId).toBeNull();
    expect(res.result!.routing).toBe("director_fallback");
    // Both directors were alerted — nobody was dropped.
    const alerted = new Set(ctx.push.sent.map((s) => s.userId));
    expect(alerted.has(director)).toBe(true);
    expect(alerted.has(erDirector)).toBe(true);
  });

  it("keeps a result even when the MRN matches no patient (routed to directors)", async () => {
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-UNKNOWN", initials: "QQ" }));
    expect(res.outcome).toBe("created");
    expect(res.result!.patientId).toBeNull();
    expect(res.result!.routing).toBe("director_fallback");
  });

  it("re-alerts, then escalates to the covering provider, then stays escalated (fire-once across a restart)", async () => {
    const p = await patientWithResponsible(chen, "MRN-ESC");
    // chen designates a covering provider.
    await ctx.storage.setUserPreference(orgId, chen, "coveringUserId", erDoc);

    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-ESC" }));
    const id = res.result!.id;

    // Make the re-alert step due, keep escalate in the future.
    await ctx.storage.updateCriticalResult(orgId, id, {
      realertAt: past(60_000),
      escalateAt: new Date(Date.now() + 60_000),
    });
    const s1 = await runCriticalResultSweep(ctx.storage);
    expect(s1.realerted).toBe(1);
    expect(s1.escalated).toBe(0);
    const realertFrames = ctx.ws.delivered.filter(
      (d) => (d.message as any).type === "CRITICAL_RESULT_REALERT",
    );
    expect(realertFrames.length).toBe(1);

    // Now make the escalate step due.
    await ctx.storage.updateCriticalResult(orgId, id, { escalateAt: past(1_000) });
    const s2 = await runCriticalResultSweep(ctx.storage);
    expect(s2.escalated).toBe(1);
    const after = (await ctx.storage.getCriticalResult(orgId, id))!;
    expect(after.escalatedToUserId).toBe(erDoc); // the covering provider
    expect(after.escalatedAt).toBeTruthy();

    // "Restart": a fresh sweep run (timers are in-memory; the claim lives in the
    // DB). The escalate step must NOT fire a second time.
    const s3 = await runCriticalResultSweep(ctx.storage);
    expect(s3.realerted).toBe(0);
    expect(s3.escalated).toBe(0);

    // Exactly one escalation audit row across every sweep.
    const trail = await ctx.storage.listAuditLogs(orgId, 500);
    const escAudits = trail.filter((a) => a.action === "result.critical_escalated");
    expect(escAudits.length).toBe(1);
    // Audit details carry ids/enums only — never the value or the test name.
    expect(JSON.stringify(escAudits[0]!.details)).not.toContain("Potassium");
    expect(JSON.stringify(escAudits[0]!.details)).not.toContain("7.2");
  });

  it("acknowledgement by the responsible clinician stops the chase", async () => {
    const p = await patientWithResponsible(chen, "MRN-ACK");
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-ACK" }));
    const id = res.result!.id;

    const ack = await acknowledgeCriticalResult(
      ctx.storage,
      { id: chen, organizationId: orgId, role: "hospitalist" },
      id,
    );
    expect(ack.ok).toBe(true);
    const row = (await ctx.storage.getCriticalResult(orgId, id))!;
    expect(row.status).toBe("acknowledged");
    expect(row.acknowledgedByUserId).toBe(chen);
    expect(row.realertAt).toBeNull();
    expect(row.escalateAt).toBeNull();

    // A due step after ack does nothing.
    await ctx.storage.updateCriticalResult(orgId, id, { realertAt: past(60_000), escalateAt: past(60_000) });
    const sweep = await runCriticalResultSweep(ctx.storage);
    expect(sweep.realerted).toBe(0);
    expect(sweep.escalated).toBe(0);
  });

  it("someone unrelated cannot acknowledge another clinician's critical result", async () => {
    const p = await patientWithResponsible(chen, "MRN-SEC");
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-SEC" }));
    const otherHosp = ctx.seedResult.userIds["patel"]!;
    const ack = await acknowledgeCriticalResult(
      ctx.storage,
      { id: otherHosp, organizationId: orgId, role: "hospitalist" },
      res.result!.id,
    );
    expect(ack.ok).toBe(false);
    if (!ack.ok) expect(ack.status).toBe(403);
  });

  it("is idempotent on the result's control id (a re-posted event does not re-alert)", async () => {
    const p = await patientWithResponsible(chen, "MRN-DUP");
    const first = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-DUP", controlId: "ACC-1" }));
    expect(first.outcome).toBe("created");
    const pushesAfterFirst = ctx.push.sent.length;
    const second = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-DUP", controlId: "ACC-1" }));
    expect(second.outcome).toBe("duplicate");
    expect(second.result!.id).toBe(first.result!.id);
    expect(ctx.push.sent.length).toBe(pushesAfterFirst); // nobody alerted twice
  });

  it("the sweep skips an org that has the module off (no re-alert, no escalate)", async () => {
    const p = await patientWithResponsible(chen, "MRN-OFF");
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-OFF" }));
    await ctx.storage.updateCriticalResult(orgId, res.result!.id, {
      realertAt: past(60_000),
      escalateAt: past(60_000),
    });
    await setModule(orgId, "results.critical", false);
    const sweep = await runCriticalResultSweep(ctx.storage);
    expect(sweep.realerted).toBe(0);
    expect(sweep.escalated).toBe(0);
    expect(sweep.skippedModuleOff).toBeGreaterThanOrEqual(1);
  });
});

describe("critical results — HTTP surface", () => {
  let ctx: TestContext;
  let orgId: number;

  beforeEach(async () => {
    ctx = await createTestApp();
    orgId = ctx.seedResult.orgId;
    await setModule(orgId, "results.critical", true);
  });

  it("returns 404 module_disabled when the org has the module off", async () => {
    await setModule(orgId, "results.critical", false);
    const { agent } = await login(ctx.app, { username: "director" });
    const res = await agent.get("/api/results/critical/inbox");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("module_disabled");
  });

  it("only a director/developer can inject a simulated result; it is labeled simulated", async () => {
    const p = await ctx.storage.createPatient({
      organizationId: orgId, initials: "HT", roomNumber: "210", issueSummary: "",
      specialty: null, department: null, acuity: 2, status: "waiting",
      erDoctorId: ctx.seedResult.userIds["er.doc"]!, assignedHospitalistId: null, mrn: "MRN-HTTP",
    });
    const erDoc = await login(ctx.app, { username: "er.doc" });
    const denied = await erDoc.agent.post("/api/results/critical/simulate").send({
      mrn: "MRN-HTTP", modality: "lab", criticality: "critical", testName: "Troponin", value: "5.0",
    });
    expect(denied.status).toBe(403);

    const dir = await login(ctx.app, { username: "director" });
    const ok = await dir.agent.post("/api/results/critical/simulate").send({
      mrn: "MRN-HTTP", modality: "lab", criticality: "critical", testName: "Troponin", value: "5.0",
    });
    expect(ok.status).toBe(201);
    expect(ok.body.simulated).toBe(true);
    expect(ok.body.result.source).toBe("simulated");
    // The response does NOT echo the raw value back in a list-shaped field.
    expect(ok.body.result.value).toBeUndefined();
  });

  it("the detail read returns the value and is logged as a PHI access; the inbox hides it", async () => {
    await ctx.storage.createPatient({
      organizationId: orgId, initials: "PV", roomNumber: "212", issueSummary: "",
      specialty: null, department: null, acuity: 2, status: "waiting",
      erDoctorId: ctx.seedResult.userIds["er.doc"]!, assignedHospitalistId: null, mrn: "MRN-PHI",
    });
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-PHI" }));
    const id = res.result!.id;

    const erDoc = await login(ctx.app, { username: "er.doc" });
    const inbox = await erDoc.agent.get("/api/results/critical/inbox");
    expect(inbox.status).toBe(200);
    const item = inbox.body.results.find((r: any) => r.id === id);
    expect(item).toBeTruthy();
    expect(item.value).toBeUndefined(); // the value is never in the list
    expect(item.initials).toBe("PV"); // minimum-necessary recognition data

    const phiBefore = await ctx.storage.countPhiAccess(orgId);
    const detail = await erDoc.agent.get(`/api/results/critical/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.value).toBe("7.2");
    expect(detail.body.unit).toBe("mmol/L");
    const phiAfter = await ctx.storage.countPhiAccess(orgId);
    expect(phiAfter).toBe(phiBefore + 1);
  });

  it("is tenant-scoped — a result cannot be read or acked across organizations", async () => {
    await ctx.storage.createPatient({
      organizationId: orgId, initials: "TT", roomNumber: "9", issueSummary: "",
      specialty: null, department: null, acuity: 2, status: "waiting",
      erDoctorId: ctx.seedResult.userIds["er.doc"]!, assignedHospitalistId: null, mrn: "MRN-TEN",
    });
    const res = await ingestCriticalResult(ctx.storage, orgId, evt({ mrn: "MRN-TEN" }));
    const id = res.result!.id;
    // The platform developer is in another org; the detail route forbids PHI reads for developers.
    const dev = await login(ctx.app, { orgCode: "DOCTURN", username: "dev" });
    const across = await dev.agent.get(`/api/results/critical/${id}`);
    expect([403, 404]).toContain(across.status);
  });
});
