/* DocTurn web-app UI kit — secure messaging (conversation list + thread).
   Fully store-backed: conversations and threads persist, unread clears when a
   thread is actually on screen, sending goes through api-bridge's outbox
   (Sending… → Sent → Delivered → Read from the server's delivery rows —
   "Delivered" only once one of the recipient's devices really has it — or
   Not sent with Retry / Edit), and the typing indicator is REAL — peers'
   typing_start/stop relayed over the WebSocket (never simulated). Attachments
   open in an in-app viewer built from an authenticated fetch (never a new
   browsing context), and every control whose org module is off is hidden. */

function fmtTime(at) {
  // single source of truth — shared with the store's clock + mobile composer
  if (window.dtFmt && window.dtFmt.hhmm) return window.dtFmt.hhmm(at);
  const d = new Date(at);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

// Human-readable byte size for an attachment download chip.
function fmtBytes(n) {
  if (n == null) return "";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return Math.round(n / 1024) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

// ---- unacknowledged STAT: re-alert / escalation countdown (A.CON-MIN-18) ----
// The server's sweep re-alerts an unacknowledged STAT recipient after
// `realertMs` and escalates to their covering provider after `escalateMs`
// (both from GET /api/settings — the values the sweep itself applies; it runs
// every 15 s). Each recipient's delivery row records when a step really fired
// (realertedAt / escalatedAt), so the label never claims a step that has not
// happened. Shown only while the org's messaging.escalation module is on.
function fmtLeft(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
}
// The text is the REAL outcome (H3). Each row carries, from the server:
//   covering      who it will escalate to — null = this recipient has NO
//                 covering doctor, so it will not escalate (never a countdown
//                 to something that cannot happen);
//   escalatedTo   who the escalation step actually handed it to — null with
//                 escalatedAt set = the step ran and NOBODY received it.
const NO_COVER_DONE = "No covering doctor — not escalated. Call.";
function statClockText(at, rows, t, now) {
  if (!rows.length) return null;
  const uniq = (list) => list.filter((x, i) => x && list.indexOf(x) === i);
  if (rows.every((d) => d.escalatedAt)) {
    const went = rows.filter((d) => d.escalatedTo && d.escalatedTo.displayName);
    const unknown = rows.filter((d) => !d.escalatedTo && d.escalationOutcome == null);
    const none = rows.length - went.length - unknown.length;
    const parts = [];
    if (went.length) {
      const last = went.reduce((mx, d) => Math.max(mx, new Date(d.escalatedAt).getTime()), 0);
      parts.push("Escalated to " + uniq(went.map((d) => d.escalatedTo.displayName)).join(", ") + " " + fmtTime(last));
    }
    if (none) parts.push(rows.length === 1 ? NO_COVER_DONE : "No covering doctor for " + none + " — not escalated. Call.");
    if (unknown.length && !parts.length) parts.push("Escalation step ran — open the thread to see who has it.");
    return parts.join(" · ");
  }
  const waiting = rows.filter((d) => !d.escalatedAt);
  // `covering === null` is the server saying "nobody"; undefined = not known here.
  const nobody = waiting.every((d) => d.covering === null);
  const names = uniq(waiting.map((d) => d.covering && d.covering.displayName));
  const esc = at + t.escalateMs - now;
  const escPart = nobody ? "no covering doctor — will not escalate. Call if no answer."
    : (esc > 0 ? "escalates in " + fmtLeft(esc) : "escalating…") + (names.length ? " to " + names.join(", ") : "");
  if (waiting.every((d) => d.realertedAt)) return "Re-alerted · " + escPart;
  const re = at + t.realertMs - now;
  return (re > 0 ? "Re-alert in " + fmtLeft(re) : "Re-alerting…") + " · " + escPart;
}
// `rows` = the unacknowledged recipient rows this viewer cares about (all of
// them for the sender, my own for a recipient).
function StatClock({ m, rows, timings }) {
  const on = !(window.DT && window.DT.moduleOn) || window.DT.moduleOn("messaging.escalation");
  const live = !!(timings && on && m.priority === "stat" && m.id != null && rows.length);
  // Server time, not the device clock (finding 142).
  const serverNow = () => (window.DT && window.DT.now ? window.DT.now() : Date.now());
  const [now, setNow] = React.useState(serverNow);
  React.useEffect(() => {
    if (!live) return undefined;
    const id = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(id);
  }, [live]);
  if (!live) return null;
  // Not connected: nothing here is current — never a countdown or an
  // "escalating…" that may not be happening (finding 93).
  if (window.DT && window.DT.connectionDown && window.DT.connectionDown()) {
    return <span data-stat-clock data-escalation="unknown" style={{ color: "var(--muted-foreground)", fontWeight: 600 }}>Not connected — re-alert and escalation status unknown until reconnected</span>;
  }
  const text = statClockText(m.at, rows, timings, now);
  const outcome = rows.every((d) => d.escalatedAt) ? (rows.some((d) => d.escalatedTo) ? "escalated" : "none") : rows.every((d) => !d.escalatedAt && d.covering === null) ? "no-covering" : "waiting";
  return text ? <span data-stat-clock data-escalation={outcome} title="Unacknowledged STATs are re-alerted, then escalated to the recipient's covering provider — only if one is set" style={{ color: "var(--status-rejected)", fontWeight: 600 }}>{text}</span> : null;
}

// The compose picker rows are themselves buttons, so their "Message" cue is a
// look-alike label, not a nested <button> (invalid HTML; iOS can route the tap
// to either element).
function MessagePill() {
  return (
    <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", gap: 7, height: 36, padding: "0 12px", flex: "none", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontSize: 13, fontWeight: 500, whiteSpace: "nowrap" }}>
      <Icon name="message-square" size={16} />Message
    </span>
  );
}

// ---- attachments ------------------------------------------------------------
function attachmentUrl(at) { return at.url || ("/api/messaging/attachments/" + at.id); }
function attachmentKind(at) {
  const t = String(at.mimeType || "").split(";")[0].toLowerCase();
  if (at.isImage || t.indexOf("image/") === 0) return "image";
  if (at.isAudio || t.indexOf("audio/") === 0) return "audio";
  if (t.indexOf("video/") === 0) return "video";
  if (t === "application/pdf") return "pdf";
  if (t === "text/plain") return "text";
  return "file";
}
const AUDIO_FORMAT = { "audio/webm": "WebM", "audio/ogg": "Ogg", "audio/mp4": "MP4 (AAC)", "audio/aac": "AAC", "audio/mpeg": "MP3", "audio/wav": "WAV" };
// Hand a Blob to the device as a file — the download path that stays inside
// the app document (no window.open / target=_blank, A.NEE-NEE-1/2). On iOS this
// is the system's download sheet; the bytes were already fetched with the
// app's own session, so no cookie is needed.
function saveBlob(blob, fileName) {
  const u = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = u; link.download = fileName || "attachment"; link.rel = "noopener"; link.style.display = "none";
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}
function attachmentError(e) {
  const s = e && e.status;
  if (s === 401) return "Your session has expired — sign in again to open this file.";
  if (s === 403) return "You don't have access to this attachment.";
  if (s === 404) return "This attachment is no longer available.";
  if (s === 0) return "This attachment can't be opened here.";
  return "Couldn't load the attachment — check your connection and try again.";
}

// Full-screen in-app viewer. The bytes come from DT.actions.fetchAttachment
// (this document's credentials) as a blob: URL for images, video, audio and
// text. PDFs are previewed through a same-origin frame — the CSP's frame-src
// 'self' deliberately admits no blob: frames — and only where the browser has
// a built-in PDF viewer; Download always works.
function AttachmentViewer({ at, onClose, actions, isMobile }) {
  const url = attachmentUrl(at);
  const kind = attachmentKind(at);
  const [state, setState] = React.useState("loading"); // loading | ready | error
  const [err, setErr] = React.useState("");
  const [obj, setObj] = React.useState(null); // { url, blob }
  const [text, setText] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const closeRef = React.useRef(null);
  const pdfInline = kind === "pdf" && navigator.pdfViewerEnabled === true;
  React.useEffect(() => {
    let alive = true, made = null;
    setState("loading"); setErr("");
    const fail = (e) => { if (!alive) return; setErr(attachmentError(e)); setState("error"); };
    if (kind === "pdf" || kind === "file") {
      // Access check without pulling the whole file (the route serves Range).
      actions.fetchAttachment(url, { range: "bytes=0-0" }).then(() => { if (alive) setState("ready"); }, fail);
    } else {
      actions.fetchAttachment(url).then((r) => {
        if (!alive) return;
        made = URL.createObjectURL(r.blob);
        setObj({ url: made, blob: r.blob });
        if (kind === "text") r.blob.text().then((t) => { if (alive) { setText(t.slice(0, 200000)); setState("ready"); } }, fail);
        else setState("ready");
      }, fail);
    }
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [url, attempt]);
  React.useEffect(() => {
    if (closeRef.current) closeRef.current.focus();
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const download = () => {
    if (obj && obj.blob) { saveBlob(obj.blob, at.fileName); return; }
    setBusy(true);
    actions.fetchAttachment(url).then((r) => { saveBlob(r.blob, at.fileName); setBusy(false); }, (e) => { setBusy(false); setErr(attachmentError(e)); setState("error"); });
  };
  const iconBtn = { width: 44, height: 44, flex: "none", borderRadius: 99, border: "1px solid rgba(255,255,255,.35)", background: "rgba(255,255,255,.08)", color: "var(--inverse-foreground)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" };
  return (
    <div data-attachment-viewer data-kind={kind} data-state={state} role="dialog" aria-modal="true" aria-label={at.fileName || "Attachment"}
      style={{ position: "fixed", inset: 0, zIndex: 60, background: "var(--overlay-strong)", display: "flex", flexDirection: "column", paddingTop: "var(--sai-top, 0px)", paddingBottom: "var(--sai-bottom, 0px)", paddingLeft: "var(--sai-left, 0px)", paddingRight: "var(--sai-right, 0px)" }}>
      <div style={{ flex: "none", display: "flex", alignItems: "center", gap: 10, padding: isMobile ? "8px 12px" : "12px 18px", color: "var(--inverse-foreground)" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{at.fileName || "Attachment"}</div>
          <div style={{ fontSize: 12, opacity: .75 }}>{fmtBytes(at.byteSize)}{at.forwarded ? " · forwarded" : ""}</div>
        </div>
        <button type="button" data-attachment-download onClick={download} disabled={busy} aria-label="Download" title="Download" style={iconBtn}>
          <Icon name={busy ? "loader" : "download"} size={20} color="var(--inverse-foreground)" />
        </button>
        <button type="button" ref={closeRef} onClick={onClose} aria-label="Close" title="Close" style={iconBtn}>
          <Icon name="x" size={22} color="var(--inverse-foreground)" />
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: isMobile ? 8 : 20, overflow: "auto" }}>
        {state === "loading" && <div style={{ color: "var(--inverse-foreground)", fontSize: 14, opacity: .85 }}>Loading…</div>}
        {state === "error" && (
          <div role="alert" style={{ maxWidth: 360, textAlign: "center", color: "var(--inverse-foreground)" }}>
            <Icon name="alert-triangle" size={28} color="var(--inverse-danger)" />
            <div style={{ fontSize: 15, fontWeight: 600, marginTop: 10, lineHeight: 1.45 }}>{err}</div>
            <button type="button" onClick={() => setAttempt((n) => n + 1)} style={{ marginTop: 14, minHeight: 44, padding: "0 18px", borderRadius: 99, border: "1px solid rgba(255,255,255,.4)", background: "transparent", color: "var(--inverse-foreground)", fontWeight: 600, fontSize: 14, cursor: "pointer", fontFamily: "inherit" }}>Try again</button>
          </div>
        )}
        {state === "ready" && kind === "image" && obj && <img src={obj.url} alt={at.fileName || "Image attachment"} style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 6, background: "var(--card)" }} />}
        {state === "ready" && kind === "video" && obj && <video src={obj.url} controls playsInline style={{ maxWidth: "100%", maxHeight: "100%" }} />}
        {state === "ready" && kind === "audio" && obj && <audio src={obj.url} controls style={{ width: "min(420px, 100%)" }} />}
        {state === "ready" && kind === "text" && <pre style={{ margin: 0, alignSelf: "stretch", flex: 1, overflow: "auto", background: "var(--card)", color: "var(--foreground)", borderRadius: 8, padding: 14, fontSize: 14, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>{text}</pre>}
        {state === "ready" && kind === "pdf" && pdfInline && <iframe src={url} title={at.fileName || "PDF attachment"} style={{ alignSelf: "stretch", flex: 1, width: "100%", border: "none", borderRadius: 6, background: "var(--card)" }} />}
        {state === "ready" && (kind === "file" || (kind === "pdf" && !pdfInline)) && (
          <div style={{ maxWidth: 360, textAlign: "center", color: "var(--inverse-foreground)" }}>
            <Icon name={kind === "pdf" ? "file-text" : "paperclip"} size={34} color="var(--inverse-foreground)" />
            <div style={{ fontSize: 15, fontWeight: 600, marginTop: 10 }}>No preview for this file on this device.</div>
            <div style={{ fontSize: 13, opacity: .8, marginTop: 4, lineHeight: 1.45 }}>Download it to open it with another app.</div>
            <button type="button" onClick={download} disabled={busy} style={{ marginTop: 14, minHeight: 44, padding: "0 20px", borderRadius: 99, border: "none", background: "var(--card)", color: "var(--primary-ink)", fontWeight: 700, fontSize: 14, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 7 }}>
              <Icon name="download" size={16} />Download
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// A voice note in the thread (A.NEE-NEE-3). If this device cannot decode the
// clip's container (e.g. a WebM note recorded on Chrome, played on an iPhone)
// it says so up front and offers Download instead of a player that does
// nothing; if playback fails later, the bytes are probed so the reason shown is
// the real one (no access / gone / undecodable).
function VoiceNote({ at, isMobile, actions, fmtDur }) {
  const url = attachmentUrl(at);
  const mime = String(at.mimeType || "").split(";")[0].toLowerCase();
  const canPlay = React.useMemo(() => {
    try { return !mime || document.createElement("audio").canPlayType(mime) !== ""; } catch (e) { return true; }
  }, [mime]);
  const [state, setState] = React.useState(canPlay ? "ready" : "unplayable"); // ready | unplayable | unavailable
  const [why, setWhy] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const onError = () => {
    actions.fetchAttachment(url, { range: "bytes=0-0" }).then(
      () => setState("unplayable"),
      (e) => { if (e && (e.status === 401 || e.status === 403 || e.status === 404)) { setWhy(attachmentError(e)); setState("unavailable"); } else setState("unplayable"); });
  };
  const download = () => {
    setBusy(true);
    actions.fetchAttachment(url).then((r) => { setBusy(false); saveBlob(r.blob, at.fileName || "voice-message"); }, (e) => { setBusy(false); setWhy(attachmentError(e)); setState("unavailable"); });
  };
  const box = { clear: "both", marginTop: 6, display: "flex", alignItems: "center", gap: 9, padding: isMobile ? "9px 12px" : "8px 11px", borderRadius: 12, background: "var(--card)", border: "1px solid var(--border)", maxWidth: 280, minWidth: 0 };
  if (state === "ready") {
    return (
      <span data-voice-note data-state="ready" style={box}>
        <Icon name="mic" size={16} color="var(--primary-ink)" />
        <audio controls preload="none" src={url} onError={onError} aria-label={"Voice message" + (at.durationMs ? ", " + fmtDur(at.durationMs) : "")} style={{ height: 34, maxWidth: 200, minWidth: 0 }} />
        {at.durationMs ? <span style={{ fontSize: 11, color: "var(--muted-foreground)", whiteSpace: "nowrap" }}>{fmtDur(at.durationMs)}</span> : null}
      </span>
    );
  }
  const fmt = AUDIO_FORMAT[mime] || (mime ? mime.replace(/^audio\//, "").toUpperCase() : "this");
  return (
    <span data-voice-note data-state={state} role="group" aria-label="Voice message" style={Object.assign({}, box, { alignItems: "flex-start", flexDirection: "column", gap: 6, maxWidth: 300 })}>
      <span style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13, fontWeight: 600, color: "var(--foreground)" }}>
        <Icon name="mic-off" size={16} color="var(--muted-foreground)" />
        {state === "unplayable" ? "Can't play this voice note on this device" : "Voice note unavailable"}
        {at.durationMs ? <span style={{ fontWeight: 500, color: "var(--muted-foreground)" }}>· {fmtDur(at.durationMs)}</span> : null}
      </span>
      <span style={{ fontSize: 12, color: "var(--muted-foreground)", lineHeight: 1.4 }}>
        {state === "unplayable" ? "It was recorded as " + fmt + " audio, which this browser can't decode. Download it to play it in another app." : why}
      </span>
      {state === "unplayable" && (
        <button type="button" data-attachment-download onClick={download} disabled={busy}
          style={{ minHeight: 44, padding: "0 14px", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--primary-ink)", fontWeight: 700, fontSize: 13, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Icon name="download" size={14} />{busy ? "Downloading…" : "Download"}
        </button>
      )}
    </span>
  );
}

// Voice recording container, best first (A.NEE-NEE-3): AAC in MP4 plays on
// every iPhone and desktop browser, so it wins wherever MediaRecorder can
// produce it (Safari; Chromium builds with an AAC encoder). Otherwise WebM/Opus
// (Chromium, Firefox). The bare "audio/mp4" comes after WebM on purpose:
// Chromium answers yes to it but writes Opus-in-MP4, which iOS can't play and
// which would be mislabelled .m4a.
const VOICE_TYPES = ["audio/mp4;codecs=mp4a.40.2", "audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
function voiceTypes() {
  const MR = window.MediaRecorder;
  if (!MR || typeof MR.isTypeSupported !== "function") return [];
  return VOICE_TYPES.filter((t) => { try { return MR.isTypeSupported(t); } catch (e) { return false; } });
}

// Sender-side receipt: [icon, colour, label]. "sending"/"failed" are this
// device's outbox states; the rest come from the server's delivery rows.
const RECEIPT = {
  sending: ["clock", "var(--muted-foreground)", "Sending…"],
  // "Sent" = stored by the server. "Delivered" = one of the recipient's own
  // devices has it (the server records that; it is never assumed at send).
  sent: ["check", "var(--muted-foreground)", "Sent"],
  delivered: ["check-check", "var(--muted-foreground)", "Delivered"],
  read: ["check-check", "var(--status-active)", "Read"],
  failed: ["alert-circle", "var(--destructive)", "Not sent"],
};
// Per-message footer controls (Forward / Recall / Seen by): plain text links on
// desktop, real 44x44 targets on a phone (A.CON-SHO-61, A.CON-MIN-8).
function footBtn(isMobile) {
  return {
    border: "none", background: "transparent", cursor: "pointer", color: "var(--muted-foreground)", fontFamily: "inherit",
    display: "inline-flex", alignItems: "center", justifyContent: "center", gap: isMobile ? 4 : 3, fontWeight: isMobile ? 600 : undefined,
    padding: isMobile ? "0 10px" : 0, marginLeft: isMobile ? 0 : 2,
    minHeight: isMobile ? 44 : undefined, minWidth: isMobile ? 44 : undefined, fontSize: isMobile ? 12.5 : 10.5,
  };
}
function failBtn(isMobile, primary) {
  return {
    display: "inline-flex", alignItems: "center", gap: 5, minHeight: isMobile ? 44 : 30, minWidth: 44, padding: "0 14px",
    borderRadius: 99, cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700,
    border: "1px solid " + (primary ? "var(--destructive)" : "var(--border)"),
    background: primary ? "var(--destructive)" : "var(--card)", color: primary ? "var(--destructive-foreground)" : "var(--foreground)",
  };
}

// Unsent drafts by conversation id — module memory only, for one signed-in
// user at a time (H1). Never written to any browser storage.
const DRAFT_MEMORY = { owner: null, map: {} };
// Any unsent text in a thread's composer (the "Update now" bar must never
// reload over it — finding 64).
function dtHasUnsentDrafts() { return Object.keys(DRAFT_MEMORY.map).some((k) => String(DRAFT_MEMORY.map[k] || "").trim()); }
function draftsFor(userId) {
  if (DRAFT_MEMORY.owner !== userId) { DRAFT_MEMORY.owner = userId; DRAFT_MEMORY.map = {}; }
  return DRAFT_MEMORY.map;
}
// Template placeholders left in a draft ("{room}"): they must be replaced or
// removed before the message can go (M5).
function placeholdersIn(text) {
  const found = String(text || "").match(/\{[A-Za-z][A-Za-z0-9 _-]{0,30}\}/g) || [];
  return found.filter((x, i) => found.indexOf(x) === i);
}
const ROLE_NAME = { hospitalist: "Hospitalist", er_doctor: "ER physician", er_director: "ER director", director: "Director", staff: "Staff", developer: "Admin" };

function Messaging() {
  const st = useStore();
  const a = useActions();
  // Live presence (A.CON comms-account #13): the 1:1 partner holds a realtime
  // socket right now (GET /api/presence + USER_PRESENCE_CHANGED) —
  // never their shift status. Unknown (no socket) → no dot, no "Online".
  const presence = st.presence || null;
  const presenceOf = (c) => (!presence || !presence.live || !c || c.group || c.broadcast || c.otherUserId == null) ? null
    : (presence.online && presence.online[c.otherUserId] ? "online" : "offline");
  const convos = st.conversations;
  const isMobile = useIsMobile();
  // Which thread is open. Nothing is opened (and so nothing is marked read)
  // just because Messages was entered on a desktop: only a thread the user
  // picks, or one another screen explicitly asked for (s.__openThread).
  const [active, setActive] = React.useState(st.__openThread != null ? st.__openThread : (isMobile ? st.__activeConvo || null : null));
  // H1: a draft belongs to the thread it was typed in. Held in memory only
  // (message text is PHI: never localStorage / sessionStorage), per signed-in
  // user, and dropped on sign-out. Switching threads shows THAT thread's
  // draft — never the previous one's.
  const [drafts, setDrafts] = React.useState(() => draftsFor(st.me && st.me.id));
  // Priority is bound to the thread it was chosen in: in any other thread it
  // reads Routine, so a STAT picked for Dr A can never ride along to Dr B.
  const [prio, setPrio] = React.useState({ cid: null, value: "routine" });
  const [pending, setPending] = React.useState([]); // uploaded-but-unsent attachments
  const fileInputRef = React.useRef(null);
  const [q, setQ] = React.useState("");
  const [composing, setComposing] = React.useState(false);
  const [forwarding, setForwarding] = React.useState(null); // message being forwarded, or null
  const [keepPrio, setKeepPrio] = React.useState(false); // forward: keep the original priority (default routine)
  const [tplOpen, setTplOpen] = React.useState(false); // composer template picker
  const [statusFor, setStatusFor] = React.useState(null); // message id whose per-recipient status is expanded
  // phone: "list" | "thread". A jump from another screen ("Message team" on the
  // board, Directory, on-call board) asks for its thread explicitly via
  // s.__openThread, so it opens on the thread, not the list.
  const [mobileView, setMobileView] = React.useState(st.__openThread != null ? "thread" : "list");
  const [viewing, setViewing] = React.useState(null); // attachment open in the in-app viewer
  // Feature modules: hide a control when the org has switched it off (server
  // enforces; a missing helper means "enabled").
  const modOn = (id) => !(window.DT && window.DT.moduleOn) || window.DT.moduleOn(id);
  const canAttach = modOn("messaging.attachments");
  const prioOn = modOn("messaging.priority");
  const openThread = (id) => { setActive(id); if (isMobile) setMobileView("thread"); };

  // follow a store-initiated conversation switch (e.g. "Message" from another screen)
  React.useEffect(() => { if (st.__activeConvo && st.__activeConvo !== active) setActive(st.__activeConvo); }, [st.__activeConvo]);
  // ...and an explicit request to SHOW a thread (see mobileView) is honoured on a
  // phone too, then consumed so a later visit to Messages starts at the list.
  React.useEffect(() => {
    if (st.__openThread == null) return;
    setActive(st.__openThread);
    if (isMobile) setMobileView("thread");
    if (window.DT && window.DT.set) window.DT.set((s) => { s.__openThread = null; return s; });
  }, [st.__openThread]);
  // a different thread starts with an empty attachment tray
  React.useEffect(() => { setPending([]); }, [active]);
  const conv = convos.find((c) => c.id === active) || null;
  const cid = conv ? conv.id : null;
  // This thread's draft and priority (see `drafts` / `prio` above).
  const draft = (cid != null && drafts[cid]) || "";
  const setDraft = (v) => {
    if (cid == null) return;
    setDrafts((d) => {
      const next = Object.assign({}, d);
      const val = typeof v === "function" ? v(d[cid] || "") : v;
      if (val) next[cid] = val; else delete next[cid];
      DRAFT_MEMORY.map = next;
      return next;
    });
  };
  // Priority switched off for the org: nothing but routine can be composed.
  const priority = prioOn && cid != null && prio.cid === cid ? prio.value : "routine";
  const setPriority = (value) => setPrio({ cid, value });
  const draftPlaceholders = placeholdersIn(draft);
  const inputRef = React.useRef(null);
  // 1:1 peer availability → auto-response banner (DND / covering / off-shift).
  // Only for a TRUE one-to-one: if a covering provider has joined (DND forward
  // adds them), the thread has >1 other participant and is no longer a 1:1, so
  // no peer banner.
  const meId = st.me && st.me.id;
  const peerOthers = conv && !conv.group && !conv.broadcast
    ? (conv.participantIds || []).filter((id) => id !== meId)
    : [];
  const peerId = peerOthers.length === 1 ? peerOthers[0] : null;
  React.useEffect(() => { if (peerId != null && a.loadPeerAvailability) a.loadPeerAvailability(peerId); }, [peerId]);
  const peerAvail = peerId != null ? (st.peerAvail || {})[peerId] : null;

  // Done (messaging.done): the server's per-user state. A done thread lives
  // in the Done filter, not the main list, and shows no unread badge; any
  // newer message re-opens it (DT.convoDone).
  const doneOn = modOn("messaging.done");
  const [box, setBox] = React.useState("inbox"); // inbox | done
  const isDone = (c) => doneOn && !!(window.DT && window.DT.convoDone && window.DT.convoDone(c));
  const matching = convos.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()) || (c.role || "").toLowerCase().includes(q.toLowerCase()));
  const doneCount = doneOn ? convos.filter(isDone).length : 0;
  const shownBox = doneOn ? box : "inbox";
  const list = matching.filter((c) => (shownBox === "done" ? isDone(c) : !isDone(c)));

  // On a phone, show exactly one pane at a time (list OR thread/compose).
  const [details, setDetails] = React.useState(false); // conversation details (who is in it)
  const phoneThread = mobileView === "thread" && !!conv;
  const showList = !isMobile || (!composing && !phoneThread);
  const showThread = !isMobile || composing || phoneThread;

  // ---- open at the newest message (A.CON-SHO-47, A.CON-SHO-66) ------------
  // The thread pane unmounts on a phone whenever the list is shown, and the
  // tapped thread is often already `active`, so no message-count dependency
  // changes when it reopens. Pin (a) whenever the scroller MOUNTS (callback
  // ref), (b) whenever the conversation or the pane changes (a switch between
  // two threads with the same number of messages), (c) on new messages /
  // typing as before, and (d) when late content — an image thumbnail, the
  // keyboard resizing the pane — grows it while the reader is at the bottom.
  const threadRef = React.useRef(null);
  const stickRef = React.useRef(true); // reader is at (or was sent to) the bottom
  const pin = () => { const el = threadRef.current; if (el) el.scrollTop = el.scrollHeight; };
  const setThreadEl = React.useCallback((el) => {
    threadRef.current = el;
    if (el) { stickRef.current = true; el.scrollTop = el.scrollHeight; }
  }, []);
  React.useLayoutEffect(() => { stickRef.current = true; pin(); }, [cid, showThread]);
  // "Load earlier" prepends a page: keep the reader where they were instead
  // of jumping to the newest message (A.CON-SHO-65 paging).
  const prependRef = React.useRef(null);
  React.useLayoutEffect(() => {
    const p = prependRef.current, el = threadRef.current;
    if (p && el) { prependRef.current = null; el.scrollTop = el.scrollHeight - p.h + p.top; return; }
    pin();
  }, [conv && conv.messages.length, conv && conv.typing]);
  const loadEarlier = () => {
    if (!conv || !a.loadEarlier) return;
    const el = threadRef.current;
    if (el) prependRef.current = { h: el.scrollHeight, top: el.scrollTop };
    Promise.resolve(a.loadEarlier(conv.id)).then((ok) => { if (!ok) prependRef.current = null; });
  };
  const onThreadScroll = (e) => { const el = e.currentTarget; stickRef.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 48; noteStatVisibility(); };
  // (While a STAT is being held in view — see M3 below — late content re-shows it instead.)
  const onLateContent = () => {
    if (statHoldRef.current != null && bringStatIntoView(statHoldRef.current)) return;
    if (stickRef.current) pin();
  };
  React.useEffect(() => {
    const el = threadRef.current;
    const vv = window.visualViewport;
    const ro = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(onLateContent) : null;
    if (ro) ro.observe(el);
    if (vv) vv.addEventListener("resize", onLateContent);
    return () => { if (ro) ro.disconnect(); if (vv) vv.removeEventListener("resize", onLateContent); };
  }, [cid, showThread]);

  // ---- read state: only a thread that is actually ON SCREEN is "read" -------
  // (A.CON-SHO-26). Not the phone's list view, not a backgrounded app — and new
  // messages arriving into the open thread are read too.
  const [docVisible, setDocVisible] = React.useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  React.useEffect(() => {
    const on = () => setDocVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  const incoming = conv ? conv.messages.filter((m) => !m.me && m.id != null) : [];
  const incomingKey = incoming.length + ":" + (incoming.length ? incoming[incoming.length - 1].id : "");
  const threadOnScreen = !!conv && showThread && !composing && docVisible;
  React.useEffect(() => { if (threadOnScreen) a.openConversation(cid); }, [cid, threadOnScreen, incomingKey]);

  // ---- M3: an unacknowledged STAT is never out of reach ---------------------
  // A thread still opens at its NEWEST message (A.CON-SHO-47). A STAT I have
  // not acknowledged is brought on screen — with its Acknowledge button —
  // when I ask for it: the STAT banner's Open, or the "Show" strip that sits
  // under the thread header whenever that STAT is scrolled out of view. Once
  // shown it is HELD there (the thread's page loading, an image growing or a
  // routine message arriving must not take it away) until I scroll myself or
  // acknowledge it.
  const statDue = conv ? conv.messages.filter((m) => !m.me && m.priority === "stat" && !m.ackedByMe && m.id != null) : [];
  const statDueId = statDue.length ? statDue[statDue.length - 1].id : null;
  const statHoldRef = React.useRef(null); // message id held in view, or null
  const releaseStatHold = () => { statHoldRef.current = null; };
  const [statOff, setStatOff] = React.useState(false); // the newest unacked STAT is not visible
  const statVisible = (mid) => {
    const box = threadRef.current;
    const node = box && mid != null ? box.querySelector('[data-message-id="' + mid + '"]') : null;
    if (!node) return false;
    const b = box.getBoundingClientRect(), r = node.getBoundingClientRect();
    return r.bottom <= b.bottom + 2 && r.bottom > b.top + 24;
  };
  const noteStatVisibility = () => {
    const off = statDueId != null && !statVisible(statDueId);
    setStatOff((cur) => (cur === off ? cur : off));
  };
  const bringStatIntoView = (mid) => {
    const box = threadRef.current;
    const node = box && box.querySelector('[data-message-id="' + mid + '"]');
    if (!node) return false;
    const b = box.getBoundingClientRect(), r = node.getBoundingClientRect();
    if (r.bottom > b.bottom - 4) box.scrollTop += r.bottom - b.bottom + 12;
    else if (r.top < b.top) box.scrollTop -= b.top - r.top + 12;
    stickRef.current = box.scrollTop + box.clientHeight >= box.scrollHeight - 48;
    return true;
  };
  React.useLayoutEffect(() => { statHoldRef.current = null; }, [cid]);
  const statFocus = st.__statFocus && st.__statFocus.cid === cid ? st.__statFocus.mid : null;
  React.useLayoutEffect(() => {
    if (statFocus != null && threadOnScreen) {
      statHoldRef.current = statFocus;
      if (window.DT && window.DT.set) window.DT.set((s) => { s.__statFocus = null; return s; });
    }
    const held = statHoldRef.current;
    if (held != null && !statDue.some((m) => m.id === held) && conv && conv.loaded) statHoldRef.current = null; // acknowledged
    else if (held != null && threadOnScreen) bringStatIntoView(held);
    noteStatVisibility();
  }, [threadOnScreen, cid, statFocus, statDueId, conv && conv.loaded, conv && conv.messages.length]);
  const showStat = () => { if (statDueId == null) return; statHoldRef.current = statDueId; bringStatIntoView(statDueId); noteStatVisibility(); };

  // The thread that is really on screen, for the app-wide STAT banner.
  React.useEffect(() => {
    const on = threadOnScreen ? cid : null;
    if (window.DT && window.DT.set && window.DT.getState().__threadOnScreen !== on) window.DT.set((s) => { s.__threadOnScreen = on; return s; });
  }, [threadOnScreen, cid]);
  React.useEffect(() => () => { if (window.DT && window.DT.set && window.DT.getState().__threadOnScreen != null) window.DT.set((s) => { s.__threadOnScreen = null; return s; }); }, []);

  // ---- M9: the phone's system Back returns to the conversation list --------
  // Opening a thread (or the new-message picker) on a phone pushes ONE history
  // entry; Back — the system gesture/button or the arrow in the header — pops
  // it and shows the list. Without it, Back left the app from inside a thread.
  const inSubView = isMobile && (phoneThread || composing);
  const pushedRef = React.useRef(false);
  React.useEffect(() => {
    if (!isMobile) return undefined;
    const onPop = () => { pushedRef.current = false; setMobileView("list"); setComposing(false); setForwarding(null); setDetails(false); };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [isMobile]);
  React.useEffect(() => {
    if (!inSubView || pushedRef.current) return;
    try { window.history.pushState({ dtMessagesSubView: true }, ""); pushedRef.current = true; } catch (e) {}
  }, [inSubView]);
  // Leaving Messages from inside a thread: take our entry back off the stack.
  React.useEffect(() => () => { if (pushedRef.current) { pushedRef.current = false; try { window.history.back(); } catch (e) {} } }, []);
  const backToList = () => {
    if (pushedRef.current) { try { window.history.back(); return; } catch (e) {} }
    setMobileView("list"); setComposing(false); setForwarding(null); setDetails(false);
  };

  const canSend = !!conv && !conv.broadcast && (!!draft.trim() || pending.length > 0) && draftPlaceholders.length === 0;
  const send = () => {
    // A placeholder still in the text ("{room}") would be sent literally.
    if (!canSend) return;
    a.sendMessage(cid, draft, priority, pending);
    setDraft(""); setPriority("routine"); setPending([]);
    stickRef.current = true;
    if (a.setTyping) a.setTyping(cid, false);
  };
  // Select a placeholder in the box so typing replaces it.
  const selectPlaceholder = (ph) => {
    const el = inputRef.current;
    const at = draft.indexOf(ph);
    if (!el || at < 0) return;
    el.focus();
    try { el.setSelectionRange(at, at + ph.length); } catch (e) {}
  };
  // The box grows with its text (up to ~5 lines), then scrolls.
  React.useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    // Empty: one line (the placeholder may be wider than the box — it must
    // not make an empty composer two lines tall).
    if (!draft) { el.style.height = (isMobile ? 46 : 40) + "px"; el.style.overflowY = "hidden"; return; }
    el.style.overflowY = "auto";
    el.style.height = "auto";
    const one = isMobile ? 46 : 40;
    const need = el.scrollHeight + (el.offsetHeight - el.clientHeight);
    // One line of text keeps the one-line height exactly (no 1–2 px jump when typing starts).
    el.style.height = (need <= one + 4 ? one : Math.min(need, isMobile ? 132 : 124)) + "px";
  }, [draft, cid, showThread, isMobile]);
  // A "Not sent" message: Retry as-is, Retry as routine (its priority was
  // refused), or Edit — its text, priority and attachments go back into the
  // composer so nothing typed is lost.
  const retryFailed = (m, asRoutine) => { if (a.retryMessage) a.retryMessage(m.localId, { asRoutine: !!asRoutine }); };
  const editFailed = (m) => {
    const d = a.takeFailedMessage && a.takeFailedMessage(m.localId);
    if (!d) return;
    setDraft((cur) => (cur && cur.trim() ? d.text + " " + cur : d.text));
    if (prioOn && d.priority !== "routine") setPriority(d.priority);
    if (canAttach && d.attachments.length) setPending((prev) => d.attachments.filter((x) => !prev.some((p) => p.id === x.id)).concat(prev));
  };
  // Recall my own message while nobody has read it (server enforces unread-only).
  const recall = (m) => {
    if (!a.recallMessage) return;
    if (!window.confirm("Recall this message? It will be removed for everyone in this conversation.")) return;
    a.recallMessage(cid, m.id);
  };
  // An upload or recording belongs to the thread it STARTED in: if the user
  // has switched threads by the time it lands, it is dropped — never added to
  // another conversation's composer (it could be sent to the wrong person).
  const cidRef = React.useRef(cid);
  cidRef.current = cid;
  // Upload each chosen file, appending it to the pending chips as it lands.
  const onPickFiles = (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ""; // allow re-picking the same file later
    const startCid = cidRef.current;
    files.forEach((f) => {
      Promise.resolve(a.uploadAttachment && a.uploadAttachment(f))
        .then((res) => { if (res && res.id && cidRef.current === startCid) setPending((prev) => prev.concat([res])); })
        .catch((err) => { if (a.toast) a.toast({ tone: "rejected", title: "Upload failed", msg: (err && err.reason && err.reason.text) || f.name }); });
    });
  };
  const removePending = (id) => setPending((prev) => prev.filter((p) => p.id !== id));

  // ---- Voice messages (module: messaging.voice) --------------------------
  // Record audio with the browser MediaRecorder API, then upload it through the
  // SAME encrypted-attachment path as any file. HIPAA notes: audio bytes live in
  // memory only (never localStorage); we never send the clip to any speech-to-
  // text service (no Web Speech API); the mic stream tracks are always stopped.
  const VOICE_MAX_SECS = 180;
  const [recording, setRecording] = React.useState(false);
  const [recSecs, setRecSecs] = React.useState(0);
  const recRef = React.useRef(null);      // MediaRecorder
  const chunksRef = React.useRef([]);
  const streamRef = React.useRef(null);
  const recTimerRef = React.useRef(null);
  const recStartRef = React.useRef(0);
  const recCancelRef = React.useRef(false);
  // Voice notes travel as attachments, so they need both switches.
  const canVoice = canAttach && modOn("messaging.voice") && typeof window.MediaRecorder !== "undefined" &&
    navigator.mediaDevices && navigator.mediaDevices.getUserMedia;

  const stopTracks = () => { if (streamRef.current) { streamRef.current.getTracks().forEach((t) => t.stop()); streamRef.current = null; } };
  const clearRecTimer = () => { if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null; } };

  const startRec = async () => {
    if (recording || !conv || conv.broadcast) return;
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (err) { if (a.toast) a.toast({ tone: "rejected", title: "Microphone blocked", msg: "Allow mic access to record a voice message." }); return; }
    // Best container this recorder supports (see VOICE_TYPES): AAC/MP4 where
    // available, else WebM/Opus. A candidate the constructor still refuses is
    // skipped; the browser default is the last resort. The stored mimeType is
    // the container without ";codecs=…" (the server allow-list's form).
    let mr = null, type = "";
    for (const t of voiceTypes().concat([""])) {
      try { mr = t ? new MediaRecorder(stream, { mimeType: t }) : new MediaRecorder(stream); type = t; break; } catch (err) { mr = null; }
    }
    if (!mr) { stream.getTracks().forEach((t) => t.stop()); if (a.toast) a.toast({ tone: "rejected", title: "Recording unsupported", msg: "This browser can't record audio." }); return; }
    streamRef.current = stream; recRef.current = mr; chunksRef.current = []; recCancelRef.current = false;
    const startCid = cidRef.current;
    mr.ondataavailable = (e) => { if (e.data && e.data.size) chunksRef.current.push(e.data); };
    mr.onstop = () => {
      clearRecTimer(); stopTracks();
      const durationMs = Math.max(0, Date.now() - recStartRef.current);
      const wasCancel = recCancelRef.current; setRecording(false); setRecSecs(0);
      if (wasCancel || !chunksRef.current.length || cidRef.current !== startCid) { chunksRef.current = []; return; }
      const baseType = (mr.mimeType || type || (chunksRef.current[0] && chunksRef.current[0].type) || "audio/webm").split(";")[0].trim().toLowerCase();
      const ext = baseType.indexOf("mp4") >= 0 ? "m4a" : baseType.indexOf("ogg") >= 0 ? "ogg" : "webm";
      const blob = new Blob(chunksRef.current, { type: baseType });
      chunksRef.current = [];
      const file = new File([blob], "voice-" + Date.now() + "." + ext, { type: baseType });
      Promise.resolve(a.uploadAttachment && a.uploadAttachment(file, { durationMs }))
        .then((res) => { if (res && res.id && cidRef.current === startCid) setPending((prev) => prev.concat([res])); })
        .catch((err) => { if (a.toast) a.toast({ tone: "rejected", title: "Upload failed", msg: (err && err.reason && err.reason.text) || "Voice message" }); });
    };
    mr.start(); recStartRef.current = Date.now(); setRecording(true); setRecSecs(0);
    recTimerRef.current = setInterval(() => {
      const s = Math.floor((Date.now() - recStartRef.current) / 1000);
      setRecSecs(s);
      if (s >= VOICE_MAX_SECS) stopRec(); // hard cap; server rejects longer anyway
    }, 250);
  };
  const stopRec = () => { const mr = recRef.current; if (mr && mr.state !== "inactive") mr.stop(); };
  const cancelRec = () => { recCancelRef.current = true; stopRec(); };
  React.useEffect(() => () => { recCancelRef.current = true; clearRecTimer(); stopTracks(); }, []); // cleanup on unmount: a recording in progress is discarded
  const fmtDur = (ms) => { const s = Math.round((ms || 0) / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  const PRIO = { urgent: { label: "Urgent", color: "var(--status-pending)", bg: "var(--status-pending-bg)", icon: "alert-triangle" }, stat: { label: "STAT", color: "var(--status-rejected)", bg: "var(--status-rejected-bg)", icon: "siren" } };
  // Forwarding is SERVER-backed: POST /api/messaging/messages/:id/forward
  // creates the message in the target thread with provenance (original
  // sender + time) and carries attachments by reference. The picker resolves
  // a person to their userId (directory first, then the org-wide people map)
  // or an on-call role to its target id.
  const userIdForPerson = (p) => {
    const d = (st.directory || []).find((x) => x.name === p.name);
    if (d) return d.id;
    const op = Object.values(st.orgPeople || {}).find((x) => x.name === p.name);
    return op ? op.id : null;
  };
  const finishForward = (target) => {
    const fw = forwarding;
    setForwarding(null); setComposing(false); setQ("");
    if (!fw || fw.id == null || !a.forwardMessage) return;
    Promise.resolve(a.forwardMessage(fw.id, target, { keepPriority: keepPrio })).then((m) => {
      if (m && m.conversationId != null) { setActive(m.conversationId); if (isMobile) setMobileView("thread"); }
    });
    setKeepPrio(false);
  };
  const startWith = (p) => {
    if (forwarding) {
      const uid = p.userId != null ? p.userId : userIdForPerson(p);
      if (uid == null) { if (a.toast) a.toast({ tone: "rejected", title: "Can't forward", msg: p.name + " isn't a registered user." }); return; }
      finishForward({ participantIds: [uid] });
      return;
    }
    a.startConversation({ userId: p.userId, name: p.name, specialty: p.title || p.specialty, avatar: p.avatar, working: p.working, tint: p.working ? "emerald" : "slate" });
    setComposing(false); setQ(""); if (isMobile) setMobileView("thread");
  };

  // On-call / role addressing: whenever the compose picker opens, refresh the
  // server-resolved list of addressable roles (each already resolved to a real
  // messageable user in our org). Selecting one opens a thread named after the
  // role so it's clear who was addressed.
  const onCallTargets = st.onCallTargets || [];
  React.useEffect(() => { if (composing && a.listOnCallTargets) a.listOnCallTargets(); }, [composing]);
  const ROLE_ICON = { schedule: "calendar-clock", consult_service: "stethoscope", next_hospitalist: "repeat", care_team: "users" };
  const startRole = (t) => {
    if (forwarding) { finishForward({ roleTarget: t.id }); return; }
    if (a.startRoleConversation) a.startRoleConversation(t);
    setComposing(false); setQ(""); if (isMobile) setMobileView("thread");
  };
  // Composer templates (org-wide + mine): loaded when the picker opens.
  const templates = st.templates || [];
  React.useEffect(() => { if (tplOpen && a.listTemplates) a.listTemplates(); }, [tplOpen]);
  // Quick responses (PerfectServe parity #6): on a phone the same templates
  // sit above the message box as tap-to-insert chips — mine first, then the
  // organization's. Read from the server when Messaging opens (module on).
  const tplModOn = modOn("messaging.templates");
  React.useEffect(() => { if (isMobile && tplModOn && a.listTemplates) a.listTemplates(); }, [isMobile, tplModOn]);
  const [qrOpen, setQrOpen] = React.useState(false);
  React.useEffect(() => { setQrOpen(false); }, [cid]);
  const quickResponses = templates.filter((t) => t.scope === "mine").concat(templates.filter((t) => t.scope !== "mine"));
  const insertTemplate = (t) => {
    setDraft((d) => (d && d.trim() ? d.replace(/\s+$/, "") + " " : "") + t.body);
    if (prioOn && (t.priority === "urgent" || t.priority === "stat")) setPriority(t.priority);
    setTplOpen(false);
  };
  const myRole = st.session && st.session.role;
  const canManageOrgTemplates = myRole === "director" || myRole === "er_director" || myRole === "developer";
  // Availability line above the composer (DND / off shift) — wording per spec:
  // "<Name> is unavailable — covering: <Covering Name>", plus their own away
  // message when they set one.
  const availLine = (() => {
    if (!peerAvail || !modOn("messaging.dnd")) return null;
    if (!peerAvail.dnd && peerAvail.working !== false) return null;
    const nm = peerAvail.displayName || conv.name;
    let text = nm + " is unavailable";
    if (peerAvail.covering) text += " — covering: " + peerAvail.covering.displayName;
    else if (peerAvail.dnd) text += " — do-not-disturb, no covering provider set. STAT messages will still alert them.";
    else text += " — off shift.";
    return { text, away: peerAvail.awayMessage || null, dnd: !!peerAvail.dnd };
  })();
  const rolesShown = onCallTargets.filter((t) => t.label.toLowerCase().includes(q.toLowerCase()));

  // Mirror the Directory exactly: you can start a message with anyone in the
  // provider directory (filtered by the same search box). Picking someone you
  // already have a thread with just reopens it (startConversation dedupes).
  // Full directory of people you can message (same live source as the Directory
  // tab); shown in a large full-panel picker when composing.
  // EVERY active member of the organization, whatever their role — nurses,
  // ER physicians, directors — from GET /api/messaging/people (H6). Never
  // yourself (H2): the server leaves you out and so does this list.
  React.useEffect(() => { if (a.listMessagePeople) a.listMessagePeople(); }, []);
  React.useEffect(() => { if (composing && a.listMessagePeople) a.listMessagePeople(); }, [composing]);
  const provByUser = {};
  (st.providers || []).forEach((p) => { if (p.userId != null) provByUser[p.userId] = p; });
  const people = (st.messagePeople || (st.providers || []).filter((p) => p.userId != null).map((p) => ({ id: p.userId, userId: p.userId, name: p.name, avatar: p.avatar, role: "hospitalist", title: p.specialty, working: p.working })))
    .filter((p) => p.userId !== meId);
  const personLine = (p) => {
    const role = ROLE_NAME[p.role] || "";
    const title = p.title && p.title !== role ? p.title : "";
    return [role, title].filter(Boolean).join(" · ") + (p.working === true ? " · on shift" : p.working === false ? " · off shift" : "");
  };
  const startable = people.filter((p) => {
    const hay = (p.name + " " + (p.title || "") + " " + (ROLE_NAME[p.role] || "")).toLowerCase();
    return hay.includes(q.toLowerCase());
  });
  // ---- new group (H6) ------------------------------------------------------
  const GROUP_NAME_MAX = 80;
  const [grouping, setGrouping] = React.useState(false);
  const [groupName, setGroupName] = React.useState("");
  const [groupIds, setGroupIds] = React.useState([]);
  const [groupBusy, setGroupBusy] = React.useState(false);
  const closeCompose = () => { setComposing(false); setForwarding(null); setQ(""); setGrouping(false); setGroupName(""); setGroupIds([]); };
  const toggleGroupId = (id) => setGroupIds((cur) => (cur.indexOf(id) >= 0 ? cur.filter((x) => x !== id) : cur.concat([id])));
  const groupReady = groupName.trim().length > 0 && groupName.trim().length <= GROUP_NAME_MAX && groupIds.length >= 2 && !groupBusy;
  const createGroup = () => {
    if (!groupReady || !a.createGroup) return;
    setGroupBusy(true);
    Promise.resolve(a.createGroup(groupName.trim(), groupIds)).then((ok) => {
      setGroupBusy(false);
      if (ok) { closeCompose(); if (isMobile) setMobileView("thread"); }
    });
  };
  // ---- conversation details: who is in it (H7) ------------------------------
  const membersInfo = cid != null ? (st.groupMembers || {})[cid] : null;
  React.useEffect(() => { setDetails(false); }, [cid]);
  React.useEffect(() => { if (details && cid != null && a.loadGroupMembers) a.loadGroupMembers(cid); }, [details, cid]);
  const [addingMember, setAddingMember] = React.useState(false);
  React.useEffect(() => { setAddingMember(false); }, [details, cid]);

  // Desktop: the pane fills what is left of the window BELOW everything above
  // it. It used to assume only the 64px top bar was above — with the
  // synthetic-data strip or the alerts card showing, the composer was pushed
  // off the bottom of the screen. Measured, and re-measured when the window
  // resizes or a banner above is added or dismissed.
  const paneRef = React.useRef(null);
  const [paneTop, setPaneTop] = React.useState(64);
  React.useLayoutEffect(() => {
    if (isMobile) return undefined;
    const measure = () => {
      const el = paneRef.current;
      if (!el) return;
      const top = Math.max(0, Math.round(el.getBoundingClientRect().top + (window.scrollY || 0)));
      setPaneTop((cur) => (cur === top ? cur : top));
    };
    measure();
    window.addEventListener("resize", measure);
    let mo = null;
    const root = document.getElementById("root");
    if (root && typeof MutationObserver === "function") {
      mo = new MutationObserver(measure);
      mo.observe(root, { childList: true, subtree: true });
    }
    return () => { window.removeEventListener("resize", measure); if (mo) mo.disconnect(); };
  }, [isMobile]);

  return (
    <div ref={paneRef} data-messaging-pane style={{ display: "flex", height: isMobile ? "100%" : "calc(100vh - " + paneTop + "px)", minHeight: isMobile ? undefined : 360, width: "100%", minWidth: 0 }}>
      {/* List */}
      {showList && (
      <div style={{ width: isMobile ? "100%" : 312, minWidth: 0, flex: isMobile ? "1 1 auto" : "none", borderRight: isMobile ? "none" : "1px solid var(--border)", background: "var(--card)", display: "flex", flexDirection: "column" }}>
        <div style={{ padding: "16px 16px 12px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
            <h2 style={{ fontSize: 17, fontWeight: 700, margin: 0 }}>Messages</h2>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              {/* L4: the live connection is down — nothing new can arrive until it is back. */}
              {(st.realtimeDown || (typeof navigator !== "undefined" && navigator.onLine === false)) && (
                <span data-offline-pill role="status" title="Not connected — new messages will appear when the connection is back" style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "3px 9px", borderRadius: 99, fontSize: 11.5, fontWeight: 700, color: "var(--status-pending-fg)", background: "var(--status-pending-bg)", border: "1px solid var(--status-pending-rim)", whiteSpace: "nowrap" }}>
                  <Icon name="wifi-off" size={12} />Offline
                </span>
              )}
              <Button size="icon" variant={composing ? "secondary" : "outline"} icon={composing ? "x" : "pen-square"} aria-label={composing ? "Close new message" : "New message"} title={composing ? "Close" : "New message"} onClick={() => { if (composing) closeCompose(); else setComposing(true); }} />
            </span>
          </div>
          {/* L8: my own do-not-disturb state, where I read my messages. */}
          {st.myPrefs && st.myPrefs.dnd && modOn("messaging.dnd") && (
            <div data-my-dnd role="status" style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 10, padding: "7px 10px", borderRadius: "var(--radius-md)", fontSize: 12, lineHeight: 1.35, fontWeight: 600, color: "var(--status-pending-fg)", background: "var(--status-pending-bg)", border: "1px solid var(--status-pending-rim)" }}>
              <Icon name="moon" size={13} style={{ flex: "none" }} />
              <span>Do not disturb is on — people see you as unavailable. STAT messages still alert you.</span>
            </div>
          )}
          <Field icon="search" placeholder="Search conversations…" value={q} onChange={setQ} />
          {doneOn && (
            <div data-message-boxes role="group" aria-label="Conversation filter" style={{ display: "flex", gap: 6, marginTop: 10 }}>
              {[["inbox", "Inbox"], ["done", "Done" + (doneCount ? " · " + doneCount : "")]].map(([id, label]) => (
                <button key={id} type="button" data-box={id} aria-pressed={shownBox === id} onClick={() => setBox(id)}
                  style={{ minHeight: isMobile ? 44 : 32, minWidth: 44, padding: "0 14px", borderRadius: 99, cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700,
                    border: "1px solid " + (shownBox === id ? "var(--primary)" : "var(--border)"), background: shownBox === id ? "var(--primary-tint)" : "var(--card)", color: shownBox === id ? "var(--primary-ink)" : "var(--foreground)" }}>{label}</button>
              ))}
            </div>
          )}
        </div>

        <div style={{ overflowY: "auto", flex: 1 }}>
          {list.map((c) => {
            const last = c.messages[c.messages.length - 1];
            return (
              <button key={c.id} data-convo-row={c.id} data-done={isDone(c) ? "true" : "false"} onClick={() => openThread(c.id)}
                style={{ width: "100%", display: "flex", gap: 11, padding: isMobile ? "15px 16px" : "12px 16px", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer", textAlign: "left",
                  background: active === c.id ? "var(--primary-tint)" : "var(--card)" }}>
                {/* alignSelf: the row is a stretch flex container; a stretched
                    wrapper is taller than the avatar and would hang the
                    presence dot below the avatar's rim. */}
                <div style={{ position: "relative", flex: "none", alignSelf: "flex-start" }}>
                  <Avatar initials={c.initials} size={isMobile ? 46 : 40} tint={c.tint} />
                  {presenceOf(c) && <span data-presence={presenceOf(c)} title={presenceOf(c) === "online" ? "Online now" : "Not connected"} style={{ position: "absolute", bottom: -1, right: -1, display: "flex", border: "2px solid var(--card)", borderRadius: 99 }}><StatusDot status={presenceOf(c)} /></span>}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: isMobile ? 15.5 : 13.5, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.name}</span>
                    <span style={{ fontSize: 11, color: "var(--muted-foreground)", flex: "none", marginLeft: 6 }}>{last ? dtFmt.ago(last.at) : ""}</span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 1 }}>{c.role}</div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 3, gap: 8 }}>
                    <span style={{ fontSize: isMobile ? 14 : 12.5, color: "var(--foreground)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", opacity: .8, display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                      {/* A STAT from someone else that I have not acknowledged marks
                          the row even when a later routine message is the last one —
                          otherwise the thread that most needs opening looks like any other. */}
                      {((c.messages || []).some((m) => !m.me && m.priority === "stat" && !m.ackedByMe && m.id != null && !m.deleted) || (!c.loaded && (c.statAwaiting || 0) > 0)) && !(last && last.priority === "stat")
                        && <span data-row-stat style={{ flex: "none", fontSize: 9.5, fontWeight: 800, padding: "1px 5px", borderRadius: 4, color: "var(--on-status)", background: "var(--status-rejected)" }}>STAT</span>}
                      {last && (last.priority === "stat" || last.priority === "urgent") && <span style={{ flex: "none", fontSize: 9.5, fontWeight: 800, padding: "1px 5px", borderRadius: 4, color: "var(--on-status)", background: last.priority === "stat" ? "var(--status-rejected)" : "var(--status-pending)" }}>{last.priority === "stat" ? "STAT" : "URGENT"}</span>}
                      <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.typing ? "typing…" : (last ? (last.me ? "You: " : "") + last.text : "No messages yet")}</span>
                    </span>
                    {c.unread > 0 && !isDone(c) && <span data-unread-badge style={{ flex: "none", minWidth: 18, height: 18, padding: "0 5px", borderRadius: 99, background: "var(--primary)", color: "var(--primary-foreground)", fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center" }}>{c.unread}</span>}
                  </div>
                </div>
              </button>
            );
          })}
          {list.length === 0 && <div data-empty-box={shownBox} style={{ padding: "18px 16px 6px", fontSize: 12.5, color: "var(--muted-foreground)" }}>
            {shownBox === "done" ? "Nothing is marked Done. Mark a conversation Done from its header; a new message brings it back."
              : doneCount > 0 && !q ? "All caught up — " + doneCount + " conversation" + (doneCount === 1 ? " is" : "s are") + " in Done."
              : "No conversations yet — tap the pencil to message anyone in your organization."}
          </div>}
        </div>
      </div>
      )}

      {/* Thread. minWidth 0 + maxWidth 100%: a wide child (the priority row, a
          long word) can no longer widen the pane past the viewport and push
          Send / Templates off-screen on a phone (A.CON-SHO-41, A.NEE-SHO-1). */}
      {showThread && (
      <div data-thread-pane style={{ flex: 1, minWidth: 0, maxWidth: "100%", display: "flex", flexDirection: "column", background: "var(--secondary)", position: "relative" }}>
        {composing && (
          <div style={{ position: "absolute", inset: 0, zIndex: 5, background: "var(--card)", display: "flex", flexDirection: "column" }}>
            <div style={{ height: 60, flex: "none", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 12, padding: "0 20px" }}>
              <Icon name={forwarding ? "forward" : "pen-square"} size={18} color="var(--primary-ink)" />
              <div style={{ fontSize: 15, fontWeight: 700, flex: 1 }}>{forwarding ? "Forward to…" : grouping ? "New group" : "New message"}</div>
              {!forwarding && (
                <span data-new-group-toggle style={{ display: "inline-flex" }}>
                  <Button size="sm" variant={grouping ? "secondary" : "outline"} icon={grouping ? "user" : "users"} onClick={() => { setGrouping(!grouping); setGroupIds([]); }}>{grouping ? "One person" : "New group"}</Button>
                </span>
              )}
              <Button size="sm" variant="ghost" icon="x" onClick={closeCompose}>Close</Button>
            </div>
            {grouping && !forwarding && (
              <div data-new-group style={{ flex: "none", padding: "12px 20px", borderBottom: "1px solid var(--border)", background: "var(--secondary)", display: "flex", flexDirection: "column", gap: 8 }}>
                <label style={{ fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)" }} htmlFor="dt-group-name">Group name</label>
                <input id="dt-group-name" data-group-name value={groupName} maxLength={GROUP_NAME_MAX} onChange={(e) => setGroupName(e.target.value)} placeholder="e.g. ED–Hospitalist huddle (no patient names)" autoComplete="off"
                  style={{ height: isMobile ? 46 : 38, borderRadius: "var(--radius-md)", border: "1.5px solid var(--inverse-muted)", padding: "0 12px", fontSize: isMobile ? 16 : 14, fontFamily: "inherit", background: "var(--card)", color: "var(--foreground)", minWidth: 0 }} />
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <span data-group-count style={{ fontSize: 12.5, color: "var(--muted-foreground)", flex: 1, minWidth: 0 }}>
                    {groupIds.length === 0 ? "Pick at least two people below." : groupIds.length + " selected" + (groupIds.length < 2 ? " — pick at least two" : "") + " · " + (GROUP_NAME_MAX - groupName.length) + " characters left"}
                  </span>
                  <span data-group-create style={{ display: "inline-flex" }}>
                    <Button size="sm" icon="check" disabled={!groupReady} style={{ opacity: groupReady ? 1 : 0.5, minHeight: isMobile ? 44 : undefined }} onClick={createGroup}>{groupBusy ? "Creating…" : "Create group"}</Button>
                  </span>
                </div>
              </div>
            )}
            {forwarding && (
              <div style={{ flex: "none", padding: "10px 20px", borderBottom: "1px solid var(--border)", background: "var(--secondary)", display: "flex", alignItems: "flex-start", gap: 8 }}>
                <Icon name="forward" size={13} color="var(--muted-foreground)" style={{ marginTop: 2, flex: "none" }} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "var(--muted-foreground)", textTransform: "uppercase", letterSpacing: ".04em" }}>Forwarding</div>
                  <div style={{ fontSize: 12.5, color: "var(--foreground)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 460 }}>{forwarding.text}</div>
                  {(forwarding.attachments || []).length > 0 && <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", marginTop: 2 }}><Icon name="paperclip" size={11} style={{ verticalAlign: "-1px", marginRight: 3 }} />{forwarding.attachments.length} attachment{forwarding.attachments.length === 1 ? "" : "s"} carried along</div>}
                </div>
                {forwarding.priority && forwarding.priority !== "routine" && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600, color: PRIO[forwarding.priority] ? PRIO[forwarding.priority].color : "var(--foreground)", cursor: "pointer", flex: "none" }}>
                    <input type="checkbox" checked={keepPrio} onChange={(e) => setKeepPrio(e.target.checked)} />Keep {PRIO[forwarding.priority] ? PRIO[forwarding.priority].label : forwarding.priority}
                  </label>
                )}
              </div>
            )}
            <div style={{ padding: "12px 20px", flex: "none", borderBottom: "1px solid var(--border)" }}>
              <Field icon="search" placeholder="Search the directory by name, role or specialty…" value={q} onChange={setQ} />
            </div>
            <div style={{ flex: 1, overflowY: "auto", padding: "6px 0" }}>
              {rolesShown.length > 0 && !grouping && (
                <div>
                  <div style={{ padding: "10px 24px 6px", fontSize: 11, fontWeight: 800, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--muted-foreground)" }}>On-call / roles</div>
                  {rolesShown.map((t) => {
                    // A thread with the person this role reaches now (one role
                    // can carry several people, so match by person, not label).
                    const existing = convos.some((c) => !c.group && !c.broadcast && c.otherUserId === t.userId);
                    return (
                      <button key={t.id} data-role-target={t.id} onClick={() => startRole(t)}
                        onMouseEnter={(e) => e.currentTarget.style.background = "var(--secondary)"} onMouseLeave={(e) => e.currentTarget.style.background = "var(--card)"}
                        style={{ width: "100%", display: "flex", gap: 13, alignItems: "center", padding: "11px 24px", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer", textAlign: "left", background: "var(--card)" }}>
                        <div style={{ flex: "none", width: 40, height: 40, borderRadius: 99, background: "var(--primary-tint)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <Icon name={ROLE_ICON[t.kind] || "user-check"} size={19} color="var(--primary-ink)" />
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 14, fontWeight: 600 }}>{t.label}</div>
                          <div data-role-target-holder style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{t.holder ? "Reaches " + t.holder + " now" : "Resolves to whoever currently holds this role"}</div>
                        </div>
                        {existing
                          ? <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>Open thread</span>
                          : <MessagePill />}
                      </button>
                    );
                  })}
                  <div style={{ padding: "10px 24px 6px", fontSize: 11, fontWeight: 800, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--muted-foreground)" }}>Directory</div>
                </div>
              )}
              {startable.length === 0 && (rolesShown.length === 0 || grouping) && <div style={{ padding: 28, textAlign: "center", fontSize: 13, color: "var(--muted-foreground)" }}>{q ? 'No one in your organization matches "' + q + '".' : "Nobody else in your organization has an account yet."}</div>}
              {startable.map((p) => {
                const existing = convos.some((c) => !c.group && !c.broadcast && c.otherUserId === p.userId);
                const picked = groupIds.indexOf(p.userId) >= 0;
                return (
                  <button key={p.userId} data-person={p.userId} data-person-role={p.role} aria-pressed={grouping ? picked : undefined} onClick={() => (grouping && !forwarding ? toggleGroupId(p.userId) : startWith(p))}
                    onMouseEnter={(e) => e.currentTarget.style.background = "var(--secondary)"} onMouseLeave={(e) => e.currentTarget.style.background = picked ? "var(--primary-tint)" : "var(--card)"}
                    style={{ width: "100%", display: "flex", gap: 13, alignItems: "center", padding: "11px 24px", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer", textAlign: "left", background: picked ? "var(--primary-tint)" : "var(--card)" }}>
                    <div style={{ position: "relative", flex: "none" }}>
                      <Avatar initials={p.avatar} size={40} tint={p.working ? "emerald" : "slate"} />
                      {p.working != null && <span style={{ position: "absolute", bottom: -1, right: -1, display: "flex", border: "2px solid var(--card)", borderRadius: 99 }}><StatusDot status={p.working ? "online" : "offline"} pulse={p.working} /></span>}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>{p.name}</div>
                      <div data-person-title style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>{personLine(p)}</div>
                    </div>
                    {grouping && !forwarding
                      ? <span aria-hidden="true" style={{ width: 24, height: 24, flex: "none", borderRadius: 6, border: "2px solid " + (picked ? "var(--primary)" : "var(--border)"), background: picked ? "var(--primary)" : "var(--card)", display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{picked && <Icon name="check" size={15} color="var(--primary-foreground)" />}</span>
                      : existing
                        ? <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>Open thread</span>
                        : <MessagePill />}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {conv ? (<React.Fragment>
        <div style={{ height: 60, flex: "none", background: "var(--card)", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 12, padding: isMobile ? "0 12px" : "0 20px" }}>
          {isMobile && <button type="button" data-thread-back onClick={backToList} title="Back" aria-label="Back to conversations" style={{ width: 44, height: 44, marginLeft: -8, borderRadius: "var(--radius-md)", border: "none", background: "transparent", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}><Icon name="arrow-left" size={23} /></button>}
          <Avatar initials={conv.initials} size={36} tint={conv.tint} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{conv.name}</div>
            <div style={{ fontSize: 12, color: "var(--muted-foreground)", display: "flex", alignItems: "center", gap: 5, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden" }}>
              {conv.patientId != null && <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "1px 8px", borderRadius: 99, fontSize: 10.5, fontWeight: 700, color: "var(--primary-ink)", background: "var(--primary-tint)", border: "1px solid var(--primary)", marginRight: 6, flex: "none" }}><Icon name="clipboard-list" size={11} />Patient thread</span>}
              {conv.typing ? <span style={{ color: "var(--status-active)", fontWeight: 600 }}>typing…</span>
                : <>{presenceOf(conv) === "online" && <StatusDot status="online" pulse />}<span data-thread-status={presenceOf(conv) || "unknown"} style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{presenceOf(conv) === "online" ? "Online · " + conv.role : conv.role}</span></>}
            </div>
          </div>
          {doneOn && conv.id != null && typeof conv.id === "number" && (() => {
            const d = isDone(conv);
            const label = d ? "Move back to inbox" : "Mark done";
            return (
              <span data-done-toggle={d ? "done" : "open"} style={{ flex: "none", display: "inline-flex" }}>
                <Button size="icon" variant="ghost" icon={d ? "inbox" : "check-check"} title={label} aria-label={label} style={isMobile ? { width: 44, height: 44 } : null}
                  onClick={() => { Promise.resolve(a.setConversationDone && a.setConversationDone(conv.id, !d)).then((ok) => { if (ok && !d && isMobile) setMobileView("list"); }); }} />
              </span>
            );
          })()}
          {/* No call button: voice isn't a real capability yet — no fake affordances. */}
          <span data-thread-details style={{ flex: "none", display: "inline-flex" }}>
            {/* Who this is — not a message count: this device holds only the
                pages it has loaded (A.CON comms-account #14). */}
            <Button size="icon" variant={details ? "secondary" : "ghost"} icon="info" title="Conversation details" aria-label="Conversation details" aria-expanded={details} style={isMobile ? { width: 44, height: 44 } : null} onClick={() => setDetails(!details)} />
          </span>
        </div>

        {/* Conversation details: WHO is in it (H7) — the server's member list,
            with each person's role. In a group, its creator (or a director in
            it) can add or remove people; anyone can leave. All server-enforced
            and audited. */}
        {details && (
          <div data-thread-details-panel role="region" aria-label="Conversation details" style={{ flex: "none", maxHeight: isMobile ? "55%" : 320, overflowY: "auto", background: "var(--card)", borderBottom: "1px solid var(--border)", padding: isMobile ? "10px 12px" : "12px 20px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".05em", textTransform: "uppercase", color: "var(--muted-foreground)", flex: 1 }}>
                {conv.broadcast ? "Broadcast" : conv.group ? "Members" + (membersInfo ? " · " + membersInfo.members.length : "") : "In this conversation"}
              </div>
              {membersInfo && membersInfo.canManage && (
                <span data-member-add-toggle style={{ display: "inline-flex" }}>
                  <Button size="sm" variant={addingMember ? "secondary" : "outline"} icon={addingMember ? "x" : "user-plus"} onClick={() => setAddingMember(!addingMember)}>{addingMember ? "Done" : "Add people"}</Button>
                </span>
              )}
            </div>
            {!membersInfo && (conv.group || conv.broadcast
              ? <div role="status" style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>Loading…</div>
              : <div data-member-peer style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 0", borderTop: "1px solid var(--border)" }}>
                  <Avatar initials={conv.initials} size={30} tint={conv.tint} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{conv.name}</div>
                    <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{conv.role}{presenceOf(conv) === "online" ? " · online now" : ""}</div>
                  </div>
                </div>)}
            {membersInfo && membersInfo.members.map((mb) => (
              <div key={mb.userId} data-member={mb.userId} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 0", borderTop: "1px solid var(--border)" }}>
                <Avatar initials={(mb.displayName || "?").split(/\s+/).filter((w) => !/^dr\.?$/i.test(w)).map((w) => w[0]).slice(0, 2).join("").toUpperCase()} size={30} tint="slate" />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{mb.displayName}{mb.me ? " (you)" : ""}</div>
                  <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{[ROLE_NAME[mb.role] || mb.role, mb.jobTitle, mb.creator ? "created this group" : null, mb.active === false ? "account deactivated" : null].filter(Boolean).join(" · ")}</div>
                </div>
                {membersInfo.canManage && !mb.me && (
                  <button type="button" data-member-remove={mb.userId} onClick={() => { if (window.confirm("Remove " + mb.displayName + " from this group? They will no longer see it.")) a.removeGroupMember(cid, mb.userId); }}
                    style={{ minHeight: isMobile ? 44 : 30, padding: "0 12px", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--destructive)", fontSize: 12.5, fontWeight: 700, fontFamily: "inherit", cursor: "pointer", flex: "none" }}>Remove</button>
                )}
                {membersInfo.canLeave && mb.me && membersInfo.members.length > 2 && (
                  <button type="button" data-member-leave onClick={() => { if (window.confirm("Leave this group? You will no longer see it.")) Promise.resolve(a.removeGroupMember(cid, mb.userId)).then((ok) => { if (ok) { setDetails(false); setActive(null); if (isMobile) backToList(); } }); }}
                    style={{ minHeight: isMobile ? 44 : 30, padding: "0 12px", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontSize: 12.5, fontWeight: 700, fontFamily: "inherit", cursor: "pointer", flex: "none" }}>Leave</button>
                )}
              </div>
            ))}
            {membersInfo && conv.group && !membersInfo.canManage && membersInfo.canLeave && (
              <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", marginTop: 6 }}>Only the person who created this group, or a director in it, can add or remove people.</div>
            )}
            {membersInfo && membersInfo.canManage && addingMember && (
              <div data-member-add-list style={{ marginTop: 8, borderTop: "1px solid var(--border)", paddingTop: 8 }}>
                {people.filter((p) => !membersInfo.members.some((mb) => mb.userId === p.userId)).map((p) => (
                  <button key={p.userId} type="button" data-member-add={p.userId} onClick={() => a.addGroupMember(cid, p.userId)}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, minHeight: isMobile ? 44 : 34, padding: "4px 6px", border: "none", borderRadius: 8, background: "transparent", cursor: "pointer", textAlign: "left", fontFamily: "inherit" }}>
                    <Icon name="plus" size={14} color="var(--primary-ink)" />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--foreground)" }}>{p.name}</span>
                    <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{personLine(p)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* M3: an unacknowledged STAT in this thread that is not on screen. */}
        {statDueId != null && statOff && !details && (
          <button type="button" data-stat-jump onClick={showStat}
            style={{ flex: "none", width: "100%", minHeight: 44, display: "flex", alignItems: "center", gap: 8, padding: "0 14px", border: "none", borderBottom: "1px solid rgba(255,255,255,.3)", background: "#B91C1C", color: "#fff", cursor: "pointer", fontFamily: "inherit", fontSize: 13.5, fontWeight: 700, textAlign: "left" }}>
            <Icon name="siren" size={16} color="#fff" style={{ flex: "none" }} />
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{statDue.length === 1 ? "A STAT message here is" : statDue.length + " STAT messages here are"} not acknowledged</span>
            <span style={{ flex: "none", padding: "5px 12px", borderRadius: 99, background: "#fff", color: "#991B1B", fontSize: 12.5, fontWeight: 800 }}>Show</span>
          </button>
        )}
        {/* Availability line for a 1:1 peer (DND / off shift + their away message). */}
        {availLine && (
          <div data-availability-line style={{ flex: "none", padding: "9px 16px", display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12.5, lineHeight: 1.4,
            background: availLine.dnd ? "var(--status-pending-bg)" : "var(--secondary)", color: availLine.dnd ? "var(--status-pending-fg)" : "var(--muted-foreground)", borderBottom: "1px solid " + (availLine.dnd ? "var(--status-pending-rim)" : "var(--border)") }}>
            <Icon name={availLine.dnd ? "moon" : "clock"} size={14} style={{ flex: "none", marginTop: 2 }} />
            <span style={{ minWidth: 0 }}>
              <span style={{ fontWeight: 600 }}>{availLine.text}</span>
              {availLine.away && <span style={{ display: "block", marginTop: 2, fontStyle: "italic", opacity: .9 }}>“{availLine.away}”</span>}
            </span>
          </div>
        )}

        <div ref={setThreadEl} data-thread-scroll onScroll={onThreadScroll} onWheel={releaseStatHold} onTouchMove={releaseStatHold} style={{ flex: 1, minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden", padding: isMobile ? "14px 12px" : 20, display: "flex", flexDirection: "column", gap: isMobile ? 10 : 12 }}>
          <div style={{ textAlign: "center", fontSize: 11.5, color: "var(--muted-foreground)" }}>
            <span style={{ background: "var(--card)", padding: "3px 12px", borderRadius: 99, border: "1px solid var(--border)" }}>
              <Icon name="lock" size={11} style={{ marginRight: 4, verticalAlign: "-1px" }} />Encrypted in transit · access audited
            </span>
          </div>
          {/* Threads load a page at a time (A.CON-SHO-65): the newest page when
              opened, older ones on request. */}
          {conv.loaded === false && (
            <div data-thread-loading role="status" style={{ textAlign: "center", fontSize: 12, color: "var(--muted-foreground)" }}>Loading conversation…</div>
          )}
          {conv.loaded && conv.hasEarlier && a.loadEarlier && (
            <div style={{ textAlign: "center" }}>
              <button type="button" data-load-earlier onClick={loadEarlier} disabled={!!conv.loadingEarlier}
                style={{ minHeight: isMobile ? 44 : 30, padding: "0 16px", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--primary-ink)", fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: conv.loadingEarlier ? "default" : "pointer", opacity: conv.loadingEarlier ? 0.7 : 1 }}>
                {conv.loadingEarlier ? "Loading…" : "Load earlier messages"}
              </button>
            </div>
          )}
          {conv.messages.map((m, i) => {
            const prio = PRIO[m.priority];
            const rc = m.me ? RECEIPT[m.receipt] : null;
            const canForward = !conv.broadcast && m.id != null && (m.text || (m.attachments || []).length > 0) && modOn("messaging.forwarding");
            const canRecall = m.me && m.id != null && !conv.broadcast && modOn("messaging.recall") && m.receipt !== "read" && !(m.ackCount > 0);
            const seenBy = conv.group && m.id != null && (m.deliveries || []).length > 0;
            return (
            <div key={m.id != null ? "m" + m.id : (m.localId || "i" + i)} data-message data-message-id={m.id != null ? m.id : undefined} data-local={m.local ? "" : undefined}
              style={{ display: "flex", justifyContent: m.me ? "flex-end" : "flex-start", minWidth: 0 }}>
              <div style={{ maxWidth: isMobile ? "82%" : "62%", minWidth: 0 }}>
                {/* H7: in a group, every bubble that is not mine says who wrote it. */}
                {!m.me && (conv.group || conv.broadcast) && (() => {
                  const who = (st.orgPeople || {})[m.senderId] || (st.directory || []).find((d) => d.id === m.senderId) || null;
                  const nm = m.senderName || (who && who.name) || "Unknown sender";
                  const role = who ? (who.role && who.role !== "hospitalist" ? (who.specialty || ROLE_NAME[who.role]) : (who.specialty || ROLE_NAME.hospitalist)) : "";
                  return (
                    <div data-sender={m.senderId} style={{ fontSize: isMobile ? 12.5 : 11.5, fontWeight: 700, color: "var(--foreground)", marginBottom: 3, display: "flex", gap: 6, alignItems: "baseline", minWidth: 0 }}>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{nm}</span>
                      {role && <span data-sender-role style={{ fontWeight: 500, color: "var(--muted-foreground)", whiteSpace: "nowrap" }}>{role}</span>}
                    </div>
                  );
                })()}
                {prio && (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4, marginBottom: 4, padding: "2px 8px", borderRadius: 99, fontSize: 10.5, fontWeight: 800, letterSpacing: ".03em", color: prio.color, background: prio.bg, border: "1px solid " + prio.color + "55", float: m.me ? "right" : "left" }}>
                    <Icon name={prio.icon} size={11} />{prio.label}
                  </div>
                )}
                {/* Provenance of a forwarded message (server-stamped, never editable). */}
                {m.forwardedFrom && (
                  <div data-forwarded-from style={{ clear: "both", display: "flex", alignItems: "center", gap: 5, fontSize: 11, fontWeight: 600, color: "var(--muted-foreground)", marginBottom: 3, justifyContent: m.me ? "flex-end" : "flex-start" }}>
                    <Icon name="forward" size={11} />Forwarded from {m.forwardedFrom.senderName || "unknown"} · {m.forwardedFrom.sentAt ? dtFmt.ago(new Date(m.forwardedFrom.sentAt).getTime()) : ""}
                  </div>
                )}
                {m.text && (
                <div style={{ clear: "both", whiteSpace: "pre-wrap", overflowWrap: "anywhere", padding: isMobile ? "10px 14px" : "9px 13px", borderRadius: isMobile ? 16 : 14, fontSize: isMobile ? 15.5 : 13.5, lineHeight: 1.45,
                  background: m.me ? (m.receipt === "failed" ? "var(--status-rejected-bg)" : "var(--primary)") : "var(--card)", color: m.me ? (m.receipt === "failed" ? "var(--status-rejected-fg)" : "var(--primary-foreground)") : "var(--foreground)",
                  opacity: m.receipt === "sending" ? .75 : 1,
                  border: m.me ? (m.receipt === "failed" ? "1px solid var(--status-rejected-rim)" : "none") : (prio ? "1px solid " + prio.color + "88" : "1px solid var(--border)"),
                  borderBottomRightRadius: m.me ? 4 : 14, borderBottomLeftRadius: m.me ? 14 : 4 }}>{m.text}</div>
                )}
                {/* Attachments open IN the app (A.NEE-NEE-1/2): thumbnails and
                    chips are buttons for the in-app viewer, which fetches the
                    bytes with this document's session — never window.open or
                    target=_blank. Every fetch is access-checked + audited
                    server-side. An unsent message lists its files by name only. */}
                {(m.attachments || []).map((at) => {
                  const kind = attachmentKind(at);
                  if (m.local) return (
                    <span key={at.id} style={{ clear: "both", marginTop: 6, display: "flex", alignItems: "center", gap: 7, padding: "7px 11px", borderRadius: 12, background: "var(--card)", border: "1px solid var(--border)", fontSize: 13, color: "var(--foreground)", maxWidth: 260, minWidth: 0 }}>
                      <Icon name={kind === "audio" ? "mic" : "paperclip"} size={14} color="var(--muted-foreground)" />
                      <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{kind === "audio" ? "Voice message" : (at.fileName || "Attachment")}</span>
                    </span>
                  );
                  if (kind === "audio") return <VoiceNote key={at.id} at={at} isMobile={isMobile} actions={a} fmtDur={fmtDur} />;
                  if (kind === "image") return (
                    <button key={at.id} type="button" data-attachment-open data-kind="image" onClick={() => setViewing(at)} aria-label={"Open image " + (at.fileName || "")}
                      style={{ clear: "both", display: "block", marginTop: 6, padding: 0, border: "none", background: "transparent", cursor: "pointer", maxWidth: "100%" }}>
                      <img src={attachmentUrl(at)} alt={at.fileName} decoding="async" onLoad={onLateContent}
                        style={{ maxWidth: "min(220px, 100%)", maxHeight: 220, borderRadius: 10, display: "block", border: "1px solid var(--border)" }} />
                    </button>
                  );
                  return (
                    <button key={at.id} type="button" data-attachment-open data-kind={kind} onClick={() => setViewing(at)} aria-label={"Open " + (at.fileName || "attachment")}
                      style={{ clear: "both", marginTop: 6, display: "flex", alignItems: "center", gap: 9, padding: isMobile ? "11px 13px" : "9px 12px", borderRadius: 12, textAlign: "left", fontFamily: "inherit", cursor: "pointer",
                        background: "var(--card)", border: "1px solid var(--border)", color: "var(--foreground)", maxWidth: 260, minWidth: 0, width: "100%" }}>
                      <Icon name={kind === "pdf" || kind === "text" ? "file-text" : "paperclip"} size={16} color="var(--muted-foreground)" />
                      <span style={{ minWidth: 0 }}>
                        <span style={{ display: "block", fontSize: isMobile ? 14 : 12.5, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{at.fileName}</span>
                        <span style={{ display: "block", fontSize: 11, color: "var(--muted-foreground)" }}>{fmtBytes(at.byteSize)}</span>
                      </span>
                    </button>
                  );
                })}
                {/* Recipient: acknowledge an unacked STAT/urgent message. A full
                    44px target on phones, set apart from the footer controls
                    below it (A.CON-MIN-8). */}
                {!m.me && m.priority === "stat" && !m.ackedByMe && m.id != null && (
                  <div style={{ clear: "both", fontSize: 11.5, marginTop: 4 }}>
                    <StatClock m={m} rows={(m.deliveries || []).filter((d) => d.userId === meId && !d.acknowledgedAt)} timings={st.statTimings} />
                  </div>
                )}
                {!m.me && prio && !m.ackedByMe && m.id != null && (
                  <button type="button" data-ack data-ack-priority={m.priority} onClick={() => a.acknowledgeMessage(conv.id, m.id)}
                    style={{ clear: "both", marginTop: isMobile ? 8 : 5, marginBottom: isMobile ? 6 : 0, display: "inline-flex", alignItems: "center", gap: 6, minHeight: isMobile ? 44 : undefined, padding: isMobile ? "0 20px" : "4px 12px", borderRadius: 99, cursor: "pointer", fontSize: isMobile ? 14 : 12, fontWeight: 700, fontFamily: "inherit", color: "var(--primary-foreground)", background: prio.color, border: "none" }}>
                    <Icon name="check" size={isMobile ? 15 : 12} />Acknowledge
                  </button>
                )}
                {/* A message this device could not send: why, and what to do. */}
                {m.local && m.receipt === "failed" && (
                  <div data-failed-actions style={{ clear: "both", marginTop: 4, display: "flex", flexDirection: "column", alignItems: m.me ? "flex-end" : "flex-start", gap: 2 }}>
                    <span role="alert" style={{ fontSize: 12, color: "var(--destructive)", fontWeight: 600, textAlign: "right" }}>{(m.failReason && m.failReason.text) || "Not sent."}</span>
                    <span style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-end" }}>
                      <button type="button" data-retry onClick={() => retryFailed(m, false)} style={failBtn(isMobile, true)}><Icon name="rotate-ccw" size={13} />Retry</button>
                      {m.failReason && m.failReason.code === "priority_disabled" && (
                        <button type="button" data-send-routine onClick={() => retryFailed(m, true)} style={failBtn(isMobile, false)}>Send as routine</button>
                      )}
                      <button type="button" data-edit-failed onClick={() => editFailed(m)} style={failBtn(isMobile, false)}><Icon name="pencil" size={13} />Edit</button>
                    </span>
                  </div>
                )}
                <div data-message-footer style={{ clear: "both", fontSize: 10.5, color: "var(--muted-foreground)", marginTop: 3, display: "flex", flexWrap: "wrap", columnGap: isMobile ? 2 : 4, rowGap: 0, justifyContent: m.me ? "flex-end" : "flex-start", alignItems: "center" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, minHeight: isMobile ? 24 : undefined }}>
                    {fmtTime(m.at)}
                    {/* Sender's receipt — from the server's delivery rows, or this
                        device's own Sending… / Not sent (A.CON-SHO-26). */}
                    {rc && (
                      <span data-receipt={m.receipt} title={rc[2]} aria-label={rc[2]} role="img" style={{ display: "inline-flex", alignItems: "center", gap: 3, color: rc[1], fontWeight: 600 }}>
                        <Icon name={rc[0]} size={12} color={rc[1]} />{rc[2]}
                      </span>
                    )}
                    {/* Sender: ack status for a STAT/urgent the server stored. */}
                    {m.me && prio && !m.local && (m.ackCount > 0
                      ? <span style={{ color: "var(--status-active)", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 3 }}><Icon name="check-check" size={12} />Acknowledged</span>
                      : <React.Fragment>
                          <span style={{ color: prio.color, fontWeight: 600 }}>Awaiting ack…</span>
                          <StatClock m={m} rows={(m.deliveries || []).filter((d) => !d.acknowledgedAt)} timings={st.statTimings} />
                        </React.Fragment>)}
                    {!m.me && m.ackedByMe && prio && <span style={{ color: "var(--status-active)", fontWeight: 600 }}>✓ You acknowledged</span>}
                  </span>
                  {/* Group threads: per-recipient status, tap to expand. */}
                  {seenBy && (
                    <button type="button" data-recipient-status onClick={() => setStatusFor(statusFor === m.id ? null : m.id)} title="Who has seen this"
                      style={Object.assign(footBtn(isMobile), { textDecoration: "underline dotted" })}>
                      Seen by {m.deliveries.filter((d) => d.readAt).length}{prio ? " · Acked by " + m.deliveries.filter((d) => d.acknowledgedAt).length : ""} of {m.deliveries.length}
                    </button>
                  )}
                  {/* Forward this message to another person or on-call role (server-backed). */}
                  {canForward && (
                    <button type="button" data-forward onClick={() => { setForwarding(m); setKeepPrio(false); setComposing(true); setQ(""); }} title="Forward" aria-label="Forward message" style={footBtn(isMobile)}>
                      <Icon name="forward" size={isMobile ? 14 : 12} />Forward
                    </button>
                  )}
                  {/* Recall my own message while it is still unread (A.CON-SHO-25). */}
                  {canRecall && (
                    <button type="button" data-recall onClick={() => recall(m)} title="Recall (unsend) — only while unread" aria-label="Recall message" style={footBtn(isMobile)}>
                      <Icon name="undo-2" size={isMobile ? 14 : 12} />Recall
                    </button>
                  )}
                </div>
                {statusFor === m.id && (m.deliveries || []).length > 0 && (
                  <div data-recipient-status-list style={{ clear: "both", marginTop: 4, padding: "8px 10px", borderRadius: 10, background: "var(--card)", border: "1px solid var(--border)", fontSize: 11.5, display: "flex", flexDirection: "column", gap: 4 }}>
                    {m.deliveries.map((d) => {
                      const S = { acknowledged: ["check-check", "var(--status-active)", "Acknowledged"], read: ["check-check", "var(--status-active)", "Read"], delivered: ["check-check", "var(--muted-foreground)", "Delivered"], sent: ["check", "var(--muted-foreground)", "Sent — not on their device yet"] }[d.status] || ["clock", "var(--muted-foreground)", d.status];
                      const at = d.acknowledgedAt || d.readAt || d.deliveredAt;
                      return (
                        <div key={d.userId} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <Icon name={S[0]} size={12} color={S[1]} />
                          <span style={{ flex: 1, fontWeight: 600, color: "var(--foreground)" }}>{d.displayName || ("User " + d.userId)}</span>
                          <span style={{ color: S[1], fontWeight: 600 }}>{S[2]}</span>
                          {at && <span style={{ color: "var(--muted-foreground)" }}>{fmtTime(new Date(at).getTime())}</span>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
            );
          })}
          {conv.typing && (
            <div style={{ display: "flex", justifyContent: "flex-start" }}>
              <div style={{ padding: "11px 15px", borderRadius: 14, borderBottomLeftRadius: 4, background: "var(--card)", border: "1px solid var(--border)", display: "flex", gap: 4 }}>
                {[0, 1, 2].map((d) => <span key={d} style={{ width: 6, height: 6, borderRadius: 99, background: "var(--muted-foreground)", animation: "dt-pulse 1.2s infinite", animationDelay: d * 0.18 + "s" }} />)}
              </div>
            </div>
          )}
        </div>

        {/* Pending attachments (uploaded, not yet sent) — removable chips shown
            above the Priority row. Synthetic-data pilot only: no PHI in filenames. */}
        {!conv.broadcast && pending.length > 0 && (
          <div style={{ flex: "none", padding: isMobile ? "8px 12px 0" : "8px 16px 0", background: "var(--card)", display: "flex", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
            {pending.map((p) => (
              <span key={p.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: isMobile ? "0 4px 0 10px" : "5px 9px", borderRadius: 99, fontSize: isMobile ? 13 : 12, fontWeight: 500, color: "var(--foreground)", background: "var(--secondary)", border: "1px solid var(--border)", maxWidth: "100%", minWidth: 0 }}>
                <Icon name={p.isAudio ? "mic" : "paperclip"} size={13} color="var(--muted-foreground)" />
                <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{p.isAudio ? ("Voice message" + (p.durationMs ? " · " + fmtDur(p.durationMs) : "")) : p.fileName}</span>
                <button type="button" onClick={() => removePending(p.id)} title="Remove" aria-label={"Remove " + (p.isAudio ? "voice message" : p.fileName)} style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--muted-foreground)", padding: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: isMobile ? 40 : undefined, minHeight: isMobile ? 40 : undefined, flex: "none" }}><Icon name="x" size={isMobile ? 15 : 13} /></button>
              </span>
            ))}
          </div>
        )}
        {/* Template picker (search, insert into the draft, preselect priority)
            with a small manage view — anchored above the composer. */}
        {tplOpen && !conv.broadcast && modOn("messaging.templates") && (
          <TemplatePicker templates={templates} onPick={insertTemplate} onClose={() => setTplOpen(false)} canManageOrg={canManageOrgTemplates} actions={a} isMobile={isMobile} />
        )}
        {/* Quick responses: one tap inserts the text (and presets an urgent /
            STAT priority) through the same path as the Templates picker. Shut
            by default: on a phone the Templates button in the row below opens
            THIS panel (its "All templates" opens the searchable picker), so
            quick responses cost the message list no height and the row no
            width on a short or narrow viewport (keyboard up, landscape, 375); open, the chips WRAP inside the pane —
            nothing is laid out past the right edge — and the panel caps its
            own height and is the element that gives way on a short viewport
            (flex-shrink down to one chip row; it scrolls inside itself), so
            the composer and Send stay on screen with the keyboard up. */}
        {isMobile && qrOpen && !conv.broadcast && !recording && tplModOn && (
          <div data-quick-responses role="toolbar" aria-label="Quick responses" style={{ flex: "0 1 auto", minHeight: 52, padding: "8px 12px 0", background: "var(--card)", display: "flex", flexWrap: "wrap", alignContent: "flex-start", gap: 6, minWidth: 0, maxWidth: "100%", boxSizing: "border-box", maxHeight: 200, overflowY: "auto", overflowX: "hidden" }}>
            {quickResponses.map((t) => (
              <button key={t.id} type="button" data-quick-response={t.id} onClick={() => { insertTemplate(t); setQrOpen(false); }} title={t.body}
                style={{ flex: "none", minHeight: 44, maxWidth: "100%", padding: "0 14px", borderRadius: 99, cursor: "pointer", fontSize: 14, fontWeight: 600, fontFamily: "inherit", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", boxSizing: "border-box",
                  color: t.priority === "stat" ? "var(--status-rejected)" : t.priority === "urgent" ? "var(--status-pending)" : "var(--foreground)", background: t.scope === "mine" ? "var(--primary-tint)" : "var(--secondary)", border: "1px solid " + (t.priority === "stat" ? "var(--status-rejected-rim)" : t.priority === "urgent" ? "var(--status-pending-rim)" : "var(--border)") }}>
                {t.title}
              </button>
            ))}
            <button type="button" data-quick-response-manage onClick={() => a.setNav("quick-responses")} aria-label="Edit quick responses"
              style={{ flex: "none", minHeight: 44, minWidth: 44, maxWidth: "100%", padding: "0 12px", borderRadius: 99, cursor: "pointer", fontSize: 14, fontWeight: 600, fontFamily: "inherit", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 5, color: "var(--primary-ink)", background: "transparent", border: "1px dashed var(--border)", boxSizing: "border-box" }}>
              <Icon name={quickResponses.length ? "pencil" : "plus"} size={14} />{quickResponses.length ? "Edit" : "Add quick response"}
            </button>
            <button type="button" data-quick-responses-all onClick={() => { setQrOpen(false); setTplOpen(true); }}
              style={{ flex: "none", minHeight: 44, minWidth: 44, maxWidth: "100%", padding: "0 12px", borderRadius: 99, cursor: "pointer", fontSize: 14, fontWeight: 600, fontFamily: "inherit", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 5, color: "var(--primary-ink)", background: "transparent", border: "1px solid var(--border)", boxSizing: "border-box" }}>
              <Icon name="search" size={14} />All templates
            </button>
          </div>
        )}
        {/* Priority chips + Templates. Each control appears only while its org
            module is on (A.CON-SHO-40). The row WRAPS instead of widening the
            pane, so on a 375px phone nothing is pushed off-screen (A.CON-SHO-41);
            the "Priority" caption is for screen readers there. */}
        {!conv.broadcast && (prioOn || modOn("messaging.templates")) && (
          <div data-priority-row style={{ flex: "none", padding: isMobile ? "8px 12px 0" : "8px 16px 0", background: "var(--card)", display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", minWidth: 0 }}>
            {prioOn && (
              <div role="radiogroup" aria-label="Priority" style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", minWidth: 0 }}>
                <span aria-hidden="true" style={isMobile ? { position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" } : { fontSize: 11.5, color: "var(--muted-foreground)", marginRight: 2 }}>Priority</span>
                {[["routine", "Routine", "var(--muted-foreground)"], ["urgent", "Urgent", "var(--status-pending)"], ["stat", "STAT", "var(--status-rejected)"]].map(([id, label, color]) => (
                  <button key={id} type="button" role="radio" aria-checked={priority === id} onClick={() => setPriority(id)}
                    style={{ minHeight: isMobile ? 44 : undefined, padding: isMobile ? "0 10px" : "3px 11px", borderRadius: 99, cursor: "pointer", fontSize: isMobile ? 13 : 11.5, fontWeight: 700, fontFamily: "inherit", whiteSpace: "nowrap",
                      color: priority === id ? "var(--on-status)" : color, background: priority === id ? color : "transparent",
                      border: "1px solid " + (priority === id ? color : "var(--border)") }}>{label}</button>
                ))}
              </div>
            )}
            {modOn("messaging.templates") && (
              <button type="button" data-templates data-quick-responses-toggle={isMobile ? "" : undefined}
                onClick={() => { if (isMobile) { setQrOpen(!(qrOpen || tplOpen)); setTplOpen(false); } else setTplOpen(!tplOpen); }}
                title={isMobile ? "Quick responses and templates" : "Insert a message template"} aria-label={isMobile ? "Templates — quick responses" : undefined} aria-expanded={isMobile ? qrOpen || tplOpen : tplOpen}
                style={{ marginLeft: "auto", minHeight: isMobile ? 44 : undefined, padding: isMobile ? "0 10px" : "3px 11px", borderRadius: 99, cursor: "pointer", fontSize: isMobile ? 13 : 11.5, fontWeight: 700, fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", flex: "none",
                  color: tplOpen || qrOpen ? "var(--primary-foreground)" : "var(--primary-ink)", background: tplOpen || qrOpen ? "var(--primary)" : "transparent", border: "1px solid " + (tplOpen || qrOpen ? "var(--primary)" : "var(--border)") }}>
                <Icon name="file-text" size={12} />Templates
              </button>
            )}
          </div>
        )}
        {/* No safe-area term here: the mobile shell's <main> already reserves the
            tab bar height + home-indicator inset (index.html), so adding it again
            left a blank band above the tab bar (A.CON-SHO-45/46/60). */}
        {/* H1: with STAT selected, WHO it goes to is spelled out above the box. */}
        {!conv.broadcast && priority === "stat" && (
          <div data-stat-recipient role="status" style={{ flex: "none", padding: isMobile ? "8px 12px 0" : "8px 16px 0", background: "var(--card)", display: "flex", alignItems: "center", gap: 7, fontSize: isMobile ? 13.5 : 12.5, fontWeight: 700, color: "var(--status-rejected)", minWidth: 0 }}>
            <Icon name="siren" size={14} color="var(--status-rejected)" style={{ flex: "none" }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>STAT to: {conv.name}{conv.group ? " (" + (conv.participantIds || []).filter((id) => id !== meId).length + " people)" : ""}</span>
          </div>
        )}
        {/* M5: a template placeholder still in the text — Send stays off until
            it is replaced or removed. Tapping one selects it in the box. */}
        {!conv.broadcast && draftPlaceholders.length > 0 && (
          <div data-placeholder-warning role="alert" style={{ flex: "none", padding: isMobile ? "8px 12px 0" : "8px 16px 0", background: "var(--card)", display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, fontSize: isMobile ? 13 : 12, fontWeight: 600, color: "var(--status-pending-fg)", minWidth: 0 }}>
            <Icon name="alert-triangle" size={14} style={{ flex: "none" }} />
            <span>Replace or remove before sending:</span>
            {draftPlaceholders.map((ph) => (
              <button key={ph} type="button" data-placeholder={ph} onClick={() => selectPlaceholder(ph)} title="Select it in the message"
                style={{ minHeight: isMobile ? 44 : 24, padding: "0 9px", borderRadius: 6, border: "1px solid var(--status-pending-rim)", background: "var(--status-pending-bg)", color: "var(--status-pending-fg)", fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: isMobile ? 13.5 : 12, fontWeight: 700, cursor: "pointer" }}>{ph}</button>
            ))}
          </div>
        )}
        <div data-composer style={{ flex: "none", padding: isMobile ? "10px 12px" : 16, background: "var(--card)", borderTop: "1px solid var(--border)", display: "flex", gap: isMobile ? 8 : 10, alignItems: "flex-end", minWidth: 0 }}>
          {/* Attachments module off: no paperclip and no file input at all (A.CON-SHO-40). */}
          {canAttach && <input ref={fileInputRef} type="file" multiple accept="image/*,application/pdf,video/mp4" onChange={onPickFiles} style={{ display: "none" }} />}
          {recording ? (
            <React.Fragment>
              <button type="button" onClick={cancelRec} title="Discard recording"
                style={{ width: isMobile ? 46 : 40, height: isMobile ? 46 : 40, flex: "none", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--muted-foreground)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>
                <Icon name="trash-2" size={isMobile ? 19 : 17} />
              </button>
              <div style={{ flex: 1, minWidth: 0, height: isMobile ? 46 : 40, borderRadius: isMobile ? 23 : "var(--radius-md)", border: "1.5px solid var(--status-rejected)", background: "var(--status-rejected-bg)", display: "flex", alignItems: "center", gap: 9, padding: "0 16px", color: "var(--status-rejected)", fontWeight: 600, fontSize: isMobile ? 15 : 13, whiteSpace: "nowrap", overflow: "hidden" }}>
                <span style={{ width: 10, height: 10, flex: "none", borderRadius: 99, background: "var(--status-rejected)", animation: "dt-blink 1s ease-in-out infinite" }} />
                Recording… {fmtDur(recSecs * 1000)} <span style={{ color: "var(--muted-foreground)", fontWeight: 500 }}>/ {fmtDur(VOICE_MAX_SECS * 1000)}</span>
              </div>
              <button type="button" onClick={stopRec} title="Stop & attach" style={{ width: isMobile ? 46 : 40, height: isMobile ? 46 : 40, flex: "none", borderRadius: 99, border: "none", background: "var(--primary)", color: "var(--on-status)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}><Icon name="check" size={isMobile ? 22 : 19} color="var(--on-status)" /></button>
            </React.Fragment>
          ) : (
            <React.Fragment>
              {canAttach && (
                <button type="button" onClick={() => fileInputRef.current && fileInputRef.current.click()} title="Attach a file" disabled={conv.broadcast}
                  style={{ width: isMobile ? 46 : 40, height: isMobile ? 46 : 40, flex: "none", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--muted-foreground)", display: "flex", alignItems: "center", justifyContent: "center", cursor: conv.broadcast ? "default" : "pointer" }}>
                  <Icon name="paperclip" size={isMobile ? 20 : 18} />
                </button>
              )}
              {canVoice && (
                <button type="button" onClick={startRec} title="Record a voice message" disabled={conv.broadcast}
                  style={{ width: isMobile ? 46 : 40, height: isMobile ? 46 : 40, flex: "none", borderRadius: 99, border: "1px solid var(--border)", background: "var(--card)", color: "var(--muted-foreground)", display: "flex", alignItems: "center", justifyContent: "center", cursor: conv.broadcast ? "default" : "pointer" }}>
                  <Icon name="mic" size={isMobile ? 20 : 18} />
                </button>
              )}
              <div style={{ flex: 1, minWidth: 0 }}>
                {/* L2: several lines. Desktop: Enter sends, Shift+Enter is a new
                    line. Phone: Enter is a new line (there is no Shift+Enter on
                    a touch keyboard) and the Send button sends. */}
                <textarea ref={inputRef} rows={1} value={draft} data-priority={priority}
                  onChange={(e) => { setDraft(e.target.value); if (a.setTyping) a.setTyping(conv.id, !!e.target.value); }}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !isMobile && !(e.nativeEvent && e.nativeEvent.isComposing)) { e.preventDefault(); send(); } }}
                  enterKeyHint={isMobile ? "enter" : "send"} autoCapitalize="sentences" aria-label="Message" aria-invalid={draftPlaceholders.length > 0 ? "true" : undefined}
                  onFocus={() => { stickRef.current = true; setTimeout(onLateContent, 350); }}
                  placeholder={conv.broadcast ? "Replies disabled for broadcasts" : (priority === "stat" ? "Type a STAT message…" : priority === "urgent" ? "Type an urgent message…" : "Type a secure message…")} disabled={conv.broadcast}
                  style={{ display: "block", width: "100%", minWidth: 0, height: isMobile ? 46 : 40, minHeight: isMobile ? 46 : 40, resize: "none", lineHeight: 1.35, color: "var(--foreground)", border: (draftPlaceholders.length ? "2px solid var(--status-pending)" : priority === "stat" ? "2px solid var(--status-rejected)" : priority === "urgent" ? "2px solid var(--status-pending)" : "1.5px solid var(--inverse-muted)"), borderRadius: isMobile ? 23 : "var(--radius-md)", padding: isMobile ? "11px 16px" : "9px 14px", fontSize: isMobile ? 16 : 14, fontFamily: "inherit", outline: "none", boxSizing: "border-box", background: conv.broadcast ? "var(--secondary)" : "var(--status-neutral-bg)" }} />
              </div>
              {isMobile ? <button type="button" data-send onClick={send} title="Send" aria-label="Send" disabled={conv.broadcast || draftPlaceholders.length > 0} aria-disabled={!canSend} style={{ width: 46, height: 46, flex: "none", borderRadius: 99, border: "none", background: canSend ? "var(--primary)" : "var(--inverse-accent)", color: "var(--primary-foreground)", display: "flex", alignItems: "center", justifyContent: "center", cursor: canSend ? "pointer" : "default" }}><Icon name="send" size={20} color="var(--primary-foreground)" /></button>
                : <span data-send style={{ display: "inline-flex", flex: "none" }}><Button icon="send" title={draftPlaceholders.length ? "Replace the placeholder first" : "Send"} disabled={conv.broadcast || draftPlaceholders.length > 0} style={{ opacity: draftPlaceholders.length ? 0.5 : 1 }} onClick={send}>Send</Button></span>}
            </React.Fragment>
          )}
        </div>
        </React.Fragment>) : (
          <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: "var(--muted-foreground)", gap: 8 }}>
            <Icon name="message-square" size={30} color="var(--muted-foreground)" />
            <div data-no-thread style={{ fontSize: 14, fontWeight: 600 }}>No conversation selected</div>
            <div style={{ fontSize: 12.5 }}>Pick a conversation, or tap the pencil to message anyone in your organization.</div>
          </div>
        )}
      </div>
      )}
      {viewing && <AttachmentViewer at={viewing} onClose={() => setViewing(null)} actions={a} isMobile={isMobile} />}
    </div>
  );
}

// Composer template picker: search + insert; "Manage" flips to a small
// add/edit/delete view. Org-wide templates are editable only by directors /
// ER directors / developers (server-enforced; the UI mirrors `canEdit`).
function TemplatePicker({ templates, onPick, onClose, canManageOrg, actions, isMobile }) {
  const [q, setQ] = React.useState("");
  const [manage, setManage] = React.useState(false);
  const [editing, setEditing] = React.useState(null); // null | "new" | template id
  const [form, setForm] = React.useState({ title: "", body: "", priority: "routine", scope: "mine" });
  const PR = { routine: ["Routine", "var(--muted-foreground)"], urgent: ["Urgent", "var(--status-pending)"], stat: ["STAT", "var(--status-rejected)"] };
  const shown = (templates || []).filter((t) => !q || (t.title + " " + t.body).toLowerCase().includes(q.toLowerCase()));
  const startNew = () => { setForm({ title: "", body: "", priority: "routine", scope: "mine" }); setEditing("new"); };
  const startEdit = (t) => { setForm({ title: t.title, body: t.body, priority: t.priority || "routine", scope: t.scope }); setEditing(t.id); };
  const save = () => {
    if (!form.title.trim() || !form.body.trim()) { if (actions.toast) actions.toast({ tone: "rejected", title: "Title and text required", msg: "" }); return; }
    const p = editing === "new"
      ? actions.createTemplate({ title: form.title.trim(), body: form.body.trim(), priority: form.priority, scope: form.scope })
      : actions.updateTemplate(editing, { title: form.title.trim(), body: form.body.trim(), priority: form.priority });
    Promise.resolve(p).then(() => setEditing(null));
  };
  const remove = (t) => { if (window.confirm('Delete template "' + t.title + '"?')) actions.deleteTemplate(t.id); };
  const pill = (pr) => <span style={{ fontSize: 9.5, fontWeight: 800, padding: "1px 6px", borderRadius: 4, color: PR[pr] ? PR[pr][1] : "var(--muted-foreground)", border: "1px solid " + (PR[pr] ? PR[pr][1] : "var(--border)") + "66", flex: "none" }}>{PR[pr] ? PR[pr][0] : pr}</span>;
  return (
    <div data-template-picker style={{ flex: "none", margin: isMobile ? "0 8px" : "0 16px", marginBottom: 6, background: "var(--card)", border: "1px solid var(--border)", borderRadius: 12, boxShadow: "var(--shadow-lg)", display: "flex", flexDirection: "column", maxHeight: 320, overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderBottom: "1px solid var(--border)" }}>
        <Icon name="file-text" size={14} color="var(--primary-ink)" />
        <span style={{ fontSize: 13, fontWeight: 700, flex: 1 }}>{manage ? "Manage templates" : "Templates"}</span>
        {!manage && <Button size="sm" variant="ghost" icon="settings-2" onClick={() => setManage(true)}>Manage</Button>}
        {manage && <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => { setManage(false); setEditing(null); }}>Back</Button>}
        <Button size="sm" variant="ghost" icon="x" onClick={onClose} />
      </div>
      {!manage && (
        <React.Fragment>
          <div style={{ padding: "8px 10px 4px" }}><Field icon="search" placeholder="Search templates…" value={q} onChange={setQ} /></div>
          <div style={{ overflowY: "auto", padding: "4px 6px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
            {shown.length === 0 && <div style={{ padding: 14, textAlign: "center", fontSize: 12.5, color: "var(--muted-foreground)" }}>{(templates || []).length ? "No template matches." : "No templates yet — add one under Manage."}</div>}
            {shown.map((t) => (
              <button key={t.id} data-template-item onClick={() => onPick(t)}
                onMouseEnter={(e) => e.currentTarget.style.background = "var(--secondary)"} onMouseLeave={(e) => e.currentTarget.style.background = "transparent"}
                style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", padding: "7px 8px", borderRadius: 8, border: "none", background: "transparent", cursor: "pointer", fontFamily: "inherit" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>{t.title}{t.scope === "org" && <span style={{ fontSize: 9.5, fontWeight: 700, color: "var(--muted-foreground)", textTransform: "uppercase", letterSpacing: ".04em" }}>org</span>}</div>
                  <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.body}</div>
                </div>
                {pill(t.priority || "routine")}
              </button>
            ))}
          </div>
        </React.Fragment>
      )}
      {manage && editing == null && (
        <div style={{ overflowY: "auto", padding: "6px 8px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
          <Button size="sm" variant="outline" icon="plus" onClick={startNew}>New template</Button>
          {(templates || []).map((t) => (
            <div key={t.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 4px", borderBottom: "1px solid var(--border)" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t.title} <span style={{ fontSize: 10, color: "var(--muted-foreground)", fontWeight: 600 }}>· {t.scope === "org" ? "organization" : "mine"}</span></div>
                <div style={{ fontSize: 11.5, color: "var(--muted-foreground)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.body}</div>
              </div>
              {pill(t.priority || "routine")}
              {t.canEdit && <Button size="sm" variant="ghost" icon="pencil" onClick={() => startEdit(t)} />}
              {t.canEdit && <Button size="sm" variant="ghost" icon="trash-2" onClick={() => remove(t)} />}
            </div>
          ))}
        </div>
      )}
      {manage && editing != null && (
        <div style={{ overflowY: "auto", padding: "8px 10px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
          <Field label="Title" value={form.title} onChange={(v) => setForm({ ...form, title: v })} placeholder="Short name shown in the picker" />
          <Field label="Message" textarea rows={2} value={form.body} onChange={(v) => setForm({ ...form, body: v })} placeholder="Use {room} as a placeholder. No PHI." />
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>Priority</span>
            {Object.keys(PR).map((id) => (
              <button key={id} onClick={() => setForm({ ...form, priority: id })}
                style={{ padding: "3px 10px", borderRadius: 99, cursor: "pointer", fontSize: 11.5, fontWeight: 700, fontFamily: "inherit", color: form.priority === id ? "var(--on-status)" : PR[id][1], background: form.priority === id ? PR[id][1] : "transparent", border: "1px solid " + (form.priority === id ? PR[id][1] : "var(--border)") }}>{PR[id][0]}</button>
            ))}
            {editing === "new" && canManageOrg && (
              <label style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 600, cursor: "pointer" }}>
                <input type="checkbox" checked={form.scope === "org"} onChange={(e) => setForm({ ...form, scope: e.target.checked ? "org" : "mine" })} />Organization-wide
              </label>
            )}
          </div>
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <Button size="sm" variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button size="sm" icon="check" onClick={save}>{editing === "new" ? "Add template" : "Save"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

// Away message field for the Do-not-disturb modal (AppShell): what senders see
// on the availability line while you're DND / off shift. Saves on blur/Enter
// via the "awayMessage" user preference.
function DndAwayMessageField() {
  const st = useStore();
  const a = useActions();
  const saved = (st.myPrefs && st.myPrefs.awayMessage) || "";
  const [val, setVal] = React.useState(saved);
  React.useEffect(() => { setVal(saved); }, [saved]);
  const commit = () => { if (val.trim() !== saved.trim() && a.setAwayMessage) a.setAwayMessage(val); };
  return (
    <div data-away-message onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }}>
      <Field label="Away message (optional)" icon="message-circle" value={val} onChange={setVal} placeholder="e.g. In clinic until 3pm — page my cover for anything urgent" help="Shown to anyone who messages you while you're unavailable." />
    </div>
  );
}

// ---- app-wide STAT banner (H4) ---------------------------------------------
// A person-to-person STAT I have not acknowledged stays pinned across the top
// of EVERY screen — desktop and phone — until I acknowledge it: a small unread
// badge is not how a STAT should arrive while I am on the board. It names the
// sender and says "STAT message"; it never shows the message text (which may
// be about a patient) — Open takes me to the thread, Acknowledge tells the
// sender I have it. Built from the server's own state: the STATs in threads
// this device holds, plus `statPending` (ids + sender) for threads it has not
// opened.
function statAlertsOf(st) {
  const out = [];
  (st.conversations || []).forEach((c) => {
    if (c.broadcast) return;
    const seen = {};
    (c.messages || []).forEach((m) => {
      if (m.id == null || m.local || m.deleted) return;
      seen[m.id] = true;
      if (!m.me && m.priority === "stat" && !m.ackedByMe) out.push({ cid: c.id, mid: m.id, held: true, senderId: m.senderId, senderName: m.senderName || null, at: m.at, group: c.group ? c.name : null });
    });
    (c.statPending || []).forEach((p) => {
      if (seen[p.messageId]) return;
      out.push({ cid: c.id, mid: p.messageId, senderId: p.senderId, senderName: p.senderName || null, at: new Date(p.at).getTime(), group: c.group ? c.name : null });
    });
  });
  return out.sort((x, y) => x.at - y.at);
}
function StatBanner() {
  const st = useStore();
  const a = useActions();
  const isMobile = useIsMobile();
  if (!st.session) return null;
  // The thread that is on screen right now shows its own STAT (and a "Show"
  // strip when it is scrolled away) — no second bar over its composer.
  // (Only for a STAT that thread actually holds; one older than its loaded
  // page keeps its banner.)
  const alerts = statAlertsOf(st).filter((al) => !(al.held && al.cid === st.__threadOnScreen));
  if (!alerts.length) return null;
  const nameOf = (al) => al.senderName || ((st.orgPeople || {})[al.senderId] || {}).name || "A colleague";
  const open = (al) => {
    if (window.DT && window.DT.set) window.DT.set((s) => { s.__activeConvo = al.cid; s.__openThread = al.cid; s.__statFocus = { cid: al.cid, mid: al.mid }; return s; });
    a.setNav("messages");
  };
  const shown = alerts.slice(0, 3);
  const btn = (primary) => ({
    minHeight: 44, minWidth: 44, padding: "0 16px", borderRadius: 99, cursor: "pointer", fontFamily: "inherit", fontSize: 13.5, fontWeight: 800, whiteSpace: "nowrap", flex: "none",
    border: "1.5px solid #fff", background: primary ? "#fff" : "transparent", color: primary ? "#991B1B" : "#fff",
  });
  // Several unacknowledged STATs: ONE banner with the count (finding 63), not
  // a stack that pushes the screen away. Open goes to the oldest; Acknowledge
  // all tells each sender, one by one, exactly as each single Acknowledge does.
  if (alerts.length > 1) {
    const senders = [];
    alerts.forEach((al) => { const n = nameOf(al); if (senders.indexOf(n) < 0) senders.push(n); });
    const from = senders.length === 1 ? senders[0] : senders[0] + " and " + (senders.length - 1) + " other" + (senders.length === 2 ? "" : "s");
    const ackAll = () => alerts.forEach((al) => a.acknowledgeMessage(al.cid, al.mid));
    return (
      <div data-stat-banner role="alert" aria-live="assertive" style={{ flex: "none" }}>
        <div data-stat-banner-collapsed={alerts.length}
          style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: isMobile ? "6px 8px" : "8px 12px", padding: isMobile ? "8px 12px" : "10px 16px", color: "#fff", background: "#B91C1C", borderBottom: "1px solid rgba(255,255,255,.3)" }}>
          <Icon name="siren" size={19} color="#fff" style={{ flex: "none" }} />
          <div style={{ flex: "1 1 150px", minWidth: 0 }}>
            <div data-stat-banner-count style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase" }}>{alerts.length} STAT messages</div>
            <div data-stat-banner-sender style={{ fontSize: 14.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>From {from}</div>
          </div>
          <span style={{ display: "flex", gap: 8, flex: "none" }}>
            <button type="button" data-stat-open onClick={() => open(alerts[0])} style={btn(false)}>Open</button>
            <button type="button" data-stat-ack-all onClick={ackAll} style={btn(true)}>Acknowledge all</button>
          </span>
        </div>
      </div>
    );
  }
  return (
    <div data-stat-banner role="alert" aria-live="assertive" style={{ flex: "none" }}>
      {shown.map((al) => (
        <div key={al.mid} data-stat-banner-item={al.mid} data-stat-conversation={al.cid}
          style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: isMobile ? "6px 8px" : "8px 12px", padding: isMobile ? "8px 12px" : "10px 16px", color: "#fff", background: "#B91C1C", borderBottom: "1px solid rgba(255,255,255,.3)" }}>
          <Icon name="siren" size={19} color="#fff" style={{ flex: "none" }} />
          <div style={{ flex: "1 1 150px", minWidth: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase" }}>STAT message</div>
            <div data-stat-banner-sender style={{ fontSize: 14.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{nameOf(al)}{al.group ? " · in " + al.group : ""}</div>
          </div>
          <span style={{ display: "flex", gap: 8, flex: "none" }}>
            <button type="button" data-stat-open onClick={() => open(al)} style={btn(false)}>Open</button>
            <button type="button" data-stat-ack onClick={() => a.acknowledgeMessage(al.cid, al.mid)} style={btn(true)}>Acknowledge</button>
          </span>
        </div>
      ))}
      {alerts.length > shown.length && (
        <div data-stat-banner-more style={{ padding: "4px 16px", fontSize: 12.5, fontWeight: 700, color: "#fff", background: "#991B1B", textAlign: "center" }}>
          {alerts.length - shown.length} more STAT message{alerts.length - shown.length === 1 ? "" : "s"} awaiting your acknowledgement
        </div>
      )}
    </div>
  );
}

// ---- Directory: everyone else in the organization (H6) ----------------------
// The provider directory above it lists hospitalists (with census); this lists
// every OTHER active member — nurses, ER physicians, directors, staff — with
// their role / title and a Message button. Same server list as the picker.
function OrgPeopleDirectory({ q, onMessage }) {
  const st = useStore();
  const a = useActions();
  const mobile = useIsMobile();
  React.useEffect(() => { if (a.listMessagePeople) a.listMessagePeople(); }, []);
  const meId = st.me && st.me.id;
  const provider = {};
  (st.providers || []).forEach((p) => { if (p.userId != null) provider[p.userId] = true; });
  const needle = String(q || "").toLowerCase();
  const list = (st.messagePeople || []).filter((p) => p.userId !== meId && !provider[p.userId])
    .filter((p) => (p.name + " " + (p.title || "") + " " + (ROLE_NAME[p.role] || "")).toLowerCase().includes(needle));
  if (!st.messagePeople || (!list.length && !needle)) return null;
  return (
    <div data-org-people style={{ marginTop: 22 }}>
      <SectionTitle>Everyone else in your organization</SectionTitle>
      <Card style={{ padding: 0, overflow: "hidden" }}>
        {list.map((p, i) => (
          <div key={p.userId} data-org-person={p.userId} data-person-role={p.role} style={{ display: "flex", alignItems: "center", gap: 13, padding: "10px 16px", borderTop: i ? "1px solid var(--border)" : "none" }}>
            <Avatar initials={p.avatar} size={34} tint="slate" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
              <div style={{ fontSize: 12, color: "var(--muted-foreground)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{[ROLE_NAME[p.role] || p.role, p.title && p.title !== ROLE_NAME[p.role] ? p.title : null].filter(Boolean).join(" · ")}</div>
            </div>
            <Button size="icon" variant="outline" icon="message-square" title={"Message " + p.name} aria-label={"Message " + p.name} style={mobile ? { width: 44, height: 44 } : null}
              onClick={() => onMessage && onMessage({ userId: p.userId, name: p.name, role: p.title, specialty: p.title, avatar: p.avatar, working: !!p.working, tint: "slate" })} />
          </div>
        ))}
        {list.length === 0 && <div style={{ textAlign: "center", padding: 24, color: "var(--muted-foreground)", fontSize: 13 }}>Nobody else matches "{q}".</div>}
      </Card>
    </div>
  );
}

// Signing out drops every unsent draft (message text is PHI; memory only).
try {
  if (window.DT && window.DT.subscribe) window.DT.subscribe(() => {
    if (!window.DT.getState().session && (DRAFT_MEMORY.owner != null || Object.keys(DRAFT_MEMORY.map).length)) { DRAFT_MEMORY.owner = null; DRAFT_MEMORY.map = {}; }
  });
} catch (e) { /* the store is always there in the app */ }

Object.assign(window, { Messaging, TemplatePicker, DndAwayMessageField, StatBanner, OrgPeopleDirectory, statClockText, dtHasUnsentDrafts });
