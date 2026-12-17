/**
 * Concurrent cross-user real-time smoke test.
 *
 * The jsdom UI smoke (scripts/ui-smoke.mjs) drives one browser session at a
 * time. This complements it by holding TWO live sessions open at once — an ER
 * physician and a hospitalist — each with its own session cookie and its own
 * WebSocket, and verifying the real-time handoffs actually cross between them:
 *   • presence, live ASSIGNMENT_CREATED, accept → census, bidirectional
 *     messaging delivery, and RBAC enforcement.
 *
 * Requires the dev server running on :3000 (npm run dev). Exits non-zero on any
 * failure so it can gate a release check.
 */
import WebSocket from "ws";

const BASE = process.env.BASE_URL || "http://localhost:3000";
let pass = 0, fail = 0;
const rec = (n, ok, d) => { console.log((ok ? "PASS  " : "FAIL  ") + n + (ok ? "" : "  ↳ " + d)); ok ? pass++ : fail++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function jar() {
  let c = "";
  return {
    get cookie() { return c; },
    async f(p, o = {}) {
      const h = Object.assign({ "Content-Type": "application/json" }, o.headers || {});
      if (c) h.Cookie = c;
      const r = await fetch(BASE + p, Object.assign({}, o, { headers: h }));
      const s = r.headers.get("set-cookie");
      if (s) c = s.split(";")[0];
      const t = await r.text();
      let j = null; try { j = t ? JSON.parse(t) : null; } catch {}
      return { status: r.status, json: j };
    },
  };
}
function openWs(cookie) {
  const got = [];
  const sock = new WebSocket(BASE.replace("http", "ws") + "/ws", { headers: { Cookie: cookie } });
  const ready = new Promise((res, rej) => { sock.on("open", res); sock.on("error", rej); });
  sock.on("message", (d) => { try { got.push(JSON.parse(d.toString())); } catch {} });
  return { sock, got, ready };
}
const login = (j, u) => j.f("/api/login", { method: "POST", body: JSON.stringify({ orgCode: "ISPN", username: u, password: "docturn" }) });

console.log("\n========== DocTurn concurrent cross-user smoke ==========\n");

const er = jar(), chen = jar();
await login(er, "er.doc");
await login(chen, "chen");
const erU = (await er.f("/api/user")).json, chenU = (await chen.f("/api/user")).json;
rec("two distinct users authenticated concurrently", erU.role === "er_doctor" && chenU.role === "hospitalist", erU.role + "/" + chenU.role);

const erWs = openWs(er.cookie), chenWs = openWs(chen.cookie);
await erWs.ready; await chenWs.ready; await wait(300);
rec("both users' WebSockets connect", erWs.got.some((e) => e.type === "CONNECTION_ESTABLISHED") && chenWs.got.some((e) => e.type === "CONNECTION_ESTABLISHED"));
{
  // Finding 142: the greeting carries the server's clock, so screens can time
  // STAT countdowns against it rather than a device clock that may be off.
  const hello = chenWs.got.find((e) => e.type === "CONNECTION_ESTABLISHED") || {};
  rec("greeting carries the server's time (for device-clock-proof countdowns)", typeof hello.serverTime === "number" && Math.abs(hello.serverTime - Date.now()) < 10_000, "serverTime=" + hello.serverTime);
}
rec("ER sees hospitalist presence online (cross-user)", erWs.got.some((e) => e.type === "USER_PRESENCE_CHANGED" && e.userId === chenU.id && e.online));

const hosps = (await er.f("/api/hospitalists")).json;
const chenProv = hosps.find((h) => h.userId === chenU.id);

// ER → hospitalist: manual admission delivered live.
let before = chenWs.got.length;
const erBefore = erWs.got.length;
const p = (await er.f("/api/patients", { method: "POST", body: JSON.stringify({ initials: "TT", roomNumber: "hall5", issueSummary: "GSW", acuity: 1 }) })).json;
const a = (await er.f("/api/assignments", { method: "POST", body: JSON.stringify({ patientId: p.id, mode: "manual", hospitalistId: chenProv.id }) })).json;
await wait(500);
rec("ER manual admission → Chen gets ASSIGNMENT_CREATED live", chenWs.got.slice(before).some((e) => e.type === "ASSIGNMENT_CREATED" && e.assignment && e.assignment.id === a.id));
// Findings 0/56: the web client alerts (sound, message, Dashboard count) on
// ASSIGNMENT_CREATED, so that frame must reach ONLY the hospitalist it is for.
rec("ASSIGNMENT_CREATED goes only to the targeted hospitalist (not the sender)", !erWs.got.slice(erBefore).some((e) => e.type === "ASSIGNMENT_CREATED"));
let pend = (await chen.f("/api/assignments/pending")).json;
rec("admission appears in Chen's pending", pend.some((x) => x.id === a.id), "ids=" + pend.map((x) => x.id));

// Hospitalist accepts → leaves pending, enters census.
const acc = await chen.f("/api/assignments/" + a.id + "/accept", { method: "PATCH", body: JSON.stringify({}) });
rec("hospitalist accepts", acc.status === 200 && acc.json.status === "accepted", "status=" + acc.status);
pend = (await chen.f("/api/assignments/pending")).json;
rec("accepted removed from pending", !pend.some((x) => x.id === a.id));
rec("accepted shows in Chen's census", (await chen.f("/api/assignments/my")).json.some((x) => x.id === a.id));

// Bidirectional messaging delivered live both ways.
const convo = (await er.f("/api/messaging/conversations", { method: "POST", body: JSON.stringify({ type: "direct", participantIds: [chenU.id] }) })).json;
before = chenWs.got.length;
const sent = await er.f("/api/messaging/send", { method: "POST", body: JSON.stringify({ conversationId: convo.id, content: "Bed ready for the GSW?" }) });
await wait(500);
rec("ER→Chen message delivered live (MESSAGE_RECEIVED)", chenWs.got.slice(before).some((e) => e.type === "MESSAGE_RECEIVED"), "send=" + sent.status);
rec("Chen sees the ER's message content", ((await chen.f("/api/messaging/conversations/" + convo.id + "/messages")).json || []).some((m) => /Bed ready/.test(m.content)));
before = erWs.got.length;
await chen.f("/api/messaging/send", { method: "POST", body: JSON.stringify({ conversationId: convo.id, content: "Bed 7 open." }) });
await wait(500);
rec("Chen→ER reply delivered live (bidirectional)", erWs.got.slice(before).some((e) => e.type === "MESSAGE_RECEIVED"));

// REAL typing indicator: Chen's typing_start relays to ER as user_typing (and
// never echoes back to Chen — the server excludes the sender).
before = erWs.got.length;
const chenBefore = chenWs.got.length;
chenWs.sock.send(JSON.stringify({ type: "typing_start", conversationId: convo.id, participantIds: convo.participantIds }));
await wait(400);
rec("typing_start relays to the peer as user_typing (real, not simulated)",
  erWs.got.slice(before).some((e) => e.type === "user_typing" && e.conversationId === convo.id && e.typing === true && e.userId === chenU.id));
rec("typing is not echoed back to the sender",
  !chenWs.got.slice(chenBefore).some((e) => e.type === "user_typing"));
chenWs.sock.send(JSON.stringify({ type: "typing_stop", conversationId: convo.id, participantIds: convo.participantIds }));
await wait(400);
rec("typing_stop relays too", erWs.got.slice(before).some((e) => e.type === "user_typing" && e.typing === false));

// STAT / priority messaging + acknowledgement.
before = chenWs.got.length;
const stat = await er.f("/api/messaging/send", { method: "POST", body: JSON.stringify({ conversationId: convo.id, content: "STAT: rapid response, bed 4", priority: "stat" }) });
rec("STAT message sends with priority=stat", stat.status === 201 && stat.json.priority === "stat", "status=" + stat.status + " pri=" + (stat.json || {}).priority);
await wait(400);
rec("STAT delivered live carries its priority", chenWs.got.slice(before).some((e) => e.type === "MESSAGE_RECEIVED" && e.message && e.message.priority === "stat"));
const statId = stat.json.id;
// Chen (recipient) sees it unacknowledged, then acknowledges it.
let cmsgs = (await chen.f("/api/messaging/conversations/" + convo.id + "/messages")).json || [];
let statRow = cmsgs.find((m) => m.id === statId) || {};
rec("recipient sees STAT unacknowledged (ackCount 0)", statRow.priority === "stat" && statRow.ackCount === 0 && statRow.acknowledgedByMe === false, "row=" + JSON.stringify({ p: statRow.priority, a: statRow.ackCount, m: statRow.acknowledgedByMe }));
before = erWs.got.length;
const ack = await chen.f("/api/messaging/messages/ack", { method: "POST", body: JSON.stringify({ messageIds: [statId] }) });
rec("acknowledge returns 204", ack.status === 204, "status=" + ack.status);
await wait(400);
rec("sender is notified of the ack live (MESSAGE_ACK)", erWs.got.slice(before).some((e) => e.type === "MESSAGE_ACK" && e.messageId === statId && e.userId === chenU.id));
const erMsgs = (await er.f("/api/messaging/conversations/" + convo.id + "/messages")).json || [];
rec("sender now sees ackCount=1 on the STAT", (erMsgs.find((m) => m.id === statId) || {}).ackCount === 1);
// Bad priority is rejected.
const bad = await er.f("/api/messaging/send", { method: "POST", body: JSON.stringify({ conversationId: convo.id, content: "x", priority: "nope" }) });
rec("invalid priority is rejected (400)", bad.status === 400, "status=" + bad.status);

// On-call role addressing: a director publishes a consult catalog whose on-call
// is given by DISPLAY NAME only; the server resolves that name to a real
// messageable userId in the org. ER then addresses the ROLE (not a named
// person), and the message reaches whoever holds it — live.
{
  const dirA = jar();
  await login(dirA, "director");
  const pref = await dirA.f("/api/org/preferences", { method: "PATCH", body: JSON.stringify({
    consultServices: [{ id: "cs-cardio", name: "Cardiology", onCall: { name: chenU.displayName, avatar: "NA" }, members: [] }],
  }) });
  rec("director publishes a consult on-call by display name", pref.status === 200, "status=" + pref.status);

  const targets = (await er.f("/api/messaging/on-call-targets")).json || [];
  rec("on-call targets all resolve to real userIds", targets.length > 0 && targets.every((t) => typeof t.userId === "number" && t.userId > 0),
    "targets=" + JSON.stringify(targets.map((t) => t.kind + ":" + t.userId)));
  rec("next-hospitalist role is exposed and resolves", targets.some((t) => t.kind === "next_hospitalist"));
  const cardio = targets.find((t) => t.kind === "consult_service" && t.userId === chenU.id);
  rec("consult on-call display name resolves → messageable userId", !!cardio && cardio.label === "On-call Cardiology", "t=" + JSON.stringify(cardio));

  if (cardio) {
    before = chenWs.got.length;
    const roleConvo = (await er.f("/api/messaging/conversations", { method: "POST", body: JSON.stringify({ type: "direct", name: cardio.label, participantIds: [cardio.userId] }) })).json;
    // The role label is the CALLER's addressing context, not a shared title
    // (A.CON-MIN-15): a direct thread is served with name null — each side
    // falls back to the other person's name — and the label as addressedAs.
    // One direct thread per pair: ER ↔ Chen already have one (above), so
    // addressing Chen through a role returns THAT thread — never a second,
    // split history — and still never a shared role title.
    rec("on-call conversation reuses the pair's existing direct thread (no duplicate, no shared role name)",
      !!roleConvo && roleConvo.id === convo.id && roleConvo.name === null,
      "id=" + (roleConvo && roleConvo.id) + " existing=" + (convo && convo.id) + " name=" + (roleConvo && roleConvo.name));
    const chenView = ((await chen.f("/api/messaging/conversations")).json || []).find((c) => roleConvo && c.id === roleConvo.id);
    rec("the on-call holder never sees a thread titled after the role", !!chenView && chenView.name === null,
      "name=" + (chenView && chenView.name));
    await er.f("/api/messaging/send", { method: "POST", body: JSON.stringify({ conversationId: roleConvo.id, content: "On-call Cardiology, please advise" }) });
    await wait(400);
    rec("messaging a resolved on-call role reaches the holder live", chenWs.got.slice(before).some((e) => e.type === "MESSAGE_RECEIVED"));
  }
}

// Decline visibility: ER routes a fresh patient to Chen, Chen declines — the ER
// must SEE the decline live and in its sent feed (and the auto-reroute).
const patelH = hosps.find((h) => h.specialty && h.userId && h.id !== chenProv.id);
const p2 = (await er.f("/api/patients", { method: "POST", body: JSON.stringify({ initials: "DC", roomNumber: "7", issueSummary: "AKI", acuity: 2 }) })).json;
const a2 = (await er.f("/api/assignments", { method: "POST", body: JSON.stringify({ patientId: p2.id, mode: "manual", hospitalistId: chenProv.id }) })).json;
await wait(300);
before = erWs.got.length;
await chen.f("/api/assignments/" + a2.id + "/reject", { method: "PATCH" });
await wait(500);
rec("ER sees the decline live (ASSIGNMENT_UPDATED)", erWs.got.slice(before).some((e) => e.type === "ASSIGNMENT_UPDATED"));
let erSent = (await er.f("/api/assignments/sent")).json;
rec("ER sent feed records the decline", (erSent.find((x) => x.id === a2.id) || {}).status !== "pending", "status=" + ((erSent.find((x) => x.id === a2.id) || {}).status));

// ER re-routes their patient to a different hospitalist (own-patient reassign).
const reroute = erSent.find((x) => x.patientId === p2.id && x.status === "pending");
if (reroute && patelH) {
  const re = await er.f("/api/assignments/" + reroute.id + "/reassign", { method: "PATCH", body: JSON.stringify({ hospitalistId: patelH.id, expectedStatus: "pending" }) });
  rec("ER can re-route their own patient", re.status === 200, "status=" + re.status);
}

// Director reassign reaches the new hospitalist live.
const dir = jar();
await login(dir, "director");
const p3 = (await er.f("/api/patients", { method: "POST", body: JSON.stringify({ initials: "DR", roomNumber: "9", issueSummary: "obs", acuity: 3 }) })).json;
const a3 = (await er.f("/api/assignments", { method: "POST", body: JSON.stringify({ patientId: p3.id, mode: "manual", hospitalistId: patelH.id }) })).json;
await wait(300); before = chenWs.got.length;
const board = (await dir.f("/api/patient-board")).json;
const row = board.find((b) => b.patient.id === p3.id);
rec("board row exposes assignmentId for reassign", !!(row && row.assignmentId === a3.id));
await dir.f("/api/assignments/" + a3.id + "/reassign", { method: "PATCH", body: JSON.stringify({ hospitalistId: chenProv.id, expectedStatus: "pending" }) });
await wait(500);
rec("director reassign reaches the hospitalist live", chenWs.got.slice(before).some((e) => e.type === "ASSIGNMENT_CREATED"));

// Reassign AFTER acceptance — a real handoff (not just while still routing).
const p4 = (await er.f("/api/patients", { method: "POST", body: JSON.stringify({ initials: "HF", roomNumber: "12", issueSummary: "handoff", acuity: 3 }) })).json;
const a4 = (await er.f("/api/assignments", { method: "POST", body: JSON.stringify({ patientId: p4.id, mode: "manual", hospitalistId: chenProv.id }) })).json;
await wait(150); await chen.f("/api/assignments/" + a4.id + "/accept", { method: "PATCH" }); await wait(150);
const handoff = patelH ? await dir.f("/api/assignments/" + a4.id + "/reassign", { method: "PATCH", body: JSON.stringify({ hospitalistId: patelH.id, expectedStatus: "accepted" }) }) : { status: 0 };
rec("director can reassign an ACCEPTED patient (handoff, not 'no longer routing')", handoff.status === 200, "status=" + handoff.status);
await wait(400);
rec("the previous hospitalist is told the patient was moved off their census", chenWs.got.some((e) => e.type === "ADMISSION_MOVED" && e.direction === "from"));
// The ER physician may not move an accepted patient (finding 2).
const p5 = (await er.f("/api/patients", { method: "POST", body: JSON.stringify({ initials: "EM", roomNumber: "13", issueSummary: "move", acuity: 3 }) })).json;
const a5 = (await er.f("/api/assignments", { method: "POST", body: JSON.stringify({ patientId: p5.id, mode: "manual", hospitalistId: chenProv.id }) })).json;
await wait(150); await chen.f("/api/assignments/" + a5.id + "/accept", { method: "PATCH" }); await wait(150);
const erMove = await er.f("/api/assignments/" + a5.id + "/reassign", { method: "PATCH", body: JSON.stringify({ hospitalistId: patelH ? patelH.id : chenProv.id, expectedStatus: "accepted" }) });
rec("ER physician cannot move an ACCEPTED patient to another hospitalist", erMove.status === 403, "status=" + erMove.status);

// RBAC: hospitalist cannot perform the ER-only action.
const forbidden = await chen.f("/api/assignments", { method: "POST", body: JSON.stringify({ patientId: p.id, mode: "manual", hospitalistId: chenProv.id }) });
rec("RBAC: hospitalist blocked from ER-only action", forbidden.status === 403, "status=" + forbidden.status);

erWs.sock.close(); chenWs.sock.close();
console.log("\n" + pass + " passed, " + fail + " failed, " + (pass + fail) + " total\n");
process.exit(fail ? 1 : 0);
