/* DocTurn web-app UI kit — Patient Board (hospital-wide distribution).
   Shows every distributed patient: who is responsible (attending + on-call unit),
   consultants, and the admitting source — the SERVER's board
   (GET /api/patient-board). There is no EHR census feed: patients come from
   ER intake and directors' manual admissions (A.CON clinical #16).
   A director / ER director edits it on the server (A.CON clinical #13-#15):
     • room and issue — PATCH /api/patients/:id (status is the patient's
       routing state, which the server derives, so it is shown, not edited);
     • Add admission — POST /api/patients, routed at once with
       POST /api/assignments (the chosen hospitalist, or round-robin);
     • Remove — DELETE /api/patients/:id (the patient and everything linked,
       one audited transaction).
   Every change shows once the server agrees; a refusal says why. */

function BoardWrap({ children }) {
  const isMobile = useIsMobile();
  return <div style={{ padding: isMobile ? "16px 12px 28px" : 28, maxWidth: 1220, margin: "0 auto" }}>{children}</div>;
}

function AvatarStack({ lead, unit }) {
  return (
    <div style={{ display: "flex", alignItems: "center" }}>
      <Avatar initials={lead.avatar} size={30} tint="blue" />
      {unit && unit.map((u, i) => (
        <span key={i} style={{ marginLeft: -8, border: "2px solid var(--card)", borderRadius: "99px", display: "inline-flex" }}>
          <Avatar initials={u.avatar} size={26} tint={(window.TEAM_ROLE[u.role] || {}).tint || "slate"} />
        </span>
      ))}
    </div>
  );
}

// "Message team" opens the patient-linked care-team thread — a per-org feature
// module (messaging.patientThreads). The control is hidden while the org has it
// switched off; the server still refuses a stale tap (404 module_disabled) and
// DT.actions.openPatientThread says so. Read at render time: the app re-renders
// on every store change, including the module map's refresh.
function patientThreadsOn() {
  try { return !(window.DT && window.DT.moduleOn) || window.DT.moduleOn("messaging.patientThreads"); } catch (e) { return true; }
}

// The board's status is the patient's ROUTING state as the server derives it
// (board.ts): pending = awaiting the hospitalist's accept, assigned = accepted,
// rejected / expired / cancelled = needs reassigning, waiting = not routed.
const BOARD_STATUS = {
  assigned:    { status: "accepted", label: "Admitted" },
  admitted:    { status: "accepted", label: "Admitted" },
  pending:     { status: "pending",  label: "Awaiting accept" },
  waiting:     { status: "offline",  label: "Not routed" },
  // A consult without an admission: nobody is being asked to admit them.
  consult_only: { status: "offline", label: "Consult only" },
  rejected:    { status: "declined", label: "Declined" },
  declined:    { status: "declined", label: "Declined" },
  expired:     { status: "expired",  label: "Expired" },
  cancelled:   { status: "rerouted", label: "Re-routed" },
};
const boardStatusOf = (st) => BOARD_STATUS[st] || { status: "offline", label: st ? String(st) : "Unknown" };

function BoardReassign({ providers, onPick, label }) {
  return (
    <div style={{ position: "relative", display: "inline-flex", alignItems: "center", marginTop: 2, maxWidth: "100%" }}>
      <Icon name="repeat" size={11} color="var(--primary-ink)" style={{ position: "absolute", left: 8, pointerEvents: "none" }} />
      <select aria-label={label || "Reassign to another hospitalist"} value="" onChange={(e) => { if (e.target.value) onPick(e.target.value); }}
        style={{ appearance: "none", WebkitAppearance: "none", height: 26, width: "auto", maxWidth: "min(100%, 190px)", padding: "0 22px 0 24px", borderRadius: "var(--radius-md)",
          textOverflow: "ellipsis", border: "1px solid var(--border)", background: "var(--card)", fontSize: 11.5, fontWeight: 600, color: "var(--primary-ink)", fontFamily: "var(--font-sans)", cursor: "pointer" }}>
        <option value="">{label}</option>
        {providers.map((p) => <option key={p.id} value={p.name}>{p.name}</option>)}
      </select>
      <Icon name="chevron-down" size={11} color="var(--muted-foreground)" style={{ position: "absolute", right: 7, pointerEvents: "none" }} />
    </div>
  );
}

// The hospital's own units (finding 49): the list its director keeps
// (Settings → Organization), from GET /api/org/config. DocTurn's original five
// only until the server has answered.
const DEPT_OPTS = ["MED", "ICU", "TELE", "ER", "SURG"];
function orgUnitList() {
  const st = window.DT && window.DT.getState ? window.DT.getState() : null;
  const u = st && st.orgIdentity && Array.isArray(st.orgIdentity.units) && st.orgIdentity.units.length ? st.orgIdentity.units : null;
  return u || DEPT_OPTS;
}

// A director's manual admission: a real patient on the server, routed at
// once — to the hospitalist picked here, or round-robin to the next eligible
// one — who accepts it like any ER admission. The director who adds it is the
// admitting clinician of record.
function AddAdmissionModal({ providers, onClose, onAdd }) {
  const [f, setF] = React.useState(() => ({ initials: "", room: "", dept: orgUnitList()[0], issue: "", attending: "" }));
  const [busy, setBusy] = React.useState(false);
  const set = (k, v) => setF((p) => Object.assign({}, p, { [k]: v }));
  const submit = () => {
    if (busy) return;
    if (!f.initials.trim()) { window.DT.actions.toast({ tone: "rejected", title: "Initials required", msg: "Enter the patient's initials." }); return; }
    setBusy(true);
    Promise.resolve(onAdd(f)).then((ok) => { setBusy(false); if (ok !== false) onClose(); }, () => setBusy(false));
  };
  return (
    <Modal title="Add admission" subtitle="Routed now — to the hospitalist you pick, or round-robin — and accepted like any ER admission." icon="clipboard-plus" onClose={onClose} width={520}
      children={
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <div style={{ width: 120 }}><Field label="Initials" icon="user" value={f.initials} onChange={(v) => set("initials", v.toUpperCase().slice(0, 3))} placeholder="A.B." /></div>
            <div style={{ width: 110 }}><Field label="Room" icon="door-open" value={f.room} onChange={(v) => set("room", String(v).slice(0, 40))} placeholder="318" inputProps={{ maxLength: 40 }} /></div>
            <DSelect label="Unit" icon="building" value={f.dept} onChange={(v) => set("dept", v)} options={orgUnitList().map((d) => ({ value: d, label: d }))} />
          </div>
          <Field label="Presenting issue" icon="clipboard-list" value={f.issue} onChange={(v) => set("issue", String(v).slice(0, 500))} placeholder="e.g. CHF exacerbation" inputProps={{ maxLength: 500 }} />
          <DSelect label="Send to" icon="stethoscope" value={f.attending} onChange={(v) => set("attending", v)}
            options={[{ value: "", label: "Round-robin — next eligible hospitalist" }].concat(providers.map((p) => ({ value: p.name, label: p.name })))} />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <Button variant="outline" size="sm" onClick={onClose}>Cancel</Button>
            <Button size="sm" icon="check" onClick={submit} style={busy ? { opacity: .6, pointerEvents: "none" } : null}>{busy ? "Adding…" : "Add admission"}</Button>
          </div>
        </div>
      } />
  );
}

// The board's optional sections — a layout preference saved on THIS device
// only (every section shows the server's board).
const BOARD_MODULES = [
  ["admissions",  "Admissions tile"],
  ["accepted",    "Accepted tile"],
  ["awaiting",    "Awaiting-acceptance tile"],
  ["consultants", "With-consultants tile"],
  ["census",      "Patient list"],
];

function BoardCustomize({ modules, onSetModule, onClose }) {
  return (
    <React.Fragment>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
      <div style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 41, width: "min(300px, calc(100vw - 24px))", maxWidth: "100%", background: "var(--card)", border: "1px solid var(--border)", borderRadius: "var(--radius-lg)", boxShadow: "var(--shadow-xl)", overflow: "hidden" }}>
        <div style={{ padding: "11px 14px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ fontSize: 13.5, fontWeight: 700 }}>Customize board</div>
          <div style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>Show only the sections you use — saved on this device only.</div>
        </div>
        <div style={{ padding: 6 }}>
          {BOARD_MODULES.map(([key, label]) => {
            const on = !!modules[key];
            return (
              <button key={key} onClick={() => onSetModule(key, !on)}
                style={{ display: "flex", alignItems: "center", gap: 11, width: "100%", textAlign: "left", padding: "9px 10px", border: "none", borderRadius: "var(--radius-md)", background: "transparent", cursor: "pointer", fontFamily: "var(--font-sans)" }}
                onMouseEnter={(e) => e.currentTarget.style.background = "var(--secondary)"} onMouseLeave={(e) => e.currentTarget.style.background = "transparent"}>
                <span style={{ width: 18, height: 18, flex: "none", borderRadius: 5, border: `1px solid ${on ? "var(--primary)" : "var(--border)"}`, background: on ? "var(--primary)" : "var(--card)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                  {on && <Icon name="check" size={13} color="var(--primary-foreground)" />}
                </span>
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: 13, fontWeight: 600 }}>{label}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </React.Fragment>
  );
}

// "Responsible" — attending + on-call unit, or the routing/declined state with a
// reassign control. Shared by the desktop table and the mobile card so the two
// layouts can never drift apart.
// The hospitalist director's "Cancel request" on a waiting or accepted row:
// the request ends (the hospitalist is told if they had accepted) and the
// patient waits to be sent again. It carries the state this screen showed,
// so a cancel pressed a moment after an acceptance is refused, never silent.
function BoardCancel({ p }) {
  const act = window.DT && window.DT.actions && window.DT.actions.cancelBoardRequest;
  if (!act || p.assignmentId == null) return null;
  const accepted = p.status === "assigned" || p.status === "admitted";
  return (
    <button type="button" data-board-cancel={p.id} onClick={() => { if (window.confirm(accepted ? "Cancel " + p.initials + "'s admission? " + (p.attending && p.attending.name ? p.attending.name : "The hospitalist") + " is told and the patient comes off their census." : "Cancel the request for " + p.initials + "? The patient waits to be sent again.")) act(p.id); }}
      style={{ display: "inline-flex", alignItems: "center", gap: 4, height: 26, padding: "0 8px", marginTop: 2, borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--destructive)", fontSize: 11.5, fontWeight: 600, fontFamily: "var(--font-sans)", cursor: "pointer" }}>
      <Icon name="x" size={11} />Cancel request
    </button>
  );
}

function ResponsibleCell({ p, providers, canEdit, onReassign, canMoveAccepted }) {
  // A consult without an admission: nobody is being asked to admit them.
  if (p.status === "consult_only") {
    return (
      <span data-consult-only style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, color: "var(--muted-foreground)", fontWeight: 600 }}>
        <Icon name="stethoscope" size={14} />Consult only — no admission requested
      </span>
    );
  }
  const pendingish = (p.status === "pending" || p.status === "waiting" || p.status === "rejected" || p.status === "declined" || p.status === "expired" || p.status === "cancelled" || p.status === "unrouted");
  if (pendingish) {
    const declined = p.status === "rejected" || p.status === "declined" || p.status === "expired" || p.status === "cancelled";
    const color = declined ? "var(--status-rejected)" : "var(--status-pending)";
    return canEdit && onReassign ? (
      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
        {p.held && <span data-board-held style={{ fontSize: 12, fontWeight: 700, color: "var(--status-rejected-fg)" }}>Everyone at cap — nobody asked</span>}
        {declined && !p.held && <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 700, color: color }}><Icon name="x" size={13} />Declined</span>}
        <BoardReassign providers={providers} onPick={(name) => onReassign(p.id, name)} label="Assign…" />
        {canMoveAccepted && p.status === "pending" && <BoardCancel p={p} />}
      </div>
    ) : (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, color: color, fontWeight: 600 }}>
        <Icon name={declined ? "x" : "loader"} size={14} />{p.held ? "Everyone at cap — waiting for a director" : declined ? "Declined — awaiting reassignment" : "Routing…"}
      </span>
    );
  }
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
      <AvatarStack lead={p.attending} unit={p.unit} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{p.attending.name}</div>
        {p.covering && <div data-board-covering style={{ fontSize: 12, fontWeight: 600, color: "var(--primary-ink)" }}>Off shift · {p.covering.name} covering</div>}
        {/* Moving an ACCEPTED patient onto another census is the hospitalist
            director's decision; the ER director is not offered it. */}
        {canEdit && onReassign && canMoveAccepted
          ? <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}><BoardReassign providers={providers} onPick={(name) => onReassign(p.id, name)} label="Reassign…" /><BoardCancel p={p} /></div>
          : <div style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>{p.unit && p.unit.length ? `+ ${p.unit.map((u) => u.role).join(", ")} on unit` : "Solo"}</div>}
      </div>
    </div>
  );
}

// "Consultants" — who was consulted, their accept/decline state, and (for
// editors) the add-consult control. Shared by the table and the mobile card.
function ConsultantsCell({ p, onAddConsult, onRespondConsult, canAnswerConsult, onRemoveConsult, removeAnyConsult, consultServices }) {
  return (
    <React.Fragment>
      {(p.consultDetails && p.consultDetails.length)
        ? <ConsultRoster details={p.consultDetails} onRespond={onRespondConsult} canAnswer={canAnswerConsult} onRemove={onRemoveConsult} removeAny={removeAnyConsult} />
        : ((p.consultants || []).length === 0 && !onAddConsult
          ? <span style={{ fontSize: 13, color: "var(--muted-foreground)" }}>—</span>
          : <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>{(p.consultants || []).map((c) => {
              const nm = typeof c === "string" ? c : (c.specialty || c.name || "");
              return <SpecialtyTag key={nm} name={nm} size="sm" />;
            })}</div>)}
      {onAddConsult && p.patientId != null && (
        <ConsultAdd services={consultServices} onPick={(spec, d) => onAddConsult(p.patientId, spec, d)} />
      )}
    </React.Fragment>
  );
}

// A single stacked patient card for phones — the same data and controls as one
// table row, laid out vertically so nothing needs a 1080px horizontal scroll.
function BoardPatientCard({ p, i, providers, canEdit, canMoveAccepted, onReassign, onUpdate, onRemove, onAddConsult, onRespondConsult, canAnswerConsult, onRemoveConsult, removeAnyConsult, consultServices }) {
  const bs = boardStatusOf(p.status);
  const canThread = p.patientId != null && patientThreadsOn();
  const Label = ({ children }) => (
    <div style={{ fontSize: 10.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)", marginBottom: 4 }}>{children}</div>
  );
  return (
    <div style={{ padding: "15px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
      {/* Header: patient identity + status */}
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
        <Avatar initials={p.initials} size={42} tint={p.status === "pending" ? "amber" : "slate"} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 16, fontWeight: 700, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {p.initials}
            {p.acuity ? <AcuityChip level={p.acuity} size="sm" /> : null}
            {p.synced && <Icon name="cloud" size={13} color="var(--status-accepted)" title="Synced from EHR" />}
            {p.fromEhr && <Badge variant="outline">From EHR</Badge>}
            <BedReadyChip p={p} />
            {p.escalatedAt && p.status !== "assigned" && <Badge status="rejected">Needs a hospitalist</Badge>}
          </div>
          <PatientIdentity p={p} />
          <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginTop: 2, display: "flex", alignItems: "center", gap: 3 }}>
            Rm {canEdit ? <EditableText value={p.room} onSave={(v) => onUpdate(p.id, { room: v })} maxLength={40} size={13} weight={400} color="var(--muted-foreground)" /> : p.room} · {p.dept}
          </div>
        </div>
        <div data-board-status={p.status} style={{ flex: "none" }}><Badge status={bs.status}>{bs.label}</Badge></div>
      </div>

      {/* Issue */}
      <div style={{ marginTop: 12 }}>
        <Label>Issue</Label>
        <div style={{ fontSize: 14.5, color: "var(--foreground)" }}>{canEdit ? <EditableText value={p.issue} onSave={(v) => onUpdate(p.id, { issue: v })} maxLength={500} size={14.5} weight={400} multiline /> : p.issue}</div>
      </div>

      {/* Responsible + Admitted-by side by side */}
      <div style={{ display: "flex", gap: 14, marginTop: 12, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 150px", minWidth: 0 }}>
          <Label>Responsible</Label>
          <ResponsibleCell p={p} providers={providers} canEdit={canEdit} onReassign={onReassign} canMoveAccepted={canMoveAccepted} />
        </div>
        <div style={{ flex: "1 1 130px", minWidth: 0 }}>
          <Label>Admitted by</Label>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Avatar initials={p.er.avatar} size={26} tint="slate" />
            <span style={{ fontSize: 13.5, color: "var(--foreground)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{p.er.name}</span>
          </div>
        </div>
      </div>

      {/* Consultants */}
      <div style={{ marginTop: 12 }}>
        <Label>Consultants</Label>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
          <ConsultantsCell p={p} onAddConsult={onAddConsult} onRespondConsult={onRespondConsult} canAnswerConsult={canAnswerConsult} onRemoveConsult={onRemoveConsult} removeAnyConsult={removeAnyConsult} consultServices={consultServices} />
        </div>
      </div>

      {/* Actions */}
      {(p.patientId != null || canEdit) && (
        <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
          {canThread && (
            <button onClick={() => window.DT.actions.openPatientThread(p.patientId)}
              style={{ flex: 1, height: 42, borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", gap: 7, color: "var(--primary-ink)", fontSize: 14, fontWeight: 600, fontFamily: "var(--font-sans)" }}>
              <Icon name="message-square" size={16} />Message team
            </button>
          )}
          {/* EHR deep link (module ehr.deepLinks + org template) — see OnCallBoard.jsx */}
          {p.patientId != null && window.OpenInEhrButton && <window.OpenInEhrButton patientId={p.patientId} />}
          {canEdit && <DischargeButton p={p} compact style={{ width: 46, height: 42, flex: "none" }} />}
          {canEdit && (
            <button onClick={() => { if (window.confirm("Delete patient " + p.initials + " and everything linked to them (assignments, consults, care-team thread) for everyone? This can't be undone.")) onRemove(p.id); }} title="Remove admission" aria-label={"Remove patient " + p.initials}
              style={{ width: 46, height: 42, flex: "none", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted-foreground)" }}><Icon name="trash-2" size={18} /></button>
          )}
        </div>
      )}
    </div>
  );
}

function PatientBoard({ patients, role, providers = [], modules, canCustomize, onSetModule, onReassign, onUpdate, onAdd, onRemove, onPurge, onAddConsult: addConsultProp, onRespondConsult, onRemoveConsult: removeConsultProp, consultServices }) {
  const isMobile = useIsMobile();
  // The server's consult rules (server/routes/board.ts), mirrored so no control
  // is offered that it refuses: a hospitalist director adds and removes
  // consults but does not answer one for the specialist — unless it was
  // addressed to them. Removing is the board editors' (director, ER director).
  const canAnswerConsult = undefined; // ConsultRoster: only the consultant answers
  // Cancelling: one's OWN request (ConsultRoster checks requestedByMe), or
  // any consult for a director / ER director — as the server enforces.
  const clinical = role === "director" || role === "er_director" || role === "er_doctor" || role === "hospitalist";
  const onRemoveConsult = clinical ? removeConsultProp : undefined;
  const removeAnyConsult = role === "director" || role === "er_director";
  // "+ Consult" only for the roles the server accepts a request from: a
  // nurse (staff) reads the board and changes nothing.
  const onAddConsult = clinical ? addConsultProp : undefined;
  const [query, setQuery] = React.useState("");
  const [dept, setDept] = React.useState("ALL");
  const [adding, setAdding] = React.useState(false);
  const [customizing, setCustomizing] = React.useState(false);
  const M = modules || { admissions: true, accepted: true, awaiting: true, consultants: true, census: true };
  // Filter: the hospital's units, plus any unit a patient on the board still
  // carries (renamed or removed since), so nobody drops out of view.
  const DEPTS = ["ALL"].concat(orgUnitList(), patients.map((p) => p.dept).filter((d, i, all) => d && all.indexOf(d) === i && orgUnitList().indexOf(d) < 0));
  const canEdit = (role === "director" || role === "er_director") && onUpdate;
  const canMoveAccepted = role === "director";
  const threadsOn = patientThreadsOn();

  const rows = patients.filter((p) =>
    (dept === "ALL" || p.dept === dept) &&
    (p.initials.toLowerCase().includes(query.toLowerCase()) ||
     p.issue.toLowerCase().includes(query.toLowerCase()) ||
     p.attending.name.toLowerCase().includes(query.toLowerCase()) ||
     (p.consultants || []).join(" ").toLowerCase().includes(query.toLowerCase())));

  const accepted = patients.filter((p) => p.status === "assigned" || p.status === "admitted").length;
  const awaiting = patients.filter((p) => p.status === "pending").length;
  const withConsult = patients.filter((p) => (p.consultants || []).length).length;

  // A touch screen gets 44px controls (index.html), so the icon tracks widen.
  const coarse = (() => { try { return window.matchMedia("(hover: none) and (pointer: coarse)").matches; } catch (e) { return false; } })();
  const Th = ({ children }) => (
    <span style={{ minWidth: 0, fontSize: 11.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em", color: "var(--muted-foreground)" }}>{children}</span>
  );
  // ONE column template for the header and every row, so a heading always
  // sits over its own column (the header and the rows used to carry separate
  // flex weights and drifted apart). Consultants gets the most room: it holds
  // a name AND two buttons. The actions track is sized for its two icon
  // buttons whether or not a row has them, so Status lines up down the table.
  // Care-team thread, open-in-EHR, remove — a slot only for the ones this
  // organization and role actually have, so the space goes to the columns.
  const ehrOn = !!(window.DT && DT.moduleOn && DT.moduleOn("ehr.deepLinks"));
  const actionSlots = Math.max(1, (threadsOn ? 1 : 0) + (ehrOn ? 1 : 0) + (canEdit ? 1 : 0));
  const actionSize = coarse ? 44 : 32;
  const boardCols = "minmax(164px, 1.1fr) minmax(110px, 1.5fr) minmax(140px, 1fr) minmax(290px, 2fr) minmax(130px, 1fr) "
    + (actionSlots * actionSize + (actionSlots - 1) * 6) + "px 132px";
  const boardRow = { display: "grid", gridTemplateColumns: boardCols, alignItems: "center", columnGap: 12 };

  const tiles = [
    // A consult-only patient is on the board but is not an admission.
    ["admissions",  "Admissions", patients.filter((p) => p.status !== "consult_only").length, "layout-list", "blue"],
    ["accepted",    "Accepted", accepted, "check-circle-2", "emerald"],
    ["awaiting",    "Awaiting acceptance", awaiting, "clock", "amber"],
    ["consultants", "With consultants", withConsult, "users-round", "slate"],
  ].filter((t) => M[t[0]]);

  return (
    <BoardWrap>
      {(canCustomize || onPurge) && (
        /* wraps at 375px: Clear 24h+ / Clear all / Customize board total ~378px */
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginBottom: 12, position: "relative", flexWrap: "wrap" }}>
          {onPurge && <Button size="sm" variant="outline" icon="clock" onClick={() => onPurge(24)}>Clear 24h+</Button>}
          {onPurge && <Button size="sm" variant="outline" icon="trash-2" onClick={() => { if (window.confirm("Delete ALL patients on the board? This can't be undone.")) onPurge(0); }}>Clear all</Button>}
          {canCustomize && <Button size="sm" variant="outline" icon="sliders-horizontal" onClick={() => setCustomizing((v) => !v)}>Customize board</Button>}
          {customizing && <BoardCustomize modules={M} onSetModule={onSetModule} onClose={() => setCustomizing(false)} />}
        </div>
      )}


      {tiles.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: isMobile ? 10 : 14, marginBottom: isMobile ? 16 : 22 }}>
          {tiles.map(([key, label, value, icon, tint]) => (
            // On phones each tile takes ~half the row (2-up) so the patient list
            // isn't pushed far down; on desktop they sit in one flex row.
            isMobile
              ? <div key={key} style={{ flex: "1 1 calc(50% - 5px)", minWidth: 0, display: "flex" }}><StatTile label={label} value={value} icon={icon} tint={tint} /></div>
              : <StatTile key={key} label={label} value={value} icon={icon} tint={tint} />
          ))}
        </div>
      )}

      {!M.census && (
        <Card style={{ padding: 22, textAlign: "center", color: "var(--muted-foreground)" }}>
          <Icon name="layout-list" size={22} color="var(--muted-foreground)" />
          <div style={{ fontSize: 13.5, fontWeight: 600, color: "var(--foreground)", marginTop: 8 }}>Patient list is hidden on this device</div>
          <div style={{ fontSize: 12.5, marginTop: 4 }}>{canCustomize ? "Turn it back on from “Customize board”." : "It was hidden on this device."}</div>
        </Card>
      )}

      {M.census && <React.Fragment>
      {/* Controls */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: isMobile ? "100%" : 220, maxWidth: isMobile ? "none" : 320 }}>
          <Field icon="search" value={query} onChange={setQuery} placeholder="Search patient, attending, issue…" />
        </div>
        <div style={{ display: "flex", gap: 4, padding: 4, background: "var(--secondary)", borderRadius: "var(--radius-md)", maxWidth: "100%", overflowX: "auto" }}>
          {DEPTS.map((d) => {
            const on = dept === d;
            return (
              <button key={d} onClick={() => setDept(d)}
                style={{ flexShrink: 0, whiteSpace: "nowrap", padding: "6px 13px", borderRadius: 5, border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 600,
                  background: on ? "var(--card)" : "transparent", color: on ? "var(--primary-ink)" : "var(--muted-foreground)", boxShadow: on ? "var(--shadow-sm)" : "none" }}>
                {d === "ALL" ? "All units" : d}
              </button>
            );
          })}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Icon name="users" size={15} color="var(--muted-foreground)" />
          <span style={{ fontSize: 13, color: "var(--muted-foreground)", fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>
            {rows.length === patients.length
              ? <><b style={{ color: "var(--foreground)" }}>{patients.length}</b> total</>
              : <><b style={{ color: "var(--foreground)" }}>{rows.length}</b> of {patients.length}</>}
          </span>
        </div>
        <div style={{ marginLeft: isMobile ? 0 : "auto", display: "flex", gap: 8, width: isMobile ? "100%" : "auto" }}>
          {canEdit && <Button size="sm" icon="plus" onClick={() => setAdding(true)}>Add admission</Button>}
          {canEdit && <Button size="sm" variant="outline" icon="download" onClick={() => {
            const out = [["patient", "room", "dept", "issue", "status", "attending", "consultants", "admitted_by"]].concat(
              patients.map((p) => [p.initials, p.room, p.dept, p.issue, p.status, p.attending.name || "—", (p.consultants || []).join("; "), p.er.name]));
            const csv = out.map((r) => r.map((c) => '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"').join(",")).join("\n");
            const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
            const link = document.createElement("a"); link.href = url; link.download = "docturn-census.csv"; document.body.appendChild(link); link.click(); link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            window.DT.actions.toast({ tone: "accepted", title: "Census exported", msg: patients.length + " patients · docturn-census.csv" });
          }}>Export</Button>}
        </div>
      </div>

      {/* Census — a stacked card list on phones (no 1080px horizontal scroll),
          the wide table on larger screens. */}
      {isMobile ? (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          {rows.map((p, i) => (
            <BoardPatientCard key={p.id || i} p={p} i={i} providers={providers} canEdit={canEdit} canMoveAccepted={canMoveAccepted}
              onReassign={onReassign} onUpdate={onUpdate} onRemove={onRemove}
              onAddConsult={onAddConsult} onRespondConsult={onRespondConsult} canAnswerConsult={canAnswerConsult} onRemoveConsult={onRemoveConsult} removeAnyConsult={removeAnyConsult} consultServices={consultServices} />
          ))}
          {rows.length === 0 && (
            <div style={{ padding: 30, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>No patients match your filter.</div>
          )}
        </Card>
      ) : (
      <div style={{ overflowX: "auto", borderRadius: "var(--radius-lg)" }}>
      <Card style={{ padding: 0, overflow: "hidden", minWidth: coarse ? 1180 : 1140 }}>
        <div data-board-head style={Object.assign({}, boardRow, { padding: "10px 18px", background: "var(--secondary)", borderBottom: "1px solid var(--border)" })}>
          <Th>Patient</Th>
          <Th>Issue</Th>
          <Th>Responsible</Th>
          <Th>Consultants</Th>
          <Th>Admitted by</Th>
          <span />
          <Th>Status</Th>
        </div>

        {rows.map((p, i) => {
          const bs = boardStatusOf(p.status);
          return (
            <div key={p.id || i} data-board-row style={Object.assign({}, boardRow, { padding: "13px 18px", borderTop: i ? "1px solid var(--border)" : "none" })}>
              {/* Patient */}
              <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 11 }}>
                <Avatar initials={p.initials} size={36} tint={p.status === "pending" ? "amber" : "slate"} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    {p.initials}
                    {p.acuity ? <AcuityChip level={p.acuity} size="sm" /> : null}
                    {p.synced && <Icon name="cloud" size={12} color="var(--status-accepted)" title="Synced from EHR" />}
                  </div>
                  {/* Room and unit each stay whole; if both don't fit, the unit
                      drops to its own line instead of breaking mid-phrase. */}
                  <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", display: "flex", alignItems: "center", columnGap: 5, rowGap: 1, flexWrap: "wrap" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 3, whiteSpace: "nowrap" }}>Rm {canEdit ? <EditableText value={p.room} onSave={(v) => onUpdate(p.id, { room: v })} maxLength={40} size={11.5} weight={400} color="var(--muted-foreground)" /> : p.room}</span>
                    {p.dept ? <span style={{ whiteSpace: "nowrap" }}>· {p.dept}</span> : null}
                  </div>
                </div>
              </div>
              {/* Issue */}
              <span style={{ fontSize: 13, color: "var(--foreground)", minWidth: 0, overflowWrap: "anywhere" }}>{canEdit ? <EditableText value={p.issue} onSave={(v) => onUpdate(p.id, { issue: v })} maxLength={500} size={13} weight={400} multiline /> : p.issue}</span>
              {/* Responsible */}
              <div style={{ minWidth: 0 }}>
                <ResponsibleCell p={p} providers={providers} canEdit={canEdit} onReassign={onReassign} canMoveAccepted={canMoveAccepted} />
              </div>
              {/* Consultants — who was consulted + who accepted/declined */}
              <div style={{ minWidth: 0, display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 6 }}>
                <ConsultantsCell p={p} onAddConsult={onAddConsult} onRespondConsult={onRespondConsult} canAnswerConsult={canAnswerConsult} onRemoveConsult={onRemoveConsult} removeAnyConsult={removeAnyConsult} consultServices={consultServices} />
              </div>
              {/* Admitted by */}
              <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 8 }}>
                <Avatar initials={p.er.avatar} size={26} tint="slate" />
                <span title={p.er.name} style={{ fontSize: 12.5, color: "var(--foreground)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{p.er.name}</span>
              </div>
              {/* Row actions: one fixed track, so a row without them keeps
                  Status in the same place as a row with them. */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6, minWidth: 0 }}>
              {/* Patient-linked care-team thread */}
              {p.patientId != null && threadsOn && (
                <button onClick={() => window.DT.actions.openPatientThread(p.patientId)} title="Message the care team about this patient"
                  onMouseEnter={(e) => e.currentTarget.style.background = "var(--secondary)"} onMouseLeave={(e) => e.currentTarget.style.background = "transparent"}
                  style={{ width: 32, height: 32, flex: "none", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--primary-ink)" }}>
                  <Icon name="message-square" size={15} />
                </button>
              )}
              {/* EHR deep link (module ehr.deepLinks + org template) — see OnCallBoard.jsx */}
              {p.patientId != null && window.OpenInEhrButton && <window.OpenInEhrButton patientId={p.patientId} compact />}
              {canEdit && <DischargeButton p={p} compact style={{ width: 32, height: 32, flex: "none", padding: 0 }} />}
              {/* Remove */}
              {canEdit && (
                <button onClick={() => { if (window.confirm("Delete patient " + p.initials + " and everything linked to them (assignments, consults, care-team thread) for everyone? This can't be undone.")) onRemove(p.id); }} title="Remove admission" aria-label={"Remove patient " + p.initials}
                  onMouseEnter={(e) => e.currentTarget.style.color = "var(--destructive)"} onMouseLeave={(e) => e.currentTarget.style.color = "var(--muted-foreground)"}
                  style={{ width: 32, height: 32, flex: "none", borderRadius: "var(--radius-md)", border: "none", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted-foreground)" }}><Icon name="trash-2" size={16} /></button>
              )}
              </div>
              {/* Status */}
              <span data-board-status={p.status} style={{ minWidth: 0 }}><Badge status={bs.status}>{bs.label}</Badge></span>
            </div>
          );
        })}
        {rows.length === 0 && (
          <div style={{ padding: 30, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>No patients match your filter.</div>
        )}
      </Card>
      </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 7, marginTop: 12, fontSize: 11.5, color: "var(--muted-foreground)" }}>
        <Icon name="lock" size={13} />Patients shown by initials only · access is logged to the PHI audit trail.
      </div>

      {canEdit && <RecentlyDischarged style={{ marginTop: 18 }} />}

      {adding && <AddAdmissionModal providers={providers} onAdd={onAdd} onClose={() => setAdding(false)} />}
      </React.Fragment>}
    </BoardWrap>
  );
}

Object.assign(window, { PatientBoard });
