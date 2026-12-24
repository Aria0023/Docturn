/* DocTurn web-app UI kit — Account settings ("Settings" for every role).
   Personal settings that previously lived only as unlabeled icons in the sidebar
   footer (and were unreachable on a phone): profile, availability (DND +
   covering + away message), on-shift, notifications, security (password,
   two-factor), lock, sign out. Directors additionally get shortcuts to the
   organization-level settings. Live-wired through DT.actions. */

function SettingsRow({ icon, title, sub, right, onClick, wrapSub, rowProps }) {
  const clickable = typeof onClick === "function";
  return (
    <div onClick={onClick} role={clickable ? "button" : undefined} {...(rowProps || {})}
      style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 14px", borderTop: "1px solid var(--border)", cursor: clickable ? "pointer" : "default", background: "var(--card)" }}>
      <span style={{ width: 34, height: 34, borderRadius: "var(--radius-md)", background: "var(--secondary)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
        <Icon name={icon} size={16} color="var(--muted-foreground)" />
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div>
        {sub && <div data-settings-sub style={wrapSub
          ? { fontSize: 12, color: "var(--muted-foreground)", marginTop: 1, lineHeight: 1.4, overflowWrap: "anywhere" }
          : { fontSize: 12, color: "var(--muted-foreground)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{sub}</div>}
      </div>
      {right !== undefined ? <div style={{ flex: "none" }}>{right}</div> : clickable ? <Icon name="chevron-right" size={16} color="var(--muted-foreground)" /> : null}
    </div>
  );
}

function SettingsGroup({ title, children }) {
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ fontSize: 11.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".05em", color: "var(--muted-foreground)", margin: "0 4px 6px" }}>{title}</div>
      <div style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-lg)", overflow: "hidden", background: "var(--card)" }}>
        <div style={{ marginTop: -1 }}>{children}</div>
      </div>
    </div>
  );
}

// A 44px-tall tap target around the 44x26 track. `busy`: the server has not
// answered yet — the switch shows the last confirmed state and ignores taps.
function Switch({ on, onChange, label, busy }) {
  return (
    <button type="button" aria-label={label} aria-pressed={!!on} aria-busy={busy ? "true" : undefined} disabled={!!busy} onClick={() => !busy && onChange && onChange(!on)}
      style={{ width: 44, height: 44, padding: 0, border: "none", background: "transparent", cursor: busy ? "progress" : "pointer", display: "flex", alignItems: "center", justifyContent: "center", opacity: busy ? 0.6 : 1 }}>
      <span style={{ display: "block", width: 44, height: 26, borderRadius: 99, position: "relative", background: on ? "var(--primary)" : "var(--border-strong)", transition: "background .15s" }}>
        <span style={{ position: "absolute", top: 3, left: on ? 21 : 3, width: 20, height: 20, borderRadius: 99, background: "var(--card)", boxShadow: "var(--shadow-sm)", transition: "left .15s" }} />
      </span>
    </button>
  );
}

/* Self-contained two-factor enrolment (TOTP) so Settings does not depend on the
   sign-in-time enrolment screen's props. Uses the same server routes. */
function TwoFactorSetup({ enrolled, onDone, onCancel }) {
  const a = useActions();
  // Already enrolled → "manage" (re-enrol / new backup codes / turn off), each a
  // server-verified step-up: current password + a valid current code. The live
  // authenticator keeps working until a NEW one is verified.
  const [step, setStep] = React.useState(enrolled ? "manage" : "start");
  const [data, setData] = React.useState(null);
  const [code, setCode] = React.useState("");
  const [pw, setPw] = React.useState("");
  const [stepCode, setStepCode] = React.useState("");
  const [doneTitle, setDoneTitle] = React.useState("Two-factor is on.");
  const [err, setErr] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const stepUpErr = (e) => {
    const m = String((e && e.message) || "");
    return m === "wrong_password" ? "That password is wrong." : m === "invalid_code" ? "That code didn't match — use a fresh code from your authenticator (or an unused backup code)." : m === "step_up_required" ? "Enter your password and a current code." : "Request failed — try again.";
  };
  const canStepUp = pw.length > 0 && stepCode.replace(/\s+/g, "").length >= 6 && !busy;
  const begin = () => {
    setBusy(true); setErr("");
    const stepUp = enrolled ? { currentPassword: pw, code: stepCode } : undefined;
    Promise.resolve(a.mfaBeginEnrollment && a.mfaBeginEnrollment(stepUp)).then((d) => { setData(d || {}); setStep("code"); }, (e) => setErr(enrolled ? stepUpErr(e) : String((e && e.message) || "Could not start enrolment."))).finally(() => setBusy(false));
  };
  const regenerate = () => {
    setBusy(true); setErr("");
    Promise.resolve(a.mfaRegenerateBackupCodes(pw, stepCode)).then((r) => { setData(r || {}); setDoneTitle("New backup codes issued — every previous code is now invalid."); setStep("done"); }, (e) => setErr(stepUpErr(e))).finally(() => setBusy(false));
  };
  const disable = () => {
    if (!window.confirm("Turn off two-factor authentication? Your account will be protected by your password alone.")) return;
    setBusy(true); setErr("");
    Promise.resolve(a.mfaDisable(pw, stepCode)).then(() => { a.toast && a.toast({ tone: "accepted", title: "Two-factor turned off", msg: "Your password alone now protects this account." }); onDone(); }, (e) => setErr(stepUpErr(e))).finally(() => setBusy(false));
  };
  const verify = () => {
    setBusy(true); setErr("");
    Promise.resolve(a.mfaVerifyEnrollment && a.mfaVerifyEnrollment(code)).then((r) => { setData(Object.assign({}, data, r || {})); setStep("done"); }, (e) => setErr(String((e && e.message) || "That code didn't match."))).finally(() => setBusy(false));
  };
  const secret = data && (data.secret || data.manualEntryKey || "");
  const otpauth = data && (data.otpauthUrl || data.otpauth || data.uri || "");
  const backup = (data && (data.backupCodes || data.recoveryCodes)) || [];
  return (
    <Modal title="Two-factor authentication" subtitle="Protect your account with a code from an authenticator app." icon="shield-check" onClose={onCancel}
      children={
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {step === "manage" && (
            <React.Fragment>
              <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--status-accepted)", fontWeight: 600, fontSize: 13 }}><Icon name="shield-check" size={16} />Two-factor is on for this account.</div>
              <p style={{ fontSize: 13, color: "var(--muted-foreground)", margin: 0 }}>Changing it requires your password and a current code — so a stolen session alone can never weaken it. Your existing authenticator keeps working until a new one is verified.</p>
              <Field label="Current password" icon="lock" type="password" value={pw} onChange={setPw} inputProps={{ autoComplete: "current-password" }} />
              <Field label="Current 6-digit code (or a backup code)" icon="key-round" value={stepCode} onChange={setStepCode} placeholder="123456" inputProps={{ inputMode: "numeric", autoComplete: "one-time-code", autoCapitalize: "characters" }} />
              <Button full onClick={begin} disabled={!canStepUp} style={{ opacity: canStepUp ? 1 : 0.55 }}>{busy ? "Working…" : "Set up a new authenticator"}</Button>
              <Button full variant="outline" onClick={regenerate} disabled={!canStepUp} style={{ opacity: canStepUp ? 1 : 0.55 }}>New backup codes</Button>
              <Button full variant="outline" onClick={disable} disabled={!canStepUp} style={{ opacity: canStepUp ? 1 : 0.55, color: "var(--destructive)" }}>Turn off two-factor</Button>
            </React.Fragment>
          )}
          {step === "start" && (
            <React.Fragment>
              <p style={{ fontSize: 13, color: "var(--muted-foreground)", margin: 0 }}>You'll scan a key into Google Authenticator, Microsoft Authenticator, 1Password or any TOTP app, then confirm with a 6-digit code.</p>
              <Button full onClick={begin} disabled={busy}>{busy ? "Starting…" : "Start setup"}</Button>
            </React.Fragment>
          )}
          {step === "code" && (
            <React.Fragment>
              <div style={{ fontSize: 13 }}>Add this key to your authenticator app:</div>
              <code style={{ display: "block", padding: "10px 12px", background: "var(--secondary)", borderRadius: "var(--radius-md)", fontSize: 14, letterSpacing: ".08em", wordBreak: "break-all" }}>{secret || "(key unavailable)"}</code>
              {otpauth && <a href={otpauth} style={{ fontSize: 12.5, color: "var(--primary-ink)" }}>Open in authenticator app</a>}
              <label style={{ fontSize: 13, fontWeight: 500 }}>6-digit code</label>
              <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="123456"
                style={{ height: 42, border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: "0 12px", fontSize: 18, letterSpacing: ".2em", fontFamily: "var(--font-sans)" }} />
              <Button full onClick={verify} disabled={busy || code.length < 6}>{busy ? "Checking…" : "Turn on two-factor"}</Button>
            </React.Fragment>
          )}
          {step === "done" && (
            <React.Fragment>
              <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--status-accepted)", fontWeight: 600 }}><Icon name="check-check" size={16} />{doneTitle}</div>
              {backup.length > 0 && (
                <React.Fragment>
                  <div style={{ fontSize: 13 }}>Save these one-time backup codes somewhere safe — each works once if you lose your phone:</div>
                  <code style={{ display: "block", padding: "10px 12px", background: "var(--secondary)", borderRadius: "var(--radius-md)", fontSize: 13, lineHeight: 1.7 }}>{backup.join("   ")}</code>
                </React.Fragment>
              )}
              <Button full onClick={onDone}>Done</Button>
            </React.Fragment>
          )}
          {err && <div style={{ fontSize: 12.5, color: "var(--destructive)" }}>{err}</div>}
        </div>
      } />
  );
}

// This device's Web Push state (DT.pushStatus): granted / default / denied /
// ios-home-screen (iPhone Safari tab — push needs the Home Screen app) /
// ios-update / unsupported.
function dtReadPush() {
  try { return window.DT && DT.pushStatus ? DT.pushStatus() : ((typeof Notification !== "undefined" && Notification.permission) || "unsupported"); } catch (e) { return "unsupported"; }
}

// ---- one-time "Turn on alerts" card (A.CON-SHO-62 / A.CON-NEE-1) -----------
// The app never asks for notification permission by itself. Instead, signed in
// on a device that CAN take Web Push but has not been asked yet, this card
// offers it once; its button calls a.enablePush() synchronously inside the tap
// (what WebKit requires for the prompt to appear, and what keeps Chrome from
// auto-blocking an unprompted request). Dismissed, answered (allowed or
// blocked) or turned on, it never shows again on this device — Settings →
// Push notifications remains. In an iPhone/iPad Safari TAB (no Web Push until
// DocTurn is on the Home Screen) it explains Add to Home Screen instead, once
// the install banner (which says the same) is out of the way.
const ALERTS_CARD_KEY = "dt_alerts_card_done";
// Findings 55 / 88: while the SERVER says this person has no device that will
// alert them with the app closed, the card comes back every day (dismissing
// it hides it until tomorrow on this device) instead of once ever.
const ALERTS_CARD_DAY_KEY = "dt_alerts_card_day";
function dtToday() { const d = new Date(); return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate(); }
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode: shows again next time */ } }
function EnableAlertsCard() {
  const st = useStore();
  const a = useActions();
  const [status, setStatus] = React.useState(dtReadPush);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState(() => lsGet(ALERTS_CARD_KEY) === "1");
  const [snoozed, setSnoozed] = React.useState(() => lsGet(ALERTS_CARD_DAY_KEY) === dtToday());
  const [flash, setFlash] = React.useState(null); // short confirmation after "Turn on"
  React.useEffect(() => {
    // Permission can change in system settings while the app is backgrounded.
    const on = () => { if (document.visibilityState === "visible") setStatus(dtReadPush()); };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  React.useEffect(() => {
    if (!flash) return undefined;
    const t = setTimeout(() => setFlash(null), 4000);
    return () => clearTimeout(t);
  }, [flash]);
  const role = st.session && st.session.role;
  // The server's answer to "will I be alerted with the app closed?", re-read
  // after sign-in and after this device turns alerts on.
  React.useEffect(() => { if (role && role !== "developer" && a.loadMyAlerts) a.loadMyAlerts(); }, [role, st.session && st.session.user]);
  if (!role || role === "developer") return null; // platform operators get no clinical alerts
  // Push switched off for the org (Settings → Integrations): the server refuses
  // device registration, so never offer it.
  if (window.DT && DT.moduleOn && !DT.moduleOn("integration.push")) return null;
  const finish = () => { lsSet(ALERTS_CARD_KEY, "1"); lsSet(ALERTS_CARD_DAY_KEY, dtToday()); setDone(true); setSnoozed(true); };
  // Nobody can reach this person with the app closed (the server's record).
  const unreachable = !!(st.myAlerts && st.myAlerts.status && st.myAlerts.status !== "on" && st.myAlerts.pushReady !== false);
  if (flash) {
    return (
      <div data-alerts-card="done" role="status" style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", background: "var(--status-accepted-bg)", borderBottom: "1px solid var(--status-accepted-rim)", color: "var(--status-accepted-fg)", fontSize: 13, fontWeight: 600 }}>
        <Icon name="bell-ring" size={18} color="var(--status-accepted-fg)" />{flash}
      </div>
    );
  }
  if (status === "shell" || (window.DT && DT.shell)) return null; // the native app asks for itself
  const iosTab = status === "ios-home-screen" && lsGet("dt_install_dismissed") === "1";
  if (unreachable) {
    if (snoozed) return null;
    // An iPhone Safari tab: the install banner says "Add to Home Screen"
    // first; this card explains alerts once that banner is out of the way.
    if (status === "ios-home-screen" && !iosTab) return null;
  } else {
    if (done) return null;
    if (status !== "default" && status !== "error" && !iosTab) return null;
  }
  // Unreachable on a device that cannot turn alerts on here: say what to do instead.
  const stuck = unreachable && status !== "default" && status !== "error" && !iosTab;
  const turnOn = () => {
    if (!a.enablePush || busy) return;
    const pending = a.enablePush(); // first thing in the tap — no await before it
    setBusy(true);
    Promise.resolve(pending).then((res) => {
      const now = res || dtReadPush();
      setStatus(now);
      if (now === "granted") { finish(); setFlash("Alerts are on for this device."); if (a.loadMyAlerts) setTimeout(() => a.loadMyAlerts(), 1500); }
      else if (now === "denied") finish(); // answered; Settings explains how to allow it later
    }, () => setStatus("error")).finally(() => setBusy(false));
  };
  const title = stuck ? (st.myAlerts.status === "failing" ? "Your alerts are not getting through" : "You won't get STAT alerts when DocTurn is closed")
    : iosTab ? "STAT alerts need the Home Screen app" : status === "error" ? "Couldn't turn alerts on" : "Turn on STAT alerts";
  const sub = stuck
    ? (status === "denied" ? "Notifications are blocked for DocTurn here. Allow them in this browser's or phone's settings, or turn alerts on in DocTurn on your phone." : "Open DocTurn on your phone and turn alerts on there.")
    : iosTab
    ? "Share → Add to Home Screen (iOS 16.4+), open DocTurn from there, then turn alerts on."
    : status === "error" ? "Check your connection and try again." : "Even when DocTurn is closed.";
  return (
    <div data-alerts-card={stuck ? "unreachable" : iosTab ? "ios" : "offer"} data-alerts-persistent={unreachable ? "yes" : undefined} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 6px 6px 16px", background: "var(--primary-tint)", borderBottom: "1px solid var(--status-active-rim)", color: "var(--status-active-fg)" }}>
      <Icon name="bell-ring" size={18} color="var(--primary-ink)" />
      <div style={{ flex: 1, minWidth: 0, lineHeight: 1.3 }}>
        <div style={{ fontSize: 13, fontWeight: 700 }}>{title}</div>
        <div style={{ fontSize: 12, fontWeight: 500 }}>{sub}</div>
      </div>
      {!iosTab && !stuck && (
        <button type="button" data-alerts-enable onClick={turnOn} disabled={busy}
          style={{ flex: "none", minHeight: 44, padding: "0 14px", borderRadius: "var(--radius-md)", border: "none", background: "var(--primary)", color: "var(--primary-foreground)", fontWeight: 700, fontSize: 13, cursor: busy ? "default" : "pointer", fontFamily: "var(--font-sans)", opacity: busy ? 0.7 : 1 }}>
          {busy ? "Turning on…" : "Turn on"}
        </button>
      )}
      <button type="button" data-alerts-dismiss onClick={finish} title={unreachable ? "Not today" : "Dismiss"} aria-label={unreachable ? "Hide until tomorrow" : "Dismiss alerts suggestion"}
        style={{ flex: "none", width: 44, height: 44, borderRadius: "var(--radius-md)", border: "none", background: "transparent", color: "var(--status-active-fg)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <Icon name="x" size={16} color="var(--status-active-fg)" />
      </button>
    </div>
  );
}

// A 44px action button that carries data-* hooks (Button does not forward them).
function ShiftBtn({ primary, onClick, disabled, children, ...rest }) {
  return (
    <button type="button" onClick={disabled ? undefined : onClick} aria-disabled={disabled ? "true" : undefined} {...rest}
      style={{ minHeight: 44, padding: "0 16px", borderRadius: "var(--radius-md)", fontSize: 14, fontWeight: 600, fontFamily: "var(--font-sans)", whiteSpace: "nowrap", flex: "none",
        cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1,
        border: primary ? "1px solid var(--primary)" : "1px solid var(--border)", background: primary ? "var(--primary)" : "var(--card)", color: primary ? "var(--primary-foreground)" : "var(--foreground)" }}>
      {children}
    </button>
  );
}

// End shift confirm (PerfectServe parity #4, module shift.handoff). States the
// server's rule before the one POST /api/shift/end: accepted patients stay
// with you (never re-routed); pending requests go to the covering provider you
// pick — required while any are pending, and they must be on shift. DND and
// the away message are offered only while messaging.dnd is on.
function EndShiftDialog({ status, onClose }) {
  const st = useStore();
  const a = useActions();
  const on = (id) => (window.DT && DT.moduleOn ? DT.moduleOn(id) : true);
  const pending = (status && status.pendingCount) || 0;
  const accepted = (status && status.acceptedCount) || 0;
  const meId = st.me && st.me.id;
  const [cover, setCover] = React.useState(status && status.coveringUserId != null ? status.coveringUserId : null);
  const [dnd, setDnd] = React.useState(false);
  const [away, setAway] = React.useState((status && status.awayMessage) || "");
  const [q, setQ] = React.useState("");
  const dndOn = on("messaging.dnd");
  // Pending requests can only be handed to someone in the rotation who is on
  // shift (the server refuses anyone else); with none pending, any colleague.
  const people = (st.directory || []).filter((d) => d.id !== meId && (!pending || d.working) &&
    (!q || (d.name || "").toLowerCase().includes(q.toLowerCase())));
  const coverValid = cover == null || people.some((d) => d.id === cover) || !pending;
  const canEnd = !st.shiftSaving && (!pending || (cover != null && coverValid));
  const plural = (n, w) => n + " " + w + (n === 1 ? "" : "s");
  function submit() {
    if (!canEnd) return;
    Promise.resolve(a.endShift({ coveringUserId: cover, dnd: dndOn && dnd, awayMessage: dndOn ? away : undefined }))
      .then((r) => { if (r && r.ok) onClose(); });
  }
  return (
    <Modal title="End shift" subtitle="Takes you off shift — round-robin stops sending you new admissions." icon="log-out" onClose={onClose}
      children={
        <div data-end-shift-dialog style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div data-shift-rule style={{ fontSize: 13.5, lineHeight: 1.45, padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--secondary)" }}>
            <b>Accepted patients stay with you</b> — ending a shift never re-routes them{accepted ? " (" + plural(accepted, "accepted patient") + " on your census)" : ""}. While you are off shift, the colleague you name can discharge them, update their hand-off notes and message their team.
            {pending
              ? <span> You have <b data-shift-pending>{plural(pending, "pending request")}</b>: {pending === 1 ? "it goes" : "they go"} to the covering provider you choose, who must be on shift.</span>
              : <span> You have no pending requests.</span>}
          </div>
          <div style={{ fontSize: 13, fontWeight: 600 }}>Covering provider{pending ? " (required)" : " (optional)"}</div>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search colleagues…" aria-label="Search colleagues"
            style={{ fontSize: 16, minHeight: 44, padding: "0 12px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", fontFamily: "inherit", width: "100%", boxSizing: "border-box" }} />
          <div style={{ maxHeight: 220, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
            {people.map((d) => (
              <button key={d.id} type="button" data-shift-cover={d.id} aria-pressed={cover === d.id} onClick={() => setCover(cover === d.id && !pending ? null : d.id)}
                style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, padding: "6px 10px", borderRadius: "var(--radius-md)", border: "1px solid " + (cover === d.id ? "var(--primary)" : "var(--border)"), background: cover === d.id ? "var(--primary-tint)" : "var(--card)", cursor: "pointer", textAlign: "left", fontFamily: "inherit" }}>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>{d.name}</span>
                  <span style={{ display: "block", fontSize: 12, color: "var(--muted-foreground)" }}>{d.specialty || "Provider"}{d.working ? " · on shift" : " · off shift"}</span>
                </span>
                {cover === d.id && <Icon name="check" size={16} color="var(--primary-ink)" />}
              </button>
            ))}
            {people.length === 0 && <div data-shift-no-cover style={{ padding: 12, fontSize: 13, color: "var(--muted-foreground)", textAlign: "center" }}>{pending ? "Nobody else in the rotation is on shift, so your pending requests cannot be handed over yet." : "No colleagues found."}</div>}
          </div>
          {dndOn && (
            <React.Fragment>
              <label style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, fontSize: 14, cursor: "pointer" }}>
                <input type="checkbox" data-shift-dnd checked={dnd} onChange={(e) => setDnd(e.target.checked)} style={{ width: 22, height: 22 }} />
                Turn on do not disturb{cover != null ? " — messages forward to your covering provider" : ""}
              </label>
              <input value={away} onChange={(e) => setAway(e.target.value.slice(0, 280))} placeholder="Away message (optional)" aria-label="Away message" data-shift-away
                style={{ fontSize: 16, minHeight: 44, padding: "0 12px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", fontFamily: "inherit", width: "100%", boxSizing: "border-box" }} />
            </React.Fragment>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
            <ShiftBtn onClick={onClose}>Cancel</ShiftBtn>
            <ShiftBtn primary onClick={submit} disabled={!canEnd} data-shift-confirm>{st.shiftSaving ? "Ending…" : "End shift"}</ShiftBtn>
          </div>
        </div>
      } />
  );
}

// PIN unlock (PerfectServe parity #7, module security.pin). Set / change is
// ONE PUT /api/security/pin with the account password re-entered — the server
// checks it and stores a scrypt hash; nothing about the PIN is kept here.
function PinDialog({ changing, onClose }) {
  const a = useActions();
  const [pw, setPw] = React.useState("");
  const [pin, setPin] = React.useState("");
  const [pin2, setPin2] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const digits = (v) => v.replace(/\D/g, "").slice(0, 8);
  const mismatch = pin2.length > 0 && pin !== pin2;
  const ok = pw && pin.length >= 4 && pin === pin2 && !busy;
  function submit() {
    if (!ok) return;
    setBusy(true);
    Promise.resolve(a.setPin(pw, pin)).then((done) => { if (done) onClose(); else setPw(""); }).finally(() => setBusy(false));
  }
  const pinInput = { type: "password", inputMode: "numeric", pattern: "[0-9]*", autoComplete: "off", maxLength: 8 };
  return (
    <Modal title={changing ? "Change PIN" : "Set a PIN"} subtitle="A PIN re-opens this account after you lock it. It is not a sign-in." icon="key-round" onClose={onClose}
      children={
        <div data-pin-dialog style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: 13.5, lineHeight: 1.45, padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--secondary)" }}>
            4–8 digits, not one repeated digit or a straight run like 1234. Checked by the DocTurn server; <b>five wrong PINs and the password is required</b>. The idle auto-lock still signs you out — the PIN only re-opens a lock you started, within 15 minutes.
          </div>
          <Field label="Your password" type="password" value={pw} onChange={setPw} autoComplete="current-password" inputProps={{ "data-pin-password": "" }} />
          <Field label={changing ? "New PIN" : "PIN"} value={pin} onChange={(v) => setPin(digits(v))} inputProps={{ ...pinInput, "data-pin-new": "" }} />
          <Field label="PIN again" value={pin2} onChange={(v) => setPin2(digits(v))} error={mismatch ? "The PINs do not match." : undefined} inputProps={{ ...pinInput, "data-pin-confirm": "" }} />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
            <ShiftBtn onClick={onClose}>Cancel</ShiftBtn>
            <ShiftBtn primary onClick={submit} disabled={!ok} data-pin-save>{busy ? "Saving…" : changing ? "Change PIN" : "Set PIN"}</ShiftBtn>
          </div>
        </div>
      } />
  );
}

// Priority alert sounds (PerfectServe parity #8, module messaging.alertSounds).
// The tone per priority is stored on the server (one PUT per change, the row
// shows the server's answer); THIS open app plays it — WebAudio, no files.
const TONE_LABEL = { siren: "Siren", alarm: "Alarm", chime: "Chime", ping: "Ping", soft: "Soft", none: "None (silent)" };
const SOUND_ROWS = [["stat", "STAT", "var(--status-rejected)"], ["urgent", "Urgent", "var(--status-pending)"], ["routine", "Routine", "var(--foreground)"]];
function AlertSounds({ prefs }) {
  const a = useActions();
  const [busy, setBusy] = React.useState(null);
  const tones = (prefs.sounds && prefs.sounds.length ? prefs.sounds : Object.keys(TONE_LABEL));
  const change = (pr, tone) => {
    if (busy || prefs[pr] === tone) return;
    setBusy(pr);
    Promise.resolve(a.setSoundPref(pr, tone)).finally(() => setBusy(null));
  };
  return (
    <SettingsGroup title="Alert sounds">
      <div data-sound-label style={{ display: "flex", gap: 10, alignItems: "flex-start", padding: "10px 14px", fontSize: 12.5, lineHeight: 1.45, color: "var(--muted-foreground)" }}>
        <Icon name="volume-2" size={16} color="var(--muted-foreground)" style={{ flex: "none", marginTop: 1 }} />
        <span>In-app sound — iPhone lock-screen notifications use the system sound. Plays only while DocTurn is open on this device (not while do not disturb is on), for messages from others.</span>
      </div>
      {SOUND_ROWS.map(([pr, label, color]) => (
        <div key={pr} data-sound-row={pr} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--card)" }}>
          <span style={{ flex: "1 1 90px", minWidth: 0, fontSize: 14, fontWeight: 700, color }}>{label}</span>
          <select aria-label={label + " sound"} data-sound-select={pr} value={prefs[pr]} disabled={!!busy} onChange={(e) => change(pr, e.target.value)}
            style={{ flex: "1 1 140px", minWidth: 0, maxWidth: 220, minHeight: 44, fontSize: 16, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", fontFamily: "inherit", color: "var(--foreground)" }}>
            {tones.map((t) => <option key={t} value={t}>{TONE_LABEL[t] || t}</option>)}
          </select>
          <ShiftBtn data-sound-preview={pr} aria-label={"Preview " + label + " sound"} disabled={prefs[pr] === "none"} onClick={() => a.previewSound(prefs[pr])}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Icon name="play" size={14} />Preview</span>
          </ShiftBtn>
        </div>
      ))}
    </SettingsGroup>
  );
}

// Quick responses (PerfectServe parity #6, module messaging.templates). The
// user's PERSONAL templates — the same rows the composer's Templates picker
// and phone chips insert — managed here; there is no second store. Every
// write is one server call followed by a re-read, so the list is the
// server's. The organization's templates are shown read-only (directors
// manage those from the composer's Templates picker).
const QR_PRIORITY = { routine: ["Routine", "var(--muted-foreground)"], urgent: ["Urgent", "var(--status-pending)"], stat: ["STAT", "var(--status-rejected)"] };
function QuickResponses() {
  const st = useStore();
  const a = useActions();
  const on = (id) => (window.DT && DT.moduleOn ? DT.moduleOn(id) : true);
  const modOn = on("messaging.templates");
  const prioOn = on("messaging.priority");
  const [loaded, setLoaded] = React.useState(false);
  const [editing, setEditing] = React.useState(null); // null | "new" | template id
  const [form, setForm] = React.useState({ title: "", body: "", priority: "routine" });
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (!modOn || !a.listTemplates) return;
    Promise.resolve(a.listTemplates()).finally(() => setLoaded(true));
  }, [modOn]);
  const all = st.templates || [];
  const mine = all.filter((t) => t.scope === "mine");
  const org = all.filter((t) => t.scope !== "mine");
  const startNew = () => { setForm({ title: "", body: "", priority: "routine" }); setEditing("new"); };
  const startEdit = (t) => { setForm({ title: t.title, body: t.body, priority: t.priority || "routine" }); setEditing(t.id); };
  const save = () => {
    const title = form.title.trim(), body = form.body.trim();
    if (!title || !body || busy) return;
    setBusy(true);
    const priority = prioOn ? form.priority : "routine";
    const p = editing === "new"
      ? a.createTemplate({ title, body, priority, scope: "mine" })
      : a.updateTemplate(editing, { title, body, priority });
    Promise.resolve(p).then((r) => { if (r) setEditing(null); }).finally(() => setBusy(false));
  };
  const remove = (t) => {
    if (busy || !window.confirm('Delete the quick response "' + t.title + '"?')) return;
    setBusy(true);
    Promise.resolve(a.deleteTemplate(t.id)).finally(() => setBusy(false));
  };
  const pill = (pr) => <span style={{ fontSize: 12, fontWeight: 700, padding: "1px 7px", borderRadius: 4, color: QR_PRIORITY[pr] ? QR_PRIORITY[pr][1] : "var(--muted-foreground)", border: "1px solid var(--border)", flex: "none" }}>{QR_PRIORITY[pr] ? QR_PRIORITY[pr][0] : pr}</span>;
  const back = <ShiftBtn data-qr-back onClick={() => a.setNav("account")}><span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Icon name="arrow-left" size={15} />Settings</span></ShiftBtn>;
  if (!modOn) {
    return (
      <div data-quick-responses-page="off" style={{ maxWidth: 640 }}>
        <div style={{ marginBottom: 14 }}>{back}</div>
        <SettingsGroup title="Quick responses">
          <SettingsRow icon="message-square-text" title="Switched off for your organization" wrapSub sub="Message templates and quick responses are switched off by the DocTurn operator for your organization." />
        </SettingsGroup>
      </div>
    );
  }
  const row = (t, editable) => (
    <div key={t.id} data-qr-item={t.id} data-qr-scope={t.scope} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--card)", minWidth: 0 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{t.title}</span>
          {pill(t.priority || "routine")}
        </div>
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 2, overflowWrap: "anywhere" }}>{t.body}</div>
      </div>
      {editable && (
        <span style={{ display: "inline-flex", gap: 6, flex: "none" }}>
          <ShiftBtn data-qr-edit={t.id} aria-label={"Edit " + t.title} disabled={busy} onClick={() => startEdit(t)}><Icon name="pencil" size={15} /></ShiftBtn>
          <ShiftBtn data-qr-delete={t.id} aria-label={"Delete " + t.title} disabled={busy} onClick={() => remove(t)}><Icon name="trash-2" size={15} /></ShiftBtn>
        </span>
      )}
    </div>
  );
  return (
    <div data-quick-responses-page="on" style={{ maxWidth: 640 }}>
      <div style={{ marginBottom: 14 }}>{back}</div>
      <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginBottom: 14, lineHeight: 1.45 }}>
        Tap one above the message box (on a phone) or pick it from Templates to insert it into your message. Stored on the DocTurn server for your account — the same as your personal templates. Keep patient details out of them.
      </div>
      <SettingsGroup title="My quick responses">
        {!loaded && mine.length === 0 && <SettingsRow icon="loader" title="Loading…" />}
        {loaded && mine.length === 0 && editing !== "new" && <SettingsRow icon="message-square-text" title="None yet" wrapSub sub="Add the replies you send most — e.g. “On my way”, “Call me back”." />}
        {mine.map((t) => (editing === t.id ? null : row(t, true)))}
        {editing != null && (
          <div data-qr-form={editing === "new" ? "new" : editing} style={{ padding: "12px 14px", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 10 }}>
            <Field label="Title" value={form.title} onChange={(v) => setForm({ ...form, title: v })} placeholder="Shown on the chip, e.g. On my way" inputProps={{ maxLength: 120, "data-qr-title": "" }} />
            <Field label="Message" textarea rows={2} value={form.body} onChange={(v) => setForm({ ...form, body: v })} placeholder="The text inserted into your message. No patient details." inputProps={{ maxLength: 2000, "data-qr-body": "" }} />
            {prioOn && (
              <div role="radiogroup" aria-label="Priority" style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <span style={{ fontSize: 13, color: "var(--muted-foreground)", marginRight: 2 }}>Sets priority</span>
                {Object.keys(QR_PRIORITY).map((id) => (
                  <button key={id} type="button" role="radio" aria-checked={form.priority === id} data-qr-priority={id} onClick={() => setForm({ ...form, priority: id })}
                    style={{ minHeight: 44, minWidth: 44, padding: "0 12px", borderRadius: 99, cursor: "pointer", fontSize: 14, fontWeight: 700, fontFamily: "inherit",
                      color: form.priority === id ? "var(--on-status)" : QR_PRIORITY[id][1], background: form.priority === id ? QR_PRIORITY[id][1] : "transparent", border: "1px solid " + (form.priority === id ? QR_PRIORITY[id][1] : "var(--border)") }}>{QR_PRIORITY[id][0]}</button>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <ShiftBtn data-qr-cancel disabled={busy} onClick={() => setEditing(null)}>Cancel</ShiftBtn>
              <ShiftBtn primary data-qr-save disabled={busy || !form.title.trim() || !form.body.trim()} onClick={save}>{busy ? "Saving…" : editing === "new" ? "Add" : "Save"}</ShiftBtn>
            </div>
          </div>
        )}
        {editing == null && (
          <SettingsRow icon="plus" title="Add quick response" rowProps={{ "data-qr-add": "" }} onClick={startNew} />
        )}
      </SettingsGroup>
      {org.length > 0 && (
        <SettingsGroup title="From your organization">
          {org.map((t) => row(t, false))}
        </SettingsGroup>
      )}
    </div>
  );
}

/**
 * Settings → My devices. The person's own live sessions and registered alert
 * (push) devices, from the server, with self-service sign-out of one device or
 * of every OTHER device. A lost phone a person cannot reach themselves is an
 * administrator's remote wipe (People view); this is the half they run
 * themselves. No precise location is shown — we do not record it; a session is
 * labelled by platform/browser and when it was last active.
 */
function MyDevicesCard() {
  const st = useStore();
  const a = useActions();
  const d = st.myDevices || null;
  const [busy, setBusy] = React.useState("");
  React.useEffect(() => { if (a.loadMyDevices) a.loadMyDevices(); }, []);
  const fmt = (v) => { try { return v ? new Date(v).toLocaleString() : "—"; } catch (e) { return "—"; } };
  const deviceIcon = (p) => (p === "iPhone" || p === "iPad" || p === "Android" ? "smartphone" : "monitor");
  const signOutOne = (sidHash, current) => {
    if (busy) return;
    if (current && !window.confirm("Sign out THIS device? You'll need to sign in again here.")) return;
    setBusy(sidHash);
    Promise.resolve(a.signOutDevice && a.signOutDevice(sidHash)).finally(() => setBusy(""));
  };
  const signOutAll = () => {
    if (busy) return;
    if (!window.confirm("Sign out of every other device? This device stays signed in; anything else signed in as you ends now.")) return;
    setBusy("all");
    Promise.resolve(a.signOutOtherDevices && a.signOutOtherDevices()).finally(() => setBusy(""));
  };
  return (
    <SettingsGroup title="My devices">
      {!d && <SettingsRow icon="loader" title="Reading your devices from the server…" rowProps={{ "data-my-devices": "loading" }} />}
      {d && (d.sessions || []).map((s) => (
        <SettingsRow key={s.sidHash} icon={deviceIcon(s.platform)} wrapSub
          rowProps={{ "data-device-session": s.current ? "current" : "other" }}
          title={s.label + (s.current ? " · this device" : "")}
          sub={"Last active " + fmt(s.lastSeenAt)}
          right={<ShiftBtn data-device-signout={s.current ? "current" : "other"} disabled={busy === s.sidHash} onClick={() => signOutOne(s.sidHash, s.current)}>{busy === s.sidHash ? "…" : "Sign out"}</ShiftBtn>} />
      ))}
      {d && (d.pushDevices || []).map((p) => (
        <SettingsRow key={"push-" + p.id} icon="bell" wrapSub rowProps={{ "data-device-push": p.id }}
          title={"Alerts · " + p.platform}
          sub={"Registered " + fmt(p.createdAt) + (p.lastFailureAt ? " · last alert didn't get through" : "")} />
      ))}
      {d && (d.sessions || []).length > 1 && (
        <SettingsRow icon="log-out" title="Sign out all other devices" wrapSub rowProps={{ "data-device-signout-all": "" }}
          sub="Ends every other session; this device stays signed in."
          right={<ShiftBtn data-device-signout-all-btn disabled={busy === "all"} onClick={signOutAll}>{busy === "all" ? "Signing out…" : "Sign out"}</ShiftBtn>} />
      )}
    </SettingsGroup>
  );
}

function AccountSettings({ onLock }) {
  const st = useStore();
  const a = useActions();
  const role = (st.session && st.session.role) || "";
  const me = st.me || {};
  const [user, setUser] = React.useState(null);      // fresh /api/user (2FA state, org)
  const [mfaOpen, setMfaOpen] = React.useState(false);
  // This device's Web Push state (DT.pushStatus): granted / default / denied /
  // ios-home-screen (iPhone Safari tab — push needs the Home Screen app) /
  // unsupported; "error" after a failed attempt.
  const readPush = dtReadPush;
  const [pushState, setPushState] = React.useState(readPush);
  const [pushBusy, setPushBusy] = React.useState(false);
  const [standalone] = React.useState(() => { try { return (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true; } catch (e) { return false; } });
  const on = (id) => (window.DT && DT.moduleOn ? DT.moduleOn(id) : true);

  const refreshUser = React.useCallback(() => {
    try { fetch("/api/user", { credentials: "include" }).then((r) => (r.ok ? r.json() : null)).then((u) => { if (u) setUser(u); }).catch(() => {}); } catch (e) {}
  }, []);
  React.useEffect(() => { refreshUser(); }, [refreshUser]);

  const prefs = st.myPrefs || {};
  const dnd = !!(prefs.dnd);
  const coveringId = prefs.coveringUserId != null ? prefs.coveringUserId : null;
  const coveringPerson = coveringId == null ? null
    : [].concat(st.directory || [], st.providers || [], st.people || []).find((p) => p && (p.userId === coveringId || p.id === coveringId));
  const covering = coveringId == null ? null : (coveringPerson && coveringPerson.name) || "set";
  const isDirector = role === "director" || role === "er_director";
  const isClinical = role === "hospitalist" || role === "er_doctor";
  const myProv = st.myProvider || null;
  const shiftOn = on("shift.handoff");
  const shift = st.shiftStatus || null;
  const [endOpen, setEndOpen] = React.useState(false);
  // My shift truth (pending / accepted counts) from the server, re-read when
  // my On shift changes.
  React.useEffect(() => { if (shiftOn && myProv && a.loadShift) a.loadShift(); }, [shiftOn, !!myProv, myProv && myProv.working]);
  const reminderOn = on("messaging.unreadReminder");
  const reminder = st.reminderPrefs || null;
  React.useEffect(() => { if (reminderOn && a.loadReminderPrefs) a.loadReminderPrefs(); }, [reminderOn]);
  React.useEffect(() => { if (on("messaging.alertSounds") && !st.soundPrefs && a.loadSoundPrefs) a.loadSoundPrefs(); }, [on("messaging.alertSounds")]);
  // E2 session policy (module enterprise.sessionPolicy). The card is the
  // SERVER's: stored values, the values in force and the bounds it accepts.
  const policyOn = on("enterprise.sessionPolicy");
  const sessionPolicy = st.sessionPolicy || null;
  const [soeBusy, setSoeBusy] = React.useState(false);
  React.useEffect(() => { if (policyOn && a.loadSessionPolicy) a.loadSessionPolicy(); }, [policyOn]);
  const signOutEverywhere = () => {
    if (soeBusy || !a.signOutEverywhere) return;
    if (!window.confirm("Sign out of every other device? This device stays signed in; anything else signed in as you is ended now.")) return;
    setSoeBusy(true);
    Promise.resolve(a.signOutEverywhere()).finally(() => setSoeBusy(false));
  };
  // E2 single sign-on (module enterprise.sso): the director's connection.
  const ssoOn = on("enterprise.sso");
  React.useEffect(() => { if (ssoOn && role === "director" && a.loadSsoConnection) a.loadSsoConnection(); }, [ssoOn, role]);
  // E2 SCIM provisioning (module enterprise.scim): the director's bearer
  // tokens for their identity provider.
  const scimOn = on("enterprise.scim");
  React.useEffect(() => { if (scimOn && role === "director" && a.loadScimTokens) a.loadScimTokens(); }, [scimOn, role]);
  const pinOn = on("security.pin");
  const pinStatus = st.pinStatus || null;
  const [pinOpen, setPinOpen] = React.useState(false);
  const [pinBusy, setPinBusy] = React.useState(false);
  React.useEffect(() => { if (pinOn && a.loadPin) a.loadPin(); }, [pinOn]);
  const removePin = () => {
    if (pinBusy || !window.confirm("Remove your PIN? Unlocking will need your password.")) return;
    setPinBusy(true);
    Promise.resolve(a.removePin()).finally(() => setPinBusy(false));
  };

  // The ONLY place the app asks for notification permission (A.CON-SHO-62 /
  // A.CON-NEE-1): a.enablePush() runs synchronously inside this tap, which is
  // what WebKit requires for the prompt to appear.
  const enablePush = () => {
    if (!a.enablePush || pushBusy) return;
    const pending = a.enablePush();
    setPushBusy(true);
    Promise.resolve(pending).then((st) => setPushState(st || readPush()), () => setPushState("error")).finally(() => setPushBusy(false));
  };
  const PUSH_SUB = {
    granted: "On for this device — STAT and new-message alerts arrive even when the app is closed",
    default: "Get alerted when the app is closed",
    denied: "Blocked for this site — allow notifications for DocTurn in your browser or device settings, then come back",
    "ios-home-screen": "On iPhone and iPad, alerts work only in the Home Screen app (iOS 16.4+): tap Share → Add to Home Screen, open DocTurn from your Home Screen, then turn alerts on here",
    "ios-update": "Alerts for Home Screen apps need iOS 16.4 or later — update iOS in Settings → General → Software Update",
    unsupported: "Not supported by this browser",
    error: "Couldn't turn alerts on — check your connection and try again",
  };
  const pushOff = !on("integration.push");
  const pushRight = pushOff ? <Badge status="offline">Off</Badge>
    : pushState === "granted" ? <Badge status="accepted">On</Badge>
    : pushState === "default" || pushState === "error" ? <Button size="sm" onClick={enablePush} style={{ opacity: pushBusy ? 0.6 : 1 }}>{pushBusy ? "Turning on…" : "Turn on"}</Button>
    : null;

  return (
    <div style={{ maxWidth: 640 }}>
      {/* profile card */}
      <div style={{ display: "flex", alignItems: "center", gap: 14, padding: "14px 16px", background: "var(--card)", border: "1px solid var(--border)", borderRadius: "var(--radius-lg)", marginBottom: 18 }}>
        <Avatar initials={me.avatar} size={48} />
        <div style={{ minWidth: 0, flex: 1 }}>
          {/* Read-only: a clinician's name is identity data the organization
              manages (People / the director's provider edit) — there is no
              self-rename on the server (A.CON comms-account #2). */}
          <div data-profile-name style={{ fontSize: 16, fontWeight: 700, overflowWrap: "anywhere" }}>{me.name || ""}</div>
          <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", textTransform: "capitalize" }}>
            {role.replace(/_/g, " ")}{st.session && st.session.org ? " · " + st.session.org : ""}{user && user.username ? " · @" + user.username : ""}
          </div>
        </div>
      </div>

      {on("messaging.dnd") && (
        <SettingsGroup title="Availability">
          <SettingsRow icon="moon" title="Do not disturb" sub={dnd ? ("On" + (covering ? " · covering: " + covering : " · no covering provider set")) : "Off — you receive messages and on-call routing"}
            right={typeof DndButton === "function" ? <DndButton /> : null} />
          {typeof DndAwayMessageField === "function" && (
            <div style={{ padding: "10px 14px 12px", borderTop: "1px solid var(--border)" }}>
              <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginBottom: 6 }}>Away message senders see while you're unavailable</div>
              <DndAwayMessageField />
            </div>
          )}
        </SettingsGroup>
      )}

      {/* On shift = MY rotation profile's working flag on the server, the one
          round-robin reads (A.CON comms-account #1). The switch moves when
          the server answers. A hospitalist with no rotation profile (e.g. a
          PA on a care team) is told so instead of being given a switch. */}
      {/* End shift / Start shift (module shift.handoff) replaces the bare
          switch for anyone with a rotation profile — hospitalist or a
          director who takes patients: one server action that hands pending
          requests to a covering provider and never re-routes accepted ones. */}
      {shiftOn && myProv && (
        <SettingsGroup title="Rotation">
          <SettingsRow icon={myProv.working ? "log-out" : "log-in"} title={myProv.working ? "End shift" : "Start shift"} wrapSub
            rowProps={{ "data-shift-row": myProv.working ? "on" : "off" }}
            sub={myProv.working
              ? "On shift" + (shift && shift.pendingCount ? " · " + shift.pendingCount + " pending request" + (shift.pendingCount === 1 ? "" : "s") + " — a covering provider takes them when you end" : "") + ". Accepted patients stay with you."
              : "Off shift — round-robin skips you" + (prefs.dnd ? " · do not disturb is on (Start shift turns it off)" : "")}
            right={myProv.working
              ? <ShiftBtn data-shift-action="end" disabled={!!st.shiftSaving} onClick={() => { a.loadShift(); setEndOpen(true); }}>End shift</ShiftBtn>
              : <ShiftBtn primary data-shift-action="start" disabled={!!st.shiftSaving} onClick={() => a.startShift()}>{st.shiftSaving ? "Starting…" : "Start shift"}</ShiftBtn>} />
        </SettingsGroup>
      )}
      {endOpen && <EndShiftDialog status={shift} onClose={() => setEndOpen(false)} />}
      {!(shiftOn && myProv) && (role === "hospitalist" || myProv) && (myProv || st.isProvider === false) && (
        <SettingsGroup title="Rotation">
          {myProv
            ? <SettingsRow icon="activity" title="On shift" wrapSub rowProps={{ "data-onshift-row": myProv.working ? "on" : "off" }}
                sub={myProv.working
                  ? (myProv.inRotation ? "On shift — round-robin can send you new admissions" : "On shift — but a director has taken you out of the round-robin, so it skips you")
                  : "Off shift — round-robin skips you"}
                right={<Switch on={!!myProv.working} busy={!!st.myProviderSaving} onChange={() => a.toggleOnShift()} label="On shift" />} />
            : <SettingsRow icon="activity" title="Not in the rotation" wrapSub rowProps={{ "data-onshift-row": "none" }}
                sub="You have no rotation profile, so round-robin never sends you admissions. A director adds you to the rotation." />}
        </SettingsGroup>
      )}

      <SettingsGroup title="Notifications">
        <SettingsRow icon="bell" title="Push notifications" wrapSub rowProps={{ "data-push-row": pushState }}
          sub={pushOff ? "Switched off for your organization — a director can turn push notifications back on in Settings → Integrations" : (PUSH_SUB[pushState] || PUSH_SUB.default)}
          right={pushRight} />
        {/* Unread-message reminder (module messaging.unreadReminder): stored
            on the server, sent by the server's sweep — content-free, never
            while DND. The row says when a push could not reach this device. */}
        {on("messaging.unreadReminder") && reminder && (
          <React.Fragment>
            <SettingsRow icon="bell-ring" title="Unread-message reminder" wrapSub rowProps={{ "data-reminder-row": reminder.enabled ? "on" : "off" }}
              sub={(reminder.enabled
                  ? "On — a push every " + reminder.intervalMin + " min while messages stay unread (not while do not disturb is on). The push says only that you have unread messages."
                  : "Off — no reminders. Turn on to get a content-free push while messages stay unread.") +
                (pushOff ? " Push is switched off for your organization, so no reminder can reach you." : reminder.enabled && pushState !== "granted" ? " Push is not on for this device — turn on Push notifications above to receive it here." : "")}
              right={<Switch on={!!reminder.enabled} busy={!!st.reminderSaving} onChange={() => a.setReminderPrefs(!reminder.enabled, reminder.intervalMin)} label="Unread-message reminder" />} />
            {reminder.enabled && (
              <div data-reminder-intervals style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "8px 14px 12px 60px", borderTop: "1px solid var(--border)" }}>
                <span style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginRight: 4 }}>Remind every</span>
                {(reminder.intervals || [5, 10, 15, 30]).map((n) => (
                  <button key={n} type="button" data-reminder-interval={n} aria-pressed={reminder.intervalMin === n}
                    onClick={() => (st.reminderSaving || reminder.intervalMin === n ? null : a.setReminderPrefs(true, n))}
                    style={{ minWidth: 44, minHeight: 44, padding: "0 12px", borderRadius: "var(--radius-md)", fontSize: 14, fontWeight: 600, fontFamily: "var(--font-sans)", cursor: "pointer",
                      border: "1px solid " + (reminder.intervalMin === n ? "var(--primary)" : "var(--border)"), background: reminder.intervalMin === n ? "var(--primary-tint)" : "var(--card)", color: reminder.intervalMin === n ? "var(--primary-ink)" : "var(--foreground)" }}>
                    {n} min
                  </button>
                ))}
              </div>
            )}
          </React.Fragment>
        )}
        {/* Quick responses = my personal message templates (messaging.templates). */}
        {on("messaging.templates") && (
          <SettingsRow icon="message-square-text" title="Quick responses" wrapSub rowProps={{ "data-qr-row": "" }}
            sub="Your saved replies — one tap inserts them above the message box"
            onClick={() => a.setNav("quick-responses")} />
        )}
        <SettingsRow icon="smartphone" title={standalone ? "Installed on this device" : "Install as an app"}
          sub={standalone ? "Running as a home-screen app" : "iPhone: Share → Add to Home Screen · Android: Install app"} />
      </SettingsGroup>

      {on("messaging.alertSounds") && st.soundPrefs && <AlertSounds prefs={st.soundPrefs} />}

      <SettingsGroup title="Security">
        <SettingsRow icon="key-round" title="Change password" sub="Choose a new password for your account" right={typeof ChangePasswordButton === "function" ? <ChangePasswordButton /> : null} />
        <SettingsRow icon="shield-check" title="Two-factor authentication"
          sub={user ? (user.twoFactorEnabled ? "On — authenticator app" : "Off — recommended for every clinical account") : "Checking…"}
          right={user && user.twoFactorEnabled
            ? <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><Badge status="accepted">On</Badge><Button size="sm" variant="outline" onClick={() => setMfaOpen(true)}>Manage</Button></span>
            : <Button size="sm" variant="outline" onClick={() => setMfaOpen(true)}>Set up</Button>} />
        {pinOn && (
          <SettingsRow icon="key-round" title="PIN unlock" wrapSub rowProps={{ "data-pin-row": pinStatus ? (pinStatus.set ? "set" : "unset") : "loading" }}
            sub={!pinStatus ? "Checking…" : pinStatus.set ? "On — your PIN re-opens a locked session; 5 wrong PINs require the password" : "Off — set a 4–8 digit PIN to re-open a locked session"}
            right={pinStatus && (pinStatus.set
              ? <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}><ShiftBtn data-pin-change onClick={() => setPinOpen(true)}>Change</ShiftBtn><ShiftBtn data-pin-remove disabled={pinBusy} onClick={removePin}>Remove</ShiftBtn></span>
              : <ShiftBtn data-pin-set onClick={() => setPinOpen(true)}>Set PIN</ShiftBtn>)} />
        )}
        {onLock && <SettingsRow icon="lock" title="Lock app now" sub={pinOn && pinStatus && pinStatus.set ? "Require your PIN or password to continue" : "Require your password to continue"} onClick={onLock} />}
        {/* E2: ends every OTHER session of mine — the server does it, on every
            device, and this one is re-stamped so it keeps working. */}
        {policyOn && (
          <SettingsRow icon="log-out" title="Sign out everywhere else" wrapSub rowProps={{ "data-sign-out-everywhere": "" }}
            sub="Ends your sessions on every other device and browser. This device stays signed in."
            right={<ShiftBtn data-soe-action disabled={soeBusy} onClick={signOutEverywhere}>{soeBusy ? "Signing out…" : "Sign out"}</ShiftBtn>} />
        )}
      </SettingsGroup>
      {/* My devices — the person's own sessions + alert devices, with
          self-service sign-out. Baseline for everyone; the lost-phone wipe a
          person can't run themselves is the administrator's (People view). */}
      <MyDevicesCard />
      {/* Session policy — the organization's, a director's to set. Every
          control sends ONE request and shows the server's answer. */}
      {policyOn && isDirector && role === "director" && <SessionPolicyCard policy={sessionPolicy} saving={!!st.sessionPolicySaving} />}
      {/* Single sign-on — the hospital's own identity provider. */}
      {ssoOn && role === "director" && <SsoCard conn={st.ssoConnection} saving={!!st.ssoSaving} testing={!!st.ssoTesting} test={st.ssoTest} />}
      {/* SCIM provisioning — the identity provider's bearer tokens. */}
      {scimOn && role === "director" && <ScimCard scim={st.scim} />}
      {pinOpen && <PinDialog changing={!!(pinStatus && pinStatus.set)} onClose={() => setPinOpen(false)} />}
      {/* My mobile number, for text alerts (finding 87) — webapp/DirectorSetup.jsx. */}
      {typeof MyPhoneCard === "function" && <div style={{ marginTop: 14 }}><MyPhoneCard /></div>}

      {isDirector && (
        <SettingsGroup title="Organization">
          <SettingsRow icon="sliders-horizontal" title="Organization settings" sub="Rotation, timeouts, retention, consult services" onClick={() => a.setNav("settings")} />
          {on("platform.appearance") && <SettingsRow icon="palette" title="Appearance" sub="Colours, branding, navigation" onClick={() => a.setNav("appearance")} />}
          <SettingsRow icon="shield-check" title="Compliance monitor" sub="Live control checks and evidence" onClick={() => a.setNav("compliance-monitor")} />
        </SettingsGroup>
      )}
      {isClinical && (
        <SettingsGroup title="More">
          <SettingsRow icon="shield-check" title="My audit trail" sub="What you did and which records you opened, from the server" onClick={() => a.setNav("compliance")} />
        </SettingsGroup>
      )}

      <SettingsGroup title="Session">
        <SettingsRow icon="log-out" title="Sign out" sub="Ends this session on this device" rowProps={{ "data-account-signout": "" }} onClick={() => a.logout && a.logout()} />
      </SettingsGroup>

      {mfaOpen && <TwoFactorSetup enrolled={!!(user && user.twoFactorEnabled)} onDone={() => { setMfaOpen(false); refreshUser(); }} onCancel={() => setMfaOpen(false)} />}
    </div>
  );
}

/**
 * Settings → Security → Session policy (E2, module enterprise.sessionPolicy).
 * Three choices, each one PUT, each read back from the server:
 *   • idle timeout — how long a session may sit idle before the server ends it;
 *   • sessions per person — the oldest is ended when a new one arrives;
 *   • maximum session length — however much traffic the session has.
 * "Platform default" clears a value; "Back to the default" clears all three.
 */
function SessionPolicyCard({ policy, saving }) {
  const a = useActions();
  if (!policy) {
    return (
      <SettingsGroup title="Session policy">
        <SettingsRow icon="timer" title="Session policy" wrapSub rowProps={{ "data-session-policy": "loading" }} sub="Reading your organization's policy from the server…" />
      </SettingsGroup>
    );
  }
  const lim = policy.limits || {};
  const eff = policy.effective || {};
  const stored = policy.policy || {};
  const idleChoices = [5, 10, 15, 30, 60, 120, 240, 480].filter((n) => (!lim.idleMinutes || (n >= lim.idleMinutes.min && n <= lim.idleMinutes.max)));
  const concChoices = [1, 2, 3, 5, 10, 20].filter((n) => (!lim.maxConcurrent || (n >= lim.maxConcurrent.min && n <= lim.maxConcurrent.max)));
  const hourChoices = [1, 4, 8, 12, 24, 72, 168, 720].filter((n) => (!lim.absoluteHours || (n >= lim.absoluteHours.min && n <= lim.absoluteHours.max)));
  const save = (key, raw) => {
    if (saving) return;
    const v = raw === "" ? null : Number(raw);
    a.saveSessionPolicy(Object.assign({}, { [key]: v }));
  };
  const picker = (key, value, choices, unitLabel, defaultLabel) => (
    <select data-session-policy-field={key} value={value == null ? "" : String(value)} disabled={saving}
      onChange={(e) => save(key, e.target.value)}
      style={{ minHeight: 44, fontSize: 16, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "inherit", maxWidth: 190 }}>
      <option value="">{defaultLabel}</option>
      {choices.map((n) => <option key={n} value={n}>{n} {unitLabel}{n === 1 ? "" : "s"}</option>)}
    </select>
  );
  return (
    <SettingsGroup title="Session policy">
      <SettingsRow icon="timer" title="Idle timeout" wrapSub rowProps={{ "data-session-policy": "on" }}
        sub={"The server signs a session out after " + eff.idleMinutes + " minutes without a request. " + (stored.idleMinutes == null ? "This is the platform default." : "Set for your organization.")}
        right={picker("idleMinutes", stored.idleMinutes, idleChoices, "minute", "Platform default (" + ((lim.idleMinutes && lim.idleMinutes.default) || 15) + " min)")} />
      <SettingsRow icon="users" title="Sessions per person" wrapSub
        sub={eff.maxConcurrent == null ? "No limit — a person may be signed in on as many devices as they like." : "At most " + eff.maxConcurrent + " at a time; signing in on another device ends the oldest, and that device is told why."}
        right={picker("maxConcurrent", stored.maxConcurrent, concChoices, "session", "No limit")} />
      <SettingsRow icon="hourglass" title="Maximum session length" wrapSub
        sub={eff.absoluteHours == null ? "No maximum — only the idle timeout ends a session." : "Every session ends " + eff.absoluteHours + " hour" + (eff.absoluteHours === 1 ? "" : "s") + " after it began, however much it is used."}
        right={picker("absoluteHours", stored.absoluteHours, hourChoices, "hour", "No maximum")} />
      {policy.stored && (
        <div style={{ padding: "10px 14px 12px", borderTop: "1px solid var(--border)" }}>
          <ShiftBtn data-session-policy-clear disabled={saving} onClick={() => a.clearSessionPolicy()}>Back to the default</ShiftBtn>
        </div>
      )}
    </SettingsGroup>
  );
}

/**
 * Settings → Security → SCIM provisioning (E2, module enterprise.scim).
 * The base URL the identity provider is pointed at, the tokens that exist
 * (label, created, last used, revoked) and the two actions. A new token is
 * shown ONCE, from the create response — it is never stored in the app.
 */
function ScimCard({ scim }) {
  const a = useActions();
  const [label, setLabel] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [fresh, setFresh] = React.useState(null);
  if (!scim) {
    return (
      <SettingsGroup title="SCIM provisioning">
        <SettingsRow icon="users" title="SCIM provisioning" wrapSub rowProps={{ "data-scim": "loading" }} sub="Reading your organization's tokens from the server…" />
      </SettingsGroup>
    );
  }
  const tokens = scim.tokens || [];
  const live = tokens.filter((t) => t.active);
  const create = () => {
    if (busy || !label.trim()) return;
    setBusy(true);
    Promise.resolve(a.createScimToken(label.trim()))
      .then((v) => { if (v && v.token) { setFresh(v); setLabel(""); } })
      .finally(() => setBusy(false));
  };
  const revoke = (t) => {
    if (busy || !window.confirm("Revoke \"" + t.label + "\"? Any connector using it stops working at once.")) return;
    setBusy(true);
    Promise.resolve(a.revokeScimToken(t.id)).finally(() => setBusy(false));
  };
  const when = (v) => (v ? ((window.dtFmt && window.dtFmt.dayLabel) ? window.dtFmt.dayLabel(v) : new Date(v).toLocaleDateString()) : null);
  return (
    <SettingsGroup title="SCIM provisioning">
      <SettingsRow icon="users" title="Your organization's SCIM endpoint" wrapSub rowProps={{ "data-scim": "on" }}
        sub={"Point your identity provider at this base URL and authenticate with a token below. It can create, update and deactivate accounts (" + (scim.assignableRoles || []).join(" / ") + "); directors stay DocTurn's to create."} />
      <div data-scim-base style={{ padding: "0 14px 12px 60px", fontSize: 12.5, overflowWrap: "anywhere" }}>
        <span className="ds-mono" style={{ fontWeight: 600 }}>{scim.baseUrl}</span>
      </div>
      {tokens.map((t) => (
        <SettingsRow key={t.id} icon={t.active ? "key-round" : "ban"} title={t.label} wrapSub rowProps={{ "data-scim-token": String(t.id), "data-scim-token-active": t.active ? "1" : "0" }}
          sub={(t.active ? "Active" : "Revoked" + (when(t.revokedAt) ? " " + when(t.revokedAt) : ""))
            + (when(t.createdAt) ? " · created " + when(t.createdAt) : "")
            + " · " + (t.lastUsedAt ? "last used " + when(t.lastUsedAt) : "never used")}
          right={t.active ? <ShiftBtn data-scim-revoke={t.id} disabled={busy} onClick={() => revoke(t)}>Revoke</ShiftBtn> : null} />
      ))}
      {tokens.length === 0 && (
        <SettingsRow icon="key-round" title="No token yet" wrapSub sub="Create one and paste it into your identity provider's DocTurn connector." />
      )}
      <div style={{ padding: "10px 14px 12px", borderTop: "1px solid var(--border)", display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <input data-scim-label value={label} onChange={(e) => setLabel(e.target.value)} placeholder="What it is for (e.g. Okta production)" maxLength={80}
          style={{ flex: "1 1 180px", minWidth: 0, minHeight: 44, fontSize: 16, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "inherit", boxSizing: "border-box" }} />
        <ShiftBtn primary data-scim-create disabled={busy || !label.trim() || live.length >= 5} onClick={create}>{busy ? "Creating…" : "Create token"}</ShiftBtn>
      </div>
      {live.length >= 5 && (
        <div style={{ padding: "0 14px 12px", fontSize: 12, color: "var(--muted-foreground)" }}>Five active tokens is the server's limit — revoke one to create another.</div>
      )}
      {fresh && (
        <div data-scim-new style={{ padding: "12px 14px", borderTop: "1px solid var(--border)", background: "var(--status-pending-bg)" }}>
          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>Copy this token now</div>
          <div className="ds-mono" data-scim-new-token style={{ fontSize: 12.5, overflowWrap: "anywhere", userSelect: "all", padding: "8px 10px", borderRadius: "var(--radius-md)", background: "var(--card)", border: "1px solid var(--border)" }}>{fresh.token}</div>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 6, lineHeight: 1.45 }}>
            DocTurn keeps only a hash of it and can never show it again. If it is lost, revoke it and create another.
          </div>
          <div style={{ marginTop: 8 }}><ShiftBtn data-scim-dismiss onClick={() => setFresh(null)}>Done</ShiftBtn></div>
        </div>
      )}
    </SettingsGroup>
  );
}

/**
 * Settings → Security → Single sign-on (E2, module enterprise.sso).
 * Everything here is the SERVER's: the redirect URI the hospital must
 * register, what is stored (never the client secret), the roles single
 * sign-on may grant, and a real "Test connection" whose answer comes from
 * the server actually fetching the issuer.
 */
function SsoCard({ conn, saving, testing, test }) {
  const a = useActions();
  const [form, setForm] = React.useState(null);
  const [open, setOpen] = React.useState(false);
  const [groupName, setGroupName] = React.useState("");
  const [groupRole, setGroupRole] = React.useState("hospitalist");
  React.useEffect(() => {
    if (!conn) return;
    setForm({
      issuer: conn.issuer || "",
      clientId: conn.clientId || "",
      clientSecret: "",
      claim: (conn.config && conn.config.claim) || (conn.defaults && conn.defaults.claim) || "groups",
      scopes: (conn.config && conn.config.scopes) || (conn.defaults && conn.defaults.scopes) || "openid profile email",
      defaultRole: (conn.config && conn.config.defaultRole) || "",
      map: Object.assign({}, (conn.config && conn.config.map) || {}),
      ssoRequired: !!conn.ssoRequired,
      enabled: conn.enabled !== false,
    });
  }, [conn && conn.issuer, conn && conn.clientId, conn && conn.ssoRequired, conn && conn.enabled, conn && JSON.stringify(conn.config || {})]);
  if (!conn || !form) {
    return (
      <SettingsGroup title="Single sign-on">
        <SettingsRow icon="building-2" title="Single sign-on" wrapSub rowProps={{ "data-sso-card": "loading" }} sub="Reading your organization's connection from the server…" />
      </SettingsGroup>
    );
  }
  const roles = conn.assignableRoles || [];
  const field = (key, label, props) => (
    <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--muted-foreground)" }}>
      {label}
      <input data-sso-field={key} value={form[key]} onChange={(e) => setForm(Object.assign({}, form, { [key]: e.target.value }))}
        {...(props || {})}
        style={{ minHeight: 44, fontSize: 16, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "inherit", width: "100%", boxSizing: "border-box" }} />
    </label>
  );
  const save = () => {
    if (saving) return;
    a.saveSsoConnection({
      issuer: form.issuer.trim(),
      clientId: form.clientId.trim(),
      ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
      ssoRequired: !!form.ssoRequired,
      enabled: !!form.enabled,
      config: { claim: form.claim.trim(), scopes: form.scopes.trim(), defaultRole: form.defaultRole || null, map: form.map },
    }).then((v) => { if (v) setForm(Object.assign({}, form, { clientSecret: "" })); });
  };
  const addGroup = () => {
    if (!groupName.trim()) return;
    setForm(Object.assign({}, form, { map: Object.assign({}, form.map, { [groupName.trim()]: groupRole }) }));
    setGroupName("");
  };
  const dropGroup = (g) => {
    const next = Object.assign({}, form.map);
    delete next[g];
    setForm(Object.assign({}, form, { map: next }));
  };
  const sub = conn.configured
    ? (conn.enabled === false ? "Configured but switched off — nobody can use it." : conn.ssoRequired ? "In use, and REQUIRED: your staff cannot sign in with a DocTurn password." : "In use — your staff may sign in through your identity provider or with their DocTurn password.")
    : "Not set up. Your staff sign in with their DocTurn passwords.";
  return (
    <SettingsGroup title="Single sign-on">
      <SettingsRow icon="building-2" title="Your identity provider (OIDC)" wrapSub rowProps={{ "data-sso-card": conn.configured ? "on" : "off" }}
        sub={sub}
        right={<ShiftBtn data-sso-edit onClick={() => setOpen(!open)}>{open ? "Close" : conn.configured ? "Edit" : "Set up"}</ShiftBtn>} />
      <div data-sso-redirect style={{ padding: "0 14px 12px 60px", fontSize: 12.5, lineHeight: 1.5, overflowWrap: "anywhere", color: "var(--muted-foreground)" }}>
        Register this redirect URI with your provider:{" "}
        <span className="ds-mono" style={{ fontWeight: 600, color: "var(--foreground)" }}>{conn.redirectUri}</span>
        {conn.insecureIssuersAllowed ? <React.Fragment><br />This server allows an <b>http://</b> issuer on its own machine (a test identity provider). Never on a server handling real patient data.</React.Fragment> : null}
      </div>
      {conn.configured && conn.secretReadable === false && (
        <div data-sso-unreadable style={{ padding: "0 14px 12px 60px", fontSize: 12.5, color: "var(--status-rejected)" }}>
          The stored client secret cannot be read on this server ({conn.unreadableReason === "no_key" ? "no INTEGRATION_KEY is set" : "it was encrypted with a different key"}). Save it again to repair the connection.
        </div>
      )}
      {open && (
        <div data-sso-form style={{ padding: "12px 14px", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 10 }}>
          {field("issuer", "Issuer URL", { placeholder: "https://your-hospital.okta.com", autoCapitalize: "none", autoCorrect: "off", spellCheck: false })}
          {field("clientId", "Client ID", { autoCapitalize: "none", autoCorrect: "off", spellCheck: false })}
          {field("clientSecret", conn.configured ? "Client secret (leave blank to keep the stored one)" : "Client secret", { type: "password", autoComplete: "new-password" })}
          {field("scopes", "Scopes", { autoCapitalize: "none", autoCorrect: "off", spellCheck: false })}
          {field("claim", "Claim carrying your groups", { autoCapitalize: "none", autoCorrect: "off", spellCheck: false })}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--muted-foreground)" }}>
            Role for everyone no group matches
            <select data-sso-field="defaultRole" value={form.defaultRole} onChange={(e) => setForm(Object.assign({}, form, { defaultRole: e.target.value }))}
              style={{ minHeight: 44, fontSize: 16, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "inherit" }}>
              <option value="">Refuse the sign-in</option>
              {roles.map((r) => <option key={r} value={r}>{String(r).replace(/_/g, " ")}</option>)}
            </select>
          </label>
          <div data-sso-map style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>Group → DocTurn role</span>
            {Object.keys(form.map).map((g) => (
              <div key={g} data-sso-map-row={g} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="ds-mono" style={{ fontSize: 12.5, flex: "1 1 120px", minWidth: 0, overflowWrap: "anywhere" }}>{g}</span>
                <span style={{ fontSize: 12.5, flex: "none" }}>→ {String(form.map[g]).replace(/_/g, " ")}</span>
                <ShiftBtn data-sso-map-remove={g} onClick={() => dropGroup(g)}>Remove</ShiftBtn>
              </div>
            ))}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input data-sso-map-name value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="Group name from your provider" maxLength={200}
                style={{ flex: "1 1 150px", minWidth: 0, minHeight: 44, fontSize: 16, padding: "0 10px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "inherit", boxSizing: "border-box" }} />
              <select data-sso-map-role value={groupRole} onChange={(e) => setGroupRole(e.target.value)}
                style={{ minHeight: 44, fontSize: 16, padding: "0 8px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "inherit", flex: "none" }}>
                {roles.map((r) => <option key={r} value={r}>{String(r).replace(/_/g, " ")}</option>)}
              </select>
              <ShiftBtn data-sso-map-add onClick={addGroup}>Add</ShiftBtn>
            </div>
          </div>
          <SettingsRow icon="shield-check" title="Require single sign-on" wrapSub rowProps={{ "data-sso-required": form.ssoRequired ? "on" : "off" }}
            sub="Your staff's DocTurn passwords stop working: everyone signs in through your provider. (DocTurn's operator keeps a break-glass sign-in, audited every time.)"
            right={<Switch on={!!form.ssoRequired} onChange={() => setForm(Object.assign({}, form, { ssoRequired: !form.ssoRequired }))} label="Require single sign-on" />} />
          <SettingsRow icon="power" title="Connection enabled" wrapSub rowProps={{ "data-sso-enabled": form.enabled ? "on" : "off" }}
            sub="Off keeps the settings but offers nobody the button."
            right={<Switch on={!!form.enabled} onChange={() => setForm(Object.assign({}, form, { enabled: !form.enabled }))} label="Connection enabled" />} />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <ShiftBtn primary data-sso-save disabled={saving} onClick={save}>{saving ? "Saving…" : "Save connection"}</ShiftBtn>
            {conn.configured && <ShiftBtn data-sso-test disabled={testing} onClick={() => a.testSsoConnection()}>{testing ? "Testing…" : "Test connection"}</ShiftBtn>}
            {conn.configured && <ShiftBtn data-sso-remove disabled={saving} onClick={() => { if (window.confirm("Remove single sign-on? Your staff go back to DocTurn passwords.")) a.removeSsoConnection(); }}>Remove</ShiftBtn>}
          </div>
          {test && (
            <div data-sso-test-result style={{ padding: "10px 12px", borderRadius: "var(--radius-md)", fontSize: 12.5, lineHeight: 1.45,
              background: test.ok ? "var(--status-accepted-bg)" : "var(--status-rejected-bg)",
              border: "1px solid " + (test.ok ? "var(--status-accepted)" : "var(--status-rejected)"),
              color: test.ok ? "var(--status-accepted-fg)" : "var(--status-rejected-fg)" }}>
              {test.ok
                ? "Reached " + test.issuer + " — " + test.signingKeys + " signing key" + (test.signingKeys === 1 ? "" : "s") + ". DocTurn can verify sign-ins from it."
                : (test.message || "The connection could not be tested.")}
            </div>
          )}
        </div>
      )}
    </SettingsGroup>
  );
}

Object.assign(window, { AccountSettings, EnableAlertsCard, QuickResponses, SessionPolicyCard, ScimCard, SsoCard });
