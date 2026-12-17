/* DocTurn web-app UI kit — setting up and running a hospital (audit package 5).

   Every screen here shows the SERVER's answer and writes through the server;
   nothing is ticked, saved or decided in the browser.

   - SetupChecklistCard     a new hospital's director: what is left to set up,
                            each step ticked from GET /api/org/setup-checklist
                            (finding 43). Hidden for the hospital when dismissed.
   - ApprovalsWaitingNotice directors: someone is waiting for approval (47 / 99).
   - AlertReachScreen       Settings → Alerts: who will be alerted when the app
                            is closed, with a reminder (55 / 88).
   - DirectorSecurityScreen Settings → Security: password rules, two-step
                            sign-in scope, network allow-list, session timeout
                            (44) — only what the server lets a director change.
   - HelpScreen             every role: what to do, and DocTurn's support
                            contact or "ask your director" (126).
   - OrgTimeAndUnitsCard    Settings → Organization: time zone (48) and units (49).
   - MyPhoneCard            My settings: my mobile number for texts (87).
   - SupportContactCard     the operator console: DocTurn's support contact (126).
   - UpdateReadyBar         a new version is ready (64) — never mid-typing,
                            never while a message is unsent. */

const DS_INPUT = { height: 44, padding: "0 10px", border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 16, fontFamily: "inherit", background: "var(--card)", color: "var(--foreground)", maxWidth: "100%", boxSizing: "border-box" };
const DS_ROLE = { director: "Hospitalist director", er_director: "ER director", er_doctor: "ER physician", hospitalist: "Hospitalist", staff: "Nurse / staff", consultant: "Consultant" };
function dsAgo(at) {
  if (!at) return null;
  const t = new Date(at).getTime();
  if (!isFinite(t)) return null;
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 2) return "just now";
  if (m < 60) return m + " minutes ago";
  const h = Math.round(m / 60);
  if (h < 36) return h + " hour" + (h === 1 ? "" : "s") + " ago";
  const d = Math.round(h / 24);
  return d + " day" + (d === 1 ? "" : "s") + " ago";
}
/* A Card that keeps data-* hooks (the kit's Card does not forward them). */
function DsCard({ style, children, ...rest }) {
  return <div {...rest} style={Object.assign({ background: "var(--card)", border: "1px solid var(--border)", borderRadius: "var(--radius-lg)", boxShadow: "var(--shadow-sm)" }, style)}>{children}</div>;
}
function dsRole() { const st = window.DT && window.DT.getState(); return st && st.session ? st.session.role : null; }

/* ── 43: the new hospital's set-up checklist ─────────────────────────────── */
function SetupChecklistCard() {
  const st = useStore();
  const a = useActions();
  const role = st.session && st.session.role;
  React.useEffect(() => { if (role === "director" && a.loadSetupChecklist) a.loadSetupChecklist(); }, [role, st.session && st.session.org]);
  const c = st.setupChecklist;
  if (role !== "director" || !c || !c.show) return null;
  const done = c.items.filter((i) => i.done).length;
  const hide = () => {
    if (!window.confirm("Hide the set-up list for your hospital? It will not come back for any director.")) return;
    a.dismissSetupChecklist();
  };
  return (
    <div data-setup-checklist style={{ padding: "18px 28px 0", maxWidth: "var(--content-max, 1040px)", margin: "0 auto" }}>
      <Card style={{ padding: 18 }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
          <Icon name="list-checks" size={20} color="var(--primary-ink)" />
          <div style={{ flex: "1 1 240px", minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Set up your hospital</div>
            <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 2 }}>{done} of {c.items.length} done. Each step ticks itself when DocTurn sees it done.</div>
          </div>
          <Button size="sm" variant="ghost" icon="x" onClick={hide}>Hide this list</Button>
        </div>
        <ol style={{ listStyle: "none", margin: "12px 0 0", padding: 0 }}>
          {c.items.map((it, i) => (
            <li key={it.id} data-setup-item={it.id} data-done={it.done ? "yes" : "no"} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderTop: i ? "1px solid var(--border)" : "none" }}>
              <Icon name={it.done ? "circle-check" : "circle"} size={20} color={it.done ? "var(--status-accepted)" : "var(--muted-foreground)"} style={{ flex: "none" }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600, textDecoration: it.done ? "line-through" : "none", color: it.done ? "var(--muted-foreground)" : "var(--foreground)" }}>{it.label}</div>
                <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{it.detail}</div>
              </div>
              {!it.done && <Button size="sm" variant="outline" onClick={() => a.setNav(it.nav)}>Open</Button>}
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

/* ── 47 / 99: someone is waiting for approval ───────────────────────────── */
function approvalsWaiting(st) { return (st.registrations || []).filter((r) => r.status === "pending").length; }
function ApprovalsWaitingNotice() {
  const st = useStore();
  const a = useActions();
  const role = st.session && st.session.role;
  if (role !== "director" && role !== "er_director") return null;
  const n = approvalsWaiting(st);
  if (!n) return null;
  return (
    <div data-approvals-waiting={n} role="status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 16px", background: "var(--status-pending-bg)", borderBottom: "1px solid var(--status-pending)", color: "var(--status-pending-fg, var(--foreground))" }}>
      <Icon name="user-check" size={18} />
      <span style={{ flex: "1 1 200px", fontSize: 13.5, fontWeight: 600 }}>{n === 1 ? "1 person is" : n + " people are"} waiting for your approval to join DocTurn.</span>
      <Button size="sm" onClick={() => a.setNav("approvals")}>Review</Button>
    </div>
  );
}

/* ── 55 / 88: who will be alerted when the app is closed ─────────────────── */
const REACH_TEXT = { on: "Alerts on", failing: "Alerts not getting through", none: "No phone alerts" };
const REACH_TONE = { on: "accepted", failing: "rejected", none: "pending" };
function AlertReachScreen() {
  const st = useStore();
  const a = useActions();
  const mobile = useIsMobile();
  const [busy, setBusy] = React.useState(null);
  React.useEffect(() => { if (a.loadAlertReach) a.loadAlertReach(); }, []);
  const r = st.alertReach;
  const people = r ? r.people.slice().sort((x, y) => (x.status === y.status ? x.name.localeCompare(y.name) : x.status === "on" ? 1 : y.status === "on" ? -1 : 0)) : [];
  const on = people.filter((p) => p.status === "on").length;
  const remind = (p) => { setBusy(p.userId); Promise.resolve(a.remindAlerts(p.userId, p.name)).finally(() => setBusy(null)); };
  return (
    <PageWrap>
      <SettingsTabs />
      <Card style={{ padding: 18, marginBottom: 14 }}>
        <div style={{ fontSize: 16, fontWeight: 700 }}>Who will be alerted when DocTurn is closed</div>
        <p style={{ fontSize: 13, color: "var(--muted-foreground)", margin: "6px 0 0", lineHeight: 1.5 }}>
          A STAT message or an admission reaches a locked phone only if that person turned on alerts on a phone or computer. "Alerts on" means DocTurn has a device for them and the last alert to it went through. Everyone else only sees new messages when they open the app.
        </p>
        {r && !r.pushReady && <p data-alerts-push-off role="status" style={{ fontSize: 13, fontWeight: 600, color: "var(--status-rejected-fg, var(--destructive))", margin: "10px 0 0" }}>Lock-screen alerts are switched off for your hospital (Settings → Organization → Integrations), so nobody is alerted with the app closed.</p>}
        {r && <div data-alerts-summary style={{ fontSize: 14, fontWeight: 700, marginTop: 10 }}>{on} of {people.length} people have alerts on.</div>}
      </Card>
      {st.alertReachError && <Card style={{ padding: 16, color: "var(--destructive)", fontSize: 13 }}>{st.alertReachError}</Card>}
      {!r && !st.alertReachError && <Card style={{ padding: 16, fontSize: 13, color: "var(--muted-foreground)" }}>Reading from the server…</Card>}
      {r && (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          {people.map((p, i) => (
            <div key={p.userId} data-alert-person={p.userId} data-alert-status={p.status} style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: mobile ? "wrap" : "nowrap", padding: "12px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
              <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600 }}>{p.name}</div>
                <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{DS_ROLE[p.role] || p.role}{p.status === "on" && dsAgo(p.lastDeliveredAt) ? " · last alert went through " + dsAgo(p.lastDeliveredAt) : ""}{p.status === "failing" && dsAgo(p.lastFailedAt) ? " · last alert failed " + dsAgo(p.lastFailedAt) : ""}</div>
              </div>
              <Badge status={REACH_TONE[p.status]}>{REACH_TEXT[p.status]}</Badge>
              {p.status !== "on" && (!st.me || st.me.id !== p.userId) && <Button size="sm" variant="outline" icon="send" disabled={busy === p.userId} onClick={() => remind(p)}>{busy === p.userId ? "Sending…" : "Send a reminder"}</Button>}
            </div>
          ))}
          {!people.length && <div style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Nobody to show yet. Add people under Directory → People.</div>}
        </Card>
      )}
    </PageWrap>
  );
}

/* ── 44: the director's Security screen ──────────────────────────────────── */
function DirectorSecurityScreen() {
  const st = useStore();
  const a = useActions();
  const [d, setD] = React.useState(null);
  const [err, setErr] = React.useState(null);
  const [pw, setPw] = React.useState(null);
  const [ips, setIps] = React.useState("");
  const [notes, setNotes] = React.useState({});
  const note = (k, tone, text) => setNotes((n) => Object.assign({}, n, { [k]: text ? { tone, text } : null }));
  const load = () => a.secCall("GET", "/api/org/security").then((r) => { setD(r); setPw(Object.assign({}, r.password)); setIps((r.ipAllowList || []).join("\n")); setErr(null); }).catch((e) => setErr(window.DT.secWhy(e)));
  React.useEffect(() => { load(); }, []);
  const policyOn = !window.DT.moduleOn || window.DT.moduleOn("enterprise.sessionPolicy");
  React.useEffect(() => { if (policyOn && a.loadSessionPolicy) a.loadSessionPolicy(); }, [policyOn]);
  const put = (k, body, ok) => {
    note(k, null, null);
    return a.secCall("PUT", "/api/org/security", body).then((r) => { setD(r); setPw(Object.assign({}, r.password)); setIps((r.ipAllowList || []).join("\n")); note(k, "ok", typeof ok === "function" ? ok(r) : ok); })
      .catch((e) => note(k, "bad", e && e.body && e.body.error === "would_lock_you_out" ? "Not saved: that list would block the network you are on now (" + (e.body.yourIp || "this address") + ")." : window.DT.secWhy(e)));
  };
  const num = (v) => (v === "" ? null : Number(v));
  const row = { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "8px 0" };
  const lbl = { flex: "1 1 200px", fontSize: 13.5, fontWeight: 600 };
  const hint = { display: "block", fontSize: 12, color: "var(--muted-foreground)", fontWeight: 400 };
  const Note = ({ k }) => notes[k] ? <div role="status" data-sec-note={notes[k].tone} style={{ marginTop: 8, fontSize: 12.5, fontWeight: 600, color: notes[k].tone === "bad" ? "var(--destructive)" : "var(--status-accepted)" }}>{notes[k].text}</div> : null;
  return (
    <PageWrap>
      <SettingsTabs />
      {err && <Card style={{ padding: 16, color: "var(--destructive)", fontSize: 13 }}>{err}</Card>}
      {!d && !err && <Card style={{ padding: 16, fontSize: 13, color: "var(--muted-foreground)" }}>Reading your hospital's security settings…</Card>}
      {d && pw && (
        <div style={{ display: "grid", gap: 14 }}>
          <DsCard style={{ padding: 18 }} data-sec-card="mfa">
            <div style={{ fontSize: 15, fontWeight: 700 }}>Two-step sign-in</div>
            <p style={{ fontSize: 12.5, color: "var(--muted-foreground)", margin: "4px 0 10px", lineHeight: 1.5 }}>A code from an authenticator app on top of the password. Someone who must use it and has not set it up can sign in only to set it up.</p>
            {d.mfa.moduleOn ? (
              <div style={row}>
                <span style={lbl}>Required for<span style={hint}>{d.mfa.value === "everyone" ? "Every account in your hospital." : "Directors and ER directors."}</span></span>
                <select aria-label="Two-step sign-in required for" data-sec-input="mfa" value={d.mfa.value} style={DS_INPUT}
                  onChange={(e) => put("mfa", { mfa: e.target.value }, (r) => r.mfa.value === "everyone" ? "Saved. Everyone must use two-step sign-in." : "Saved. Directors and ER directors must use two-step sign-in.")}>
                  <option value="privileged">Directors and ER directors</option>
                  <option value="everyone">Everyone</option>
                </select>
              </div>
            ) : (
              <div data-sec-mfa-off style={{ fontSize: 13, lineHeight: 1.5 }}>Not required in your hospital yet: each person may turn it on in My settings. To require it, ask DocTurn support to switch it on; you then choose who it covers here.</div>
            )}
            <Note k="mfa" />
          </DsCard>

          <DsCard style={{ padding: 18 }} data-sec-card="password">
            <div style={{ fontSize: 15, fontWeight: 700 }}>Password rules</div>
            <p style={{ fontSize: 12.5, color: "var(--muted-foreground)", margin: "4px 0 10px", lineHeight: 1.5 }}>Applied whenever someone chooses a password. In force now: {d.passwordDescription}</p>
            <div style={row}><span style={lbl}>Minimum length<span style={hint}>{d.passwordLimits.minLength.min}–{d.passwordLimits.minLength.max} characters.</span></span>
              <input type="number" inputMode="numeric" aria-label="Minimum password length" data-sec-input="minLength" value={pw.minLength == null ? "" : pw.minLength} min={d.passwordLimits.minLength.min} max={d.passwordLimits.minLength.max} onChange={(e) => setPw(Object.assign({}, pw, { minLength: num(e.target.value) }))} style={Object.assign({}, DS_INPUT, { width: 96 })} /></div>
            <div style={row}><span style={lbl}>Require mixed characters<span style={hint}>An upper-case letter, a lower-case letter and a number or symbol.</span></span>
              <input type="checkbox" aria-label="Require mixed characters" data-sec-input="requireMixed" checked={!!pw.requireMixed} onChange={(e) => setPw(Object.assign({}, pw, { requireMixed: e.target.checked }))} style={{ width: 22, height: 22 }} /></div>
            <div style={row}><span style={lbl}>Replace every<span style={hint}>Days until a password must be changed. 0 = never.</span></span>
              <input type="number" inputMode="numeric" aria-label="Days until a password must be changed" data-sec-input="maxAgeDays" value={pw.maxAgeDays == null ? "" : pw.maxAgeDays} min={0} max={d.passwordLimits.maxAgeDays.max} onChange={(e) => setPw(Object.assign({}, pw, { maxAgeDays: num(e.target.value) }))} style={Object.assign({}, DS_INPUT, { width: 96 })} /></div>
            <div style={row}><span style={lbl}>Remember previous passwords<span style={hint}>A new password may not repeat this many old ones (0–{d.passwordLimits.history.max}).</span></span>
              <input type="number" inputMode="numeric" aria-label="Previous passwords remembered" data-sec-input="history" value={pw.history == null ? "" : pw.history} min={0} max={d.passwordLimits.history.max} onChange={(e) => setPw(Object.assign({}, pw, { history: num(e.target.value) }))} style={Object.assign({}, DS_INPUT, { width: 96 })} /></div>
            <Button size="sm" icon="check" onClick={() => put("password", { password: { minLength: pw.minLength == null ? d.passwordLimits.minLength.min : pw.minLength, requireMixed: !!pw.requireMixed, maxAgeDays: pw.maxAgeDays || 0, history: pw.history || 0 } }, (r) => "Saved. " + r.passwordDescription)}>Save password rules</Button>
            <Note k="password" />
          </DsCard>

          <DsCard style={{ padding: 18 }} data-sec-card="network">
            <div style={{ fontSize: 15, fontWeight: 700 }}>Only from the hospital's network</div>
            <p style={{ fontSize: 12.5, color: "var(--muted-foreground)", margin: "4px 0 10px", lineHeight: 1.5 }}>Optional. When set, your people can use DocTurn only from these network addresses (one per line, from your IT team). Leave empty to allow any network — needed for phones on mobile data.</p>
            <textarea aria-label="Allowed networks" data-sec-input="ipAllowList" value={ips} onChange={(e) => setIps(e.target.value)} rows={3} placeholder={"203.0.113.0/24"} style={{ width: "100%", boxSizing: "border-box", padding: 10, border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 15, fontFamily: "var(--font-mono, monospace)", background: "var(--card)", color: "var(--foreground)" }} />
            <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "6px 0 8px" }}>You are on {d.yourIp || "an unknown address"}. In force now: <strong>{d.ipAllowList.length ? d.ipAllowList.length + " network" + (d.ipAllowList.length === 1 ? "" : "s") : "any network"}</strong>.</div>
            <Button size="sm" icon="check" onClick={() => {
              const list = ips.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
              if (list.length && !window.confirm("Allow DocTurn only from " + list.length + " network" + (list.length === 1 ? "" : "s") + "? Anyone on another network is signed out on their next action, including phones on mobile data.")) return;
              put("network", { ipAllowList: list }, (r) => r.ipAllowList.length ? "Saved. Only those networks may use DocTurn now." : "Saved. Any network may use DocTurn.");
            }}>Save networks</Button>
            <Note k="network" />
          </DsCard>

          <DsCard style={{ padding: 18 }} data-sec-card="session">
            <div style={{ fontSize: 15, fontWeight: 700 }}>Automatic sign-out</div>
            {policyOn && typeof SessionPolicyCard === "function"
              ? <div style={{ marginTop: 8 }}><SessionPolicyCard policy={st.sessionPolicy} saving={!!st.sessionPolicySaving} /></div>
              : <p style={{ fontSize: 13, lineHeight: 1.5, margin: "6px 0 0" }}>DocTurn locks after {st.idleLockMinutes || 15} minutes without use. A different time for your hospital is a feature DocTurn support can switch on.</p>}
          </DsCard>
        </div>
      )}
    </PageWrap>
  );
}

/* ── 126: Help, for every role ───────────────────────────────────────────── */
function SupportContactLine({ who }) {
  const st = useStore();
  const a = useActions();
  React.useEffect(() => { if (a.loadSupportContact && st.supportContact === undefined) a.loadSupportContact(); }, []);
  const c = st.supportContact;
  const has = c && (c.email || c.phone);
  if (!has) return <span data-support-contact="none">{who === "director" ? "ask the person at DocTurn who set up your hospital." : "ask your hospital's director."}</span>;
  return (
    <span data-support-contact="set">
      DocTurn support: {c.email && <a href={"mailto:" + c.email} style={{ color: "var(--primary-ink)", fontWeight: 600 }}>{c.email}</a>}
      {c.email && c.phone ? " · " : ""}
      {c.phone && <a href={"tel:" + c.phone.replace(/[^0-9+]/g, "")} style={{ color: "var(--primary-ink)", fontWeight: 600 }}>{c.phone}</a>}
    </span>
  );
}
function HelpScreen() {
  const st = useStore();
  const role = st.session && st.session.role;
  const isDirector = role === "director" || role === "er_director";
  const q = (title, body) => (
    <div style={{ padding: "12px 0", borderTop: "1px solid var(--border)" }}>
      <div style={{ fontSize: 14, fontWeight: 700 }}>{title}</div>
      <div style={{ fontSize: 13.5, lineHeight: 1.55, marginTop: 4 }}>{body}</div>
    </div>
  );
  return (
    <PageWrap>
      <DsCard style={{ padding: 18 }} data-help>
        <div style={{ fontSize: 17, fontWeight: 700 }}>Help</div>
        <div style={{ fontSize: 13.5, lineHeight: 1.55, margin: "6px 0 10px" }}>
          {isDirector ? "For a problem with DocTurn itself: " : "For your account, or anything your hospital set up: ask your hospital's director. For a problem with DocTurn itself: "}
          <SupportContactLine who={isDirector ? "director" : "clinician"} />
        </div>
        {q("I forgot my password", isDirector ? "Another director in your hospital can reset it (Directory → People → Manage → Reset password). If you are the only director, contact DocTurn support." : "Ask your hospital's director to reset it. They give you a one-time password, and you choose a new one when you sign in.")}
        {q("I don't get alerts when DocTurn is closed", "Open DocTurn on your phone and tap Turn on in the alerts banner, or My settings → Notifications. On iPhone, first add DocTurn to your Home Screen (Share → Add to Home Screen) and open it from there.")}
        {role === "hospitalist" && q("How do I end my shift?", "Tap the On shift button at the top of your dashboard. You stop receiving new admissions straight away.")}
        {isDirector && q("Someone is asking to join", "Directory → Approvals. You are alerted when a new request arrives.")}
      </DsCard>
    </PageWrap>
  );
}

/* ── 46: "Forgot password?" on the sign-in screen ─────────────────────────
   DocTurn sends no reset e-mail: the truthful path is a person. */
function ForgotPasswordHelp() {
  const [open, setOpen] = React.useState(false);
  return (
    <div data-forgot-password style={{ textAlign: "center" }}>
      <button type="button" data-forgot-open aria-expanded={open} onClick={() => setOpen(!open)}
        style={{ border: "none", background: "transparent", color: "var(--primary-ink)", fontSize: 13, fontWeight: 600, cursor: "pointer", padding: "8px 6px", minHeight: 44, fontFamily: "var(--font-sans)" }}>Forgot password?</button>
      {open && (
        <div data-forgot-text role="note" style={{ textAlign: "left", fontSize: 13, lineHeight: 1.55, padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--secondary)", color: "var(--foreground)" }}>
          Ask your hospital's DocTurn director to reset it. They will give you a one-time password, and you choose a new one when you sign in. DocTurn does not send reset e-mails.
          <div style={{ marginTop: 6 }}><b>Directors:</b> another director in your hospital can reset yours. Otherwise, <SupportContactLine who="director" /></div>
        </div>
      )}
    </div>
  );
}

/* ── 48 + 49: time zone and units (Settings → Organization) ──────────────── */
const DS_COMMON_TZ = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "America/Puerto_Rico", "UTC"];
function dsTimeZones(current) {
  let all = [];
  try { if (Intl.supportedValuesOf) all = Intl.supportedValuesOf("timeZone"); } catch (e) { all = []; }
  const list = DS_COMMON_TZ.concat(all.filter((z) => DS_COMMON_TZ.indexOf(z) < 0));
  if (current && list.indexOf(current) < 0) list.unshift(current);
  return list;
}
function OrgTimeAndUnitsCard({ canEdit }) {
  const st = useStore();
  const a = useActions();
  const ident = st.orgIdentity;
  const [units, setUnits] = React.useState(null);
  const [add, setAdd] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => { if (ident && Array.isArray(ident.units)) setUnits(ident.units.slice()); }, [ident && (ident.units || []).join("|")]);
  if (!ident) return null;
  const tz = ident.timezone || "";
  const addOne = () => {
    const v = add.trim();
    if (!v) return;
    if ((units || []).some((u) => u.toLowerCase() === v.toLowerCase())) { a.toast({ tone: "rejected", title: "Already listed", msg: v + " is already a unit." }); return; }
    setUnits((units || []).concat([v.slice(0, 20)])); setAdd("");
  };
  const dirty = units && ident.units && units.join("|") !== ident.units.join("|");
  return (
    <DsCard style={{ padding: 18 }} data-org-time-units>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
        <Icon name="globe" size={18} color="var(--primary-ink)" />
        <h3 style={{ fontSize: 15, fontWeight: 700, margin: 0 }}>Time zone and units</h3>
      </div>
      <label style={{ display: "block", fontSize: 13, fontWeight: 600, margin: "6px 0" }} htmlFor="ds-tz">Hospital time zone</label>
      <select id="ds-tz" data-org-timezone value={tz} disabled={!canEdit} onChange={(e) => { if (e.target.value !== tz) a.setOrgTimezone(e.target.value); }} style={Object.assign({}, DS_INPUT, { width: "100%" })}>
        {dsTimeZones(tz).map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
      </select>
      <p style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "6px 0 14px", lineHeight: 1.45 }}>Reports, shift times and time stamps use this time zone.</p>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Units on the patient board</div>
      <div data-org-units style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
        {(units || []).map((u) => (
          <span key={u} data-org-unit={u} style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 6px 4px 10px", borderRadius: 99, background: "var(--secondary)", fontSize: 13, fontWeight: 600 }}>
            {u}
            {canEdit && <button type="button" aria-label={"Remove " + u} onClick={() => setUnits(units.filter((x) => x !== u))} style={{ width: 28, height: 28, border: "none", background: "transparent", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", color: "var(--muted-foreground)" }}><Icon name="x" size={14} /></button>}
          </span>
        ))}
      </div>
      {canEdit && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input aria-label="New unit" data-org-unit-input value={add} maxLength={20} placeholder="e.g. 4 West" onChange={(e) => setAdd(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addOne(); } }} style={Object.assign({}, DS_INPUT, { flex: "1 1 140px" })} />
          <Button size="sm" variant="outline" icon="plus" onClick={addOne}>Add</Button>
          <Button size="sm" icon="check" disabled={!dirty || busy || !(units && units.length)} onClick={() => { setBusy(true); Promise.resolve(a.saveOrgUnits(units)).finally(() => setBusy(false)); }}>Save units</Button>
        </div>
      )}
      {canEdit && units && !units.length && <div style={{ fontSize: 12, color: "var(--destructive)", marginTop: 6 }}>Keep at least one unit.</div>}
    </DsCard>
  );
}

/* ── 87: my mobile number (My settings) ──────────────────────────────────── */
function MyPhoneCard() {
  const st = useStore();
  const a = useActions();
  const [v, setV] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => { if (a.loadMyPhone) a.loadMyPhone(); }, []);
  React.useEffect(() => { if (st.myPhoneLoaded) setV(st.myPhone || ""); }, [st.myPhoneLoaded, st.myPhone]);
  const role = st.session && st.session.role;
  if (!role || role === "developer") return null;
  return (
    <DsCard style={{ padding: 18 }} data-my-phone>
      <div style={{ fontSize: 15, fontWeight: 700 }}>Mobile number</div>
      <p style={{ fontSize: 12.5, color: "var(--muted-foreground)", margin: "4px 0 10px", lineHeight: 1.5 }}>Used only for text alerts when your hospital has texting set up (a STAT you have not acknowledged, an admission waiting for you, a sign-in code). Your director can see it; other hospitals never can.</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input aria-label="Mobile number" data-my-phone-input type="tel" inputMode="tel" autoComplete="tel" value={v} onChange={(e) => setV(e.target.value)} placeholder="555 123 4567" style={Object.assign({}, DS_INPUT, { flex: "1 1 180px" })} />
        <Button size="sm" icon="check" disabled={busy || v === (st.myPhone || "")} onClick={() => { setBusy(true); Promise.resolve(a.saveMyPhone(v)).finally(() => setBusy(false)); }}>Save</Button>
      </div>
    </DsCard>
  );
}

/* ── 126: the operator sets DocTurn's support contact (console) ──────────── */
function SupportContactCard() {
  const st = useStore();
  const a = useActions();
  const [email, setEmail] = React.useState("");
  const [phone, setPhone] = React.useState("");
  React.useEffect(() => { if (a.loadSupportContact) a.loadSupportContact(); }, []);
  React.useEffect(() => { if (st.supportContact) { setEmail(st.supportContact.email || ""); setPhone(st.supportContact.phone || ""); } }, [st.supportContact]);
  return (
    <DsCard style={{ padding: 18, marginTop: 14 }} data-support-contact-form>
      <div style={{ fontSize: 15, fontWeight: 700 }}>Support contact</div>
      <p style={{ fontSize: 12.5, color: "var(--muted-foreground)", margin: "4px 0 10px", lineHeight: 1.5 }}>Shown to every hospital on Help and on the sign-in screen's "Forgot password?". Leave both empty and Help says "Ask your director".</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input aria-label="Support e-mail" data-support-email type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="support@example.com" style={Object.assign({}, DS_INPUT, { flex: "1 1 200px" })} />
        <input aria-label="Support phone" data-support-phone type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+1 555 000 0000" style={Object.assign({}, DS_INPUT, { flex: "1 1 160px" })} />
        <Button size="sm" icon="check" onClick={() => a.saveSupportContact(email.trim(), phone.trim())}>Save</Button>
      </div>
    </DsCard>
  );
}

/* ── 64: a new version is ready ──────────────────────────────────────────── */
function dsTyping() {
  const el = document.activeElement;
  return !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|search|email|tel|number|password|url)?$/i.test(el.type || "")) || el.isContentEditable);
}
function UpdateReadyBar() {
  const st = useStore();
  const [typing, setTyping] = React.useState(false);
  const [blocked, setBlocked] = React.useState(null);
  React.useEffect(() => {
    if (!st.updateReady) return undefined;
    const check = () => setTyping(dsTyping());
    const later = () => setTimeout(check, 0);
    check();
    document.addEventListener("focusin", check);
    document.addEventListener("focusout", later);
    return () => { document.removeEventListener("focusin", check); document.removeEventListener("focusout", later); };
  }, [st.updateReady]);
  if (!st.updateReady || typing) return null;
  const update = () => {
    // Never lose what someone wrote: an unsent message (a draft, or one that
    // failed to send) is kept only in this page's memory.
    const unsent = (window.dtHasUnsentDrafts && window.dtHasUnsentDrafts()) || (window.DT.hasUnsentMessages && window.DT.hasUnsentMessages());
    if (unsent) { setBlocked("Send or clear your unsent message first, then update."); return; }
    window.location.reload();
  };
  return (
    <div data-update-ready role="status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "8px 16px", background: "var(--primary-tint)", borderBottom: "1px solid var(--status-active-rim)", color: "var(--status-active-fg)" }}>
      <Icon name="refresh-cw" size={17} color="var(--primary-ink)" />
      <span style={{ flex: "1 1 200px", fontSize: 13, fontWeight: 600 }}>{blocked || "A new version of DocTurn is ready."}</span>
      <button type="button" data-update-now onClick={update} style={{ minHeight: 40, padding: "0 14px", borderRadius: "var(--radius-md)", border: "none", background: "var(--primary)", color: "var(--primary-foreground)", fontWeight: 700, fontSize: 13, cursor: "pointer", fontFamily: "var(--font-sans)" }}>Update now</button>
    </div>
  );
}

Object.assign(window, { ForgotPasswordHelp, SetupChecklistCard, ApprovalsWaitingNotice, AlertReachScreen, DirectorSecurityScreen, HelpScreen, SupportContactLine, OrgTimeAndUnitsCard, MyPhoneCard, SupportContactCard, UpdateReadyBar, approvalsWaiting });
