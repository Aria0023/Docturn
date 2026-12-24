/* DocTurn web-app UI kit — developer console: Platform (scope "*") and one
   organization's configuration (scope = org code).

   Only what the server holds and enforces:
   - An organization's Rules are THAT org's own values on the server
     (assignment timeout and rotation mode on the organization row,
     auto-reassign and auto-clean as org settings —
     /api/dev/organizations/:id[/settings]). They are RE-READ from the server
     each time the page opens, every minute while it is open, when the browser
     comes back to it, and after every save (api-bridge.js loadOrgRules) — a
     director or another developer can change them at any time — and the page
     says when they were read. Until this opening's read has answered, the
     values show their read time and the controls wait, so a stale value is
     never presented, or saved over, as the current setting. A refused write
     is rolled back with the reason (setOrgRule).
   - Platform → Security → "Sign out all" really ends every other session
     (POST /api/dev/sessions/revoke-all).
   - Integrations are server-backed (/api/integrations); Compliance is the
     operator's audit view (OrgSecurity.jsx OperatorAuditPanel →
     GET /api/dev/audit): the platform organization's trail or the selected
     organization's, read fresh, filtered and paged by the server, with the
     trail's TRUE size (never a page length, A.CON developer #14) and never a
     row made up in this browser (#12).
   Removed because the server has no such thing (A.CON org-admin #11–#16):
   "enterprise defaults" that orgs inherit (there is no inheritance — new orgs
   get fixed defaults and the auto-clean sweep its own 24 h), per-role
   permission switches (authorization is the fixed role check in
   server/rbac.ts), the platform "mobile / messaging / security" toggles (the
   real per-org switches are the Feature modules on the Organizations page and
   the retention setting), the routing-only-on-call / active-only switches the
   router never read, and "Clear logs" (audit trails are kept by the server
   and must not be clearable), and the "Open incidents" tile (nothing records
   security incidents — A.CON developer #13).

   Since the security pass: an organization picker at the top of Organization
   config; a Security tab per organization (OrgSecurity.jsx — session policy,
   MFA, password policy, network restriction, SSO, SCIM, retention, the EHR
   feed token, sign everyone out); Platform → Modules ("apply to all
   organizations") and Platform → Broadcast (a notice to every hospital); and
   the Compliance tab is the operator's audit view — filters, paging, the
   PHI-access log and CSV export — instead of the latest 40 rows. */

function OCToggle({ on, onChange, label, disabled }) {
  // 44×44 tap target around the 42×24 track.
  return (
    <button type="button" onClick={() => { if (!disabled) onChange(!on); }} role="switch" aria-checked={!!on} aria-label={label} disabled={!!disabled}
      style={{ width: 52, height: 44, minWidth: 44, border: "none", background: "transparent", cursor: disabled ? "default" : "pointer", opacity: disabled ? .5 : 1, padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
      <span style={{ display: "block", width: 42, height: 24, borderRadius: 99, padding: 2, background: on ? "var(--primary)" : "var(--border-strong)", transition: "background .15s" }}>
        <span style={{ display: "block", width: 20, height: 20, borderRadius: 99, background: "var(--card)", boxShadow: "var(--shadow-sm)", transform: on ? "translateX(18px)" : "none", transition: "transform .15s" }} />
      </span>
    </button>
  );
}

function RuleRow({ icon, title, desc, control, note }) {
  // Wraps on phones: the text keeps ≥180px and the control drops to a second
  // line (right-aligned) instead of squeezing the title.
  return (
    <div data-rule-row={title} style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", padding: "14px 16px", borderTop: "1px solid var(--border)" }}>
      <span style={{ width: 34, height: 34, borderRadius: "var(--radius-md)", background: "var(--secondary)", color: "var(--primary-ink)", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}><Icon name={icon} size={16} /></span>
      <div style={{ flex: "1 1 180px", minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div>
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", lineHeight: 1.45 }}>{desc}</div>
        {note && <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 3, fontWeight: 600 }}>{note}</div>}
      </div>
      <div style={{ flex: "none", marginLeft: "auto" }}>{control}</div>
    </div>
  );
}

function OCNumber({ value, onChange, suffix, label, placeholder, min, max, disabled }) {
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 6, opacity: disabled ? .5 : 1 }}>
      <input type="number" inputMode="numeric" aria-label={label} value={value == null ? "" : value} placeholder={placeholder} min={min} max={max} disabled={!!disabled}
        onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        style={{ width: 76, height: 44, textAlign: "center", border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 16, fontFamily: "inherit", color: "var(--foreground)" }} />
      {suffix && <span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{suffix}</span>}
    </div>
  );
}

// Platform default of the hourly auto-clean sweep when an org has no value
// (server/services/expiry.ts startAutoCleanLoop).
const AUTOCLEAN_PLATFORM_DEFAULT_H = 24;

function OrgConfig({ scope, org }) {
  const isEnt = scope === "*";
  const [tab, setTab] = React.useState(isEnt ? "security" : "rules");
  const [signingOut, setSigningOut] = React.useState(false);
  const st = useStore();
  const a = useActions();
  const mobile = useIsMobile();
  const orgId = org && org.id != null ? org.id : null;
  // Organization config with nothing picked yet (or a stale code): pick the
  // first hospital, so the page never opens on "undefined".
  const tenants = (st.orgs || []).filter((o) => !(st.platformOrg && st.platformOrg.id === o.id));
  React.useEffect(() => {
    if (!isEnt && !org && tenants.length) a.selectOrg(tenants[0].code);
  }, [isEnt, !!org, tenants.length]);

  const cfg = (st.orgConfigs || {})[scope] || null;
  const rules = (cfg && cfg.rules) || null;
  const setRule = (k, v) => { if (fresh) a.setOrgRule(scope, k, v); };

  // The Rules values are re-read from the server when this page opens (or
  // switches organization), every minute while it stays open, and when the
  // browser comes back to it. `openedAt` is this opening: until a read SENT
  // at or after it has landed, the controls wait (no write from a stale value).
  const [openedAt, setOpenedAt] = React.useState(() => Date.now());
  const orgKnown = !isEnt && orgId != null;
  React.useEffect(() => {
    if (isEnt || tab !== "rules" || !a.loadOrgRules || !orgKnown) return undefined;
    const opened = Date.now();
    setOpenedAt(opened);
    a.loadOrgRules(scope, { fresh: true });
    const reread = () => { a.loadOrgRules(scope); };
    const t = setInterval(() => { if (!document.hidden) reread(); }, 60000);
    const onVisible = () => { if (!document.hidden) reread(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", reread);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onVisible); window.removeEventListener("focus", reread); };
  }, [scope, tab, orgKnown]);
  const readAt = cfg && cfg.readAt ? cfg.readAt : null;
  const fresh = !!(rules && readAt && readAt >= openedAt);
  const readAtText = readAt ? (window.dtFmt && window.dtFmt.stamp ? window.dtFmt.stamp(readAt) : new Date(readAt).toLocaleString()) : null;
  const readLine = !rules ? null
    : cfg.readError && !fresh ? "Couldn't re-read this hospital's settings from the server" + (readAtText ? " — the values below are as of " + readAtText + " and may be out of date. Changes wait until they are re-read." : ".")
    : !fresh ? "Checking the server for this hospital's current settings…" + (readAtText ? " (shown: as of " + readAtText + ")" : "")
    : "Read from the server at " + readAtText + ". Re-read every minute while this page is open, and after every change.";

  const title = isEnt ? "Platform" : (org ? org.name : "Hospital settings");
  const sub = isEnt
    ? "Operations that span every hospital. Each hospital's own rules are set on its own page (Hospital settings); per-hospital feature switches are under the Features tab of each hospital."
    : "This hospital's own settings, as the server holds them. Changes apply to this hospital only.";

  const TABS = isEnt
    ? [["security", "Security", "lock"], ["modules", "Modules", "toggle-right"], ["broadcast", "Broadcast", "megaphone"], ["integrations", "Integrations", "plug"], ["compliance", "Compliance", "shield-check"]]
    : [["rules", "Rules", "sliders-horizontal"], ["security", "Security", "lock"], ["integrations", "Integrations", "plug"], ["compliance", "Compliance", "shield-check"]];

  const signOutAll = () => {
    if (signingOut) return;
    if (!window.confirm("Sign every other session on every hospital out now? Everyone else must sign in again; your own session stays open.")) return;
    setSigningOut(true);
    Promise.resolve(a.revokeAllSessions()).finally(() => setSigningOut(false));
  };

  return (
    <PageWrap>
      {/* Header — wraps so the "Manage full portal" button lands under the
          title on phones instead of past the viewport edge */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 6, flexWrap: "wrap" }}>
        <span style={{ width: 42, height: 42, borderRadius: "var(--radius-md)", background: isEnt ? "var(--inverse)" : "var(--status-active-bg)", color: isEnt ? "var(--inverse-accent)" : "var(--primary-ink)", fontWeight: 700, fontSize: 15, display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
          {isEnt ? <Icon name="globe" size={20} /> : (org ? org.code : "").slice(0, 2)}
        </span>
        <div style={{ flex: "1 1 180px", minWidth: 0 }}>
          <h2 style={{ fontSize: 19, fontWeight: 800, margin: 0, letterSpacing: "-.01em" }}>{title}</h2>
          <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{isEnt ? "Every hospital" : <span className="ds-mono">{org ? org.code : ""}</span>}</div>
        </div>
        {!isEnt && org && <Button size="sm" icon="eye" onClick={() => a.manageOrg(org || scope)}>View as director (read-only)</Button>}
      </div>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.5, marginBottom: 16, maxWidth: 720 }}>{sub}</div>

      {/* Organization picker: which hospital this page configures. */}
      {!isEnt && (
        <label style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 16, fontSize: 13, fontWeight: 600 }}>
          <span>Organization</span>
          <select aria-label="Organization" data-org-picker value={org ? org.code : ""} onChange={(e) => a.selectOrg(e.target.value)}
            style={{ height: 44, padding: "0 10px", border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 16, fontFamily: "inherit", background: "var(--card)", color: "var(--foreground)", minWidth: 220, maxWidth: "100%" }}>
            {!org && <option value="">Choose a hospital…</option>}
            {tenants.map((o) => <option key={o.code} value={o.code}>{o.name} ({o.code})</option>)}
          </select>
          <span style={{ fontWeight: 400, color: "var(--muted-foreground)" }}>{tenants.length} organization{tenants.length === 1 ? "" : "s"}</span>
        </label>
      )}

      {/* Tabs — one non-wrapping strip that scrolls sideways within the viewport. */}
      <div style={{ display: "flex", gap: 6, marginBottom: 16, borderBottom: "1px solid var(--border)", flexWrap: "nowrap", overflowX: "auto", overflowY: "hidden", WebkitOverflowScrolling: "touch", maxWidth: "100%" }}>
        {TABS.map(([id, label, icon]) => {
          const on = tab === id;
          return (
            <button key={id} type="button" onClick={() => setTab(id)} aria-pressed={on}
              style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "9px 14px", minHeight: mobile ? 44 : undefined, flex: "none", whiteSpace: "nowrap", border: "none", borderBottom: on ? "2px solid var(--primary)" : "2px solid transparent", background: "transparent", cursor: "pointer", fontSize: 13.5, fontWeight: 600, color: on ? "var(--primary-ink)" : "var(--muted-foreground)", fontFamily: "var(--font-sans)" }}>
              <Icon name={icon} size={15} />{label}
            </button>
          );
        })}
      </div>

      {tab === "rules" && !isEnt && (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>Assignment &amp; routing</div>
          {!rules && <div style={{ padding: "14px 16px", borderTop: "1px solid var(--border)", fontSize: 13, color: "var(--muted-foreground)" }}>{cfg && cfg.readError ? "Couldn't read this hospital's settings from the server." : "Loading this hospital's settings…"}</div>}
          {rules && <div data-rules-read={fresh ? "fresh" : cfg.readError ? "error" : "checking"} style={{ display: "flex", alignItems: "flex-start", gap: 8, flexWrap: "wrap", padding: "10px 16px", borderTop: "1px solid var(--border)", fontSize: 12, color: cfg.readError && !fresh ? "var(--status-rejected)" : "var(--muted-foreground)", lineHeight: 1.45 }}>
            <span style={{ flex: "1 1 200px", minWidth: 0 }}>{readLine}</span>
            {a.loadOrgRules && <Button size="sm" variant="outline" icon="refresh-cw" onClick={() => a.loadOrgRules(scope, { fresh: true })}>Refresh</Button>}
          </div>}
          {rules && <React.Fragment>
            <RuleRow icon="rotate-cw" title="Auto-reassign on decline" desc="When a hospitalist declines, the request goes straight to the next provider in rotation instead of waiting for a manual reassignment."
              control={<OCToggle label="Auto-reassign on decline" on={!!rules.autoReassign} disabled={!fresh} onChange={(v) => setRule("autoReassign", v)} />} />
            <RuleRow icon="timer" title="Assignment timeout" desc="How long a pending assignment waits before it expires and is re-paged to the next provider (1–120 minutes)."
              control={<OCNumber label="Assignment timeout in minutes" value={rules.timeout} min={1} max={120} disabled={!fresh} onChange={(v) => setRule("timeout", v)} suffix="min" />} />
            <RuleRow icon="git-branch" title="Rotation mode" desc="How the next hospitalist is chosen for round-robin routing. Lowest census also counts requests still waiting on a provider, so a burst of admissions spreads out."
              control={
                <select aria-label="Rotation mode" value={rules.rotationMode} disabled={!fresh} onChange={(e) => setRule("rotationMode", e.target.value)}
                  style={{ height: 44, padding: "0 10px", border: "1px solid var(--input)", borderRadius: "var(--radius-md)", fontSize: 16, fontFamily: "inherit", background: "var(--card)", cursor: fresh ? "pointer" : "default", opacity: fresh ? 1 : .5, maxWidth: "100%" }}>
                  <option value="lowest_census">Lowest census first</option>
                  <option value="sequential">Sequential order</option>
                </select>
              } />
            <div style={{ padding: "12px 16px", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)", borderTop: "1px solid var(--border)" }}>Data retention</div>
            <RuleRow icon="trash-2" title="Auto-clean old patients"
              desc={"Every hour, DocTurn removes requests nobody accepted once they are older than this many hours, and discharged patients this many hours after discharge — with their requests, consults, hand-off notes and care-team messages. It never removes a patient who is still admitted, still waiting for an answer, or has a consult still open. 0 keeps everyone indefinitely. Empty uses the platform's " + AUTOCLEAN_PLATFORM_DEFAULT_H + " hours."}
              note={rules.autoCleanHours == null ? "Not set — the platform's " + AUTOCLEAN_PLATFORM_DEFAULT_H + " hours apply." : rules.autoCleanHours === 0 ? "0 — patients are kept indefinitely." : null}
              control={<OCNumber label="Auto-clean after hours" value={rules.autoCleanHours} placeholder={String(AUTOCLEAN_PLATFORM_DEFAULT_H)} min={0} max={8760} disabled={!fresh} onChange={(v) => setRule("autoCleanHours", v)} suffix="hrs" />} />
          </React.Fragment>}
        </Card>
      )}

      {tab === "security" && isEnt && (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>Sessions</div>
          <RuleRow icon="log-out" title="Sign out all"
            desc="Ends every other session on every hospital now: open browsers and phones must sign in again (other server instances follow within seconds). Your own session stays open. Recorded in the audit trail."
            control={<Button size="sm" variant="outline" icon="power" onClick={signOutAll}>{signingOut ? "Signing out…" : "Sign out all"}</Button>} />
        </Card>
      )}

      {/* DocTurn's support contact, shown on every hospital's Help (finding 126; webapp/DirectorSetup.jsx). */}
      {tab === "security" && isEnt && typeof SupportContactCard === "function" && <SupportContactCard />}
      {tab === "integrations" && isEnt && typeof IntegrationsOverview === "function" && <IntegrationsOverview />}
      {tab === "integrations" && !isEnt && typeof IntegrationsPanel === "function" && (
        org && org.id != null
          ? <IntegrationsPanel orgId={org.id} />
          : <Card style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Pick a hospital first.</Card>
      )}

      {tab === "security" && !isEnt && typeof OrgSecurityPanel === "function" && <OrgSecurityPanel org={org} />}
      {tab === "modules" && isEnt && typeof PlatformModulesPanel === "function" && <PlatformModulesPanel />}
      {tab === "broadcast" && isEnt && typeof PlatformBroadcastPanel === "function" && <PlatformBroadcastPanel />}

      {tab === "compliance" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", lineHeight: 1.45 }}>
            {isEnt
              ? "Operator actions filed in DocTurn's own trail: lists across hospitals, sign-ins, sign-out-all, hospital deletions, platform notices. An action on one hospital is filed in that hospital's own trail (Hospital settings → Compliance)."
              : "Everything recorded for this hospital, including every DocTurn read and change."}
          </div>
          {typeof OperatorAuditPanel === "function" && (isEnt
            ? (st.platformOrg ? <OperatorAuditPanel org={st.platformOrg} own /> : <Card style={{ padding: 18, fontSize: 13, color: "var(--muted-foreground)" }}>Loading…</Card>)
            : <OperatorAuditPanel org={org} />)}
        </div>
      )}
    </PageWrap>
  );
}

Object.assign(window, { OrgConfig });
