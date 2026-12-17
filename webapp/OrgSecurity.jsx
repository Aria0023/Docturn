/* DocTurn web-app UI kit — operator console: one organization's sign-in
   security, the platform-wide panels and the operator's audit view.

   Every control here is the server's. Nothing is kept in the browser: each
   card reads its values from the server when it opens and after every save,
   shows the server's answer (or its refusal, in words) and offers no value
   the server would not accept.

   - OrgSecurityPanel   Organization config → Security (the selected hospital):
       session policy, MFA requirement, password policy, network restriction,
       single sign-on, SCIM tokens, message retention, the EHR feed token and
       "Sign everyone out of this hospital". The operator's paths are
       /api/dev/org/… and /api/org/security?orgId= (server/org-target.ts):
       the hospital's own module decides, and each change is filed in the
       hospital's audit trail naming the operator.
   - PlatformModulesPanel    Platform → Modules: one switch for EVERY hospital
       (POST /api/dev/modules-all), with the organizations it skipped.
   - PlatformBroadcastPanel  Platform → Broadcast: a notice to every hospital
       or to chosen ones (POST /api/dev/broadcasts).
   - OperatorAuditPanel      Compliance: one organization's audit trail or
       PHI-access log, filtered and paged (GET /api/dev/audit), with CSV
       export (GET /api/audit/export?orgId=). */

const OSEC_INPUT = { height: 44, padding: "0 10px", border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 16, fontFamily: "inherit", background: "var(--card)", color: "var(--foreground)", maxWidth: "100%" };
const OSEC_MODULE_LABEL = { "enterprise.sessionPolicy": "Session policy", "enterprise.sso": "Single sign-on (OIDC)", "enterprise.scim": "SCIM user provisioning", "ehr.adtFeed": "EHR admission feed (HL7 ADT)", "ops.retention": "Message retention purge", "enterprise.auditExport": "Audit export" };

function osecCall(method, path, body) { return window.DT.actions.secCall(method, path, body); }
function osecWhy(e) { return window.DT.secWhy(e); }
function osecStamp(at) { if (!at) return ""; const t = new Date(at).getTime(); return window.dtFmt && window.dtFmt.stamp ? window.dtFmt.stamp(t) : new Date(t).toLocaleString(); }
function osecModuleOff(e) { return !!(e && e.status === 404 && e.body && e.body.error === "module_disabled"); }

/* One card: a heading, what it does, and its body. `note` is the last
   server answer for this card ({ tone, text }). */
function OsecCard({ id, icon, title, desc, note, children }) {
  return (
    <Card style={{ padding: 0, overflow: "hidden" }}>
      <div data-sec-card={id} style={{ padding: "14px 16px" }}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
          <span style={{ width: 34, height: 34, borderRadius: "var(--radius-md)", background: "var(--secondary)", color: "var(--primary-ink)", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}><Icon name={icon} size={16} /></span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700 }}>{title}</div>
            <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", lineHeight: 1.45, marginTop: 2 }}>{desc}</div>
          </div>
        </div>
        <div style={{ marginTop: 12 }}>{children}</div>
        {note && <div data-sec-note={note.tone} role="status" style={{ marginTop: 10, fontSize: 12.5, lineHeight: 1.45, color: note.tone === "bad" ? "var(--destructive)" : "var(--status-accepted, var(--primary-ink))", fontWeight: 600 }}>{note.text}</div>}
      </div>
    </Card>
  );
}

function OsecRow({ label, hint, children }) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "8px 0" }}>
      <span style={{ flex: "1 1 200px", minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 13.5, fontWeight: 600 }}>{label}</span>
        {hint && <span style={{ display: "block", fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.4 }}>{hint}</span>}
      </span>
      <span style={{ flex: "none", display: "inline-flex", alignItems: "center", gap: 6 }}>{children}</span>
    </label>
  );
}

function OsecNum({ value, onChange, min, max, placeholder, label, name }) {
  return <input type="number" inputMode="numeric" aria-label={label} data-sec-input={name} value={value == null ? "" : value} min={min} max={max} placeholder={placeholder}
    onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} style={Object.assign({}, OSEC_INPUT, { width: 96, textAlign: "center" })} />;
}

/* A card whose feature module is off for this organization: say so, and let
   the operator switch it on right here (the same PATCH the Feature modules
   list uses). */
function OsecModuleOff({ orgId, module, onChanged }) {
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState(null);
  const turnOn = () => {
    setBusy(true); setErr(null);
    osecCall("PATCH", "/api/dev/modules/" + orgId, { id: module, enabled: true })
      .then(() => onChanged())
      .catch((e) => setErr(osecWhy(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div data-sec-module-off={module} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 13, color: "var(--muted-foreground)" }}>
      <span style={{ flex: "1 1 220px" }}>The “{OSEC_MODULE_LABEL[module] || module}” module is switched off for this organization, so nothing here is in force.</span>
      <Button size="sm" variant="outline" icon="power" disabled={busy} onClick={turnOn}>{busy ? "Switching on…" : "Switch it on"}</Button>
      {err && <span style={{ color: "var(--destructive)", flexBasis: "100%" }}>{err}</span>}
    </div>
  );
}

/* Load one server resource for the selected organization. Returns
   { data, off (its module is off), error, reload }. */
function useOsecResource(path, orgId) {
  const [state, setState] = React.useState({ data: null, off: null, error: null, loading: true });
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => {
    if (orgId == null) return undefined;
    let alive = true;
    setState((s) => Object.assign({}, s, { loading: true }));
    osecCall("GET", path + (path.indexOf("?") < 0 ? "?" : "&") + "orgId=" + orgId)
      .then((d) => { if (alive) setState({ data: d, off: null, error: null, loading: false }); })
      .catch((e) => { if (alive) setState(osecModuleOff(e) ? { data: null, off: e.body.module, error: null, loading: false } : { data: null, off: null, error: osecWhy(e), loading: false }); });
    return () => { alive = false; };
  }, [path, orgId, tick]);
  return Object.assign({ reload: () => setTick((n) => n + 1) }, state);
}

function OsecSessionPolicy({ orgId }) {
  const r = useOsecResource("/api/dev/org/session-policy", orgId);
  const [form, setForm] = React.useState(null);
  const [note, setNote] = React.useState(null);
  React.useEffect(() => { if (r.data) setForm(Object.assign({}, r.data.policy)); }, [r.data]);
  const L = r.data && r.data.limits;
  const save = () => {
    setNote(null);
    osecCall("PUT", "/api/dev/org/session-policy?orgId=" + orgId, { idleMinutes: form.idleMinutes, maxConcurrent: form.maxConcurrent, absoluteHours: form.absoluteHours })
      .then((d) => { setForm(Object.assign({}, d.policy)); setNote({ tone: "ok", text: "Saved. In force now: locks after " + d.effective.idleMinutes + " idle minutes" + (d.effective.absoluteHours ? ", signs out after " + d.effective.absoluteHours + " hours" : "") + (d.effective.maxConcurrent ? ", at most " + d.effective.maxConcurrent + " sessions per person" : "") + "." }); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  const reset = () => {
    setNote(null);
    osecCall("DELETE", "/api/dev/org/session-policy?orgId=" + orgId)
      .then((d) => { setForm(Object.assign({}, d.policy)); setNote({ tone: "ok", text: "Back to the platform default (" + d.effective.idleMinutes + " idle minutes, no other limit)." }); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  return (
    <OsecCard id="session" icon="timer" title="Session policy" note={note}
      desc="How long a session may sit idle, how long it may last in total, and how many sessions one person may have. Enforced by the server on every request.">
      {r.loading && !r.data && !r.off && <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Reading from the server…</div>}
      {r.error && <div style={{ fontSize: 13, color: "var(--destructive)" }}>{r.error}</div>}
      {r.off && <OsecModuleOff orgId={orgId} module={r.off} onChanged={r.reload} />}
      {r.data && form && L && <div>
        <OsecRow label="Idle timeout" hint={L.idleMinutes.min + "–" + L.idleMinutes.max + " minutes. Empty = the platform's " + L.idleMinutes.default + "."}>
          <OsecNum name="idleMinutes" label="Idle timeout in minutes" value={form.idleMinutes} min={L.idleMinutes.min} max={L.idleMinutes.max} placeholder={String(L.idleMinutes.default)} onChange={(v) => setForm(Object.assign({}, form, { idleMinutes: v }))} /><span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>min</span>
        </OsecRow>
        <OsecRow label="Absolute maximum" hint={L.absoluteHours.min + "–" + L.absoluteHours.max + " hours from sign-in, whatever the activity. Empty = no limit."}>
          <OsecNum name="absoluteHours" label="Absolute maximum in hours" value={form.absoluteHours} min={L.absoluteHours.min} max={L.absoluteHours.max} placeholder="none" onChange={(v) => setForm(Object.assign({}, form, { absoluteHours: v }))} /><span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>hrs</span>
        </OsecRow>
        <OsecRow label="Sessions per person" hint={L.maxConcurrent.min + "–" + L.maxConcurrent.max + ". A new sign-in beyond it ends the oldest. Empty = no limit."}>
          <OsecNum name="maxConcurrent" label="Maximum sessions per person" value={form.maxConcurrent} min={L.maxConcurrent.min} max={L.maxConcurrent.max} placeholder="none" onChange={(v) => setForm(Object.assign({}, form, { maxConcurrent: v }))} />
        </OsecRow>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
          <Button size="sm" icon="check" onClick={save}>Save session policy</Button>
          {r.data.stored && <Button size="sm" variant="outline" icon="rotate-ccw" onClick={reset}>Use platform default</Button>}
        </div>
      </div>}
    </OsecCard>
  );
}

/* Password policy, MFA scope, network restriction and retention share one
   read (GET /api/org/security?orgId=). */
function OsecCore({ orgId }) {
  const r = useOsecResource("/api/org/security", orgId);
  const [pw, setPw] = React.useState(null);
  const [ips, setIps] = React.useState("");
  const [days, setDays] = React.useState(null);
  const [notes, setNotes] = React.useState({});
  const note = (k, tone, text) => setNotes((n) => Object.assign({}, n, { [k]: text ? { tone, text } : null }));
  React.useEffect(() => {
    if (!r.data) return;
    setPw(Object.assign({}, r.data.password));
    setIps((r.data.ipAllowList || []).join("\n"));
    setDays(r.data.retention.days || 0);
  }, [r.data]);
  if (r.error) return <Card style={{ padding: 16, fontSize: 13, color: "var(--destructive)" }}>{r.error}</Card>;
  if (!r.data || !pw) return <Card style={{ padding: 16, fontSize: 13, color: "var(--muted-foreground)" }}>Reading this hospital's security settings…</Card>;
  const d = r.data;
  const L = d.passwordLimits;
  const put = (key, body, okText) => {
    note(key, null, null);
    return osecCall("PUT", "/api/org/security?orgId=" + orgId, body)
      .then((res) => { note(key, "ok", typeof okText === "function" ? okText(res) : okText); r.reload(); return res; })
      .catch((e) => { note(key, "bad", osecWhy(e)); });
  };
  const savePw = () => put("password", { password: { minLength: pw.minLength == null ? L.minLength.min : pw.minLength, requireMixed: !!pw.requireMixed, maxAgeDays: pw.maxAgeDays == null ? 0 : pw.maxAgeDays, history: pw.history == null ? 0 : pw.history } },
    (res) => "Saved. New passwords must now: " + res.passwordDescription.replace(/^Use /, "use "));
  const saveIps = () => {
    const list = ips.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (list.length && !window.confirm("Restrict this hospital to " + list.length + " network" + (list.length === 1 ? "" : "s") + "? Anyone signed in from another address is refused on their next request.")) return;
    put("network", { ipAllowList: list }, (res) => res.ipAllowList.length ? "Saved. Only " + res.ipAllowList.length + " network" + (res.ipAllowList.length === 1 ? "" : "s") + " may use this hospital now." : "Saved. No network restriction.");
  };
  const saveRetention = () => {
    note("retention", null, null);
    osecCall("PATCH", "/api/settings/org?orgId=" + orgId, { key: "messageRetentionDays", value: days == null ? 0 : days })
      .then((res) => { const s = res.retention; note("retention", "ok", s.days === 0 ? "Saved. Messages are kept indefinitely." : s.enforced ? "Saved. Messages older than " + s.days + " days are deleted by the hourly sweep." : "Saved (" + s.days + " days), but nothing is deleted while the retention module is off."); r.reload(); })
      .catch((e) => note("retention", "bad", osecWhy(e)));
  };
  return (
    <React.Fragment>
      <OsecCard id="mfa" icon="shield-check" title="Two-factor sign-in (MFA)" note={notes.mfa}
        desc="Who must enrol a second factor before they can use the app. A person in scope who has not enrolled can sign in, but only to enrol.">
        <OsecRow label="Required for" hint={d.mfa.value === "off" ? "Off: nobody is required to enrol." : d.mfa.value === "everyone" ? "Every account in this hospital." : "Directors, ER directors and developers."}>
          <select aria-label="MFA requirement" data-sec-input="mfa" value={d.mfa.value} style={OSEC_INPUT}
            onChange={(e) => { const v = e.target.value; put("mfa", { mfa: v }, v === "off" ? "Saved. MFA is no longer required here." : v === "everyone" ? "Saved. Everyone in this hospital must enrol MFA." : "Saved. Privileged roles must enrol MFA."); }}>
            <option value="off">Nobody (off)</option>
            <option value="privileged">Privileged roles</option>
            <option value="everyone">Everyone</option>
          </select>
        </OsecRow>
      </OsecCard>

      <OsecCard id="password" icon="key-round" title="Password policy" note={notes.password}
        desc="Applied by the server whenever someone chooses a password (change, first sign-in, sign-up request). One-time passwords an administrator issues are generated by the server and must be replaced at first sign-in. The demo password can never be chosen.">
        <OsecRow label="Minimum length" hint={L.minLength.min + "–" + L.minLength.max + " characters. Never below " + L.minLength.min + "."}>
          <OsecNum name="minLength" label="Minimum password length" value={pw.minLength} min={L.minLength.min} max={L.minLength.max} onChange={(v) => setPw(Object.assign({}, pw, { minLength: v }))} />
        </OsecRow>
        <OsecRow label="Require mixed characters" hint="An upper-case letter, a lower-case letter and a number or symbol.">
          <input type="checkbox" aria-label="Require mixed characters" data-sec-input="requireMixed" checked={!!pw.requireMixed} onChange={(e) => setPw(Object.assign({}, pw, { requireMixed: e.target.checked }))} style={{ width: 22, height: 22 }} />
        </OsecRow>
        <OsecRow label="Maximum age" hint={"Days until a password must be replaced (checked at sign-in). 0 = never. Up to " + L.maxAgeDays.max + "."}>
          <OsecNum name="maxAgeDays" label="Maximum password age in days" value={pw.maxAgeDays} min={L.maxAgeDays.min} max={L.maxAgeDays.max} onChange={(v) => setPw(Object.assign({}, pw, { maxAgeDays: v }))} /><span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>days</span>
        </OsecRow>
        <OsecRow label="Remember previous passwords" hint={"A new password may not match this many previous ones (0–" + L.history.max + "; 0 = no check). Only their hashes are kept."}>
          <OsecNum name="history" label="Previous passwords remembered" value={pw.history} min={L.history.min} max={L.history.max} onChange={(v) => setPw(Object.assign({}, pw, { history: v }))} />
        </OsecRow>
        <div style={{ marginTop: 6 }}><Button size="sm" icon="check" onClick={savePw}>Save password policy</Button></div>
      </OsecCard>

      <OsecCard id="network" icon="network" title="Network restriction" note={notes.network}
        desc="Optional. When set, this hospital's accounts can sign in and work only from these networks (IPv4 or IPv6 CIDR blocks, one per line). Empty = no restriction. Your own operator portal into the hospital is exempt.">
        <textarea aria-label="Allowed networks" data-sec-input="ipAllowList" value={ips} onChange={(e) => setIps(e.target.value)} rows={4} placeholder={"203.0.113.0/24\n2001:db8::/32"}
          style={{ width: "100%", boxSizing: "border-box", padding: 10, border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 14, fontFamily: "var(--font-mono, monospace)", background: "var(--card)", color: "var(--foreground)" }} />
        <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "6px 0 8px" }}>
          The server sees you at <span className="ds-mono" data-sec-your-ip>{d.yourIp || "unknown"}</span>. In force now: <strong data-sec-ip-count>{d.ipAllowList.length ? d.ipAllowList.length + " network" + (d.ipAllowList.length === 1 ? "" : "s") : "no restriction"}</strong>.
        </div>
        <Button size="sm" icon="check" onClick={saveIps}>Save network restriction</Button>
      </OsecCard>

      <OsecCard id="retention" icon="trash-2" title="Message retention" note={notes.retention}
        desc="Messages (and their attachment files) older than this many days are permanently deleted by the hourly sweep. 0 keeps them indefinitely.">
        {!d.retention.moduleOn && <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginBottom: 6 }}>The “Message retention purge” module is off for this hospital: nothing is deleted, and a new window is refused until it is switched on.</div>}
        <OsecRow label="Keep messages for" hint={d.retention.enforced ? "In force: " + d.retention.days + " days." : d.retention.days ? d.retention.days + " days stored, not enforced." : "In force: kept indefinitely."}>
          <OsecNum name="retentionDays" label="Message retention in days" value={days} min={0} max={3650} onChange={setDays} /><span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>days</span>
        </OsecRow>
        <Button size="sm" icon="check" onClick={saveRetention}>Save retention</Button>
      </OsecCard>
    </React.Fragment>
  );
}

function OsecSso({ orgId }) {
  const r = useOsecResource("/api/dev/org/sso", orgId);
  const [form, setForm] = React.useState({ issuer: "", clientId: "", clientSecret: "", ssoRequired: false, enabled: true });
  const [note, setNote] = React.useState(null);
  React.useEffect(() => {
    if (!r.data) return;
    setForm({ issuer: r.data.issuer || "", clientId: r.data.clientId || "", clientSecret: "", ssoRequired: !!r.data.ssoRequired, enabled: r.data.configured ? !!r.data.enabled : true });
  }, [r.data]);
  const set = (k, v) => setForm((f) => Object.assign({}, f, { [k]: v }));
  const save = () => {
    setNote(null);
    const body = { issuer: form.issuer, clientId: form.clientId, ssoRequired: form.ssoRequired, enabled: form.enabled };
    if (form.clientSecret) body.clientSecret = form.clientSecret;
    osecCall("PUT", "/api/dev/org/sso?orgId=" + orgId, body)
      .then(() => { setNote({ tone: "ok", text: "Connection saved" + (form.ssoRequired ? " — passwords are now refused for this hospital's staff." : ".") }); r.reload(); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  const test = () => {
    setNote(null);
    osecCall("POST", "/api/dev/org/sso/test?orgId=" + orgId, {})
      .then((d) => setNote(d.ok ? { tone: "ok", text: "The identity provider answered: " + d.signingKeys + " signing key" + (d.signingKeys === 1 ? "" : "s") + " at " + d.issuer + "." } : { tone: "bad", text: "Test failed: " + (d.message || d.reason) }))
      .catch((e) => setNote({ tone: "bad", text: e && e.status === 404 ? "Save a connection first — there is nothing to test." : osecWhy(e) }));
  };
  const remove = () => {
    if (!window.confirm("Remove this hospital's single sign-on connection? People sign in with their DocTurn passwords again.")) return;
    osecCall("DELETE", "/api/dev/org/sso?orgId=" + orgId)
      .then(() => { setNote({ tone: "ok", text: "Connection removed." }); r.reload(); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  const field = (k, label, type, ph) => (
    <label style={{ display: "block", marginBottom: 8 }}>
      <span style={{ display: "block", fontSize: 12.5, fontWeight: 600, marginBottom: 4 }}>{label}</span>
      <input type={type || "text"} aria-label={label} data-sec-input={"sso-" + k} value={form[k]} placeholder={ph} autoComplete="off" onChange={(e) => set(k, e.target.value)} style={Object.assign({}, OSEC_INPUT, { width: "100%", boxSizing: "border-box" })} />
    </label>
  );
  return (
    <OsecCard id="sso" icon="log-in" title="Single sign-on (OIDC)" note={note}
      desc="Sign-in through the hospital's own identity provider (Okta, Entra, Google, any OpenID Connect provider). The client secret is stored encrypted and never shown again.">
      {r.loading && !r.data && !r.off && <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Reading from the server…</div>}
      {r.error && <div style={{ fontSize: 13, color: "var(--destructive)" }}>{r.error}</div>}
      {r.off && <OsecModuleOff orgId={orgId} module={r.off} onChanged={r.reload} />}
      {r.data && <div>
        <div data-sec-sso-state style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginBottom: 8 }}>
          {r.data.configured ? "Configured" + (r.data.enabled ? "" : " (switched off)") + (r.data.ssoRequired ? " · passwords refused" : "") + (r.data.updatedAt ? " · saved " + osecStamp(r.data.updatedAt) : "") : "Not configured."}
          {r.data.redirectUri && <span> Redirect URI for the identity provider: <span className="ds-mono" style={{ overflowWrap: "anywhere" }}>{r.data.redirectUri}</span></span>}
        </div>
        {field("issuer", "Issuer URL", "url", "https://login.example.com/")}
        {field("clientId", "Client ID")}
        {field("clientSecret", r.data.configured ? "Client secret (leave empty to keep the stored one)" : "Client secret", "password")}
        <OsecRow label="Connection enabled"><input type="checkbox" aria-label="Connection enabled" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} style={{ width: 22, height: 22 }} /></OsecRow>
        <OsecRow label="Require single sign-on" hint="Password sign-in is refused for this hospital's staff (the operator's portal still works, audited)."><input type="checkbox" aria-label="Require single sign-on" checked={form.ssoRequired} onChange={(e) => set("ssoRequired", e.target.checked)} style={{ width: 22, height: 22 }} /></OsecRow>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
          <Button size="sm" icon="check" onClick={save}>Save connection</Button>
          <Button size="sm" variant="outline" icon="plug-zap" onClick={test}>Test connection</Button>
          {r.data.configured && <Button size="sm" variant="outline" icon="trash-2" onClick={remove}>Remove</Button>}
        </div>
      </div>}
    </OsecCard>
  );
}

/* A secret the server shows exactly once. */
function OsecOnce({ label, value, onDone }) {
  return (
    <div data-sec-once style={{ margin: "10px 0", padding: 12, borderRadius: "var(--radius-md)", border: "1px solid var(--border-strong)", background: "var(--secondary)" }}>
      <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>{label} — shown once. Copy it now; the server keeps only a hash.</div>
      <div className="ds-mono" data-sec-once-value style={{ fontSize: 13, overflowWrap: "anywhere", userSelect: "all" }}>{value}</div>
      <div style={{ marginTop: 8 }}><Button size="sm" variant="outline" onClick={onDone}>I have copied it</Button></div>
    </div>
  );
}

function OsecScim({ orgId }) {
  const r = useOsecResource("/api/dev/org/scim-tokens", orgId);
  const [label, setLabel] = React.useState("");
  const [once, setOnce] = React.useState(null);
  const [note, setNote] = React.useState(null);
  React.useEffect(() => { setOnce(null); setNote(null); }, [orgId]);
  const create = () => {
    setNote(null);
    osecCall("POST", "/api/dev/org/scim-tokens?orgId=" + orgId, { label: label })
      .then((d) => { setOnce(d.token); setLabel(""); r.reload(); })
      .catch((e) => setNote({ tone: "bad", text: e && e.status === 400 ? "Give the token a label (which connector uses it)." : osecWhy(e) }));
  };
  const revoke = (t) => {
    if (!window.confirm("Revoke the token “" + t.label + "”? The identity provider using it stops working at once.")) return;
    osecCall("DELETE", "/api/dev/org/scim-tokens/" + t.id + "?orgId=" + orgId)
      .then(() => { setNote({ tone: "ok", text: "Token revoked." }); r.reload(); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  return (
    <OsecCard id="scim" icon="users-round" title="SCIM tokens" note={note}
      desc="Bearer tokens the hospital's identity provider uses to create, update and deactivate accounts. Up to five active tokens.">
      {r.loading && !r.data && !r.off && <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Reading from the server…</div>}
      {r.error && <div style={{ fontSize: 13, color: "var(--destructive)" }}>{r.error}</div>}
      {r.off && <OsecModuleOff orgId={orgId} module={r.off} onChanged={r.reload} />}
      {r.data && <div>
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginBottom: 8 }}>SCIM base URL: <span className="ds-mono" style={{ overflowWrap: "anywhere" }}>{r.data.baseUrl}</span></div>
        {once && <OsecOnce label="New SCIM token" value={once} onDone={() => setOnce(null)} />}
        {(r.data.tokens || []).length === 0 && <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginBottom: 8 }}>No tokens yet.</div>}
        {(r.data.tokens || []).map((t) => (
          <div key={t.id} data-scim-token={t.id} data-scim-active={t.active ? "1" : "0"} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "8px 0", borderTop: "1px solid var(--border)" }}>
            <div style={{ flex: "1 1 180px", minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>{t.label}</div>
              <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>Created {osecStamp(t.createdAt)}{t.lastUsedAt ? " · last used " + osecStamp(t.lastUsedAt) : " · never used"}{t.revokedAt ? " · revoked " + osecStamp(t.revokedAt) : ""}</div>
            </div>
            {t.active ? <Button size="sm" variant="outline" icon="ban" onClick={() => revoke(t)}>Revoke</Button> : <Badge variant="outline">Revoked</Badge>}
          </div>
        ))}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
          <input aria-label="Token label" data-sec-input="scim-label" value={label} placeholder="Label, e.g. Okta" maxLength={80} onChange={(e) => setLabel(e.target.value)} style={Object.assign({}, OSEC_INPUT, { flex: "1 1 180px" })} />
          <Button size="sm" icon="plus" onClick={create}>Create token</Button>
        </div>
      </div>}
    </OsecCard>
  );
}

function OsecAdt({ orgId }) {
  const r = useOsecResource("/api/dev/ehr/adt-token", orgId);
  const [once, setOnce] = React.useState(null);
  const [note, setNote] = React.useState(null);
  React.useEffect(() => { setOnce(null); setNote(null); }, [orgId]);
  const issue = () => {
    if (r.data && r.data.connected && !window.confirm("Generate a new token? The current one stops working at once, and the hospital's interface engine must be given the new one.")) return;
    setNote(null);
    osecCall("POST", "/api/dev/ehr/adt-token?orgId=" + orgId, {})
      .then((d) => { setOnce(d.token); r.reload(); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  const revoke = () => {
    if (!window.confirm("Revoke the EHR feed token? The hospital's interface engine is refused until a new token is generated.")) return;
    osecCall("DELETE", "/api/dev/ehr/adt-token?orgId=" + orgId)
      .then(() => { setOnce(null); setNote({ tone: "ok", text: "Token revoked. The feed is disconnected." }); r.reload(); })
      .catch((e) => setNote({ tone: "bad", text: osecWhy(e) }));
  };
  return (
    <OsecCard id="adt" icon="activity" title="EHR admission feed token" note={note}
      desc="The bearer token the hospital's interface engine uses to post HL7 ADT messages. One token per hospital; generating a new one replaces it.">
      {r.loading && !r.data && !r.off && <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Reading from the server…</div>}
      {r.error && <div style={{ fontSize: 13, color: "var(--destructive)" }}>{r.error}</div>}
      {r.off && <OsecModuleOff orgId={orgId} module={r.off} onChanged={r.reload} />}
      {r.data && <div>
        <div data-sec-adt-state={r.data.connected ? "connected" : "none"} style={{ fontSize: 13, marginBottom: 8 }}>
          {r.data.connected ? "A token is active (created " + osecStamp(r.data.createdAt) + "). " + (r.data.lastMessageAt ? "Last message " + osecStamp(r.data.lastMessageAt) + " · " + (r.data.received || 0) + " received, " + (r.data.rejected || 0) + " rejected." : "No message received yet.") : "No token — the feed is not connected."}
        </div>
        {once && <OsecOnce label="New feed token" value={once} onDone={() => setOnce(null)} />}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Button size="sm" icon="key-round" onClick={issue}>{r.data.connected ? "Generate a new token" : "Generate token"}</Button>
          {r.data.connected && <Button size="sm" variant="outline" icon="ban" onClick={revoke}>Revoke</Button>}
        </div>
      </div>}
    </OsecCard>
  );
}

function OsecSignOut({ org }) {
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState(null);
  React.useEffect(() => { setNote(null); }, [org.id]);
  const go = () => {
    if (busy) return;
    if (!window.confirm("Sign everyone in " + org.name + " out now? Every phone and browser signed in there must sign in again; they can do so straight away.")) return;
    setBusy(true); setNote(null);
    osecCall("POST", "/api/dev/organizations/" + org.id + "/sessions/revoke-all", {})
      // Every session issued before now has ended (the server's per-account
      // cut-off), whether or not this server kept a count of open ones — so
      // the note says that, not a session count that can read 0 (finding 29).
      .then((d) => setNote({ tone: "ok", text: "Done. All " + d.accounts + " account" + (d.accounts === 1 ? "" : "s") + " in " + org.name + " are signed out; every phone and browser that was signed in must sign in again. Recorded in the hospital's audit trail." }))
      .catch((e) => setNote({ tone: "bad", text: "Nobody was signed out. " + osecWhy(e) }))
      .finally(() => setBusy(false));
  };
  return (
    <OsecCard id="signout" icon="log-out" title="Sign everyone out of this hospital" note={note}
      desc="Ends every session of every account in this hospital now. Open browsers and phones must sign in again. Other hospitals are not affected.">
      <Button size="sm" variant="outline" icon="power" disabled={busy} onClick={go}>{busy ? "Signing out…" : "Sign everyone out"}</Button>
    </OsecCard>
  );
}

function OrgSecurityPanel({ org }) {
  if (!org || org.id == null) return <Card style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Pick a hospital first.</Card>;
  return (
    <div data-org-security={org.code} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <OsecSessionPolicy orgId={org.id} />
      <OsecCore orgId={org.id} />
      <OsecSso orgId={org.id} />
      <OsecScim orgId={org.id} />
      <OsecAdt orgId={org.id} />
      <OsecSignOut org={org} />
    </div>
  );
}

/* ── Platform → Modules: one switch for every hospital ───────────────────── */
function PlatformModulesPanel() {
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(null);
  const [result, setResult] = React.useState(null);
  const load = () => osecCall("GET", "/api/dev/modules-all").then((d) => { setData(d); setError(null); }).catch((e) => setError(osecWhy(e)));
  React.useEffect(() => { load(); }, []);
  if (error) return <Card style={{ padding: 18, fontSize: 13, color: "var(--destructive)" }}>{error}</Card>;
  if (!data) return <Card style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Reading every hospital's modules…</Card>;
  const n = data.organizations.length;
  const apply = (m, enabled) => {
    if (busy) return;
    if (!window.confirm((enabled ? "Switch ON “" : "Switch OFF “") + m.label + "” for all " + n + " hospital" + (n === 1 ? "" : "s") + "? Each one is changed and audited separately; a hospital where the rule refuses it is skipped and listed.")) return;
    setBusy(m.id); setResult(null);
    osecCall("POST", "/api/dev/modules-all", { id: m.id, enabled: enabled })
      .then((d) => { setResult(Object.assign({ label: m.label }, d)); return load(); })
      .catch((e) => setResult({ label: m.label, error: osecWhy(e) }))
      .finally(() => setBusy(null));
  };
  const groups = [];
  (data.registry || []).forEach((m) => { let g = groups.find((x) => x.name === m.group); if (!g) { g = { name: m.group, items: [] }; groups.push(g); } g.items.push(m); });
  return (
    <div data-platform-modules style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.5 }}>
        Apply one feature module to all <strong data-modules-org-count>{n}</strong> organization{n === 1 ? "" : "s"} at once. The platform organization is never included. One organization's switches are on the Organizations page (Feature modules).
      </div>
      {result && <Card style={{ padding: 14 }}>
        <div data-modules-result role="status" style={{ fontSize: 13, lineHeight: 1.5 }}>
          {result.error ? <span style={{ color: "var(--destructive)", fontWeight: 600 }}>“{result.label}” was not changed. {result.error}</span> : <React.Fragment>
            <strong>“{result.label}” is now {result.enabled ? "ON" : "OFF"} in {result.applied.length} of {result.applied.length + result.skipped.length} organizations</strong>
            {" "}({result.applied.filter((a) => a.changed).length} changed{result.applied.length - result.applied.filter((a) => a.changed).length ? ", " + (result.applied.length - result.applied.filter((a) => a.changed).length) + " already " + (result.enabled ? "on" : "off") : ""}).
            {result.skipped.length > 0 && <div data-modules-skipped style={{ marginTop: 6, color: "var(--destructive)" }}>Skipped: {result.skipped.map((s) => s.code + " (" + (s.reason === "integration_not_ready" ? "integration not configured" : s.reason === "not_in_plan" ? "not in its plan" : s.reason) + ")").join(", ")}.</div>}
          </React.Fragment>}
        </div>
      </Card>}
      {groups.map((g) => (
        <Card key={g.name} style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>{g.name}</div>
          {g.items.map((m) => {
            const on = (data.on || {})[m.id] || 0;
            return (
              <div key={m.id} data-module-all={m.id} style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "12px 16px", borderTop: "1px solid var(--border)" }}>
                <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>{m.label}</div>
                  <div data-module-all-count style={{ fontSize: 12, color: "var(--muted-foreground)" }}>On in {on} of {n} organization{n === 1 ? "" : "s"}</div>
                </div>
                <div style={{ display: "flex", gap: 6, flex: "none" }}>
                  <Button size="sm" variant="outline" disabled={busy === m.id || n === 0} aria-label={"Switch " + m.label + " on for all hospitals"} onClick={() => apply(m, true)}>On for all</Button>
                  <Button size="sm" variant="outline" disabled={busy === m.id || n === 0} aria-label={"Switch " + m.label + " off for all hospitals"} onClick={() => apply(m, false)}>Off for all</Button>
                </div>
              </div>
            );
          })}
        </Card>
      ))}
    </div>
  );
}

/* ── Platform → Broadcast: a notice to every hospital ────────────────────── */
function PlatformBroadcastPanel() {
  const st = useStore();
  const orgs = (st.orgs || []).filter((o) => o.id != null && !(st.platformOrg && st.platformOrg.id === o.id));
  const [message, setMessage] = React.useState("");
  const [severity, setSeverity] = React.useState("info");
  const [all, setAll] = React.useState(true);
  const [picked, setPicked] = React.useState({});
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState(null);
  const chosen = all ? orgs : orgs.filter((o) => picked[o.id]);
  const send = () => {
    if (busy || !message.trim() || chosen.length === 0) return;
    if (!window.confirm("Send this notice to " + (all ? "all " : "") + chosen.length + " hospital" + (chosen.length === 1 ? "" : "s") + "? Every signed-in person there sees it" + (severity === "info" ? "." : " and must acknowledge it.") + " It cannot be recalled.")) return;
    setBusy(true); setResult(null);
    osecCall("POST", "/api/dev/broadcasts", { message: message.trim(), severity: severity, orgIds: all ? "all" : chosen.map((o) => o.id) })
      .then((d) => { setResult(d); setMessage(""); })
      .catch((e) => setResult({ error: osecWhy(e) }))
      .finally(() => setBusy(false));
  };
  return (
    <div data-platform-broadcast style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Card style={{ padding: 16 }}>
        <div style={{ fontSize: 14.5, fontWeight: 700 }}>Platform notice</div>
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", lineHeight: 1.45, margin: "2px 0 12px" }}>
          A notice from DocTurn to every hospital, or to the ones you choose — maintenance windows, incidents, new features. Each organization receives it as an ordinary broadcast from “DocTurn”. Never put patient information in a notice.
        </div>
        <textarea aria-label="Notice text" data-broadcast-input="message" value={message} onChange={(e) => setMessage(e.target.value)} rows={3} maxLength={2000} placeholder="Scheduled maintenance tonight 02:00–02:15 UTC. No action needed."
          style={{ width: "100%", boxSizing: "border-box", padding: 10, border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 15, fontFamily: "inherit", background: "var(--card)", color: "var(--foreground)" }} />
        <OsecRow label="Severity" hint="Urgent and critical notices must be acknowledged by each recipient.">
          <select aria-label="Severity" data-broadcast-input="severity" value={severity} onChange={(e) => setSeverity(e.target.value)} style={OSEC_INPUT}>
            <option value="info">Information</option>
            <option value="urgent">Urgent</option>
            <option value="critical">Critical</option>
          </select>
        </OsecRow>
        <OsecRow label="Send to" hint={all ? "Every hospital (" + orgs.length + ")." : chosen.length + " of " + orgs.length + " chosen."}>
          <select aria-label="Send to" data-broadcast-input="scope" value={all ? "all" : "some"} onChange={(e) => setAll(e.target.value === "all")} style={OSEC_INPUT}>
            <option value="all">All hospitals</option>
            <option value="some">Chosen hospitals</option>
          </select>
        </OsecRow>
        {!all && <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "4px 0 8px" }}>
          {orgs.map((o) => (
            <label key={o.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 10px", border: "1px solid var(--border)", borderRadius: "var(--radius-md)", fontSize: 13, minHeight: 44 }}>
              <input type="checkbox" data-broadcast-org={o.code} checked={!!picked[o.id]} onChange={(e) => setPicked(Object.assign({}, picked, { [o.id]: e.target.checked }))} />{o.name} <span className="ds-mono" style={{ color: "var(--muted-foreground)" }}>{o.code}</span>
            </label>
          ))}
        </div>}
        <Button size="sm" icon="megaphone" disabled={busy || !message.trim() || chosen.length === 0} onClick={send}>{busy ? "Sending…" : "Send to " + chosen.length + " hospital" + (chosen.length === 1 ? "" : "s")}</Button>
      </Card>
      {result && <Card style={{ padding: 14 }}>
        <div data-broadcast-result role="status" style={{ fontSize: 13, lineHeight: 1.5 }}>
          {result.error ? <span style={{ color: "var(--destructive)", fontWeight: 600 }}>Nothing was sent. {result.error}</span> : <React.Fragment>
            <strong>Sent to {result.sent.length} organization{result.sent.length === 1 ? "" : "s"} ({result.recipients} recipient{result.recipients === 1 ? "" : "s"}).</strong>
            {result.sent.length > 0 && <div style={{ color: "var(--muted-foreground)" }}>{result.sent.map((s) => s.code + " · " + s.recipients).join(", ")}</div>}
            {result.skipped.length > 0 && <div data-broadcast-skipped style={{ marginTop: 6, color: "var(--destructive)" }}>Not sent to: {result.skipped.map((s) => s.code + " (" + (s.reason === "module_disabled" ? "broadcasts switched off" : s.reason) + ")").join(", ")}.</div>}
          </React.Fragment>}
        </div>
      </Card>}
    </div>
  );
}

/* ── Compliance: the operator's audit view ───────────────────────────────── */
const OSEC_PAGE = 50;
function OperatorAuditPanel({ org, own }) {
  const st = useStore();
  const orgId = org && org.id != null ? org.id : null;
  const [trail, setTrail] = React.useState("audit");
  const [filters, setFilters] = React.useState({ action: "", userId: "", risk: "", from: "", to: "" });
  const [applied, setApplied] = React.useState({ action: "", userId: "", risk: "", from: "", to: "" });
  const [state, setState] = React.useState({ rows: null, total: null, next: null, error: null, loading: false });
  const [exportNote, setExportNote] = React.useState(null);
  const query = (f, beforeId) => {
    let q = "/api/dev/audit?orgId=" + orgId + "&trail=" + trail + "&limit=" + OSEC_PAGE;
    ["action", "userId", "risk", "from", "to"].forEach((k) => { if (f[k] && !(trail === "phi" && k === "risk")) q += "&" + k + "=" + encodeURIComponent(f[k]); });
    if (beforeId) q += "&beforeId=" + beforeId;
    return q;
  };
  React.useEffect(() => {
    if (orgId == null) return undefined;
    let alive = true;
    setState({ rows: null, total: null, next: null, error: null, loading: true });
    osecCall("GET", query(applied))
      .then((d) => { if (alive) setState({ rows: d.rows, total: d.total, next: d.nextBeforeId, error: null, loading: false }); })
      .catch((e) => { if (alive) setState({ rows: null, total: null, next: null, error: osecWhy(e), loading: false }); });
    return () => { alive = false; };
  }, [orgId, trail, applied]);
  React.useEffect(() => { setExportNote(null); }, [orgId, trail]);
  if (orgId == null) return <Card style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Pick a hospital first.</Card>;
  const more = () => {
    if (!state.next || state.loading) return;
    setState((s) => Object.assign({}, s, { loading: true }));
    osecCall("GET", query(applied, state.next))
      .then((d) => setState((s) => ({ rows: (s.rows || []).concat(d.rows), total: d.total, next: d.nextBeforeId, error: null, loading: false })))
      .catch((e) => setState((s) => Object.assign({}, s, { error: osecWhy(e), loading: false })));
  };
  const exportCsv = () => {
    setExportNote(null);
    // The operator's OWN (platform) organization: the plain whole-trail CSV
    // every organization has. A hospital's: the cross-tenant export, which
    // the server allows only while that hospital's Audit export module is on.
    const ranged = !own && (applied.from || applied.to);
    let path = own ? "/api/audit/export?trail=" + trail + "&scope=org" : "/api/audit/export?orgId=" + orgId + "&trail=" + trail + "&format=csv";
    if (ranged && applied.from) path += "&from=" + encodeURIComponent(applied.from);
    if (ranged && applied.to) path += "&to=" + encodeURIComponent(applied.to);
    window.DT.actions.secDownload(path, "docturn-" + trail + "-" + org.code + ".csv")
      .then((d) => setExportNote({ tone: "ok", text: "Exported " + d.rows + " row" + (d.rows === 1 ? "" : "s") + " to " + d.name + (ranged ? " (the date range above; the other filters do not apply to the file)." : " (the whole trail; times in UTC).") }))
      .catch((e) => setExportNote({ tone: "bad", text: osecModuleOff(e) || (e && e.message === "module_disabled") ? "The “Audit export” module is switched off for this hospital. Switch it on (Hospitals → Feature modules) to export its trail." : "Nothing was downloaded. " + osecWhy(e) }));
  };
  const users = (st.devUsers || []).filter((u) => u.org === org.code || u.role === "developer");
  const setF = (k, v) => setFilters((f) => Object.assign({}, f, { [k]: v }));
  const dirty = JSON.stringify(filters) !== JSON.stringify(applied);
  const any = Object.keys(applied).some((k) => applied[k]);
  const rows = state.rows || [];
  return (
    <div data-operator-audit={org.code} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {[["audit", "Audit trail"], ["phi", "PHI-access log"]].map(([id, label]) => (
          <button key={id} type="button" data-audit-trail={id} aria-pressed={trail === id} onClick={() => setTrail(id)}
            style={{ padding: "8px 14px", minHeight: 44, borderRadius: "var(--radius-md)", border: "1px solid " + (trail === id ? "var(--primary)" : "var(--border)"), background: trail === id ? "var(--status-active-bg)" : "var(--card)", color: trail === id ? "var(--primary-ink)" : "var(--foreground)", fontSize: 13.5, fontWeight: 600, cursor: "pointer", fontFamily: "var(--font-sans)" }}>{label}</button>
        ))}
      </div>
      <Card style={{ padding: 14 }}>
        <form onSubmit={(e) => { e.preventDefault(); setApplied(Object.assign({}, filters)); }} style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
          <label style={{ flex: "1 1 160px", fontSize: 12, fontWeight: 600 }}>{trail === "phi" ? "Resource contains" : "Action contains"}
            <input data-audit-filter="action" value={filters.action} onChange={(e) => setF("action", e.target.value)} placeholder={trail === "phi" ? "patients" : "login"} maxLength={80} style={Object.assign({}, OSEC_INPUT, { width: "100%", boxSizing: "border-box", display: "block", marginTop: 4 })} /></label>
          <label style={{ flex: "1 1 160px", fontSize: 12, fontWeight: 600 }}>User
            <select data-audit-filter="userId" value={filters.userId} onChange={(e) => setF("userId", e.target.value)} style={Object.assign({}, OSEC_INPUT, { width: "100%", display: "block", marginTop: 4 })}>
              <option value="">Anyone</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.username}{u.org !== org.code ? " · " + u.org : ""})</option>)}
            </select></label>
          {trail === "audit" && <label style={{ flex: "0 1 120px", fontSize: 12, fontWeight: 600 }}>Risk
            <select data-audit-filter="risk" value={filters.risk} onChange={(e) => setF("risk", e.target.value)} style={Object.assign({}, OSEC_INPUT, { width: "100%", display: "block", marginTop: 4 })}>
              <option value="">Any</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="critical">Critical</option>
            </select></label>}
          <label style={{ flex: "0 1 150px", fontSize: 12, fontWeight: 600 }}>From (UTC)
            <input type="date" data-audit-filter="from" value={filters.from} onChange={(e) => setF("from", e.target.value)} style={Object.assign({}, OSEC_INPUT, { width: "100%", boxSizing: "border-box", display: "block", marginTop: 4 })} /></label>
          <label style={{ flex: "0 1 150px", fontSize: 12, fontWeight: 600 }}>To (UTC)
            <input type="date" data-audit-filter="to" value={filters.to} onChange={(e) => setF("to", e.target.value)} style={Object.assign({}, OSEC_INPUT, { width: "100%", boxSizing: "border-box", display: "block", marginTop: 4 })} /></label>
          <Button size="sm" type="submit" icon="filter" disabled={!dirty}>Apply</Button>
          {any && <Button size="sm" variant="outline" onClick={() => { const z = { action: "", userId: "", risk: "", from: "", to: "" }; setFilters(z); setApplied(z); }}>Clear</Button>}
          <Button size="sm" variant="outline" icon="download" onClick={exportCsv}>Export CSV</Button>
        </form>
        {exportNote && <div data-audit-export-note={exportNote.tone} role="status" style={{ marginTop: 10, fontSize: 12.5, fontWeight: 600, color: exportNote.tone === "bad" ? "var(--destructive)" : "var(--primary-ink)" }}>{exportNote.text}</div>}
      </Card>
      <div data-audit-total={state.total == null ? "" : state.total} style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>
        {state.error ? <span style={{ color: "var(--destructive)" }}>{state.error}</span> : state.total == null ? "Reading the server's trail…" : (any ? state.total + " matching row" + (state.total === 1 ? "" : "s") : state.total + " row" + (state.total === 1 ? "" : "s") + " recorded") + " for " + org.name + " · showing " + rows.length + ", newest first. Kept by the server; it cannot be cleared from here."}
      </div>
      <Card style={{ padding: 0, overflow: "hidden" }}>
        {state.rows && rows.length === 0 && <div style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>{any ? "Nothing matches these filters." : "Nothing recorded yet."}</div>}
        {rows.map((r, i) => (
          <div key={r.id} data-audit-id={r.id} data-audit-action={trail === "audit" ? r.action : r.resource} data-audit-risk={r.riskLevel || ""} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
            <span style={{ width: 8, height: 8, borderRadius: 99, background: r.riskLevel === "high" || r.riskLevel === "critical" ? "var(--status-rejected)" : r.riskLevel === "medium" ? "var(--status-pending)" : "var(--status-neutral)", flex: "none" }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 600, overflowWrap: "anywhere" }}>
                {trail === "audit"
                  ? <React.Fragment><span className="ds-mono">{r.action}</span>{r.resourceType ? " — " + r.resourceType + (r.resourceId != null ? " #" + r.resourceId : "") : ""}</React.Fragment>
                  : <React.Fragment><span className="ds-mono">{r.method} {r.resource}</span>{r.patientId != null ? " — patient #" + r.patientId : r.resourceId != null ? " — #" + r.resourceId : ""}</React.Fragment>}
              </div>
              <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
                {r.actorName}{r.actorRole ? " · " + r.actorRole : ""}{r.operatorName ? " · operated by " + r.operatorName : ""} · {osecStamp(r.createdAt)}{trail === "audit" && r.riskLevel ? " · " + r.riskLevel + " risk" : ""}
              </div>
            </div>
          </div>
        ))}
      </Card>
      {state.next && <div><Button size="sm" variant="outline" icon="chevron-down" disabled={state.loading} onClick={more}>{state.loading ? "Loading…" : "Show " + OSEC_PAGE + " older"}</Button></div>}
    </div>
  );
}

Object.assign(window, { OrgSecurityPanel, PlatformModulesPanel, PlatformBroadcastPanel, OperatorAuditPanel });
