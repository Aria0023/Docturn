/* DocTurn web-app UI kit — developer "Users by organization" support portal.
   A tech-support view: every individual user grouped under their organization,
   searchable (name, username, job title, role, specialty, org), with quick
   role/specialty context, a one-tap "open portal" (impersonate) to help that
   user in place, and "Manage" — the same server-backed dialog the developer
   dashboard uses (profile, role, access, password / two-factor reset, sign
   out everywhere, delete behind a confirmation). */

function userInitialsSD(name) {
  return String(name || "?").replace(/\(root\)/i, "").replace(/^Dr\.?\s*/, "").trim().split(/[\s,]+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();
}

function SupportDirectory({ users = [], organizations = [], roleColors = {}, onImpersonate }) {
  const [q, setQ] = React.useState("");
  const [collapsed, setCollapsed] = React.useState({});
  const [manageId, setManageId] = React.useState(null);
  const myId = ((useStore().me) || {}).id;
  const ROLE_LABEL = { hospitalist: "Hospitalist", er_doctor: "ER physician", er_director: "ER director", director: "Director", staff: "Nurse / staff", developer: "Developer" };
  const orgName = (code) => (organizations.find((o) => o.code === code) || {}).name || code;

  const filtered = (users || []).filter((u) =>
    !q.trim() || (u.name || "").toLowerCase().includes(q.trim().toLowerCase())
      || (u.username || "").toLowerCase().includes(q.trim().toLowerCase())
      || (u.jobTitle || "").toLowerCase().includes(q.trim().toLowerCase())
      || (u.org || "").toLowerCase().includes(q.toLowerCase())
      || (u.specialty || "").toLowerCase().includes(q.toLowerCase())
      || (ROLE_LABEL[u.role] || u.role || "").toLowerCase().includes(q.toLowerCase()));

  const byOrg = {};
  filtered.forEach((u) => { const k = u.org === "*" ? "Platform (root)" : (u.org || "—"); (byOrg[k] = byOrg[k] || []).push(u); });
  const keys = Object.keys(byOrg).sort();

  return (
    <PageWrap>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 14px", marginBottom: 16, borderRadius: "var(--radius-md)", background: "var(--inverse)", color: "var(--inverse-foreground)" }}>
        <Icon name="life-buoy" size={16} color="var(--inverse-accent)" />
        <span style={{ fontSize: 13, fontWeight: 600 }}>Users by organization</span>
        <span style={{ fontSize: 12, color: "var(--inverse-muted)" }}>Tech-support directory — find a user in their tenant and open their portal to help in place.</span>
      </div>

      <div style={{ display: "flex", gap: 14, marginBottom: 16 }}>
        <StatTile label="Users" value={(users || []).length} icon="users" tint="blue" />
        <StatTile label="Organizations" value={keys.filter((k) => k !== "Platform (root)").length} icon="building-2" tint="emerald" />
        <StatTile label="Shown" value={filtered.length} icon="search" tint="slate" />
      </div>

      <div style={{ marginBottom: 12, maxWidth: 380 }}>
        <Field icon="search" value={q} onChange={setQ} placeholder="Search by name, username, role, specialty or org…" />
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {keys.map((code) => {
          const isOpen = !collapsed[code];
          const members = byOrg[code];
          return (
            <Card key={code} style={{ padding: 0, overflow: "hidden" }}>
              <button onClick={() => setCollapsed((c) => Object.assign({}, c, { [code]: !c[code] }))}
                style={{ width: "100%", display: "flex", alignItems: "center", gap: 11, padding: "11px 16px", border: "none", background: isOpen ? "var(--secondary)" : "var(--card)", cursor: "pointer", textAlign: "left", fontFamily: "var(--font-sans)" }}>
                <Icon name="chevron-right" size={16} color="var(--muted-foreground)" style={{ transform: isOpen ? "rotate(90deg)" : "none", transition: "transform .15s", flex: "none" }} />
                <span style={{ width: 28, height: 28, borderRadius: "var(--radius-md)", background: "var(--primary)", color: "var(--primary-foreground)", fontWeight: 700, fontSize: 11, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{code === "Platform (root)" ? "★" : code.slice(0, 2)}</span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 700 }}>{code === "Platform (root)" ? code : orgName(code)}</div>
                  <div style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>{code === "Platform (root)" ? "spans all organizations" : <span className="ds-mono">{code}</span>}</div>
                </div>
                <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--muted-foreground)" }}>{members.length} user{members.length === 1 ? "" : "s"}</span>
              </button>
              {isOpen && members.map((u, i) => (
                <div key={u.id || i} data-support-user={u.username || u.name} data-user-disabled={u.disabled ? "true" : "false"} style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "10px 16px", borderTop: "1px solid var(--border)" }}>
                  <Avatar initials={userInitialsSD(u.name)} size={32} tint="blue" />
                  <div style={{ flex: "1 1 160px", minWidth: 0, opacity: u.disabled ? 0.6 : 1 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{u.name}{u.credential ? <span style={{ fontSize: 11, color: "var(--muted-foreground)", marginLeft: 6 }}>{u.credential}</span> : null}</div>
                    <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{u.username ? <span className="ds-mono">{u.username} · </span> : null}{u.jobTitle ? u.jobTitle + " · " : ""}{u.specialty ? u.specialty + " · " : ""}{ROLE_LABEL[u.role] || u.role}</div>
                  </div>
                  {u.disabled && <span data-user-state="deactivated"><Badge status="rejected">Deactivated</Badge></span>}
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "3px 10px", borderRadius: "var(--radius-full)", fontSize: 12, fontWeight: 600, color: window.readableInk(roleColors[u.role], 0.09) || "var(--muted-foreground)", background: (roleColors[u.role] || "var(--muted-foreground)") + "18", border: "1px solid " + (roleColors[u.role] || "var(--muted-foreground)") + "33", whiteSpace: "nowrap" }}>
                    <span style={{ width: 7, height: 7, borderRadius: 99, background: roleColors[u.role] || "var(--muted-foreground)", flex: "none" }} />{ROLE_LABEL[u.role] || u.role}
                  </span>
                  {onImpersonate && u.role !== "developer" && !u.disabled && (
                    <Button size="sm" variant="outline" icon="log-in" onClick={() => onImpersonate(u)}>Open portal</Button>
                  )}
                  {/* Live only (the dialog's actions are server routes); never your own account. */}
                  {window.UserManageModal && u.id != null && u.id !== myId && window.DT && window.DT.actions.editUserProfile && (
                    <span data-user-manage><Button size="sm" variant="outline" icon="user-cog" onClick={() => setManageId(u.id)}>Manage</Button></span>
                  )}
                </div>
              ))}
            </Card>
          );
        })}
        {keys.length === 0 && (
          <Card style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>No users match.</Card>
        )}
      </div>
      {manageId != null && window.UserManageModal && <window.UserManageModal userId={manageId} organizations={organizations} onClose={() => setManageId(null)} />}
    </PageWrap>
  );
}

Object.assign(window, { SupportDirectory });
