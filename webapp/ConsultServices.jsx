/* DocTurn web-app UI kit — Consult services management (Director, ER Director, Developer).
   The menu behind the ER intake's "Consult services" multi-select.

   Two kinds of on-call:
   • Specialist consult call lists (Cardiology, GI, …) are MAINTAINED BY HAND —
     not everyone is on Amion — so on-call consultants and their PA/NPs can be
     typed in manually (as well as picked from registered people).
   • The Hospitalist ("Hospital Medicine") on-call is SYNCED from the imported
     on-call schedule (the live registered/working roster) — leave it on "Auto".

   Delete is reserved for the Hospitalist Director and developer. The ER
   physician's intake quick-add is unchanged.

   The catalog is the ORGANIZATION's, on the server (org setting
   "consultServices"). Every control here is one item-level server call
   (api-bridge.js → /api/org/consult-services): the list shown is the list the
   server answered with, a confirmation appears only after the server saved
   it, and a refusal or a lost connection changes nothing and says so. The
   screen re-reads the catalog when it opens, so another admin's edits show. */

function initialsFrom(nm) {
  return String(nm || "").replace(/^Dr\.?\s*/i, "").trim().split(/[\s,]+/).map(function (w) { return w[0]; }).filter(Boolean).slice(0, 2).join("").toUpperCase() || "?";
}

function ConsultServiceRow({ s, providerOpts, midlevelOpts, canDelete, a }) {
  const [customOn, setCustomOn] = React.useState(false);
  const [customName, setCustomName] = React.useState("");
  const [mlName, setMlName] = React.useState("");
  const [mlRole, setMlRole] = React.useState("NP");

  const onCallVal = s.onCall && s.onCall.name ? s.onCall.name : "";
  const live = s.live || null;
  const backupVal = s.backup && s.backup.name ? s.backup.name : "";
  const members = s.members || [];
  const addable = midlevelOpts.filter((m) => !members.some((x) => x.name === m.name));

  const pickOnCall = (v) => {
    if (v === "__custom__") { setCustomOn(true); return; }
    if (!v) { a.setConsultOnCall(s.id, null); return; }
    const p = providerOpts.find((x) => x.name === v);
    a.setConsultOnCall(s.id, { name: v, avatar: (p && p.avatar) || initialsFrom(v) });
  };
  const saveCustomOn = () => {
    if (!customName.trim()) return;
    Promise.resolve(a.setConsultOnCall(s.id, { name: customName.trim(), avatar: initialsFrom(customName) })).then((ok) => { if (ok !== false) { setCustomName(""); setCustomOn(false); } });
  };
  const addManualMl = () => {
    if (!mlName.trim()) return;
    Promise.resolve(a.addConsultMember(s.id, { name: mlName.trim(), avatar: initialsFrom(mlName), role: mlRole })).then((ok) => { if (ok !== false) setMlName(""); });
  };

  return (
    <Card style={{ padding: 14 }}>
      {/* top row: service name, on-call consultant, delete */}
      <div style={{ display: "flex", alignItems: "center", gap: 13, flexWrap: "wrap" }}>
        <span style={{ width: 34, height: 34, borderRadius: "var(--radius-md)", background: "var(--status-active-bg)", color: "var(--primary-ink)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
          <Icon name="stethoscope" size={17} />
        </span>
        <div style={{ flex: 1, minWidth: 160 }}>
          <EditableText value={s.name} onSave={(v) => a.renameConsultService(s.id, v)} size={14} weight={700} />
          <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", marginTop: 1 }}>
            {onCallVal ? "On call: " + onCallVal : "Nobody on call"} · {members.length} PA/NP
          </div>
          {/* The SERVER's word on who a consult sent now would alert. */}
          <div data-service-live={live ? (live.alert ? "covered" : live.state) : ""} style={{ fontSize: 11.5, marginTop: 2, fontWeight: 600, color: live && live.alert ? "var(--status-accepted-fg)" : "var(--status-rejected-fg)", overflowWrap: "anywhere" }}>
            {!live ? "" : live.alert ? "A consult sent now alerts " + live.alert.name + (live.alert.coveringFor ? " (covering for " + live.alert.coveringFor + ", off shift)" : "")
              : live.state === "inactive" ? "Uncovered — " + (live.name || "the on-call") + "'s account is deactivated. A consult sent now alerts nobody."
              : live.state === "no_account" ? "Uncovered — " + (live.name || "the on-call") + " has no DocTurn account. A consult sent now alerts nobody."
              : "Uncovered — a consult sent now alerts nobody."}
          </div>
        </div>
        {/* On its own wrapped line on a phone this group may narrow (the
            select gives way) so the remove button stays inside the Card
            instead of 10px past its edge at 375px. */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "0 1 auto", minWidth: 0, maxWidth: "100%" }}>
          <span style={{ fontSize: 12, color: "var(--muted-foreground)", flex: "none" }}>On-call</span>
          {customOn ? (
            <React.Fragment>
              <Field value={customName} onChange={setCustomName} placeholder="Type consultant name" icon="user" />
              <Button size="sm" icon="check" onClick={saveCustomOn}>Save</Button>
              <Button size="sm" variant="ghost" icon="x" onClick={() => { setCustomOn(false); setCustomName(""); }} />
            </React.Fragment>
          ) : (
            <div style={{ position: "relative", display: "inline-flex", alignItems: "center", flex: "0 1 auto", minWidth: 0 }}>
              <select value={onCallVal} onChange={(e) => pickOnCall(e.target.value)}
                style={{ appearance: "none", WebkitAppearance: "none", height: 32, padding: "0 26px 0 11px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", fontSize: 12.5, fontWeight: 600, color: "var(--foreground)", fontFamily: "var(--font-sans)", cursor: "pointer", maxWidth: 240, minWidth: 0 }}>
                <option value="">— Nobody on call —</option>
                {providerOpts.map((p, i) => <option key={i} value={p.name}>{p.name}{p.specialty ? " · " + p.specialty : ""}</option>)}
                <option value="__custom__">✎ Enter name manually…</option>
              </select>
              <Icon name="chevron-down" size={13} color="var(--muted-foreground)" style={{ position: "absolute", right: 8, pointerEvents: "none" }} />
            </div>
          )}
          {canDelete
            ? <button type="button" onClick={() => { if (window.confirm("Remove " + s.name + " from your organization's consult services?")) a.removeConsultService(s.id); }} title={"Remove " + s.name} aria-label={"Remove " + s.name}
                onMouseEnter={(e) => e.currentTarget.style.color = "var(--destructive)"} onMouseLeave={(e) => e.currentTarget.style.color = "var(--muted-foreground)"}
                style={{ width: 30, height: 30, borderRadius: "var(--radius-md)", border: "none", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted-foreground)", flex: "none" }}><Icon name="trash-2" size={16} /></button>
            : <span title="Only the Hospitalist Director or developer can remove a service" style={{ width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--border)", flex: "none" }}><Icon name="lock" size={14} /></span>}
        </div>
      </div>

      {/* Backup (an unanswered consult is sent on to them) and the phone line
          shown wherever nobody could be alerted. */}
      <div data-service-extras style={{ marginTop: 11, paddingTop: 11, borderTop: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>Backup</span>
        <select aria-label={"Backup for " + s.name} value={backupVal} onChange={(e) => { const v = e.target.value; const p = providerOpts.find((x) => x.name === v); a.setConsultServiceInfo(s.id, { backup: v ? { name: v, avatar: (p && p.avatar) || initialsFrom(v) } : null }); }}
          style={{ height: 32, maxWidth: "100%", minWidth: 0, padding: "0 8px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", fontSize: 12.5, fontWeight: 600, color: "var(--foreground)", fontFamily: "var(--font-sans)" }}>
          <option value="">— None —</option>
          {backupVal && !providerOpts.some((p) => p.name === backupVal) ? <option value={backupVal}>{backupVal}</option> : null}
          {providerOpts.filter((p) => p.name !== onCallVal).map((p, i) => <option key={i} value={p.name}>{p.name}</option>)}
        </select>
        <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>Phone</span>
        <EditableText value={s.phone || ""} placeholder="Add the service's phone" onSave={(v) => a.setConsultServiceInfo(s.id, { phone: String(v || "").replace(/[^0-9+()\-.\sxX#*]/g, "").slice(0, 32) })} size={12.5} weight={600} />
      </div>

      {/* PA / NP midlevels under this service — pick a registered one OR type any */}
      <div style={{ marginTop: 11, paddingTop: 11, borderTop: "1px solid var(--border)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)", marginRight: 2 }}>PA / NP</span>
          {members.length === 0 && <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>None assigned</span>}
          {members.map((m) => (
            <span key={m.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "var(--secondary)", borderRadius: "var(--radius-full)", padding: "3px 8px 3px 4px" }}>
              <Avatar initials={m.avatar || initialsFrom(m.name)} size={20} tint="slate" />
              <span style={{ fontSize: 12, fontWeight: 600 }}>{m.name.split(",")[0]}</span>
              <RolePill role={m.role} />
              <button type="button" onClick={() => a.removeConsultMember(s.id, m.id)} title={"Remove " + m.name} aria-label={"Remove " + m.name} style={{ border: "none", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted-foreground)", padding: 0 }}><Icon name="x" size={12} /></button>
            </span>
          ))}
          {addable.length > 0 && (
            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <select aria-label={"Add a registered PA / NP to " + s.name} value="" onChange={(e) => { const m = addable.find((x) => x.id === e.target.value); if (m) a.addConsultMember(s.id, { name: m.name, avatar: m.avatar, role: m.role }); }}
                style={{ appearance: "none", WebkitAppearance: "none", height: 28, padding: "0 24px 0 10px", borderRadius: "var(--radius-full)", border: "1px dashed var(--border)", background: "var(--card)", fontSize: 12, fontWeight: 600, color: "var(--primary-ink)", fontFamily: "var(--font-sans)", cursor: "pointer" }}>
                <option value="">+ Registered PA / NP</option>
                {addable.map((m) => <option key={m.id} value={m.id}>{m.name} · {m.role}</option>)}
              </select>
              <Icon name="chevron-down" size={12} color="var(--primary-ink)" style={{ position: "absolute", right: 8, pointerEvents: "none" }} />
            </div>
          )}
        </div>
        {/* manual add — for people not in the system / not on Amion */}
        <div style={{ display: "flex", alignItems: "flex-end", gap: 8, marginTop: 9 }}>
          <div style={{ flex: 1, maxWidth: 280 }}><Field value={mlName} onChange={setMlName} placeholder="Add PA/NP by name (manual)" icon="user-plus" /></div>
          <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
            <select value={mlRole} onChange={(e) => setMlRole(e.target.value)}
              style={{ appearance: "none", WebkitAppearance: "none", height: 40, padding: "0 26px 0 11px", borderRadius: "var(--radius-md)", border: "1px solid var(--input)", background: "var(--card)", fontSize: 13, fontWeight: 600, color: "var(--foreground)", fontFamily: "var(--font-sans)", cursor: "pointer" }}>
              <option value="NP">NP</option><option value="PA">PA</option><option value="RN">RN</option>
            </select>
            <Icon name="chevron-down" size={13} color="var(--muted-foreground)" style={{ position: "absolute", right: 8, pointerEvents: "none" }} />
          </div>
          <Button size="sm" icon="plus" onClick={addManualMl}>Add</Button>
        </div>
      </div>
    </Card>
  );
}

function ConsultServices() {
  const st = useStore();
  const a = useActions();
  const services = st.consultServices || [];
  const directory = st.directory || [];
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => { if (a.loadConsultServices) a.loadConsultServices(); }, []);
  const loaded = st.consultServicesVersion != null;

  const role = (st.session || {}).role;
  const canDelete = role === "director" || role === "developer";

  const providerOpts = directory.map((d) => ({ name: d.name, avatar: d.avatar, specialty: d.specialty }));
  const midlevelOpts = directory.filter((d) => /^(PA|NP|RN)$/.test(d.credential)).map((d) => ({ id: "ml" + d.id, name: d.name, avatar: d.avatar, role: d.credential }));

  const add = () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    Promise.resolve(a.addConsultService(name)).then((ok) => { if (ok !== false) setName(""); }).finally(() => setBusy(false));
  };

  return (
    <PageWrap>
      <div style={{ marginBottom: 6 }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>Consult services</div>
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>Curate the services ER physicians can request — saved for your whole organization. Choose who is on call for each service; DocTurn does not fill it in for you, so update it when the call changes.</div>
      </div>

      <Card style={{ padding: 14, margin: "14px 0" }}>
        <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
          <div style={{ flex: "1 1 200px", minWidth: 0 }}>
            <Field label="Add a consult service" icon="stethoscope" value={name} onChange={setName} placeholder="e.g. Hematology, Orthopedics" onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
          </div>
          <Button icon="plus" onClick={add}>{busy ? "Adding…" : "Add service"}</Button>
        </div>
      </Card>

      <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
        {!loaded && <Card style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>Loading your organization's consult services…</Card>}
        {loaded && services.length === 0 && <Card style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>No consult services yet — add one above.</Card>}
        {loaded && services.map((s) => <ConsultServiceRow key={s.id} s={s} providerOpts={providerOpts} midlevelOpts={midlevelOpts} canDelete={canDelete} a={a} />)}
      </div>

      <div style={{ display: "flex", alignItems: "flex-start", gap: 7, marginTop: 12, fontSize: 11.5, color: "var(--muted-foreground)", lineHeight: 1.45 }}>
        <Icon name="info" size={13} style={{ marginTop: 1, flex: "none" }} />
        These services appear in the ER physician's intake "Consult services" picker. Pick the on-call from the people in DocTurn (they are alerted), or type a name by hand (shown, but nobody is alerted in DocTurn). With "Nobody on call", a request alerts nobody and shows as uncovered. PA/NPs can be picked from registered people or typed in by hand.
      </div>
    </PageWrap>
  );
}

Object.assign(window, { ConsultServices });
