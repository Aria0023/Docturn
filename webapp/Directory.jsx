/* DocTurn web-app UI kit — provider directory (compact single-row list) */

// Role contacts (PerfectServe parity #1): every on-call ROLE the server
// resolves right now (GET /api/messaging/role-contacts — the same single
// resolution path the role picker and forward use), with everyone reachable on
// it, their live presence (GET /api/presence + USER_PRESENCE_CHANGED; unknown
// when there is no realtime hub, never "offline") and ONE Message button that
// opens the role's target through startRoleConversation — the DND-aware
// current holder, as the role picker does. A role nobody reachable holds is
// not listed, and an org with no schedule data shows no section at all.
// The admissions round-robin entry is labelled as such: messaging it only
// opens a thread with the next-up hospitalist; it routes nothing.
const ROLE_KIND_ICON = { schedule: "calendar-clock", consult_service: "stethoscope", next_hospitalist: "repeat" };
function presenceOf(presence, userId) {
  if (!presence || !presence.live) return null;
  return presence.online && presence.online[userId] ? "online" : "offline";
}
function RoleContactRow({ rc, first, presence, mobile, onMessage, star }) {
  return (
    <div data-role-contact={rc.role} style={{ display: "flex", alignItems: "center", gap: 13, padding: "11px 16px", borderTop: first ? "none" : "1px solid var(--border)" }}>
      <span style={{ width: 34, height: 34, borderRadius: "var(--radius-md)", background: "var(--primary-tint)", color: "var(--primary-ink)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
        <Icon name={ROLE_KIND_ICON[rc.kind] || "users"} size={17} />
      </span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span data-role-label style={{ fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{rc.label}</span>
          {rc.roundRobin && <Badge variant="secondary">Round-robin</Badge>}
        </div>
        {(rc.holders || []).map((h) => {
          const p = presenceOf(presence, h.userId);
          return (
            <div key={h.userId} data-role-holder={h.userId} data-presence={p || "unknown"} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 3, minWidth: 0 }}>
              {p ? <span title={p === "online" ? "Online now" : "Not connected"} style={{ display: "flex" }}><StatusDot status={p} /></span> : null}
              <span style={{ overflowWrap: "anywhere" }}>{h.name}{h.covering ? " · DND, covering: " + h.covering.name : ""}</span>
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", flexDirection: mobile ? "column" : "row", gap: 6, flex: "none" }}>
        {star}
        <Button size={mobile ? "icon" : "sm"} variant="outline" icon="message-square" title={"Message " + rc.label} aria-label={"Message " + rc.label} style={mobile ? { width: 44, height: 44 } : null} onClick={() => onMessage(rc)}>{mobile ? null : "Message"}</Button>
      </div>
    </div>
  );
}
function RoleContacts({ renderStar }) {
  const st = useStore();
  const a = useActions();
  const mobile = useIsMobile();
  const on = !window.DT || !window.DT.moduleOn || window.DT.moduleOn("routing.roleMessaging");
  React.useEffect(() => { if (on && a.listRoleContacts) a.listRoleContacts(); }, [on]);
  const list = on ? (st.roleContacts || []) : [];
  if (!list.length) return null;
  const openRole = (rc) => { if (!a.startRoleConversation || !rc.target) return; Promise.resolve(a.startRoleConversation(rc.target)).then(() => a.setNav && a.setNav("messages")); };
  return (
    <div data-role-contacts style={{ marginBottom: 18 }}>
      <SectionTitle>Role contacts</SectionTitle>
      <Card style={{ padding: 0, overflow: "hidden" }}>
        {list.map((rc, i) => <RoleContactRow key={rc.role} rc={rc} first={i === 0} presence={st.presence} mobile={mobile} onMessage={openRole} star={renderStar ? renderStar(rc) : null} />)}
      </Card>
    </div>
  );
}

// Favorites + recently contacted (PerfectServe parity #2, module
// directory.favorites). The star is a server write (POST / DELETE
// /api/directory/favorites) and shows the STORED state: the list is re-read
// after every toggle, and a refusal says why. Recently contacted is the
// server's, derived from my own direct conversations (people + time only).
function favoritesOn() { return !window.DT || !window.DT.moduleOn || window.DT.moduleOn("directory.favorites"); }
function StarToggle({ kind, id, label, mobile }) {
  const st = useStore();
  const a = useActions();
  const [busy, setBusy] = React.useState(false);
  if (!favoritesOn() || !a.toggleFavorite || id == null) return null;
  const key = String(id);
  const starred = (st.favorites || []).some((f) => f.targetKind === kind && f.targetId === key);
  const what = (starred ? "Remove " : "Add ") + label + (starred ? " from favorites" : " to favorites");
  const size = mobile ? 44 : 36;
  return (
    <button type="button" data-favorite={kind + ":" + key} aria-pressed={starred} aria-label={what} title={what} disabled={busy}
      onClick={() => { setBusy(true); Promise.resolve(a.toggleFavorite(kind, key)).then(() => setBusy(false), () => setBusy(false)); }}
      style={{ width: size, height: size, minWidth: size, flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", cursor: busy ? "default" : "pointer", fontSize: 20, lineHeight: 1, color: starred ? "var(--status-pending-fg, var(--status-pending))" : "var(--muted-foreground)", opacity: busy ? 0.6 : 1, padding: 0 }}>
      <span aria-hidden="true">{starred ? "\u2605" : "\u2606"}</span>
    </button>
  );
}
const DIR_ROLE_LABEL = { hospitalist: "Hospitalist", consultant: "Consultant", er_doctor: "ER physician", er_director: "ER director", director: "Director", staff: "Staff", developer: "Developer" };
function PersonRow({ person, first, presence, mobile, onMessage, sub }) {
  const p = presenceOf(presence, person.userId);
  const initials = (window.dtFmt && window.dtFmt.initialsOf) ? window.dtFmt.initialsOf(person.displayName) : "";
  return (
    <div data-person-row={person.userId} style={{ display: "flex", alignItems: "center", gap: 13, padding: "10px 16px", borderTop: first ? "none" : "1px solid var(--border)" }}>
      <div style={{ position: "relative", flex: "none" }}>
        <Avatar initials={initials} size={34} tint={p === "online" ? "emerald" : "slate"} />
        {p && <span data-presence={p} title={p === "online" ? "Online now" : "Not connected"} style={{ position: "absolute", bottom: -1, right: -1, display: "flex", border: "2px solid var(--card)", borderRadius: 99 }}><StatusDot status={p} /></span>}
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{person.displayName}</div>
        <div style={{ fontSize: 12, color: "var(--muted-foreground)", overflowWrap: "anywhere" }}>{[person.credential, DIR_ROLE_LABEL[person.role] || person.role].filter(Boolean).join(" · ")}{sub ? " · " + sub : ""}</div>
      </div>
      <div style={{ display: "flex", flexDirection: mobile ? "column" : "row", gap: 6, flex: "none" }}>
        <StarToggle kind="user" id={person.userId} label={person.displayName} mobile={mobile} />
        <Button size="icon" variant="outline" icon="message-square" title={"Message " + person.displayName} aria-label={"Message " + person.displayName} style={mobile ? { width: 44, height: 44 } : null} onClick={() => onMessage && onMessage({ userId: person.userId, name: person.displayName })} />
      </div>
    </div>
  );
}
function sinceLabel(at) {
  const t = new Date(at).getTime();
  if (!t) return "";
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago";
}
function FavoritesAndRecents({ onMessage }) {
  const st = useStore();
  const a = useActions();
  const mobile = useIsMobile();
  const on = favoritesOn();
  React.useEffect(() => { if (on && a.loadDirectoryLists) a.loadDirectoryLists(); }, [on]);
  if (!on) return null;
  const openRole = (rc) => { if (!a.startRoleConversation || !rc.target) return; Promise.resolve(a.startRoleConversation(rc.target)).then(() => a.setNav && a.setNav("messages")); };
  // A favorite whose person left / was deactivated, or whose role nobody
  // reachable holds now, is kept on the server but not drawn.
  const favs = (st.favorites || []).filter((f) => (f.targetKind === "user" ? f.user && f.user.active : !!f.role));
  const recents = (st.recents || []).filter((r) => r.active);
  return (
    <React.Fragment>
      {favs.length > 0 && (
        <div data-favorites style={{ marginBottom: 18 }}>
          <SectionTitle>Favorites</SectionTitle>
          <Card style={{ padding: 0, overflow: "hidden" }}>
            {favs.map((f, i) => f.targetKind === "user"
              ? <PersonRow key={"u" + f.targetId} person={f.user} first={i === 0} presence={st.presence} mobile={mobile} onMessage={onMessage} />
              : <RoleContactRow key={"r" + f.targetId} rc={f.role} first={i === 0} presence={st.presence} mobile={mobile} onMessage={openRole} star={<StarToggle kind="role" id={f.role.role} label={f.role.label} mobile={mobile} />} />)}
          </Card>
        </div>
      )}
      {recents.length > 0 && (
        <div data-recents style={{ marginBottom: 18 }}>
          <SectionTitle>Recently contacted</SectionTitle>
          <Card style={{ padding: 0, overflow: "hidden" }}>
            {recents.map((r, i) => <PersonRow key={r.userId} person={r} first={i === 0} presence={st.presence} mobile={mobile} onMessage={onMessage} sub={sinceLabel(r.lastMessageAt)} />)}
          </Card>
        </div>
      )}
    </React.Fragment>
  );
}

// Presence dot pinned to the avatar's bottom-right rim. display:flex (not an
// inline line box) is what makes the 9px dot actually sit at bottom:-1/right:-1
// instead of ~10px high inside a 23px text line.
function PresenceAvatar({ initials, size, working }) {
  return (
    <div style={{ position: "relative", flex: "none" }}>
      <Avatar initials={initials} size={size} tint={working ? "emerald" : "slate"} />
      <span style={{ position: "absolute", bottom: -1, right: -1, display: "flex", border: "2px solid var(--card)", borderRadius: 99 }}><StatusDot status={working ? "online" : "offline"} pulse={working} /></span>
    </div>
  );
}

function Directory({ providers, onMessage }) {
  const [q, setQ] = React.useState("");
  // Phone rows: name / specialty / (On shift · census) stacked so the name is
  // not clipped to ~12 characters and the pill never wraps to two lines.
  const mobile = useIsMobile();
  const list = providers.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()) || p.specialty.toLowerCase().includes(q.toLowerCase()));
  const search = <Field icon="search" placeholder="Search name or specialty…" value={q} onChange={setQ} />;
  return (
    <PageWrap>
      <FavoritesAndRecents onMessage={onMessage} />
      <RoleContacts renderStar={(rc) => <StarToggle kind="role" id={rc.role} label={rc.label} mobile={mobile} />} />
      <SectionTitle action={!mobile && <div style={{ width: 240 }}>{search}</div>}>
        Provider directory
      </SectionTitle>
      {mobile && <div style={{ marginBottom: 12 }}>{search}</div>}
      <Card style={{ padding: 0, overflow: "hidden" }}>
        {list.map((p, i) => {
          const pill = <span style={{ flex: "none", display: "inline-flex", whiteSpace: "nowrap" }}><Badge status={p.working ? "online" : "offline"}>{p.working ? "On shift" : "Off shift"}</Badge></span>;
          const census = (
            <span style={{ fontSize: 12.5, color: "var(--muted-foreground)", fontVariantNumeric: "tabular-nums", display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}>
              <Icon name="users" size={13} /> {p.census}/{p.cap}
            </span>
          );
          const message = <Button size="icon" variant="outline" icon="message-square" title={"Message " + p.name} style={mobile ? { width: 44, height: 44 } : null} onClick={() => onMessage && onMessage({ userId: p.userId, name: p.name, role: p.specialty, specialty: p.specialty, avatar: p.avatar, working: p.working, tint: p.working ? "emerald" : "slate" })} />;
          return (
          <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 13, padding: "10px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
            <PresenceAvatar initials={p.avatar} size={34} working={p.working} />
            <div style={mobile ? { minWidth: 0, flex: 1 } : { minWidth: 0, width: 220 }}>
              <div style={{ fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
              <div style={{ fontSize: 12, color: "var(--muted-foreground)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.specialty}</div>
              {mobile && <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, flexWrap: "wrap" }}>{pill}{census}</div>}
            </div>
            {!mobile && pill}
            {!mobile && census}
            <div style={{ marginLeft: "auto", display: "flex", flexDirection: mobile ? "column" : "row", gap: 6, flex: "none" }}>
              <StarToggle kind="user" id={p.userId} label={p.name} mobile={mobile} />
              {message}
            </div>
          </div>
          );
        })}
        {list.length === 0 && <div style={{ textAlign: "center", padding: 40, color: "var(--muted-foreground)", fontSize: 13 }}>No providers match "{q}".</div>}
      </Card>
      {/* Everyone else in the organization — all roles (Messaging.jsx). */}
      {window.OrgPeopleDirectory ? <window.OrgPeopleDirectory q={q} onMessage={onMessage} /> : null}
    </PageWrap>
  );
}

// Directory + Access & people, combined. For directors/ER directors the
// Directory tab carries People, Consult services and Roles as sub-tabs so
// there's a single place for "everyone in the org". People and Roles are the
// server's (GET /api/accounts; fixed roles); Consult services is hidden while
// the routing.consults module is off for the org (its API answers 404 then).
function DirectoryHub({ providers, onMessage, domainRoles, approvals, approvalsWaiting }) {
  const [tab, setTab] = React.useState("directory");
  const mobile = useIsMobile();
  const consultOn = !window.DT || !window.DT.moduleOn || window.DT.moduleOn("routing.consults");
  const tabs = [["directory", "Directory", "contact"], ["people", "People", "users-round"]]
    .concat(approvals ? [["approvals", "Approvals" + (approvalsWaiting ? " (" + approvalsWaiting + ")" : ""), "user-check"]] : [])
    .concat(consultOn ? [["consult", "Consult services", "stethoscope"]] : [])
    .concat([["roles", "Roles", "shield-half"]]);
  const shown = tab === "consult" && !consultOn ? "directory" : tab;
  return (
    <React.Fragment>
      {/* Same mobile padding as PageWrap; the strip scrolls sideways within the
          viewport (like SettingsTabs) instead of pushing the page 80px wider. */}
      <div style={{ padding: mobile ? "16px 14px 0" : "22px 28px 0", maxWidth: "var(--content-max, 1040px)", margin: "0 auto" }}>
        <div data-directory-tabs style={{ display: "inline-flex", gap: 4, padding: 4, background: "var(--secondary)", borderRadius: "var(--radius-md)", maxWidth: "100%", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
          {tabs.map(([id, label, icon]) => {
            const on = shown === id;
            return (
              <button key={id} type="button" data-directory-tab={id} onClick={() => setTab(id)} aria-pressed={on}
                style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "8px 16px", minHeight: mobile ? 44 : undefined, borderRadius: 6, border: "none", cursor: "pointer", fontSize: 13, fontWeight: 600, fontFamily: "var(--font-sans)", whiteSpace: "nowrap", flex: "none",
                  background: on ? "var(--card)" : "transparent", color: on ? "var(--primary-ink)" : "var(--muted-foreground)", boxShadow: on ? "var(--shadow-sm)" : "none" }}>
                <Icon name={icon} size={15} />{label}
              </button>
            );
          })}
        </div>
      </div>
      {shown === "directory"
        ? <Directory providers={providers} onMessage={onMessage} />
        : shown === "people"
          ? <PeopleManager domainRoles={domainRoles} />
          : shown === "approvals"
          ? approvals
          : shown === "consult"
            ? <ConsultServices />
            : <RoleManagement />}
    </React.Fragment>
  );
}

Object.assign(window, { Directory, DirectoryHub, RoleContacts, StarToggle });
