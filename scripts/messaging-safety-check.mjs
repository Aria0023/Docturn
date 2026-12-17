/**
 * Messaging safety check (real Chromium, real server, several signed-in people).
 *
 * Reproduces each defect a multi-user simulation found in secure messaging and
 * proves the fix in the REAL app — nothing is mocked:
 *
 *   H1  a draft / STAT priority typed for one doctor never rides along to another
 *   H2  you cannot message yourself (picker, action, server)
 *   H3  the sender sees the REAL escalation outcome — who got it, or that nobody did
 *   H4  a STAT arriving while you are on another screen pins a red banner
 *       (desktop + phone) until acknowledged — with no message text in it
 *   M3  opening a thread shows the unacknowledged STAT and its Acknowledge button
 *   H5  sign-out closes that session's sockets and drops its other tabs to sign-in
 *   H6  everyone in the organization can be messaged; a real "New group" flow
 *   H7  group bubbles say who wrote them; details lists the members
 *   M1/M2  a deactivated recipient is refused; Sent → Delivered → Read are honest
 *   M4  reading on one device clears the badge on the reader's other device
 *   M5  a template placeholder ({room}) blocks Send until replaced
 *   M8  the typing indicator survives a follow-up started right after a send
 *   M9  phone Back returns to the list; install nudges are hidden in a thread
 *   M10 a routine push never replaces a STAT push
 *   L2 / L4 / L6 / L8  multi-line composer, offline pill, no auto-open, own DND
 *
 * Usage: start a seeded synthetic server with RATE_LIMIT=off and SHORT STAT
 * timings (the escalation steps are waited for):
 *   STAT_REALERT_MS=4000 STAT_ESCALATE_MS=8000 PORT=9953 … npx tsx server/index.ts
 *   BASE_URL=http://127.0.0.1:9953 node scripts/messaging-safety-check.mjs
 * Prints "pass=N fail=M" and exits non-zero on any failure.
 */
import { chromium } from "playwright-core";
import { WebSocket as NodeWs } from "ws";

const BASE = process.env.BASE_URL || "http://127.0.0.1:3000";
const CHROME = process.env.CHROME_PATH || "/opt/pw-browsers/chromium";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const RUN = Date.now().toString(36);

const results = [];
const rec = (name, ok, note = "") => {
  results.push({ name, ok: !!ok });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (note ? "  ↳ " + String(note).slice(0, 300) : ""));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000, step = 120) => {
  const end = Date.now() + ms;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
};

// ---- node-side API sessions -------------------------------------------------
async function session(username, orgCode = "ISPN") {
  const r = await fetch(BASE + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgCode, username, password: "docturn" }) });
  if (!r.ok) throw new Error(`login ${username}: ${r.status}`);
  const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const me = await r.json();
  const call = async (method, path, body) => {
    const res = await fetch(BASE + path, { method, headers: Object.assign({ cookie }, body !== undefined ? { "content-type": "application/json" } : {}), body: body !== undefined ? JSON.stringify(body) : undefined });
    const t = await res.text();
    let d = null;
    try { d = t ? JSON.parse(t) : null; } catch { d = t; }
    return { status: res.status, body: d };
  };
  return { me, call, cookie };
}
async function directWith(s, otherId) {
  return (await s.call("POST", "/api/messaging/conversations", { type: "direct", participantIds: [otherId] })).body;
}
const send = (s, conversationId, content, priority = "routine") => s.call("POST", "/api/messaging/send", { conversationId, content, priority });
// The organization's audit trail as the director exports it (CSV): its distinct actions.
async function auditActions() {
  const csv = String((await api.director.call("GET", "/api/audit/export?trail=audit&scope=org")).body || "");
  return [...new Set(csv.match(/\b[a-z_]+\.[a-z_.]+\b/g) || [])];
}
const thread = async (s, id) => (await s.call("GET", `/api/messaging/conversations/${id}/messages?limit=200`)).body || [];

// ---- browser helpers --------------------------------------------------------
const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
const ctxFor = (kind) => browser.newContext(kind === "phone"
  ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: UA }
  : { viewport: { width: 1280, height: 800 } });
async function open(ctx) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  page.on("dialog", (d) => d.accept().catch(() => {}));
  return page;
}
async function signIn(page, user, role) {
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.waitForFunction(() => window.DT && window.DT.actions && window.DT.actions.login);
  await page.evaluate(([role, user]) => window.DT.actions.login(role, "ISPN", user, "docturn"), [role, user]);
  await page.waitForFunction((u) => { const s = window.DT.getState(); return !!(s.session && s.session.user === u); }, user, { timeout: 20000 });
  await sleep(1200);
}
const nav = async (page, id) => { await page.evaluate((id) => window.DT.actions.setNav(id), id); await sleep(600); };
const row = (page, name) => page.locator("[data-convo-row]", { hasText: name }).first();
const box = (page) => page.locator('textarea[aria-label="Message"]');
const prio = (page, label) => page.locator('[data-priority-row] [role="radio"]', { hasText: label }).first();
const checked = (page, label) => prio(page, label).getAttribute("aria-checked");
const bubbleInfo = (page, text) => page.evaluate((t) => {
  const el = [...document.querySelectorAll("[data-message]")].find((m) => (m.textContent || "").includes(t));
  if (!el) return null;
  const r = el.querySelector("[data-receipt]");
  const c = el.querySelector("[data-stat-clock]");
  return { receipt: r ? r.getAttribute("data-receipt") : null, receiptText: r ? r.textContent : null, clock: c ? c.textContent : null, escalation: c ? c.getAttribute("data-escalation") : null, text: el.textContent };
}, text);

const api = {
  chen: await session("chen"), patel: await session("patel"), director: await session("director"),
  er: await session("er.doc"), nurse: await session("nurse"), lopez: await session("lopez"), wu: await session("wu"),
};
const NAME = { chen: api.chen.me.displayName, patel: api.patel.me.displayName, er: api.er.me.displayName, nurse: api.nurse.me.displayName, director: api.director.me.displayName, wu: api.wu.me.displayName, lopez: api.lopez.me.displayName };
// A clean slate for what this run controls: nobody covers chen yet.
await api.chen.call("PATCH", "/api/settings/me", { key: "coveringUserId", value: null });
await api.chen.call("PATCH", "/api/settings/me", { key: "dnd", value: false });

// Re-runnable: anything still owed an acknowledgement from an earlier run is acknowledged.
for (const who of [api.chen, api.patel]) {
  const owed = ((await who.call("GET", "/api/messaging/conversations")).body || []).flatMap((c) => (c.statPending || []).map((p) => p.messageId));
  if (owed.length) await who.call("POST", "/api/messaging/messages/ack", { messageIds: owed });
}
const cChenEr = await directWith(api.chen, api.er.me.id);
const cChenPatel = await directWith(api.chen, api.patel.me.id);
const cChenWu = await directWith(api.chen, api.wu.me.id);
const cChenNurse = await directWith(api.chen, api.nurse.me.id);
await send(api.er, cChenEr.id, "seed from Reyes " + RUN);
await send(api.patel, cChenPatel.id, "seed from Grant " + RUN);
await send(api.chen, cChenWu.id, "seed to Wu " + RUN);

const chenCtx = await ctxFor("desktop");
const chen = await open(chenCtx);
await signIn(chen, "chen", "hospitalist");

// ── L6: entering Messages on a desktop opens nothing and marks nothing read ──
{
  await nav(chen, "messages");
  await chen.waitForSelector("[data-convo-row]");
  await sleep(700);
  const none = await chen.locator("[data-no-thread]").count();
  const unread = await row(chen, NAME.er).locator("[data-unread-badge]").count();
  const serverUnread = ((await api.chen.call("GET", "/api/messaging/conversations")).body || []).find((c) => c.id === cChenEr.id).unreadCount;
  rec("L6 desktop: entering Messages opens no thread and leaves unread messages unread", none === 1 && unread === 1 && serverUnread >= 1, `noThread=${none} badge=${unread} serverUnread=${serverUnread}`);
}

// ── H1: draft + STAT never cross threads ─────────────────────────────────────
{
  const order = "Start heparin drip per protocol " + RUN;
  await row(chen, NAME.er).click();
  await box(chen).waitFor();
  await prio(chen, "STAT").click();
  const to = await chen.locator("[data-stat-recipient]").textContent().catch(() => "");
  rec("H1 with STAT selected the composer says who it goes to", /STAT to:/.test(to) && to.includes(NAME.er), to);
  await box(chen).click();
  await chen.keyboard.type(order, { delay: 2 });
  const before = (await thread(api.patel, cChenPatel.id)).length;
  await row(chen, NAME.patel).click();
  await sleep(400);
  const carried = await box(chen).inputValue();
  const stat = await checked(chen, "STAT");
  const routine = await checked(chen, "Routine");
  const toLine = await chen.locator("[data-stat-recipient]").count();
  rec("H1 switching threads: the other doctor's box is empty", carried === "", JSON.stringify(carried));
  rec("H1 switching threads: priority is Routine again (no STAT, no 'STAT to' line)", stat === "false" && routine === "true" && toLine === 0, `stat=${stat} routine=${routine} toLine=${toLine}`);
  await box(chen).click();
  await chen.keyboard.press("Enter");
  await sleep(700);
  const after = await thread(api.patel, cChenPatel.id);
  rec("H1 pressing Enter in the second thread sends NOTHING of the first thread's draft", after.length === before && !after.some((m) => m.content.includes("heparin")), `before=${before} after=${after.length}`);
  const hello = "hello sara " + RUN;
  await chen.keyboard.type(hello, { delay: 2 });
  await chen.keyboard.press("Enter");
  const got = await until(async () => (await thread(api.patel, cChenPatel.id)).find((m) => m.content === hello));
  rec("H1 a message typed in the second thread goes there as Routine", !!got && got.priority === "routine", got ? got.priority : "not received");
  await row(chen, NAME.er).click();
  await sleep(400);
  const kept = await box(chen).inputValue();
  const statBack = await checked(chen, "STAT");
  rec("H1 the first thread still holds ITS draft; priority must be chosen again", kept === order && statBack === "false", `draft=${JSON.stringify(kept)} stat=${statBack}`);
  const stored = await chen.evaluate(() => { let all = ""; for (const st of [localStorage, sessionStorage]) for (let i = 0; i < st.length; i++) all += st.getItem(st.key(i)); return all.includes("heparin"); });
  rec("H1 the draft is held in memory only (not in localStorage / sessionStorage)", stored === false);
  const erGot = (await thread(api.er, cChenEr.id)).some((m) => m.content.includes("heparin"));
  rec("H1 nothing was sent to the first doctor either until Send is pressed", !erGot);
  await box(chen).fill("");
}

// ── M5: a template placeholder blocks Send ───────────────────────────────────
{
  await row(chen, NAME.patel).click();
  await box(chen).fill("Bed ready in {room} " + RUN);
  await sleep(200);
  const warn = await chen.locator("[data-placeholder-warning]").textContent().catch(() => "");
  const before = (await thread(api.patel, cChenPatel.id)).length;
  await box(chen).click();
  await chen.keyboard.press("Enter");
  await chen.locator("[data-send] button, button[data-send]").first().click({ force: true }).catch(() => {});
  await sleep(600);
  const after = (await thread(api.patel, cChenPatel.id)).length;
  rec("M5 a {placeholder} in the draft is called out and nothing is sent (Enter or Send)", warn.includes("{room}") && after === before && (await box(chen).inputValue()).includes("{room}"), `warn=${warn} before=${before} after=${after}`);
  await chen.locator('[data-placeholder="{room}"]').click();
  await chen.keyboard.type("6 West");
  await sleep(150);
  const gone = await chen.locator("[data-placeholder-warning]").count();
  await chen.keyboard.press("End");
  await chen.keyboard.press("Enter");
  const sent = await until(async () => (await thread(api.patel, cChenPatel.id)).find((m) => m.content.includes("Bed ready in 6 West")));
  rec("M5 tapping the placeholder selects it; once replaced the message sends", gone === 0 && !!sent, sent ? sent.content : "not sent");
}

// ── L2: multi-line composer ──────────────────────────────────────────────────
{
  await box(chen).click();
  await chen.keyboard.type("line one " + RUN);
  await chen.keyboard.down("Shift"); await chen.keyboard.press("Enter"); await chen.keyboard.up("Shift");
  await chen.keyboard.type("line two");
  const draft = await box(chen).inputValue();
  await chen.keyboard.press("Enter");
  const m = await until(async () => (await thread(api.patel, cChenPatel.id)).find((x) => x.content.startsWith("line one " + RUN)));
  const ws = await chen.evaluate((t) => { const el = [...document.querySelectorAll("[data-message] div")].find((d) => d.children.length === 0 && (d.textContent || "").startsWith(t)); return el ? getComputedStyle(el).whiteSpace : null; }, "line one " + RUN);
  rec("L2 Shift+Enter makes a new line, Enter sends, and the line break is kept", draft.includes("\n") && !!m && m.content === "line one " + RUN + "\nline two" && ws === "pre-wrap", `draft=${JSON.stringify(draft)} stored=${m ? JSON.stringify(m.content) : null} ws=${ws}`);
}

// ── H2 + H6: the picker — never yourself, everyone else, with roles ──────────
let groupId = null;
{
  await chen.locator('button[aria-label="New message"]').first().click();
  await chen.waitForSelector("[data-person]");
  const people = await chen.evaluate(() => [...document.querySelectorAll("[data-person]")].map((b) => ({ id: Number(b.getAttribute("data-person")), role: b.getAttribute("data-person-role"), text: b.textContent })));
  rec("H2 the new-message picker does not list me", !people.some((p) => p.id === api.chen.me.id || p.text.includes(NAME.chen)), `${people.length} people`);
  const roles = new Set(people.map((p) => p.role));
  const nurseRow = people.find((p) => p.id === api.nurse.me.id);
  rec("H6 the picker lists every role — hospitalists, ER physicians, directors and staff", ["hospitalist", "er_doctor", "director", "er_director", "staff"].every((r) => roles.has(r)), [...roles].join(","));
  rec("H6 each person shows a role / title (the charge nurse is findable)", !!nurseRow && /Staff/.test(nurseRow.text) && /nurse/i.test(nurseRow.text), nurseRow ? nurseRow.text : "nurse missing");
  // The action itself refuses a conversation with myself (it used to open someone else's thread).
  await chen.locator("[data-thread-pane] button", { hasText: "Close" }).first().click();
  await row(chen, NAME.er).click();
  const activeBefore = await chen.evaluate(() => window.DT.getState().__activeConvo);
  await chen.evaluate((id) => window.DT.actions.startConversation({ userId: id, name: "me" }), api.chen.me.id);
  await sleep(700);
  const st = await chen.evaluate(() => ({ active: window.DT.getState().__activeConvo, toast: (window.DT.getState().__toast || {}).title }));
  rec("H2 asking for a conversation with myself opens nothing (and says why)", st.active === activeBefore && /you/i.test(st.toast || ""), JSON.stringify(st));
  const self = await api.chen.call("POST", "/api/messaging/conversations", { type: "direct", participantIds: [api.chen.me.id] });
  rec("H2 the server refuses a thread with only yourself", self.status === 400 && self.body.error === "no_recipients", `${self.status} ${JSON.stringify(self.body)}`);
  const dup = await api.chen.call("POST", "/api/messaging/conversations", { type: "direct", participantIds: [api.er.me.id] });
  rec("M6 asking for a direct thread that exists returns it (no duplicate)", dup.status === 200 && dup.body.id === cChenEr.id, `${dup.status} id=${dup.body && dup.body.id}`);
  const big = await api.chen.call("POST", "/api/messaging/send", { conversationId: 2 ** 40, content: "x" });
  const long = await api.chen.call("POST", "/api/messaging/conversations", { type: "group", name: "x".repeat(500), participantIds: [api.patel.me.id, api.er.me.id] });
  const three = await api.chen.call("POST", "/api/messaging/conversations", { type: "direct", participantIds: [api.patel.me.id, api.er.me.id] });
  const zw = await send(api.chen, cChenEr.id, "\u200B\u200D\uFEFF");
  const bc = await api.director.call("POST", "/api/broadcasts", { message: "x".repeat(900000), severity: "info" });
  rec("M7/L1 validation: id beyond int range 400, 500-char group name 400, 3-person 'direct' 400, zero-width-only message 400, 900 KB broadcast refused",
    big.status === 400 && long.status === 400 && three.status === 400 && zw.status === 400 && bc.status >= 400 && bc.status < 500, [big.status, long.status, three.status, zw.status, bc.status].join(","));

  // Directory lists everyone as well.
  await nav(chen, "directory");
  const inDir = await until(() => chen.evaluate((id) => !!document.querySelector('[data-org-person="' + id + '"]'), api.nurse.me.id), 6000);
  rec("H6 the Directory lists non-hospitalist staff too (the charge nurse)", !!inDir);

  // New group: name, pick members, create.
  await nav(chen, "messages");
  await chen.locator('button[aria-label="New message"]').first().click();
  await chen.locator("[data-new-group-toggle] button").click();
  const gname = "ED huddle " + RUN;
  await chen.locator("[data-group-name]").fill(gname);
  const maxLen = await chen.locator("[data-group-name]").getAttribute("maxlength");
  await chen.locator('[data-person="' + api.patel.me.id + '"]').click();
  const oneOnly = await chen.locator("[data-group-create] button").isDisabled();
  await chen.locator('[data-person="' + api.nurse.me.id + '"]').click();
  await chen.locator("[data-group-create] button").click();
  const created = await until(async () => ((await api.chen.call("GET", "/api/messaging/conversations")).body || []).find((c) => c.type === "group" && c.name === gname));
  groupId = created ? created.id : null;
  const opened = await until(() => chen.evaluate((n) => !!document.querySelector("[data-composer]") && [...document.querySelectorAll("[data-thread-pane] div")].some((d) => d.children.length === 0 && d.textContent === n), gname));
  rec("H6 New group: name (max 80) + at least two members → the group exists on the server and opens", !!created && maxLen === "80" && oneOnly === true && !!opened && created.participantIds.length === 3 && created.createdByUserId === api.chen.me.id, created ? JSON.stringify({ id: created.id, n: created.participantIds.length, by: created.createdByUserId }) : "not created");
}

// ── H7: who wrote what, and who is in the group ──────────────────────────────
if (groupId != null) {
  await send(api.patel, groupId, "from sara " + RUN);
  await send(api.nurse, groupId, "from riley " + RUN);
  const seen = await until(() => chen.evaluate((run) => {
    const who = (t) => { const el = [...document.querySelectorAll("[data-message]")].find((m) => (m.textContent || "").includes(t)); const s = el && el.querySelector("[data-sender]"); return s ? s.textContent : null; };
    const a = who("from sara " + run), b = who("from riley " + run);
    return a && b ? { a, b } : null;
  }, RUN));
  rec("H7 each group bubble that is not mine names its sender and their role", !!seen && seen.a.includes(NAME.patel) && seen.b.includes(NAME.nurse) && /nurse|Staff/i.test(seen.b) && seen.a.length > NAME.patel.length, JSON.stringify(seen));
  await send(api.chen, groupId, "mine " + RUN);
  await sleep(500);
  const own = await chen.evaluate((t) => { const el = [...document.querySelectorAll("[data-message]")].find((m) => (m.textContent || "").includes(t)); return el ? !!el.querySelector("[data-sender]") : null; }, "mine " + RUN);
  rec("H7 my own bubbles carry no sender line", own === false, String(own));

  await chen.locator("[data-thread-details] button").click();
  const members = await until(() => chen.evaluate(() => { const rows = [...document.querySelectorAll("[data-member]")]; return rows.length ? rows.map((r) => r.textContent) : null; }));
  rec("H7 conversation details lists the members with their roles", !!members && members.length === 3 && members.some((t) => t.includes(NAME.nurse) && /Staff/.test(t)) && members.some((t) => /created this group/.test(t)), JSON.stringify(members));
  // Add / remove through the UI (creator).
  await chen.locator("[data-member-add-toggle] button").click();
  await chen.locator('[data-member-add="' + api.er.me.id + '"]').click();
  const added = await until(async () => ((await api.chen.call("GET", `/api/messaging/conversations/${groupId}/members`)).body.members || []).some((m) => m.userId === api.er.me.id));
  const erSees = (await api.er.call("GET", `/api/messaging/conversations/${groupId}/messages`)).status;
  rec("H6 the creator adds a member from details; the new member can open the group", !!added && erSees === 200, `added=${!!added} erStatus=${erSees}`);
  await chen.locator('[data-member-remove="' + api.er.me.id + '"]').click();
  const removed = await until(async () => !((await api.chen.call("GET", `/api/messaging/conversations/${groupId}/members`)).body.members || []).some((m) => m.userId === api.er.me.id));
  const erGone = (await api.er.call("GET", `/api/messaging/conversations/${groupId}/messages`)).status;
  rec("H6 the creator removes a member; they lose the group at once", !!removed && erGone === 403, `removed=${!!removed} erStatus=${erGone}`);
  const byMember = await api.patel.call("POST", `/api/messaging/conversations/${groupId}/members`, { userId: api.lopez.me.id });
  const byOutsider = await api.lopez.call("GET", `/api/messaging/conversations/${groupId}/members`);
  const actions = await auditActions();
  rec("H6 server-enforced: a plain member cannot add (403); a non-member sees nothing (404)", byMember.status === 403 && byOutsider.status === 404, `${byMember.status},${byOutsider.status}`);
  rec("H6 group changes are audited (created / member added / member removed)", ["conversation.group_created", "conversation.member_added", "conversation.member_removed"].every((x) => actions.includes(x)), actions.join(",") || "no audit rows visible");
  await chen.locator("[data-thread-details] button").click();
}

// ── M1 / M2: honest delivery ─────────────────────────────────────────────────
{
  await row(chen, NAME.nurse).click().catch(() => {});
  if (!(await box(chen).count())) { await chen.evaluate((id) => window.DT.actions.startConversation({ userId: id, name: "x" }), api.nurse.me.id); await box(chen).waitFor(); }
  await sleep(300);
  const t = "Receipt probe " + RUN;
  await box(chen).fill(t);
  await chen.keyboard.press("Enter");
  await until(async () => { const b = await bubbleInfo(chen, t); return b && b.receipt && b.receipt !== "sending"; });
  await sleep(600);
  const first = await bubbleInfo(chen, t);
  rec("M2 a message nobody's device has received reads Sent — not Delivered", !!first && first.receipt === "sent" && /Sent/.test(first.receiptText || ""), JSON.stringify(first && { r: first.receipt, t: first.receiptText }));
  // The nurse's device fetches her messages → delivered, live.
  await api.nurse.call("GET", "/api/messaging/conversations");
  const delivered = await until(async () => { const b = await bubbleInfo(chen, t); return b && b.receipt === "delivered" ? b : null; }, 6000);
  rec("M2 it turns Delivered when the recipient's device actually receives it (live)", !!delivered, JSON.stringify(await bubbleInfo(chen, t)));
  const mid = (await thread(api.nurse, cChenNurse.id)).find((m) => m.content === t).id;
  await api.nurse.call("POST", "/api/messaging/messages/mark-read", { messageIds: [mid] });
  const read = await until(async () => { const b = await bubbleInfo(chen, t); return b && b.receipt === "read" ? b : null; }, 6000);
  rec("M2 …and Read when they read it", !!read);

  // Deactivated recipient: refused, and shown as not sent.
  const off = await api.director.call("POST", `/api/accounts/${api.wu.me.id}/deactivate`);
  const direct = await send(api.chen, cChenWu.id, "are you there " + RUN);
  rec("M1 the server refuses a direct message to a deactivated account (409)", off.status < 300 && direct.status === 409 && direct.body.error === "recipient_deactivated", `${off.status} / ${direct.status} ${JSON.stringify(direct.body)}`);
  await row(chen, NAME.wu).click();
  await box(chen).fill("ping wu " + RUN);
  await chen.keyboard.press("Enter");
  const failed = await until(async () => { const b = await bubbleInfo(chen, "ping wu " + RUN); return b && b.receipt === "failed" ? b : null; }, 6000);
  rec("M1 in the app it is shown as Not sent, with the reason", !!failed && /deactivated/i.test(failed.text), failed ? failed.text.slice(0, 160) : "no failed bubble");
  await chen.locator('button[aria-label="New message"]').first().click();
  await chen.waitForSelector("[data-person]");
  // (The picker re-reads the people list from the server each time it opens.)
  const wuGone = await until(async () => (await chen.locator('[data-person="' + api.wu.me.id + '"]').count()) === 0, 5000);
  rec("H6 a deactivated account is not offered in the picker", !!wuGone);
  await chen.locator("[data-thread-pane] button", { hasText: "Close" }).first().click();
  await api.director.call("POST", `/api/accounts/${api.wu.me.id}/reactivate`);
}

// ── M8: typing indicator right after a send ──────────────────────────────────
const erCtx = await ctxFor("desktop");
const er = await open(erCtx);
await signIn(er, "er.doc", "er_doctor");
{
  await nav(er, "messages");
  await row(er, NAME.chen).click();
  await box(er).waitFor();
  await row(chen, NAME.er).click();
  await sleep(500);
  await box(er).click();
  await er.keyboard.type("first " + RUN, { delay: 15 });
  await er.keyboard.press("Enter");
  await er.keyboard.type("and the follow-up", { delay: 20 }); // starts well inside 500 ms of the send
  const typing = await until(() => chen.evaluate(() => { const c = window.DT.getState().conversations.find((x) => x.typing); return !!c; }), 2500, 50);
  rec("M8 the typing indicator shows for a follow-up started right after sending", !!typing);
  await box(er).fill("");
}

// ── H4 / M3: STAT banner on every screen, desktop and phone ──────────────────
const patelCtx = await ctxFor("phone");
const patel = await open(patelCtx);
await signIn(patel, "patel", "hospitalist");
const cErPatel = await directWith(api.er, api.patel.me.id);
let stat1 = null;
{
  await nav(chen, "dashboard");
  await nav(patel, "dashboard");
  const secret = "need you at bedside rm 12 " + RUN;
  stat1 = (await send(api.er, cChenEr.id, secret, "stat")).body;
  const banner = await until(() => chen.evaluate((mid) => { const b = document.querySelector('[data-stat-banner-item="' + mid + '"]'); return b ? { text: b.textContent, open: !!b.querySelector("[data-stat-open]"), ack: !!b.querySelector("[data-stat-ack]") } : null; }, stat1.id), 6000);
  rec("H4 desktop: a STAT arriving on another screen pins a banner naming the sender, with Open and Acknowledge", !!banner && /STAT message/i.test(banner.text) && banner.text.includes(NAME.er) && banner.open && banner.ack, JSON.stringify(banner));
  rec("H4 the banner never shows the message text", !!banner && !banner.text.includes("bedside") && !banner.text.includes("rm 12"));
  await nav(chen, "directory");
  await sleep(1500);
  const still = await chen.locator('[data-stat-banner-item="' + stat1.id + '"]').count();
  await chen.reload({ waitUntil: "networkidle" });
  const afterReload = await until(() => chen.evaluate((mid) => !!document.querySelector('[data-stat-banner-item="' + mid + '"]'), stat1.id), 12000);
  rec("H4 it stays on every screen — and after a reload — until acknowledged", still === 1 && !!afterReload, `otherScreen=${still} afterReload=${!!afterReload}`);

  // Phone: a thread long enough to scroll, a STAT, then more routine messages after it.
  for (let i = 0; i < 14; i++) await send(api.er, cErPatel.id, "filler " + i + " so the thread scrolls on a phone");
  const pStat = (await send(api.er, cErPatel.id, "STAT rapid response " + RUN, "stat")).body;
  for (let i = 0; i < 8; i++) await send(api.er, cErPatel.id, "later routine note " + i + " after the STAT, long enough to push it up the screen");
  const pBanner = await until(() => patel.evaluate((mid) => { const b = document.querySelector('[data-stat-banner-item="' + mid + '"]'); if (!b) return null; const r = b.getBoundingClientRect(); const ack = b.querySelector("[data-stat-ack]").getBoundingClientRect(); return { text: b.textContent, top: r.top, w: r.width, ackH: ack.height, ackRight: ack.right, vw: innerWidth }; }, pStat.id), 6000);
  rec("H4 phone: the same banner, on screen, with a 44px Acknowledge inside the viewport", !!pBanner && pBanner.text.includes(NAME.er) && pBanner.ackH >= 44 && pBanner.ackRight <= pBanner.vw + 0.5 && pBanner.top >= 0, JSON.stringify(pBanner));
  await patel.locator('[data-stat-banner-item="' + pStat.id + '"] [data-stat-open]').click();
  const geom = await until(() => patel.evaluate((mid) => {
    const t = document.querySelector("[data-thread-scroll]");
    const m = document.querySelector('[data-message-id="' + mid + '"]');
    const ack = m && m.querySelector("[data-ack]");
    if (!t || !ack) return null;
    const tr = t.getBoundingClientRect(), r = ack.getBoundingClientRect(), mr = m.getBoundingClientRect();
    return { ackVisible: r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1, statTop: Math.round(mr.top - tr.top), hiddenBelow: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight) };
  }, pStat.id), 8000);
  await sleep(600);
  const geom2 = await patel.evaluate((mid) => { const t = document.querySelector("[data-thread-scroll]"); const ack = document.querySelector('[data-message-id="' + mid + '"] [data-ack]'); if (!t || !ack) return null; const tr = t.getBoundingClientRect(), r = ack.getBoundingClientRect(); return r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1; }, pStat.id);
  rec("H4/M3 Open goes to the thread and the STAT's Acknowledge button is on screen (not below the fold, not above it)", !!geom && geom.ackVisible && geom2 === true, JSON.stringify(geom) + " settled=" + geom2);

  // M9 while we are inside a phone thread.
  const slot = await patel.evaluate(() => { const s = document.querySelector(".dt-install-slot"); return s ? getComputedStyle(s).display : "absent"; });
  rec("M9 inside a phone thread the Install / 'Turn on STAT alerts' nudges are hidden", slot === "none" || slot === "absent", slot);
  await patel.goBack().catch(() => {});
  await sleep(700);
  const back = await patel.evaluate(() => ({ url: location.href, list: !!document.querySelector("[data-convo-row]"), composer: !!document.querySelector("[data-composer]"), session: !!window.DT.getState().session, nav: window.DT.getState().ui.nav }));
  rec("M9 the phone's system Back returns to the conversation list (still in the app, still signed in)", back.url.startsWith(BASE) && back.list && !back.composer && back.session && back.nav === "messages", JSON.stringify(back));
  await row(patel, NAME.er).click();
  await patel.locator("[data-thread-back]").click();
  await sleep(500);
  const back2 = await patel.evaluate(() => ({ list: !!document.querySelector("[data-convo-row]"), composer: !!document.querySelector("[data-composer]") }));
  rec("M9 the header Back arrow does the same", back2.list && !back2.composer, JSON.stringify(back2));

  // Acknowledge from the banner (phone).
  await patel.locator('[data-stat-banner-item="' + pStat.id + '"] [data-stat-ack]').click();
  const acked = await until(async () => ((await thread(api.er, cErPatel.id)).find((m) => m.id === pStat.id) || {}).ackCount === 1, 6000);
  const gone = await until(() => patel.evaluate((mid) => !document.querySelector('[data-stat-banner-item="' + mid + '"]'), pStat.id), 4000);
  rec("H4 Acknowledge in the banner tells the sender and removes the banner", !!acked && !!gone, `acked=${!!acked} bannerGone=${!!gone}`);
}

// ── H3: the real escalation outcome (chen never acknowledges stat1) ──────────
{
  await nav(er, "messages");
  await row(er, NAME.chen).click();
  const early = await until(async () => { const b = await bubbleInfo(er, "need you at bedside rm 12 " + RUN); return b && b.clock ? b : null; }, 8000);
  rec("H3 no covering doctor: the sender is told so up front — no 'escalates in…' countdown", !!early && /no covering doctor/i.test(early.clock) && !/escalates in/i.test(early.clock), early ? early.clock : "no clock");
  const done = await until(async () => { const b = await bubbleInfo(er, "need you at bedside rm 12 " + RUN); return b && b.escalation === "none" ? b : null; }, 60000, 500);
  rec("H3 after the escalation step with nobody covering: 'No covering doctor — not escalated. Call.' (never 'Escalated')", !!done && /No covering doctor — not escalated\. Call\./.test(done.clock) && !/^Escalated/.test(done.clock), done ? done.clock : JSON.stringify(await bubbleInfo(er, "need you at bedside rm 12 " + RUN)));
  const acts = await auditActions();
  rec("H3 …matching the audit trail (message.stat_escalation_no_covering)", acts.includes("message.stat_escalation_no_covering"), `${acts.length} distinct audit actions`);

  // Now chen names a covering doctor; a second STAT really escalates.
  const set = await api.chen.call("PATCH", "/api/settings/me", { key: "coveringUserId", value: api.patel.me.id });
  const t2 = "second STAT bed 7 " + RUN;
  const stat2 = (await send(api.er, cChenEr.id, t2, "stat")).body;
  const pending = await until(async () => { const b = await bubbleInfo(er, t2); return b && b.clock && /escalat/i.test(b.clock) ? b : null; }, 8000);
  rec("H3 with a covering doctor the countdown names who it will go to", set.status < 300 && !!pending && pending.clock.includes(NAME.patel), pending ? pending.clock : `set=${set.status}`);
  const esc = await until(async () => { const b = await bubbleInfo(er, t2); return b && b.escalation === "escalated" ? b : null; }, 60000, 500);
  rec("H3 after escalation: 'Escalated to <covering doctor> <time>'", !!esc && new RegExp("Escalated to " + NAME.patel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " \\d{1,2}:\\d{2}").test(esc.clock), esc ? esc.clock : JSON.stringify(await bubbleInfo(er, t2)));
  await api.chen.call("POST", "/api/messaging/messages/ack", { messageIds: [stat1.id, stat2.id] });
  await api.chen.call("PATCH", "/api/settings/me", { key: "coveringUserId", value: null });
}

// ── M4: reading on one device clears the other ───────────────────────────────
{
  const patel2Ctx = await ctxFor("desktop");
  const patel2 = await open(patel2Ctx);
  await signIn(patel2, "patel", "hospitalist");
  await nav(patel2, "messages");
  await nav(patel, "messages");
  await send(api.chen, cChenPatel.id, "unread probe " + RUN);
  const both = await until(async () => (await row(patel2, NAME.chen).locator("[data-unread-badge]").count()) === 1 && (await row(patel, NAME.chen).locator("[data-unread-badge]").count()) === 1, 6000);
  await row(patel, NAME.chen).click(); // read on the phone
  const cleared = await until(async () => (await row(patel2, NAME.chen).locator("[data-unread-badge]").count()) === 0, 6000);
  const title = await patel2.title();
  rec("M4 reading on the phone clears the unread badge on the same person's desktop, live", !!both && !!cleared, `bothUnread=${!!both} cleared=${!!cleared} title=${title}`);
  await patel2Ctx.close();
}

// ── L4 + L8: offline pill, own do-not-disturb ────────────────────────────────
{
  await nav(chen, "messages");
  await chenCtx.setOffline(true);
  await chen.evaluate(() => { window.dispatchEvent(new Event("offline")); window.DT.set((s) => s); });
  const pill = await until(() => chen.evaluate(() => !!document.querySelector("[data-offline-pill]")), 4000);
  await chenCtx.setOffline(false);
  await chen.evaluate(() => { window.dispatchEvent(new Event("online")); window.DT.set((s) => s); });
  const back = await until(() => chen.evaluate(() => !document.querySelector("[data-offline-pill]")), 20000);
  rec("L4 Messages shows an Offline pill while the connection is down, and drops it when it is back", !!pill && !!back, `shown=${!!pill} cleared=${!!back}`);
  const dndOn = await api.chen.call("PATCH", "/api/settings/me", { key: "dnd", value: true });
  await chen.reload({ waitUntil: "networkidle" });
  await until(() => chen.evaluate(() => !!(window.DT.getState().session)), 12000);
  await nav(chen, "messages");
  const dnd = await until(() => chen.evaluate(() => { const d = document.querySelector("[data-my-dnd]"); return d ? d.textContent : null; }), 8000);
  rec("L8 Messages shows me my own do-not-disturb state", dndOn.status < 300 && !!dnd && /Do not disturb is on/i.test(dnd), dnd || `set=${dndOn.status}`);
  await api.chen.call("PATCH", "/api/settings/me", { key: "dnd", value: false });
}

// ── H5: sign-out ends this session everywhere ────────────────────────────────
{
  const tab2 = await open(chenCtx); // a second tab of the SAME browser session
  await tab2.goto(BASE + "/", { waitUntil: "networkidle" });
  const restored = await until(() => tab2.evaluate(() => !!(window.DT.getState().session)), 12000);
  // The session's own cookie on a raw socket: what a signed-out browser must stop receiving.
  const cookie = (await chenCtx.cookies(BASE)).map((c) => c.name + "=" + c.value).join("; ");
  const frames = [];
  let closed = null;
  const raw = new NodeWs(BASE.replace(/^http/, "ws") + "/ws", { headers: { Cookie: cookie } });
  raw.on("message", (d) => { try { frames.push(JSON.parse(d.toString())); } catch { /* ignore */ } });
  raw.on("close", (code, reason) => { closed = { code, reason: reason.toString() }; });
  await until(() => frames.some((f) => f.type === "CONNECTION_ESTABLISHED"), 5000);
  await send(api.er, cChenEr.id, "before sign-out " + RUN);
  const gotBefore = await until(() => frames.some((f) => f.type === "MESSAGE_RECEIVED" && f.message.content === "before sign-out " + RUN), 4000);

  await chen.evaluate(() => window.DT.actions.logout());
  const sockClosed = await until(() => closed, 6000);
  rec("H5 signing out closes that session's websocket (1008 signed_out)", !!gotBefore && !!sockClosed && sockClosed.code === 1008 && sockClosed.reason === "signed_out", JSON.stringify({ gotBefore: !!gotBefore, closed: sockClosed }));
  const n = frames.length;
  await send(api.er, cChenEr.id, "after sign-out " + RUN);
  await sleep(1200);
  rec("H5 nothing — no message text — is delivered to it afterwards", frames.length === n && !frames.some((f) => JSON.stringify(f).includes("after sign-out")), `framesBefore=${n} after=${frames.length}`);
  const dropped = await until(() => tab2.evaluate(() => { const s = window.DT.getState(); return !s.session && !!document.querySelector('input[type="password"]'); }), 8000);
  const why = await tab2.evaluate(() => window.DT.getState().loginError || "");
  rec("H5 the other tab of the same browser session drops to the sign-in screen", !!restored && !!dropped, `restored=${!!restored} dropped=${!!dropped} msg=${why}`);
  const stillOther = (await api.chen.call("GET", "/api/user")).status;
  rec("H5 the same person's OTHER session (another device) stays signed in", stillOther === 200, String(stillOther));
  const reconnect = await new Promise((resolve) => { const w = new NodeWs(BASE.replace(/^http/, "ws") + "/ws", { headers: { Cookie: cookie } }); w.on("close", (code) => resolve(code)); w.on("error", () => resolve(-1)); setTimeout(() => resolve(0), 4000); });
  rec("H5 the signed-out cookie cannot open a new socket", reconnect === 1008, String(reconnect));
}

// ── M10: a routine push never replaces a STAT push ───────────────────────────
{
  const src = await (await fetch(BASE + "/sw.js")).text();
  // The service worker's own kind table (finding 57): the server sends the
  // kind with the title, and this table is the same rule from the title alone.
  const m = src.match(/const pushMeta = \(title\) => \{[\s\S]*?\n\};/);
  let tags = null;
  if (m) { const pushMeta = new Function(m[0] + "\nreturn pushMeta;")(); const pushTag = (t) => pushMeta(t).tag; tags = { stat: pushTag("STAT secure message"), esc: pushTag("Escalated STAT message needs attention"), re: pushTag("STAT message awaiting your acknowledgement"), urgent: pushTag("Urgent secure message"), routine: pushTag("New secure message") }; }
  rec("M10 push tags: STAT / escalated alerts share one tag that a routine or urgent alert does not use", !!tags && tags.stat === tags.esc && tags.stat === tags.re && tags.routine !== tags.stat && tags.urgent !== tags.stat && tags.routine !== tags.urgent, JSON.stringify(tags));
}

await browser.close();
const pass = results.filter((r) => r.ok).length, fail = results.length - pass;
console.log("\npass=" + pass + " fail=" + fail);
if (fail) { console.log("FAILED:\n  " + results.filter((r) => !r.ok).map((r) => r.name).join("\n  ")); process.exit(1); }
