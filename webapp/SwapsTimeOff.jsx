/* DocTurn web-app UI kit — "Swaps & time off" (module schedule.selfService).
   A clinician offers an on-call slot they currently hold to a named colleague
   or to anyone eligible; the colleague accepts or declines, and on acceptance
   the slot's holder actually moves (server-side). A clinician also requests
   time off for a date range; a director approves or declines it, warned first
   when approving would leave a shift or consult service with nobody. Everything
   here is the server's truth — this screen only shows it and sends the actions.
   No PHI: slot names, dates and statuses only. */

function stModuleOn(id) { try { return window.DT && window.DT.moduleOn ? window.DT.moduleOn(id) : true; } catch (e) { return true; } }

const SWAP_STATUS_TINT = { pending: ["var(--status-pending-bg)", "var(--status-pending)"], accepted: ["var(--status-accepted-bg)", "var(--status-accepted)"], declined: ["var(--status-rejected-bg)", "var(--status-rejected)"], cancelled: ["var(--status-neutral-bg)", "var(--status-neutral)"], expired: ["var(--status-neutral-bg)", "var(--status-neutral)"], approved: ["var(--status-accepted-bg)", "var(--status-accepted)"] };

function StatusPill({ status }) {
  const c = SWAP_STATUS_TINT[status] || ["var(--secondary)", "var(--muted-foreground)"];
  return <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: "var(--radius-full)", background: c[0], color: c[1], textTransform: "capitalize" }}>{status}</span>;
}

function todayISO() { return new Date().toISOString().slice(0, 10); }

function OfferSwapForm({ slot, colleagues, onOffer }) {
  const [open, setOpen] = React.useState(false);
  const [toUserId, setToUserId] = React.useState("");
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  if (!open) return <Button size="sm" variant="outline" icon="arrow-right-left" onClick={() => setOpen(true)}>Offer swap</Button>;
  const submit = () => {
    setBusy(true);
    Promise.resolve(onOffer(slot.id, toUserId ? Number(toUserId) : null, note.trim()))
      .then(() => { setOpen(false); setToUserId(""); setNote(""); })
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8, padding: 10, border: "1px solid var(--border)", borderRadius: "var(--radius)", background: "var(--secondary)" }}>
      <label style={{ fontSize: 12, color: "var(--muted-foreground)" }}>Offer to
        <select aria-label="Colleague" value={toUserId} onChange={(e) => setToUserId(e.target.value)} style={{ display: "block", marginTop: 4, width: "100%", padding: "6px 8px", borderRadius: "var(--radius)", border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)" }}>
          <option value="">Anyone eligible (open offer)</option>
          {colleagues.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </label>
      <input aria-label="Note" placeholder="Optional note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} style={{ padding: "6px 8px", borderRadius: "var(--radius)", border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)" }} />
      <div style={{ display: "flex", gap: 8 }}>
        <Button size="sm" disabled={busy} onClick={submit}>{busy ? "Offering…" : "Send offer"}</Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}

function TimeOffForm({ onRequest }) {
  const [start, setStart] = React.useState(todayISO());
  const [end, setEnd] = React.useState(todayISO());
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const submit = () => {
    setBusy(true);
    Promise.resolve(onRequest(start, end, reason.trim())).then(() => setReason("")).catch(() => {}).finally(() => setBusy(false));
  };
  const invalid = !start || !end || end < start;
  return (
    <Card style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ fontSize: 13, fontWeight: 600 }}>Request time off</div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <label style={{ fontSize: 12, color: "var(--muted-foreground)" }}>From<input type="date" value={start} onChange={(e) => setStart(e.target.value)} style={{ display: "block", marginTop: 4, padding: "6px 8px", borderRadius: "var(--radius)", border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)" }} /></label>
        <label style={{ fontSize: 12, color: "var(--muted-foreground)" }}>To<input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} style={{ display: "block", marginTop: 4, padding: "6px 8px", borderRadius: "var(--radius)", border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)" }} /></label>
      </div>
      <input aria-label="Reason" placeholder="Reason (optional)" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} style={{ padding: "6px 8px", borderRadius: "var(--radius)", border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)" }} />
      <div><Button size="sm" disabled={busy || invalid} onClick={submit}>{busy ? "Requesting…" : "Request time off"}</Button></div>
    </Card>
  );
}

function ApprovalRow({ item, onReview }) {
  const [busy, setBusy] = React.useState(false);
  const w = item.warning || {};
  const act = (decision, confirm) => {
    setBusy(true);
    Promise.resolve(onReview(item.request.id, decision, { confirm: confirm }))
      .then((r) => {
        // The server refused (coverage warning) → confirm after showing it.
        if (r && r.ok === false && r.warning && decision === "approve") {
          var names = (r.warning.uncoveredServices || []).map(function (s) { return s.name; }).join(", ");
          var msg = "Approving this would leave " + (r.warning.rotationLeftEmpty ? "the round-robin shift with nobody" : "") + (r.warning.rotationLeftEmpty && names ? " and " : "") + (names ? ("no one on call for: " + names) : "") + ". Approve anyway?";
          if (window.confirm(msg)) return onReview(item.request.id, "approve", { confirm: true });
        }
      })
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  return (
    <Card style={{ padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{item.userName || "A clinician"}</div>
        <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{item.request.startDate} → {item.request.endDate}</span>
      </div>
      {item.request.reason ? <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{item.request.reason}</div> : null}
      {w.any ? <div style={{ fontSize: 12, color: "var(--status-rejected)", display: "flex", gap: 6, alignItems: "center" }}><Icon name="triangle-alert" size={13} />{w.rotationLeftEmpty ? "Would leave the round-robin shift with nobody. " : ""}{(w.uncoveredServices || []).length ? ("Would leave no on-call for: " + w.uncoveredServices.map(function (s) { return s.name; }).join(", ")) : ""}</div> : null}
      <div style={{ display: "flex", gap: 8 }}>
        <Button size="sm" disabled={busy} onClick={() => act("approve", false)}>Approve</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => act("decline", false)}>Decline</Button>
      </div>
    </Card>
  );
}

function SwapsTimeOff() {
  const st = useStore();
  const a = useActions();
  const role = st.session && st.session.role;
  const isDirector = role === "director" || role === "er_director";
  const self = st.scheduleSelf || null;
  const approvals = st.scheduleApprovals || null;

  const refresh = React.useCallback(() => {
    const jobs = [a.loadScheduleSelf ? a.loadScheduleSelf() : null];
    if (isDirector && a.loadScheduleApprovals) jobs.push(a.loadScheduleApprovals());
    return Promise.all(jobs);
  }, [isDirector]);
  React.useEffect(() => { refresh(); }, [refresh]);

  if (!stModuleOn("schedule.selfService")) {
    return <PageWrap><Card style={{ padding: 28, textAlign: "center", color: "var(--muted-foreground)", fontSize: 13 }}>Shift swaps & time off are switched off for this organization.</Card></PageWrap>;
  }

  const swaps = (self && self.swaps) || { outgoing: [], incoming: [], open: [] };
  const mySlots = (self && self.mySlots) || [];
  const colleagues = (self && self.colleagues) || [];
  const timeOff = (self && self.timeOff) || [];
  const swappable = self && self.source && self.source.swappable;
  const pending = (approvals && approvals.pending) || [];

  const slotName = (id) => { const m = mySlots.find((s) => s.id === id); return m ? m.slot : "a slot"; };

  return (
    <PageWrap>
      {/* Swaps */}
      <SectionTitle>On-call swaps</SectionTitle>
      {!swappable ? (
        <Card style={{ padding: 14, fontSize: 12, color: "var(--muted-foreground)", display: "flex", gap: 8, alignItems: "center" }}>
          <Icon name="info" size={14} />This organization's on-call comes from an external schedule (Amion/Epic). Swap it there, or ask a director to switch the board to the manual list. Time off below still works.
        </Card>
      ) : (
        <React.Fragment>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginBottom: 6 }}>Slots you hold now</div>
          {mySlots.length === 0 ? (
            <Card style={{ padding: 14, fontSize: 12, color: "var(--muted-foreground)" }}>You don't hold any manual on-call slots to offer.</Card>
          ) : mySlots.map((s) => (
            <Card key={s.id} style={{ padding: 12, marginBottom: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                <div><div style={{ fontSize: 13, fontWeight: 600 }}>{s.slot}</div><div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{s.service}{s.hours ? " · " + s.hours : ""}</div></div>
              </div>
              <OfferSwapForm slot={s} colleagues={colleagues} onOffer={a.requestSwap} />
            </Card>
          ))}
        </React.Fragment>
      )}

      {/* Offers addressed to me + open offers I can claim */}
      {(swaps.incoming.filter((s) => s.status === "pending").length > 0 || swaps.open.length > 0) && (
        <React.Fragment>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "14px 0 6px" }}>Offers you can answer</div>
          {swaps.incoming.filter((s) => s.status === "pending").concat(swaps.open).map((s) => (
            <Card key={s.id} style={{ padding: 12, marginBottom: 8, display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
              <div><div style={{ fontSize: 13, fontWeight: 600 }}>{s.slotLabel || "On-call slot"}{s.toUserId == null ? " · open" : ""}</div>{s.note ? <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{s.note}</div> : null}</div>
              <div style={{ display: "flex", gap: 6 }}>
                <Button size="sm" onClick={() => a.respondSwap(s.id, "accept")}>Accept</Button>
                {s.toUserId != null ? <Button size="sm" variant="outline" onClick={() => a.respondSwap(s.id, "decline")}>Decline</Button> : null}
              </div>
            </Card>
          ))}
        </React.Fragment>
      )}

      {/* Offers I sent */}
      {swaps.outgoing.length > 0 && (
        <React.Fragment>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)", margin: "14px 0 6px" }}>Offers you made</div>
          {swaps.outgoing.map((s) => (
            <Card key={s.id} style={{ padding: 12, marginBottom: 8, display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
              <div><div style={{ fontSize: 13, fontWeight: 600 }}>{s.slotLabel || "On-call slot"}</div><div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{s.toUserId == null ? "Open offer" : "Named colleague"}</div></div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <StatusPill status={s.status} />
                {s.status === "pending" ? <Button size="sm" variant="ghost" onClick={() => a.cancelSwap(s.id)}>Withdraw</Button> : null}
              </div>
            </Card>
          ))}
        </React.Fragment>
      )}

      {/* Time off */}
      <SectionTitle>Time off</SectionTitle>
      <TimeOffForm onRequest={a.requestTimeOff} />
      {timeOff.length > 0 && (
        <div style={{ marginTop: 10 }}>
          {timeOff.map((r) => (
            <Card key={r.id} style={{ padding: 12, marginBottom: 8, display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
              <div><div style={{ fontSize: 13, fontWeight: 600 }}>{r.startDate} → {r.endDate}</div>{r.reason ? <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{r.reason}</div> : null}</div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <StatusPill status={r.status} />
                {(r.status === "pending" || r.status === "approved") ? <Button size="sm" variant="ghost" onClick={() => a.cancelTimeOff(r.id)}>Cancel</Button> : null}
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* Director approvals */}
      {isDirector && (
        <React.Fragment>
          <SectionTitle>Time-off approvals</SectionTitle>
          {pending.length === 0 ? (
            <Card style={{ padding: 14, fontSize: 12, color: "var(--muted-foreground)" }}>No pending time-off requests.</Card>
          ) : pending.map((item) => <div key={item.request.id} style={{ marginBottom: 8 }}><ApprovalRow item={item} onReview={a.reviewTimeOff} /></div>)}
        </React.Fragment>
      )}
    </PageWrap>
  );
}

window.SwapsTimeOff = SwapsTimeOff;
