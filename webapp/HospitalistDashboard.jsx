/* DocTurn web-app UI kit — Hospitalist dashboard.
   Focused on incoming assignment requests for the current shift (resets 7am),
   with a slim round-robin position indicator. Full history lives in its own tab. */

function ExpiryBadge({ expiresAt }) {
  useClock();
  // Not connected: the offer cannot be answered and its clock cannot be
  // trusted — say so instead of counting down (finding 93).
  if (window.DT && window.DT.connectionDown && window.DT.connectionDown()) {
    return (
      <span data-expiry-paused style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "2px 9px", borderRadius: "var(--radius-full)", fontSize: 12, fontWeight: 600, lineHeight: 1.6, background: "var(--secondary)", color: "var(--muted-foreground)" }}>
        <Icon name="wifi-off" size={11} />Not connected
      </span>
    );
  }
  // Server time, not the device clock (finding 142).
  const remain = expiresAt - (window.DT && window.DT.now ? window.DT.now() : Date.now());
  const urgent = remain <= 60000;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "2px 9px", borderRadius: "var(--radius-full)", fontSize: 12, fontWeight: 600, lineHeight: 1.6, fontVariantNumeric: "tabular-nums",
      background: urgent ? "var(--status-rejected-bg)" : "var(--status-pending-bg)", color: urgent ? "var(--status-rejected)" : "var(--status-pending)" }}>
      <Icon name={urgent ? "alarm-clock" : "clock"} size={11} />Expires in {dtFmt.mmss(remain)}
    </span>
  );
}

// Start of the current 7a–7p shift day: 7am today, or 7am yesterday if before 7am.
function shiftStart() {
  const d = new Date();
  const s = new Date(d); s.setHours(7, 0, 0, 0);
  return d.getTime() >= s.getTime() ? s.getTime() : s.getTime() - 86400000;
}
function hhmm(at) { return (window.dtFmt && window.dtFmt.hhmm) ? window.dtFmt.hhmm(at) : new Date(at).toTimeString().slice(0, 5); }
// "Dr. Jordan Chen" -> "Chen"; "Jordan Wu, PA-C" -> "Wu"
function shortName(name) { return String(name || "").split(",")[0].replace(/^Dr\.\s*/i, "").trim().split(/\s+/).slice(-1)[0] || name; }

// "Message" on an accepted patient opens that patient's care-team thread on
// the server (POST /api/messaging/patient-thread — the Patient board's own
// path), and only while the org has patient-linked threads switched on
// (A.CON clinical #5). Read at render time.
function patientThreadsEnabled() {
  try { return !(window.DT && window.DT.moduleOn) || window.DT.moduleOn("messaging.patientThreads"); } catch (e) { return true; }
}

/* Patients of an off-shift colleague who named ME as covering: mine to look
   after until they are back. The server decides who covers whom (the board's
   `covering`) and records everything done here under my name. */
function CoveringPanel({ onMessagePatient }) {
  const st = useStore();
  const mobile = useIsMobile();
  const meId = st.me && st.me.id;
  const rows = (st.board || []).filter((p) => p.covering && meId != null && Number(p.covering.userId) === Number(meId));
  if (!rows.length) return null;
  const notesOn = !(window.DT && window.DT.moduleOn) || window.DT.moduleOn("shift.handoffNotes");
  return (
    <section data-covering-panel aria-label="Patients I'm covering" style={{ marginBottom: 22 }}>
      <SectionTitle action={notesOn && <Button size="sm" variant="ghost" icon="clipboard-list" onClick={() => window.DT.actions.setNav("handoff")}>Hand-off notes</Button>}>Patients I'm covering</SectionTitle>
      <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "-6px 0 10px" }}>Their doctor is off shift and named you. They stay on that doctor's census; what you do is recorded under your name.</div>
      <Card style={{ padding: 0 }}>
        {rows.map((p, i) => (
          <div key={p.id} data-covering-row={p.initials} style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "12px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
            <Avatar initials={p.initials} size={34} tint="amber" />
            <div style={{ flex: "1 1 200px", minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>Patient {p.initials} · Room {p.room}</div>
              <PatientIdentity p={p} />
              <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{p.issue ? p.issue + " · " : ""}for {p.attending.name}</div>
            </div>
            {onMessagePatient && patientThreadsEnabled() && <Button variant="ghost" size="sm" icon="message-square" style={mobile ? { height: 44 } : null} onClick={() => onMessagePatient(p.patientId)}>Message team</Button>}
            <DischargeButton p={p} style={mobile ? { height: 44 } : null} />
          </div>
        ))}
      </Card>
    </section>
  );
}

function HospitalistDashboard({ pending, onAccept, onDecline, myAdmissions = [], myProvider, providers = [], meName, rotationMode = "lowest_census", onMessagePatient, onOpenHistory, onConsult, onConsultRespond, consultServices }) {
  // Live comms KPIs (org-scoped, server-computed). Fetch once on mount.
  const a = useActions();
  const commsMetrics = useStore().commsMetrics;
  React.useEffect(() => { a.loadCommsMetrics(); }, []);
  // Phone layout: the time-limited Accept/Decline request comes FIRST (above
  // the KPI strip), pending-card actions drop to their own full-width row, and
  // each accepted row is two lines so the title column keeps its width.
  const mobile = useIsMobile();

  // Accepted during THIS shift (since 7am); resets each morning.
  const since = shiftStart();
  const shiftAdmits = (myAdmissions || []).filter((a) => a.at >= since).sort((a, b) => b.at - a.at);

  // Sort incoming requests by acuity (ESI 1 = most urgent first), then by how
  // soon each expires — so when several land at once the sickest is on top.
  const sortedPending = (pending || []).slice().sort((a, b) =>
    ((a.acuity || 3) - (b.acuity || 3)) || ((a.expiresAt || 0) - (b.expiresAt || 0)));

  // Slim round-robin position among the providers who can take the next
  // round-robin patient, in the routing planner's pick order (server
  // GET /api/rotation/next via DT.rotationQueue): round-robin shift, census
  // below cap, sequential cursor. "You're next up" is only ever said to the
  // provider the next patient really goes to (A.CON-SHO-29).
  const DTx = (typeof window !== "undefined" && window.DT) || null;
  const ordered = DTx && DTx.rotationQueue
    ? DTx.rotationQueue()
    : (providers || []).filter((p) => p.working && p.inRotation && p.census < p.cap).sort((a, b) => (rotationMode === "sequential" ? 0 : a.census - b.census));
  const myPos = ordered.findIndex((p) => meName && p.name === meName);
  const rrLabel = myProvider && myProvider.consultant ? "Consultant — you answer consults and are never sent admissions"
    : myPos === 0 ? "You're next up"
    : myPos > 0 ? "#" + (myPos + 1) + " of " + ordered.length + " · " + myPos + " ahead of you"
    : "Not eligible for the next round-robin patient";

  // "Current census" is the SERVER's census for my rotation profile
  // (GET /api/hospitalists) — the number round-robin and the director see —
  // not a count of this shift's accepts (A.CON clinical #6).
  const censusVal = myProvider ? myProvider.census + " / " + myProvider.cap : "—";
  const censusSub = myProvider ? (myProvider.cap - myProvider.census > 0 ? (myProvider.cap - myProvider.census) + " under your cap" : "at your cap") : "no rotation profile";

  // Live-metric catalog the "+ New stat" builder offers on this dashboard.
  const cm = commsMetrics || {};
  const statMetrics = [
    { key: "pending", label: "Pending requests", value: pending.length },
    { key: "accepted", label: "Accepted this shift", value: shiftAdmits.length },
    { key: "census", label: "Current census", value: censusVal },
    { key: "rotation_size", label: "In rotation", value: ordered.length },
    { key: "my_position", label: "My rotation position", value: myPos >= 0 ? "#" + (myPos + 1) : "—" },
    { key: "messages_7d", label: "Messages (7 days)", value: cm.messages7d != null ? cm.messages7d : "—" },
    { key: "stat_ack", label: "STAT ack (avg)", value: fmtCommsDur(cm.statAckAvgSec) },
    { key: "consult_response", label: "Consult response (avg)", value: fmtCommsDur(cm.consultResponseAvgSec) },
  ];

  const statsNode = (
      <CustomizableStats statKey="hospitalist:stats" metrics={statMetrics} stats={[
        { id: "pending", label: "Pending requests", value: pending.length, icon: "inbox", tint: "amber" },
        { id: "accepted", label: "Accepted this shift", value: shiftAdmits.length, icon: "check-circle-2", tint: "emerald" },
        { id: "census", label: "Current census", value: censusVal, icon: "users", tint: "blue", sub: censusSub },
        ...commsStatTiles(commsMetrics),
      ]} />
  );

  const roundRobinNode = (
      /* Compact round-robin strip — small colored circles in order (next + you highlighted) */
      ordered.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 7 }}>
            <Icon name="route" size={13} color="var(--muted-foreground)" />
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".03em", textTransform: "uppercase", color: "var(--muted-foreground)" }}>Round-robin</span>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: myPos === 0 ? "var(--status-accepted)" : "var(--muted-foreground)" }}>· {rrLabel}</span>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 9, maxHeight: 116, overflow: "hidden" }}>
            {ordered.map((p, i) => {
              const isNext = i === 0;
              const isMe = meName && p.name === meName;
              const ring = isNext ? "var(--status-accepted)" : (isMe ? "var(--primary)" : "transparent");
              return (
                <div key={p.id} title={p.name + " · census " + p.census + "/" + p.cap} style={{ width: 48, display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}>
                  <div style={{ position: "relative", padding: 2 }}>
                    <span style={{ position: "absolute", inset: 0, borderRadius: 99, border: "2px solid " + ring }} />
                    <Avatar initials={p.avatar} size={30} tint={isMe ? "blue" : (isNext ? "emerald" : "slate")} />
                    <span style={{ position: "absolute", top: -3, left: -3, width: 15, height: 15, borderRadius: 99, background: isNext ? "var(--status-accepted)" : "var(--secondary)", color: isNext ? "var(--on-status)" : "var(--muted-foreground)", fontSize: 9, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", border: "1.5px solid var(--card)" }}>{i + 1}</span>
                  </div>
                  <span style={{ fontSize: 10.5, fontWeight: 600, color: isMe ? "var(--primary-ink)" : "var(--foreground)", maxWidth: 48, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{isMe ? "You" : shortName(p.name)}</span>
                </div>
              );
            })}
          </div>
        </div>
      )
  );

  const pendingNode = (
    <React.Fragment>
      <SectionTitle action={<Badge status="pending">{pending.length} awaiting</Badge>}>Incoming assignment requests</SectionTitle>
      {pending.length > 1 && (
        <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "-6px 0 10px", display: "flex", alignItems: "center", gap: 6 }}>
          <Icon name="arrow-down-narrow-wide" size={13} /> Sorted by triage acuity — most urgent first
        </div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 28 }}>
        {pending.length === 0 && (
          <Card style={{ padding: 36, textAlign: "center" }}>
            <Icon name="inbox" size={26} color="var(--muted-foreground)" />
            <div style={{ fontSize: 14, fontWeight: 600, marginTop: 8 }}>No pending assignments</div>
            <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 2 }}>You're all caught up.</div>
          </Card>
        )}
        {sortedPending.map((p) => {
          // A request routed to a care-team owner this user is On call for
          // (the server lists it here and lets them accept it for the owner;
          // only the owner can decline it).
          const obo = p.onBehalfOf;
          const actions = (
            <div style={{ display: "flex", gap: 8, flex: "none", marginTop: mobile ? 12 : 0 }}>
              {!obo && <Button variant="outline" size="sm" icon="x" onClick={() => onDecline(p.id)} style={mobile ? { flex: 1, height: 44 } : null}>Decline</Button>}
              <Button size="sm" icon="check" onClick={() => onAccept(p.id)} style={mobile ? { flex: 1, height: 44 } : null}>{obo ? "Accept for " + String(obo.name).split(",")[0] : "Accept"}</Button>
            </div>
          );
          return (
          <Card key={p.id} style={{ padding: 16 }}>
            <div data-pending-id={p.id} data-pending-for={obo ? obo.userId : undefined}>
            {obo && (
              <div data-pending-obo style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "var(--primary-ink)", fontWeight: 600, marginBottom: 8, lineHeight: 1.4 }}>
                <Icon name="link-2" size={13} style={{ marginTop: 1, flex: "none" }} />
                <span>For {obo.name} — you're on call in their care team. Accepting puts the patient on {String(obo.name).split(",")[0]}'s census; only they can decline.</span>
              </div>
            )}
            <div style={{ display: "flex", alignItems: "flex-start", gap: 14 }}>
              <Avatar initials={p.initials} size={42} tint="amber" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 15, fontWeight: 700, whiteSpace: "nowrap" }}>Patient {p.initials}</span>
                  {p.acuity ? <AcuityChip level={p.acuity} /> : null}
                  <span style={{ fontSize: 12.5, color: "var(--muted-foreground)", whiteSpace: "nowrap" }}>· Room {p.room}</span>
                  <BedReadyChip p={p} />
                  {p.expiresAt ? <ExpiryBadge expiresAt={p.expiresAt} /> : <Badge status="pending">Pending</Badge>}
                </div>
                <PatientIdentity p={p} />
                <div style={{ fontSize: 13.5, color: "var(--foreground)", marginTop: 4 }}>{p.complaint}</div>
                <div style={{ display: "flex", gap: 14, marginTop: 8, fontSize: 12.5, color: "var(--muted-foreground)", flexWrap: "wrap" }}>
                  <span style={{ display: "flex", gap: 5, alignItems: "center" }}><Icon name="ambulance" size={13} />from {p.from}</span>
                  <span style={{ display: "flex", gap: 5, alignItems: "center" }}><Icon name="stethoscope" size={13} />{p.specialty}</span>
                  <span style={{ display: "flex", gap: 5, alignItems: "center" }}><Icon name="route" size={13} />{p.via}</span>
                </div>
              </div>
              {/* Desktop: actions sit inline at the right. Phone: a full-width
                  row under the text so the text column is not squeezed to ~60px. */}
              {!mobile && actions}
            </div>
            {mobile && actions}
            </div>
          </Card>
          );
        })}
      </div>
    </React.Fragment>
  );

  const acceptedNode = (
    <React.Fragment>
      <SectionTitle action={onOpenHistory && <Button size="sm" variant="ghost" icon="history" onClick={onOpenHistory}>3-day history</Button>}>
        Accepted this shift
      </SectionTitle>
      <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "-6px 0 10px", display: "flex", alignItems: "center", gap: 6 }}>
        <Icon name="clock" size={13} /> Shift list (7am–7pm) · resets at 7am · older admissions move to the history tab
      </div>
      <Card style={{ padding: 0, overflow: "visible" }}>
        {shiftAdmits.length === 0 && <div style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>Nothing accepted yet this shift.</div>}
        {shiftAdmits.map((p, i) => {
          const consultAdd = onConsult && p.patientId != null && <ConsultAdd services={consultServices} onPick={(spec, d) => onConsult(p.patientId, spec, d)} />;
          const time = <span style={{ fontSize: 12, color: "var(--muted-foreground)", whiteSpace: "nowrap" }}>{hhmm(p.at)}</span>;
          const message = onMessagePatient && p.patientId != null && patientThreadsEnabled()
            ? <Button variant="ghost" size="sm" icon="message-square" style={mobile ? { height: 44, marginLeft: "auto" } : null} onClick={() => onMessagePatient(p.patientId)}>Message team</Button>
            : null;
          return (
          <div key={p.id} style={{ padding: "12px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <Avatar initials={p.initials} size={34} tint="blue" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 600, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>Patient {p.initials} · Room {p.room} <BedReadyChip p={p} /></div>
                <PatientIdentity p={p} />
                {p.onBehalfOf && <div data-accepted-obo style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 600 }}>Accepted for {p.onBehalfOf.name} · on their census</div>}
                <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span>{p.complaint}</span>
                  {(!p.consultDetails || !p.consultDetails.length) && (p.consultants || []).map((c) => <SpecialtyTag key={c} name={c} size="sm" />)}
                </div>
              </div>
              {/* Desktop: controls inline. Phone: second line under the text
                  (the chip + time + Message otherwise leave the title 13px wide). */}
              {!mobile && consultAdd}
              {!mobile && time}
              {!mobile && message}
              {!mobile && <DischargeButton p={p} />}
            </div>
            {mobile && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8, marginLeft: 48 }}>
                {consultAdd}
                {time}
                {message}
                <DischargeButton p={p} style={{ height: 44 }} />
              </div>
            )}
            {p.consultDetails && p.consultDetails.length ? <div style={{ marginTop: 8, marginLeft: 48, maxWidth: 420 }}><ConsultRoster details={p.consultDetails} onRespond={onConsultRespond} onRemove={window.DT && window.DT.actions.removeConsult} /></div> : null}
          </div>
          );
        })}
      </Card>
      <RecentlyDischarged style={{ marginTop: 18 }} />
    </React.Fragment>
  );

  // Desktop: KPI strip → round-robin → requests → accepted. Phone: the
  // expiring Accept/Decline request is the first thing on Home.
  return (
    <PageWrap>
      {mobile ? pendingNode : statsNode}
      {mobile ? statsNode : roundRobinNode}
      {mobile ? roundRobinNode : pendingNode}
      <CoveringPanel onMessagePatient={onMessagePatient} />
      {acceptedNode}
    </PageWrap>
  );
}

Object.assign(window, { HospitalistDashboard, patientThreadsEnabled });
