/* DocTurn web-app UI kit — Critical results & alert routing.
   A critical lab / imaging result routed to the responsible clinician with a
   guaranteed acknowledgement. The clinician sees a DISTINCT, high-priority list
   they must acknowledge (never buried as an ordinary message); directors see
   every outstanding result and who has / has not acknowledged.

   The alert itself is content-free. The result VALUE and note are PHI: they are
   fetched only when the item is opened (GET /api/results/critical/:id — an
   audited server read over TLS) and are never kept in the store or on the
   device. The injector below is LABELED simulated — a real HL7v2 / FHIR feed is
   connected per deployment behind credentials and a BAA. */

const CR_CRIT = {
  critical: { label: "Critical", bg: "var(--status-rejected-bg)", fg: "var(--status-rejected-fg)" },
  significant: { label: "Significant", bg: "var(--status-pending-bg)", fg: "var(--status-pending-fg)" },
};
const CR_MODALITY = { lab: "Lab", imaging: "Imaging", micro: "Microbiology", cardiology: "Cardiology", pathology: "Pathology", other: "Result" };
const crWhen = (t) => (t ? (window.dtFmt && window.dtFmt.stamp ? window.dtFmt.stamp(Date.parse(t)) : new Date(t).toLocaleString()) : "");

function CrCriticality({ v }) {
  const s = CR_CRIT[v] || CR_CRIT.critical;
  return <span data-cr-criticality={v} style={{ padding: "2px 9px", borderRadius: 999, fontSize: 12, fontWeight: 700, background: s.bg, color: s.fg, whiteSpace: "nowrap" }}>{s.label}</span>;
}

function crNameFor(id) {
  if (id == null) return null;
  const p = (window.DT.getState().orgPeople || {})[id];
  return (p && p.name) || null;
}

/** One result row: coded fields + initials; opening it fetches the value. */
function CrRow({ r, canAck, onAck }) {
  const [open, setOpen] = React.useState(false);
  const [detail, setDetail] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const toggle = () => {
    const next = !open; setOpen(next);
    if (next && !detail) {
      setLoading(true);
      window.DT.actions.loadCriticalResultDetail(r.id).then((d) => { setDetail(d); setLoading(false); });
    }
  };
  const mod = CR_MODALITY[r.modality] || "Result";
  const escTo = r.escalatedToUserId != null ? crNameFor(r.escalatedToUserId) : null;
  return (
    <div data-cr-row={r.status} data-cr-criticality-row={r.criticality} style={{ padding: "14px 18px", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 240px", minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700 }}>
            {mod}: {r.testName}{r.abnormalFlag ? " (" + r.abnormalFlag + ")" : ""}
          </div>
          <div style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>
            Patient {r.initials || "—"}{r.roomNumber ? " · Room " + r.roomNumber : ""} · {crWhen(r.createdAt)}
          </div>
          {r.routing === "director_fallback" && <div style={{ fontSize: 12, color: "var(--status-rejected-fg)", marginTop: 3 }}>No responsible clinician could be resolved — routed to the directors.</div>}
          {escTo && <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 3 }}>Escalated to {escTo}.</div>}
        </div>
        <CrCriticality v={r.criticality} />
        {r.status === "acknowledged"
          ? <span data-cr-ack style={{ fontSize: 12.5, color: "var(--status-accepted-fg)" }}>Acknowledged{r.acknowledgedByUserId != null && crNameFor(r.acknowledgedByUserId) ? " by " + crNameFor(r.acknowledgedByUserId) : ""}{r.acknowledgedAt ? " · " + crWhen(r.acknowledgedAt) : ""}</span>
          : canAck
            ? <Button size="sm" icon="check" onClick={() => onAck(r.id)}>Acknowledge</Button>
            : <span style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>Awaiting acknowledgement</span>}
        <Button variant="outline" size="sm" icon={open ? "chevron-up" : "chevron-down"} onClick={toggle}>{open ? "Hide result" : "Open result"}</Button>
      </div>
      {open && (
        <div data-cr-detail style={{ marginTop: 10, padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--muted)", fontSize: 13 }}>
          {loading && <span style={{ color: "var(--muted-foreground)" }}>Loading result…</span>}
          {!loading && !detail && <span style={{ color: "var(--status-rejected-fg)" }}>The result could not be read.</span>}
          {!loading && detail && (
            <React.Fragment>
              <div data-cr-value><strong>Value: </strong>{detail.value != null && detail.value !== "" ? detail.value : "—"}{detail.unit ? " " + detail.unit : ""}{detail.referenceRange ? "  (ref " + detail.referenceRange + ")" : ""}</div>
              {detail.testCode && <div style={{ color: "var(--muted-foreground)", marginTop: 4 }}>Code {detail.testCode}</div>}
              {detail.note && <div style={{ marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{detail.note}</div>}
              {detail.mrn && <div style={{ color: "var(--muted-foreground)", marginTop: 6, fontSize: 12 }}>MRN {detail.mrn}</div>}
            </React.Fragment>
          )}
        </div>
      )}
    </div>
  );
}

/** Director/ER-director only — the labeled SIMULATED injector. */
function CrSimulator() {
  const [f, setF] = React.useState({ mrn: "", modality: "lab", criticality: "critical", testName: "", value: "", unit: "", referenceRange: "", abnormalFlag: "", note: "" });
  const [busy, setBusy] = React.useState(false);
  const inp = { height: 36, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "var(--font-sans)", fontSize: 13, boxSizing: "border-box", width: "100%" };
  const set = (k) => (e) => setF(Object.assign({}, f, { [k]: e.target.value }));
  const submit = () => {
    if (!f.testName.trim()) return;
    setBusy(true);
    const body = { modality: f.modality, criticality: f.criticality, testName: f.testName.trim() };
    ["mrn", "value", "unit", "referenceRange", "abnormalFlag", "note"].forEach((k) => { if (f[k] && f[k].trim()) body[k] = f[k].trim(); });
    window.DT.actions.simulateCriticalResult(body).then(() => { setBusy(false); setF(Object.assign({}, f, { testName: "", value: "", note: "" })); });
  };
  return (
    <Card style={{ padding: 16, marginBottom: 22, border: "1px dashed var(--border)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
        <Icon name="flask-conical" size={16} />
        <strong style={{ fontSize: 14 }}>Inject a critical result</strong>
        <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999, background: "var(--status-pending-bg)", color: "var(--status-pending-fg)" }}>simulated — not a live feed</span>
      </div>
      <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginBottom: 10 }}>Drives the same routing + escalation path a real HL7v2 / FHIR feed would. A live feed is connected per deployment behind credentials and a BAA.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
        <input data-cr-sim="mrn" style={inp} placeholder="MRN (optional)" value={f.mrn} onChange={set("mrn")} />
        <select data-cr-sim="modality" style={inp} value={f.modality} onChange={set("modality")}>
          {Object.keys(CR_MODALITY).map((m) => <option key={m} value={m}>{CR_MODALITY[m]}</option>)}
        </select>
        <select data-cr-sim="criticality" style={inp} value={f.criticality} onChange={set("criticality")}>
          <option value="critical">Critical / panic</option>
          <option value="significant">Significant</option>
        </select>
        <input data-cr-sim="testName" style={inp} placeholder="Test / study (e.g. Potassium)" value={f.testName} onChange={set("testName")} />
        <input data-cr-sim="value" style={inp} placeholder="Value" value={f.value} onChange={set("value")} />
        <input data-cr-sim="unit" style={inp} placeholder="Unit" value={f.unit} onChange={set("unit")} />
        <input data-cr-sim="referenceRange" style={inp} placeholder="Reference range" value={f.referenceRange} onChange={set("referenceRange")} />
        <input data-cr-sim="abnormalFlag" style={inp} placeholder="Flag (HH/LL/A)" value={f.abnormalFlag} onChange={set("abnormalFlag")} />
      </div>
      <input data-cr-sim="note" style={Object.assign({}, inp, { marginTop: 8 })} placeholder="Note (optional)" value={f.note} onChange={set("note")} />
      <div style={{ marginTop: 10 }}>
        <Button icon="send" disabled={busy || !f.testName.trim()} onClick={submit}>{busy ? "Injecting…" : "Inject simulated result"}</Button>
      </div>
    </Card>
  );
}

function CriticalResults() {
  const st = useStore();
  const role = st.session && st.session.role;
  const oversight = role === "director" || role === "er_director";
  React.useEffect(() => { if (window.DT.actions.loadCriticalResults) window.DT.actions.loadCriticalResults(); }, []);
  const mine = st.criticalResults || [];
  const board = st.criticalResultsBoard || null;
  const ack = (id) => window.DT.actions.acknowledgeCriticalResult(id);
  return (
    <PageWrap>
      <SectionTitle>Critical results for you{mine.length ? " · " + mine.length + " to acknowledge" : ""}</SectionTitle>
      <Card style={{ padding: 0, overflow: "hidden", marginBottom: 22 }}>
        {mine.length === 0 && <div data-cr-inbox-empty style={{ padding: 24, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>No critical results are waiting for your acknowledgement.</div>}
        {mine.map((r) => <CrRow key={r.id} r={r} canAck={true} onAck={ack} />)}
      </Card>

      {oversight && <CrSimulator />}

      {oversight && board && <React.Fragment>
        <SectionTitle>Outstanding critical results{(board.outstanding || []).length ? " · " + board.outstanding.length : ""}</SectionTitle>
        <Card style={{ padding: 0, overflow: "hidden", marginBottom: 22 }}>
          {(board.outstanding || []).length === 0 && <div data-cr-board-empty style={{ padding: 24, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>Every critical result has been acknowledged.</div>}
          {(board.outstanding || []).map((r) => {
            const who = r.responsibleUserId != null ? crNameFor(r.responsibleUserId) : (r.routing === "director_fallback" ? "the directors" : null);
            return (
              <div key={r.id} data-cr-board-row="outstanding" style={{ padding: "12px 18px", borderBottom: "1px solid var(--border)", display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 240px", minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 700 }}>{(CR_MODALITY[r.modality] || "Result")}: {r.testName} · Patient {r.initials || "—"}{r.roomNumber ? " · " + r.roomNumber : ""}</div>
                  <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>Awaiting {who || "a clinician"}{r.escalatedToUserId != null && crNameFor(r.escalatedToUserId) ? " · escalated to " + crNameFor(r.escalatedToUserId) : ""} · {crWhen(r.createdAt)}</div>
                </div>
                <CrCriticality v={r.criticality} />
                <Button size="sm" icon="check" onClick={() => ack(r.id)}>Acknowledge</Button>
              </div>
            );
          })}
        </Card>
        <SectionTitle>Acknowledged</SectionTitle>
        <Card style={{ padding: 0, overflow: "hidden" }}>
          {(board.acknowledged || []).length === 0 && <div style={{ padding: 24, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>None yet.</div>}
          {(board.acknowledged || []).map((r) => (
            <div key={r.id} data-cr-board-row="acknowledged" style={{ padding: "10px 18px", borderBottom: "1px solid var(--border)", fontSize: 13 }}>
              {(CR_MODALITY[r.modality] || "Result")}: {r.testName} · Patient {r.initials || "—"} — acknowledged{r.acknowledgedByUserId != null && crNameFor(r.acknowledgedByUserId) ? " by " + crNameFor(r.acknowledgedByUserId) : ""}{r.acknowledgedAt ? " · " + crWhen(r.acknowledgedAt) : ""}
            </div>
          ))}
        </Card>
      </React.Fragment>}

      <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 10, lineHeight: 1.45 }}>Alerts about a critical result never contain its value or the patient's name — you open it here, over a secure connection, and that read is recorded.</div>
    </PageWrap>
  );
}

window.CriticalResults = CriticalResults;
