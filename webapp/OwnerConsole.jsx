/* DocTurn web-app UI kit — the owner's console (role `developer`).

   One place for running the business: a home page about hospitals, people,
   money and what needs attention today; paged hospital and people lists with
   search on the server; one page per hospital (people, features, settings,
   audit trail, danger zone); website requests; security & compliance; the
   system's health; settings (operators and their roles, hosting settings).

   Everything here is the server's answer (routes/owner-console.ts and the
   older /api/dev routes); the server also decides what each operator role may
   do (server/operator-gate.ts) — buttons a role cannot use are hidden, never
   the only guard. Words: "hospital" everywhere; no module ids, setting names
   (except on the hosting-settings card, where the engineer needs them), raw
   ids or audit codes on screen. */

const OWN_NAV = [
  { id: "dashboard", label: "Home", icon: "home" },
  { id: "hospitals", label: "Hospitals", icon: "building-2" },
  { id: "people", label: "People", icon: "users" },
  { id: "dev-billing", label: "Billing", icon: "receipt" },
  { id: "website-requests", label: "Website requests", icon: "inbox" },
  { id: "security", label: "Security & compliance", icon: "shield-check" },
  { id: "system", label: "System", icon: "server" },
  { id: "owner-settings", label: "Settings", icon: "settings" },
];

const OWN_TOP = {
  dashboard: ["Home", "Your hospitals, people and money at a glance"],
  hospitals: ["Hospitals", "Every hospital on DocTurn"],
  people: ["People", "Everyone with an account, in every hospital"],
  "dev-billing": ["Billing", "Contracts, invoices and payments"],
  "website-requests": ["Website requests", "Order and demo requests from the website"],
  security: ["Security & compliance", "Compliance checks, audit trails and what each role may do"],
  system: ["System", "How the servers and background tasks are doing"],
  "owner-settings": ["Settings", "Operators, hosting settings and your own account"],
  settings: ["Hospital settings", "Rules for one hospital"],
  enterprise: ["Platform-wide settings", "Switches and notices for every hospital at once"],
  permissions: ["Roles & permissions", "What each role may do, per hospital"],
  "compliance-monitor": ["Compliance checks", "Continuous checks against the live system, and the auditor evidence pack"],
  compliance: ["Compliance by hospital", "Each hospital's audit trail and patient-record access"],
  "demo-access": ["Demo access", "Who can open the demo, and when they last did"],
  account: ["My account", "Your profile, password and two-step sign-in"],
  appearance: ["Appearance", "Colours, text size and this device's menu"],
};

const OWN_ROLE_WORDS = { hospitalist: "Hospitalist", er_doctor: "ER physician", er_director: "ER director", director: "Director", staff: "Nurse / staff", developer: "DocTurn operator" };
const OWN_OPERATOR_WORDS = { owner: "Owner", billing: "Billing", support: "Support", readonly: "Read-only" };
const OWN_STATUS = {
  active: { label: "Active", status: "accepted" },
  trial: { label: "Trial", status: "sent" },
  suspended: { label: "Suspended", status: "rejected" },
  deleting: { label: "Being deleted", status: "rejected" },
};
const OWN_STATES = [["AL","Alabama"],["AK","Alaska"],["AZ","Arizona"],["AR","Arkansas"],["CA","California"],["CO","Colorado"],["CT","Connecticut"],["DE","Delaware"],["DC","District of Columbia"],["FL","Florida"],["GA","Georgia"],["HI","Hawaii"],["ID","Idaho"],["IL","Illinois"],["IN","Indiana"],["IA","Iowa"],["KS","Kansas"],["KY","Kentucky"],["LA","Louisiana"],["ME","Maine"],["MD","Maryland"],["MA","Massachusetts"],["MI","Michigan"],["MN","Minnesota"],["MS","Mississippi"],["MO","Missouri"],["MT","Montana"],["NE","Nebraska"],["NV","Nevada"],["NH","New Hampshire"],["NJ","New Jersey"],["NM","New Mexico"],["NY","New York"],["NC","North Carolina"],["ND","North Dakota"],["OH","Ohio"],["OK","Oklahoma"],["OR","Oregon"],["PA","Pennsylvania"],["RI","Rhode Island"],["SC","South Carolina"],["SD","South Dakota"],["TN","Tennessee"],["TX","Texas"],["UT","Utah"],["VT","Vermont"],["VA","Virginia"],["WA","Washington"],["WV","West Virginia"],["WI","Wisconsin"],["WY","Wyoming"]];
const OWN_STATE_TZ = { AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix", AR: "America/Chicago", CA: "America/Los_Angeles", CO: "America/Denver", CT: "America/New_York", DE: "America/New_York", FL: "America/New_York", GA: "America/New_York", HI: "Pacific/Honolulu", ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis", IA: "America/Chicago", KS: "America/Chicago", KY: "America/New_York", LA: "America/Chicago", ME: "America/New_York", MD: "America/New_York", MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago", MS: "America/Chicago", MO: "America/Chicago", MT: "America/Denver", NE: "America/Chicago", NV: "America/Los_Angeles", NH: "America/New_York", NJ: "America/New_York", NM: "America/Denver", NY: "America/New_York", NC: "America/New_York", ND: "America/Chicago", OH: "America/New_York", OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York", RI: "America/New_York", SC: "America/New_York", SD: "America/Chicago", TN: "America/Chicago", TX: "America/Chicago", UT: "America/Denver", VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles", WV: "America/New_York", WI: "America/Chicago", WY: "America/Denver", DC: "America/New_York" };

/* ── small helpers ─────────────────────────────────────────────────────── */
function ownCall(method, path, body) { return window.DT.actions.secCall(method, path, body); }
function ownWhy(e) {
  const b = (e && e.body) || {};
  if (b.message) return b.message;
  return window.DT.secWhy ? window.DT.secWhy(e) : "The server refused. Nothing was changed.";
}
function ownToast(tone, title, msg) { window.DT.set((s) => { s.__toast = { tone, title, msg }; return s; }); }
function ownMoney(cents, currency) {
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency: String(currency || "usd").toUpperCase() }).format((cents || 0) / 100); } catch (e) { return "$" + ((cents || 0) / 100).toFixed(2); }
}
function ownDay(v) {
  if (!v) return "";
  const t = typeof v === "number" ? v : Date.parse(v.length === 10 ? v + "T12:00:00" : v);
  if (!isFinite(t)) return "";
  try { return new Date(t).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }); } catch (e) { return ""; }
}
function ownWhen(v) { return window.fmtWhen ? window.fmtWhen(v) : ownDay(v); }
function ownAgo(v) {
  if (!v) return "never";
  const ms = Date.now() - Date.parse(v);
  if (!isFinite(ms)) return "";
  const d = Math.floor(ms / 86400000);
  if (d >= 1) return d + " day" + (d === 1 ? "" : "s") + " ago";
  const h = Math.floor(ms / 3600000);
  if (h >= 1) return h + " hour" + (h === 1 ? "" : "s") + " ago";
  return "today";
}
function ownCan(cap) {
  const me = (window.DT.getState() || {}).ownerMe;
  if (!me) return true; // until /api/dev/me answers; the server decides anyway
  return (me.capabilities || []).indexOf(cap) >= 0;
}
function useOcFetch(path, deps) {
  const [state, setState] = React.useState({ data: null, error: null, loading: true });
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!path) return undefined;
    let live = true;
    setState((s) => ({ data: s.data, error: null, loading: true }));
    ownCall("GET", path).then((d) => { if (live) setState({ data: d, error: null, loading: false }); }, (e) => { if (live) setState({ data: null, error: ownWhy(e), loading: false }); });
    return () => { live = false; };
  }, [path, tick].concat(deps || []));
  return Object.assign({}, state, { reload: () => setTick((t) => t + 1) });
}
function useOcDebounced(value, ms) {
  const [v, setV] = React.useState(value);
  React.useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value]);
  return v;
}
function ownOpenHospital(id, tab) {
  window.DT.set((s) => { s.ownerHospital = { id: id, tab: tab || "overview" }; return s; });
  window.DT.actions.setNav("hospitals");
}
function OwnEmpty({ children }) {
  return <div style={{ padding: 22, textAlign: "center", fontSize: 13.5, color: "var(--muted-foreground)" }}>{children}</div>;
}
function OwnError({ text }) {
  if (!text) return null;
  return <div role="alert" style={{ padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--status-rejected-bg)", color: "var(--status-rejected-fg)", fontSize: 13, lineHeight: 1.45 }}>{text}</div>;
}
function OwnPager({ page, size, total, onPage }) {
  const pages = Math.max(1, Math.ceil((total || 0) / size));
  if (pages <= 1) return <div data-pager style={{ fontSize: 12.5, color: "var(--muted-foreground)", padding: "10px 4px" }}>{total || 0} shown</div>;
  return (
    <div data-pager style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "10px 4px" }}>
      <Button size="sm" variant="outline" icon="chevron-left" disabled={page <= 1} onClick={() => onPage(page - 1)} style={{ minHeight: 44 }}>Previous</Button>
      <span style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Page {page} of {pages} · {total} in all</span>
      <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)} style={{ minHeight: 44 }}>Next<Icon name="chevron-right" size={14} /></Button>
    </div>
  );
}
function OwnSearch({ value, onChange, placeholder, label }) {
  return <div style={{ flex: "1 1 220px", minWidth: 0 }}><Field icon="search" label={label} value={value} onChange={onChange} placeholder={placeholder} /></div>;
}
function OwnSelect({ label, value, onChange, options }) {
  return window.DSelect ? <window.DSelect label={label} value={value} onChange={onChange} options={options} />
    : <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>;
}
function OwnTabs({ tabs, active, onChange }) {
  return (
    <div role="tablist" style={{ display: "flex", gap: 6, overflowX: "auto", borderBottom: "1px solid var(--border)", marginBottom: 16, paddingBottom: 1 }}>
      {tabs.map(([id, label]) => (
        <button key={id} type="button" role="tab" aria-selected={active === id} data-tab={id} onClick={() => onChange(id)}
          style={{ flex: "none", minHeight: 44, padding: "0 14px", border: "none", borderBottom: active === id ? "2px solid var(--primary)" : "2px solid transparent", background: "transparent", color: active === id ? "var(--primary-ink)" : "var(--muted-foreground)", fontWeight: 600, fontSize: 13.5, cursor: "pointer", fontFamily: "inherit" }}>{label}</button>
      ))}
    </div>
  );
}
function OwnStatusBadge({ status }) {
  const s = OWN_STATUS[status] || OWN_STATUS.active;
  return <span data-hospital-status={status}><Badge status={s.status}>{s.label}</Badge></span>;
}
function ownDownload(path, fallbackName) {
  return fetch(path, { credentials: "include" }).then((res) => {
    if (!res.ok) return res.json().catch(() => ({})).then((b) => { const e = new Error(b.error || "download_failed"); e.status = res.status; e.body = b; throw e; });
    const cd = res.headers.get("Content-Disposition") || "";
    const m = cd.match(/filename="([^"]+)"/);
    return res.blob().then((blob) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = m ? m[1] : fallbackName;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 1500);
      return m ? m[1] : fallbackName;
    });
  });
}

/* ── the console frame: who am I, website badge, the view-as reason ───── */
function OwnerConsoleFrame({ children }) {
  const st = useStore();
  React.useEffect(() => {
    // The menu's count of new website requests, kept fresh while the console is open.
    const count = () => ownCall("GET", "/api/dev/website-requests/count").then((r) => window.DT.set((s) => { s.ownerOverview = Object.assign({}, s.ownerOverview, { newWebsiteRequests: r.new }); return s; }), () => {});
    count();
    const t = setInterval(count, 60000);
    ownCall("GET", "/api/dev/me").then((me) => window.DT.set((s) => { s.ownerMe = me; return s; }), () => {});
    ownCall("GET", "/api/dev/sign-in-address").then((r) => window.DT.set((s) => { s.signInAddress = r.url; return s; }), () => {});
    return () => clearInterval(t);
  }, []);
  return <React.Fragment>{children}{st.__viewAsAsk ? <ViewAsReasonDialog ask={st.__viewAsAsk} /> : null}</React.Fragment>;
}

// Opening a person's or a hospital's screens: read-only, with a stated reason
// that goes into that hospital's audit trail.
function ViewAsReasonDialog({ ask }) {
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const close = () => window.DT.set((s) => { s.__viewAsAsk = null; return s; });
  const t = ask.target || {};
  const who = ask.kind === "org" ? (t.name || "this hospital") : (t.name || "this person");
  const ok = reason.trim().length >= 4;
  const go = () => {
    if (!ok || busy) return;
    setBusy(true);
    const a = window.DT.actions;
    Promise.resolve(ask.kind === "org" ? a.manageOrg(t, reason.trim()) : a.impersonate(t, reason.trim())).then(() => setBusy(false), () => setBusy(false));
  };
  return (
    <Modal title={"View as " + who} subtitle="Read-only. Nothing can be sent or changed while you look." icon="eye" width={480} onClose={close}
      children={
        <div data-view-as-dialog style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ fontSize: 13, lineHeight: 1.55 }}>
            You will see {ask.kind === "org" ? "this hospital's screens as its director sees them" : "exactly what " + who + " sees"}. Messages are not marked read and nothing is acknowledged for them. A banner at the top takes you back.
          </div>
          <div data-view-as-reason>
            <Field label="Why are you looking?" icon="message-square" value={reason} onChange={(v) => setReason(v.slice(0, 200))}
              placeholder="e.g. Support request: can't see the on-call list" help="Saved in the hospital's audit trail. Do not include patient details." />
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
            <Button variant="outline" size="sm" onClick={close}>Cancel</Button>
            <Button size="sm" icon="eye" onClick={go} disabled={!ok || busy} style={{ opacity: ok && !busy ? 1 : 0.5 }}>{busy ? "Opening…" : "View read-only"}</Button>
          </div>
        </div>
      } />
  );
}

/* ── Home ──────────────────────────────────────────────────────────────── */
function OwnTile({ label, value, sub, onClick, testid }) {
  return (
    <div data-home-tile={testid} style={{ flex: "1 1 160px", minWidth: 0, display: "flex" }}>
      <Card hover={!!onClick} onClick={onClick} style={{ padding: 16, flex: 1, minWidth: 0, cursor: onClick ? "pointer" : "default" }}>
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", fontWeight: 600 }}>{label}</div>
        <div style={{ fontSize: 24, fontWeight: 800, marginTop: 4, fontVariantNumeric: "tabular-nums", wordBreak: "break-word" }}>{value}</div>
        {sub && <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 4, lineHeight: 1.4 }}>{sub}</div>}
      </Card>
    </div>
  );
}

function OwnerHome() {
  const o = useOcFetch("/api/dev/overview");
  const [wizard, setWizard] = React.useState(false);
  const d = o.data;
  const go = (nav, orgId) => { if (nav === "hospitals" && orgId) ownOpenHospital(orgId); else window.DT.actions.setNav(nav); };
  const moneyRows = d ? Object.keys(d.money || {}) : [];
  const owed = moneyRows.length ? moneyRows.map((c) => ownMoney(d.money[c].owedCents, c)).join(" + ") : ownMoney(0, "usd");
  const overdue = moneyRows.length ? moneyRows.map((c) => ownMoney(d.money[c].overdueCents, c)).join(" + ") : ownMoney(0, "usd");
  const paid = moneyRows.length ? moneyRows.map((c) => ownMoney(d.money[c].paidThisMonthCents, c)).join(" + ") : ownMoney(0, "usd");
  return (
    <PageWrap>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 16 }}>
        <div style={{ flex: "1 1 200px", fontSize: 13, color: "var(--muted-foreground)" }}>{d && d.me ? "Signed in as " + d.me.label + "." : ""}</div>
        {ownCan("hospitals.write") && <Button icon="plus" onClick={() => setWizard(true)}>New hospital</Button>}
      </div>
      <OwnError text={o.error} />
      {!d && !o.error && <Card><OwnEmpty>Loading…</OwnEmpty></Card>}
      {d && (
        <React.Fragment>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 20 }}>
            <OwnTile testid="hospitals" label="Hospitals" value={d.hospitals.total} onClick={() => go("hospitals")}
              sub={d.hospitals.active + " active · " + d.hospitals.trial + " on trial · " + d.hospitals.suspended + " suspended" + (d.hospitals.deleting ? " · " + d.hospitals.deleting + " being deleted" : "")} />
            <OwnTile testid="people" label="People" value={d.people.signedIn30Days} onClick={() => go("people")}
              sub={"signed in within 30 days, of " + d.people.notDeactivated + " who can sign in"} />
            <OwnTile testid="owed" label="Money owed to you" value={owed} onClick={() => go("dev-billing")}
              sub={"Overdue: " + overdue + " · " + d.issuedUnpaid + " unpaid invoice" + (d.issuedUnpaid === 1 ? "" : "s")} />
            <OwnTile testid="paid" label="Paid this month" value={paid} onClick={() => go("dev-billing")} />
            <OwnTile testid="renewals" label="Renewals in 60 days" value={d.renewals.length} onClick={() => go("dev-billing")}
              sub={d.renewals.length ? d.renewals.slice(0, 2).map((r) => r.hospital + " " + ownDay(r.endDate)).join(" · ") : "None due"} />
            <OwnTile testid="requests" label="New website requests" value={d.newWebsiteRequests} onClick={() => go("website-requests")} />
          </div>
          <SectionTitle>Needs attention today</SectionTitle>
          <Card style={{ padding: 0, overflow: "hidden", marginBottom: 20 }}>
            <div data-attention>
              {d.attention.length === 0 && <OwnEmpty>Nothing needs you today.</OwnEmpty>}
              {d.attention.map((a, i) => (
                <button key={i} type="button" data-attention-item={a.kind} onClick={() => go(a.nav, a.orgId)}
                  style={{ width: "100%", display: "flex", gap: 10, alignItems: "center", padding: "12px 16px", minHeight: 48, border: "none", borderTop: i ? "1px solid var(--border)" : "none", background: "var(--card)", textAlign: "left", cursor: "pointer", fontFamily: "inherit", color: "var(--foreground)" }}>
                  <Icon name={{ compliance: "shield-alert", job: "alert-triangle", suspended: "pause", deletion: "trash-2", overdue: "receipt", website: "inbox" }[a.kind] || "alert-circle"} size={16} color={a.kind === "website" ? "var(--primary-ink)" : "var(--status-pending)"} />
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13.5 }}>{a.text}</span>
                  <Icon name="chevron-right" size={15} color="var(--muted-foreground)" />
                </button>
              ))}
            </div>
          </Card>
          {d.renewals.length > 0 && (
            <React.Fragment>
              <SectionTitle>Contracts ending in the next 60 days</SectionTitle>
              <Card style={{ padding: 0, overflow: "hidden" }}>
                {d.renewals.map((r, i) => (
                  <div key={r.orgId} style={{ display: "flex", gap: 10, padding: "11px 16px", borderTop: i ? "1px solid var(--border)" : "none", flexWrap: "wrap" }}>
                    <span style={{ flex: "1 1 160px", fontWeight: 600, fontSize: 13.5 }}>{r.hospital}</span>
                    <span style={{ fontSize: 13, color: "var(--muted-foreground)" }}>{r.trial ? "Trial ends " : "Ends "}{ownDay(r.endDate)}</span>
                  </div>
                ))}
              </Card>
            </React.Fragment>
          )}
        </React.Fragment>
      )}
      {wizard && <NewHospitalWizard onClose={() => { setWizard(false); o.reload(); }} />}
    </PageWrap>
  );
}

/* ── New hospital: a guided flow ending with the welcome pack ─────────── */
function NewHospitalWizard({ onClose, prefill }) {
  const [step, setStep] = React.useState(1);
  const [f, setF] = React.useState({ name: (prefill && prefill.name) || "", code: "", state: "", city: null, timezone: "America/New_York", tzSource: "default", directorName: (prefill && prefill.contactName) || "", directorUsername: "", billingNext: true });
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState(null);
  const [made, setMade] = React.useState(null);
  const [copied, setCopied] = React.useState(false);
  const set = (k, v) => { setErr(null); setF((x) => Object.assign({}, x, { [k]: v })); };
  const setState = (code) => setF((x) => Object.assign({}, x, { state: code }, OWN_STATE_TZ[code] && x.tzSource !== "manual" ? { timezone: OWN_STATE_TZ[code], tzSource: "state" } : {}));
  const step1ok = f.name.trim().length > 0 && (!f.code || /^[A-Z0-9]{2,8}$/.test(f.code));
  const step2ok = f.directorName.trim().length > 0 && /^\S{3,}$/.test(f.directorUsername.trim());
  const create = () => {
    if (busy) return;
    setBusy(true); setErr(null);
    const body = { name: f.name.trim(), timezone: f.timezone, director: { displayName: f.directorName.trim(), username: f.directorUsername.trim().toLowerCase() } };
    if (f.code) body.code = f.code;
    if (f.state) body.state = f.state;
    if (f.city) body.city = f.city;
    ownCall("POST", "/api/dev/organizations", body).then((org) => {
      setBusy(false); setMade(org); setStep(4);
      if (window.DT.actions.loadOrgAdmin) window.DT.actions.loadOrgAdmin();
      if (window.DT.actions.reloadOrgs) window.DT.actions.reloadOrgs();
    }, (e) => {
      setBusy(false);
      const code = e && e.body && e.body.error;
      setErr(code === "code_taken" ? "That hospital code is already used. Pick another." : code === "username_taken" ? "That username is taken." : ownWhy(e));
      if (code === "code_taken") setStep(1);
    });
  };
  const pack = made && made.director && window.dtWelcomePack ? window.dtWelcomePack({ orgName: made.name, orgCode: made.code, name: made.director.displayName, username: made.director.username, temporaryPassword: made.director.temporaryPassword, firstSteps: "As director, add your colleagues under Directory, then People." }) : "";
  const copy = () => { try { navigator.clipboard.writeText(pack).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); } catch (e) {} };
  const steps = ["Hospital", "First director", "Contract", "Welcome pack"];
  return (
    <Modal title="New hospital" subtitle={"Step " + step + " of 4 · " + steps[step - 1]} icon="building-2" width={560} onClose={onClose}
      children={
        <div data-new-hospital={step} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {step === 1 && (
            <React.Fragment>
              {window.OrgAutocomplete
                ? <window.OrgAutocomplete value={f.name} onText={(v) => set("name", v)} onPick={(it) => setF((x) => Object.assign({}, x, { name: it.name, code: (it.code || x.code || "").toUpperCase().slice(0, 8), state: it.state || x.state, city: it.city || null }, it.timezone ? { timezone: it.timezone, tzSource: "lookup" } : {}))} />
                : <Field label="Hospital name" value={f.name} onChange={(v) => set("name", v)} />}
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                <div data-new-code style={{ flex: "1 1 140px", minWidth: 0 }}><Field label="Hospital code" icon="hash" value={f.code} onChange={(v) => set("code", v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8))} placeholder="e.g. LAKE" help="2 to 8 letters or digits. People type it when they sign in. Left empty, one is made from the name." /></div>
                <div data-new-state style={{ flex: "1 1 180px", minWidth: 0 }}><OwnSelect label="State" value={f.state} onChange={setState} options={[{ value: "", label: "Choose…" }].concat(OWN_STATES.map(([c, n]) => ({ value: c, label: n })))} /></div>
              </div>
              <div data-new-tz>
                <OwnSelect label="Time zone" value={f.timezone} onChange={(v) => setF((x) => Object.assign({}, x, { timezone: v, tzSource: "manual" }))} options={window.tzSelectOptions ? window.tzSelectOptions(f.timezone) : [{ value: f.timezone, label: f.timezone }]} />
                <div data-tz-source style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 5 }}>
                  {f.tzSource === "state" ? "From the hospital's state." : f.tzSource === "lookup" ? "From the hospital lookup." : f.tzSource === "manual" ? "Chosen by you." : "Pick the state and this follows it."}
                </div>
              </div>
            </React.Fragment>
          )}
          {step === 2 && (
            <React.Fragment>
              <div style={{ fontSize: 13, lineHeight: 1.5, color: "var(--muted-foreground)" }}>The director signs in first and adds everyone else.</div>
              <div data-new-director-name><Field label="Director's full name" icon="user" value={f.directorName} onChange={(v) => set("directorName", v)} placeholder="Dr. Jane Smith" /></div>
              <div data-new-director-username><Field label="Their username" icon="at-sign" value={f.directorUsername} onChange={(v) => set("directorUsername", v)} placeholder="jane.smith" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" help="3 or more characters, no spaces." /></div>
            </React.Fragment>
          )}
          {step === 3 && (
            <React.Fragment>
              <div style={{ fontSize: 13, lineHeight: 1.55 }}>A hospital starts with no contract and is not billed. You can add the plan, price and trial dates in Billing.</div>
              <label style={{ display: "flex", gap: 10, alignItems: "center", fontSize: 13.5, minHeight: 44 }}>
                <input type="checkbox" checked={f.billingNext} onChange={(e) => set("billingNext", e.target.checked)} style={{ width: 20, height: 20 }} />
                Open Billing for this hospital when I finish
              </label>
              <div style={{ fontSize: 13, background: "var(--secondary)", borderRadius: "var(--radius-md)", padding: 12, lineHeight: 1.6 }}>
                <b>{f.name}</b>{f.code ? " · code " + f.code : ""}{f.state ? " · " + f.state : ""}<br />Time zone {f.timezone}<br />First director {f.directorName} ({f.directorUsername.trim().toLowerCase()})
              </div>
            </React.Fragment>
          )}
          {step === 4 && made && (
            <React.Fragment>
              <div style={{ fontSize: 13.5 }}><b>{made.name}</b> is ready. Send this to {made.director.displayName}. The password is shown only now.</div>
              <pre data-welcome-text style={{ whiteSpace: "pre-wrap", fontFamily: "var(--font-sans)", fontSize: 13, lineHeight: 1.55, background: "var(--secondary)", borderRadius: "var(--radius-md)", padding: 14, margin: 0, maxHeight: 280, overflowY: "auto" }}>{pack}</pre>
            </React.Fragment>
          )}
          <OwnError text={err} />
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            {step > 1 && step < 4 ? <Button variant="outline" size="sm" icon="arrow-left" onClick={() => setStep(step - 1)}>Back</Button> : <span />}
            {step === 1 && <Button size="sm" onClick={() => setStep(2)} disabled={!step1ok} style={{ opacity: step1ok ? 1 : 0.5 }}>Next</Button>}
            {step === 2 && <Button size="sm" onClick={() => setStep(3)} disabled={!step2ok} style={{ opacity: step2ok ? 1 : 0.5 }}>Next</Button>}
            {step === 3 && <Button size="sm" icon="check" onClick={create} disabled={busy}>{busy ? "Creating…" : "Create hospital"}</Button>}
            {step === 4 && (
              <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
                <Button size="sm" variant="outline" icon={copied ? "check" : "copy"} onClick={copy}>{copied ? "Copied" : "Copy welcome pack"}</Button>
                <Button size="sm" onClick={() => { onClose(); if (f.billingNext) window.DT.actions.setNav("dev-billing"); else ownOpenHospital(made.id); }}>Done</Button>
              </span>
            )}
          </div>
        </div>
      } />
  );
}

/* ── Hospitals ─────────────────────────────────────────────────────────── */
function HospitalsPage() {
  const st = useStore();
  const sel = st.ownerHospital;
  if (sel && sel.id) return <HospitalPage id={sel.id} tab={sel.tab} />;
  return <HospitalList />;
}

function HospitalList() {
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [sort, setSort] = React.useState("name");
  const [page, setPage] = React.useState(1);
  const [wizard, setWizard] = React.useState(false);
  const dq = useOcDebounced(q, 250);
  React.useEffect(() => setPage(1), [dq, status, sort]);
  const path = "/api/dev/hospitals?size=25&page=" + page + "&sort=" + sort + (status ? "&status=" + status : "") + (dq ? "&q=" + encodeURIComponent(dq) : "");
  const r = useOcFetch(path);
  const d = r.data;
  return (
    <PageWrap>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 12 }}>
        <OwnSearch value={q} onChange={setQ} placeholder="Search by name, code or city" />
        <div style={{ flex: "1 1 150px", minWidth: 0 }}><OwnSelect label="Status" value={status} onChange={setStatus} options={[{ value: "", label: "All" }, { value: "active", label: "Active" }, { value: "trial", label: "Trial" }, { value: "suspended", label: "Suspended" }, { value: "deleting", label: "Being deleted" }]} /></div>
        <div style={{ flex: "1 1 150px", minWidth: 0 }}><OwnSelect label="Sort by" value={sort} onChange={setSort} options={[{ value: "name", label: "Name" }, { value: "people", label: "Most people" }, { value: "signin", label: "Last sign-in" }, { value: "status", label: "Status" }, { value: "code", label: "Hospital code" }]} /></div>
        {ownCan("hospitals.write") && <Button icon="plus" onClick={() => setWizard(true)} style={{ minHeight: 44 }}>New hospital</Button>}
      </div>
      <OwnError text={r.error} />
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div data-hospital-list>
          {!d && !r.error && <OwnEmpty>Loading…</OwnEmpty>}
          {d && d.hospitals.length === 0 && <OwnEmpty>{dq || status ? "No hospital matches." : "No hospitals yet. Create the first one."}</OwnEmpty>}
          {d && d.hospitals.map((h, i) => (
            <button key={h.id} type="button" data-hospital-row={h.code} onClick={() => ownOpenHospital(h.id)}
              style={{ width: "100%", display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", padding: "12px 16px", minHeight: 56, border: "none", borderTop: i ? "1px solid var(--border)" : "none", background: "var(--card)", textAlign: "left", cursor: "pointer", fontFamily: "inherit", color: "var(--foreground)" }}>
              <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 14, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>{h.name} <OwnStatusBadge status={h.status} /></div>
                <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>Code {h.code}{h.city || h.state ? " · " + [h.city, h.state].filter(Boolean).join(", ") : ""}</div>
              </div>
              <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", textAlign: "right" }}>
                <div><b style={{ color: "var(--foreground)" }}>{h.signedIn30Days}</b> of {h.notDeactivated} signed in within 30 days</div>
                <div>Last sign-in {ownAgo(h.lastSignInAt)}</div>
              </div>
            </button>
          ))}
        </div>
      </Card>
      {d && <OwnPager page={d.page} size={d.size} total={d.total} onPage={setPage} />}
      {ownCan("billing.read") && <DeletedHospitalInvoices />}
      {wizard && <NewHospitalWizard onClose={() => { setWizard(false); r.reload(); }} />}
    </PageWrap>
  );
}

// Invoices of hospitals that were deleted: kept, with the hospital's name and
// code as they were, so the invoice numbers have no gaps.
function DeletedHospitalInvoices() {
  const r = useOcFetch("/api/dev/billing/retained-invoices");
  const list = (r.data && r.data.invoices) || [];
  if (!list.length) return null;
  return (
    <div style={{ marginTop: 20 }}>
      <SectionTitle>Invoices of deleted hospitals</SectionTitle>
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div data-retained-invoices>
          {list.map((i, k) => (
            <div key={i.id} data-retained-invoice={i.number} style={{ display: "flex", gap: 10, flexWrap: "wrap", padding: "10px 16px", borderTop: k ? "1px solid var(--border)" : "none", fontSize: 13, color: "var(--muted-foreground)" }}>
              <b style={{ color: "var(--foreground)" }}>{i.number}</b>
              <span style={{ flex: "1 1 160px" }}>{i.hospital} (code {i.hospitalCode}) · hospital deleted</span>
              <span>{ownMoney(i.totalCents, i.currency)} · {i.status === "paid" ? "paid " + ownDay(i.paidAt) : i.status === "issued" ? "issued, unpaid" : i.status}</span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

function HospitalPage({ id, tab }) {
  const st = useStore();
  const h = useOcFetch("/api/dev/hospitals/" + id);
  const d = h.data;
  const setTab = (t) => window.DT.set((s) => { s.ownerHospital = { id: id, tab: t }; return s; });
  const back = () => window.DT.set((s) => { s.ownerHospital = null; return s; });
  const org = d ? Object.assign({}, (st.orgs || []).find((o) => o.id === d.id) || {}, { id: d.id, name: d.name, code: d.code, timezone: d.timezone, city: d.city, state: d.state, suspendedAt: d.suspendedAt, suspendedReason: d.suspendedReason }) : null;
  const tabs = [["overview", "Overview"], ["people", "People"], ["features", "Features"], ["settings", "Settings"], ["audit", "Audit trail"], ["danger", "Danger zone"]];
  return (
    <PageWrap>
      <div data-hospital-back style={{ position: "sticky", top: 0, zIndex: 5, background: "var(--secondary)", padding: "6px 0", marginBottom: 6 }}>
        <Button variant="ghost" size="sm" icon="arrow-left" onClick={back} style={{ minHeight: 44 }}>All hospitals</Button>
      </div>
      <OwnError text={h.error} />
      {!d && !h.error && <Card><OwnEmpty>Loading…</OwnEmpty></Card>}
      {d && (
        <React.Fragment>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
            <h2 data-hospital-name style={{ fontSize: 20, fontWeight: 800, margin: 0 }}>{d.name}</h2>
            <OwnStatusBadge status={d.status} />
            <span style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Hospital code {d.code}</span>
          </div>
          {d.deletionDueAt && (
            <div data-deletion-banner style={{ padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--status-rejected-bg)", color: "var(--status-rejected-fg)", fontSize: 13, marginBottom: 12 }}>
              Scheduled for deletion on {ownDay(d.deletionDueAt)}. Nobody can sign in meanwhile. You can cancel it under Danger zone.
            </div>
          )}
          <OwnTabs tabs={tabs} active={tab || "overview"} onChange={setTab} />
          {(tab || "overview") === "overview" && <HospitalOverview d={d} org={org} reload={h.reload} />}
          {tab === "people" && <PeopleList orgId={d.id} orgCode={d.code} orgName={d.name} />}
          {tab === "features" && <HospitalFeatures org={org} people={d.people} />}
          {tab === "settings" && (window.OrgConfig ? <window.OrgConfig scope={d.code} org={org} /> : <OwnEmpty>Loading…</OwnEmpty>)}
          {tab === "audit" && <AuditTrail orgId={d.id} />}
          {tab === "danger" && <DangerZone d={d} org={org} reload={h.reload} />}
        </React.Fragment>
      )}
    </PageWrap>
  );
}

function HospitalOverview({ d, org, reload }) {
  const [edit, setEdit] = React.useState(false);
  const row = (label, value) => <div style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 13.5, padding: "8px 0", borderTop: "1px solid var(--border)", flexWrap: "wrap" }}><span style={{ color: "var(--muted-foreground)" }}>{label}</span><b style={{ textAlign: "right" }}>{value}</b></div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Card style={{ padding: 16 }}>
        {row("People who can sign in", d.people.notDeactivated + " of " + d.people.total + " accounts")}
        {row("Signed in within 30 days", d.people.signedIn30Days)}
        {row("Place", [d.city, d.state].filter(Boolean).join(", ") || "Not set")}
        {row("Time zone", d.timezone)}
        {row("Contract", d.contract ? (d.contract.status === "trial" ? "Trial" : "Active") + (d.contract.endDate ? ", ends " + ownDay(d.contract.endDate) : "") + " · " + d.contract.committedSeats + " seats" : "None. Not billed.")}
        {row("Sign-in address", d.signInAddress)}
      </Card>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {ownCan("hospitals.write") && <Button variant="outline" icon="pencil" onClick={() => setEdit(true)} style={{ minHeight: 44 }}>Edit details</Button>}
        {ownCan("viewAs") && <Button variant="outline" icon="eye" onClick={() => window.DT.actions.manageOrg(org)} style={{ minHeight: 44 }}>View as director (read-only)</Button>}
        {ownCan("billing.read") && <Button variant="outline" icon="receipt" onClick={() => window.DT.actions.setNav("dev-billing")} style={{ minHeight: 44 }}>Billing</Button>}
      </div>
      {edit && window.EditOrgModal && <window.EditOrgModal org={org} onClose={() => { setEdit(false); reload(); }} />}
    </div>
  );
}

// Switching a feature OFF for a hospital asks first, naming the hospital and
// what its people lose. Switching ON needs no confirmation.
function HospitalFeatures({ org, people }) {
  const st = useStore();
  const registry = st.moduleRegistry || [];
  const map = (st.orgModules || {})[org.id] || null;
  const [confirm, setConfirm] = React.useState(null);
  const [busy, setBusy] = React.useState(null);
  const canChange = ownCan("hospitals.features");
  React.useEffect(() => { window.DT.actions.loadOrgModules && window.DT.actions.loadOrgModules(org.id).catch(() => {}); }, [org.id]);
  const labelOf = (id) => (registry.find((m) => m.id === id) || {}).label || "another feature";
  const flip = (m, on) => {
    setBusy(m.id);
    Promise.resolve(window.DT.actions.setModule(org.id, m.id, on)).then(() => { setBusy(null); setConfirm(null); ownToast(on ? "accepted" : "sent", (on ? "Switched on: " : "Switched off: ") + m.label, org.name); }, () => { setBusy(null); setConfirm(null); });
  };
  const groups = [];
  registry.forEach((m) => { let g = groups.find((x) => x.name === m.group); if (!g) { g = { name: m.group, items: [] }; groups.push(g); } g.items.push(m); });
  return (
    <div>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginBottom: 12, lineHeight: 1.5 }}>Features this hospital's people can use. Open apps update within seconds of a change.{!canChange ? " Your role can look but not change them." : ""}</div>
      {!map && <Card><OwnEmpty>Loading…</OwnEmpty></Card>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 320px), 1fr))", gap: 12 }}>
        {map && groups.map((g) => (
          <Card key={g.name} style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ padding: "9px 16px", background: "var(--secondary)", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>{g.name}</div>
            {g.items.map((m, i) => {
              const on = map[m.id] !== false;
              const blocked = (m.requires || []).some((r) => map[r] === false);
              return (
                <div key={m.id} data-feature={m.label} style={{ display: "flex", gap: 10, alignItems: "flex-start", padding: "10px 16px", borderTop: i ? "1px solid var(--border)" : "none", opacity: blocked ? 0.6 : 1 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{m.label} {on && !blocked ? <Badge status="accepted">On</Badge> : <Badge status="offline">Off</Badge>}</div>
                    <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2, lineHeight: 1.45 }}>{m.blurb}</div>
                    {blocked && <div style={{ fontSize: 12, color: "var(--status-pending-fg)", marginTop: 3 }}>Needs {(m.requires || []).map(labelOf).join(", ")} on first.</div>}
                  </div>
                  {window.ModToggle && <window.ModToggle label={m.label} on={on && !blocked} disabled={!canChange || blocked || busy === m.id} onChange={(v) => (v ? flip(m, true) : setConfirm(m))} />}
                </div>
              );
            })}
          </Card>
        ))}
      </div>
      {confirm && (
        <Modal title={"Switch off " + confirm.label + "?"} subtitle={org.name} icon="alert-triangle" width={480} onClose={() => setConfirm(null)}
          children={
            <div data-feature-confirm style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ fontSize: 13.5, lineHeight: 1.55 }}>
                <b>{(people && people.notDeactivated) || 0} {((people && people.notDeactivated) || 0) === 1 ? "person" : "people"} at {org.name}</b> {((people && people.notDeactivated) || 0) === 1 ? "loses" : "lose"} this at once, on every open screen:
                <div style={{ marginTop: 6, color: "var(--muted-foreground)" }}>{confirm.blurb}</div>
              </div>
              <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>You can switch it back on at any time.</div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                <Button variant="outline" size="sm" onClick={() => setConfirm(null)}>Keep it on</Button>
                <Button size="sm" onClick={() => flip(confirm, false)} disabled={!!busy} style={{ background: "var(--destructive)", borderColor: "var(--destructive)" }}>{busy ? "Switching off…" : "Switch off for " + org.name}</Button>
              </div>
            </div>
          } />
      )}
    </div>
  );
}

function AuditTrail({ orgId }) {
  const [kind, setKind] = React.useState("audit");
  const [page, setPage] = React.useState(1);
  React.useEffect(() => setPage(1), [kind]);
  const r = useOcFetch("/api/dev/organizations/" + orgId + "/trail?size=50&kind=" + kind + "&page=" + page);
  const d = r.data;
  return (
    <div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        <Button size="sm" variant={kind === "audit" ? "default" : "outline"} onClick={() => setKind("audit")} style={{ minHeight: 44 }}>What people did</Button>
        <Button size="sm" variant={kind === "phi" ? "default" : "outline"} onClick={() => setKind("phi")} style={{ minHeight: 44 }}>Who opened patient records</Button>
      </div>
      <OwnError text={r.error} />
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div data-audit-rows>
          {!d && !r.error && <OwnEmpty>Loading…</OwnEmpty>}
          {d && d.rows.length === 0 && <OwnEmpty>Nothing recorded yet.</OwnEmpty>}
          {d && d.rows.map((row, i) => (
            <div key={row.id} data-audit-row style={{ display: "flex", gap: 10, padding: "10px 16px", borderTop: i ? "1px solid var(--border)" : "none", flexWrap: "wrap", fontSize: 13 }}>
              <span style={{ flex: "0 0 150px", color: "var(--muted-foreground)" }}>{ownWhen(row.at)}</span>
              <span style={{ flex: "1 1 200px", minWidth: 0 }}><b>{row.who}</b>{row.viewingAs ? <span style={{ color: "var(--muted-foreground)" }}> (viewing as {row.viewingAs})</span> : null}: {row.what}</span>
              {row.risk === "high" && <Badge status="pending">Important</Badge>}
            </div>
          ))}
        </div>
      </Card>
      {d && <OwnPager page={d.page} size={d.size} total={d.total} onPage={setPage} />}
    </div>
  );
}

// Destructive and access-ending actions, apart from everything harmless.
function DangerZone({ d, org, reload }) {
  const [suspend, setSuspend] = React.useState(false);
  const [del, setDel] = React.useState(false);
  const [typed, setTyped] = React.useState("");
  const [busy, setBusy] = React.useState(null);
  const [err, setErr] = React.useState(null);
  const [exported, setExported] = React.useState(null);
  const owner = ownCan("hospitals.delete");
  const download = () => {
    setBusy("export"); setErr(null);
    ownDownload("/api/dev/organizations/" + d.id + "/export", "docturn-" + d.code + "-export.zip").then((name) => { setBusy(null); setExported(name); }, (e) => { setBusy(null); setErr(ownWhy(e)); });
  };
  const schedule = () => {
    setBusy("schedule"); setErr(null);
    ownCall("POST", "/api/dev/organizations/" + d.id + "/schedule-deletion", { confirmCode: typed }).then(() => { setBusy(null); setDel(false); setTyped(""); reload(); ownToast("sent", "Deletion scheduled", d.name + " will be deleted in " + d.graceDays + " days unless you cancel."); }, (e) => { setBusy(null); setErr(ownWhy(e)); });
  };
  const cancel = () => {
    setBusy("cancel"); setErr(null);
    ownCall("POST", "/api/dev/organizations/" + d.id + "/cancel-deletion", {}).then(() => { setBusy(null); reload(); ownToast("accepted", "Deletion cancelled", d.name + " is kept."); }, (e) => { setBusy(null); setErr(ownWhy(e)); });
  };
  const box = { padding: 16, display: "flex", flexDirection: "column", gap: 10, border: "1px solid var(--destructive)" };
  return (
    <div data-danger-zone style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <OwnError text={err} />
      <Card style={box}>
        <div style={{ fontWeight: 700 }}>{d.suspendedAt ? "Reactivate this hospital" : "Suspend this hospital"}</div>
        <div style={{ fontSize: 13, lineHeight: 1.5, color: "var(--muted-foreground)" }}>{d.suspendedAt ? "Lets its people sign in again." : "Signs everyone out at once and stops anyone signing in. Nothing is deleted."}</div>
        <div><Button variant="outline" icon={d.suspendedAt ? "play" : "pause"} disabled={!ownCan("hospitals.write") || !!d.deletionDueAt} onClick={() => setSuspend(true)} style={{ minHeight: 44 }}>{d.suspendedAt ? "Reactivate…" : "Suspend…"}</Button></div>
      </Card>
      <Card style={box}>
        <div style={{ fontWeight: 700 }}>Download all of this hospital's data</div>
        <div style={{ fontSize: 13, lineHeight: 1.5, color: "var(--muted-foreground)" }}>One file with its people, patients, messages, consults, audit trail and invoices, to hand back to the hospital. It contains patient information.</div>
        <div><Button variant="outline" icon="download" disabled={!owner || busy === "export"} onClick={download} style={{ minHeight: 44 }}>{busy === "export" ? "Preparing…" : "Download data"}</Button></div>
        {exported && <div data-exported style={{ fontSize: 12.5, color: "var(--status-accepted-fg)" }}>Downloaded {exported}.</div>}
      </Card>
      <Card style={box}>
        <div style={{ fontWeight: 700 }}>Delete this hospital</div>
        {d.deletionDueAt ? (
          <React.Fragment>
            <div style={{ fontSize: 13, lineHeight: 1.5 }}>Scheduled. Its records will be erased on <b>{ownDay(d.deletionDueAt)}</b>. Invoices, payments and the record of the deletion are kept.</div>
            <div><Button variant="outline" icon="rotate-ccw" disabled={!owner || busy === "cancel"} onClick={cancel} style={{ minHeight: 44 }}>{busy === "cancel" ? "Cancelling…" : "Cancel the deletion"}</Button></div>
          </React.Fragment>
        ) : (
          <React.Fragment>
            <div style={{ fontSize: 13, lineHeight: 1.5, color: "var(--muted-foreground)" }}>Download the data first. The hospital is suspended now and erased after {d.graceDays} days; until then you can cancel. Invoices, payments and the record of the deletion are kept.</div>
            <div><Button icon="trash-2" disabled={!owner} onClick={() => setDel(true)} style={{ minHeight: 44, background: "var(--destructive)", borderColor: "var(--destructive)" }}>Schedule deletion…</Button></div>
          </React.Fragment>
        )}
        {!owner && <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>Only an Owner can do this.</div>}
      </Card>
      {suspend && window.SuspendOrgModal && <window.SuspendOrgModal org={org} suspended={!!d.suspendedAt} onClose={() => { setSuspend(false); reload(); }} />}
      {del && (
        <Modal title={"Delete " + d.name + "?"} subtitle={"Erased in " + d.graceDays + " days unless you cancel"} icon="alert-triangle" width={480} onClose={() => setDel(false)}
          children={
            <div data-delete-confirm style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ fontSize: 13, lineHeight: 1.55 }}>Everyone at {d.name} is signed out now and nobody can sign in. On {ownDay(Date.now() + d.graceDays * 86400000)} its people, patients and messages are erased for good.{exported ? "" : " You have not downloaded its data in this visit."}</div>
              <Field label={"Type the hospital code (" + d.code + ") to confirm"} icon="hash" value={typed} onChange={(v) => setTyped(v.toUpperCase())} autoCapitalize="characters" autoComplete="off" />
              <OwnError text={err} />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
                <Button variant="outline" size="sm" onClick={() => setDel(false)}>Keep the hospital</Button>
                <Button size="sm" icon="trash-2" disabled={typed !== d.code || busy === "schedule"} onClick={schedule} style={{ background: "var(--destructive)", borderColor: "var(--destructive)", opacity: typed === d.code ? 1 : 0.5 }}>{busy === "schedule" ? "Scheduling…" : "Schedule deletion"}</Button>
              </div>
            </div>
          } />
      )}
    </div>
  );
}

/* ── People ────────────────────────────────────────────────────────────── */
function PeoplePage() {
  return <PageWrap><PeopleList /></PageWrap>;
}

function PeopleList({ orgId, orgCode, orgName }) {
  const st = useStore();
  const [q, setQ] = React.useState("");
  const [role, setRole] = React.useState("");
  const [state, setState] = React.useState("");
  const [sort, setSort] = React.useState("name");
  const [page, setPage] = React.useState(1);
  const [manage, setManage] = React.useState(null);
  const [adding, setAdding] = React.useState(false);
  const dq = useOcDebounced(q, 250);
  React.useEffect(() => setPage(1), [dq, role, state, sort]);
  const path = "/api/dev/people?size=25&page=" + page + "&sort=" + sort + (orgId ? "&orgId=" + orgId : "") + (role ? "&role=" + role : "") + (state ? "&state=" + state : "") + (dq ? "&q=" + encodeURIComponent(dq) : "");
  const r = useOcFetch(path, [st.devUsers]);
  const d = r.data;
  const openManage = (p) => {
    // The manage dialog reads the person from the store: make sure they are there.
    window.DT.set((s) => {
      const list = (s.devUsers || []).slice();
      if (!list.some((u) => u.id === p.id)) list.push({ id: p.id, name: p.name, username: p.username, role: p.role, org: p.org, organizationId: p.organizationId, specialty: p.specialty, credential: p.credential, jobTitle: p.jobTitle, twoFactorEnabled: p.twoFactorEnabled, disabled: p.disabled, mustChangePassword: p.mustChangePassword });
      s.devUsers = list;
      return s;
    });
    setManage(p.id);
  };
  return (
    <div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 12 }}>
        <OwnSearch value={q} onChange={setQ} placeholder={orgId ? "Search by name or username" : "Search by name, username or hospital"} />
        <div style={{ flex: "1 1 140px", minWidth: 0 }}><OwnSelect label="Role" value={role} onChange={setRole} options={[{ value: "", label: "All roles" }].concat(["hospitalist", "er_doctor", "er_director", "director", "staff"].map((x) => ({ value: x, label: OWN_ROLE_WORDS[x] })))} /></div>
        <div style={{ flex: "1 1 140px", minWidth: 0 }}><OwnSelect label="Access" value={state} onChange={setState} options={[{ value: "", label: "Everyone" }, { value: "enabled", label: "Can sign in" }, { value: "deactivated", label: "Deactivated" }]} /></div>
        <div style={{ flex: "1 1 140px", minWidth: 0 }}><OwnSelect label="Sort by" value={sort} onChange={setSort} options={[{ value: "name", label: "Name" }].concat(orgId ? [] : [{ value: "hospital", label: "Hospital" }]).concat([{ value: "role", label: "Role" }, { value: "created", label: "Newest" }])} /></div>
        {orgId && ownCan("people.write") && <Button icon="user-plus" onClick={() => setAdding(true)} style={{ minHeight: 44 }}>Add person</Button>}
      </div>
      <OwnError text={r.error} />
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div data-people-list>
          {!d && !r.error && <OwnEmpty>Loading…</OwnEmpty>}
          {d && d.people.length === 0 && <OwnEmpty>{dq || role || state ? "Nobody matches." : "Nobody yet."}</OwnEmpty>}
          {d && d.people.map((p, i) => (
            <div key={p.id} data-person-row={p.username} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "11px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
              <div style={{ flex: "1 1 200px", minWidth: 0, opacity: p.disabled ? 0.6 : 1 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{p.name}{p.credential ? <span style={{ fontSize: 12, color: "var(--muted-foreground)", marginLeft: 6 }}>{p.credential}</span> : null}</div>
                <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{OWN_ROLE_WORDS[p.role] || p.role}{p.jobTitle ? " · " + p.jobTitle : ""}{orgId ? "" : " · " + p.orgName} · {p.username}</div>
              </div>
              {p.disabled && <Badge status="rejected">Deactivated</Badge>}
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {ownCan("viewAs") && !p.disabled && <Button size="sm" variant="outline" icon="eye" onClick={() => window.DT.actions.impersonate({ id: p.id, name: p.name, role: p.role, org: p.org, orgName: p.orgName })} style={{ minHeight: 44 }}>View as</Button>}
                {(ownCan("people.support") || ownCan("people.write")) && <Button size="sm" variant="outline" icon="user-cog" onClick={() => openManage(p)} style={{ minHeight: 44 }}>Manage</Button>}
              </div>
            </div>
          ))}
        </div>
      </Card>
      {d && <OwnPager page={d.page} size={d.size} total={d.total} onPage={setPage} />}
      {manage != null && window.UserManageModal && <window.UserManageModal userId={manage} organizations={st.orgs || []} onClose={() => { setManage(null); r.reload(); }} />}
      {adding && <AddPersonModal orgCode={orgCode} orgName={orgName} onClose={() => { setAdding(false); r.reload(); }} />}
    </div>
  );
}

function AddPersonModal({ orgCode, orgName, onClose, operator }) {
  const [f, setF] = React.useState({ role: operator ? "developer" : "hospitalist", operatorRole: "support", name: "", username: "", credential: "", jobTitle: "", specialty: "Hospital Medicine", cap: "15", shift: "day", org: orgCode });
  const [busy, setBusy] = React.useState(false);
  const set = (k, v) => setF((x) => Object.assign({}, x, { [k]: v }));
  const ok = f.name.trim() && /^\S{3,}$/.test(f.username.trim());
  const go = () => {
    if (!ok || busy) return;
    setBusy(true);
    Promise.resolve(window.DT.actions.addUser(f)).then((done) => { setBusy(false); if (done) onClose(); }, () => setBusy(false));
  };
  return (
    <Modal title={operator ? "Add an operator" : "Add a person to " + orgName} subtitle={operator ? "A DocTurn staff account for this console" : "They get a one-time password and a welcome pack"} icon="user-plus" width={520} onClose={onClose}
      children={
        <div data-add-person style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {operator ? (
            <div data-add-operator-role>
              <OwnSelect label="Operator role" value={f.operatorRole} onChange={(v) => set("operatorRole", v)} options={["owner", "billing", "support", "readonly"].map((x) => ({ value: x, label: OWN_OPERATOR_WORDS[x] }))} />
              <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 6, lineHeight: 1.45 }}>{{ owner: "Everything, including adding and removing operators.", billing: "Contracts, invoices, payments and website requests. Sees the hospital list but cannot change it.", support: "Finds people, resets passwords and two-step sign-in, signs people out and views screens read-only. No billing changes, deletes or feature changes.", readonly: "Sees everything except personal contact details. Changes nothing." }[f.operatorRole]}</div>
            </div>
          ) : (
            <OwnSelect label="Role" value={f.role} onChange={(v) => set("role", v)} options={["hospitalist", "er_doctor", "er_director", "director", "staff"].map((x) => ({ value: x, label: OWN_ROLE_WORDS[x] }))} />
          )}
          <Field label="Full name" icon="user" value={f.name} onChange={(v) => set("name", v)} placeholder="Dr. Jane Smith" />
          <Field label="Username" icon="at-sign" value={f.username} onChange={(v) => set("username", v)} placeholder="jane.smith" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" help="3 or more characters, no spaces." />
          {!operator && <Field label="Job title (optional)" icon="briefcase" value={f.jobTitle} onChange={(v) => set("jobTitle", v.slice(0, 60))} placeholder="e.g. Charge nurse, ED" />}
          {!operator && f.role === "hospitalist" && <Field label="Specialty" icon="stethoscope" value={f.specialty} onChange={(v) => set("specialty", v)} />}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
            <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
            <Button size="sm" icon="check" onClick={go} disabled={!ok || busy} style={{ opacity: ok && !busy ? 1 : 0.5 }}>{busy ? "Adding…" : "Add"}</Button>
          </div>
        </div>
      } />
  );
}

/* ── Website requests ─────────────────────────────────────────────────── */
const OWN_REQ_STATUS = { new: "New", contacted: "Contacted", converted: "Became a hospital", declined: "Declined" };
function WebsiteRequestsPage() {
  const r = useOcFetch("/api/dev/purchase-requests");
  const [wizard, setWizard] = React.useState(null);
  const [busy, setBusy] = React.useState(null);
  const list = (r.data && r.data.requests) || [];
  const setStatus = (req, status) => {
    setBusy(req.id);
    ownCall("PATCH", "/api/dev/purchase-requests/" + req.id, { status }).then(() => { setBusy(null); r.reload(); }, (e) => { setBusy(null); ownToast("rejected", "Not changed", ownWhy(e)); });
  };
  return (
    <PageWrap>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginBottom: 12, lineHeight: 1.5 }}>Requests sent from the website's order form. DocTurn sends no e-mail for them: reply to the buyer yourself, then mark the request.</div>
      <OwnError text={r.error} />
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <div data-requests>
          {!r.data && !r.error && <OwnEmpty>Loading…</OwnEmpty>}
          {r.data && list.length === 0 && <OwnEmpty>No requests yet.</OwnEmpty>}
          {list.map((q, i) => (
            <div key={q.id} data-request={q.status} style={{ padding: "12px 16px", borderTop: i ? "1px solid var(--border)" : "none", display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <b style={{ fontSize: 14 }}>{q.organizationName}</b>
                {q.status === "new" ? <Badge status="sent">New</Badge> : <Badge status="offline">{OWN_REQ_STATUS[q.status] || q.status}</Badge>}
                <span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{ownWhen(q.createdAt)}{q.reference ? " · ref " + q.reference : ""}</span>
              </div>
              <div style={{ fontSize: 13 }}>{q.contactName}{q.contactTitle ? ", " + q.contactTitle : ""} · {q.email || "contact details hidden for your role"}{q.phone ? " · " + q.phone : ""}</div>
              <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{q.seats} people · {q.term === "multi_year" ? "several years" : q.term}{q.planName ? " · " + q.planName : ""}{q.message ? " · “" + q.message + "”" : ""}</div>
              {ownCan("website.write") && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {q.status === "new" && <Button size="sm" variant="outline" disabled={busy === q.id} onClick={() => setStatus(q, "contacted")} style={{ minHeight: 44 }}>I've replied</Button>}
                  {q.status !== "converted" && q.status !== "declined" && <Button size="sm" variant="outline" disabled={busy === q.id} onClick={() => setStatus(q, "declined")} style={{ minHeight: 44 }}>Decline</Button>}
                  {q.status !== "converted" && ownCan("hospitals.write") && <Button size="sm" icon="building-2" onClick={() => setWizard(q)} style={{ minHeight: 44 }}>Create the hospital</Button>}
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>
      {wizard && <NewHospitalWizard prefill={wizard} onClose={() => { setWizard(null); r.reload(); }} />}
    </PageWrap>
  );
}

/* ── Security & compliance ────────────────────────────────────────────── */
function SecurityPage() {
  const [tab, setTab] = React.useState("checks");
  return (
    <div>
      <div style={{ padding: "16px 16px 0", maxWidth: "var(--content-max, 1040px)", margin: "0 auto" }}>
        <OwnTabs tabs={[["checks", "Compliance checks"], ["hospitals", "By hospital"], ["roles", "Roles & permissions"]]} active={tab} onChange={setTab} />
      </div>
      {tab === "checks" && window.ComplianceMonitor && <window.ComplianceMonitor />}
      {tab === "hospitals" && window.ComplianceOverview && <window.ComplianceOverview onOpenOrg={(code) => { const o = (window.DT.getState().orgs || []).find((x) => x.code === code); if (o) ownOpenHospital(o.id, "audit"); }} />}
      {tab === "roles" && window.DevPermissions && <window.DevPermissions />}
    </div>
  );
}

/* ── System ───────────────────────────────────────────────────────────── */
function SystemPage() {
  const st = useStore();
  const jobs = useOcFetch("/api/dev/jobs");
  React.useEffect(() => { window.DT.actions.loadPlatformHealth && window.DT.actions.loadPlatformHealth(); }, []);
  const clusterOn = !!(window.DT.actions.loadCluster) && !!st.modules && (!window.DT.moduleOn || window.DT.moduleOn("enterprise.multiInstance"));
  React.useEffect(() => { if (clusterOn) window.DT.actions.loadCluster(); }, [clusterOn]);
  return (
    <PageWrap>
      <SectionTitle>Background tasks</SectionTitle>
      <Card style={{ padding: 0, overflow: "hidden", marginBottom: 20 }}>
        <div data-jobs>
          {!jobs.data && <OwnEmpty>Loading…</OwnEmpty>}
          {jobs.data && jobs.data.jobs.length === 0 && <OwnEmpty>No task has run yet. The first ones start within a minute of the server starting.</OwnEmpty>}
          {jobs.data && jobs.data.jobs.map((j, i) => (
            <div key={j.name} data-job={j.ok ? "ok" : "failing"} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "11px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
              <span style={{ flex: "1 1 220px", fontSize: 13.5 }}>{j.label}</span>
              {j.ok ? <Badge status="accepted">Working</Badge> : <Badge status="rejected">{"Failed " + j.failuresInARow + " time" + (j.failuresInARow === 1 ? "" : "s") + " in a row"}</Badge>}
              <span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>Last success {j.lastSuccessAt ? ownWhen(j.lastSuccessAt) : "not yet"}{j.lastFailureAt ? " · last failure " + ownWhen(j.lastFailureAt) : ""}</span>
            </div>
          ))}
        </div>
      </Card>
      <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginBottom: 20, lineHeight: 1.5 }}>Failures show here and on Home. DocTurn does not yet send them by e-mail or text; check Home each day.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))", gap: 16, alignItems: "start" }}>
        {window.SystemHealthCard && <window.SystemHealthCard health={st.platformHealth} onRefresh={() => window.DT.actions.loadPlatformHealth()} />}
        {window.ClusterCard && window.DT.actions.loadCluster && <window.ClusterCard cluster={st.cluster} moduleOn={st.modules ? clusterOn : null} onRefresh={() => clusterOn && window.DT.actions.loadCluster()} />}
        <Card style={{ padding: 18 }}>
          <h3 style={{ fontSize: 15, fontWeight: 700, margin: "0 0 8px" }}>Patient-note reader</h3>
          <div data-ai-monitor style={{ fontSize: 13, lineHeight: 1.55, color: st.diagnostics ? "var(--foreground)" : "var(--muted-foreground)" }}>{st.diagnostics ? st.diagnostics.text : "Not checked yet. The check runs the note reader on a made-up sample on this server."}</div>
          <div style={{ marginTop: 12 }}><Button size="sm" variant="outline" full icon="stethoscope" onClick={() => window.DT.actions.runDiagnostics()}>Check it</Button></div>
        </Card>
      </div>
      {ownCan("platform.write") && <div style={{ marginTop: 20 }}><Button variant="outline" icon="globe" onClick={() => window.DT.actions.setNav("enterprise")} style={{ minHeight: 44 }}>Platform-wide settings</Button></div>}
    </PageWrap>
  );
}

/* ── Settings: operators, hosting settings, demo access, my account ───── */
function OwnerSettingsPage() {
  const ops = useOcFetch("/api/dev/operators");
  const host = useOcFetch("/api/dev/hosting-settings");
  const [adding, setAdding] = React.useState(false);
  const [busy, setBusy] = React.useState(null);
  const owner = ownCan("operators.manage");
  const change = (op, role) => {
    setBusy(op.id);
    ownCall("PATCH", "/api/dev/operators/" + op.id, { operatorRole: role }).then(() => { setBusy(null); ops.reload(); ownToast("accepted", "Role changed", op.name + " is now " + OWN_OPERATOR_WORDS[role] + "."); }, (e) => { setBusy(null); ownToast("rejected", "Not changed", ownWhy(e)); ops.reload(); });
  };
  return (
    <PageWrap>
      <SectionTitle action={owner ? <Button size="sm" icon="user-plus" onClick={() => setAdding(true)}>Add an operator</Button> : null}>Operators</SectionTitle>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginBottom: 10, lineHeight: 1.5 }}>DocTurn staff who use this console. The server holds each one to their role. Only an Owner can add operators or change roles, and there is always at least one Owner.</div>
      <Card style={{ padding: 0, overflow: "hidden", marginBottom: 24 }}>
        <div data-operators>
          {!ops.data && <OwnEmpty>{ops.error || "Loading…"}</OwnEmpty>}
          {ops.data && ops.data.operators.map((op, i) => (
            <div key={op.id} data-operator={op.username} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "11px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
              <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{op.name}{op.you ? " (you)" : ""}</div>
                <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{op.username} · last sign-in {ownAgo(op.lastSignInAt)}{op.twoFactorEnabled ? " · two-step sign-in on" : " · two-step sign-in off"}</div>
              </div>
              {op.disabled && <Badge status="rejected">Deactivated</Badge>}
              <div style={{ width: 170 }}>
                {owner && !op.you
                  ? <OwnSelect label={"Role of " + op.name} value={op.operatorRole} onChange={(v) => change(op, v)} options={["owner", "billing", "support", "readonly"].map((x) => ({ value: x, label: OWN_OPERATOR_WORDS[x] }))} />
                  : <Badge variant="outline">{OWN_OPERATOR_WORDS[op.operatorRole] || op.operatorRole}</Badge>}
              </div>
              {busy === op.id && <span style={{ fontSize: 12 }}>Saving…</span>}
            </div>
          ))}
        </div>
      </Card>

      <SectionTitle>Hosting settings</SectionTitle>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginBottom: 10, lineHeight: 1.5 }}>{host.data ? host.data.where : "These can only be changed where DocTurn is hosted."} This page shows whether each is set, never its value.</div>
      <Card style={{ padding: 0, overflow: "hidden", marginBottom: 24 }}>
        <div data-hosting>
          {!host.data && <OwnEmpty>{host.error || "Loading…"}</OwnEmpty>}
          {host.data && host.data.settings.map((h, i) => (
            <div key={h.setting} data-hosting-setting={h.set ? "set" : "missing"} style={{ display: "flex", gap: 10, alignItems: "flex-start", flexWrap: "wrap", padding: "11px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
              <div style={{ flex: "1 1 240px", minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>{h.label}</div>
                <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", lineHeight: 1.45 }}>{h.purpose}</div>
                <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 3 }}>Setting name for your engineer: <span className="ds-mono">{h.setting}</span></div>
              </div>
              {h.set ? <Badge status="accepted">Set</Badge> : <Badge status={h.needed === "optional" ? "offline" : "pending"}>{h.needed === "optional" ? "Not set" : "Not set — needed"}</Badge>}
            </div>
          ))}
        </div>
      </Card>

      <SectionTitle>Your account and this device</SectionTitle>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 24 }}>
        <Button variant="outline" icon="user" onClick={() => window.DT.actions.setNav("account")} style={{ minHeight: 44 }}>My account</Button>
        <Button variant="outline" icon="palette" onClick={() => window.DT.actions.setNav("appearance")} style={{ minHeight: 44 }}>Appearance</Button>
        {ownCan("system.read") && (window.DT.getState() || {}).syntheticData !== false && <Button variant="outline" icon="lock-keyhole" onClick={() => window.DT.actions.setNav("demo-access")} style={{ minHeight: 44 }}>Demo access</Button>}
      </div>
      {adding && <AddPersonModal operator onClose={() => { setAdding(false); ops.reload(); }} />}
    </PageWrap>
  );
}

/* ── routing (index.html calls ownerScreen for the developer role) ─────── */
function ownerScreen(nav) {
  let el = null;
  if (nav === "dashboard") el = <OwnerHome />;
  else if (nav === "hospitals") el = <HospitalsPage />;
  else if (nav === "people" || nav === "users") el = <PeoplePage />;
  else if (nav === "website-requests") el = <WebsiteRequestsPage />;
  else if (nav === "security") el = <SecurityPage />;
  else if (nav === "system") el = <SystemPage />;
  else if (nav === "owner-settings") el = <OwnerSettingsPage />;
  return el ? <OwnerConsoleFrame>{el}</OwnerConsoleFrame> : null;
}
// Screens routed by index.html itself (Billing, settings, …) still get the
// frame, so the view-as reason dialog is available everywhere in the console.
function ownerWrap(screen) { return <OwnerConsoleFrame>{screen}</OwnerConsoleFrame>; }

// The menu: Website requests carries the number of new ones.
function ownerNav(st) {
  const n = (st.ownerOverview && st.ownerOverview.newWebsiteRequests) || 0;
  return OWN_NAV.map((it) => it.id === "website-requests" && n ? Object.assign({}, it, { badge: n }) : it);
}

Object.assign(window, { OWN_NAV, OWN_TOP, ownerScreen, ownerWrap, ownerNav, ViewAsReasonDialog, NewHospitalWizard, OwnerHome });
