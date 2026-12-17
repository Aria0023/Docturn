/* DocTurn web-app UI kit — Roles & permissions (operator; a hospitalist
   director sees the same screen for their own organization).

   This screen is GENERATED, not written: GET /api/permissions returns the
   server's capability table (shared/permissions.ts) — the same table a test
   checks against the real route guards by signing in as every role
   (tests/permissions-matrix.test.ts). So what it shows is what the code does.

   The code is the ceiling. For the capabilities marked as adjustable, an
   organization can only be NARROWER: the operator (any organization) or the
   organization's own director may REMOVE one from a role
   (PUT /api/permissions/restrictions). The server then refuses that role on
   that capability's routes for that organization. A role can never be given
   something the code does not allow, and the developer and the hospitalist
   director can never lose one. */

function DpermCell({ cap, role, canEdit, busy, onToggle }) {
  const has = cap.roles.indexOf(role.id) >= 0;
  const removed = cap.removed.indexOf(role.id) >= 0;
  const removable = cap.removable.indexOf(role.id) >= 0;
  const state = !has ? "no" : removed ? "removed" : "yes";
  const base = { display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 44, minHeight: 44, padding: "0 8px", borderRadius: "var(--radius-md)", fontSize: 12, fontWeight: 700, fontFamily: "var(--font-sans)" };
  if (has && removable && canEdit) {
    return (
      <button type="button" data-perm-cell={cap.id + ":" + role.id} data-perm-state={state} aria-pressed={!removed} disabled={busy}
        title={removed ? "Removed for this organization — click to give it back" : "Allowed — click to remove it for this organization"}
        aria-label={cap.label + " — " + role.label + ": " + (removed ? "removed for this organization; activate to restore" : "allowed; activate to remove for this organization")}
        onClick={() => onToggle(cap, role, !removed)}
        style={Object.assign({}, base, { cursor: busy ? "default" : "pointer", border: "1px solid " + (removed ? "var(--status-rejected)" : "var(--primary)"), background: removed ? "var(--card)" : "var(--status-active-bg)", color: removed ? "var(--status-rejected)" : "var(--primary-ink)" })}>
        {removed ? "Removed" : "Allowed"}
      </button>
    );
  }
  return (
    <span data-perm-cell={cap.id + ":" + role.id} data-perm-state={state} aria-label={cap.label + " — " + role.label + ": " + (state === "yes" ? "allowed" : state === "removed" ? "removed for this organization" : "not allowed")}
      style={Object.assign({}, base, { color: state === "yes" ? "var(--foreground)" : state === "removed" ? "var(--status-rejected)" : "var(--muted-foreground)" })}>
      {state === "yes" ? <Icon name="check" size={15} /> : state === "removed" ? "Removed" : "—"}
    </span>
  );
}

function DevPermissions() {
  const st = useStore();
  const a = useActions();
  const isDev = st.session && st.session.role === "developer";
  const tenants = (st.orgs || []).filter((o) => o.id != null && !(st.platformOrg && st.platformOrg.id === o.id));
  const picked = isDev ? (tenants.find((o) => o.code === st.selectedOrg) || tenants[0] || null) : null;
  const orgId = picked ? picked.id : null;
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState(null);
  const path = "/api/permissions" + (orgId != null ? "?orgId=" + orgId : "");
  const load = () => a.secCall("GET", path).then((d) => { setData(d); setError(null); }).catch((e) => { setData(null); setError(window.DT.secWhy(e)); });
  React.useEffect(() => {
    if (isDev && orgId == null && tenants.length === 0 && !st.orgsLoaded) return; // organizations still loading
    setData(null); setNote(null);
    load();
  }, [path, isDev]);

  const toggle = (cap, role, removed) => {
    const org = data && data.org ? data.org.name : "this organization";
    if (removed && !window.confirm("Remove “" + cap.label + "” from the " + role.label + " role in " + org + "? The server will refuse it for every " + role.label + " account there, starting now.")) return;
    setBusy(true); setNote(null);
    a.secCall("PUT", "/api/permissions/restrictions" + (orgId != null ? "?orgId=" + orgId : ""), { capability: cap.id, role: role.id, removed: removed })
      .then(() => { setNote({ tone: "ok", text: removed ? "Removed: " + role.label + " can no longer “" + cap.label.toLowerCase() + "” in " + org + "." : "Restored: " + role.label + " can “" + cap.label.toLowerCase() + "” again in " + org + "." }); return load(); })
      .catch((e) => setNote({ tone: "bad", text: "Not changed. " + window.DT.secWhy(e) }))
      .finally(() => setBusy(false));
  };

  const groups = [];
  ((data && data.capabilities) || []).forEach((c) => { let g = groups.find((x) => x.name === c.group); if (!g) { g = { name: c.group, items: [] }; groups.push(g); } g.items.push(c); });
  const roles = (data && data.roles) || [];
  const removedCount = ((data && data.capabilities) || []).reduce((n, c) => n + c.removed.length, 0);

  return (
    <PageWrap>
      <div data-permissions-screen>
        <SectionTitle>Roles &amp; permissions</SectionTitle>
        <div style={{ fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.5, marginTop: -6, marginBottom: 14, maxWidth: 760 }}>
          What each of the six roles can do, read from the server's own permission table — the one its route checks are tested against. Roles are fixed in code; an organization can only narrow them. Where a cell is a button, that permission can be removed from that role for the selected organization; the server enforces it at once.
        </div>

        {isDev && (
          <label style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14, fontSize: 13, fontWeight: 600 }}>
            <span>Organization</span>
            <select aria-label="Organization" data-perm-org-picker value={picked ? picked.code : ""} onChange={(e) => a.selectOrg(e.target.value)}
              style={{ height: 44, padding: "0 10px", border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 16, fontFamily: "inherit", background: "var(--card)", color: "var(--foreground)", minWidth: 220, maxWidth: "100%" }}>
              {!picked && <option value="">No organization yet</option>}
              {tenants.map((o) => <option key={o.code} value={o.code}>{o.name} ({o.code})</option>)}
            </select>
          </label>
        )}

        {error && <Card style={{ padding: 18, fontSize: 13, color: "var(--destructive)" }}>{error}</Card>}
        {!data && !error && <Card style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Reading the server's permission table…</Card>}
        {data && (
          <div data-perm-org={data.org.code} data-perm-removed={removedCount} style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginBottom: 10 }}>
            {data.org.name}: {removedCount === 0 ? "nothing removed — every role has what the code allows." : removedCount + " permission" + (removedCount === 1 ? "" : "s") + " removed from a role."}
          </div>
        )}
        {note && <div data-perm-note={note.tone} role="status" style={{ marginBottom: 10, fontSize: 13, fontWeight: 600, color: note.tone === "bad" ? "var(--destructive)" : "var(--primary-ink)" }}>{note.text}</div>}

        {groups.map((g) => (
          <Card key={g.name} style={{ padding: 0, overflow: "hidden", marginBottom: 14 }}>
            <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
              <table data-perm-group={g.name} style={{ borderCollapse: "collapse", width: "100%", minWidth: 760 }}>
                <thead>
                  <tr>
                    <th scope="col" style={{ textAlign: "left", padding: "12px 16px", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>{g.name}</th>
                    {roles.map((r) => <th key={r.id} scope="col" style={{ padding: "12px 6px", fontSize: 11.5, fontWeight: 700, color: "var(--muted-foreground)", textAlign: "center", width: 92 }}>{r.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {g.items.map((c) => (
                    <tr key={c.id} data-perm-cap={c.id} style={{ borderTop: "1px solid var(--border)" }}>
                      <th scope="row" style={{ textAlign: "left", padding: "10px 16px", fontWeight: 400, verticalAlign: "top" }}>
                        <div style={{ fontSize: 13.5, fontWeight: 600 }}>{c.label}{c.restrictable && <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 700, color: "var(--primary-ink)" }}>adjustable</span>}</div>
                        <div style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.4 }}>{c.does}</div>
                      </th>
                      {roles.map((r) => <td key={r.id} style={{ textAlign: "center", padding: "8px 4px", verticalAlign: "middle" }}><DpermCell cap={c} role={r} canEdit={!!data.canEdit} busy={busy} onToggle={toggle} /></td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        ))}
        {data && <div style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.5 }}>
          A tick is what the server's route checks allow. “Adjustable” permissions can be removed from a role per organization — never added. The developer and the hospitalist director cannot lose a permission. Every change is recorded in the organization's audit trail.
        </div>}
      </div>
    </PageWrap>
  );
}

Object.assign(window, { DevPermissions });
