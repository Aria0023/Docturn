/* DocTurn web-app UI kit — forced password change + one-time credential reveal.

   ChangePasswordScreen: shown instead of the app whenever the server says the
   account still carries a one-time (provisioned / admin-reset) password
   (/api/user.mustChangePassword, or a 403 password_change_required). The user
   must set their own password before anything else loads. Mirrors the MFA
   enrolment hold in MfaScreen.jsx.

   CredentialReveal: the modal an administrator sees once after creating an
   account or resetting a password. The temporary password lives only in React
   state until dismissed — never persisted, never toasted. */

function ChangePasswordScreen({ me, appName, onDone, onSignOut }) {
  const brand = appName || "DocTurn";
  const mobile = useIsMobile();
  const actions = (window.DT && window.DT.actions) || {};
  const [cur, setCur] = React.useState("");
  const [next, setNext] = React.useState("");
  const [confirm, setConfirm] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState(null);
  // Complaints wait until the person has left the field (or tried to save):
  // telling someone their password is too short on the first keystroke is noise.
  const [seen, setSeen] = React.useState({});
  const isWeak = next.length < 8 || /^(docturn|password)$/i.test(next);
  const weak = seen.next && next && isWeak;
  const mismatch = seen.confirm && confirm && next !== confirm;
  const canSave = cur && !isWeak && next === confirm && !busy;

  function submit() {
    if (!canSave) { setSeen({ next: true, confirm: true }); return; }
    setBusy(true); setErr(null);
    Promise.resolve(actions.changePassword(cur, next))
      .then((r) => {
        if (!(r && r.ok)) throw new Error("rejected");
        return actions.passwordChangeDone ? actions.passwordChangeDone() : null;
      })
      .then(() => { if (onDone) onDone(); })
      .catch((e) => {
        const m = String((e && e.message) || "");
        setErr(m === "wrong_password" ? "That isn't the temporary password you were given."
          : m === "weak_password" ? "Choose a different password: at least 8 characters, not the demo password, and not the same as the temporary one."
          : "Couldn't update the password — try again.");
      })
      .finally(() => setBusy(false));
  }

  return (
    <div style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", background: "linear-gradient(180deg, var(--secondary), var(--background))", padding: mobile ? "20px 14px" : 28 }}>
      <div style={{ width: "100%", maxWidth: 420, background: "var(--card)", border: "1px solid var(--border)", borderRadius: "var(--radius-lg)", boxShadow: "var(--shadow-xl)", padding: mobile ? "26px 20px" : "32px 30px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}>
          <span style={{ width: 36, height: 36, borderRadius: "var(--radius-md)", background: "var(--primary)", color: "var(--primary-foreground)", display: "flex", alignItems: "center", justifyContent: "center" }}><Icon name="key-round" size={18} color="var(--primary-foreground)" /></span>
          <span style={{ fontSize: 22, fontWeight: 800, letterSpacing: "-.02em" }}>{brand}</span>
        </div>
        <h1 style={{ fontSize: 20, fontWeight: 700, margin: "22px 0 6px", textAlign: "center" }}>Set your password</h1>
        <p style={{ fontSize: 13.5, color: "var(--muted-foreground)", margin: "0 0 20px", textAlign: "center", lineHeight: 1.5 }}>
          {me && me.name ? <b style={{ color: "var(--foreground)" }}>{me.name}</b> : "Your account"} was set up with a one-time password. Choose your own before continuing — nobody else will know it.
        </p>
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {/* Tells a password manager which account the new password belongs to. */}
          <input type="text" name="username" autoComplete="username" value={(me && me.username) || ""} readOnly tabIndex={-1} aria-hidden="true" style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none", border: 0, padding: 0 }} />
          <Field label="Temporary password" icon="lock" type="password" value={cur} onChange={setCur} placeholder="The password you were given" required inputProps={{ autoComplete: "current-password", name: "current" }} />
          <Field label="New password" icon="key-round" type="password" value={next} onChange={setNext} placeholder="At least 8 characters" error={weak ? "At least 8 characters, and not a demo or default password." : ""} required onBlur={() => setSeen((x) => Object.assign({}, x, { next: true }))} inputProps={{ autoComplete: "new-password", name: "new", minLength: 8 }} />
          <Field label="Confirm new password" icon="key-round" type="password" value={confirm} onChange={setConfirm} placeholder="Re-enter it" error={mismatch ? "Passwords don't match." : ""} required onBlur={() => setSeen((x) => Object.assign({}, x, { confirm: true }))} inputProps={{ autoComplete: "new-password", name: "confirm" }} />
          {err && (
            <div role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "10px 12px", borderRadius: "var(--radius-md)", background: "var(--status-rejected-bg)", border: "1px solid var(--status-rejected)", color: "var(--status-rejected)", fontSize: 12.5, lineHeight: 1.45 }}>
              <Icon name="alert-triangle" size={15} style={{ marginTop: 1, flex: "none" }} /><span>{err}</span>
            </div>
          )}
          <Button full size="lg" type="submit" style={{ opacity: canSave ? 1 : 0.55, pointerEvents: canSave ? "auto" : "none" }}>{busy ? "Saving…" : "Save and continue"}</Button>
          <button type="button" onClick={onSignOut} style={{ border: "none", background: "transparent", color: "var(--muted-foreground)", fontSize: 12.5, cursor: "pointer", fontFamily: "var(--font-sans)", padding: 6 }}>Sign out instead</button>
        </form>
      </div>
    </div>
  );
}

/* The welcome pack: everything a new person needs to sign in the first time,
   as one block of text to send or print. The same pack for a hospital's first
   director and for every person added later (owner's console and directors). */
function dtSignInAddress() {
  const st = (window.DT && window.DT.getState && window.DT.getState()) || {};
  return st.signInAddress || (window.location && window.location.origin) || "";
}
function dtWelcomePack(c) {
  const lines = [];
  lines.push("Welcome to DocTurn" + (c.orgName ? " at " + c.orgName : "") + (c.name ? ", " + c.name : "") + ".");
  lines.push("");
  lines.push("Sign in at: " + (c.url || dtSignInAddress()));
  if (c.orgCode) lines.push("Hospital code: " + c.orgCode);
  if (c.username) lines.push("Username: " + c.username);
  lines.push("One-time password: " + (c.temporaryPassword || ""));
  lines.push("");
  lines.push("What to do first:");
  lines.push("1. Open the address above on your phone or computer and enter the hospital code, your username and the one-time password.");
  lines.push("2. Choose your own password when asked. The one-time password then stops working.");
  lines.push("3. On your phone, add DocTurn to your home screen and allow notifications so urgent messages reach you.");
  if (c.firstSteps) lines.push("4. " + c.firstSteps);
  lines.push("");
  lines.push("If the one-time password is lost, ask for a new one. Never send a password by e-mail together with the username.");
  return lines.join("\n");
}

function CredentialReveal() {
  const st = (typeof useStore === "function") ? useStore() : {};
  const c = st.__credentialReveal;
  const [copied, setCopied] = React.useState(false);
  if (!c) return null;
  const a = (window.DT && window.DT.actions) || {};
  const text = dtWelcomePack(c);
  function copy() {
    try { navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); } catch (e) { /* clipboard unavailable */ }
  }
  function print() {
    try {
      const w = window.open("", "_blank", "width=640,height=720");
      if (!w) return;
      const pre = w.document.createElement("pre");
      pre.style.cssText = "font: 15px/1.6 system-ui, sans-serif; white-space: pre-wrap; padding: 24px;";
      pre.textContent = text;
      w.document.body.appendChild(pre);
      w.document.title = "DocTurn welcome";
      w.print();
    } catch (e) { /* printing unavailable */ }
  }
  const row = (label, value, key) => value ? <div data-pack={key} style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 13.5, flexWrap: "wrap" }}><span style={{ color: "var(--muted-foreground)" }}>{label}</span><b className="ds-mono" style={{ wordBreak: "break-all" }}>{value}</b></div> : null;
  return (
    <Modal title={c.title || "One-time password"} subtitle={(c.name ? c.name + " · " : "") + "Shown once. It is not stored anywhere."} icon="key-round" onClose={() => a.dismissCredentialReveal && a.dismissCredentialReveal()}
      children={
        <div data-welcome-pack style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {row("Sign in at", dtSignInAddress(), "url")}
          {row("Hospital code", c.orgCode, "code")}
          {row("Username", c.username, "username")}
          <div style={{ padding: "14px 16px", borderRadius: "var(--radius-md)", background: "var(--secondary)", border: "1px dashed var(--border)", textAlign: "center" }}>
            <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", marginBottom: 6 }}>One-time password</div>
            <code style={{ fontSize: 22, fontWeight: 800, letterSpacing: ".06em", wordBreak: "break-all" }}>{c.temporaryPassword || "—"}</code>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", lineHeight: 1.5 }}>
            <b>Copy welcome pack</b> gives you all of this plus what to do first, ready to send. Give the password in person or by phone if you can. They choose their own the first time they sign in.
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
            <Button variant="outline" size="sm" icon="printer" onClick={print}>Print</Button>
            <Button variant="outline" size="sm" icon={copied ? "check" : "copy"} onClick={copy}>{copied ? "Copied" : "Copy welcome pack"}</Button>
            <Button size="sm" onClick={() => a.dismissCredentialReveal && a.dismissCredentialReveal()}>Done</Button>
          </div>
        </div>
      } />
  );
}

Object.assign(window, { ChangePasswordScreen, CredentialReveal, dtWelcomePack, dtSignInAddress });
