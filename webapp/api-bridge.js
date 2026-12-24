/* ============================================================================
   DocTurn — live API bridge.

   Loads AFTER store.js. Replaces the prototype's in-browser mock actions with
   calls to the real backend (/api), and hydrates live data into the EXACT same
   state shapes the screens read — so the UI stays byte-identical while the data
   and actions become real and multi-tenant.

   Defensive by design: every call is wrapped; if the backend is unreachable or
   a mapping fails, we fall back to the prototype's demo behavior so a screen
   never fully breaks.
   ============================================================================ */
(function () {
  "use strict";
  if (!window.DT || !window.DT.set) return; // store.js must have loaded
  window.DT_LIVE = true; // disables the demo admit/auto-reroute generators

  var DT = window.DT;
  // Provided by api-bridge-features.js, which loads right after this file
  // (per-feature actions: modules, schedule, on-call and EHR, integrations,
  // hand-off, bed status, codes, reports, clinical screens). Each name below
  // calls through to it; nothing here runs them before that file has loaded.
  function feature(name) {
    return function () {
      var f = DT._bridge && DT._bridge.features && DT._bridge.features[name];
      if (!f) throw new Error("api-bridge-features.js has not loaded (" + name + ")");
      return f.apply(null, arguments);
    };
  }
  var hydrateModules = feature("hydrateModules"), admissionsFailure = feature("admissionsFailure"), identityOf = feature("identityOf"),
    mapShifts = feature("mapShifts"), applyAdmissions = feature("applyAdmissions"), codesRefresh = feature("codesRefresh"),
    handoffNotify = feature("handoffNotify");
  // store.js seeded its first state before this file set DT_LIVE: drop the
  // kit's demo tenants, demo staff and demo notifications from it now — before
  // the first paint — so a live deployment never shows them, not even for the
  // moment before the server answers (A.CON developer #23/#24). Later seeds
  // (sign-out resets) already see DT_LIVE and start empty.
  DT.set(function (s) {
    s.orgs = []; s.orgsLoaded = false; s.platformOrg = null;
    s.devUsers = []; s.devUsersLoaded = false;
    s.notifications = []; s.platformHealth = null; s.cluster = null; s.auditCount = null;
    // Nor the kit's demo threads and broadcasts (A.CON comms-account): the
    // server's lists are the only ones a live page shows.
    s.conversations = []; s.broadcasts = [];
    if (s.selectedOrg === "MAYO") s.selectedOrg = null; // the seed's demo tenant, never a real one
    // The admissions log, its counts and the org's shift names/hours are the
    // server's (A.CON schedule #4-#7): no demo admissions, no demo hours.
    s.admissions = []; s.admissionsInfo = null; s.admissionsResetAt = 0;
    s.shifts = DT.defaultShifts ? DT.defaultShifts() : s.shifts;
    s.onCallSources = null; s.onCallSourcesError = null;
    // Nor the kit's demo clinicians, patients, requests and census: until the
    // server answers — or if a read fails — these lists are empty, never the
    // seed's fabricated rows presented as the org's.
    s.providers = []; s.board = []; s.sent = []; s.pending = [];
    s.boardLoaded = false; s.boardError = false;
    s.myPatients = []; s.myAdmissions = []; s.acceptedToday = 0;
    s.directory = []; s.orgPeople = {};
    s.roleContacts = []; s.favorites = []; s.recents = [];
    if (!s.session) s.me = { name: "", avatar: "", role: "" };
    return s;
  });
  // The labelled local demo only (a synthetic server that has become
  // unreachable): load the kit's demo clinical rows so it stays explorable.
  function applyLocalDemoRows() {
    if (!DT.demoSeed) return;
    var demo = DT.demoSeed();
    DT.set(function (s) {
      ["me", "providers", "board", "sent", "pending", "myPatients", "myAdmissions", "acceptedToday"].forEach(function (k) { s[k] = demo[k]; });
      return s;
    });
  }
  var fmt = window.dtFmt;
  var origLogin = DT.actions.login;
  // True only once GET /api/config has answered syntheticData:true in THIS page
  // load. The offline demo fallbacks (sign-in, role switch) require it; the
  // store's persisted `syntheticData` flag is a banner default, not evidence.
  var serverSaidSynthetic = false;
  // True while the signed-in UI is the kit's LOCAL demo (entered by the offline
  // fallbacks below), never for a real server session. Only a local demo may
  // keep optimistic results when the network fails; a real session must say
  // that nothing reached the server.
  var localDemoSession = false;
  var meId = null;   // current user's backend id (for messaging "me" / participants)
  // The server's clock minus this device's (finding 142). STAT countdowns,
  // offer expiries and "x min ago" are measured against server timestamps, so
  // they use DT.now() — a workstation whose clock is ten minutes off must not
  // show a fresh STAT as already escalating. Set from the socket greeting
  // (millisecond serverTime) and, coarsely, from any response's Date header.
  var clockOffset = 0;
  DT.now = function () { return Date.now() + clockOffset; };
  function setClockOffset(serverMs, slackMs) {
    var off = serverMs - Date.now();
    if (!isFinite(off)) return;
    // The Date header has one-second resolution: only a real skew counts.
    if (slackMs && Math.abs(off - clockOffset) < slackMs) return;
    clockOffset = Math.abs(off) < 1000 ? 0 : off;
    DT.clockOffsetMs = clockOffset;
  }
  // A message window is mapped FOR one identity: mapMessage() derives "me",
  // "unread by me" and the receipt from meId, and hydrateConversations() keeps
  // a known conversation's loaded window. So when a DIFFERENT person takes over
  // this page without a sign-out — the demo role switch signs straight in as
  // another account; a developer opens, leaves or manages a portal — the
  // previous person's threads are dropped in the same update that installs the
  // new identity (never re-used, not even a conversation both are in) and the
  // new identity's list maps every thread from its own side. No previous
  // identity (fresh page, or after a sign-out, which already cleared them) is
  // not a switch.
  function adoptIdentity(id) {
    var switched = meId != null && id !== meId;
    meId = id;
    return switched;
  }
  function dropPreviousThreads(s, switched) {
    if (switched) {
      s.conversations = []; s.__activeConvo = null; s.__openThread = null;
      // Nor any other clinical / org slice read FOR the previous person (their
      // board, census, admissions log, ER roster and diversion state, care
      // team …): the new identity's hydrate reads its own. Emptied, never
      // reset to the kit's demo seed rows.
      ["board", "myPatients", "myAdmissions", "pending", "sent", "admissions", "broadcasts", "audit", "phiLog", "candidates", "roleContacts", "onCallTargets", "favorites", "recents", "templates"].forEach(function (k) { s[k] = []; });
      ["admissionsInfo", "erDiversion", "erDiversionError", "erRoster", "erRosterError", "erReport", "erReportError", "team", "myProvider", "opsReport", "commsMetrics",
        "auditCount", "phiAccessCount", "auditScope", "auditError", "presence", "shiftStatus", "reminderPrefs", "pinStatus", "soundPrefs"].forEach(function (k) { s[k] = null; });
    }
    return s;
  }
  var auditLoaded = false; // fetch the per-org audit trail once per context, then only while viewing Compliance
  var lastConsultTimings = null; // the consult re-alert / escalate minutes the server last confirmed
  var prefsLoaded = false; // load per-org consult catalog + theme once per context (later rehydrates keep local edits)
  // Demo console: when loaded as an iframe pane with ?token=<t>, this pane
  // authenticates with that bearer token instead of the shared session cookie,
  // so three users can run side by side in one browser. Null for normal use.
  var DEMO_TOKEN = (function () { try { return new URLSearchParams(window.location.search).get("token"); } catch (e) { return null; } })();
  var ws = null;     // live WebSocket for real-time messages + assignment events

  // ---- app lock (A.CON-SHO-7) ---------------------------------------------
  // The lock is the SERVER's: POST /api/session/lock makes every data route
  // answer 423 session_locked and closes this session's sockets (4423), and
  // only a real sign-in (POST /api/login, the lock screen) unlocks. On this
  // side, while the lock flag (window.__dtLock, index.html) is set the tab
  // sends NOTHING but the sign-in / identity calls below: no hydrate, no
  // re-hydrate on a realtime event, no broadcast catch-up, no resync, no poll,
  // no socket — so a locked tab neither renews the session nor pulls data
  // into memory. A 423 from the server (or a 4423 socket close) engages the
  // lock here too, even if the browser's own flag was deleted.
  var LOCK_ALLOWED = /^\/api\/(login|logout|session|session\/lock|session\/unlock-pin|user|config|2fa\/complete-login|2fa\/request-sms)(\?|$)/;
  // True once THIS page load has the server's word that the session is live
  // and unlocked (sign-in, restore, demo-token bootstrap). A session object
  // restored from the persisted snapshot is only a display hint: nothing is
  // fetched on its strength — not even the module map — until the server has
  // confirmed it, so a reload of a locked tab whose browser flag was deleted
  // sends only the restore probe.
  var sessionConfirmed = false;
  function lockActive() {
    try { return !!(window.__dtLock && window.__dtLock.isLocked()); } catch (e) { return false; }
  }
  function lockedError() { var e = new Error("session_locked"); e.status = 423; return e; }
  function dropSocket() {
    try { if (ws) { ws.onclose = null; ws.close(); ws = null; } } catch (e) {}
    try { if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; } } catch (e) {}
  }
  // The server says this session is locked: show the lock screen (index.html
  // listens for dt-lock-change) with the identity to re-authenticate.
  function engageLock(identity) {
    dropSocket();
    sessionConfirmed = false;
    var L = window.__dtLock;
    if (!L) return;
    if (!L.isLocked()) {
      var sess = DT.getState().session || {};
      var id = identity || { org: sess.org, user: sess.user, name: sess.name, role: sess.role };
      if (!L.set(id)) {
        // No identity to re-authenticate with: this tab cannot show a lock
        // screen, so it signs out instead of showing data it cannot refresh.
        if (sess.role) expireSession();
        return;
      }
      try { if (DT.purgePersisted) DT.purgePersisted(); } catch (e) {}
    }
    try { window.dispatchEvent(new Event("dt-lock-change")); } catch (e) {}
  }
  // Another tab of this browser locked: its server call locked the shared
  // session (and closed these sockets too); drop ours at once regardless.
  try {
    window.addEventListener("storage", function (e) {
      if (!window.__dtLock || (e.key !== null && e.key !== window.__dtLock.KEY)) return;
      if (lockActive()) dropSocket();
    });
  } catch (e) {}
  // Safety: some screens call DT.actions.toast(); ensure it exists.
  if (!DT.actions.toast) {
    DT.actions.toast = function (t) { DT.set(function (s) { s.__toast = t; return s; }); };
  }

  // Demo accounts per role (all seed passwords are "docturn").
  var DEMO = {
    hospitalist: "chen",
    er_doctor: "er.doc",
    er_director: "er.director",
    director: "director",
    staff: "nurse",
    developer: "dev",
  };

  // The developer account lives in its own platform org, not a clinical tenant,
  // so resolve the right org code by role. Clinical roles must NEVER inherit the
  // platform org (e.g. when switching role from Developer) — their demo accounts
  // live in the ISPN tenant.
  var PLATFORM_ORG = "DOCTURN";
  function orgForRole(role, fallback) {
    if (role === "developer") return PLATFORM_ORG;
    if (!fallback || fallback === PLATFORM_ORG) return "ISPN";
    return fallback;
  }
  // The seeded demo account for a role (synthetic-data mode only). Used to
  // PRE-FILL the sign-in form and by the demo role switcher — never substituted
  // for what a user actually typed.
  DT.demoAccount = function (role) {
    return { org: orgForRole(role), user: DEMO[role] || "chen", pass: "docturn" };
  };

  // Remember the active role/org so we can transparently re-authenticate if the
  // server session goes away (15-min idle expiry, OR a dev-server restart that
  // wipes the in-memory session store). Set on every successful doLogin.
  var lastAuth = null;
  // Set once a response says the org requires MFA for this privileged session
  // (403 mfa_enrollment_required); de-dupes the state flip across the many
  // parallel hydrate calls that all fail the same way.
  var mfaFlagged = false;
  // Same de-dupe for the forced password change (403 password_change_required).
  var pwChangeFlagged = false;
  // Auth epoch: bumped every time the session identity changes (login, role
  // switch, impersonation in/out, logout). A 401 belonging to a request that
  // was issued under an OLDER epoch is a stale response racing the swap — it
  // must never be read as "the current session expired".
  var authEpoch = 0;
  function newAuthEpoch() { authEpoch++; }
  // Analytics (/api/metrics/comms, /api/reports/ops) are director-level.
  var PRIVILEGED = { director: 1, er_director: 1, developer: 1 };
  // GET /api/patient-board: requireRole(hospitalist, er_doctor, er_director, director).
  var BOARD_ROLES = { hospitalist: 1, er_doctor: 1, er_director: 1, director: 1, staff: 1 };

  // ---- several reads in one round trip (POST /api/batch) --------------------
  // Signing in asks the server for two dozen things at once. Reads issued in
  // the same instant travel as ONE request; the server runs each exactly as
  // if it had been asked for alone and returns each one's own status and
  // body, which is handed back here as if it had been its own response — so
  // every caller sees what it always saw. Only when the server says it can
  // (GET /api/config → batch); a server that cannot is asked one at a time.
  var batchOn = false;
  // Identity calls and messaging reads always travel alone: the first decide
  // who is signed in, the second are timed and counted one by one (a
  // reconnect is exactly one sync read).
  var UNBATCHED = /^\/api\/(?:user|session|login|logout|config|batch|health|messaging)(?:[/?]|$)/;
  var batchQueue = [], batchTimer = null;
  function plainGet(path) {
    var h = DEMO_TOKEN ? { Authorization: "Bearer " + DEMO_TOKEN } : undefined;
    return fetch(path, { method: "GET", credentials: "include", headers: h });
  }
  function asResponse(status, bodyObj) {
    var text = (bodyObj === null || bodyObj === undefined) ? "" : JSON.stringify(bodyObj);
    return { status: status, ok: status >= 200 && status < 300, statusText: "", headers: { get: function () { return null; } }, text: function () { return Promise.resolve(text); } };
  }
  function batchedGet(path) {
    return new Promise(function (resolve, reject) {
      batchQueue.push({ path: path, resolve: resolve, reject: reject });
      if (!batchTimer) batchTimer = setTimeout(flushBatch, 4);
    });
  }
  function flushBatch() {
    batchTimer = null;
    var all = batchQueue; batchQueue = [];
    while (all.length) sendBatch(all.splice(0, 40));
  }
  function sendBatch(items) {
    var alone = function () { items.forEach(function (it) { plainGet(it.path).then(it.resolve, it.reject); }); };
    if (items.length === 1 || !batchOn) return alone();
    var headers = { "Content-Type": "application/json" };
    if (DEMO_TOKEN) headers.Authorization = "Bearer " + DEMO_TOKEN;
    fetch("/api/batch", { method: "POST", credentials: "include", headers: headers, body: JSON.stringify({ paths: items.map(function (it) { return it.path; }) }) })
      .then(function (r) {
        return r.text().then(function (t) {
          var d = null;
          try { d = t ? JSON.parse(t) : null; } catch (e) { d = null; }
          var ok = r.ok && d && Array.isArray(d.results) && d.results.length === items.length;
          if (ok) {
            items.forEach(function (it, i) { var x = d.results[i] || {}; it.resolve(asResponse(Number(x.status) || 502, x.body)); });
            return;
          }
          // The session's own refusals (signed out, locked, MFA, too many
          // requests) apply to every read in the batch, each as its own answer.
          if (r.status === 401 || r.status === 403 || r.status === 423 || r.status === 429) {
            items.forEach(function (it) { it.resolve(asResponse(r.status, d)); });
            return;
          }
          // Anything else: this server cannot batch (or could not this time).
          if (r.status === 404 || r.status === 405 || r.status === 204) batchOn = false;
          alone();
        });
      })
      .catch(function () { alone(); });
  }

  // `meta` (optional) receives response metadata: meta.hasMore from a paged
  // thread read's X-Has-More header.
  function rawApi(method, path, body, meta) {
    // Locked: nothing but sign-in / identity calls leave this tab (A.CON-SHO-7).
    if (lockActive() && !LOCK_ALLOWED.test(path)) return Promise.reject(lockedError());
    var headers = body ? { "Content-Type": "application/json" } : {};
    if (DEMO_TOKEN) headers["Authorization"] = "Bearer " + DEMO_TOKEN;
    var sent = (method === "GET" && !body && !meta && batchOn && !UNBATCHED.test(path))
      ? batchedGet(path)
      : fetch(path, {
          method: method,
          credentials: "include",
          headers: (body || DEMO_TOKEN) ? headers : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
    return sent.then(function (r) {
      try { var dh = r.headers && r.headers.get && r.headers.get("date"); if (dh) { var dm = Date.parse(dh); if (isFinite(dm)) setClockOffset(dm + 500, 5000); } } catch (e) {}
      if (meta) { try { meta.hasMore = !!(r.headers && r.headers.get && r.headers.get("X-Has-More") === "1"); } catch (e) {} }
      if (r.status === 204) return null;
      return r.text().then(function (t) {
        var d = null;
        if (t) { try { d = JSON.parse(t); } catch (e) { d = { error: t.slice(0, 120) }; } }
        if (!r.ok) {
          var err = new Error((d && d.error) || r.statusText || ("HTTP " + r.status));
          err.status = r.status;
          // The server's explanation, for screens that show it (Integrations:
          // the 409 reason / the invalid field). Never a secret — the server
          // does not put one in an error body.
          err.body = d || null;
          if (r.status === 423 && d && d.error === "session_locked" && !lockActive()) engageLock();
          throw err;
        }
        // E2 session policy: the org's idle window travels on the identity
        // bodies, so the client's own idle auto-lock matches the server's
        // expiry instead of a hard-coded 15 minutes. Absent = the platform
        // default, which is what the timer falls back to.
        if (d && (path === "/api/user" || path === "/api/session")) { noteIdleMinutes(d.idleMinutes != null ? d : (d.user || {})); noteDemoOrg(d.user || d); }
        // A newer client was deployed while this page stayed open (finding 64).
        try { if (DT._noteServerBuild && r.headers && r.headers.get) DT._noteServerBuild(r.headers.get("X-DocTurn-Build")); } catch (e) { /* no header */ }
        return d;
      });
    });
  }

  // One of the seeded demonstration hospitals (finding 53): only there do the
  // demo controls show. The server decides (GET /api/user `demoOrg`).
  function noteDemoOrg(body) {
    if (!body || body.authenticated === false || body.id == null) return;
    var v = body.demoOrg === true;
    if (DT.getState().demoOrg === v) return;
    DT.set(function (s) { s.demoOrg = v; return s; });
  }
  // The server's idle window for this org, in minutes (null = the platform
  // default). Never a client decision: it is only what the server sent.
  function noteIdleMinutes(body) {
    var n = Number(body && body.idleMinutes);
    var v = (isFinite(n) && n >= 1) ? Math.floor(n) : null;
    if (DT.getState().idleLockMinutes === v) return;
    DT.set(function (s) { s.idleLockMinutes = v; return s; });
  }

  // Server-side session loss → sign-in screen, with the same PHI hygiene as an
  // explicit logout (clinical slices + persisted snapshot cleared). De-duped so
  // a burst of failing hydrate calls produces one transition and one message.
  // `why` = "revoked" when the server ended this session because the password
  // was changed or reset elsewhere (WebSocket close 1008 "session_revoked").
  // Why the server ended this session, in the person's words. The keys are
  // the server's own reasons: the WebSocket close reason (server/ws) and the
  // `reason` in 401 { error: "session_ended", reason } (E2 session policy).
  var SIGNED_OUT_BECAUSE = {
    revoked: "You were signed out because your password was changed or reset. Sign in again.",
    max_concurrent: "You were signed out because you signed in on another device and your organization limits how many sessions you may hold at once.",
    session_evicted: "You were signed out because you signed in on another device and your organization limits how many sessions you may hold at once.",
    absolute_timeout: "You were signed out because your session reached the maximum length your organization allows. Sign in again.",
    session_expired: "You were signed out because your session reached the maximum length your organization allows. Sign in again.",
    sign_out_everywhere: "You were signed out everywhere. Sign in again.",
    signed_out_everywhere: "You were signed out everywhere. Sign in again.",
    // A director or the operator remote-wiped this device (a lost/stolen phone):
    // every session ended and cached content and alerts are cleared here.
    remote_wipe: "This device was signed out remotely by your organization. Any cached content on it has been cleared. Sign in again to continue.",
    // This browser signed out in another tab (server closes the session's sockets).
    signed_out: "You signed out in another tab. Sign in again to continue.",
    // The account was deactivated — never "your password was changed" (finding 97).
    account_removed: "You were signed out because your access was removed. If you think this is a mistake, contact your director.",
  };
  var sessionExpiring = false;
  function expireSession(why) {
    if (sessionExpiring) return;
    sessionExpiring = true;
    sessionConfirmed = false;
    newAuthEpoch();
    try { if (ws) { ws.onclose = null; ws.close(); ws = null; } } catch (e) {}
    try { if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; } } catch (e) {}
    meId = null; lastAuth = null; localDemoSession = false;
    dashHydrated = false; lastDashSnap = null;
    mfaFlagged = false; pendingMfaFinish = null;
    // UI flags first, then the store's logout (which purges the persisted
    // snapshot last), so nothing re-persists after the purge (A.CON-SHO-63).
    DT.set(function (s) {
      s.mfaEnrollmentRequired = false; s.mfaChallenge = null;
      s.loginError = SIGNED_OUT_BECAUSE[why] || "Your session expired — please sign in again.";
      return s;
    });
    // A remote wipe (lost/stolen device): besides the store's own purge of its
    // persisted snapshot (origLogout, below), scrub this device's local traces
    // — drop its push subscription (the server already deleted the token) and
    // clear the app-icon badge. PHI never touches localStorage or the SW cache
    // (store.js / sw.js), so there is nothing PHI-bearing left to remove; this
    // just makes the lost device inert.
    if (why === "remote_wipe") {
      try { if (typeof unsubscribePushForLogout === "function") unsubscribePushForLogout(); } catch (e) {}
      try { if (navigator && navigator.clearAppBadge) navigator.clearAppBadge().catch(function () {}); } catch (e) {}
    }
    if (origLogout) origLogout();
    setTimeout(function () { sessionExpiring = false; }, 2000);
  }

  // API wrapper: surfaces MFA-enrolment gating and expired sessions to the UI.
  // It never re-authenticates on the caller's behalf.
  function api(method, path, body, meta) {
    var epoch = authEpoch; // which session identity this request belongs to
    return rawApi(method, path, body, meta).catch(function (e) {
      // Read-only view-as (owner's console): the server refused a write. Say
      // so plainly, after whatever the caller shows, so it is the last word.
      if (e && e.status === 403 && e.body && (e.body.error === "view_only" || e.body.error === "operator_forbidden")) {
        setTimeout(function () { DT.set(function (s) { s.__toast = { tone: "rejected", title: e.body.error === "view_only" ? "Read-only view" : "Not allowed for your role", msg: e.body.message || "Nothing can be changed from here." }; return s; }); }, 0);
        throw e;
      }
      // The org requires MFA for privileged roles and this session hasn't
      // enrolled: the server answers everything but the enrolment routes this
      // way. Route the UI to the enrolment screen; never self-heal (a re-login
      // would just be flagged again).
      if (e && e.status === 403 && String(e.message) === "mfa_enrollment_required") {
        if (!mfaFlagged) {
          mfaFlagged = true;
          DT.set(function (s) { s.mfaEnrollmentRequired = true; return s; });
        }
        throw e;
      }
      // A provisioned / admin-reset account must replace its one-time password
      // before anything else: route the UI to the change-password screen.
      if (e && e.status === 403 && String(e.message) === "password_change_required") {
        if (!pwChangeFlagged) {
          pwChangeFlagged = true;
          DT.set(function (s) { s.passwordChangeRequired = true; return s; });
        }
        throw e;
      }
      var is401 = e && (e.status === 401 || String(e.message) === "unauthorized");
      // The server session is gone (15-min idle expiry, restart, revocation).
      // There is deliberately NO automatic re-login: the client never holds a
      // password, and re-authenticating as a well-known demo account would both
      // defeat the idle timeout and could swap a real user's session for a
      // different account. Drop to the sign-in screen once (the parallel
      // hydrate calls all fail together) and let the user authenticate again.
      // E2: 401 { error: "session_ended", reason } says WHY (evicted by the
      // org's session cap, past its absolute maximum, signed out everywhere).
      if (is401 && epoch === authEpoch && path !== "/api/login" && !DEMO_TOKEN && DT.getState().session) {
        expireSession((e && e.body && e.body.reason) || undefined);
      }
      throw e;
    });
  }
  var get = function (p) { return api("GET", p); };

  function initials(name) {
    try { return fmt.initialsOf(name); } catch (e) { return (name || "?").slice(0, 2).toUpperCase(); }
  }
  function bid(kitId) { return Number(String(kitId).replace(/^h/, "")); }

  // ---- mappers: backend shape -> kit shape --------------------------------
  // A DEACTIVATED account is left out: it can't be routed a patient, put on
  // shift or messaged (the server refuses all three), so no picker, roster or
  // count should offer it. Its name still resolves on past records through
  // formerProviderNames below. The account itself is managed under People.
  var formerProviderNames = {};
  function mapProviders(hosps, usersById) {
    formerProviderNames = {};
    return (hosps || []).filter(function (h) {
      var u = usersById[h.userId];
      if (u && u.active === false) { formerProviderNames["h" + h.id] = u.displayName || null; return false; }
      // A consultant (specialist) is never offered an admission, so no
      // admission picker, roster or rotation count lists them; their name
      // still resolves on records. They are managed under People.
      if (h.consultantOnly) { formerProviderNames["h" + h.id] = (u && u.displayName) || null; return false; }
      return true;
    }).map(function (h) {
      var u = usersById[h.userId] || {};
      return {
        id: "h" + h.id,
        userId: h.userId,
        name: u.displayName || ("Provider #" + h.id),
        avatar: initials(u.displayName || "P"),
        specialty: h.specialty,
        census: h.currentPatientCount,
        cap: h.patientCap,
        working: !!h.working,
        shift: h.shiftType,
        // The Director's "Rotation / Off" switch is server state (round-robin
        // never draws an off-rotation provider); older servers had no flag.
        inRotation: h.inRotation !== false,
      };
    });
  }
  // GET /api/rotation/next -> store.rotation (the ONLY "Next up" source in a
  // live session; see store.js nextUp). Kit provider ids are "h" + id.
  function mapRotation(r) {
    return {
      source: "server",
      mode: r.mode || "lowest_census",
      shiftTypes: Array.isArray(r.shiftTypes) ? r.shiftTypes : [],
      allAtCap: !!r.allAtCap,
      nextId: r.next ? "h" + r.next.hospitalistId : null,
      next: r.next || null,
      order: (r.order || []).map(function (id) { return "h" + id; }),
    };
  }
  // A failed preview never falls back to a local guess in a live session: the
  // UI says "decided when you send" instead of naming someone. (Only the
  // offline demo, which has no server at all, keeps the store's local rules.)
  function rotationFailure(e) {
    if (localDemoSession && isNetworkError(e)) return null;
    return { source: e && e.status === 404 && String(e.message) === "module_disabled" ? "disabled" : "unavailable" };
  }
  var ROTATION_ROLES = { er_doctor: 1, er_director: 1, director: 1, hospitalist: 1 };
  var rotationSess = null; // the session whose preview state.rotation holds
  // Overlapping hydrates (an action's own re-read plus a WS-triggered one) can
  // answer out of order: the roster and the "Next up" preview from an older
  // hydrate never overwrite those of a newer one that already landed.
  var hydrateSeq = 0, rosterAppliedSeq = 0;
  function mapPending(assignments, patientsById, usersById) {
    return (assignments || []).map(function (a) {
      var p = patientsById[a.patientId] || {};
      var er = usersById[a.erDoctorId] || {};
      // A request routed to a care-team owner this user is On call for
      // (A.CON clinical #4): they may accept it for the owner, not decline it.
      var obo = a.onBehalfOf && a.onBehalfOf.userId != null
        ? { userId: a.onBehalfOf.userId, name: a.onBehalfOf.displayName || (usersById[a.onBehalfOf.userId] || {}).displayName || "your unit's attending" }
        : null;
      return {
        id: a.id,
        onBehalfOf: obo,
        patientId: a.patientId,
        initials: p.initials || "??",
        fullName: p.fullName || "", dob: p.dateOfBirth || "", mrn: p.mrn || "", bedUnit: p.bedUnit || "", bedReadyAt: p.bedReadyAt ? Date.parse(p.bedReadyAt) : null,
        room: p.roomNumber || "—",
        complaint: p.issueSummary || "",
        // The ER physician who sent it, named by the server (the directory
        // here lists hospitalists only), so the hospitalist knows whom to call.
        from: (a.erDoctorName || er.displayName || "the ER") + " (ER)",
        specialty: p.specialty || "General Medicine",
        acuity: p.acuity || null,
        via: a.via === "manual" ? "Manual" : "Round-robin",
        expiresAt: a.expiresAt ? new Date(a.expiresAt).getTime() : Date.now() + 600000,
      };
    });
  }
  function mapAccepted(assignments, patientsById, consultByPid, consultDetailByPid) {
    return (assignments || []).map(function (a) {
      var p = patientsById[a.patientId] || {};
      // `at` drives the hospitalist dashboard's "this shift" filter — without it
      // a handed-off/reassigned patient would be filtered out and never show.
      return { id: "p" + a.id, patientId: a.patientId, at: a.createdAt ? new Date(a.createdAt).getTime() : Date.now(), initials: p.initials || "??", fullName: p.fullName || "", dob: p.dateOfBirth || "", mrn: p.mrn || "", bedUnit: p.bedUnit || "", bedReadyAt: p.bedReadyAt ? Date.parse(p.bedReadyAt) : null, room: p.roomNumber || "—", complaint: p.issueSummary || "", consultants: (consultByPid && consultByPid[a.patientId]) || [], consultDetails: (consultDetailByPid && consultDetailByPid[a.patientId]) || [],
        // Accepted for a care-team owner: on THEIR census, named here.
        onBehalfOf: a.onBehalfOf && a.onBehalfOf.userId != null ? { userId: a.onBehalfOf.userId, name: a.onBehalfOf.displayName || "your unit's attending" } : null };
    });
  }
  // ER "Patient board": the assignments this ER routed, with LIVE backend status
  // (so declines show as "re-routed", reassigns show the new provider, accepts
  // show "accepted") — replaces the optimistic-only local list.
  function mapSent(rows) {
    // Keep accept vs decline DISTINCT: a hospitalist reject = "declined" (red),
    // a timeout = "expired", a handoff away = "rerouted" — not all lumped together.
    var SMAP = { pending: "sent", accepted: "accepted", rejected: "declined", expired: "expired", cancelled: "rerouted" };
    var now = new Date();
    return (rows || []).map(function (a) {
      var d = a.createdAt ? new Date(a.createdAt) : now;
      // The app's one locale-aware day/clock format (dtFmt, A.CON-MIN-18).
      var day = fmt.dayLabel ? fmt.dayLabel(d.getTime()) : "Today";
      return {
        // Held (everyone was at their cap): a patient with no request yet.
        id: a.id == null ? "held" + a.patientId : "as" + a.id, backendId: a.id, patientId: a.patientId,
        initials: a.initials, provider: a.provider, complaint: a.complaint,
        consultants: [], acuity: a.acuity || null, room: a.room || "",
        time: fmt.stamp ? fmt.stamp(d.getTime()) : day + " · " + fmt.hhmm(d.getTime()), day: day,
        // What really ended it: a discharge after acceptance is still an
        // accepted admission; a withdrawn request says so.
        directorsAlerted: a.directorsAlerted === true,
        status: a.status === "held" ? "held"
          : a.endReason === "discharged" ? "discharged"
          : a.endReason === "withdrawn" ? "withdrawn"
          : a.status === "expired" && a.endReason ? "rerouted"
          : (SMAP[a.status] || "sent"),
      };
    });
  }
  // Backend audit/PHI rows → the Compliance screen's rows. Every field is the
  // server's: the actor's name, username and role are resolved there (the
  // directory here only knows hospitalists), `operator` is the developer who
  // acted through an impersonated session. Nothing the server does not record
  // is shown — no IP on audit rows, no "allowed"/"purpose" on PHI reads
  // (A.CON comms-account #5/#7/#8).
  function mapActor(r, usersById) {
    var u = usersById[r.userId];
    return {
      actor: r.actorName || (u && u.displayName) || (r.userId ? "User #" + r.userId : "System"),
      username: r.actorUsername || "",
      role: r.actorRole || "",
      operator: r.operatorName || null,
    };
  }
  function mapAudit(rows, usersById, orgCode) {
    return (rows || []).map(function (r) {
      return Object.assign({
        id: r.id,
        at: new Date(r.createdAt || Date.now()).getTime(),
        action: r.action || "",
        resource: r.resourceType ? (r.resourceType + (r.resourceId != null ? " #" + r.resourceId : "")) : "",
        org: orgCode,
        risk: r.riskLevel || "low",
      }, mapActor(r, usersById));
    });
  }
  function mapPhi(rows, usersById) {
    return (rows || []).map(function (r) {
      return Object.assign({
        id: r.id,
        at: new Date(r.createdAt || Date.now()).getTime(),
        access: r.method || "",
        resource: (r.resource || "") + (r.resourceId != null ? " #" + r.resourceId : ""),
        patientId: r.patientId != null ? r.patientId : null,
        ip: r.ip || "",
      }, mapActor(r, usersById));
    });
  }
  // Normalize a board row's consultDetails → the kit's consult-roster shape:
  // who was consulted, their status, and when they responded.
  function mapConsultDetails(details) {
    return (details || []).map(function (c) {
      return {
        id: c.id, specialty: c.specialty,
        name: c.name || (c.consultantUserId ? "Consultant" : "On-call team"),
        credential: c.credential || "", status: c.status || "requested",
        userId: c.consultantUserId || null,
        // Addressed to ME — the one consult a director may answer themself.
        mine: c.consultantUserId != null && c.consultantUserId === meId,
        respondedAt: c.respondedAt ? new Date(c.respondedAt).getTime() : null,
        requestedAt: c.requestedAt ? new Date(c.requestedAt).getTime() : null,
        // The server's word on whether anybody was actually told.
        delivery: c.delivery === "not_alerted" || c.consultantUserId == null ? "not_alerted" : "alerted",
        servicePhone: c.servicePhone || "",
        urgency: c.urgency || "routine",
        requestedBy: c.requestedBy || "",
        requestedByMe: c.requestedByUserId != null && c.requestedByUserId === meId,
        coverFor: c.coverFor || "",
        declineReason: c.declineReason || "",
        acknowledgedAt: c.acknowledgedAt ? new Date(c.acknowledgedAt).getTime() : null,
        realertedAt: c.realertedAt ? new Date(c.realertedAt).getTime() : null,
        escalatedAt: c.escalatedAt ? new Date(c.escalatedAt).getTime() : null,
      };
    });
  }
  function mapBoard(rows) {
    return (rows || []).map(function (r) {
      return {
        id: "b" + r.patient.id,
        assignmentId: r.assignmentId || null, // backend id, for director/ER reassign
        patientId: r.patient.id,
        initials: r.patient.initials,
        fullName: r.patient.fullName || "", dob: r.patient.dateOfBirth || "", mrn: r.patient.mrn || "",
        fromEhr: r.patient.source === "adt",
        escalatedAt: r.patient.escalatedAt ? Date.parse(r.patient.escalatedAt) : null,
        // Every hospitalist was at their cap: nobody is being asked yet.
        held: !!r.patient.noRoomAt && (r.status === "waiting" || r.status === "expired" || r.status === "rejected" || r.status === "cancelled"),
        // The colleague caring for them while their hospitalist is off shift.
        covering: r.responsible && r.responsible.covering ? { userId: r.responsible.covering.userId, name: r.responsible.covering.displayName } : null,
        bedUnit: r.patient.bedUnit || "", bedReadyAt: r.patient.bedReadyAt ? Date.parse(r.patient.bedReadyAt) : null, bedReadyBy: r.patient.bedReadyBy || "",
        room: r.patient.room || "—",
        dept: r.patient.department || "MED",
        issue: r.patient.issue || "",
        acuity: r.patient.acuity || null,
        // Prefer the DERIVED routing status (pending / assigned / rejected /
        // waiting) over the raw patient column, so declines surface on the board.
        status: r.status || r.patient.status,
        attending: r.responsible && r.responsible.attending
          ? { name: r.responsible.attending.displayName, avatar: initials(r.responsible.attending.displayName) }
          : { name: "", avatar: "" },
        unit: (r.responsible && r.responsible.unit ? r.responsible.unit : []).map(function (u) {
          return { avatar: initials(u.displayName), role: u.credential || "" };
        }),
        consultants: r.consultants || [],
        // Per-consultant detail: who was consulted on each specialty + status.
        consultDetails: mapConsultDetails(r.consultDetails),
        er: r.admittedBy ? { name: r.admittedBy.displayName, avatar: initials(r.admittedBy.displayName) } : { name: "", avatar: "" },
        // The latest request as the server has it (who was asked, when).
        request: r.request ? {
          status: r.request.status,
          to: r.request.hospitalist ? { userId: r.request.hospitalist.userId, name: r.request.hospitalist.displayName } : null,
          sentAt: r.request.sentAt ? Date.parse(r.request.sentAt) : null,
          resolvedAt: r.request.resolvedAt ? Date.parse(r.request.resolvedAt) : null,
          expiresAt: r.request.expiresAt ? Date.parse(r.request.expiresAt) : null,
        } : null,
        enteredAt: r.enteredAt ? Date.parse(r.enteredAt) : null,
      };
    });
  }

  // The board's rows, as the plain patient list's rows (same field names).
  function patientsFromBoard(board) {
    return (board || []).filter(function (r) { return r && r.patient; }).map(function (r) {
      var p = r.patient;
      return {
        id: p.id, initials: p.initials, roomNumber: p.room, department: p.department, issueSummary: p.issue, acuity: p.acuity,
        specialty: p.specialty != null ? p.specialty : null, status: p.status, fullName: p.fullName, dateOfBirth: p.dateOfBirth, mrn: p.mrn,
        source: p.source, escalatedAt: p.escalatedAt, bedUnit: p.bedUnit, bedReadyAt: p.bedReadyAt, bedReadyBy: p.bedReadyBy,
      };
    });
  }

  // ---- hydrate live data into the store (best-effort, role-aware) ----------
  function hydrate(role) {
    // Until the server's preview lands, "Next up" is unknown — never the
    // store's local guess, nor the previous identity's (another org's) answer
    // (A.CON-SHO-29). The session object only changes on login / restore.
    var sessNow = DT.getState().session || null;
    if (ROTATION_ROLES[role] && !localDemoSession && (!DT.getState().rotation || sessNow !== rotationSess)) {
      rotationSess = sessNow;
      DT.set(function (s) { s.rotation = { source: "loading" }; return s; });
    }
    var seq = ++hydrateSeq;
    // A read that started for one identity never lands after sign-out or a
    // role switch (it would put the previous person's rows back in memory).
    var epoch = authEpoch;
    return Promise.all([
      get("/api/hospitalists").catch(function () { return null; }),
      // directory is readable by every role and carries provider names; /api/users
      // is director-only, so we derive names from the directory instead.
      get("/api/physicians/directory").catch(function () { return null; }),
      // The board (read below) already carries every patient for the roles
      // that have one, so the plain list is only asked for by the others —
      // or if the board cannot be read.
      BOARD_ROLES[role] ? Promise.resolve(null) : get("/api/patients").catch(function () { return null; }),
      // EVERY org user (all roles) for name resolution — so a DM with an ER
      // physician or director shows their real name, not "Conversation".
      get("/api/care-team/candidates").catch(function () { return null; }),
      // Consults addressed to me on any patient ("Consult requests for you").
      (role === "developer" || role === "staff") ? Promise.resolve(null) : get("/api/consults/mine").catch(function () { return null; }),
      // Consults I asked for that are open or changed since I last looked.
      (role === "developer" || role === "staff") ? Promise.resolve(null) : get("/api/consults/sent").catch(function () { return null; }),
    ]).then(function (res) {
      if (epoch !== authEpoch) return;
      var hosps = res[0], directory = res[1], patients = res[2], candidates = res[3], myConsults = res[4], sentConsults = res[5];
      if (Array.isArray(myConsults)) DT.set(function (s) { s.myConsults = myConsults; return s; });
      if (sentConsults && Array.isArray(sentConsults.consults)) DT.set(function (s) { s.sentConsults = sentConsults.consults; s.consultTimings = sentConsults.timings || null; return s; });
      var usersById = {};
      (directory || []).forEach(function (d) {
        usersById[d.userId] = { displayName: d.displayName, credential: d.credential, active: d.active !== false };
      });
      var users = directory; // truthy gate below
      var patientsById = {};
      (patients || []).forEach(function (p) { patientsById[p.id] = p; });

      var extra = [];
      // Hospitalists — and directors who also take patients — get the incoming
      // queue + their census.
      if (role === "hospitalist" || role === "director") {
        // null = the read FAILED (kept distinct from "nothing waiting").
        extra.push(get("/api/assignments/pending").catch(function () { return null; }));
        extra.push(get("/api/assignments/my").catch(function () { return null; }));
      } else {
        extra.push(Promise.resolve([]));
        extra.push(Promise.resolve([]));
      }
      // Role-gated on the server (board.ts requireRole: the four clinical
      // roles, not developer) — never ask for what this role can't read
      // (A.CON-MIN-14: a developer's hydrate logged a 403).
      extra.push(BOARD_ROLES[role] ? get("/api/patient-board").then(function (b) {
        if (Array.isArray(b)) { patients = patientsFromBoard(b); return b; }
        throw new Error("no_board");
      }).catch(function () {
        return get("/api/patients").then(function (ps) { patients = ps; return null; }, function () { return null; });
      }) : Promise.resolve(null));
      // ER roles: their live "sent" board (declines / re-routes / accepts).
      var wantsSent = (role === "er_doctor" || role === "er_director");
      extra.push(wantsSent ? get("/api/assignments/sent").catch(function () { return null; }) : Promise.resolve(null));
      // Director / ER director: the org settings their Settings screen shows
      // (auto-reassign, STAT SMS fallback, assignment timeout) — always the
      // server's values, never the store's demo defaults.
      extra.push(role === "director" || role === "er_director" ? get("/api/settings").catch(function () { return null; }) : Promise.resolve(null));
      // Director / ER director: pending self-registrations awaiting approval.
      var wantsRegs = (role === "director" || role === "er_director");
      extra.push(wantsRegs ? get("/api/registrations").catch(function () { return null; }) : Promise.resolve(null));
      // Roles that can see compliance get the REAL per-org audit + PHI trail, so
      // the Compliance screen reflects this organization (individualized), not a
      // locally-accumulated demo log. Fetch it once per context, then only while
      // the Compliance screen is open — so routine rehydrates (every action / WS
      // event) don't pay for it. A clinician's screen is their OWN trail
      // (GET /api/audit/mine), read while it is open (A.CON comms-account #9).
      var canAudit = (role === "director" || role === "er_director" || role === "developer");
      var onCompliance = (DT.getState().ui && DT.getState().ui.nav) === "compliance";
      var wantsAudit = (canAudit && (!auditLoaded || onCompliance)) || (!canAudit && !!role && onCompliance);
      extra.push(wantsAudit ? get(canAudit ? "/api/audit" : "/api/audit/mine").catch(function () { return null; }) : Promise.resolve(null));
      // Per-organization preferences (every role): the consult-service catalog and
      // appearance/theme are individualized per tenant. Load ONCE per context so a
      // later rehydrate can't clobber an in-progress local edit.
      extra.push(!prefsLoaded ? get("/api/org/config").catch(function () { return null; }) : Promise.resolve(null));
      // Round-robin "Next up" from the routing planner itself (A.CON-SHO-29):
      // the Director card, the ER Quick hint and the hospitalist chip all read
      // it, so none of them can name an at-cap or off-shift provider.
      extra.push(ROTATION_ROLES[role] ? get("/api/rotation/next").then(mapRotation, rotationFailure) : Promise.resolve(null));
      // Director: the Admissions log + counter are the server's (A.CON
      // schedule #6/#7) — re-read on every hydrate, so a new admission, a
      // re-route or a Clear shows without a reload.
      extra.push(role === "director" ? get("/api/admissions").catch(admissionsFailure) : Promise.resolve(null));
      // ER operations (A.CON clinical #1-#3): the org's diversion state and ER
      // roster for the ER director, the server-computed throughput for both
      // ER roles. Re-read on every hydrate (ASSIGNMENT_* frames), so the
      // admits / time-to-accept tiles follow real routing.
      var wantsEr = role === "er_director";
      extra.push(wantsEr ? get("/api/er/diversion").then(okRead, failedRead) : Promise.resolve(null));
      extra.push(wantsEr ? get("/api/er/roster").then(okRead, failedRead) : Promise.resolve(null));
      extra.push(role === "er_director" || role === "er_doctor" ? get("/api/reports/er").then(okRead, failedRead) : Promise.resolve(null));
      // My care team (on-call unit) — the server's members (A.CON clinical #4).
      extra.push(role === "hospitalist" || role === "director" ? get("/api/care-team").then(okRead, failedRead) : Promise.resolve(null));

      return Promise.all(extra).then(function (e) {
        if (epoch !== authEpoch) return;
        var pending = e[0], mine = e[1], board = e[2], sent = e[3], settings = e[4], regs = e[5], auditData = e[6], orgCfg = e[7], rotation = e[8], admissionsLog = e[9];
        var diversion = e[10], erRoster = e[11], erReport = e[12], careTeam = e[13];
        DT.set(function (s) {
          var fresh = seq >= rosterAppliedSeq;
          if (fresh && ((hosps && users) || rotation)) rosterAppliedSeq = seq;
          if (fresh && hosps && users) s.providers = mapProviders(hosps, usersById);
          if (rotation && fresh) {
            s.rotation = rotation;
            // The org's real rotation mode (the card's "lowest census first" /
            // "sequential" wording and the hospitalist chip follow it).
            if (rotation.source === "server") s.settings = Object.assign({}, s.settings, { rotationMode: rotation.mode });
          } else if (!rotation && s.rotation && s.rotation.source === "loading") {
            s.rotation = null; // no answer and no live server (offline demo): local rules
          }
          // Full registered directory (all roles): drives the ER Consult-services
          // roster + midlevel pool from real people, not hardcoded lists.
          if (directory) s.directory = (directory || []).map(function (d) {
            return { id: d.userId, name: d.displayName, avatar: initials(d.displayName), specialty: d.specialty || "", credential: d.credential || "", working: !!d.working, shift: d.shiftType || "" };
          });
          // Org-wide people map for NAME RESOLUTION in messaging. The directory
          // above only carries hospitalists, so a DM with an ER physician or a
          // director would otherwise show "Conversation". Merge in the care-team
          // candidate roster (every org user except me + already-linked), so any
          // conversation partner resolves to a real name + role/specialty. Never
          // clobber a richer directory entry with a thinner candidate one.
          if (directory || candidates) {
            var people = Object.assign({}, s.orgPeople || {});
            (directory || []).forEach(function (d) {
              people[d.userId] = { id: d.userId, name: d.displayName, credential: d.credential || "", specialty: d.specialty || "", working: !!d.working, role: "hospitalist" };
            });
            (candidates || []).forEach(function (c) {
              if (!people[c.userId]) people[c.userId] = { id: c.userId, name: c.displayName, credential: c.credential || "", specialty: c.jobTitle || roleLabel(c.role), working: false, role: c.role };
              // A deactivated account still resolves its name in old threads,
              // but is never offered as someone to alert or link.
              people[c.userId] = Object.assign({}, people[c.userId], { active: c.active !== false });
            });
            // My care-team members are left OUT of the candidate list (it is the
            // "add someone" picker), so name them from the care team itself —
            // otherwise a message from a team member showed as "Conversation".
            ((careTeam && careTeam.ok && careTeam.body && careTeam.body.members) || []).forEach(function (m) {
              if (!people[m.userId]) people[m.userId] = { id: m.userId, name: m.displayName, credential: m.credential || "", specialty: roleLabel(m.role), working: false, role: m.role, active: m.active !== false };
            });
            s.orgPeople = people;
          }
          // Consultants per patient come off the live board so census/sent rows
          // can show who was consulted, their status, and when they responded.
          var consultByPid = {}, consultDetailByPid = {};
          (board || []).forEach(function (r) {
            if (r && r.patient) {
              consultByPid[r.patient.id] = r.consultants || [];
              consultDetailByPid[r.patient.id] = mapConsultDetails(r.consultDetails);
            }
          });
          (patients || []).forEach(function (p) { patientsById[p.id] = p; });
          if (role === "hospitalist" || role === "director") {
            // A failed read keeps what is on screen: a network blip must never
            // show "nothing waiting" or a census of zero.
            if (pending && patients) s.pending = mapPending(pending, patientsById, usersById);
            if (mine && patients) {
              var census = mapAccepted(mine, patientsById, consultByPid, consultDetailByPid);
              s.myPatients = census;
              // The hospitalist dashboard AND the director's "My hospitalist work"
              // widget both render myAdmissions — keep it authoritative from the
              // server so a reassigned/handed-off patient shows up automatically.
              s.myAdmissions = census;
            }
            if (hosps) s.isProvider = hosps.some(function (h) { return h.userId === meId; });
          }
          if (board) s.board = mapBoard(board);
          // Whether the server's board has been read for THIS sign-in, and
          // whether the latest read failed — a failed read is not an empty board.
          if (BOARD_ROLES[role]) { s.boardLoaded = !!board || !!s.boardLoaded; s.boardError = !board; }
          if (wantsSent && sent) s.sent = mapSent(sent).map(function (row) {
            return Object.assign({}, row, { consultDetails: consultDetailByPid[row.patientId] || [] });
          });
          if (settings && settings.org) {
            s.settings = Object.assign({}, s.settings, { autoReassign: !!settings.org.autoReassignOnDecline, statSmsFallback: settings.org.statSmsFallback !== false },
              typeof settings.org.assignmentTimeoutMin === "number" ? { timeout: settings.org.assignmentTimeoutMin } : {});
            if (typeof settings.org.assignmentTimeoutMin === "number") lastServerTimeout = settings.org.assignmentTimeoutMin;
          }
          if (wantsRegs && regs) s.registrations = regs;
          if (wantsAudit && auditData) {
            applyAuditTrail(s, auditData, usersById);
            auditLoaded = true;
          }
          // Per-org consult-service catalog, theme and identity — always the
          // SERVER's: an org with no catalog has none (never a demo list), and
          // an org with no theme gets the defaults, never the theme this
          // device last showed for another org. Applied once per context.
          if (orgCfg && typeof orgCfg.consultRealertMin === "number") {
            s.settings = Object.assign({}, s.settings, { consultRealert: orgCfg.consultRealertMin, consultEscalate: orgCfg.consultEscalateMin });
            s.consultTimings = { realertMin: orgCfg.consultRealertMin, escalateMin: orgCfg.consultEscalateMin };
            lastConsultTimings = { consultRealert: orgCfg.consultRealertMin, consultEscalate: orgCfg.consultEscalateMin };
          }
          if (orgCfg && !prefsLoaded) {
            s.consultServices = Array.isArray(orgCfg.consultServices) ? orgCfg.consultServices : [];
            s.consultServicesVersion = typeof orgCfg.consultServicesVersion === "number" ? orgCfg.consultServicesVersion : 0;
            serverTheme = themeOf(orgCfg.theme);
            s.theme = Object.assign({}, s.theme, serverTheme);
            s.themeSave = null;
            s.orgIdentity = identityOf(orgCfg);
            // The org's shift names + published hours (server defaults: no hours).
            if (Array.isArray(orgCfg.shifts)) s.shifts = mapShifts(orgCfg.shifts);
            prefsLoaded = true;
          }
          if (admissionsLog && fresh) applyAdmissions(s, admissionsLog);
          if (diversion) applyServerRead(s, "erDiversion", diversion);
          if (erRoster) applyServerRead(s, "erRoster", erRoster);
          if (erReport) applyServerRead(s, "erReport", erReport);
          if (careTeam) {
            if (careTeam.ok) s.team = mapCareTeam(careTeam.body);
            else if (!s.team) s.team = [];
          }
          // The org's people a clinician may link into their unit: every
          // ACTIVE account but me (the server keeps deactivated ones in the
          // list only so old threads still resolve their names).
          if (candidates) s.candidates = (candidates || []).filter(function (c) { return c.active !== false; }).map(mapCandidate);
          // "Current census" on the hospitalist dashboard is the server's
          // census for MY rotation profile (A.CON clinical #6).
          if (hosps && (role === "hospitalist" || role === "director")) {
            var myH = (hosps || []).find(function (h) { return h.userId === meId; });
            // ...and my On shift / in-rotation flags (Settings' On shift switch
            // and the top bar read these — A.CON comms-account #1).
            s.myProvider = myH ? { id: "h" + myH.id, census: myH.currentPatientCount, cap: myH.patientCap, working: !!myH.working, inRotation: myH.inRotation !== false, consultant: !!myH.consultantOnly } : null;
          }
          return s;
        });
      });
    }).then(function () {
      // Critical results (module results.critical): the clinician's
      // must-acknowledge list + the oversight board. Loaded on its own so the
      // big hydrate above stays untouched; the content-free WS frames re-read it.
      try { if (DT.actions.loadCriticalResults) DT.actions.loadCriticalResults(); } catch (e) {}
    }).catch(function () { /* keep demo data on any failure */ });
  }
  // The trail page + both trails' TRUE sizes (the rows are the newest page;
  // the counts are not — A.CON comms-account #7).
  function applyAuditTrail(s, d, usersById) {
    var orgCode = (s.session && s.session.org) || s.selectedOrg || "";
    s.audit = mapAudit(d.audit, usersById || {}, orgCode);
    s.phiLog = mapPhi(d.phiAccess, usersById || {});
    s.auditCount = typeof d.auditCount === "number" ? d.auditCount : null;
    s.phiAccessCount = typeof d.phiAccessCount === "number" ? d.phiAccessCount : null;
    s.auditScope = d.scope === "mine" ? "mine" : "org";
    s.auditError = null;
  }
  // The Compliance screen asks for its trail when it opens: the org's for the
  // compliance roles, the user's own for everyone else.
  DT.actions.loadComplianceTrail = function () {
    var role = (DT.getState().session || {}).role;
    if (!role) return Promise.resolve(null);
    var canAudit = role === "director" || role === "er_director" || role === "developer";
    return get(canAudit ? "/api/audit" : "/api/audit/mine").then(function (d) {
      DT.set(function (s) { applyAuditTrail(s, d || {}, null); return s; });
      return d;
    }, function (e) {
      DT.set(function (s) { s.auditError = isNetworkError(e) ? "offline" : (e && e.status === 403) ? "forbidden" : "error"; return s; });
      return null;
    });
  };
  // Export = the SERVER's CSV of the whole trail (GET /api/audit/export):
  // every row, full UTC timestamps, actor/username/role. The toast says how
  // many rows the file holds, and when a very long trail was cut to its
  // newest rows (A.CON comms-account #8).
  // E2 (module enterprise.auditExport): `opts` { from, to, format } turns the
  // same endpoint into the enterprise export — a date range, CSV or JSON,
  // streamed. The client sends the range and NEVER filters or re-formats the
  // rows it got back; a streamed response carries no X-Export-Rows, so the
  // count in the toast is read from the file itself.
  DT.actions.exportAuditTrail = function (trail, scope, opts) {
    var o = opts || {};
    var path = "/api/audit/export?trail=" + encodeURIComponent(trail) + "&scope=" + encodeURIComponent(scope === "mine" ? "mine" : "org");
    if (o.from) path += "&from=" + encodeURIComponent(o.from);
    if (o.to) path += "&to=" + encodeURIComponent(o.to);
    if (o.format) path += "&format=" + encodeURIComponent(o.format);
    var headers = {};
    if (DEMO_TOKEN) headers.Authorization = "Bearer " + DEMO_TOKEN;
    // Locked: nothing leaves this tab (A.CON-SHO-7).
    var req = lockActive() ? Promise.reject(lockedError()) : fetch(path, { credentials: "include", headers: headers });
    return req.then(function (res) {
      // A refusal is JSON: carry the server's own code in the error so the
      // message can say WHY (module off / bad range), not just "refused".
      if (!res.ok) {
        return res.text().then(function (t) {
          var code = "export_failed";
          try { var b = JSON.parse(t); if (b && b.error) code = b.error; } catch (_) {}
          var e = new Error(code); e.status = res.status; throw e;
        });
      }
      var cd = (res.headers && res.headers.get && res.headers.get("Content-Disposition")) || "";
      var m = cd.match(/filename="([^"]+)"/);
      var name = m ? m[1] : "docturn-" + trail + ".csv";
      var rows = Number(res.headers.get("X-Export-Rows"));
      var total = Number(res.headers.get("X-Export-Total"));
      var cut = res.headers.get("X-Export-Truncated") === "1";
      // Streamed (the enterprise form): the server cannot know the row count
      // before it starts writing, so there is no header to trust. Read the
      // text we are about to hand the browser and count it.
      var streamed = res.headers.get("X-Export-Streamed") === "1";
      var type = res.headers.get("Content-Type") || (o.format === "json" ? "application/json" : "text/csv");
      var load = streamed
        ? res.text().then(function (t) { return { blob: new Blob([t], { type: type }), rows: countExportRows(t, o.format === "json") }; })
        : res.blob().then(function (b) { return { blob: b, rows: isFinite(rows) ? rows : 0 }; });
      return load.then(function (got) {
        var url = URL.createObjectURL(got.blob);
        var link = document.createElement("a"); link.href = url; link.download = name;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        var n = got.rows;
        var range = (o.from || o.to) ? (" — " + rangeLabel(o.from, o.to) + ", times in UTC.") : " — every row of the trail, times in UTC.";
        DT.set(function (s) {
          s.__toast = { tone: "accepted", title: "Exported " + n.toLocaleString() + " row" + (n === 1 ? "" : "s"),
            msg: name + (cut ? " — the newest " + n.toLocaleString() + " of " + total.toLocaleString() + " rows; the server caps one file." : range) };
          return s;
        });
        return { name: name, rows: n, total: streamed ? n : total, truncated: cut, streamed: streamed };
      });
    }).catch(function (e) {
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Export failed", msg: isNetworkError(e) ? "No connection — nothing was downloaded."
          : moduleRefused(e) ? "Date-range and JSON exports aren't switched on for your organization — a developer turns on Audit export."
          : (e && e.status === 400) ? "That date range isn't valid — check the from and to dates."
          : (e && e.status === 403) ? "Your role can't export this trail."
          : "The server refused the export — nothing was downloaded." };
        return s;
      });
      return null;
    });
  };
  // Rows in an export we just downloaded: the JSON form states its own
  // rowCount; the CSV form is one header line plus one line per row.
  function countExportRows(text, json) {
    if (json) { try { var d = JSON.parse(text); return typeof d.rowCount === "number" ? d.rowCount : (d.rows || []).length; } catch (_) { return 0; } }
    var lines = String(text).split(/\r?\n/).filter(function (l) { return l.length > 0; });
    return Math.max(0, lines.length - 1);
  }
  function rangeLabel(from, to) {
    var f = window.dtFmt;
    var day = function (v) { return (f && f.dayLabel) ? f.dayLabel(v) : String(v); };
    if (from && to) return day(from) + " to " + day(to);
    if (from) return "from " + day(from);
    return "up to " + day(to);
  }
  // A role-gated read for a slice that has a "why it isn't there" twin
  // (<key>Error): { ok, body } on success, { ok:false, why } on refusal.
  function okRead(body) { return { ok: true, body: body }; }
  function failedRead(e) {
    var why = moduleRefused(e) ? "module_disabled" : (e && e.status === 403) ? "forbidden" : isNetworkError(e) ? "offline" : "error";
    return { ok: false, why: why };
  }
  function applyServerRead(s, key, r) {
    if (r.ok) { s[key] = r.body; s[key + "Error"] = null; }
    else { s[key + "Error"] = r.why; if (r.why === "module_disabled" || r.why === "forbidden") s[key] = null; }
  }
  // Credential → the care-team pill (MD / DO / PA / NP / RN); anyone without
  // one is shown by role.
  var TEAM_CREDS = { MD: 1, DO: 1, PA: 1, NP: 1, RN: 1 };
  function mapCareTeam(body) {
    return ((body && body.members) || []).map(function (m) {
      return { id: m.userId, userId: m.userId, name: m.displayName, avatar: initials(m.displayName), role: TEAM_CREDS[m.credential] ? m.credential : null, roleLabel: roleLabel(m.role), onCall: !!m.onCall, active: m.active !== false,
        // Whether their role can see and accept a request (the server's rule).
        canAccept: m.canAccept !== false };
    });
  }
  function mapCandidate(c) {
    return { id: c.userId, userId: c.userId, name: c.displayName, avatar: initials(c.displayName), role: TEAM_CREDS[c.credential] ? c.credential : null, roleLabel: c.jobTitle || roleLabel(c.role), specialty: roleLabel(c.role),
      // The server links only accounts that can see and accept a request.
      canJoinUnit: c.canJoinUnit !== false };
  }
  function rehydrate() {
    var st = DT.getState();
    return hydrate(st.session && st.session.role);
  }
  // A ROTATION_UPDATED frame (another session reset the cursor, changed a
  // shift, a cap, the order, …) re-reads the roster and "Next up". Frames come
  // in bursts (a bulk change, or this session's own write echoed back), so
  // they are coalesced into one re-read shortly after the last one.
  // Realtime frames arrive in bursts (one action announces several, a busy
  // hospital many per second) and each full re-read is a dozen requests, so
  // frames are coalesced: one re-read shortly after the last frame, and never
  // two running at once.
  var rehydrateSoonTimer = null, rehydrateRunning = false, rehydrateAgain = false;
  function rehydrateSoon() {
    if (rehydrateSoonTimer) clearTimeout(rehydrateSoonTimer);
    var epoch = authEpoch;
    rehydrateSoonTimer = setTimeout(function () {
      rehydrateSoonTimer = null;
      if (epoch !== authEpoch || lockActive() || !DT.getState().session) return;
      if (rehydrateRunning) { rehydrateAgain = true; return; }
      rehydrateRunning = true;
      var done = function () { rehydrateRunning = false; if (rehydrateAgain) { rehydrateAgain = false; rehydrateSoon(); } };
      Promise.resolve(rehydrate()).then(done, done);
    }, 200);
  }
  var rotationRefreshTimer = null;
  function rehydrateRotationSoon() {
    if (rotationRefreshTimer) clearTimeout(rotationRefreshTimer);
    var epoch = authEpoch;
    rotationRefreshTimer = setTimeout(function () {
      rotationRefreshTimer = null;
      if (epoch !== authEpoch || lockActive() || !DT.getState().session) return;
      rehydrate();
    }, 150);
  }

  // ---- messaging (real, cross-device) --------------------------------------
  // Human label for a raw role code (used when a conversation partner is not a
  // hospitalist, so the directory has no specialty for them).
  function roleLabel(role) {
    return ({ hospitalist: "Provider", er_doctor: "ER physician", er_director: "ER director", director: "Director", staff: "Staff", developer: "Admin" })[role] || "Provider";
  }
  // Resolve a userId to a person, preferring the rich directory entry and
  // falling back to the org-wide people map (covers ER physicians, directors,
  // and anyone else not in the hospitalist directory).
  function personForUserId(uid) {
    var d = (DT.getState().directory || []).find(function (x) { return x.id === uid; });
    if (d) return d;
    var p = (DT.getState().orgPeople || {})[uid];
    return p || null;
  }
  function nameForUserId(uid) {
    var p = personForUserId(uid);
    return p ? p.name : null;
  }
  function dirByUserId(uid) {
    return personForUserId(uid);
  }
  // Sender-side receipt (A.CON-SHO-26), derived ONLY from the server's
  // per-recipient delivery rows — never assumed:
  //   "read"      every recipient has read (or acknowledged) it;
  //   "delivered" one of EVERY recipient's devices has actually received it
  //               (the server stamps that when a device confirms the frame or
  //               fetches its messages — never at send time);
  //   "sent"      stored on the server; not yet on every recipient's device.
  // The device's own "sending" / "failed" states come from the outbox below.
  function receiptFor(deliveries) {
    var rows = deliveries || [];
    if (!rows.length) return "sent";
    if (rows.every(function (d) { return !!(d.readAt || d.acknowledgedAt); })) return "read";
    if (rows.every(function (d) { return !!d.deliveredAt; })) return "delivered";
    return "sent";
  }
  function countWhere(list, pred) { var n = 0; (list || []).forEach(function (x) { if (pred(x)) n++; }); return n; }
  // Server message (a thread-view row or a live MESSAGE_RECEIVED frame, which
  // the server decorates the same way) -> kit message. A frame from an older
  // server / a covering copy may lack attachments + delivery rows; callers
  // re-sync that one thread in that case (see applyIncoming).
  function mapMessage(m) {
    var mine = m.senderId === meId;
    var hasRows = Array.isArray(m.deliveries);
    var dl = hasRows ? m.deliveries : [];
    var own = null;
    if (!mine) dl.forEach(function (d) { if (d.userId === meId) own = d; });
    var receipt = mine ? receiptFor(dl) : null;
    return {
      id: m.id, me: mine, senderId: m.senderId, text: m.content,
      // Who wrote it (the server's name for the sender; group bubbles show it).
      senderName: m.senderName || null,
      at: new Date(m.createdAt || Date.now()).getTime(),
      receipt: receipt, read: receipt === "read",
      priority: m.priority || "routine",
      ackCount: typeof m.ackCount === "number" ? m.ackCount : countWhere(dl, function (d) { return !!d.acknowledgedAt; }),
      readCount: typeof m.readCount === "number" ? m.readCount : countWhere(dl, function (d) { return !!d.readAt; }),
      ackedByMe: !!m.acknowledgedByMe || !!(own && own.acknowledgedAt),
      // My own delivery row decides "unread" — the server's rule for unreadCount.
      // A message that arrived without rows has, by definition, just arrived.
      unreadByMe: !mine && (hasRows ? !!own && !own.readAt : true),
      attachments: m.attachments || [],
      // My own device's id for a message I sent (send idempotency): ties the
      // stored copy to the outbox entry that sent it, whatever answer was lost.
      clientId: mine ? (m.clientMessageId || null) : null,
      // Provenance of a forwarded message ({messageId, senderName, sentAt, ...}).
      forwardedFrom: m.forwardedFrom || null,
      // Per-recipient delivery state (group threads: "Seen by N · Acked by M").
      deliveries: dl,
    };
  }
  // Unread = messages from others that my delivery row says I have not read
  // and that this session has not just marked read (readPosted).
  function unreadOf(msgs) {
    return countWhere(msgs, function (m) { return !m.me && !m.local && m.id != null && m.unreadByMe && !readPosted[m.id]; });
  }
  // A conversation's unread = my unread messages OLDER than its loaded window
  // (counted by the server) + the unread ones inside the window.
  function unreadFor(c, msgs) { return ((c && c.unreadEarlier) || 0) + unreadOf(msgs); }
  function byTime(x, y) { return (x.at - y.at) || ((x.id || 0) - (y.id || 0)); }
  function serverMsgs(c) { return ((c && c.messages) || []).filter(function (m) { return !m.local; }); }
  function minId(msgs) { var n = null; (msgs || []).forEach(function (m) { if (m.id != null && (n === null || m.id < n)) n = m.id; }); return n; }
  function maxId(msgs) { var n = null; (msgs || []).forEach(function (m) { if (m.id != null && (n === null || m.id > n)) n = m.id; }); return n; }
  // Kit conversation from a server conversation row and its loaded window.
  //   serverUnread  the server's unread count for me (sets unreadEarlier);
  //                 omitted → keep the previous unreadEarlier.
  //   flags         { loaded, hasEarlier } — omitted → keep the previous ones.
  function convoView(c, msgs, prev, serverUnread, flags) {
    var others = (c.participantIds || []).filter(function (id) { return id !== meId; });
    var dirOther = others.length ? dirByUserId(others[0]) : null;
    var nm = c.name || (others.length === 1 ? (nameForUserId(others[0]) || "Conversation") : "Group conversation");
    var list = (msgs || []).slice().sort(byTime);
    var f = flags || {};
    var unreadEarlier = typeof serverUnread === "number" ? Math.max(0, serverUnread - unreadOf(list)) : ((prev && prev.unreadEarlier) || 0);
    return {
      id: c.id,
      name: nm,
      role: c.type === "emergency" ? "Code · all providers" : (c.type === "group" ? ("Group · " + (c.participantIds || []).length + " members") : ((dirOther && dirOther.specialty) || "Provider")),
      initials: initials(nm),
      // The 1:1 partner, whose LIVE presence (a realtime socket, never their
      // shift) Messaging reads from s.presence (A.CON comms-account #13).
      otherUserId: (c.type === "direct" && others.length === 1) ? others[0] : null,
      tint: c.type === "emergency" ? "slate" : (c.type === "group" ? "blue" : "emerald"),
      unread: unreadEarlier + unreadOf(list),
      unreadEarlier: unreadEarlier,
      // The server's count of STATs from others I have not acknowledged
      // (GET /api/messaging/conversations). Used for a thread that has not
      // been opened; an opened thread is judged from its own messages.
      statAwaiting: typeof c.statAwaiting === "number" ? c.statAwaiting : ((prev && prev.statAwaiting) || 0),
      // The STATs I still owe an acknowledgement here: [{messageId, senderId,
      // senderName, at}] — ids and a staff name, never content. Drives the
      // app-wide STAT banner for threads this device has not opened.
      statPending: Array.isArray(c.statPending) ? c.statPending : ((prev && prev.statPending) || []),
      createdByUserId: c.createdByUserId != null ? c.createdByUserId : null,
      // The thread itself is read only when it is opened (A.CON-SHO-65):
      // until then `messages` holds the list's newest message (the preview).
      loaded: f.loaded != null ? !!f.loaded : !!(prev && prev.loaded),
      hasEarlier: f.hasEarlier != null ? !!f.hasEarlier : !!(prev && prev.hasEarlier),
      loadingEarlier: false,
      group: c.type === "group",
      broadcast: c.type === "emergency",
      patientId: c.patientId != null ? c.patientId : null,
      typing: prev ? !!prev.typing : false,
      participantIds: c.participantIds || [],
      // Done (messaging.done): the server's per-user state, through its newest
      // message at the time — DT.convoDone() re-opens on anything newer.
      doneAt: doneFieldsOf(c, prev).doneAt,
      doneThrough: doneFieldsOf(c, prev).doneThrough,
      messages: mergeOutbox(c.id, list),
    };
  }
  // A server row / sync summary / frame that carries Done fields sets them;
  // anything else keeps what this device knew.
  function doneFieldsOf(x, prev) {
    if (x && Object.prototype.hasOwnProperty.call(x, "done")) {
      return x.done ? { doneAt: x.doneAt || null, doneThrough: x.doneThroughMessageId != null ? x.doneThroughMessageId : null } : { doneAt: null, doneThrough: null };
    }
    return { doneAt: (prev && prev.doneAt) || null, doneThrough: prev && prev.doneThrough != null ? prev.doneThrough : null };
  }

  // ---- live message state (A.CON-SHO-65) ----------------------------------
  // What reads a thread (each read is a PHI-access audit row on the server):
  //   - sign-in / restore: the conversation LIST only (one row) — every
  //     thread shows its newest message and the server's unread count;
  //   - opening a thread: its newest page (enough to cover what is unread),
  //     then "Load earlier" one page at a time;
  //   - an incomplete frame / an ack this device cannot place, for a thread
  //     that is OPEN (loaded) only: that one page again, debounced.
  // Realtime frames are applied to the store as they arrive. A socket that
  // comes back asks GET /api/messaging/sync once — new messages since the
  // newest id held here, receipts and recalls since the last cursor — and
  // applies the answer; when nothing changed it carries no message content
  // and the server writes no PHI-access row.
  //   liveSeq   stamps messages applied from a frame / sync / send response, so
  //             a page fetch that started before they arrived cannot drop them;
  //   recalled  ids recalled this session, so a stale snapshot cannot revive one.
  var PAGE = 50, PAGE_MAX = 200, SYNC_ROUNDS_MAX = 10;
  var liveSeq = 0;
  var recalled = {};
  var convosLiveEpoch = -1; // authEpoch whose conversations came from the server
  var syncCursor = null, syncEpoch = -1;
  function keepLive(prevMsgs, fetched, sinceSeq) {
    var have = {};
    fetched.forEach(function (m) { have[m.id] = true; });
    var extra = (prevMsgs || []).filter(function (m) { return !m.local && m.id != null && (m.liveSeq || 0) > sinceSeq && !have[m.id] && !recalled[m.id]; });
    return fetched.filter(function (m) { return !recalled[m.id]; }).concat(extra).sort(byTime);
  }
  function threadPath(id) { return "/api/messaging/conversations/" + id + "/messages"; }
  function findConvo(id) { return (DT.getState().conversations || []).find(function (c) { return c.id === id; }) || null; }
  // Newest message id this device holds: every window ends at its thread's
  // newest message, and ids are issued in creation order, so nothing at or
  // below it can be missing from a window's range.
  function maxSeenId() {
    var n = 0;
    (DT.getState().conversations || []).forEach(function (c) { var x = maxId(serverMsgs(c)); if (typeof x === "number" && x > n) n = x; });
    return n;
  }

  // The conversation list: at sign-in / restore, and when a conversation this
  // device does not know appears. Merges into what is loaded; a newer list
  // supersedes an older one.
  var listGen = 0;
  function hydrateConversations() {
    var gen = ++listGen, since = liveSeq, epoch = authEpoch;
    return get("/api/messaging/conversations").then(function (convos) {
      if (gen !== listGen || epoch !== authEpoch) return;
      convosLiveEpoch = epoch; // before the set, so its listeners see live data
      DT.set(function (s) {
        var prevById = {};
        (s.conversations || []).forEach(function (c) { prevById[c.id] = c; });
        s.conversations = (convos || []).map(function (c) {
          var prev = prevById[c.id];
          var preview = c.lastMessage && !recalled[c.lastMessage.id] ? [mapMessage(c.lastMessage)] : [];
          if (!prev) return convoView(c, preview, null, c.unreadCount || 0, { loaded: false, hasEarlier: false });
          var win = serverMsgs(prev);
          var top = maxId(win);
          if (preview.length && !win.some(function (m) { return m.id === preview[0].id; }) && (top === null || preview[0].id > top)) {
            // Newer than what this window holds: show it, and re-read the
            // thread's newest page when it is (next) on screen.
            return convoView(c, keepLive(win, win.concat(preview), since), prev, c.unreadCount || 0, { loaded: false });
          }
          return convoView(c, win, prev, c.unreadCount || 0);
        });
        return s;
      });
    }).catch(function () { /* keep whatever's there on failure */ }).then(function () {
      // First list of this sign-in: take the sync cursor (and anything sent
      // between this list and the socket coming up).
      if (epoch === authEpoch && convosLiveEpoch === epoch && (syncEpoch !== epoch || !syncCursor)) runSync();
    });
  }

  // Newest page of ONE thread — when it is opened, or to refresh an open one.
  var pageInflight = {};
  function fetchLatestPage(convoId) {
    var c0 = findConvo(convoId);
    if (!c0) return Promise.resolve();
    if (pageInflight[convoId]) return pageInflight[convoId];
    var since = liveSeq, epoch = authEpoch, meta = {};
    // Enough to show everything unread (plus context), at least a page, and
    // at least what an open thread already shows.
    var want = Math.min(PAGE_MAX, Math.max(PAGE, (c0.unread || 0) + 10, c0.loaded ? serverMsgs(c0).length : 0));
    var p = api("GET", threadPath(convoId) + "?limit=" + want, null, meta).then(function (rows) {
      if (epoch !== authEpoch) return;
      var fetched = (rows || []).map(mapMessage);
      DT.set(function (s) {
        s.conversations = (s.conversations || []).map(function (x) {
          if (x.id !== convoId) return x;
          var prevWin = serverMsgs(x);
          var merged = keepLive(prevWin, fetched, since);
          var hasEarlier = !!meta.hasMore;
          // Older pages already loaded here stay when the new page overlaps
          // what was shown (the window remains one contiguous run).
          var oldest = minId(fetched);
          if (x.loaded && oldest !== null && hasEarlier) {
            var inPage = {};
            fetched.forEach(function (m) { inPage[m.id] = true; });
            var older = prevWin.filter(function (m) { return m.id != null && m.id < oldest && !recalled[m.id]; });
            if (older.length && prevWin.some(function (m) { return inPage[m.id]; })) {
              merged = older.concat(merged).sort(byTime);
              hasEarlier = !!x.hasEarlier;
            }
          }
          // Unread messages that were "earlier" and are now in the window.
          var low = minId(prevWin);
          var had = {};
          prevWin.forEach(function (m) { had[m.id] = true; });
          var surfaced = merged.filter(function (m) { return m.id != null && !had[m.id] && (low === null || m.id < low); });
          var ue = hasEarlier ? Math.max(0, (x.unreadEarlier || 0) - unreadOf(surfaced)) : 0;
          return Object.assign({}, x, { messages: mergeOutbox(x.id, merged), loaded: true, hasEarlier: hasEarlier, unreadEarlier: ue, unread: ue + unreadOf(merged) });
        });
        return s;
      });
    }).catch(function (e) {
      if (e && (e.status === 403 || e.status === 404)) syncConversationList();
    }).then(function () { delete pageInflight[convoId]; });
    pageInflight[convoId] = p;
    return p;
  }
  // "Load earlier": the page before the oldest message shown.
  DT.actions.loadEarlier = function (convoId) {
    var c = findConvo(convoId);
    if (!c || !c.loaded || !c.hasEarlier || c.loadingEarlier) return Promise.resolve(false);
    var oldest = minId(serverMsgs(c));
    if (oldest === null) return Promise.resolve(false);
    var epoch = authEpoch, meta = {};
    var flag = function (on) {
      DT.set(function (s) { s.conversations = (s.conversations || []).map(function (x) { return x.id === convoId ? Object.assign({}, x, { loadingEarlier: on }) : x; }); return s; });
    };
    flag(true);
    return api("GET", threadPath(convoId) + "?limit=" + PAGE + "&before=" + oldest, null, meta).then(function (rows) {
      if (epoch !== authEpoch) return false;
      var page = (rows || []).map(mapMessage).filter(function (m) { return !recalled[m.id]; });
      DT.set(function (s) {
        s.conversations = (s.conversations || []).map(function (x) {
          if (x.id !== convoId) return x;
          var win = serverMsgs(x);
          var have = {};
          win.forEach(function (m) { have[m.id] = true; });
          var add = page.filter(function (m) { return !have[m.id]; });
          var merged = add.concat(win).sort(byTime);
          var ue = meta.hasMore ? Math.max(0, (x.unreadEarlier || 0) - unreadOf(add)) : 0;
          return Object.assign({}, x, { messages: mergeOutbox(x.id, merged), hasEarlier: !!meta.hasMore, loadingEarlier: false, unreadEarlier: ue, unread: ue + unreadOf(merged) });
        });
        return s;
      });
      return true;
    }, function () {
      if (epoch === authEpoch) flag(false);
      return false;
    });
  };

  // Reconnect resync (GET /api/messaging/sync). One request per established
  // socket — repeated only while the server says there is more.
  var syncInflight = null, syncAgain = false;
  function runSync() {
    if (convosLiveEpoch !== authEpoch) return Promise.resolve();
    if (syncInflight) { syncAgain = true; return syncInflight; }
    var epoch = authEpoch;
    if (syncEpoch !== epoch) { syncEpoch = epoch; syncCursor = null; }
    function round(n) {
      var q = "?after=" + maxSeenId() + (syncCursor ? "&since=" + encodeURIComponent(syncCursor) : "");
      return get("/api/messaging/sync" + q).then(function (r) {
        if (epoch !== authEpoch || !r) return;
        if (r.cursor) syncCursor = r.cursor;
        applySync(r);
        if (r.more && n + 1 < SYNC_ROUNDS_MAX) return round(n + 1);
      });
    }
    syncInflight = round(0).catch(function () {}).then(function () {
      syncInflight = null;
      // Asked again meanwhile (another socket came up, or a new sign-in):
      // run once more — runSync itself checks the current session.
      if (syncAgain) { syncAgain = false; return runSync(); }
    });
    return syncInflight;
  }
  // One recipient's delivery row, as the server now has it, on a message.
  function withDeliveryRow(m, row) {
    var hit = false;
    var dl = (m.deliveries || []).map(function (d) {
      if (d.userId !== row.userId) return d;
      hit = true;
      return Object.assign({}, d, row);
    });
    if (!hit) dl = dl.concat([row]);
    var receipt = m.me ? receiptFor(dl) : null;
    var mineRow = null;
    dl.forEach(function (d) { if (d.userId === meId) mineRow = d; });
    return Object.assign({}, m, {
      deliveries: dl,
      readCount: countWhere(dl, function (d) { return !!d.readAt; }),
      ackCount: countWhere(dl, function (d) { return !!d.acknowledgedAt; }),
      receipt: receipt, read: receipt === "read",
      ackedByMe: m.ackedByMe || !!(mineRow && mineRow.acknowledgedAt),
      unreadByMe: !m.me && !!mineRow && !mineRow.readAt,
    });
  }
  function applySync(r) {
    var known = {};
    (DT.getState().conversations || []).forEach(function (c) { known[c.id] = true; });
    var summary = null;
    var unknown = false;
    if (Array.isArray(r.conversations)) {
      summary = {};
      r.conversations.forEach(function (x) { summary[x.id] = x; if (!known[x.id]) unknown = true; });
    }
    var fresh = {};
    (r.messages || []).forEach(function (raw) {
      if (!raw || raw.id == null || recalled[raw.id]) return;
      if (!known[raw.conversationId]) { unknown = true; return; }
      var m = mapMessage(raw);
      m.liveSeq = ++liveSeq;
      (fresh[raw.conversationId] = fresh[raw.conversationId] || []).push(m);
    });
    var receipts = {};
    (r.receipts || []).forEach(function (d) { if (d && d.messageId != null) (receipts[d.conversationId] = receipts[d.conversationId] || []).push(d); });
    var gone = {};
    (r.recalled || []).forEach(function (x) { if (x && x.messageId != null) { recalled[x.messageId] = true; gone[x.messageId] = true; } });
    var stale = r.complete === false;
    var changed = unknown || stale || Object.keys(fresh).length || Object.keys(receipts).length || Object.keys(gone).length;
    if (!changed && summary) {
      // Nothing new: only a drifted unread count (read on another device)
      // or a thread I left would change anything.
      (DT.getState().conversations || []).forEach(function (c) {
        var sum = summary[c.id];
        if (!sum || Math.max(0, (sum.unreadCount || 0) - unreadOf(serverMsgs(c))) !== (c.unreadEarlier || 0)) changed = true;
        else if (doneFieldsOf(sum, c).doneAt !== (c.doneAt || null)) changed = true; // marked / un-marked Done elsewhere
      });
    }
    if (changed) {
      DT.set(function (s) {
        s.conversations = (s.conversations || []).filter(function (c) { return !summary || !!summary[c.id]; }).map(function (c) {
          var win = serverMsgs(c);
          var add = fresh[c.id] || [];
          var rc = receipts[c.id] || [];
          if (add.length) {
            var byId = {};
            add.forEach(function (m) { byId[m.id] = m; });
            win = win.map(function (m) { var n = byId[m.id]; if (n) { delete byId[m.id]; return n; } return m; })
              .concat(add.filter(function (m) { return byId[m.id]; }));
          }
          if (rc.length) {
            win = win.map(function (m) {
              var mine = rc.filter(function (d) { return d.messageId === m.id; });
              return mine.reduce(function (acc, d) {
                return withDeliveryRow(acc, { userId: d.userId, displayName: d.displayName, deliveredAt: d.deliveredAt, readAt: d.readAt, acknowledgedAt: d.acknowledgedAt, status: d.status, realertedAt: d.realertedAt || null, escalatedAt: d.escalatedAt || null });
              }, m);
            });
          }
          win = win.filter(function (m) { return !gone[m.id]; }).sort(byTime);
          var sum = summary && summary[c.id];
          var ue = sum ? Math.max(0, (sum.unreadCount || 0) - unreadOf(win)) : (c.unreadEarlier || 0);
          var df = doneFieldsOf(sum, c);
          return Object.assign({}, c, { messages: mergeOutbox(c.id, win), unreadEarlier: ue, unread: ue + unreadOf(win), loaded: stale ? false : c.loaded, doneAt: df.doneAt, doneThrough: df.doneThrough });
        });
        return s;
      });
    }
    if (unknown) syncConversationList();
    if (stale) { var open = DT.getState().__activeConvo; if (open != null) fetchLatestPage(open); }
  }
  // A conversation this device does not know yet (a new thread, or I was added
  // to one): one list request. Debounced so a burst is one call.
  var listSyncTimer = null;
  function syncConversationList() {
    if (listSyncTimer) return;
    listSyncTimer = setTimeout(function () { listSyncTimer = null; hydrateConversations(); }, 250);
  }
  // Re-read the newest page of an OPEN (loaded) thread: an incomplete frame,
  // an ack/read this device cannot place, a send while the socket is down.
  // A thread that was never opened is not read — it is read when opened.
  // Debounced per conversation (~250 ms).
  var threadTimers = {};
  function refreshThread(convoId) {
    if (convoId == null) return;
    clearTimeout(threadTimers[convoId]);
    threadTimers[convoId] = setTimeout(function () {
      delete threadTimers[convoId];
      var c = findConvo(convoId);
      if (!c) { syncConversationList(); return; }
      if (c.loaded) fetchLatestPage(convoId);
    }, 250);
  }
  // Make sure a conversation is in state (after creating / forwarding into
  // one); resolves once it is.
  function ensureConversation(convoId) {
    if (findConvo(convoId)) return Promise.resolve();
    return hydrateConversations();
  }
  function wsLive() { return !!(ws && ws.readyState === 1); }

  // MESSAGE_RECEIVED: the frame carries the message decorated like the thread
  // view — apply it directly. Unknown thread → list sync; a frame without
  // attachments/delivery rows → re-read that thread if it is open.
  function applyIncoming(raw) {
    if (!raw || raw.id == null || raw.conversationId == null || recalled[raw.id]) return;
    var convoId = raw.conversationId;
    if (!findConvo(convoId)) { syncConversationList(); return; }
    var complete = Array.isArray(raw.attachments) && Array.isArray(raw.deliveries);
    var m = mapMessage(raw);
    m.liveSeq = ++liveSeq;
    // This device HAS the message now: tell the server, so the sender's
    // "Sent" becomes "Delivered" because it is true (ids only).
    if (!m.me) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "messages_delivered", messageIds: [raw.id] })); } catch (e) {} }
    var statOwed = !m.me && m.priority === "stat" && !m.ackedByMe
      ? { messageId: m.id, senderId: m.senderId, senderName: m.senderName || nameForUserId(m.senderId) || "", at: new Date(m.at).toISOString() } : null;
    var wasDone = !!(DT.convoDone && DT.convoDone(findConvo(convoId)));
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (c.id !== convoId) return c;
        var list = serverMsgs(c);
        var idx = -1;
        list.forEach(function (x, i) { if (x.id === m.id) idx = i; });
        if (idx >= 0) {
          var cur = list[idx];
          // Never trade a richer copy (e.g. the send response's attachments)
          // for a thinner frame.
          var merged = complete ? Object.assign({}, cur, m) : Object.assign({}, m, { attachments: cur.attachments && cur.attachments.length ? cur.attachments : m.attachments, deliveries: cur.deliveries, receipt: cur.receipt, read: cur.read, unreadByMe: cur.unreadByMe, ackCount: cur.ackCount, readCount: cur.readCount });
          list = list.slice(); list[idx] = merged;
        } else {
          list = list.concat([m]);
        }
        list.sort(byTime);
        var pend = c.statPending || [];
        if (statOwed && !pend.some(function (p) { return p.messageId === statOwed.messageId; })) pend = pend.concat([statOwed]);
        return Object.assign({}, c, { messages: mergeOutbox(c.id, list), unread: unreadFor(c, list), statPending: pend });
      });
      return s;
    });
    if (!complete) refreshThread(convoId);
    // A Done thread was served with unreadCount 0; now that this message
    // re-opened it, re-read the list so unread messages older than the
    // loaded window count again (debounced, one request).
    if (wasDone && DT.convoDone && !DT.convoDone(findConvo(convoId))) syncConversationList();
  }
  // Patch one recipient's delivery row; returns false when no row matched (the
  // caller then re-reads that thread if it is open).
  function patchDelivery(convoId, messageIds, userId, patchRow) {
    var found = false;
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (convoId != null && c.id !== convoId) return c;
        var touched = false;
        var msgs = (c.messages || []).map(function (m) {
          if (m.id == null || messageIds.indexOf(m.id) < 0) return m;
          var row = null;
          (m.deliveries || []).forEach(function (d) { if (d.userId === userId) row = d; });
          if (!row) return m;
          touched = true; found = true;
          return withDeliveryRow(m, patchRow(row));
        });
        if (!touched) return c;
        return Object.assign({}, c, { messages: msgs, unread: unreadFor(c, msgs) });
      });
      return s;
    });
    return found;
  }
  // MESSAGE_ACK {messageId, conversationId, userId}: that recipient acknowledged
  // (which also marks it read). Only the ack route sends it — the STAT sweep's
  // escalation has its own frame (STAT_ESCALATED), so this never stamps a
  // covering provider "acknowledged" when nobody acked (A.CON-MIN-18).
  // An acknowledged STAT is no longer owed: drop it from the banner's list.
  function dropStatPending(convoId, messageId) {
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (convoId != null && c.id !== convoId) return c;
        var pend = c.statPending || [];
        if (!pend.some(function (p) { return p.messageId === messageId; })) return c;
        return Object.assign({}, c, { statPending: pend.filter(function (p) { return p.messageId !== messageId; }), statAwaiting: Math.max(0, (c.statAwaiting || 0) - 1) });
      });
      return s;
    });
  }
  // MESSAGE_DELIVERED {conversationId, messageIds, userId, deliveredAt}: one of
  // that recipient's devices received my message — "Sent" becomes "Delivered".
  function applyDelivered(ev) {
    var at = ev.deliveredAt || new Date().toISOString();
    patchDelivery(ev.conversationId, ev.messageIds, ev.userId, function (d) {
      return d.deliveredAt ? d : Object.assign({}, d, { deliveredAt: at, status: d.acknowledgedAt ? "acknowledged" : d.readAt ? "read" : "delivered" });
    });
  }
  function applyAck(ev) {
    // Acknowledged on another of my devices: the banner here lets go too.
    if (ev.userId === meId) dropStatPending(ev.conversationId, ev.messageId);
    var at = new Date().toISOString();
    var ok = patchDelivery(ev.conversationId, [ev.messageId], ev.userId, function (d) {
      return d.acknowledgedAt ? d : Object.assign({}, d, { acknowledgedAt: at, readAt: d.readAt || at, status: "acknowledged" });
    });
    if (!ok) refreshThread(ev.conversationId);
  }
  // MESSAGE_READ {conversationId, messageIds, userId, readAt}: their receipt
  // rows flip so my receipt turns "Read" and a group's "Seen by" moves live.
  function applyRead(ev) {
    // I read these on ANOTHER device or tab: they are read here too — the
    // unread badge, the tab title and the app-icon count clear without a
    // reload (the list is re-counted by the server for threads not loaded here).
    if (ev.userId === meId) {
      // The ones THIS device marked read itself need nothing (and no request).
      var fresh = ev.messageIds.filter(function (mid) { return !readPosted[mid]; });
      if (!fresh.length) return;
      fresh.forEach(function (mid) { readPosted[mid] = true; });
      patchDelivery(ev.conversationId, fresh, meId, function (d) {
        return d.readAt ? d : Object.assign({}, d, { readAt: ev.readAt || new Date().toISOString() });
      });
      recountUnread(ev.conversationId);
      // Messages this device does not hold (the thread is not loaded here)
      // were counted by the server: ask it for the new count, once.
      var mine = findConvo(ev.conversationId);
      var held = mine ? fresh.filter(function (mid) { return (mine.messages || []).some(function (m) { return m.id === mid; }); }).length : 0;
      if (!mine || held < fresh.length || mine.unreadEarlier) syncConversationList();
      return;
    }
    var readAt = ev.readAt || new Date().toISOString();
    var ok = patchDelivery(ev.conversationId, ev.messageIds, ev.userId, function (d) {
      return d.readAt ? d : Object.assign({}, d, { readAt: readAt, status: d.acknowledgedAt ? "acknowledged" : "read" });
    });
    if (!ok) refreshThread(ev.conversationId);
  }
  // STAT_REALERT {messageId, conversationId, userId}: the sweep re-alerted that
  // recipient (the sender's countdown moves on; A.CON-MIN-18). Nothing to fetch
  // when the message is not loaded here.
  function applyRealert(ev) {
    var uid = ev.userId != null ? ev.userId : meId;
    var at = ev.at || new Date().toISOString();
    patchDelivery(ev.conversationId, [ev.messageId], uid, function (d) {
      return d.realertedAt ? d : Object.assign({}, d, { realertedAt: at });
    });
  }
  // STAT_ESCALATED: the sweep's escalation step ran for one recipient's row —
  // whether or not anyone was covering — so the sender's and that recipient's
  // countdowns read "Escalated" now, not after a reload (A.CON-MIN-18). It only
  // stamps escalatedAt: it is never an acknowledgement, for anyone.
  //   to the sender / the recipient: {messageId, conversationId, userId,
  //     escalatedAt, coveringUserId, coveringRowAdded}
  //   to the covering provider: {messageId, conversationId (where THEY open
  //     it), originalMessageId, originalConversationId, forUserId, escalatedAt}
  function applyEscalated(ev) {
    var mid = ev.originalMessageId != null ? ev.originalMessageId : ev.messageId;
    var cid = ev.originalConversationId != null ? ev.originalConversationId : ev.conversationId;
    var uid = ev.forUserId != null ? ev.forUserId : (ev.userId != null ? ev.userId : meId);
    if (mid == null) return;
    var at = ev.escalatedAt || new Date().toISOString();
    // `escalatedTo` (sender / recipient frames): who was handed the message,
    // or null — NOBODY (no covering provider). The covering provider's own
    // frame names nobody and leaves it untouched.
    var hasOutcome = Object.prototype.hasOwnProperty.call(ev, "escalatedTo");
    var ok = patchDelivery(cid, [mid], uid, function (d) {
      if (d.escalatedAt && !hasOutcome) return d;
      var next = Object.assign({}, d, { escalatedAt: d.escalatedAt || at });
      if (hasOutcome) { next.escalatedTo = ev.escalatedTo || null; next.escalationOutcome = ev.escalatedTo ? "escalated" : "no_covering"; }
      return next;
    });
    // The sweep added the covering provider's row to the original message (a
    // member who had none), or the message is here without that row: an OPEN
    // thread re-reads once. A thread or message this device does not hold
    // (e.g. the covering provider is not a member of the original) costs
    // nothing — it is read with the escalation already on it when opened.
    var c = findConvo(cid);
    var held = !!c && (c.messages || []).some(function (m) { return m.id === mid; });
    if (held && (ev.coveringRowAdded || !ok)) refreshThread(cid);
  }
  // MESSAGE_RECALLED (A.CON-SHO-25): drop it from the thread at once — even
  // while it is open on screen — and recount unread from what remains.
  function applyRecall(ev) {
    recalled[ev.messageId] = true;
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (ev.conversationId != null && c.id !== ev.conversationId) return c;
        var msgs = (c.messages || []).filter(function (m) { return m.id !== ev.messageId; });
        if (msgs.length === (c.messages || []).length) return c;
        return Object.assign({}, c, { messages: msgs, unread: unreadFor(c, msgs) });
      });
      return s;
    });
  }

  // ---- outbox: messages this device is sending or failed to send ----------
  // A send is never shown as delivered before the server says so: the bubble
  // reads "Sending…" until POST /send answers, and a refused or offline send
  // stays in the thread as "Not sent" with its text, priority and attachments
  // kept for Retry / Edit (A.CON-SHO-26, A.CON-SHO-40). Held in memory only —
  // message text is PHI and never touches localStorage — and dropped on sign-out.
  var outbox = [];
  var outboxSeq = 0;
  function outboxView(o) {
    return {
      id: null, localId: o.localId, local: true, me: true, text: o.text, at: o.at,
      receipt: o.status, read: false, failReason: o.reason || null,
      priority: o.priority, ackCount: 0, readCount: 0, ackedByMe: false,
      attachments: o.attachments, forwardedFrom: null, deliveries: [],
    };
  }
  // Server messages first, then this conversation's unsent ones, by time. A
  // "sending" entry whose server copy has already arrived (the WS fan-out can
  // beat the POST response) is not shown twice.
  function mergeOutbox(convoId, serverMsgs) {
    var mine = outbox.filter(function (o) { return o.convoId === convoId && o.owner === meId; });
    if (!mine.length) return serverMsgs;
    // The server stored it (its copy carries this entry's client id), even if
    // the answer to the POST was lost: it is sent — never also "Not sent".
    var landed = mine.filter(function (o) {
      return o.clientId && serverMsgs.some(function (m) { return m.me && m.clientId === o.clientId; });
    });
    if (landed.length) {
      outbox = outbox.filter(function (o) { return landed.indexOf(o) < 0; });
      mine = mine.filter(function (o) { return landed.indexOf(o) < 0; });
      if (!mine.length) return serverMsgs;
    }
    var claimed = {};
    var extra = mine.filter(function (o) {
      if (o.status !== "sending") return true;
      var twin = serverMsgs.find(function (m) {
        return m.me && !claimed[m.id] && m.text === o.text && m.priority === o.priority && m.at >= o.at - 60000;
      });
      if (twin) { claimed[twin.id] = true; return false; }
      return true;
    }).map(outboxView);
    return serverMsgs.concat(extra).sort(function (x, y) { return x.at - y.at; });
  }
  function refreshOutbox(convoId) {
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (c.id !== convoId) return c;
        var server = (c.messages || []).filter(function (m) { return !m.local; });
        return Object.assign({}, c, { messages: mergeOutbox(c.id, server) });
      });
      return s;
    });
  }
  // Why a send failed, in words a clinician can act on.
  function sendFailure(e, o) {
    var code = String((e && e.message) || "");
    var offline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (offline || isNetworkError(e)) return { code: "offline", text: "No connection — not sent." };
    if (/module_disabled/.test(code) && o.priority !== "routine") return { code: "priority_disabled", text: "Not sent — " + (o.priority === "stat" ? "STAT" : "urgent") + " messaging is switched off for your organization." };
    if (/module_disabled/.test(code)) return { code: "module_disabled", text: "Not sent — this feature is switched off for your organization." };
    if (e && e.status === 401) return { code: "session", text: "Not sent — your session expired." };
    if (/recipient_deactivated/.test(code)) return { code: "recipient_deactivated", text: "Not sent — this person's account is deactivated, so nobody would read it." };
    if (/empty_message/.test(code)) return { code: "empty", text: "Not sent — the message has no visible text." };
    if (e && (e.status === 403 || e.status === 404)) return { code: "no_access", text: "Not sent — you can no longer post in this conversation." };
    if (e && e.status === 429) return { code: "rate_limited", text: "Not sent — too many requests; try again in a moment." };
    return { code: "server", text: "Not sent — the server couldn't accept it." };
  }
  function postOutbox(o) {
    o.status = "sending"; o.reason = null; o.at = o.at || Date.now();
    refreshOutbox(o.convoId);
    // The same client id on every attempt: a Retry after a lost answer is
    // answered with the stored copy, never stored (and alerted) twice.
    var body = { conversationId: Number(o.convoId), content: o.text, priority: o.priority, clientMessageId: o.clientId };
    var ids = o.attachments.map(function (a) { return a.id; }).filter(function (n) { return n != null; });
    if (ids.length) body.attachmentIds = ids;
    return api("POST", "/api/messaging/send", body).then(function (res) {
      outbox = outbox.filter(function (x) { return x !== o; });
      // Swap the local bubble for the stored message right away ("sent"). The
      // server's delivery rows ("delivered") arrive in my own MESSAGE_RECEIVED
      // frame — which may already have landed, in which case that richer copy
      // stays. Without a live socket, re-read just this thread.
      DT.set(function (s) {
        s.conversations = (s.conversations || []).map(function (c) {
          if (c.id !== o.convoId) return c;
          var server = serverMsgs(c);
          var have = res && res.id != null && server.some(function (m) { return m.id === res.id; });
          if (res && res.id != null && !have && !recalled[res.id]) {
            var mine = Object.assign(mapMessage(res), { attachments: o.attachments });
            mine.liveSeq = ++liveSeq;
            server = server.concat([mine]).sort(byTime);
          }
          return Object.assign({}, c, { messages: mergeOutbox(c.id, server) });
        });
        return s;
      });
      if (!wsLive()) refreshThread(o.convoId);
      // Sent, but some members of this group can no longer read it.
      if (res && Array.isArray(res.deactivatedRecipients) && res.deactivatedRecipients.length) {
        var gone = res.deactivatedRecipients.map(function (uid) { return nameForUserId(uid) || "A member"; });
        DT.set(function (s) { s.__toast = { tone: "pending", title: "Not everyone will see this", msg: gone.join(", ") + (gone.length === 1 ? " has a deactivated account" : " have deactivated accounts") + " and will not receive it." }; return s; });
      }
      return { ok: true, message: res };
    }).catch(function (e) {
      // Already shown as sent: its stored copy arrived (live frame) meanwhile.
      if (outbox.indexOf(o) < 0) return { ok: true, landed: true };
      o.status = "failed"; o.reason = sendFailure(e, o);
      if (moduleRefused(e)) refreshModulesAfterRefusal(); // stale priority chips go away
      refreshOutbox(o.convoId);
      // The connection dropped: the server may have stored it before the answer
      // was lost. Re-read this thread once; if its copy is there, the "Not
      // sent" bubble goes away (mergeOutbox) and Retry is never needed.
      if (o.reason.code === "offline") refreshThread(o.convoId);
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Message not sent", msg: o.reason.text.replace(/^Not sent — /, "") }; return s; });
      return { ok: false, reason: o.reason };
    });
  }
  // A per-message id this device makes up (random; never derived from the
  // text). The server keeps one message per (sender, id).
  function newClientMessageId() {
    try { if (window.crypto && typeof window.crypto.randomUUID === "function") return "c-" + window.crypto.randomUUID(); } catch (e) { /* fall through */ }
    var hex = "";
    try {
      var b = new Uint8Array(16); window.crypto.getRandomValues(b);
      for (var i = 0; i < b.length; i++) hex += (b[i] < 16 ? "0" : "") + b[i].toString(16);
    } catch (e) { hex = Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2); }
    return "c-" + hex.slice(0, 40);
  }
  // A message on this page that the server has not stored yet (sending, or
  // "Not sent"): kept only in memory, so a reload would lose it (finding 64).
  DT.hasUnsentMessages = function () { return outbox.some(function (o) { return o.owner === meId; }); };
  function findOutbox(localId) { return outbox.find(function (o) { return o.localId === localId; }) || null; }
  // Retry a failed message as-is, or (when only its priority was refused) as routine.
  DT.actions.retryMessage = function (localId, opts) {
    var o = findOutbox(localId);
    if (!o || o.status === "sending") return Promise.resolve({ ok: false });
    if (opts && opts.asRoutine) o.priority = "routine";
    o.at = Date.now();
    return postOutbox(o);
  };
  // Take a failed message back into the composer (Edit): returns its draft and
  // removes the "Not sent" bubble.
  DT.actions.takeFailedMessage = function (localId) {
    var o = findOutbox(localId);
    if (!o || o.status !== "failed") return null;
    outbox = outbox.filter(function (x) { return x !== o; });
    refreshOutbox(o.convoId);
    return { text: o.text, priority: o.priority, attachments: o.attachments.slice() };
  };
  // Nothing unsent (and no per-session message bookkeeping) outlives the
  // session that wrote it.
  var outboxSession = null;
  if (DT.subscribe) DT.subscribe(function () {
    var sess = DT.getState().session || null;
    if (sess === outboxSession) return;
    outboxSession = sess;
    outbox = []; readPosted = {}; recalled = {}; pageInflight = {};
    syncCursor = null; syncEpoch = -1;
    Object.keys(threadTimers).forEach(function (k) { clearTimeout(threadTimers[k]); delete threadTimers[k]; });
    if (listSyncTimer) { clearTimeout(listSyncTimer); listSyncTimer = null; }
    // An unconsumed "open this thread" request belongs to the previous identity.
    if (DT.getState().__openThread != null) DT.set(function (s) { s.__openThread = null; return s; });
    // …as do the people list, group member lists and the connection flag.
    var st0 = DT.getState();
    if (st0.messagePeople || st0.groupMembers || st0.realtimeDown) DT.set(function (s) { s.messagePeople = null; s.groupMembers = null; s.realtimeDown = false; return s; });
  });

  // ---- live WebSocket ------------------------------------------------------
  // Cookie-authenticated socket at /ws. Message frames are applied directly
  // (applyIncoming / applyAck / applyRead / applyRecall); assignment, board and
  // broadcast events refresh the role's data, so a second device updates live.
  //
  // Connection lifecycle (A.CON-SHO-67):
  //   - "connected" means the server's CONNECTION_ESTABLISHED, not onopen: the
  //     server accepts the upgrade and only then closes an unauthenticated
  //     socket with 1008.
  //   - 1008 "session_revoked" (password changed / reset elsewhere) → the
  //     session is dead: sign-in, via expireSession.
  //   - any other 1008 → ask the server (GET /api/user): 401 → sign-in;
  //     still signed in (the realtime channel, not the session, is refusing —
  //     e.g. a proxy dropping the cookie on upgrade) → back off, never sign a
  //     working session out, and after three refusals stop retrying until the
  //     network/app comes back.
  //   - other closes → exponential backoff with jitter, capped at 30 s, and an
  //     immediate retry on `online` / the app returning to the foreground.
  //   - a re-established socket resyncs what was missed while it was down.
  var typingExpiry = {}; // convoId -> timeout clearing a lost typing_stop
  var announcedOffers = {}; // assignment id -> already alerted (a re-sent frame alerts once)
  // One app-wide answer to "can anything new reach this screen right now?"
  // (findings 61 / 93): the live connection is down, or the device says it is
  // offline. Every screen's banner and every countdown read this.
  DT.connectionDown = function () {
    var st = DT.getState();
    if (!st.session) return false;
    if (st.realtimeDown) return true;
    try { return typeof navigator !== "undefined" && navigator.onLine === false; } catch (e) { return false; }
  };
  try {
    window.addEventListener("offline", function () { if (DT.getState().session && !DT.getState().realtimeDown) DT.set(function (s) { s.realtimeDown = true; return s; }); });
  } catch (e) {}
  var WS_BACKOFF_CAP_MS = 30000;
  var WS_REFUSALS_BEFORE_PAUSE = 3;
  var wsEpoch = -1;            // authEpoch the counters below belong to
  var wsAttempt = 0;           // consecutive closes without an established socket
  var wsRefusals = 0;          // consecutive 1008 closes
  var wsPaused = false;        // refused repeatedly while HTTP says signed in
  var wsEstablishedOnce = false;
  var wsTimer = null;
  function wsWanted() {
    return !!DT.getState().session && !sessionExpiring && !lockActive() && typeof WebSocket !== "undefined" && typeof location !== "undefined";
  }
  function scheduleReconnect() {
    if (wsTimer || wsPaused || !wsWanted()) return;
    var ceiling = Math.min(WS_BACKOFF_CAP_MS, 1000 * Math.pow(2, wsAttempt));
    var delay = Math.round(ceiling / 2 + Math.random() * (ceiling / 2)); // jitter
    wsAttempt++;
    wsTimer = setTimeout(function () { wsTimer = null; if (!ws && wsWanted()) connectWs(); }, delay);
  }
  // The network or the app came back: retry now (and probe again if paused).
  function reconnectNow() {
    // The device went offline for a moment but this socket survived it: the
    // connection is live again, so the app-wide warning goes.
    if (ws && ws.readyState === 1 && DT.getState().realtimeDown) DT.set(function (s) { s.realtimeDown = false; return s; });
    if (ws || !wsWanted()) return;
    if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; }
    wsPaused = false; wsRefusals = 0; wsAttempt = 0;
    connectWs();
  }
  try {
    window.addEventListener("online", reconnectNow);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") reconnectNow(); });
  } catch (e) {}
  // The server refused the socket (1008).
  function onWsRefused(reason, epoch) {
    wsRefusals++;
    if (DEMO_TOKEN) return scheduleReconnect(); // token panes have no sign-in to return to
    if (reason === "session_revoked") return expireSession("revoked");
    // E2 session policy: the close says which rule ended this session.
    if (SIGNED_OUT_BECAUSE[reason]) return expireSession(reason);
    rawApi("GET", "/api/user").then(function () {
      if (epoch !== authEpoch) return;
      if (wsRefusals >= WS_REFUSALS_BEFORE_PAUSE) { wsPaused = true; return; }
      scheduleReconnect();
    }, function (e) {
      if (epoch !== authEpoch) return;
      if (e && e.status === 401 && DT.getState().session) return expireSession();
      scheduleReconnect();
    });
  }
  // GET /api/presence: who in my org holds a live socket now.
  // `live:false` (no realtime hub) → unknown, never "everyone offline".
  function loadPresence(epoch) {
    return get("/api/presence").then(function (p) {
      if (epoch !== authEpoch) return;
      var on = {};
      ((p && p.online) || []).forEach(function (id) { on[id] = true; });
      DT.set(function (s) { s.presence = p && p.live ? { live: true, online: on } : null; return s; });
    }, function () {
      if (epoch === authEpoch) DT.set(function (s) { s.presence = null; return s; });
    });
  }
  function connectWs() {
    try { if (ws) { try { ws.onclose = null; ws.close(); } catch (e) {} ws = null; } } catch (e) {}
    if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; }
    if (wsEpoch !== authEpoch) { wsEpoch = authEpoch; wsAttempt = 0; wsRefusals = 0; wsPaused = false; wsEstablishedOnce = false; }
    if (typeof WebSocket === "undefined" || typeof location === "undefined") return;
    if (lockActive()) return; // a locked session gets no realtime feed (A.CON-SHO-7)
    var epoch = authEpoch;
    try {
      var proto = location.protocol === "https:" ? "wss:" : "ws:";
      var wsUrl = proto + "//" + location.host + "/ws" + (DEMO_TOKEN ? ("?token=" + encodeURIComponent(DEMO_TOKEN)) : "");
      var sock = new WebSocket(wsUrl);
      ws = sock;
      sock.onmessage = function (e) {
        if (epoch !== authEpoch) return;
        // Locked: no event may re-hydrate, resync or fetch anything — those
        // requests would renew the session and pull data into a locked tab.
        if (lockActive()) { dropSocket(); return; }
        var ev; try { ev = JSON.parse(e.data); } catch (_) { return; }
        if (!ev || !ev.type) return;
        if (ev.type === "CONNECTION_ESTABLISHED") {
          wsAttempt = 0; wsRefusals = 0; wsPaused = false;
          if (typeof ev.serverTime === "number") setClockOffset(ev.serverTime, 0);
          if (DT.getState().realtimeDown) DT.set(function (s) { s.realtimeDown = false; return s; });
          // Whatever was sent/read/recalled while no socket was listening is
          // not replayed by the server: ask for it once (A.CON-SHO-65) — one
          // PHI-free request when nothing changed. Before the first list
          // there is nothing to compare against (that list is fresh).
          if (convosLiveEpoch === authEpoch) runSync();
          if (wsEstablishedOnce) { rehydrate(); hydrateBroadcasts(); }
          wsEstablishedOnce = true;
          // Who is online now; the frames below keep it current.
          loadPresence(epoch);
        }
        // Someone in my org opened their first / closed their last realtime
        // socket (server/ws): live presence, not shift status.
        else if (ev.type === "USER_PRESENCE_CHANGED" && ev.userId != null) {
          DT.set(function (s) {
            if (!s.presence) return s;
            var on = Object.assign({}, s.presence.online);
            if (ev.online) on[ev.userId] = true; else delete on[ev.userId];
            s.presence = Object.assign({}, s.presence, { online: on });
            return s;
          });
        }
        else if (ev.type === "MESSAGE_RECEIVED") { applyIncoming(ev.message); alertSoundFor(ev.message); }
        // Done marked / un-marked on another of my devices.
        else if (ev.type === "CONVERSATION_DONE_CHANGED" && ev.conversationId != null) applyDone(ev);
        // A STAT/urgent message was acknowledged — patch that recipient's row.
        else if (ev.type === "MESSAGE_ACK" && ev.messageId != null) applyAck(ev);
        else if (ev.type === "MESSAGE_RECALLED" && ev.messageId != null) applyRecall(ev);
        // The STAT sweep re-alerted a recipient (sent to them and the sender).
        else if (ev.type === "STAT_REALERT" && ev.messageId != null) applyRealert(ev);
        // The sweep escalated a recipient's row (to the sender, that recipient
        // and the covering provider) — never an ack.
        else if (ev.type === "STAT_ESCALATED" && ev.messageId != null) applyEscalated(ev);
        // Someone read messages in a thread I'm in (A.CON-SHO-26).
        else if (ev.type === "MESSAGE_READ" && Array.isArray(ev.messageIds)) applyRead(ev);
        // One of a recipient's devices received my message.
        else if (ev.type === "MESSAGE_DELIVERED" && Array.isArray(ev.messageIds)) applyDelivered(ev);
        // A group was created with me in it, or its members changed (I may
        // have been added or removed): re-read the list.
        else if (ev.type === "CONVERSATION_MEMBERS_CHANGED") { syncConversationList(); if (DT.actions.loadGroupMembers && ev.conversationId != null && findConvo(ev.conversationId)) DT.actions.loadGroupMembers(ev.conversationId); }
        // Real typing indicator: a peer relayed typing_start/stop through the
        // server (see server/ws). Flip the convo's flag, with a 5s safety expiry
        // in case the stop event is lost.
        else if (ev.type === "user_typing" && ev.conversationId != null) {
          var setTypingFlag = function (on) {
            DT.set(function (s) {
              s.conversations = (s.conversations || []).map(function (c) {
                return c.id === ev.conversationId ? Object.assign({}, c, { typing: !!on }) : c;
              });
              return s;
            });
          };
          setTypingFlag(ev.typing);
          clearTimeout(typingExpiry[ev.conversationId]);
          if (ev.typing) typingExpiry[ev.conversationId] = setTimeout(function () { setTypingFlag(false); }, 5000);
        }
        // Server-emitted event names (see server/services + routes): consult and
        // care-team changes also re-hydrate so boards/rosters stay live.
        // A new admission request addressed to ME (the server sends this frame
        // only to the hospitalist(s) it targets): alert on whatever screen is
        // open, like a consult request — a toast, a sound, and the count on
        // the Dashboard item and in the tab title once the list is re-read
        // (findings 0 / 56). Never moves the user off their screen.
        else if (ev.type === "ASSIGNMENT_CREATED") {
          var aid = ev.assignment && ev.assignment.id;
          if (aid == null || !announcedOffers[aid]) {
            if (aid != null) announcedOffers[aid] = true;
            var onDash = DT.getState().ui && DT.getState().ui.nav === "dashboard";
            DT.set(function (s) { s.__toast = { tone: "rejected", title: "New admission request", msg: onDash ? "An ER physician is asking you to admit a patient. Accept or decline it below." : "An ER physician is asking you to admit a patient. Open Dashboard to accept or decline." }; return s; });
            eventSound("urgent");
          }
          rehydrateSoon();
        }
        else if (ev.type === "ASSIGNMENT_UPDATED" || ev.type === "CONSULT_UPDATED" || ev.type === "CARE_TEAM_UPDATED") rehydrateSoon();
        // Something round-robin depends on changed in another session (or
        // this one): every "Next up" surface re-reads the planner
        // (A.CON-SHO-29) — never keeps naming the pre-change provider.
        else if (ev.type === "ROTATION_UPDATED") rehydrateRotationSoon();
        // A feature was switched on or off for this hospital: re-read the
        // module map now, so the menu matches what the server allows.
        else if (ev.type === "MODULES_UPDATED") { if (DT.actions.loadModules) DT.actions.loadModules(); }
        // Another director reset the org's admissions count / renamed or
        // re-timed a shift: re-read the server's (content-free frames).
        else if (ev.type === "ADMISSIONS_UPDATED") { var rl = DT.getState().session; if (rl && rl.role === "director") DT.actions.loadAdmissions(); }
        else if (ev.type === "SHIFTS_UPDATED") DT.actions.loadShifts();
        // A clinician-driven schedule change landed (a swap moved an on-call
        // slot's holder, or a time-off request changed state): the on-call
        // board re-reads, and the Swaps & time off view if it is open.
        else if (ev.type === "SCHEDULE_UPDATED" || ev.type === "SCHEDULE_SELF_UPDATED") {
          if (DT.actions.loadOnCallBoard && DT.getState().onCallBoard) DT.actions.loadOnCallBoard();
          var sn = DT.getState();
          if (sn.ui && sn.ui.nav === "swaps") {
            if (DT.actions.loadScheduleSelf) DT.actions.loadScheduleSelf();
            if (sn.session && (sn.session.role === "director" || sn.session.role === "er_director") && DT.actions.loadScheduleApprovals) DT.actions.loadScheduleApprovals();
          }
        }
        // Someone asked to join and is waiting for a director (findings 47 / 99).
        else if (ev.type === "REGISTRATION_PENDING") { if (DT.onRegistrationPending) DT.onRegistrationPending(); }
        // ER diversion declared / lifted, or the ER roster changed, in another
        // session: re-read the server's (content-free frames).
        else if (ev.type === "DIVERSION_UPDATED") { var rd = DT.getState().session; if (rd && rd.role === "er_director") DT.actions.loadErDiversion(); }
        else if (ev.type === "ER_ROSTER_UPDATED") { var rr = DT.getState().session; if (rr && rr.role === "er_director") DT.actions.loadErRoster(); }
        // Someone asked ME for a consult (A.CON clinical #23): say so and
        // re-read the boards that show it. The frame carries ids only.
        else if (ev.type === "CONSULT_REQUESTED") {
          var urg = ev.urgency === "stat" ? "STAT" : ev.urgency === "urgent" ? "Urgent" : "";
          DT.set(function (s) { s.__toast = { tone: ev.urgency === "stat" ? "rejected" : "sent", title: (urg ? urg + " consult request" : "New consult request"), msg: "A colleague is asking you for a consult. Open your dashboard to acknowledge, accept or decline." }; return s; });
          eventSound(ev.urgency === "stat" ? "stat" : "urgent");
          rehydrateSoon();
        }
        // The consult I was asked for is still unanswered (the server's chase).
        else if (ev.type === "CONSULT_REALERT") {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Consult request still waiting for you", msg: "Acknowledge, accept or decline it on your dashboard — the requester is told if it stays unanswered." }; return s; });
          eventSound(ev.urgency === "stat" ? "stat" : "urgent");
          rehydrateSoon();
        }
        // Something happened to a consult I ASKED for: say what, by name, with
        // a sound; the lasting marker comes from the server's row.
        else if (ev.type === "CONSULT_ANSWERED") { consultAnswered(ev); }
        // A consult addressed to me was withdrawn, taken or sent elsewhere.
        else if (ev.type === "CONSULT_CLOSED") {
          var byC = nameForUserId(ev.byUserId) || "a colleague";
          DT.set(function (s) {
            s.__toast = ev.reason === "taken" ? { tone: "sent", title: "Consult taken by " + byC, msg: "It is no longer waiting for you." }
              : ev.reason === "repointed" ? { tone: "sent", title: "Consult sent to someone else", msg: byC + " re-addressed it — it is no longer waiting for you." }
              : { tone: "sent", title: "Consult request withdrawn", msg: byC + " cancelled it — nothing further is needed from you." };
            return s;
          });
          eventSound("routine");
          rehydrateSoon();
        }
        else if (ev.type === "CONSULT_ESCALATED") {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "A consult request has gone unanswered", msg: "The consultant has not answered. Open the Patient board to see which, and call or re-address it." }; return s; });
          eventSound("urgent");
          rehydrateSoon();
        }
        else if (ev.type === "CONSULT_CHASED") rehydrateSoon();
        // A CRITICAL lab / imaging result is addressed to me (or, on the
        // oversight board, one arrived): a distinct high-priority alert the
        // clinician must acknowledge — never buried as an ordinary message.
        // The frame carries ids + coded fields only (no value, no name).
        else if (ev.type === "CRITICAL_RESULT_NEW") {
          var critNew = ev.criticality === "significant" ? "Significant result" : "Critical result";
          DT.set(function (s) { s.__toast = { tone: "rejected", title: critNew + " needs your acknowledgement", msg: "Open Critical results to read it and acknowledge — it will escalate if it stays unanswered." }; return s; });
          eventSound(ev.criticality === "significant" ? "urgent" : "stat");
          if (DT.actions.loadCriticalResults) DT.actions.loadCriticalResults();
        }
        else if (ev.type === "CRITICAL_RESULT_REALERT") {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Critical result still awaiting acknowledgement", msg: "Open Critical results to acknowledge it — it escalates to the covering provider and the directors if it stays unanswered." }; return s; });
          eventSound("stat");
          if (DT.actions.loadCriticalResults) DT.actions.loadCriticalResults();
        }
        else if (ev.type === "CRITICAL_RESULT_ESCALATED") {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "A critical result has gone unacknowledged", msg: "It was escalated. Open Critical results to see it and acknowledge." }; return s; });
          eventSound("stat");
          if (DT.actions.loadCriticalResults) DT.actions.loadCriticalResults();
        }
        else if (ev.type === "CRITICAL_RESULT_ACK" || ev.type === "CRITICAL_RESULTS_UPDATED") {
          if (DT.actions.loadCriticalResults) DT.actions.loadCriticalResults();
        }
        // The catalog or who is on call changed (another session, a
        // deactivation): re-read it — never keep offering the old on-call.
        else if (ev.type === "CONSULT_SERVICES_UPDATED") { if (DT.actions.loadConsultServices) DT.actions.loadConsultServices(); }
        // An admission I sent was accepted or declined.
        else if (ev.type === "ADMISSION_ANSWERED") {
          var byA = nameForUserId(ev.byUserId) || "The hospitalist";
          DT.set(function (s) {
            s.__toast = ev.status === "accepted" ? { tone: "accepted", title: byA + " accepted your admission", msg: "It is on their census now." }
              : { tone: "rejected", title: byA + " declined your admission", msg: "Open your patient board to see where it stands, or send it to someone else." };
            return s;
          });
          eventSound(ev.status === "accepted" ? "routine" : "urgent");
          rehydrateSoon();
        }
        // A patient was moved onto or off my census by a director, or a
        // request waiting on me was withdrawn. Ids only in the frame.
        else if (ev.type === "ADMISSION_MOVED") {
          var byM = nameForUserId(ev.byUserId) || "A director";
          DT.set(function (s) {
            s.__toast = ev.direction === "to" ? { tone: "accepted", title: "A patient was transferred to you", msg: byM + " moved them onto your census. Open your patients to see who." }
              : ev.direction === "from" ? { tone: "rejected", title: "A patient was moved off your census", msg: byM + " moved a patient you accepted to another hospitalist." }
              : { tone: "rejected", title: "An admission you accepted was cancelled", msg: byM + " cancelled it; the patient is no longer on your census." };
            return s;
          });
          eventSound("urgent");
          rehydrateSoon();
        }
        else if (ev.type === "ADMISSION_WITHDRAWN") {
          var byW = nameForUserId(ev.byUserId) || "The ER";
          DT.set(function (s) { s.__toast = { tone: "sent", title: "Admission request withdrawn", msg: byW + " withdrew it — nothing further is needed from you." }; return s; });
          eventSound("routine");
          rehydrateSoon();
        }
        // Code protocols: frames carry ids, the protocol's name and the
        // location only. The board itself is always re-read from the server.
        else if (ev.type === "HANDOFF_RECEIVED") {
          handoffNotify();
          DT.set(function (s) { s.__toast = { tone: "sent", title: "Hand-off notes waiting", msg: "A colleague handed " + (ev.count > 1 ? ev.count + " patients" : "a patient") + " to you. Open Hand-off to read and acknowledge." }; return s; });
        }
        else if (ev.type === "HANDOFF_ACKED") { handoffNotify(); }
        else if (ev.type === "ADMISSION_ESCALATED") {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "An admission needs a hospitalist", msg: ev.reason === "all_at_cap" ? "Every hospitalist on shift is at their cap, so nobody was asked. Raise a cap or pick someone on the Patient board."
            : ev.reason === "no_room" ? "Its hospitalist is no longer available and nobody else has room. Raise a cap or pick someone on the Patient board."
            : "It has been declined or left unanswered. Open the Patient board to send it to someone." }; return s; });
          rehydrateSoon();
        }
        else if (ev.type === "CODE_CHANGED") { codesRefresh(); }
        else if (ev.type === "CODE_ALERT") {
          codesRefresh();
          try { playTone("siren"); } catch (e) {}
          DT.set(function (s) { s.__toast = { tone: "rejected", title: String(ev.protocolName || "Code") + (ev.again ? " — still waiting for you" : " activated"), msg: String(ev.location || "") + " · open Codes to acknowledge" }; return s; });
        }
        else if (ev.type === "BROADCAST_CREATED" && ev.broadcast) {
          // Surface an incoming org-wide broadcast live: insert it (with its
          // real ack requirement) so the banner + card show an Acknowledge
          // button immediately, then re-hydrate from the server for the
          // authoritative list (sender name, tallies).
          var b = ev.broadcast;
          DT.set(function (s) {
            if (!(s.broadcasts || []).some(function (x) { return x.id === b.id; })) {
              s.broadcasts = [mapBroadcast(b)].concat(s.broadcasts || []);
            }
            // A broadcast that needs my acknowledgement is announced by the
            // pinned banner (with its Acknowledge button); raising a toast for
            // it as well put a second, tap-swallowing copy over that very
            // button (A.CON-SHO-2). Only broadcasts with no banner get a toast.
            var mb = mapBroadcast(b);
            var bannered = mb.ackReq && mb.recipient && (!DT.moduleOn || DT.moduleOn("broadcasts"));
            if (b.senderId !== meId && !bannered) s.__toast = { tone: "rejected", title: "Broadcast — " + (b.severity || "info"), msg: b.message };
            return s;
          });
          hydrateBroadcasts();
        }
        // Someone acknowledged a broadcast — update that card's tally live
        // (director) and, if it was me on another device, my own ack state.
        else if (ev.type === "BROADCAST_ACKED" && ev.broadcastId != null) {
          DT.set(function (s) {
            s.broadcasts = (s.broadcasts || []).map(function (x) {
              if (x.id !== ev.broadcastId) return x;
              var patch = { acked: typeof ev.ackCount === "number" ? ev.ackCount : x.acked, total: typeof ev.total === "number" ? ev.total : x.total };
              if (ev.userId === meId) patch.ackedByMe = true;
              if (ev.displayName && ev.userId !== meId) patch.ackedBy = (x.ackedBy || []).filter(function (p) { return p.userId !== ev.userId; }).concat([{ userId: ev.userId, displayName: ev.displayName }]);
              return Object.assign({}, x, patch);
            });
            return s;
          });
        }
      };
      sock.onclose = function (e) {
        if (ws === sock) ws = null;
        // Without a socket nobody's presence is known: show no one as online.
        if (epoch === authEpoch && DT.getState().presence) DT.set(function (s) { s.presence = null; return s; });
        // The server locked this session (here or in another tab): show the
        // lock screen and do NOT reconnect (A.CON-SHO-7).
        if (e && e.code === 4423) { if (epoch === authEpoch) engageLock(); return; }
        if (epoch !== authEpoch || !wsWanted()) return; // signed out / identity changed
        // The live connection is down: Messages says so ("Offline") instead of
        // looking current while nothing can arrive.
        if (!DT.getState().realtimeDown) DT.set(function (s) { s.realtimeDown = true; return s; });
        if (e && e.code === 1008) return onWsRefused(String(e.reason || ""), epoch);
        scheduleReconnect();
      };
      sock.onerror = function () { try { sock.close(); } catch (e) {} };
    } catch (e) { scheduleReconnect(); /* WS unavailable now — retry with backoff */ }
  }

  // Developer: hydrate real organizations into the kit's org shape. Every
  // number is the server's: users = its user count, assignments = the
  // assignments CREATED in the last 24 h (A.CON developer #18). There is no
  // tenant active/suspended state to show (#19).
  function hydrateOrgs() {
    return get("/api/dev/organizations").then(function (orgs) {
      var platform = (orgs || []).find(function (o) { return String(o.code).toUpperCase() === PLATFORM_ORG; }) || null;
      var tenants = (orgs || []).filter(function (o) {
        return String(o.code).toUpperCase() !== PLATFORM_ORG; // platform org isn't a tenant
      }).map(function (o) {
        return {
          id: o.id, code: o.code, name: o.name,
          city: o.city, state: o.state, timezone: o.timezone,
          users: o.userCount || 0,
          assignments: typeof o.assignments24h === "number" ? o.assignments24h : null,
        };
      });
      DT.set(function (s) {
        s.orgs = tenants;
        s.orgsLoaded = true;
        // Where developer accounts are created (they are platform-wide).
        s.platformOrg = platform ? { id: platform.id, code: platform.code, name: platform.name } : null;
        if (s.orgs.length && !s.orgs.some(function (o) { return o.code === s.selectedOrg; })) {
          s.selectedOrg = s.orgs[0].code;
        }
        return s;
      });
      // Pull each tenant's REAL rule values into orgConfigs, with the time they
      // were read (readAt). This is a sign-in snapshot only: the org's page
      // re-reads its own values each time it opens (loadOrgRules), because a
      // director or another developer can change them at any time.
      var sentAt = Date.now();
      return Promise.all(tenants.map(function (o) {
        return get("/api/dev/organizations/" + o.id + "/settings")
          .then(function (d) { return { code: o.code, d: d }; })
          .catch(function () { return null; });
      })).then(function (rows) {
        orgRuleConfirmed = {};
        DT.set(function (s) {
          var cfgs = Object.assign({}, s.orgConfigs);
          (rows || []).filter(Boolean).forEach(function (row) {
            if (cfgs[row.code] && cfgs[row.code].readAt && cfgs[row.code].readAt > sentAt) return; // a newer page read won
            cfgs[row.code] = { loaded: true, rules: rulesFromSettings(row.d), readAt: sentAt, readError: null };
          });
          s.orgConfigs = cfgs;
          return s;
        });
      });
    }).catch(function () {
      // Say so instead of showing an empty platform as if it were real.
      DT.set(function (s) { if (s.orgsLoaded !== true) s.orgsLoaded = "error"; return s; });
    });
  }
  // One tenant's rule values as GET /api/dev/organizations/:id/settings holds them.
  function rulesFromSettings(d) {
    d = d || {};
    var org = d.org || {}, setg = d.settings || {};
    return {
      timeout: typeof org.assignmentTimeoutMin === "number" ? org.assignmentTimeoutMin : null,
      rotationMode: org.rotationMode || "lowest_census",
      // Unset reads as off — the router's own rule (=== true).
      autoReassign: setg.autoReassignOnDecline === true,
      // null = unset: the auto-clean sweep's platform default applies.
      autoCleanHours: typeof setg.autoCleanHours === "number" ? setg.autoCleanHours : null,
    };
  }
  function orgIdForCode(code) {
    var o = (DT.getState().orgs || []).find(function (x) { return x.code === code; });
    return o ? o.id : null;
  }
  // Developer → an organization's Rules page: re-read THAT org's values from
  // the server (A.CON developer #6 follow-up). Called when the page opens,
  // while it stays open, and after every save, so the page never presents a
  // sign-in snapshot as the org's current setting; readAt is when the server
  // answered (the page shows it). A value the developer is still typing or
  // whose save is in flight is left as typed until that save answers.
  // readAt is when the read was SENT (the server's values are at least that
  // recent). Overlapping calls share one read unless `opts.fresh` asks for a
  // read sent now (the page's opening read).
  var orgRulesReads = {};
  DT.actions.loadOrgRules = function (code, opts) {
    var id = orgIdForCode(code);
    if (id == null) return Promise.resolve(null);
    if (orgRulesReads[code] && !(opts && opts.fresh)) return orgRulesReads[code];
    var epoch = authEpoch;
    var sentAt = Date.now();
    var p = get("/api/dev/organizations/" + id + "/settings").then(function (d) {
      if (epoch !== authEpoch) return null;
      var fresh = rulesFromSettings(d);
      DT.set(function (s) {
        var cfgs = Object.assign({}, s.orgConfigs);
        // Never step back to an older read that answered late.
        if (cfgs[code] && cfgs[code].readAt && cfgs[code].readAt > sentAt) return s;
        var prev = (cfgs[code] && cfgs[code].rules) || {};
        var rules = {};
        Object.keys(fresh).forEach(function (k) {
          var ck = code + "|" + k;
          // Being typed / saved, or saved after this read was sent: the
          // read's value for this key is older than what the server holds.
          if (orgRuleTimers[ck] || orgRuleInflight[ck] || (orgRuleSavedAt[ck] || 0) > sentAt) { rules[k] = prev[k]; return; }
          rules[k] = fresh[k];
          orgRuleConfirmed[ck] = fresh[k];
        });
        cfgs[code] = { loaded: true, rules: rules, readAt: sentAt, readError: null };
        s.orgConfigs = cfgs;
        return s;
      });
      return fresh;
    }, function (e) {
      if (epoch !== authEpoch) return null;
      DT.set(function (s) {
        var cfgs = Object.assign({}, s.orgConfigs);
        cfgs[code] = Object.assign({}, cfgs[code] || {}, { readError: isNetworkError(e) ? "offline" : "unavailable" });
        s.orgConfigs = cfgs;
        return s;
      });
      return null;
    });
    orgRulesReads[code] = p;
    var clear = function () { if (orgRulesReads[code] === p) delete orgRulesReads[code]; };
    p.then(clear, clear);
    return p;
  };
  // Developer → an organization's Rules: each value is that org's own on the
  // server (there are no platform-wide defaults to inherit). Shown at once;
  // the server's refusal puts back the previous value and says why. Number
  // fields are debounced so typing "42" saves 42, not 4 then 42.
  var origSetOrgRule = DT.actions.setOrgRule;
  var orgRuleTimers = {};
  var orgRuleInflight = {}; // "CODE|key" → saves not yet answered
  var orgRuleSavedAt = {}; // "CODE|key" → when the server last answered a save
  var orgRuleConfirmed = {}; // "CODE|key" → the value the server last held
  function orgRuleRequest(id, key, val) {
    if (key === "timeout") return api("PATCH", "/api/dev/organizations/" + id, { assignmentTimeoutMin: val });
    if (key === "rotationMode") return api("PATCH", "/api/dev/organizations/" + id, { rotationMode: val });
    if (key === "autoReassign") return api("PATCH", "/api/dev/organizations/" + id + "/settings", { key: "autoReassignOnDecline", value: !!val });
    if (key === "autoCleanHours") return api("PATCH", "/api/dev/organizations/" + id + "/settings", { key: "autoCleanHours", value: val });
    return null;
  }
  DT.actions.setOrgRule = function (code, key, val) {
    var id = orgIdForCode(code);
    var ck = code + "|" + key;
    if (!(ck in orgRuleConfirmed)) orgRuleConfirmed[ck] = (((DT.getState().orgConfigs || {})[code] || {}).rules || {})[key];
    if (origSetOrgRule) origSetOrgRule(code, key, val);
    if (id == null) return Promise.resolve(false);
    var run = function () {
      var req = orgRuleRequest(id, key, val);
      if (!req) return Promise.resolve(false);
      orgRuleInflight[ck] = (orgRuleInflight[ck] || 0) + 1;
      var settle = function () { if (!--orgRuleInflight[ck]) delete orgRuleInflight[ck]; };
      return req.then(function () {
        settle();
        orgRuleSavedAt[ck] = Date.now();
        orgRuleConfirmed[ck] = val;
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Saved for " + code, msg: "Applies to this organization only." }; return s; });
        // Show what the server now holds for every rule (another session may
        // have changed the others meanwhile).
        return DT.actions.loadOrgRules(code, { fresh: true }).then(function () { return true; });
      }).catch(function (e) {
        settle();
        if (origSetOrgRule) origSetOrgRule(code, key, orgRuleConfirmed[ck]);
        var why = isNetworkError(e) ? "No connection — nothing was saved." : String((e && e.message) || "") === "validation_error"
          ? (key === "timeout" ? "Enter 1–120 whole minutes." : key === "autoCleanHours" ? "Enter 0–8760 whole hours (0 keeps patients indefinitely)." : "That value isn't allowed.")
          : "The server refused. Try again.";
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: why }; return s; });
        orgRuleSavedAt[ck] = Date.now();
        return DT.actions.loadOrgRules(code, { fresh: true }).then(function () { return false; });
      });
    };
    if (key !== "timeout" && key !== "autoCleanHours") return run();
    if (orgRuleTimers[ck]) { clearTimeout(orgRuleTimers[ck].t); orgRuleTimers[ck].resolve(false); }
    return new Promise(function (resolve) {
      orgRuleTimers[ck] = { resolve: resolve, t: setTimeout(function () { delete orgRuleTimers[ck]; run().then(resolve); }, 600) };
    });
  };

  // ---- action overrides ----------------------------------------------------
  // Real authentication for both first login and the topbar role switcher, so
  // the SERVER session always matches the role shown in the UI (otherwise dev
  // endpoints 403 and CRUD operates on demo data with no real ids).
  // The canonical demo org for a role — used as a fallback if the org code on
  // the login form is wrong/stale (e.g. a cached old "MERCY").
  function canonicalOrg(role) { return role === "developer" ? PLATFORM_ORG : "ISPN"; }

  // Everything that runs once a session is established and allowed to work:
  // the live socket plus every per-role hydrate. Split out of doLogin so the
  // MFA enrolment screen can run it AFTER enrolment lifts the server's block
  // (until then every one of these calls would just 403).
  function bootSession(u) {
    connectWs();
    if (u.role === "developer") hydrateOrgs();
    // The people an administrator manages: the developer's cross-tenant list,
    // a director's / ER director's own org (GET /api/accounts).
    if (u.role === "developer" || u.role === "director" || u.role === "er_director") hydrateDevUsers();
    hydrateMyPrefs();
    ensurePushSubscription(); // never prompts — see DT.actions.enablePush
    if (PRIVILEGED[u.role]) hydrateOpsReport();
    hydrateBroadcasts(); // catch up on broadcasts sent while this device was offline
    hydrateAwayMessage();
    return hydrate(u.role).then(function (r) { hydrateConversations(); return r; });
  }

  // Sign in with EXACTLY the credentials the user typed. No demo-account
  // substitution, no org rewriting, no fallback retry with other credentials:
  // the server decides, and the session's role comes from /api/user, never
  // from the role picker (which, in synthetic mode, only pre-fills the form —
  // see LoginScreen.jsx / DT.demoAccount).
  function doLogin(role, org, user, pass) {
    var orgCode = String(org || "").trim();
    var username = String(user || "").trim();
    var password = String(pass || "");
    if (!orgCode || !username || !password) {
      var ve = new Error("validation_error"); ve.status = 400;
      return Promise.reject(ve);
    }

    function finish(u) {
      // A successful sign-in IS the unlock (the server regenerated the
      // session): clear the lock flag before anything is fetched.
      try { if (window.__dtLock) window.__dtLock.clear(); } catch (e) {}
      sessionConfirmed = true;
      localDemoSession = false;
      lastAuth = { org: orgCode, username: u.username };
      newAuthEpoch();
      var switched = adoptIdentity(u.id);
      auditLoaded = false; // new login context → reload that org's audit on first hydrate
      prefsLoaded = false;
      dashHydrated = false; lastDashSnap = null; // pause layout-save until the new user's layout hydrates
      DT.set(function (s) {
        dropPreviousThreads(s, switched);
        s.session = { role: u.role, org: orgCode, user: u.username, name: u.displayName };
        s.me = { name: u.displayName, avatar: initials(u.displayName), role: u.credential || (u.role === "staff" ? "" : "MD"), id: u.id, jobTitle: u.jobTitle || "" };
        s.ui.nav = "dashboard";
        s.ui.notifOpen = false;
        s.loginError = null;
        s.mfaChallenge = null;
        // Privileged role in an org that requires MFA, not enrolled yet: the
        // login succeeded but the server 403s everything except enrolment.
        s.mfaEnrollmentRequired = !!u.mfaEnrollmentRequired;
        s.passwordChangeRequired = !!u.mustChangePassword;
        return s;
      });
      mfaFlagged = !!u.mfaEnrollmentRequired;
      pwChangeFlagged = !!u.mustChangePassword;
      if (u.mfaEnrollmentRequired) return Promise.resolve(u); // held at the enrolment screen; mfaEnrollmentDone() boots the rest
      if (u.mustChangePassword) return Promise.resolve(u);    // held at the change-password screen; passwordChangeDone() boots the rest
      return bootSession(u);
    }
    // Second-factor completion re-enters the same finish() as a plain login.
    pendingMfaFinish = function (u) { return finish(u); };

    // A sign-out still finishing (push cleanup, then POST /api/logout) must land
    // before this sign-in, or it would end the new session.
    return Promise.resolve(logoutPending).then(function () {
      return rawApi("POST", "/api/login", { orgCode: orgCode, username: username, password: password });
    })
      .then(function (r) {
        if (r && r.twoFactorRequired) {
          // Enrolled account: the server holds the login until a second
          // factor arrives (POST /api/2fa/complete-login → finish()).
          DT.set(function (s) { s.mfaChallenge = { org: orgCode, role: role, username: username }; s.session = null; s.loginError = null; return s; });
          return null;
        }
        return get("/api/user").then(function (u) { return finish(u); });
      });
  }

  // Distinguish "backend unreachable" (fetch rejects with a TypeError) from
  // "backend rejected the credentials" (HTTP 4xx → Error from api()). For the
  // former we silently fall back to the demo UI; for the latter we keep the user
  // on the login screen and tell them WHY — almost always a missing demo account
  // (DB seeded before that role existed), fixed by re-running `npm run seed`.
  // The cross-tenant root account `dev` is deliberately NOT provisioned on a
  // hardened deployment (production and/or real-PHI) unless the operator sets a
  // strong PLATFORM_ADMIN_PASSWORD — it can read every tenant, so it must never
  // ship with the well-known demo password. Explain THAT instead of pointing at
  // `npm run seed`, which cannot be run on a hosted instance anyway.
  function devAccountHint() {
    return isLocalHost()
      ? "The developer account is missing. Stop the server, run \"npm run seed\", then start it again."
      : "The developer console is disabled on this deployment. Set PLATFORM_ADMIN_PASSWORD (12+ characters) on the host, redeploy, then sign in manually with org DOCTURN, user \"dev\" and that password.";
  }
  function isLocalHost() {
    try {
      return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(window.location.hostname);
    } catch (e) { return false; }
  }

  // POST /api/login (and /api/2fa/complete-login) answer 400 insecure_transport
  // when the session cookie is Secure but the server cannot see the request as
  // HTTPS — the browser would drop the cookie, so no sign-in can work over this
  // connection. That is a transport problem, never a wrong password: say so,
  // and say what to do. Over plain http the fix is the https:// address; over
  // https the TLS proxy is not telling the app (X-Forwarded-Proto/TRUST_PROXY).
  function insecureTransportMessage() {
    var plain = false;
    try { plain = window.location.protocol === "http:"; } catch (e) {}
    return plain
      ? "This server only accepts sign-ins over a secure (HTTPS) connection. Open the https:// address of this site and sign in there, or contact your administrator."
      : "The server could not confirm this connection is secure (HTTPS), so it refused to sign you in. Contact your administrator — the HTTPS proxy setup needs attention.";
  }
  DT.insecureTransportMessage = insecureTransportMessage;

  function isNetworkError(e) {
    // A real fetch transport failure (server down/unreachable). Match by message
    // because `instanceof TypeError` is unreliable across realms.
    return (e && e.name === "TypeError") ||
      /Failed to fetch|fetch failed|NetworkError|ECONNREFUSED|ERR_NETWORK|load failed/i.test(String(e && e.message));
  }

  DT.actions.login = function (role, org, user, pass) {
    // Return the promise so callers that await login wait for hydrate to finish
    // (session + per-org prefs settled) before acting.
    return doLogin(role, org, user, pass).catch(function (e) {
      var synthetic = DT.getState().syntheticData !== false;
      if (isNetworkError(e)) {
        if (synthetic && serverSaidSynthetic) {
          // Synthetic demo only: server down → local demo data so the UI is
          // still explorable. Never on a real-PHI deployment, where a signed-in
          // screen with fabricated patients would be actively dangerous — and
          // the store's flag alone does not prove which deployment this is: it
          // defaults to ON and sign-out purges the snapshot that remembers it,
          // so an installed app relaunched offline would otherwise "sign in"
          // to fabricated data on a real-PHI instance (A.CON-MIN-9).
          applyLocalDemoRows();
          origLogin(role, org, user);
          localDemoSession = true;
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Offline — demo mode", msg: "Backend unreachable; showing demo data." }; return s; });
          return;
        }
        DT.set(function (s) {
          s.loginError = "Can't reach the server. Check your connection and try again.";
          s.__toast = { tone: "rejected", title: "Sign-in failed", msg: "Server unreachable." };
          return s;
        });
        return;
      }
      // Server reachable but rejected the attempt. One generic message for bad
      // org/user/password — the server deliberately doesn't say which.
      var why = String((e && e.message) || "");
      var msg = why === "validation_error" ? "Enter your organization code, username and password."
        : why === "insecure_transport" ? insecureTransportMessage()
        // E2 single sign-on: the org requires it, so a DocTurn password signs
        // nobody in. Say that, not "wrong password" — the password may well
        // have been right (the server checks it first, then refuses).
        : why === "sso_required" ? "Your organization signs in through its own single sign-on. Use the \u201cSign in with\u2026\u201d button above."
        : why === "organization_suspended" ? "This organization's access to DocTurn is suspended. Contact your DocTurn administrator."
        : why === "network_not_allowed" ? "Your organization only allows sign-in from its own network. Connect to it and try again."
        : e && e.status === 429 ? "Too many sign-in attempts. Wait a few minutes and try again."
        : "Wrong organization code, username or password.";
      if (role === "developer" && synthetic && why !== "insecure_transport" && why !== "sso_required") msg += " " + devAccountHint();
      DT.set(function (s) {
        s.loginError = "Sign-in failed: " + msg;
        s.__toast = { tone: "rejected", title: "Sign-in failed", msg: msg };
        return s;
      });
      console.error("[DocTurn] login failed:", e);
    });
  };

  // The role switcher must re-authenticate as that role's demo account, not just
  // flip the local role (which would leave the server session unchanged).
  var origSetRole = DT.actions.setRole;
  DT.actions.setRole = function (role) {
    var st = DT.getState();
    // Switching roles means signing in as that role's DEMO account — a
    // synthetic-data convenience only. On a real-PHI deployment there are no
    // demo accounts and this control is not rendered; refuse defensively.
    if (st.syntheticData === false) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not available", msg: "Role switching is a demo-only feature. Sign out and sign in as the other account." }; return s; });
      return;
    }
    if (st.impersonating) DT.set(function (s) { s.impersonating = null; return s; }); // leaving the impersonated portal
    var demo = DT.demoAccount(role);
    doLogin(role, demo.org, demo.user, demo.pass).catch(function (e) {
      if (isNetworkError(e)) {
        // Same rule as sign-in: a local role flip onto demo data only when the
        // server has confirmed, in this page load, that this is a synthetic
        // instance.
        if (serverSaidSynthetic && origSetRole) { applyLocalDemoRows(); origSetRole(role); localDemoSession = true; return; }
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not switch role", msg: "No connection — nothing was changed." }; return s; });
        return;
      }
      var msg = role === "developer" ? devAccountHint()
        : "That role's demo account isn't available on this deployment.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not switch role", msg: msg }; return s; });
      console.error("[DocTurn] setRole failed:", e);
    });
  };

  // Accept / decline: the row leaves Incoming at once, but "accepted" /
  // "declined" is only announced once the server agrees. A refusal puts the
  // row back and says why; a dead session goes to sign-in (api() → 401 →
  // expireSession) instead of a success toast (A.CON-SHO-67).
  function assignmentRefused(e, verb) {
    if (e && e.status === 401) return; // expireSession already took the user to sign-in
    var m = String((e && e.message) || "");
    var why = isNetworkError(e) ? "No connection — nothing was changed."
      : (e && (e.status === 403 || e.status === 404 || e.status === 409)) || /pending|already|expired/i.test(m) ? "It is no longer waiting for you (taken, expired or re-routed)."
      : "The server refused it.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't " + verb + " the assignment", msg: why }; return s; });
    rehydrate();
  }
  DT.actions.accept = function (id) {
    var obo = null;
    DT.set(function (s) {
      var p = (s.pending || []).find(function (x) { return x.id === id; });
      obo = p && p.onBehalfOf ? p.onBehalfOf : null;
      if (p) s.myAdmissions = [{ id: "ma" + id, at: Date.now(), patientId: p.patientId, initials: p.initials, room: p.room, complaint: p.complaint, consultants: [], onBehalfOf: obo }].concat(s.myAdmissions || []);
      s.pending = (s.pending || []).filter(function (x) { return x.id !== id; }); // drop from Incoming immediately
      return s;
    });
    return api("PATCH", "/api/assignments/" + id + "/accept").then(function () {
      DT.set(function (s) {
        // A care-team member accepts FOR the owner: the patient goes on the
        // owner's census (the server's rule), not the member's.
        s.__toast = obo
          ? { tone: "accepted", title: "Accepted for " + obo.name, msg: "The patient is on " + obo.name + "'s census; it's listed under your accepted patients too." }
          : { tone: "accepted", title: "Assignment accepted", msg: "Added to your census." };
        return s;
      });
      return rehydrate();
    }).catch(function (e) { assignmentRefused(e, "accept"); });
  };
  // ---- consult requests (A.CON clinical #19/#20/#23) -----------------------
  // A consult is ONE server call per specialty (POST /api/patients/:id/consults)
  // naming the team: the org catalog's on-call + members for that service (by
  // name; with the account id when there is one), plus anyone the requester
  // added. The SERVER alerts every named consultant who has an account (in-app
  // frame + content-free push) and records the rest by name. The confirmation
  // follows its answer: it names who was alerted, or says plainly that nobody
  // was — never "the consult service has been notified" before anyone was.
  function numUserId(v) { return typeof v === "number" && v > 0 ? v : undefined; }
  function catalogService(specialty) {
    return (DT.getState().consultServices || []).find(function (x) { return x && x.name === specialty; }) || null;
  }
  function cleanTeam(team) {
    var seen = {};
    return (team || []).filter(function (t) {
      if (!t || !t.name) return false;
      var k = t.userId ? "u" + t.userId : "n" + String(t.name).toLowerCase();
      if (seen[k]) return false;
      seen[k] = true;
      return true;
    }).map(function (t) { var o = { name: String(t.name) }; if (numUserId(t.userId)) o.userId = t.userId; return o; });
  }
  // The request body. A consult SERVICE is sent by its id and nothing else:
  // the SERVER resolves who is on call when it arrives (this browser's copy
  // of the schedule may be stale). `named` = physicians the requester chose
  // by name (they replace the on-call); `extras` = PA/NPs added to it.
  function consultBody(specialty, opts) {
    var o = opts || {};
    var named = cleanTeam(o.named), extras = cleanTeam(o.extras);
    var svc = catalogService(specialty);
    var body = { specialty: specialty };
    if (named.length) body.consultants = named.concat(extras);
    else {
      if (svc && svc.id) body.serviceId = svc.id;
      if (extras.length) body.consultants = extras;
    }
    var d = o.details || {};
    if (d.urgency === "urgent" || d.urgency === "stat") body.urgency = d.urgency;
    if (String(d.reason || "").trim()) body.reason = String(d.reason).trim().slice(0, 280);
    if (String(d.callbackNumber || "").trim()) body.callbackNumber = String(d.callbackNumber).trim().slice(0, 32);
    return body;
  }
  function postConsult(patientId, specialty, opts) {
    // Legacy callers pass the explicit team as an array.
    var o = Array.isArray(opts) ? { named: opts } : opts;
    var path = "/api/patients/" + Number(patientId) + "/consults";
    var body = consultBody(specialty, o);
    // One key per send. A lost answer is asked for once more by itself, and a
    // later tap for the same consult reuses the key: the server answers with
    // the request it already made and alerts nobody a second time.
    var sig = path + "|" + JSON.stringify(body);
    var k = consultKeys[sig];
    if (!k || Date.now() - k.at > 15 * 60000) k = consultKeys[sig] = { key: oneTimeKey("con"), at: Date.now() };
    body.requestKey = k.key;
    var settle = function () { if (consultKeys[sig] === k) delete consultKeys[sig]; };
    return api("POST", path, body).catch(function (e) {
      if (!isNetworkError(e)) throw e;
      return new Promise(function (r) { setTimeout(r, 1500); }).then(function () { return api("POST", path, body); });
    }).then(function (r) { settle(); return r; }, function (e) { if (!isNetworkError(e)) settle(); throw e; });
  }
  var consultKeys = {}; // unsettled consult sends: what was asked → { key, at } (this tab's memory only)
  // What the SERVER did, from its rows: who was really alerted (the cover,
  // when the on-call is off shift) and who was only recorded.
  function consultOutcome(created) {
    var rows = created || [];
    var alerted = [], notAlerted = [], phone = "";
    rows.forEach(function (c) {
      if (!c) return;
      var nm = c.consultantDisplayName || c.consultantName || nameForUserId(c.consultantUserId) || "the on-call";
      if (c.delivery === "alerted" && c.consultantUserId != null) {
        var label = nm + (c.coverForName ? " (covering for " + c.coverForName + ")" : "");
        if (alerted.indexOf(label) < 0) alerted.push(label);
      } else {
        if (notAlerted.indexOf(nm) < 0) notAlerted.push(nm);
        if (c.servicePhone) phone = c.servicePhone;
      }
    });
    return { created: rows.length, alerted: alerted, notAlerted: notAlerted, phone: phone };
  }
  function consultWhy(e) {
    var code = String((e && e.message) || "");
    if (isNetworkError(e)) return "no connection, so we can't confirm it — send it again, it won't go out twice";
    if (moduleRefused(e)) return "consult services are switched off for your organization";
    if (code === "unknown_consultant") return "a listed consultant isn't an active account here";
    if (code === "unknown_service") return "that consult service no longer exists";
    if (code === "cannot_consult_self") return "you are the consultant on call for it";
    if (code === "patient_discharged") return "the patient has been discharged";
    if (code === "already_requested") return "already requested from that person";
    if (e && e.status === 403) return "your role can't request consults";
    if (e && e.status === 404) return "that patient is no longer on the board";
    return "the server refused it";
  }
  function chaseLine() {
    var t = DT.getState().consultTimings;
    return t ? " If unanswered: re-alerted after " + t.realertMin + " min; you and the directors are told after " + t.escalateMin + " min." : "";
  }
  function consultToast(specialty, o) {
    if (o.alerted.length) return { tone: "sent", title: specialty + " consult requested", msg: "Alerted in DocTurn: " + o.alerted.join(", ") + "." + (o.notAlerted.length ? " NOT alerted (no account): " + o.notAlerted.join(", ") + "." : "") + chaseLine() };
    return { tone: "rejected", title: specialty + " consult NOT delivered — nobody alerted", msg: "No one with a DocTurn account is on call for " + specialty + ". Call the service directly" + (o.phone ? " on " + o.phone : "") + "." };
  }
  // A consult I asked for changed (WS CONSULT_ANSWERED): re-read my requests
  // from the server, then say what happened, by name.
  var NOTICE_TEXT = {
    accepted: ["accepted", "accepted your consult"], acknowledged: ["sent", "acknowledged your consult — will call / see the patient"],
    declined: ["rejected", "declined your consult"], cancelled: ["rejected", "Your consult was cancelled"],
    repointed: ["sent", "Your consult was sent to someone else"], released: ["rejected", "Your consult has nobody to answer it"],
    no_answer: ["rejected", "No answer to your consult"], sent_to_backup: ["sent", "No answer — your consult went to the backup"],
  };
  function consultAnswered(ev) {
    return DT.actions.loadSentConsults().then(function () {
      var row = (DT.getState().sentConsults || []).filter(function (c) { return c.id === ev.consultId; })[0] || null;
      var who = (row && row.consultant) || nameForUserId(ev.byUserId) || "The consultant";
      var spec = row ? row.specialty + " " : "";
      var pt = row && row.initials ? " for " + row.initials : "";
      var t = NOTICE_TEXT[ev.status] || ["sent", "updated your consult"];
      var title, msg = "";
      if (ev.status === "accepted" || ev.status === "acknowledged" || ev.status === "declined") {
        title = who + " " + t[1].replace("your consult", "your " + spec + "consult" + pt);
        if (ev.status === "declined") msg = (row && row.declineReason ? "Reason: " + row.declineReason + ". " : "") + "Choose another consultant or call the service.";
      } else if (ev.status === "no_answer") {
        title = "No answer from " + who + " — " + spec + "consult" + pt;
        msg = "Call" + (row && row.servicePhone ? " " + row.servicePhone : " the service") + " or choose another consultant. The directors have been told.";
      } else if (ev.status === "sent_to_backup") {
        title = "No answer from " + who + " — sent to the backup";
        msg = "The " + spec + "consult" + pt + " was sent to the service's backup. The directors have been told.";
      } else if (ev.status === "released") {
        title = spec + "consult" + pt + " — nobody is alerted now";
        msg = "The consultant's account was deactivated. Call" + (row && row.servicePhone ? " " + row.servicePhone : " the service") + " or choose another consultant.";
      } else if (ev.status === "cancelled") {
        title = "Your " + spec + "consult" + pt + " was cancelled";
        msg = (nameForUserId(ev.byUserId) || "A director") + " withdrew it.";
      } else {
        title = "Your " + spec + "consult" + pt + " was sent to " + who;
        msg = (nameForUserId(ev.byUserId) || "A director") + " re-addressed it.";
      }
      DT.set(function (s) { s.__toast = { tone: t[0], title: title, msg: msg }; return s; });
      eventSound(ev.status === "accepted" || ev.status === "acknowledged" ? "routine" : "urgent");
      rehydrateSoon();
    });
  }
  DT.actions.loadSentConsults = function () {
    var epoch = authEpoch;
    return get("/api/consults/sent").then(function (r) {
      if (epoch !== authEpoch || !r || !Array.isArray(r.consults)) return null;
      DT.set(function (s) { s.sentConsults = r.consults; s.consultTimings = r.timings || s.consultTimings || null; return s; });
      return r;
    }).catch(function () { return null; });
  };
  // "Seen": the lasting marker on one of my requests clears on the server.
  DT.actions.markConsultSeen = function (consultId) {
    DT.set(function (s) {
      s.sentConsults = (s.sentConsults || []).map(function (c) { return c.id === consultId ? Object.assign({}, c, { notice: null }) : c; })
        .filter(function (c) { return c.notice || c.status === "requested" || c.status === "acknowledged"; });
      return s;
    });
    return api("POST", "/api/consults/" + consultId + "/seen").then(function () { return DT.actions.loadSentConsults(); }, function () { return DT.actions.loadSentConsults(); });
  };
  // Everyone in the organization a consult can be addressed to BY NAME — not
  // only a service's on-call. Accounts (they are alerted in DocTurn) plus any
  // consult-service member listed by name without an account (recorded, not
  // alerted). Each carries the specialty the consult is filed under: the
  // consult service they are listed on, else their rotation specialty, else
  // their role. Never me.
  DT.consultPeople = function () {
    var st = DT.getState();
    var out = [], seen = {};
    var svcOf = {};
    (st.consultServices || []).forEach(function (svc) {
      if (!svc || !svc.name) return;
      var mark = function (m) { if (!m || !m.name) return; var k = numUserId(m.userId) ? "u" + m.userId : "n" + String(m.name).toLowerCase(); if (!svcOf[k]) svcOf[k] = svc.name; };
      if (svc.onCall) mark(svc.onCall);
      (svc.members || []).forEach(mark);
    });
    var provSpec = {};
    (st.providers || []).forEach(function (p) { if (p && p.userId != null && p.specialty) provSpec[p.userId] = p.specialty; });
    function add(name, userId, roleText) {
      if (!name) return;
      var uid = numUserId(userId);
      if (uid && uid === meId) return;
      var key = uid ? "u" + uid : "n" + String(name).toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      var label = svcOf[key] || (uid && provSpec[uid]) || roleText || "Consult";
      out.push({ key: key, name: String(name), userId: uid, label: label, avatar: initials(String(name)), hasAccount: !!uid });
    }
    (st.candidates || []).forEach(function (c) { add(c.name, c.userId, c.roleLabel); });
    (st.team || []).forEach(function (m) { if (m.active !== false) add(m.name, m.userId, m.roleLabel); });
    (st.consultServices || []).forEach(function (svc) {
      if (svc && svc.onCall) add(svc.onCall.name, svc.onCall.userId, svc.name);
      ((svc && svc.members) || []).forEach(function (m) { add(m && m.name, m && m.userId, svc.name); });
    });
    return out.sort(function (a, b) { return a.name.localeCompare(b.name); });
  };
  // `what` is a consult SERVICE (a string: the server alerts whoever is on
  // call for it now) or a specific PERSON ({ person }: only they are asked,
  // filed under their specialty). `details`: { urgency, reason, callbackNumber }.
  DT.actions.requestConsult = function (patientId, what, details) {
    var person = what && typeof what === "object" ? what.person : null;
    var specialty = person ? person.label : what;
    if (patientId == null || !specialty) return Promise.resolve(null);
    var d = details || (what && typeof what === "object" ? what.details : null) || null;
    var opts = person ? { named: [{ name: person.name, userId: person.userId }], details: d } : { details: d };
    return postConsult(bid(patientId), specialty, opts).then(function (created) {
      var o = consultOutcome(created);
      DT.set(function (s) { s.__toast = consultToast(specialty, o); return s; });
      DT.actions.loadSentConsults();
      rehydrate();
      return o;
    }).catch(function (e) {
      if (moduleRefused(e)) hydrateModules();
      var dup = String((e && e.message) || "") === "already_requested";
      DT.set(function (s) {
        s.__toast = dup ? { tone: "sent", title: specialty + " consult already requested", msg: "That request is still open on this patient — nobody new was alerted." }
          : isNetworkError(e) ? { tone: "rejected", title: specialty + " consult not confirmed", msg: "No connection. Send it again when you're back online — if the first one arrived, nobody is alerted twice." }
          : { tone: "rejected", title: specialty + " consult NOT requested", msg: "Nobody was alerted — " + consultWhy(e) + "." };
        return s;
      });
      rehydrate();
      return null;
    });
  };
  // A consultant accepts/declines a consult request (status: accepted|declined).
  // Optimistically flips the matching consultDetails row, then re-hydrates.
  DT.actions.respondConsult = function (consultId, status, declineReason) {
    if (consultId == null) return;
    // The row flips at once; the confirmation is said only when the SERVER
    // has recorded the answer, and a refusal puts the row back.
    var setStatus = function (to) {
      DT.set(function (s) {
        var flip = function (list) {
          return (list || []).map(function (row) {
            if (!row.consultDetails) return row;
            var cd = row.consultDetails.map(function (c) { return c.id === consultId ? Object.assign({}, c, { status: to }) : c; });
            return Object.assign({}, row, { consultDetails: cd });
          });
        };
        s.board = flip(s.board); s.sent = flip(s.sent);
        // An answered request leaves "Consult requests for you" at once; a
        // refusal brings it back with the re-read.
        // Acknowledged ("will call / see") stays in the list, marked, until
        // it is accepted or declined.
        if (to === "acknowledged") s.myConsults = (s.myConsults || []).map(function (c) { return c.id === consultId ? Object.assign({}, c, { status: "acknowledged" }) : c; });
        else if (to !== "requested") s.myConsults = (s.myConsults || []).filter(function (c) { return c.id !== consultId; });
        return s;
      });
    };
    // Kept so a failed answer puts the request back even when the re-read
    // fails too (offline): "nothing was changed" must be true on screen.
    var removed = (DT.getState().myConsults || []).filter(function (c) { return c.id === consultId; })[0] || null;
    var before = removed ? removed.status || "requested" : "requested";
    setStatus(status);
    var patch = { status: status };
    if (status === "declined" && String(declineReason || "").trim()) patch.declineReason = String(declineReason).trim().slice(0, 200);
    return api("PATCH", "/api/consults/" + consultId, patch).then(function () {
      DT.set(function (s) {
        s.__toast = status === "accepted" ? { tone: "accepted", title: "Consult accepted", msg: "The requester has been told." }
          : status === "acknowledged" ? { tone: "sent", title: "Consult acknowledged", msg: "The requester has been told you will call / see the patient. Accept or decline when you have." }
          : { tone: "rejected", title: "Consult declined", msg: "The requester has been told." };
        return s;
      });
      return rehydrate();
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      setStatus("requested");
      if (before === "acknowledged") DT.set(function (s) { s.myConsults = (s.myConsults || []).map(function (c) { return c.id === consultId ? Object.assign({}, c, { status: "acknowledged" }) : c; }); return s; });
      if (removed && m !== "not_found") DT.set(function (s) {
        if (!(s.myConsults || []).some(function (c) { return c.id === consultId; })) s.myConsults = [removed].concat(s.myConsults || []);
        return s;
      });
      var msg = m === "only_consultant_can_answer" ? "Only the consulted physician can accept or decline. You can cancel this consult or add another."
        : isNetworkError(e) ? "No connection — nothing was changed."
        : m === "not_found" ? "That consult is no longer on the board."
        : m === "already_answered" ? "That consult was already answered."
        : "The server refused it — nothing was changed.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't update consult", msg: msg }; return s; });
      rehydrate();
    });
  };
  // Remove one consult request (DELETE /api/consults/:id) — the board's
  // editors only. The row leaves the screen when the server has removed it.
  DT.actions.removeConsult = function (consultId) {
    if (consultId == null) return Promise.resolve(false);
    return api("DELETE", "/api/consults/" + consultId).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Consult cancelled", msg: "The consultant has been told it was withdrawn." }; return s; });
      DT.actions.loadSentConsults();
      rehydrate();
      return true;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var msg = isNetworkError(e) ? "No connection — nothing was changed."
        : m === "not_found" ? "That consult was already cancelled."
        : m === "forbidden" ? "Your role can't cancel consults."
        : m === "decline_instead" ? "This consult is addressed to you — decline it instead, so the requester gets your answer."
        : m === "not_your_consult" ? "Only the person who requested it, or a director, can cancel a consult."
        : "The server refused it — nothing was changed.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't cancel consult", msg: msg }; return s; });
      rehydrate();
      return false;
    });
  };
  // Self-service password change. Returns a promise so the UI can await + report.
  // Per-user dashboard customization (panel layout + stat-tile layout + custom
  // stats) is synced to the server so the same login shows the same layout on
  // every device. localStorage stays the instant/offline copy; the server is
  // the cross-device source that fills a fresh browser on login.
  //   - dashHydrated gates the saver so the initial server-hydrate never echoes
  //     straight back as a write.
  //   - lastDashSnap is a serialized snapshot; the saver skips when unchanged,
  //     so an unrelated store mutation (a message, the clock) never PATCHes.
  var dashHydrated = false;
  var lastDashSnap = null;
  function dashSnapshot(s) {
    return JSON.stringify({
      dashLayout: s.dashLayout || {},
      statLayout: s.statLayout || {},
      customStats: s.customStats || {},
    });
  }
  var dashSaveTimer = null;
  function scheduleDashSave() {
    if (!dashHydrated) return; // don't save until the server layout has hydrated
    var snap = dashSnapshot(DT.getState());
    if (snap === lastDashSnap) return; // nothing changed since last save/hydrate
    if (dashSaveTimer) return; // a save is already queued
    dashSaveTimer = setTimeout(function () {
      dashSaveTimer = null;
      var st = DT.getState();
      var cur = dashSnapshot(st);
      if (cur === lastDashSnap) return; // coalesced away
      lastDashSnap = cur;
      api("PATCH", "/api/settings/me", {
        key: "dashboardLayout",
        value: { dashLayout: st.dashLayout || {}, statLayout: st.statLayout || {}, customStats: st.customStats || {} },
      }).catch(function () { /* offline: localStorage remains the fallback */ });
    }, 400);
  }
  if (DT.subscribe) DT.subscribe(scheduleDashSave);

  // Personal availability prefs (DND + covering provider). Server-backed via
  // /api/settings (read) and /api/settings/me (write). Also hydrates the
  // cross-device dashboard layout.
  function hydrateMyPrefs() {
    get("/api/settings").then(function (r) {
      if (!r) return;
      DT.set(function (s) {
        if (r.me) s.myPrefs = { dnd: !!r.me.dnd, coveringUserId: r.me.coveringUserId != null ? r.me.coveringUserId : null };
        if (r.org && typeof r.org.messageRetentionDays === "number") s.orgRetentionDays = r.org.messageRetentionDays;
        // The server's word on what the hourly purge does for this org (window,
        // the ops.retention switch, enforced, below the 7-day floor) — the
        // Settings retention card shows THIS, not the dropdown's value.
        if (r.org && r.org.messageRetention && typeof r.org.messageRetention === "object") s.orgRetention = r.org.messageRetention;
        // The STAT sweep's real schedule, for the unacknowledged-STAT
        // countdown (A.CON-MIN-18). Absent → no countdown is shown.
        s.statTimings = r.org && r.org.statRealertMs > 0 && r.org.statEscalateMs > 0
          ? { realertMs: r.org.statRealertMs, escalateMs: r.org.statEscalateMs } : null;
        var dl = r.me && r.me.dashboardLayout;
        if (dl && typeof dl === "object") {
          s.dashLayout = dl.dashLayout || {};
          s.statLayout = dl.statLayout || {};
          s.customStats = dl.customStats || {};
        }
        return s;
      });
      // Mark hydrated AFTER the set (the set's emit ran with dashHydrated still
      // false, so it scheduled no save) and snapshot the now-current layout so
      // the very first real user change is what triggers the first PATCH.
      dashHydrated = true;
      lastDashSnap = dashSnapshot(DT.getState());
    }).catch(function () {});
  }
  // ---- Native shell (mobile-app/: Expo + react-native-webview) --------------
  // The shell appends "DocTurnShell/<version>" to the WebView's user agent and
  // injects window.DocTurnShell = { version, platform } before any script
  // runs. Inside it there is no browser-install UI (the app IS installed) and
  // push goes through the shell (APNs/FCM via Expo): the shell hands its Expo
  // push token to window.__dtShell.pushToken (defined with the notification
  // navigation below) and the page registers it with whoever is signed in
  // through the same POST /api/mobile/device-tokens the PWA uses — so every
  // server call still carries this session's cookie and 401/module handling.
  // The page tells the shell when a session exists / ends ({type:"dt-session"}).
  var SHELL = (function () {
    try {
      var ua = navigator.userAgent || "";
      var m = /DocTurnShell\/([^\s)]+)/.exec(ua);
      var f = window.DocTurnShell;
      if (m) return { version: m[1], platform: (f && f.platform) || (/Android/i.test(ua) ? "android" : "ios") };
      if (f && typeof f === "object" && f.version) return { version: String(f.version), platform: String(f.platform || "") };
    } catch (e) {}
    return null;
  })();
  DT.shell = SHELL; // null in a browser
  function shellPost(msg) {
    try {
      if (SHELL && window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    } catch (e) {}
  }
  // What the shell reported and what the server accepted. The status is
  // "granted" only once POST /api/mobile/device-tokens answered for this
  // account; "denied" when the shell says the OS permission was refused;
  // otherwise "shell" (never a browser state — the one-time "Turn on alerts"
  // card and the Install banner stay away, see AccountSettings / InstallPrompt).
  var shellPush = { status: "shell", token: null, registered: null, posting: null };
  function registerShellToken() {
    if (!SHELL || !shellPush.token || !DT.getState().session) return Promise.resolve();
    var token = shellPush.token;
    if (shellPush.registered === token) return Promise.resolve();
    if (shellPush.posting) return shellPush.posting;
    shellPush.posting = api("POST", "/api/mobile/device-tokens", { token: token, platform: "expo" }).then(function () {
      shellPush.registered = token;
      shellPush.status = "granted";
    }, function () { /* refused (push module off) or offline: the next sign-in / hand-over retries */ }).then(function () { shellPush.posting = null; });
    return shellPush.posting;
  }
  // Sign-out: remove this device's Expo token from the server while the
  // session still exists (the signed-out clinician's wake-ups must stop
  // reaching this phone), the shell counterpart of the Web Push unsubscribe.
  function unregisterShellToken() {
    var token = shellPush.registered;
    shellPush.registered = null;
    if (SHELL && shellPush.status === "granted") shellPush.status = "shell";
    if (!token) return Promise.resolve();
    return withTimeout(rawApi("DELETE", "/api/mobile/device-tokens/" + encodeURIComponent(token)), 3000).catch(function () {});
  }
  var shellSessionState = null;
  if (SHELL && DT.subscribe) DT.subscribe(function () {
    var state = DT.getState().session ? "active" : "ended";
    if (state === shellSessionState || (state === "ended" && shellSessionState === null)) return;
    shellSessionState = state;
    shellPost({ type: "dt-session", v: 1, state: state });
  });
  // ---- Web Push (A.CON-SHO-62, A.CON-NEE-1, A.CON-SHO-68) -------------------
  // Subscribes this browser/PWA so STAT + new-message wake-ups reach a closed
  // phone (content-free payloads; the SW shows a generic title).
  //   - Permission is requested ONLY from an explicit tap (Settings → Turn on,
  //     DT.actions.enablePush). WebKit ignores/denies a prompt outside a user
  //     gesture, and an unprompted dialog after sign-in is easy to dismiss into
  //     a permanent block. Sign-in / reload never prompt.
  //   - When permission was already granted, sign-in silently (re)registers
  //     this device's subscription with the account that is signed in now.
  //   - Sign-out removes it from the server and unsubscribes the device.
  function sameBytes(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function urlB64ToUint8Array(b64) {
    var pad = "=".repeat((4 - (b64.length % 4)) % 4);
    var base = (b64 + pad).replace(/-/g, "+").replace(/_/g, "/");
    var raw = atob(base);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function withTimeout(p, ms) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error("timeout")); }, ms);
      Promise.resolve(p).then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }
  function isIosDevice() {
    try {
      var ua = navigator.userAgent || "";
      return /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    } catch (e) { return false; }
  }
  function isStandalone() {
    try { return (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true; } catch (e) { return false; }
  }
  function pushApisPresent() {
    try { return typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window; } catch (e) { return false; }
  }
  // What the Settings row should say for THIS device:
  //   "granted" | "default" | "denied" — the browser's permission;
  //   "ios-home-screen" — iPhone/iPad Safari tab: Web Push exists only for an
  //                       app added to the Home Screen (iOS 16.4+);
  //   "ios-update"      — Home Screen app on an iOS older than 16.4;
  //   "unsupported"     — no Web Push in this browser.
  DT.pushStatus = function () {
    if (SHELL) return shellPush.status; // "shell" | "granted" | "denied" — see registerShellToken
    if (!pushApisPresent()) return !isIosDevice() ? "unsupported" : isStandalone() ? "ios-update" : "ios-home-screen";
    try { return Notification.permission || "default"; } catch (e) { return "unsupported"; }
  };
  // This page's service-worker registration. `waitForReady` also waits for a
  // registration still being installed (subscribing needs one); sign-out does
  // not — no registration means no subscription to remove.
  function swRegistration(ms, waitForReady) {
    var sw = navigator.serviceWorker;
    return withTimeout(sw.getRegistration ? sw.getRegistration() : sw.ready, ms)
      .then(function (reg) { return reg || (waitForReady ? withTimeout(sw.ready, ms) : null); });
  }
  // Create (or reuse) this device's subscription and register it with the
  // signed-in account. Only ever called with permission already granted.
  function subscribePush() {
    return Promise.all([swRegistration(10000, true), api("GET", "/api/push/vapid-key")]).then(function (r) {
      var reg = r[0], key = r[1] && r[1].key;
      if (!reg || !reg.pushManager || !key) throw new Error("push_unavailable");
      var want = urlB64ToUint8Array(key);
      var subscribe = function () { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want }); };
      return reg.pushManager.getSubscription().then(function (existing) {
        if (!existing) return subscribe();
        // A subscription made under a key this server no longer signs with
        // (keys changed, or a demo database was reset) can never be delivered
        // to: the push service refuses it. Replace it with one for the
        // current key (findings 58 / 94). Unknown key (an older browser that
        // does not expose it) → keep it; the server drops it if refused.
        var have = existing.options && existing.options.applicationServerKey;
        if (!have || sameBytes(new Uint8Array(have), want)) return existing;
        return Promise.resolve(existing.unsubscribe()).catch(function () {}).then(subscribe);
      });
    }).then(function (sub) {
      if (!sub) throw new Error("push_unavailable");
      return api("POST", "/api/mobile/device-tokens", { token: JSON.stringify(sub), platform: "webpush" });
    });
  }
  // Automatic path (sign-in, reload): no prompt, ever.
  function ensurePushSubscription() {
    if (SHELL) { registerShellToken(); return; } // a token handed before sign-in is registered now
    try {
      if (!pushApisPresent() || Notification.permission !== "granted") return;
      subscribePush().catch(function () { /* push is optional */ });
    } catch (e) { /* older browsers */ }
  }
  // Gesture path: call straight from the click handler — requestPermission must
  // be the first thing that happens (no await before it) for WebKit to accept
  // it. Resolves to the resulting DT.pushStatus() (or "error").
  DT.actions.enablePush = function () {
    // In the shell the OS permission is the shell's to ask (it does so when the
    // session starts); this just asks it again and reports what it last said.
    if (SHELL) { shellPost({ type: "dt-push", v: 1, action: "request" }); return Promise.resolve(DT.pushStatus()); }
    if (!pushApisPresent()) return Promise.resolve(DT.pushStatus());
    if (Notification.permission === "denied") return Promise.resolve("denied");
    var asked;
    try {
      asked = new Promise(function (resolve) {
        // Older Safari takes a callback and returns undefined; newer engines
        // return a promise (and may also call the callback).
        var r = Notification.requestPermission(function (p) { resolve(p); });
        if (r && typeof r.then === "function") r.then(resolve, function () { resolve(Notification.permission); });
      });
    } catch (e) { return Promise.resolve("error"); }
    return asked.then(function (perm) {
      if ((perm || Notification.permission) !== "granted") return DT.pushStatus();
      return subscribePush().then(function () { return "granted"; }, function () { return "error"; });
    });
  };
  // Sign-out: remove this device's subscription from the server (while the
  // session still exists) and unsubscribe it, so the signed-out clinician's
  // wake-ups stop reaching this device (A.CON-SHO-68). Resolves either way.
  function unsubscribePushForLogout() {
    if (SHELL) return unregisterShellToken(); // no Web Push subscription inside the shell
    if (!pushApisPresent()) return Promise.resolve();
    return swRegistration(2000, false).then(function (reg) {
      return reg && reg.pushManager ? reg.pushManager.getSubscription() : null;
    }).then(function (sub) {
      if (!sub) return;
      var token = JSON.stringify(sub);
      return withTimeout(rawApi("DELETE", "/api/mobile/device-tokens/" + encodeURIComponent(token)), 3000)
        .catch(function () { /* offline: the unsubscribe below still kills the endpoint (push service answers 410, the server prunes it) */ })
        .then(function () { return sub.unsubscribe(); });
    }).catch(function () {});
  }
  // Director ops report (assignments latency, consult response, message volume).
  function hydrateOpsReport() {
    get("/api/reports/ops").then(function (r) {
      if (r) DT.set(function (s) { s.opsReport = r; return s; });
    }).catch(function () {});
  }
  // The toast is the SERVER's word: the PATCH answers with what the hourly
  // purge will now do (retention: {days, moduleEnabled, enforced,
  // belowRecommendedFloor, minimumRecommendedDays}). A window is only ever
  // described as deleting messages when the server says it is enforced; with
  // ops.retention off the server refuses a new window (404 module_disabled) and
  // the old value is put back (A.CON-SHO-23 / A.CON-SHO-37).
  function retentionToast(days, r) {
    if (!(days > 0)) return { tone: "accepted", title: "Retention updated", msg: "Messages are kept indefinitely." };
    if (r && r.enforced === false) {
      return { tone: "rejected", title: "Saved — not enforced", msg: "The message retention purge is switched off for your organization, so nothing is deleted; messages are kept indefinitely." };
    }
    var msg = "Messages older than " + days + " day" + (days === 1 ? "" : "s") + " are permanently deleted by the hourly purge.";
    if (r && r.belowRecommendedFloor) msg += " That is below the " + (r.minimumRecommendedDays || 7) + "-day minimum the compliance monitor expects.";
    return { tone: "accepted", title: "Retention updated", msg: msg };
  }
  DT.actions.setOrgRetention = function (days) {
    var want = Number(days) || 0;
    var prev = DT.getState().orgRetentionDays;
    DT.set(function (s) { s.orgRetentionDays = want; return s; });
    return api("PATCH", "/api/settings/org", { key: "messageRetentionDays", value: want })
      .then(function (res) {
        var r = res && res.retention && typeof res.retention === "object" ? res.retention : null;
        DT.set(function (s) {
          if (r) { s.orgRetention = r; s.orgRetentionDays = typeof r.days === "number" ? r.days : want; }
          s.__toast = retentionToast(want, r);
          return s;
        });
      })
      .catch(function (e) {
        // Refused: show the window the server is still applying, and why.
        var off = moduleRefused(e);
        DT.set(function (s) {
          s.orgRetentionDays = prev;
          s.__toast = { tone: "rejected", title: "Not saved", msg: off
            ? "The message retention purge is switched off for your organization, so no retention window can be set; messages are kept indefinitely."
            : e && e.status === 403 ? "Only a director can change this."
            : "Couldn't update retention." };
          return s;
        });
        if (off) refreshModulesAfterRefusal();
      });
  };
  // A personal preference (DND, covering provider, away message) is shown
  // only once the server has stored it: the PATCH first, then the screen. A
  // refused / failed save leaves the screen on what the server still applies
  // — so "Do not disturb off" is never shown while the server keeps routing
  // to the covering provider (A.CON comms-account #15). Resolves true/false.
  DT.actions.setMyPref = function (key, value) {
    return api("PATCH", "/api/settings/me", { key: key, value: value }).then(function () {
      DT.set(function (s) { var p = Object.assign({}, s.myPrefs); p[key] = value; s.myPrefs = p; return s; });
      return true;
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Setting not saved", msg: (isNetworkError(e) ? "Couldn\u2019t reach the server" : "The server refused it") + " — nothing changed." }; return s; });
      return false;
    });
  };
  // Forced change complete: lift the hold and boot the session the same way a
  // plain login would (the user was parked on the change-password screen).
  DT.actions.passwordChangeDone = function () {
    pwChangeFlagged = false;
    return get("/api/user").then(function (u) {
      DT.set(function (s) { s.passwordChangeRequired = !!u.mustChangePassword; s.mfaEnrollmentRequired = !!u.mfaEnrollmentRequired; return s; });
      if (u.mustChangePassword) return u; // server still says no — stay parked
      // Real-patient mode: a new director next sets up two-step sign-in
      // (finding 82) — park on that screen; mfaEnrollmentDone() boots the rest.
      mfaFlagged = !!u.mfaEnrollmentRequired;
      if (u.mfaEnrollmentRequired) return u;
      return bootSession(u);
    });
  };
  DT.actions.changePassword = function (currentPassword, newPassword) {
    return api("PATCH", "/api/account/password", { currentPassword: currentPassword, newPassword: newPassword })
      .then(function () {
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Password updated", msg: "Use your new password next time you sign in." }; return s; });
        return { ok: true };
      })
      .catch(function (e) {
        var m = String((e && e.message) || "");
        var msg = /weak/.test(m) ? "Use at least 8 characters." : /wrong/.test(m) ? "Current password is incorrect." : "Couldn't update password.";
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Password not changed", msg: msg }; return s; });
        return { ok: false, error: msg };
      });
  };
  // ── My devices + remote wipe ────────────────────────────────────────────────
  // The person's own sessions + push devices (Settings → My devices), the
  // self-service sign-outs, and the administrator's remote wipe of a lost or
  // stolen device (People view). The server enforces all of it; these just
  // drive the UI and re-read the truth.
  DT.actions.loadMyDevices = function () {
    DT.set(function (s) { s.myDevicesLoading = true; return s; });
    return get("/api/account/devices").then(function (d) {
      DT.set(function (s) { s.myDevices = d; s.myDevicesLoading = false; return s; });
      return d;
    }).catch(function () {
      DT.set(function (s) { s.myDevicesLoading = false; return s; });
    });
  };
  DT.actions.signOutDevice = function (sidHash) {
    return api("POST", "/api/account/devices/revoke", { sidHash: sidHash })
      .then(function () {
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Device signed out", msg: "That device will be asked to sign in again." }; return s; });
        return DT.actions.loadMyDevices();
      })
      .catch(function () {
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't sign that device out", msg: "Try again." }; return s; });
      });
  };
  DT.actions.signOutOtherDevices = function () {
    return api("POST", "/api/account/devices/revoke-all", {})
      .then(function (r) {
        var n = (r && r.sessionsEnded) || 0;
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Signed out everywhere else", msg: n ? (n + " other session(s) ended.") : "No other sessions were signed in." }; return s; });
        return DT.actions.loadMyDevices();
      })
      .catch(function () {
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't sign your other devices out", msg: "Try again." }; return s; });
      });
  };
  // Administrator (director for their hospital; operator via people.support):
  // revoke every session of the person AND delete their push/device tokens.
  DT.actions.wipeUserDevices = function (userId, name) {
    return api("POST", "/api/accounts/" + Number(userId) + "/devices/wipe", {})
      .then(function (r) {
        var ended = (r && r.sessionsEnded) || 0;
        var pushed = (r && r.pushDevicesRemoved) || 0;
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Devices wiped" + (name ? " — " + name : ""), msg: ended + " session(s) ended and " + pushed + " push device(s) removed. They must sign in again." }; return s; });
        return { ok: true };
      })
      .catch(function (e) {
        var msg = e && e.body && e.body.error === "operator_forbidden" ? (e.body.message || "Your role can't do this.")
          : e && e.status === 404 ? "That person isn't in your hospital."
          : "Couldn't wipe that person's devices.";
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not wiped", msg: msg }; return s; });
        return { ok: false };
      });
  };
  DT.actions.decline = function (id) {
    var row = (DT.getState().pending || []).find(function (x) { return x.id === id; });
    if (row && row.onBehalfOf) {
      // The server lets only the attending decline their own request.
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Only " + row.onBehalfOf.name + " can decline this", msg: "You can accept it for them; nothing was sent." }; return s; });
      return Promise.resolve(false);
    }
    DT.set(function (s) {
      s.pending = (s.pending || []).filter(function (x) { return x.id !== id; }); // drop from Incoming immediately
      return s;
    });
    return api("PATCH", "/api/assignments/" + id + "/reject").then(function () {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Declined — re-routing", msg: "Sent to the next provider." }; return s; });
      return rehydrate();
    }).catch(function (e) { assignmentRefused(e, "decline"); });
  };

  // ER re-routes a patient they sent to a different hospitalist. Hits the real
  // backend so the new provider actually receives it (and the ER board updates).
  // The ER row's shown state → the state the server must still be in for a
  // move or withdrawal (a stale screen never undoes what happened since).
  var SENT_SEEN = { sent: "pending", declined: "rejected", expired: "expired" };
  // An ACCEPTED patient is not the ER's to move (a hospitalist director's
  // decision); the row offers no control for it and the server refuses it.
  DT.actions.reassignSent = function (sentId, providerName) {
    var st = DT.getState();
    var item = (st.sent || []).find(function (x) { return x.id === sentId; });
    var prov = (st.providers || []).find(function (p) { return p.name === providerName; });
    var seen = item ? SENT_SEEN[item.status] : null;
    if (item && item.status === "held" && prov) {
      return api("POST", "/api/assignments", { patientId: item.patientId, mode: "manual", hospitalistId: bid(prov.id) })
        .then(rehydrate)
        .then(function () { DT.set(function (s) { s.__toast = { tone: "sent", title: "Sent to " + providerName, msg: "Awaiting their accept." }; return s; }); })
        .catch(function (e) {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't send", msg: isNetworkError(e) ? "No connection — nothing changed." : "The server refused it. Someone may already have sent this patient — your board has been refreshed." }; return s; });
          rehydrate();
        });
    }
    if (!item || item.backendId == null || !prov || !seen) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't re-route", msg: item && item.status === "accepted" ? "This patient was accepted. Only a hospitalist director can move them." : "This patient has no request to move." }; return s; });
      return;
    }
    api("PATCH", "/api/assignments/" + item.backendId + "/reassign", { hospitalistId: bid(prov.id), expectedStatus: seen })
      .then(rehydrate)
      .then(function () { DT.set(function (s) { s.__toast = { tone: "sent", title: "Re-routed to " + providerName, msg: "Sent to their queue." }; return s; }); })
      .catch(function (e) {
        var m = String((e && e.message) || "");
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't re-route", msg: isNetworkError(e) ? "No connection — nothing changed." : (m || "Try again.") }; return s; });
        rehydrate();
      });
  };

  // Withdraw a request still waiting for an answer (the patient went home,
  // left, or was entered by mistake). The ER physician's own, or any for the
  // ER director / a director. The hospitalist is told; the patient leaves the
  // boards (a director can undo it from Discharged).
  DT.actions.withdrawSent = function (sentId) {
    var item = (DT.getState().sent || []).find(function (x) { return x.id === sentId; });
    if (item && item.status === "held") {
      return api("POST", "/api/patients/" + Number(item.patientId) + "/withdraw-held").then(function () {
        DT.set(function (s) { s.__toast = { tone: "sent", title: "Patient withdrawn", msg: "They are off the board. Nobody had been asked." }; return s; });
        rehydrate();
        return true;
      }, function (e) {
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't withdraw", msg: isNetworkError(e) ? "No connection — nothing changed." : "Someone may already have sent this patient — your board has been refreshed." }; return s; });
        rehydrate();
        return false;
      });
    }
    if (!item || item.backendId == null || item.status !== "sent") return Promise.resolve(false);
    return api("PATCH", "/api/assignments/" + item.backendId + "/withdraw").then(function () {
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Request withdrawn", msg: "The hospitalist has been told it is no longer needed." }; return s; });
      rehydrate();
      return true;
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't withdraw", msg: isNetworkError(e) ? "No connection — nothing changed." : String((e && e.message) || "Reload and try again.") }; return s; });
      rehydrate();
      return false;
    });
  };

  // The sending ER physician corrects room, complaint or ESI while the
  // request waits (PATCH /api/patients/:id; refused once it is accepted).
  DT.actions.editSentPatient = function (sentId, patch) {
    var item = (DT.getState().sent || []).find(function (x) { return x.id === sentId; });
    if (!item || item.patientId == null) return Promise.resolve(false);
    var body = {};
    if (patch.room != null && String(patch.room).trim()) body.roomNumber = String(patch.room).trim();
    if (patch.complaint != null && String(patch.complaint).trim()) body.issueSummary = String(patch.complaint).trim();
    if (patch.acuity) body.acuity = Number(patch.acuity);
    if (!Object.keys(body).length) return Promise.resolve(false);
    return api("PATCH", "/api/patients/" + item.patientId, body).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Patient details updated", msg: "The hospitalist sees the change on their request." }; return s; });
      rehydrate();
      return true;
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't save the change", msg: isNetworkError(e) ? "No connection — nothing changed." : String((e && e.body && e.body.message) || (e && e.status === 403 ? "You can change only your own patient's room, complaint and ESI." : "Reload and try again.")) }; return s; });
      return false;
    });
  };

  // Director / ER director re-routes a board patient's pending assignment.
  DT.actions.reassignBoard = function (rowId, providerName) {
    var st = DT.getState();
    var row = (st.board || []).find(function (b) { return b.id === rowId; });
    var prov = (st.providers || []).find(function (p) { return p.name === providerName; });
    // A patient that was never routed (e.g. its routing failed when it was
    // added): "Assign…" routes it to that provider now.
    if (row && row.assignmentId == null && row.patientId != null && prov) {
      return api("POST", "/api/assignments", { patientId: row.patientId, mode: "manual", hospitalistId: bid(prov.id) })
        .then(rehydrate)
        .then(function () { DT.set(function (s) { s.__toast = { tone: "sent", title: "Sent to " + providerName, msg: "Awaiting their accept." }; return s; }); })
        .catch(function (e) {
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't assign", msg: isNetworkError(e) ? "No connection — nothing changed." : e && e.status === 403 ? "Your role can't route admissions." : "The server refused it." }; return s; });
          rehydrate();
        });
    }
    var seen = row ? BOARD_SEEN[row.status] : null;
    if (!row || row.assignmentId == null || !prov || !seen) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't reassign", msg: "This patient has no active assignment to reassign." }; return s; });
      return;
    }
    // The state this screen showed goes with the move: if the request was
    // accepted (or declined) since, the server refuses instead of undoing it.
    api("PATCH", "/api/assignments/" + row.assignmentId + "/reassign", { hospitalistId: bid(prov.id), expectedStatus: seen })
      .then(rehydrate)
      .then(function () { DT.set(function (s) { s.__toast = { tone: "sent", title: "Reassigned to " + providerName, msg: seen === "accepted" ? "Both hospitalists have been told." : "They've been notified." }; return s; }); })
      .catch(function (e) {
        var m = String((e && e.message) || "");
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't reassign", msg: isNetworkError(e) ? "No connection — nothing changed." : (m || "Try again.") }; return s; });
        rehydrate();
      });
  };

  // A board row's derived status → the assignment state it stands for.
  var BOARD_SEEN = { pending: "pending", assigned: "accepted", admitted: "accepted", rejected: "rejected", declined: "rejected", expired: "expired", cancelled: "cancelled" };
  // Director's "Cancel request" on the Patient board: the request ends and the
  // patient waits again for someone to send it. Only from the state shown.
  DT.actions.cancelBoardRequest = function (rowId) {
    var row = (DT.getState().board || []).find(function (b) { return b.id === rowId; });
    var seen = row ? BOARD_SEEN[row.status] : null;
    if (!row || row.assignmentId == null || (seen !== "pending" && seen !== "accepted")) return Promise.resolve(false);
    return api("PATCH", "/api/assignments/" + row.assignmentId + "/cancel", { expectedStatus: seen }).then(function () {
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Request cancelled", msg: seen === "accepted" ? "The hospitalist has been told. The patient is waiting to be sent again." : "The patient is waiting to be sent again." }; return s; });
      rehydrate();
      return true;
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't cancel", msg: isNetworkError(e) ? "No connection — nothing changed." : String((e && e.message) || "Reload and try again.") }; return s; });
      rehydrate();
      return false;
    });
  };

  // Persist the director's Settings controls to the server: auto-reassign and
  // the STAT SMS fallback are org settings; the assignment timeout is the
  // org's config (each new assignment's expiry is computed from
  // organizations.assignment_timeout_min, services/assignments.ts).
  // Shift-type names stay a local display aid.
  // The change shows at once, but a refusal (403 for an ER director, a
  // failed save, an out-of-range timeout) puts back the value the SERVER
  // holds and says why — the screen never shows a setting the server is not
  // applying.
  var origSetSetting = DT.actions.setSetting;
  var timeoutTimer = null;
  var consultTimers = {};
  var lastServerTimeout = null; // the timeout the server last confirmed (hydrate / PATCH)
  var ORG_SETTING_KEYS = { autoReassign: "autoReassignOnDecline", statSmsFallback: "statSmsFallback" };
  DT.actions.setSetting = function (key, value) {
    if (ORG_SETTING_KEYS[key]) {
      var prev = (DT.getState().settings || {})[key];
      api("PATCH", "/api/settings/org", { key: ORG_SETTING_KEYS[key], value: !!value }).catch(function (e) {
        if (origSetSetting) origSetSetting(key, prev);
        DT.set(function (s) {
          s.__toast = { tone: "rejected", title: "Not saved", msg: e && e.status === 403 ? "Only a director can change this." : "Try again." };
          return s;
        });
      });
    }
    if (key === "consultRealert" || key === "consultEscalate") {
      // The unanswered-consult timings (org settings, PATCH /api/org/config).
      // Debounced; a refusal puts back what the SERVER holds and says why.
      if (consultTimers[key]) clearTimeout(consultTimers[key]);
      var cMin = Number(value);
      var cRestore = function () { if (lastConsultTimings && origSetSetting) origSetSetting(key, lastConsultTimings[key]); };
      consultTimers[key] = setTimeout(function () {
        consultTimers[key] = null;
        var max = key === "consultRealert" ? 120 : 240;
        if (!(cMin >= 1 && cMin <= max)) {
          cRestore();
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: "Enter 1–" + max + " minutes." }; return s; });
          return;
        }
        var patch = key === "consultRealert" ? { consultRealertMin: Math.round(cMin) } : { consultEscalateMin: Math.round(cMin) };
        api("PATCH", "/api/org/config", patch).then(function (r) {
          lastConsultTimings = { consultRealert: r.consultRealertMin, consultEscalate: r.consultEscalateMin };
          if (origSetSetting) { origSetSetting("consultRealert", r.consultRealertMin); origSetSetting("consultEscalate", r.consultEscalateMin); }
          DT.set(function (s) {
            s.consultTimings = { realertMin: r.consultRealertMin, escalateMin: r.consultEscalateMin };
            s.__toast = { tone: "accepted", title: "Unanswered-consult timing saved", msg: "Re-alert after " + r.consultRealertMin + " min; requester and directors told after " + r.consultEscalateMin + " min." };
            return s;
          });
        }).catch(function (e) {
          cRestore();
          var m = String((e && e.message) || "");
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: m === "escalate_before_realert" ? "Telling the requester can't come before re-alerting the consultant." : (e && e.status === 403) ? "Only a director can change it." : "Try again." }; return s; });
        });
      }, 700);
    }
    if (key === "timeout") {
      // Debounced: typing "15" must not save "1" first.
      if (timeoutTimer) clearTimeout(timeoutTimer);
      var minutes = Number(value);
      var restore = function () { if (lastServerTimeout != null && origSetSetting) origSetSetting("timeout", lastServerTimeout); };
      timeoutTimer = setTimeout(function () {
        timeoutTimer = null;
        if (!(minutes >= 1 && minutes <= 120)) {
          restore();
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Timeout not saved", msg: "Enter 1–120 minutes." }; return s; });
          return;
        }
        api("PATCH", "/api/org/config", { assignmentTimeoutMin: Math.round(minutes) }).then(function (r) {
          lastServerTimeout = r && typeof r.assignmentTimeoutMin === "number" ? r.assignmentTimeoutMin : Math.round(minutes);
          if (origSetSetting) origSetSetting("timeout", lastServerTimeout);
          DT.set(function (s) { s.__toast = { tone: "accepted", title: "Assignment timeout saved", msg: lastServerTimeout + " minutes" }; return s; });
        }).catch(function (e) {
          restore();
          DT.set(function (s) { s.__toast = { tone: "rejected", title: "Timeout not saved", msg: (e && e.status === 403) || String((e && e.message) || "") === "forbidden" ? "Only a director can change it." : "Try again." }; return s; });
        });
      }, 700);
    }
    if (origSetSetting) return origSetSetting(key, value);
  };

  // Why the server refused an org-admin write, in words (never "check the form"
  // for a refusal that has nothing to do with the form).
  function adminRefusal(e, fallback) {
    if (isNetworkError(e)) return "No connection — nothing was saved.";
    var code = String((e && e.message) || "");
    if (e && e.status === 404 && code === "module_disabled") {
      var mod = (e.body && e.body.module) || "";
      return mod === "platform.appearance" ? "Appearance is switched off for your organization by the DocTurn operator."
        : mod === "routing.consults" ? "Consult services are switched off for your organization by the DocTurn operator."
        : "This feature is switched off for your organization.";
    }
    if (e && e.status === 403) return fallback && fallback.forbidden ? fallback.forbidden : "Your role can't change this.";
    return (fallback && fallback[code]) || (fallback && fallback.other) || "Try again.";
  }

  // ---- Directory → Consult services (server: /api/org/consult-services) ----
  // Every edit is ONE item-level server call: the server applies it to the
  // org's CURRENT catalog under a lock and answers with the whole list, which
  // is what the screen then shows. So a confirmation follows the server's
  // answer, a failure changes nothing on screen and says so, and an edit can
  // never delete a service another admin added meanwhile (the old whole-list
  // PATCH from a sign-in-time copy did — A.CON org-admin #9/#10).
  function applyCatalog(r) {
    if (!r || !Array.isArray(r.services)) return;
    DT.set(function (s) {
      s.consultServices = r.services;
      if (typeof r.version === "number") s.consultServicesVersion = r.version;
      return s;
    });
  }
  var CONSULT_WHY = {
    forbidden: "Your role can't change consult services.",
    duplicate_name: "A consult service with that name already exists.",
    duplicate_member: "That PA/NP is already listed under this service.",
    not_found: "That service or person was already removed — the list has been refreshed.",
    validation_error: "Enter a name (up to 80 characters).",
    other: "The server didn't save it. Try again.",
  };
  function consultCall(method, path, body, okToast) {
    return api(method, path, body).then(function (r) {
      applyCatalog(r);
      if (okToast) DT.set(function (s) { s.__toast = okToast(r); return s; });
      return true;
    }).catch(function (e) {
      var why = adminRefusal(e, CONSULT_WHY);
      if (e && e.status === 404) DT.actions.loadConsultServices();
      if (e && e.status === 404 && String(e.message) === "module_disabled") hydrateModules();
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: why }; return s; });
      return false;
    });
  }
  DT.actions.loadConsultServices = function () {
    return get("/api/org/consult-services").then(function (r) {
      applyCatalog({ services: (r && Array.isArray(r.services)) ? r.services : [], version: r && typeof r.version === "number" ? r.version : 0 });
      return true;
    }).catch(function () { return false; });
  };
  // ── critical results (module results.critical) ──────────────────────────────
  // The responsible clinician's must-acknowledge list, and the oversight board.
  // Content-free WS frames (below) re-read this; the value is fetched on open.
  DT.actions.loadCriticalResults = function () {
    var role = (DT.getState().session || {}).role;
    if (!role || role === "developer") return Promise.resolve(false);
    if (DT.moduleOn && !DT.moduleOn("results.critical")) {
      DT.set(function (s) { s.criticalResults = null; s.criticalResultsBoard = null; return s; });
      return Promise.resolve(false);
    }
    var oversight = role === "director" || role === "er_director";
    return Promise.all([
      get("/api/results/critical/inbox").catch(function () { return null; }),
      oversight ? get("/api/results/critical/board").catch(function () { return null; }) : Promise.resolve(null),
    ]).then(function (r) {
      var inbox = r[0], board = r[1];
      DT.set(function (s) {
        if (inbox && Array.isArray(inbox.results)) s.criticalResults = inbox.results;
        if (board) s.criticalResultsBoard = board;
        return s;
      });
      return true;
    }).catch(function () { return false; });
  };
  // The value and note are PHI: fetched only when the clinician opens the item
  // (an audited server read), never kept in the list or in storage.
  DT.actions.loadCriticalResultDetail = function (id) {
    return get("/api/results/critical/" + encodeURIComponent(id)).catch(function () { return null; });
  };
  DT.actions.acknowledgeCriticalResult = function (id) {
    return api("POST", "/api/results/critical/" + encodeURIComponent(id) + "/ack", {}).then(function () {
      DT.actions.loadCriticalResults();
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Critical result acknowledged", msg: "It is cleared from the outstanding list." }; return s; });
      return true;
    }).catch(function (e) {
      if (e && e.status === 404 && String(e.message) === "module_disabled") hydrateModules();
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not acknowledged", msg: (e && e.status === 403) ? "This result is not addressed to you." : "Try again." }; return s; });
      return false;
    });
  };
  // A labeled simulated injection (director/ER director/developer): the one
  // ingress shipped here — "simulated — not a live feed". A real HL7v2/FHIR
  // feed is connected per deployment behind credentials and a BAA.
  DT.actions.simulateCriticalResult = function (body) {
    return api("POST", "/api/results/critical/simulate", body || {}).then(function (r) {
      DT.actions.loadCriticalResults();
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Simulated critical result injected", msg: "simulated — not a live feed. Routed to the responsible clinician." }; return s; });
      return r;
    }).catch(function (e) {
      if (e && e.status === 404 && String(e.message) === "module_disabled") hydrateModules();
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not injected", msg: (e && e.status === 403) ? "Only a director can inject a simulated result." : "Check the fields and try again." }; return s; });
      return null;
    });
  };

  var CS = "/api/org/consult-services";
  function csPath(id) { return CS + "/" + encodeURIComponent(id); }
  DT.actions.addConsultService = function (name) {
    var nm = String(name || "").trim();
    if (!nm) return Promise.resolve(false);
    return consultCall("POST", CS, { name: nm }, function (r) {
      return { tone: "accepted", title: "Consult service added", msg: ((r && r.service && r.service.name) || nm) + " is now available in ER intake." };
    });
  };
  DT.actions.renameConsultService = function (id, name) {
    var nm = String(name || "").trim();
    if (!nm) return Promise.resolve(false);
    return consultCall("PATCH", csPath(id), { name: nm }, null);
  };
  DT.actions.setConsultOnCall = function (id, onCall) {
    var body = { onCall: onCall && onCall.name ? { name: String(onCall.name), avatar: onCall.avatar ? String(onCall.avatar).slice(0, 4) : undefined } : null };
    if (body.onCall && !body.onCall.avatar) delete body.onCall.avatar;
    return consultCall("PATCH", csPath(id), body, null);
  };
  // The service's backup (an unanswered consult is sent on to them) and its
  // phone line (shown wherever nobody could be alerted).
  DT.actions.setConsultServiceInfo = function (id, info) {
    var body = {};
    if (info && info.backup !== undefined) body.backup = info.backup && info.backup.name ? { name: String(info.backup.name) } : null;
    if (info && info.phone !== undefined) body.phone = String(info.phone || "");
    if (!Object.keys(body).length) return Promise.resolve(false);
    return consultCall("PATCH", csPath(id), body, null);
  };
  DT.actions.addConsultMember = function (serviceId, member) {
    if (!member || !member.name) return Promise.resolve(false);
    var body = { name: String(member.name), role: member.role || "NP" };
    if (member.avatar) body.avatar = String(member.avatar).slice(0, 4);
    return consultCall("POST", csPath(serviceId) + "/members", body, null);
  };
  DT.actions.removeConsultMember = function (serviceId, memberId) {
    return consultCall("DELETE", csPath(serviceId) + "/members/" + encodeURIComponent(memberId), null, null);
  };
  DT.actions.removeConsultService = function (id) {
    return consultCall("DELETE", csPath(id), null, function () {
      return { tone: "sent", title: "Consult service removed", msg: "It's no longer offered in ER intake." };
    });
  };

  // ---- Settings → Appearance: the ORGANIZATION's theme ---------------------
  // PATCH /api/org/preferences { theme } with ONLY the keys that changed (the
  // server merges them, so two admins never undo each other). The change shows
  // at once as a preview; the server's answer decides: a refusal (the
  // platform.appearance module switched off → 404, a 403, a failure) puts back
  // the theme the server holds and says why — it never stays on screen as if
  // applied (A.CON org-admin #8). Edits are batched (typing a name is one save).
  var THEME_KEYS = ["appName", "accent", "radius", "sidebar", "contentWidth", "palette"];
  var THEME_DEFAULTS = { appName: "DocTurn", accent: "#2563EB", radius: 8, sidebar: "expanded", contentWidth: "standard", palette: "classic" };
  var serverTheme = null;   // the theme the server last confirmed (hydrate / PATCH)
  var themePending = {};    // changed keys not sent yet
  var themeTimer = null;
  var themeSeq = 0;         // the newest request; only its answer settles the screen
  function pickTheme(t) {
    var out = {};
    if (!t || typeof t !== "object") return out;
    THEME_KEYS.forEach(function (k) { if (t[k] !== undefined && t[k] !== null) out[k] = t[k]; });
    return out;
  }
  function themeOf(t) { return Object.assign({}, THEME_DEFAULTS, pickTheme(t)); }
  var THEME_WHY = { forbidden: "Your role can't change your organization's appearance.", validation_error: "That value isn't allowed.", other: "The server didn't save it. Try again." };
  function flushTheme() {
    themeTimer = null;
    var body = themePending; themePending = {};
    if (!Object.keys(body).length) return Promise.resolve(true);
    var seq = ++themeSeq;
    return api("PATCH", "/api/org/preferences", { theme: body }).then(function (r) {
      serverTheme = themeOf(Object.assign({}, serverTheme || THEME_DEFAULTS, (r && r.theme) || body));
      if (seq === themeSeq && !themeTimer) {
        DT.set(function (s) { s.theme = Object.assign({}, s.theme, serverTheme); s.themeSave = { state: "saved", at: Date.now() }; return s; });
      }
      return true;
    }).catch(function (e) {
      var why = adminRefusal(e, THEME_WHY);
      if (e && e.status === 404 && String(e.message) === "module_disabled") hydrateModules();
      DT.set(function (s) {
        if (seq === themeSeq && !themeTimer) {
          s.theme = Object.assign({}, s.theme, serverTheme || THEME_DEFAULTS);
          s.themeSave = { state: "error", msg: why };
        }
        s.__toast = { tone: "rejected", title: "Appearance not saved", msg: why };
        return s;
      });
      return false;
    });
  }
  DT.actions.setTheme = function (patch) {
    var clean = pickTheme(patch);
    if (!Object.keys(clean).length) return;
    Object.assign(themePending, clean);
    DT.set(function (s) { s.theme = Object.assign({}, s.theme, clean); s.themeSave = { state: "saving" }; return s; });
    if (themeTimer) clearTimeout(themeTimer);
    themeTimer = setTimeout(flushTheme, 450);
  };
  // "Reset to defaults": the org theme goes back to the defaults ON THE SERVER
  // (for everyone), and this device's navigation layout is reset. Nothing
  // changes — and the toast says so — unless the server accepted it.
  DT.actions.resetLayout = function (role) {
    if (themeTimer) { clearTimeout(themeTimer); themeTimer = null; }
    themePending = {};
    var seq = ++themeSeq;
    return api("PATCH", "/api/org/preferences", { theme: Object.assign({}, THEME_DEFAULTS) }).then(function (r) {
      serverTheme = themeOf((r && r.theme) || THEME_DEFAULTS);
      DT.set(function (s) {
        if (seq === themeSeq) { s.theme = Object.assign({}, s.theme, serverTheme); s.themeSave = { state: "saved", at: Date.now() }; }
        var hid = {}; hid[role] = []; var ord = {}; ord[role] = null;
        s.navHidden = Object.assign({}, s.navHidden, hid);
        s.navOrder = Object.assign({}, s.navOrder, ord);
        s.__toast = { tone: "accepted", title: "Appearance reset", msg: "Your organization's theme is back to the defaults for everyone; this device's navigation layout is reset too." };
        return s;
      });
      return true;
    }).catch(function (e) {
      var why = adminRefusal(e, THEME_WHY);
      if (e && e.status === 404 && String(e.message) === "module_disabled") hydrateModules();
      DT.set(function (s) {
        if (seq === themeSeq) s.theme = Object.assign({}, s.theme, serverTheme || THEME_DEFAULTS);
        s.__toast = { tone: "rejected", title: "Appearance not reset", msg: why + " Nothing was changed." };
        return s;
      });
      return false;
    });
  };

  // ---- self-registration + director/ER-director approval queue -------------
  // Public: anyone with an org code can request an account (no session needed).
  DT.actions.register = function (data) {
    return rawApi("POST", "/api/register", {
      orgCode: data.orgCode, username: data.username, password: data.password,
      displayName: data.displayName, requestedRole: data.role || "hospitalist",
    });
  };
  function hydrateRegistrations() {
    return get("/api/registrations").then(function (rows) {
      DT.set(function (s) { s.registrations = rows || []; return s; });
    }).catch(function () {});
  }
  DT.actions.refreshRegistrations = hydrateRegistrations;
  DT.actions.approveRegistration = function (id) {
    return api("POST", "/api/registrations/" + id + "/approve").then(function () {
      hydrateRegistrations(); rehydrate();
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Registration approved", msg: "The account is now active." }; return s; });
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't approve", msg: String((e && e.message) || "Try again.") }; return s; });
    });
  };
  DT.actions.denyRegistration = function (id) {
    return api("POST", "/api/registrations/" + id + "/deny").then(function () {
      hydrateRegistrations();
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Registration denied", msg: "The request was removed." }; return s; });
    }).catch(function () {});
  };

  // ---- continuous compliance monitor --------------------------------------
  // Every automated control is recomputed server-side on each call, so the
  // screen always reflects the live system. No client-side caching, and no
  // fallback report: if the call fails the screen says so rather than showing
  // a stale or invented posture.
  DT.actions.loadComplianceStatus = function () {
    return get("/api/compliance/status");
  };
  DT.actions.saveAttestation = function (patch) {
    return api("PATCH", "/api/compliance/attestation", patch).then(function (row) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Attestation saved", msg: patch.controlId + " → " + patch.status.replace("_", " ") + "." }; return s; });
      return row;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't save attestation", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };
  // Policy starter pack: metadata for every manual control that ships with a
  // draft, and the rendered document itself (placeholders filled server-side
  // from the caller's real organization — the client never templates PHI or
  // org identity itself).
  DT.actions.loadPolicyTemplates = function () {
    return get("/api/compliance/policies").then(function (r) {
      return (r && r.policies) || [];
    }).catch(function () { return []; });
  };
  DT.actions.loadPolicy = function (controlId) {
    return get("/api/compliance/policies/" + encodeURIComponent(controlId)).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't open the draft policy", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };
  DT.actions.exportEvidence = function () {
    return get("/api/compliance/evidence").then(function (pack) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Evidence pack ready", msg: "Downloading the auditor JSON export." }; return s; });
      return pack;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't export evidence", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };

  // Clear old patients/logs (or all). hours=24 by default; 0 = everything.
  // Backend deletes patients + their assignments/consults; their log rows go
  // on the re-read, while the admission counts (the server's ledger) keep
  // them. The server's hourly auto-clean does the same for patients older
  // than the org's window (24 h unless set).
  DT.actions.purgeData = function (hours) {
    var h = (hours == null) ? 24 : Number(hours);
    return api("POST", "/api/maintenance/purge", { olderThanHours: h }).then(function (r) {
      DT.set(function (s) {
        // The log and its counts are re-read from the server below (hydrate →
        // GET /api/admissions), never pruned locally (A.CON schedule #7).
        if (h <= 0) s.sent = [];
        var n = r && r.removed != null ? r.removed : 0;
        s.__toast = { tone: "accepted", title: "Cleared", msg: n + " patient record" + (n === 1 ? "" : "s") + " removed." + (h > 0 ? " Patients still admitted, still waiting for an answer or with an open consult are kept." : "") };
        return s;
      });
      rehydrate();
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't clear", msg: String((e && e.message) || "Try again.") }; return s; });
    });
  };

  // Director opts in to take patients (gets a rotation profile), then hydrates
  // the hospitalist work surface.
  DT.actions.becomeHospitalist = function () {
    return api("POST", "/api/director/become-hospitalist").then(function () {
      DT.set(function (s) { s.isProvider = true; s.__toast = { tone: "accepted", title: "You're taking patients", msg: "You're on shift — admissions can route to you now." }; return s; });
      rehydrate();
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't start", msg: String((e && e.message) || "Try again.") }; return s; });
    });
  };

  // Comms KPIs: fetch the org-scoped, server-computed numbers and push them into
  // state so the dashboard stat tiles show real figures. Leave commsMetrics null
  // on any failure (the tiles fall back to "—"/0).
  DT.actions.loadCommsMetrics = function () {
    // Director-level analytics: the server answers 403 for every other role.
    // Skip the round trip for them and leave commsMetrics null — the tiles
    // show "—" — so the hospitalist dashboard is unaffected by the gate.
    var sess = DT.getState().session || {};
    if (!PRIVILEGED[sess.role]) {
      DT.set(function (s) { if (s.commsMetrics != null) s.commsMetrics = null; return s; });
      return Promise.resolve(null);
    }
    return get("/api/metrics/comms").then(function (m) {
      DT.set(function (s) { s.commsMetrics = m || null; return s; });
    }).catch(function () {
      // 403 (role not allowed) or any other failure: tiles fall back to "—".
      DT.set(function (s) { s.commsMetrics = null; return s; });
    });
  };

  // ---- two-factor authentication -----------------------------------------
  // Enrolment (MfaEnrollScreen) and the sign-in challenge (MfaChallengeScreen)
  // talk to the server's existing TOTP routes. rawApi throughout: none of
  // these may self-heal into a demo re-login.
  var pendingMfaFinish = null; // set by doLogin so complete-login re-enters its finish()
  // First enrolment needs nothing; RE-enrolment of an active authenticator is a
  // step-up: current password + a valid current code, verified by the server.
  DT.actions.mfaBeginEnrollment = function (stepUp) {
    var body = stepUp && stepUp.currentPassword ? { currentPassword: stepUp.currentPassword, code: String(stepUp.code || "") } : {};
    return rawApi("POST", "/api/mfa/enroll", body);
  };
  DT.actions.mfaVerifyEnrollment = function (code) {
    return rawApi("POST", "/api/mfa/verify", { code: String(code || "") });
  };
  DT.actions.mfaDisable = function (currentPassword, code) {
    return rawApi("POST", "/api/mfa/disable", { currentPassword: currentPassword, code: String(code || "") });
  };
  DT.actions.mfaRegenerateBackupCodes = function (currentPassword, code) {
    return rawApi("POST", "/api/mfa/backup-codes/regenerate", { currentPassword: currentPassword, code: String(code || "") });
  };
  // Director: change a person's role (POST /api/accounts/:id/role). Resolves
  // true only when the server changed it; the roster is re-read from the server.
  DT.actions.changeUserRole = function (id, role, name) {
    return api("POST", "/api/accounts/" + id + "/role", { role: role }).then(function (r) {
      refreshPeople();
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Role changed", msg: (name || "They") + " will sign in again in the new role." + (r && r.sessionsEnded ? " Their open sessions were ended." : "") };
        return s;
      });
      return true;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      if (m === "user_deactivated") {
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not change role", msg: "Restore this person's access first." }; return s; });
      } else accountError(e, "change the role of");
      return false;
    });
  };
  // Administrator: clear a locked-out clinician's second factor (audited).
  DT.actions.resetUserMfa = function (id, name) {
    return api("POST", "/api/accounts/" + id + "/reset-mfa").then(function () {
      refreshPeople();
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Two-factor reset", msg: (name || "The user") + " can sign in with their password and enrol again." }; return s; });
    }).catch(function (e) { accountError(e, "reset two-factor"); });
  };
  // After the user has saved their backup codes: confirm with the server that
  // the block is gone (it re-checks the DB), then boot the session normally.
  DT.actions.mfaEnrollmentDone = function () {
    return rawApi("GET", "/api/user").then(function (u) {
      if (!u || u.mfaEnrollmentRequired) throw new Error("mfa_enrollment_required");
      mfaFlagged = false;
      if (u.mustChangePassword) {
        pwChangeFlagged = true;
        DT.set(function (s) { s.mfaEnrollmentRequired = false; s.passwordChangeRequired = true; return s; });
        return u; // the one-time password is replaced next; passwordChangeDone() boots the rest
      }
      DT.set(function (s) {
        s.mfaEnrollmentRequired = false;
        s.__toast = { tone: "accepted", title: "Two-factor authentication on", msg: "You'll be asked for a code at each sign-in." };
        return s;
      });
      return bootSession(u);
    });
  };
  DT.actions.mfaCompleteLogin = function (code) {
    var ch = DT.getState().mfaChallenge || {};
    return rawApi("POST", "/api/2fa/complete-login", { code: String(code || "") }).then(function (u) {
      if (pendingMfaFinish) return pendingMfaFinish(u);
      // No doLogin closure (e.g. page reloaded mid-challenge): minimal restore.
      DT.set(function (s) { s.mfaChallenge = null; return s; });
      window.location.reload();
      return u;
    });
  };
  DT.actions.mfaRequestSms = function () {
    return rawApi("POST", "/api/2fa/request-sms", {});
  };
  DT.actions.mfaCancelLogin = function () {
    pendingMfaFinish = null;
    DT.set(function (s) { s.mfaChallenge = null; return s; });
  };

  // Logout: tear down the live socket, clear this device's state at once, then
  // end the server session — after this device's Web Push subscription has been
  // removed under that session (A.CON-SHO-68). The server sign-out is never
  // lost: it goes out as soon as the push cleanup settles, after 4 s at the
  // latest, or (keepalive) if the page is closed first. A new sign-in waits for
  // it, so a late logout can never end the NEXT session.
  var origLogout = DT.actions.logout;
  var logoutPending = null;
  function endServerSession() {
    var sent = false, finish = null;
    var done = new Promise(function (resolve) { finish = resolve; });
    function onHide() { send(true); }
    function send(keepalive) {
      if (sent) return;
      sent = true;
      try { window.removeEventListener("pagehide", onHide); } catch (e) {}
      var headers = { "Content-Type": "application/json" };
      if (DEMO_TOKEN) headers["Authorization"] = "Bearer " + DEMO_TOKEN;
      var req;
      try { req = fetch("/api/logout", { method: "POST", credentials: "include", keepalive: !!keepalive, headers: headers, body: "{}" }); }
      catch (e) { req = Promise.resolve(); }
      Promise.resolve(req).catch(function () {}).then(function () { finish(); });
    }
    try { window.addEventListener("pagehide", onHide); } catch (e) {}
    var timer = setTimeout(function () { send(true); }, 4000);
    unsubscribePushForLogout().then(function () { clearTimeout(timer); send(false); });
    return done;
  }
  DT.actions.logout = function () {
    sessionConfirmed = false;
    try { if (ws) { ws.onclose = null; ws.close(); ws = null; } } catch (e) {}
    try { if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; } } catch (e) {}
    newAuthEpoch();
    meId = null; lastAuth = null; localDemoSession = false;
    dashHydrated = false; lastDashSnap = null; // stop cross-device layout saves for the signed-out user
    mfaFlagged = false; pwChangeFlagged = false; pendingMfaFinish = null;
    // UI flags BEFORE the store's logout: it purges the persisted snapshot,
    // and any set() after it would write the allowlist back (A.CON-SHO-63).
    DT.set(function (s) { s.mfaEnrollmentRequired = false; s.mfaChallenge = null; s.passwordChangeRequired = false; return s; });
    if (origLogout) origLogout();
    // A sign-out never leaves the lock's re-auth identity behind either.
    try { if (window.__dtLock) window.__dtLock.clear(); } catch (e) {}
    var p = endServerSession();
    logoutPending = p;
    p.then(function () { if (logoutPending === p) logoutPending = null; });
    return p;
  };

  // ---- messaging overrides (backend-backed, cross-device) ------------------
  var origStartConversation = DT.actions.startConversation;
  // Called by the thread view while a conversation is ON SCREEN (visible pane,
  // foreground tab) — including when new messages land in it — so the sender's
  // receipt means "seen". Each message id is posted once per session.
  var readPosted = {};
  function recountUnread(id) {
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (c.id !== id) return c;
        var n = unreadFor(c, c.messages);
        return n === c.unread ? c : Object.assign({}, c, { unread: n });
      });
      return s;
    });
  }
  DT.actions.openConversation = function (id) {
    var st0 = DT.getState();
    var convo = (st0.conversations || []).find(function (c) { return c.id === id; });
    // Only what my delivery rows say is unread, each id once per session.
    var ids = convo ? (convo.messages || []).filter(function (m) { return !m.me && m.id != null && m.unreadByMe && !readPosted[m.id]; }).map(function (m) { return m.id; }) : [];
    ids.forEach(function (mid) { readPosted[mid] = true; });
    if (st0.__activeConvo !== id || (convo && convo.unread) || ids.length) {
      DT.set(function (s) {
        s.conversations = (s.conversations || []).map(function (c) { return c.id === id ? Object.assign({}, c, { unread: unreadFor(c, c.messages) }) : c; });
        s.__activeConvo = id;
        return s;
      });
    }
    // On screen for the first time: read its newest page now (A.CON-SHO-65).
    // Its unread messages are marked read on the next call (the thread view
    // calls again when they appear).
    if (convo && convo.loaded === false) fetchLatestPage(id);
    if (ids.length) {
      api("POST", "/api/messaging/messages/mark-read", { messageIds: ids }).catch(function () {
        ids.forEach(function (mid) { delete readPosted[mid]; });
        recountUnread(id);
      });
    }
  };
  // Upload a File as a base64 attachment; resolves to {id, fileName, mimeType,
  // byteSize}. The bytes are stored server-side unlinked until sendMessage
  // references the id. (Synthetic-data pilot: no encrypted object store yet.)
  DT.actions.uploadAttachment = function (file, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      if (!file) return reject(new Error("no file"));
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error("read failed")); };
      reader.onload = function () {
        var result = String(reader.result || "");
        var comma = result.indexOf(",");
        var b64 = comma >= 0 ? result.slice(comma + 1) : result; // strip data: prefix
        var body = {
          fileName: file.name || "attachment",
          mimeType: file.type || "application/octet-stream",
          dataBase64: b64,
        };
        // Voice messages carry a client-measured playback length; the server
        // caps it independently. NOTE: audio bytes stay in memory only — never
        // written to localStorage (PHI can be spoken into a clip).
        if (opts.durationMs && opts.durationMs > 0) body.durationMs = Math.round(opts.durationMs);
        api("POST", "/api/messaging/attachments", body).then(resolve, function (e) {
          var err = e instanceof Error ? e : new Error(String(e));
          err.reason = uploadFailure(err, file, opts);
          if (err.reason.code === "module_disabled") refreshModulesAfterRefusal();
          reject(err);
        });
      };
      reader.readAsDataURL(file);
    });
  };
  // Why an upload failed, in words a clinician can act on ({code, text}). The
  // composer shows `text`. A voice note is an audio attachment: the server
  // refuses it (404 module_disabled) when messaging.attachments OR
  // messaging.voice is off — either way voice messages are unavailable.
  function uploadFailure(e, file, opts) {
    var code = String((e && e.message) || "");
    var voice = !!(opts && opts.durationMs) || /^audio\//i.test(String((file && file.type) || ""));
    var name = voice ? "Voice message" : String((file && file.name) || "File");
    var offline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (offline || isNetworkError(e)) return { code: "offline", text: name + " — no connection, not uploaded." };
    if (moduleRefused(e)) return { code: "module_disabled", text: name + " — " + (voice ? "voice messages are" : "file attachments are") + " switched off for your organization." };
    if (/too_large/.test(code) || (e && e.status === 413)) return { code: "too_large", text: name + " — too large to attach (" + (voice ? "5" : "8") + " MB max)." };
    if (/too_long/.test(code)) return { code: "too_long", text: name + " — longer than the 3-minute limit." };
    if (/bad_type/.test(code)) return { code: "bad_type", text: name + " — this file type can't be attached." };
    if (/attachment_store_unavailable/.test(code) || (e && e.status === 503)) return { code: "store_unavailable", text: name + " — the attachment store is unavailable; try again shortly." };
    if (e && e.status === 401) return { code: "session", text: name + " — your session expired." };
    return { code: "server", text: name + " — not uploaded; try again." };
  }
  // The server's moduleGate refuses a switched-off feature with 404 (400 for a
  // refused priority) {error:"module_disabled"}.
  function moduleRefused(e) { return /module_disabled/.test(String((e && e.message) || "")); }
  // A refusal means this client's module map is stale (the switch flipped after
  // it was fetched; the regular refetch is once a minute). Re-read it now so the
  // refused control disappears. Refusals arriving together (several files picked
  // at once) share ONE re-read, issued a moment after the first; a refusal
  // after that re-read was sent gets its own (another switch may have flipped).
  var moduleRefreshTimer = null;
  function refreshModulesAfterRefusal() {
    if (moduleRefreshTimer) return;
    moduleRefreshTimer = setTimeout(function () { moduleRefreshTimer = null; hydrateModules(); }, 150);
  }
  // Send through the outbox: the bubble reads "Sending…" until the server
  // stores it, and a refusal / lost connection leaves a "Not sent" bubble with
  // Retry and Edit instead of a message that only LOOKS sent. `attachments` may
  // be ids or the uploaded {id, fileName, …} objects (kept for Edit). Resolves
  // to {ok, reason?}.
  DT.actions.sendMessage = function (id, text, priority, attachments) {
    var t = (text || "").trim();
    var atts = (Array.isArray(attachments) ? attachments : []).filter(function (a) { return a != null; })
      .map(function (a) { return typeof a === "object" ? a : { id: a }; })
      .filter(function (a) { return a.id != null; });
    if (!t && !atts.length) return Promise.resolve({ ok: false });
    var pri = priority === "stat" || priority === "urgent" ? priority : "routine";
    var o = { localId: "local-" + (++outboxSeq) + "-" + Date.now(), clientId: newClientMessageId(), owner: meId, convoId: id, text: t, priority: pri, attachments: atts, at: Date.now(), status: "sending", reason: null };
    outbox.push(o);
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) { return c.id === id && c.unread ? Object.assign({}, c, { unread: 0 }) : c; });
      return s;
    });
    return postOutbox(o);
  };
  // Recall (unsend) my own message while nobody has read it yet. The server
  // enforces the unread-only rule (409 already_read) and tells every
  // participant (MESSAGE_RECALLED); this removes it here immediately.
  DT.actions.recallMessage = function (convoId, messageId) {
    if (messageId == null) return Promise.resolve(false);
    return api("DELETE", "/api/messaging/messages/" + messageId).then(function () {
      DT.set(function (s) {
        s.conversations = (s.conversations || []).map(function (c) {
          return c.id === convoId ? Object.assign({}, c, { messages: (c.messages || []).filter(function (m) { return m.id !== messageId; }) }) : c;
        });
        s.__toast = { tone: "accepted", title: "Message recalled", msg: "Removed for everyone in this conversation." };
        return s;
      });
      recalled[messageId] = true;
      return true;
    }).catch(function (e) {
      var why = String((e && e.message) || "");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't recall", msg: /already_read/.test(why) ? "It has already been read, so it can't be recalled." : /module_disabled/.test(why) ? "Message recall is switched off for your organization." : /forbidden/.test(why) ? "You can only recall your own messages." : "Try again." }; return s; });
      refreshThread(convoId); // our copy is stale (e.g. it was read meanwhile): re-read this thread only
      return false;
    });
  };
  // Attachment bytes for the in-app viewer / download (A.NEE-NEE-1/2). Fetched
  // by THIS document with its own credentials and returned as a Blob, so
  // viewing or saving a file never opens a new browsing context (an installed
  // iOS app's Safari view does not share the app's session cookie and showed
  // raw {"error":"unauthorized"}). Only the app's own attachment routes are
  // fetchable; `cache: "no-store"` keeps PHI bytes out of the HTTP cache. A 401
  // means the session is gone: the app returns to sign-in like any other call.
  DT.actions.fetchAttachment = function (url, opts) {
    if (!/^\/api\/messaging\/(attachments\/\d+|messages\/\d+\/attachments\/\d+)$/.test(String(url || ""))) {
      return Promise.reject(Object.assign(new Error("bad_url"), { status: 0 }));
    }
    var headers = {};
    if (DEMO_TOKEN) headers["Authorization"] = "Bearer " + DEMO_TOKEN;
    if (opts && opts.range) headers["Range"] = opts.range;
    var epoch = authEpoch;
    return fetch(url, { credentials: "include", headers: headers, cache: "no-store" }).then(function (r) {
      if (!r.ok) {
        var err = new Error(r.status === 401 ? "unauthorized" : r.status === 403 ? "forbidden" : r.status === 404 ? "not_found" : "http_" + r.status);
        err.status = r.status;
        if (r.status === 401 && epoch === authEpoch && !DEMO_TOKEN && DT.getState().session) expireSession();
        throw err;
      }
      return r.blob().then(function (blob) { return { blob: blob, type: (r.headers.get("Content-Type") || blob.type || "").split(";")[0] }; });
    });
  };
  // Acknowledge a STAT/urgent message (stronger than read). Optimistic, then syncs.
  DT.actions.acknowledgeMessage = function (convoId, messageId) {
    if (messageId == null) return;
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) {
        if (c.id !== convoId) return c;
        return Object.assign({}, c, { messages: (c.messages || []).map(function (m) { return m.id === messageId ? Object.assign({}, m, { ackedByMe: true }) : m; }) });
      });
      return s;
    });
    dropStatPending(convoId, messageId);
    // The MESSAGE_ACK frame patches the delivery rows; without a live socket,
    // re-read just this thread.
    api("POST", "/api/messaging/messages/ack", { messageIds: [messageId] })
      .then(function () { if (!wsLive()) refreshThread(convoId); })
      .catch(function () { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't acknowledge", msg: "Try again." }; return s; }); });
  };
  // Real typing indicator (outbound). Sends typing_start once, then refreshes a
  // 2.5s idle timer that emits typing_stop — same protocol as the /m mobile kit,
  // relayed by the server to the other participants only.
  var typingSendState = {};
  DT.actions.setTyping = function (convoId, on) {
    if (convoId == null || !ws || ws.readyState !== 1) return;
    var convo = (DT.getState().conversations || []).find(function (c) { return c.id === convoId; });
    if (!convo || !(convo.participantIds || []).length || convo.broadcast) return;
    var send = function (start) {
      try { ws.send(JSON.stringify({ type: start ? "typing_start" : "typing_stop", conversationId: Number(convoId), participantIds: convo.participantIds })); } catch (e) {}
    };
    var nowTs = Date.now();
    if (!!typingSendState[convoId] !== !!on) { typingSendState[convoId] = !!on; typingSendState["s" + convoId] = nowTs; send(!!on); }
    // Still typing: say so again every 3 s — the other side drops the
    // indicator after 5 s without news (its guard against a lost stop).
    else if (on && nowTs - (typingSendState["s" + convoId] || 0) >= 3000) { typingSendState["s" + convoId] = nowTs; send(true); }
    clearTimeout(typingSendState["t" + convoId]);
    if (on) typingSendState["t" + convoId] = setTimeout(function () { typingSendState[convoId] = false; send(false); }, 2500);
  };
  // Open (or create) the patient-linked care-team thread and jump to it.
  DT.actions.openPatientThread = function (patientId) {
    if (patientId == null) return;
    return api("POST", "/api/messaging/patient-thread", { patientId: Number(patientId) })
      .then(function (convo) {
        return ensureConversation(convo.id).then(function () {
          DT.set(function (s) { s.__activeConvo = convo.id; s.__openThread = convo.id; s.ui.nav = "messages"; return s; });
        });
      })
      .catch(function (e) {
        var why = String((e && e.message) || "");
        var off = moduleRefused(e);
        // A stale client (switch flipped after the board loaded): re-read the
        // module map so the "Message team" control disappears without a reload.
        if (off) refreshModulesAfterRefusal();
        var msg = off ? "Patient-linked threads are switched off for your organization."
          : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — try again when you're back online."
          : /forbidden/.test(why) ? "Only this patient's care team (or a director) can open the thread."
          : /not_found/.test(why) ? "That patient is no longer on the board."
          : "Try again.";
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't open patient thread", msg: msg }; return s; });
      });
  };
  // The ONE direct thread between me and `otherId`: exactly the two of us.
  function isDirectWith(c, otherId) {
    var p = (c && c.participantIds) || [];
    return !!c && c.type === "direct" && otherId !== meId && p.length === 2 && p.indexOf(otherId) >= 0 && p.indexOf(meId) >= 0;
  }
  DT.actions.startConversation = function (participant) {
    // A server user id (favorites, recently contacted, people who are not in
    // the hospitalist directory) is used as-is; otherwise match by name.
    var other = participant && participant.userId != null ? { id: participant.userId }
      : (DT.getState().directory || []).find(function (d) { return d.name === participant.name; });
    // A local-only thread exists ONLY in the labelled offline demo. In a signed-in
    // session a thread the server did not create would be a conversation nobody
    // else can ever see, so a failure says so instead of faking one.
    function couldNotStart(e) {
      if (localDemoSession || meId == null) { if (origStartConversation) origStartConversation(participant); return; }
      var why = String((e && e.message) || "");
      var msg = /user_deactivated/.test(why) ? "That account is deactivated, so it can't receive messages."
        : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — try again when you're back online."
        : !other ? "That person doesn't have a DocTurn account in your organization."
        : "Try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't start the conversation", msg: msg }; return s; });
    }
    if (!other || meId == null) { couldNotStart(null); return; }
    // Never a conversation with yourself: "a direct thread that contains me
    // and me" used to match the FIRST direct thread — someone else's.
    if (other.id === meId) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "That's you", msg: "Pick someone else to message." }; return s; });
      return Promise.resolve();
    }
    return get("/api/messaging/conversations").then(function (convos) {
      var existing = (convos || []).find(function (c) { return isDirectWith(c, other.id); });
      if (existing) {
        return ensureConversation(existing.id).then(function () { DT.set(function (s) { s.__activeConvo = existing.id; s.__openThread = existing.id; return s; }); });
      }
      return api("POST", "/api/messaging/conversations", { type: "direct", participantIds: [other.id] }).then(function (convo) {
        return ensureConversation(convo.id).then(function () { DT.set(function (s) { s.__activeConvo = convo.id; s.__openThread = convo.id; return s; }); });
      });
    }).catch(couldNotStart);
  };

  // Everyone I can message: every active member of my organization, all
  // roles, never me (GET /api/messaging/people — names, roles, titles).
  DT.actions.listMessagePeople = function () {
    var epoch = authEpoch;
    return get("/api/messaging/people").then(function (rows) {
      var list = (Array.isArray(rows) ? rows : []).filter(function (p) { return p.userId !== meId && p.active !== false; }).map(function (p) {
        return { id: p.userId, userId: p.userId, name: p.displayName, avatar: initials(p.displayName), role: p.role, credential: p.credential || "",
          title: p.specialty || p.jobTitle || roleLabel(p.role), working: p.working };
      });
      if (epoch === authEpoch) DT.set(function (s) { s.messagePeople = list; return s; });
      return list;
    }).catch(function () { return null; });
  };
  // A named group: the server creates it (and refuses what it must); it then
  // becomes the open conversation. Resolves true / false.
  DT.actions.createGroup = function (name, userIds) {
    var ids = (userIds || []).filter(function (id) { return id != null && id !== meId; });
    return api("POST", "/api/messaging/conversations", { type: "group", name: String(name || "").trim(), participantIds: ids }).then(function (convo) {
      return hydrateConversations().then(function () {
        DT.set(function (s) { s.__activeConvo = convo.id; s.__openThread = convo.id; return s; });
        return true;
      });
    }).catch(function (e) {
      var why = String((e && e.message) || "");
      var msg = /user_deactivated/.test(why) ? "One of those accounts is deactivated."
        : /group_name_required|validation_error/.test(why) ? "Give the group a name (up to 80 characters) and pick at least one other person."
        : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — the group was not created."
        : "The group was not created — try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't create the group", msg: msg }; return s; });
      return false;
    });
  };
  // Who is in a conversation (the server's list, with whether I may change it).
  DT.actions.loadGroupMembers = function (convoId) {
    if (convoId == null || typeof convoId !== "number") return Promise.resolve(null);
    var epoch = authEpoch;
    return get("/api/messaging/conversations/" + convoId + "/members").then(function (r) {
      if (epoch !== authEpoch || !r) return null;
      DT.set(function (s) { s.groupMembers = Object.assign({}, s.groupMembers || {}, (function () { var o = {}; o[convoId] = r; return o; })()); return s; });
      return r;
    }).catch(function () { return null; });
  };
  function memberChange(method, convoId, path, body, failTitle) {
    return api(method, "/api/messaging/conversations/" + convoId + "/members" + path, body).then(function () {
      syncConversationList();
      return DT.actions.loadGroupMembers(convoId).then(function () { return true; });
    }).catch(function (e) {
      var why = String((e && e.message) || "");
      var msg = /forbidden/.test(why) ? "Only the person who created this group, or a director in it, can change its members."
        : /user_deactivated/.test(why) ? "That account is deactivated."
        : /group_too_small/.test(why) ? "A group needs at least two people."
        : /not_found|not_a_member/.test(why) ? "That is no longer available."
        : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — nothing was changed."
        : "Nothing was changed — try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: failTitle, msg: msg }; return s; });
      return false;
    });
  }
  DT.actions.addGroupMember = function (convoId, userId) { return memberChange("POST", convoId, "", { userId: Number(userId) }, "Couldn't add them"); };
  DT.actions.removeGroupMember = function (convoId, userId) { return memberChange("DELETE", convoId, "/" + Number(userId), undefined, "Couldn't remove them"); };

  // On-call / role addressing: fetch the server-resolved list of addressable
  // roles (each already resolved to a real messageable userId in our org).
  DT.actions.listOnCallTargets = function () {
    return get("/api/messaging/on-call-targets").then(function (targets) {
      var list = targets || [];
      DT.set(function (s) { s.onCallTargets = list; return s; });
      return list;
    }).catch(function () { DT.set(function (s) { s.onCallTargets = []; return s; }); return []; });
  };
  // Done (PerfectServe parity #3, module messaging.done): the SERVER's
  // per-user state. A done thread leaves the main list into the Done filter
  // and stops counting as unread (DT.convoDone, store.js); any newer message
  // re-opens it; the other devices get CONVERSATION_DONE_CHANGED.
  function applyDone(x) {
    var df = doneFieldsOf(x, null);
    DT.set(function (s) {
      s.conversations = (s.conversations || []).map(function (c) { return c.id === x.conversationId ? Object.assign({}, c, { doneAt: df.doneAt, doneThrough: df.doneThrough }) : c; });
      return s;
    });
  }
  DT.actions.setConversationDone = function (id, done) {
    if (id == null || typeof id !== "number") return Promise.resolve(false);
    return api(done ? "PUT" : "DELETE", "/api/messaging/conversations/" + id + "/done").then(function (r) {
      applyDone(r && r.conversationId != null ? r : { conversationId: id, done: !!done, doneAt: null, doneThroughMessageId: null });
      DT.set(function (s) { s.__toast = { tone: "accepted", title: done ? "Moved to Done" : "Back in your inbox", msg: done ? "A new message will bring it back." : "" }; return s; });
      return true;
    }, function (e) {
      var why = String((e && e.message) || "");
      if (/module_disabled/.test(why)) refreshModulesAfterRefusal();
      var msg = /module_disabled/.test(why) ? "Done is switched off for your organization."
        : /not_found/.test(why) ? "That conversation is no longer available."
        : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — nothing was changed."
        : "Nothing was changed — try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: done ? "Couldn't mark done" : "Couldn't move back", msg: msg }; return s; });
      return false;
    });
  };
  // Directory role contacts (PerfectServe parity #1): the server's
  // resolveOnCallTargets grouped by role — label, everyone reachable on it
  // now, and the ONE target its Message button opens through
  // startRoleConversation (the DND-aware holder, exactly as the role picker).
  // Module off (routing.roleMessaging, or the oncall.board it requires): no
  // request, no rows; a refusal while the page was open re-reads the switches.
  DT.actions.listRoleContacts = function () {
    if (DT.moduleOn && !DT.moduleOn("routing.roleMessaging")) {
      DT.set(function (s) { s.roleContacts = []; return s; });
      return Promise.resolve([]);
    }
    var epoch = authEpoch;
    return get("/api/messaging/role-contacts").then(function (rows) {
      var list = Array.isArray(rows) ? rows : [];
      if (epoch === authEpoch) DT.set(function (s) { s.roleContacts = list; return s; });
      return list;
    }).catch(function (e) {
      if (/module_disabled/.test(String((e && e.message) || ""))) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.roleContacts = []; return s; });
      return [];
    });
  };
  // Directory favorites + recently contacted (PerfectServe parity #2, module
  // directory.favorites). Both lists are the server's: favorites come back
  // resolved (a person, or a role's current contact — null when nobody
  // reachable holds it now); recents are derived from my own conversations.
  // A star is a server write; the list is re-read after it, so the star on
  // screen is always the stored one.
  DT.actions.loadDirectoryLists = function () {
    if (DT.moduleOn && !DT.moduleOn("directory.favorites")) {
      DT.set(function (s) { s.favorites = []; s.recents = []; return s; });
      return Promise.resolve();
    }
    var epoch = authEpoch;
    var off = function (e) { if (/module_disabled/.test(String((e && e.message) || ""))) refreshModulesAfterRefusal(); return null; };
    return Promise.all([
      get("/api/directory/favorites").catch(off),
      get("/api/directory/recents").catch(off),
    ]).then(function (r) {
      if (epoch !== authEpoch) return;
      DT.set(function (s) {
        s.favorites = (r[0] && Array.isArray(r[0].favorites)) ? r[0].favorites : [];
        s.recents = (r[1] && Array.isArray(r[1].recents)) ? r[1].recents : [];
        return s;
      });
    });
  };
  DT.actions.toggleFavorite = function (kind, targetId) {
    var id = String(targetId);
    var starred = (DT.getState().favorites || []).some(function (f) { return f.targetKind === kind && f.targetId === id; });
    var req = starred
      ? api("DELETE", "/api/directory/favorites/" + encodeURIComponent(kind) + "/" + encodeURIComponent(id))
      : api("POST", "/api/directory/favorites", { targetKind: kind, targetId: id });
    return req.then(function () {
      return DT.actions.loadDirectoryLists().then(function () { return true; });
    }, function (e) {
      var why = String((e && e.message) || "");
      if (/module_disabled/.test(why)) refreshModulesAfterRefusal();
      var msg = /module_disabled/.test(why) ? (/roleMessaging/.test(JSON.stringify((e && e.body) || {})) ? "Role contacts are switched off for your organization." : "Favorites are switched off for your organization.")
        : /role_not_found/.test(why) ? "Nobody reachable holds that role right now."
        : /user_disabled/.test(why) ? "That account is deactivated."
        : /not_found/.test(why) ? (starred ? "That favorite was already removed." : "That person is not in your organization.")
        : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — nothing was changed."
        : "Nothing was changed — try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: starred ? "Couldn't remove favorite" : "Couldn't add favorite", msg: msg }; return s; });
      return DT.actions.loadDirectoryLists().then(function () { return false; });
    });
  };
  // Availability of a 1:1 peer (DND + covering + on-shift) for the thread's
  // auto-response banner. Cached per userId in s.peerAvail.
  DT.actions.loadPeerAvailability = function (userId) {
    if (userId == null) return Promise.resolve(null);
    return get("/api/messaging/availability/" + userId).then(function (info) {
      DT.set(function (s) { var m = Object.assign({}, s.peerAvail || {}); m[userId] = info; s.peerAvail = m; return s; });
      return info;
    }).catch(function () { return null; });
  };
  // Start (or reopen, deduped by the resolved userId) a direct conversation with
  // whoever holds the selected role, naming the thread after the role so it's
  // clear who was addressed. Reuses the standard conversation endpoint.
  DT.actions.startRoleConversation = function (target) {
    if (!target || target.userId == null || meId == null) return Promise.resolve();
    if (target.userId === meId) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "That role is you right now", msg: "You hold it at the moment — there is nobody else to message." }; return s; });
      return Promise.resolve();
    }
    return get("/api/messaging/conversations").then(function (convos) {
      var existing = (convos || []).find(function (c) { return isDirectWith(c, target.userId); });
      if (existing) {
        return ensureConversation(existing.id).then(function () { DT.set(function (s) { s.__activeConvo = existing.id; s.__openThread = existing.id; return s; }); });
      }
      return api("POST", "/api/messaging/conversations", { type: "direct", name: target.label, participantIds: [target.userId] }).then(function (convo) {
        return ensureConversation(convo.id).then(function () { DT.set(function (s) { s.__activeConvo = convo.id; s.__openThread = convo.id; return s; }); });
      });
    }).catch(function (e) {
      // Never a silent no-op: tapping a role and seeing nothing happen reads as
      // "the page went through".
      var why = String((e && e.message) || "");
      var msg = /user_deactivated/.test(why) ? "The account holding that role is deactivated — ask a director to update the on-call schedule."
        : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — try again when you're back online."
        : "Try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't start the conversation", msg: msg }; return s; });
    });
  };

  // ---- message forwarding (server-backed, with provenance) -----------------
  // target: { conversationId } | { participantIds: [..] } | { roleTarget: "<id>" }
  // opts: { keepPriority, note }. Resolves to the forwarded message; the
  // target thread becomes the active conversation.
  DT.actions.forwardMessage = function (messageId, target, opts) {
    if (messageId == null || !target) return Promise.resolve(null);
    var body = Object.assign({}, target, { keepPriority: !!(opts && opts.keepPriority) });
    if (opts && opts.note) body.note = String(opts.note);
    return api("POST", "/api/messaging/messages/" + messageId + "/forward", body)
      .then(function (m) {
        // The copy reaches this device in its MESSAGE_RECEIVED frame; a new
        // target thread is fetched, and without a live socket that one thread.
        return (m && m.conversationId != null ? ensureConversation(m.conversationId) : Promise.resolve()).then(function () {
          if (m && m.conversationId != null && !wsLive()) refreshThread(m.conversationId);
          DT.set(function (s) { if (m && m.conversationId != null) s.__activeConvo = m.conversationId; s.__toast = { tone: "sent", title: "Message forwarded", msg: "Sent with its original sender and time attached." }; return s; });
          return m;
        });
      })
      .catch(function (e) {
        var why = String((e && e.message) || "");
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't forward", msg: /module_disabled/.test(why) ? "Message forwarding is switched off for your organization." : /same_conversation/.test(why) ? "That message is already in this thread." : /role_unresolved/.test(why) ? "Nobody currently holds that role." : "Try again." }; return s; });
        return null;
      });
  };

  // ---- message templates (org-wide + personal canned messages) -------------
  // Quick responses (PerfectServe parity #6) ARE these templates: the phone
  // composer's tap-to-insert chips and Settings → Quick responses read and
  // write the same GET/POST/PATCH/DELETE /api/messaging/templates — there is
  // no second store, so every list on screen is the server's. Module off
  // (messaging.templates): no request, no rows; a refusal while the page was
  // open re-reads the switches.
  DT.actions.listTemplates = function () {
    if (DT.moduleOn && !DT.moduleOn("messaging.templates")) {
      DT.set(function (s) { s.templates = []; return s; });
      return Promise.resolve([]);
    }
    var epoch = authEpoch;
    return get("/api/messaging/templates").then(function (rows) {
      var list = Array.isArray(rows) ? rows : [];
      if (epoch === authEpoch) DT.set(function (s) { s.templates = list; return s; });
      return list;
    }).catch(function (e) {
      if (moduleRefused(e)) {
        refreshModulesAfterRefusal();
        if (epoch === authEpoch) DT.set(function (s) { s.templates = []; return s; });
        return [];
      }
      if (epoch === authEpoch) DT.set(function (s) { s.templates = s.templates || []; return s; });
      return (DT.getState().templates || []);
    });
  };
  function templateErrorToast(e, title) {
    var why = String((e && e.message) || "");
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    var msg = /forbidden/.test(why) ? "Only directors can manage organization templates."
      : moduleRefused(e) ? "Quick responses and templates are switched off for your organization."
      : /not_found/.test(why) ? "That quick response no longer exists."
      : /validation_error/.test(why) ? "A title and a message (up to 2000 characters) are required."
      : (typeof navigator !== "undefined" && navigator.onLine === false) || isNetworkError(e) ? "No connection — nothing was changed."
      : "Nothing was changed — try again.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
  }
  DT.actions.createTemplate = function (data) {
    return api("POST", "/api/messaging/templates", { title: data.title, body: data.body, priority: data.priority || "routine", scope: data.scope === "org" ? "org" : "mine" })
      .then(function (t) { DT.set(function (s) { s.__toast = { tone: "accepted", title: "Template saved", msg: t.title }; return s; }); return DT.actions.listTemplates().then(function () { return t; }); })
      .catch(function (e) { templateErrorToast(e, "Couldn't save template"); return null; });
  };
  DT.actions.updateTemplate = function (id, patch) {
    return api("PATCH", "/api/messaging/templates/" + id, patch)
      .then(function (t) { return DT.actions.listTemplates().then(function () { return t; }); })
      .catch(function (e) { templateErrorToast(e, "Couldn't update template"); return DT.actions.listTemplates().then(function () { return null; }); });
  };
  DT.actions.deleteTemplate = function (id) {
    return api("DELETE", "/api/messaging/templates/" + id)
      .then(function () { return DT.actions.listTemplates(); })
      .catch(function (e) { templateErrorToast(e, "Couldn't delete template"); return DT.actions.listTemplates().then(function () { return null; }); });
  };

  // ---- away message (shown to senders while I'm DND / off shift) -----------
  // Read back through the availability endpoint (it's what senders see).
  function hydrateAwayMessage() {
    if (meId == null) return Promise.resolve();
    return get("/api/messaging/availability/" + meId).then(function (info) {
      DT.set(function (s) { var p = Object.assign({}, s.myPrefs); p.awayMessage = (info && info.awayMessage) || ""; s.myPrefs = p; return s; });
    }).catch(function () {});
  }
  DT.actions.setAwayMessage = function (text) {
    var t = String(text || "").trim().slice(0, 280);
    return DT.actions.setMyPref("awayMessage", t);
  };

  // ---- broadcasts: catch-up list + per-recipient acknowledgement -----------
  // Kit severity: info | warning | critical; server: info | urgent | critical.
  var SEV_TO_KIT = { info: "info", urgent: "warning", critical: "critical" };
  function mapBroadcast(b) {
    return {
      id: b.id,
      title: b.message,
      sev: SEV_TO_KIT[b.severity] || "warning",
      at: new Date(b.createdAt || Date.now()).getTime(),
      senderId: b.senderId,
      senderName: b.senderName || "",
      mine: b.senderId === meId,
      // Who it was sent to (null = everyone), and whether it is addressed to
      // ME — a director seeing a targeted send is an observer with no
      // Acknowledge button (A.CON comms-account #10).
      audience: Array.isArray(b.audience) ? b.audience : null,
      recipient: b.recipient !== false && b.senderId !== meId,
      ackReq: b.ackRequired != null ? !!b.ackRequired : b.severity !== "info",
      ackedByMe: !!b.acked,
      ackedAt: b.ackedAt ? new Date(b.ackedAt).getTime() : null,
      acked: typeof b.ackCount === "number" ? b.ackCount : 0,
      total: typeof b.total === "number" ? b.total : 0,
      ackedBy: b.ackedBy || [],
    };
  }
  function hydrateBroadcasts() {
    return get("/api/broadcasts").then(function (rows) {
      DT.set(function (s) { s.broadcasts = (rows || []).map(mapBroadcast); s.broadcastsLive = true; return s; });
    }).catch(function () { /* module off or offline: keep what's there */ });
  }
  DT.actions.ackBroadcast = function (id) {
    if (id == null) return Promise.resolve();
    // Optimistic: flip my own state now; the WS BROADCAST_ACKED event brings
    // the authoritative tally.
    DT.set(function (s) {
      s.broadcasts = (s.broadcasts || []).map(function (b) { return b.id === id ? Object.assign({}, b, { ackedByMe: true, ackedAt: Date.now() }) : b; });
      return s;
    });
    return api("POST", "/api/broadcasts/" + id + "/ack").then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Broadcast acknowledged", msg: "The sender can see you received it." }; return s; });
    }).catch(function () {
      DT.set(function (s) {
        s.broadcasts = (s.broadcasts || []).map(function (b) { return b.id === id ? Object.assign({}, b, { ackedByMe: false, ackedAt: null }) : b; });
        s.__toast = { tone: "rejected", title: "Couldn't acknowledge", msg: "Try again." };
        return s;
      });
    });
  };

  // Live banner: every unacknowledged urgent/critical broadcast addressed to me
  // stays pinned at the top of the app (any screen, any role) with an
  // Acknowledge button until it's acked — a toast alone disappears in seconds.
  // Plain DOM so it works regardless of which screen is mounted.
  var bannerEl = null;
  var bannerKey = "";
  function renderBroadcastBanner() {
    try {
      var st = DT.getState();
      var mod = !DT.moduleOn || DT.moduleOn("broadcasts");
      var due = st.session && mod ? (st.broadcasts || []).filter(function (b) { return b.ackReq && !b.ackedByMe && !b.mine && b.recipient !== false && b.senderId != null; }) : [];
      var key = due.map(function (b) { return b.id; }).join(",");
      if (key === bannerKey) return;
      bannerKey = key;
      if (!bannerEl) {
        bannerEl = document.createElement("div");
        bannerEl.id = "dt-broadcast-banner";
        bannerEl.setAttribute("role", "alert");
        // Below the notch / status bar of an installed iPhone app (viewport-fit=cover).
        bannerEl.style.cssText = "position:fixed;top:calc(10px + env(safe-area-inset-top, 0px));left:50%;transform:translateX(-50%);z-index:45;width:min(640px,calc(100vw - 24px));display:flex;flex-direction:column;gap:8px;font-family:inherit;";
        document.body.appendChild(bannerEl);
      }
      bannerEl.replaceChildren();
      due.slice(0, 3).forEach(function (b) {
        var critical = b.sev === "critical";
        var row = document.createElement("div");
        row.className = "dt-broadcast-banner-item";
        row.style.cssText = "display:flex;align-items:center;gap:12px;padding:11px 14px;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.18);border:1px solid " + (critical ? "var(--status-rejected)" : "var(--status-pending)") + ";background:" + (critical ? "var(--status-rejected-bg)" : "var(--status-pending-bg)") + ";color:" + (critical ? "var(--status-rejected-fg)" : "var(--status-pending-fg)") + ";";
        var txt = document.createElement("div");
        txt.style.cssText = "flex:1;min-width:0;";
        var t1 = document.createElement("div");
        t1.style.cssText = "font-size:11px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;";
        t1.textContent = (critical ? "Critical" : "Urgent") + " broadcast" + (b.senderName ? " · " + b.senderName : "");
        var t2 = document.createElement("div");
        t2.style.cssText = "font-size:13.5px;font-weight:600;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
        t2.textContent = b.title;
        txt.appendChild(t1); txt.appendChild(t2);
        var btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Acknowledge";
        btn.setAttribute("data-broadcast-ack", String(b.id));
        // A real 44px target on every device, not only coarse-pointer ones.
        btn.style.cssText = "flex:none;min-height:44px;padding:0 16px;border-radius:999px;border:none;cursor:pointer;font-weight:700;font-size:13px;font-family:inherit;color:var(--on-status);background:" + (critical ? "var(--status-rejected)" : "var(--status-pending)") + ";";
        btn.onclick = function () { DT.actions.ackBroadcast(b.id); };
        row.appendChild(txt); row.appendChild(btn);
        bannerEl.appendChild(row);
      });
      if (due.length > 3) {
        var more = document.createElement("div");
        more.style.cssText = "text-align:center;font-size:12px;color:var(--status-pending-fg);";
        more.textContent = (due.length - 3) + " more awaiting acknowledgement";
        bannerEl.appendChild(more);
      }
      bannerEl.style.display = due.length ? "flex" : "none";
    } catch (e) { /* never let the banner break the app */ }
  }
  if (DT.subscribe) DT.subscribe(renderBroadcastBanner);

  // ---- unread indicators outside the Messages screen (A.CON-MIN-17) --------
  // The window title and, where supported (Chromium; iOS 16.4+ Home Screen
  // apps), the app-icon badge carry the unread count. Counts only — never a
  // name or text. Nothing until this session's conversations come from the
  // server (the store's offline demo seed must not raise a badge), and both are
  // cleared on sign-out. The Messages nav item reads DT.unreadMessages() too.
  var lastIndicator = null;
  function liveUnread() {
    var st = DT.getState();
    if (!st.session || convosLiveEpoch !== authEpoch) return 0;
    return DT.unreadMessages ? DT.unreadMessages() : 0;
  }
  // Admission requests waiting for MY answer, from the server's list (server
  // ids are numbers; the offline kit's demo rows are not counted).
  DT.pendingOffers = function () {
    var st = DT.getState();
    if (!st.session || (st.session.role !== "hospitalist" && st.session.role !== "director")) return 0;
    return (st.pending || []).filter(function (p) { return typeof p.id === "number"; }).length;
  };
  function syncUnreadIndicators(force) {
    try {
      var st = DT.getState();
      var n = liveUnread() + DT.pendingOffers();
      var app = (st.theme && st.theme.appName) || "DocTurn";
      var key = n + "|" + app;
      if (key === lastIndicator && !force) return;
      lastIndicator = key;
      if (typeof document !== "undefined") document.title = n > 0 ? "(" + (n > 99 ? "99+" : n) + ") " + app : app;
      if (typeof navigator !== "undefined") {
        var r = null;
        if (n > 0 && navigator.setAppBadge) r = navigator.setAppBadge(n);
        else if (n === 0 && navigator.clearAppBadge) r = navigator.clearAppBadge();
        if (r && r.catch) r.catch(function () {});
      }
    } catch (e) { /* indicators are best-effort */ }
  }
  if (DT.subscribe) DT.subscribe(function () { syncUnreadIndicators(false); });
  syncUnreadIndicators(true);
  // The service worker may have raised a flag badge for a push while the app was
  // in the background; put the real count back when the app is in front again.
  try { document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") syncUnreadIndicators(true); }); } catch (e) {}

  // A tapped notification (webapp/sw.js, or the native shell) asks the open
  // app to show Messages — and, from a universal link, one thread; a freshly
  // opened app arrives with ?open=messages or at /messages/<id>. The thread is
  // opened only once this account's conversation list is live (and only if it
  // lists that id: a link to someone else's thread opens the list, nothing more).
  function showMessages(conversationId) {
    DT.actions.setNav("messages");
    if (conversationId != null && (DT.getState().conversations || []).some(function (c) { return c.id === conversationId; })) {
      // An explicit request to SHOW that thread (Messages no longer opens one by itself).
      DT.set(function (s) { s.__openThread = conversationId; return s; });
      DT.actions.openConversation(conversationId);
    }
  }
  function openFromNotification(nav, conversationId) {
    // An admission offer / consult request opens the Dashboard, a code page
    // the Codes screen (finding 57).
    if (nav === "dashboard" || nav === "codes") {
      if (DT.getState().session) DT.actions.setNav(nav); else pendingOpenNav = nav;
      return;
    }
    if (nav !== "messages") return;
    var id = conversationId != null && conversationId !== "" && isFinite(Number(conversationId)) ? Number(conversationId) : null;
    if (DT.getState().session && (id == null || convosLiveEpoch === authEpoch)) { showMessages(id); return; }
    pendingOpenNav = "messages"; pendingOpenConvo = id;
  }
  var pendingOpenNav = null, pendingOpenConvo = null;
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
      navigator.serviceWorker.addEventListener("message", function (e) {
        var d = e && e.data;
        if (d && d.type === "docturn:open") openFromNotification(d.nav);
      });
    }
    var qs = new URLSearchParams(window.location.search);
    var linkedThread = /^\/messages\/(\d+)\/?$/.exec(window.location.pathname || "");
    if (qs.get("open") === "dashboard" || qs.get("open") === "codes") {
      pendingOpenNav = qs.get("open");
      qs.delete("open");
      var rest0 = qs.toString();
      window.history.replaceState(null, "", window.location.pathname + (rest0 ? "?" + rest0 : "") + window.location.hash);
    } else if (qs.get("open") === "messages" || linkedThread) {
      pendingOpenNav = "messages";
      pendingOpenConvo = linkedThread ? Number(linkedThread[1]) : null;
      qs.delete("open");
      var rest = qs.toString();
      // Consume the link: a reload must not re-open it, and no thread id stays in the address.
      window.history.replaceState(null, "", (linkedThread ? "/" : window.location.pathname) + (rest ? "?" + rest : "") + window.location.hash);
    }
  } catch (e) {}
  if (DT.subscribe) DT.subscribe(function () {
    if ((pendingOpenNav === "dashboard" || pendingOpenNav === "codes") && DT.getState().session) {
      var to = pendingOpenNav; pendingOpenNav = null;
      DT.actions.setNav(to);
      return;
    }
    if (pendingOpenNav && DT.getState().session && convosLiveEpoch === authEpoch) {
      var id = pendingOpenConvo; pendingOpenNav = null; pendingOpenConvo = null;
      showMessages(id);
    }
  });
  // The native shell's entry points (mobile-app/src/shell/*): it calls these
  // through injected JavaScript. Calls made before this script ran are queued
  // by the shell's stub on window.__dtShellQueue and replayed here.
  window.__dtShell = {
    // The shell obtained (or re-read) its Expo push token: register it with
    // whoever is signed in — now, or when the session arrives.
    pushToken: function (token) {
      if (!SHELL || typeof token !== "string" || !token) return;
      shellPush.token = token;
      if (shellPush.registered && shellPush.registered !== token) shellPush.registered = null;
      if (shellPush.status === "denied") shellPush.status = "shell";
      registerShellToken();
    },
    // The shell's OS permission outcome. "denied" shows as blocked in Settings
    // (device settings); anything else leaves the status to the registration.
    pushStatus: function (status) {
      if (!SHELL) return;
      if (status === "denied") { shellPush.status = "denied"; shellPush.token = null; }
      else if (shellPush.status === "denied") shellPush.status = "shell";
    },
    // A tapped notification or a universal link while the app is up:
    // { nav: "messages", conversationId? }.
    open: function (target) {
      var t = target && typeof target === "object" ? target : { nav: target };
      openFromNotification(t.nav, t.conversationId);
    },
  };
  try {
    (window.__dtShellQueue || []).forEach(function (c) { var fn = c && window.__dtShell[c[0]]; if (typeof fn === "function") fn.apply(null, c.slice(1)); });
    window.__dtShellQueue = null;
  } catch (e) {}

  // Specialty-aware preview for the ER intake Quick hint: the server applies
  // the patient's specialty preference exactly as the real pick will.
  DT.previewRotation = function (specialty) {
    var q = specialty ? "?specialty=" + encodeURIComponent(String(specialty).slice(0, 100)) : "";
    return api("GET", "/api/rotation/next" + q).then(function (r) {
      var m = mapRotation(r);
      var p = m.nextId ? (DT.getState().providers || []).find(function (x) { return x.id === m.nextId; }) : null;
      // A provider the roster hasn't hydrated yet still gets a truthful label.
      if (m.next && !p) p = { id: m.nextId, name: m.next.displayName || "Provider", census: m.next.census, cap: m.next.cap, specialty: m.next.specialty };
      return { source: "server", next: p || null, allAtCap: m.allAtCap, specialty: specialty || "" };
    }, function (e) {
      if (localDemoSession && isNetworkError(e)) return { source: "local", next: DT.nextUp(), allAtCap: DT.rotationStatus().allAtCap, specialty: specialty || "" };
      return { source: rotationFailure(e).source, next: null, allAtCap: false, specialty: specialty || "" };
    });
  };

  // routeMode is the ER intake tab: "quick" → round_robin (the SERVER picks;
  // no hospitalistId is sent), "manual" → that provider. It is never inferred
  // from whether the chosen provider happens to match a local guess, and the
  // confirmation names whoever the server actually assigned (A.CON-SHO-29).
  // A programmatic call without a tab that names a provider means "send to
  // this provider" (manual); with no provider it is round-robin.
  // consults: the consult services ticked in the intake; consultTeams:
  // { [service]: { named: [...], extras: [...] } } — physicians the ER chose
  // BY NAME for it (they replace the on-call) and PA/NPs added to it. The
  // on-call itself is never sent from here: the server resolves it. Each
  // consult is requested once the patient exists (A.CON clinical #19); the
  // confirmation says what each one did. consultDetails: { urgency, reason,
  // callbackNumber } for every consult in this intake.
  function sendConsults(patientId, consults, consultTeams, consultDetails) {
    var wanted = (consults || []).filter(function (c, i, all) { return c && all.indexOf(c) === i; });
    var teams = consultTeams || {};
    return Promise.all(wanted.map(function (spec) {
      var t = teams[spec];
      var opts = Array.isArray(t) ? { named: t } : { named: (t && t.named) || [], extras: (t && t.extras) || [] };
      opts.details = consultDetails || null;
      return postConsult(patientId, spec, opts).then(function (created) {
        return { spec: spec, ok: true, o: consultOutcome(created) };
      }, function (e) { return { spec: spec, ok: false, lost: isNetworkError(e), why: consultWhy(e) }; });
    })).then(function (results) {
      var lines = results.map(function (r) {
        return !r.ok ? r.spec + (r.lost ? " not confirmed (" : " NOT requested (") + r.why + ")"
          : r.o.alerted.length ? r.spec + " → " + r.o.alerted.join(", ") + (r.o.notAlerted.length ? " (not alerted: " + r.o.notAlerted.join(", ") + ")" : "")
          : r.spec + " NOT delivered, nobody alerted — call the service" + (r.o.phone ? " on " + r.o.phone : "");
      });
      // Undelivered = refused, or nobody with an account was alerted.
      var undelivered = results.filter(function (r) { return !r.ok || !r.o.alerted.length; }).map(function (r) { return r.spec; });
      return { lines: lines, undelivered: undelivered, count: results.length, lost: results.some(function (r) { return r.lost; }) };
    });
  }
  // A consult WITHOUT an admission (advice, or a patient going home): the
  // patient is created as consult-only — on the board for the consult, never
  // as an admission waiting for a hospitalist.
  DT.actions.sendConsultOnly = function (fields, consults, consultTeams, consultDetails) {
    if (!(consults || []).length) return Promise.resolve(null);
    // The same patient sent again after a lost answer is found, not entered twice.
    var key = consultOnlyKey = sendKeyFor(fields, consultOnlyKey, "cop");
    var settled = function () { if (consultOnlyKey === key) consultOnlyKey = null; };
    return api("POST", "/api/patients", {
      requestKey: key.key,
      initials: fields.initials, roomNumber: fields.room, issueSummary: fields.complaint, specialty: fields.specialty || undefined,
      acuity: fields.acuity || undefined, consultOnly: true,
      fullName: String(fields.fullName || "").trim() || undefined,
      dateOfBirth: fields.dob || undefined,
      mrn: String(fields.mrn || "").trim() || undefined,
    }).then(function (p) {
      return sendConsults(p.id, consults, consultTeams, consultDetails).then(function (r) {
        if (!r.lost) settled();
        DT.set(function (s) {
          s.__toast = r.lost
            ? { tone: "rejected", title: "Consult not confirmed", msg: "No admission was requested. " + r.lines.join("; ") + "." }
            : r.undelivered.length
            ? { tone: "rejected", title: "Consult NOT delivered — " + r.undelivered.join(", "), msg: "No admission was requested. " + r.lines.join("; ") + "." }
            : { tone: "sent", title: "Consult sent — no admission requested", msg: r.lines.join("; ") + "." + chaseLine() };
          return s;
        });
        DT.actions.loadSentConsults();
        return rehydrate().then(function () { return r; });
      });
    }).catch(function (e) {
      var why = String((e && e.message) || "");
      if (!isNetworkError(e)) settled();
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Couldn't send the consult",
          msg: isNetworkError(e) ? "No connection — nobody was alerted. Enter it again when you're back online; the patient won't be added twice."
            : /mrn_in_use/.test(why) ? "Another patient who is still here already has that MRN."
            : (e && e.status === 403) ? "Your role can't start a consult for a new patient."
            : "The server refused it — nobody was alerted." };
        return s;
      });
      return null;
    });
  };
  // One-time key per admission send (POST /api/admissions/send makes the
  // patient and routes them in ONE call). When a send's answer is lost (no
  // connection), the same patient sent again within 15 minutes reuses the
  // key, so the server finds the first one instead of entering them twice.
  var unsettledSend = null; // { sig, key, at }
  var consultOnlyKey = null; // the same, for a consult without an admission
  function oneTimeKey(prefix) {
    var rnd = "";
    try { var b = new Uint8Array(12); (window.crypto || window.msCrypto).getRandomValues(b); rnd = Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); }
    catch (e) { rnd = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2); }
    return prefix + "-" + Date.now().toString(36) + "-" + rnd;
  }
  function sendKeyFor(fields, open, prefix) {
    var sig = [fields.initials, fields.room, fields.complaint, fields.acuity, fields.specialty, fields.mrn].map(function (x) { return String(x == null ? "" : x).trim().toUpperCase(); }).join("|");
    if (open && open.sig === sig && Date.now() - open.at < 15 * 60000) return open;
    return { sig: sig, key: oneTimeKey(prefix), at: Date.now() };
  }
  DT.actions.sendAssignment = function (provider, fields, consults, routeMode, consultTeams, consultDetails) {
    if (routeMode === "consult_only") return DT.actions.sendConsultOnly(fields, consults, consultTeams, consultDetails);
    var mode = routeMode === "quick" ? "round_robin"
      : routeMode === "manual" ? "manual"
      : (provider ? "manual" : "round_robin");
    if (mode === "manual" && !provider) return;
    var sentId = "s" + Date.now();
    var admId = "ad-" + sentId;
    var routingLabel = mode === "manual" ? provider.name : "Round-robin (routing…)";
    function nameForHospitalist(hid) {
      var p = (DT.getState().providers || []).find(function (x) { return x.id === "h" + hid; });
      return p ? p.name : (formerProviderNames["h" + hid] || null);
    }
    function settle(name, toast) {
      DT.set(function (s) {
        s.sent = (s.sent || []).map(function (x) { return x.id === sentId ? Object.assign({}, x, { provider: name }) : x; });
        s.admissions = (s.admissions || []).map(function (x) { return x.id === admId ? Object.assign({}, x, { provider: name }) : x; });
        s.__toast = toast;
        return s;
      });
    }
    var body = { mode: mode };
    if (mode === "manual") body.hospitalistId = bid(provider.id);
    var sendKey = sendKeyFor(fields, unsettledSend, "adm");
    unsettledSend = sendKey;
    var sendBody = {
      mode: mode, hospitalistId: body.hospitalistId, requestKey: sendKey.key,
      patient: {
        initials: fields.initials, roomNumber: fields.room, issueSummary: fields.complaint, specialty: fields.specialty || undefined,
        acuity: fields.acuity || undefined,
        // Identity (module patients.identity): sent only when filled in.
        fullName: String(fields.fullName || "").trim() || undefined,
        dateOfBirth: fields.dob || undefined,
        mrn: String(fields.mrn || "").trim() || undefined,
      },
    };
    api("POST", "/api/admissions/send", sendBody).then(function (res) {
      // The server answered (made it, found it, or refused it): settled.
      if (unsettledSend === sendKey) unsettledSend = null;
      body.patientId = res.patient.id;
      body.held = !res.assignment && res.held ? { alerted: res.directorsAlerted === true } : null;
      return res.assignment;
    }, function (e) {
      // Refused by the server: settled — nothing was made. A lost answer
      // keeps the key for an identical resend.
      if (!isNetworkError(e) && unsettledSend === sendKey) unsettledSend = null;
      throw e;
    }).then(function (a) {
      var who = (a && nameForHospitalist(a.hospitalistId)) || (mode === "manual" ? provider.name : "the next eligible hospitalist");
      // The admission is routed; now each ticked consult, on the server.
      return sendConsults(body.patientId, consults, consultTeams, consultDetails).then(function (r) {
        // What was really sent: the hospitalist is alerted in the app (and by
        // push where their device has it on) — said as that, nothing more.
        var consultLine = r.lines.length ? " Consults: " + r.lines.join("; ") + "." : "";
        if (body.held) {
          // Nobody was asked: said first, and never as "sent".
          DT.set(function (s) {
            s.sent = (s.sent || []).filter(function (x) { return x.id !== sentId; });
            s.__toast = { tone: "rejected", title: "Waiting — every hospitalist is at their cap",
              msg: "Nobody has been asked yet. " + (body.held.alerted ? "The directors have been alerted." : "Call the director.") + " The patient is on your board; you can also pick someone there." + consultLine };
            return s;
          });
          if (r.count) DT.actions.loadSentConsults();
          return rehydrate();
        }
        // An undelivered consult is the headline, never hidden under
        // "Assignment sent".
        if (r.undelivered.length) {
          settle(who, { tone: "rejected", title: "Consult NOT delivered — " + r.undelivered.join(", "),
            msg: "The admission itself was sent to " + who + "." + consultLine });
        } else {
          settle(who, { tone: "sent", title: "Assignment sent to " + who,
            msg: "Alerted in DocTurn." + consultLine + (r.count ? chaseLine() : "") });
        }
        if (r.count) DT.actions.loadSentConsults();
        return rehydrate();
      });
    }).catch(function (e) {
      // Network failure in the LOCAL offline demo → keep the optimistic row. In
      // a real session a network failure means the admission never reached the
      // server and nobody was notified, and a server REJECTION (e.g. this tab is
      // signed in as a different role because two tabs in one browser share a
      // cookie) must not look like success either: undo the optimistic row and
      // say what happened.
      var offline = isNetworkError(e);
      if (offline && localDemoSession) {
        var local = mode === "manual" ? provider : DT.nextUp();
        var nm = local ? local.name : "the next eligible hospitalist";
        settle(nm, { tone: "sent", title: "Assignment sent to " + nm, msg: "Offline demo — nothing reached a server." });
        return;
      }
      var why = String((e && e.message) || "");
      DT.set(function (s) {
        s.sent = (s.sent || []).filter(function (x) { return x.id !== sentId; });
        s.admissions = (s.admissions || []).filter(function (x) { return x.id !== admId; });
        s.__toast = { tone: "rejected", title: "Couldn't send assignment",
          msg: offline ? "No connection — the admission was NOT sent and nobody was notified. Send it again when you're back online."
          : /forbidden|role|unauthor/i.test(why)
            ? "This tab isn't signed in as an ER physician. Two tabs in one browser share a login — use a separate browser or device per user."
            : /mrn_in_use/.test(why) ? "Another patient who is still here already has that MRN. Check the number, or find that patient on the board."
            : (e && e.body && e.body.message) ? String(e.body.message)
            : /consultant/i.test(why) ? "That doctor is a consultant and does not take admissions. Nothing was sent."
            : (/no.?provider/i.test(why) ? "No eligible hospitalist can take this right now (everyone is off shift or at their cap) — nothing was sent. Use Manual to choose someone." : "The server rejected this admission — nothing was sent. Please retry.") };
        return s;
      });
    });
    // Optimistic row while the server decides. A round-robin row does not name
    // anyone yet — the server's pick replaces "routing…" when it answers.
    DT.set(function (s) {
      s.sent = [{ id: sentId, initials: fields.initials, provider: routingLabel, complaint: fields.complaint, consultants: consults || [], acuity: fields.acuity || 3, time: "Today · " + fmt.clockLabel(), day: "Today", status: "sent" }].concat(s.sent);
      // The Admissions log is the server's (GET /api/admissions, re-read on
      // the ASSIGNMENT_* frame this send causes). Only the offline local demo,
      // which has no server, keeps a local row (A.CON schedule #7).
      if (localDemoSession) s.admissions = [{ id: admId, at: Date.now(), initials: fields.initials, room: fields.room || "—", provider: routingLabel, specialty: fields.specialty || "General Medicine", acuity: fields.acuity || 3, via: mode === "round_robin" ? "Round-robin" : "Manual", status: "sent" }].concat(s.admissions || []);
      s.__toast = { tone: "sent", title: mode === "manual" ? "Sending assignment to " + provider.name + "…" : "Sending assignment…",
        msg: mode === "manual" ? "Waiting for the server to confirm." : "Round-robin is choosing the next eligible hospitalist." };
      return s;
    });
  };

  // ---- director provider management (A.CON-SHO-29) ------------------------
  // Every rotation input is SERVER state: each control writes to the API and
  // then re-reads the roster and GET /api/rotation/next, so the Next-up card,
  // the row position badges, the ER Quick hint and every OTHER open session
  // (the server announces ROTATION_UPDATED) agree with the planner. Several of
  // these used to change only this tab's copy (Rotation/Off, shift, drag
  // order, Apply-to-all cap) and "All on/off shift" hit a 404.
  //   local  the store's own action, applied first as an instant preview; in
  //          the offline demo (no server) it is the whole action.
  //   onOk   runs after the re-read (e.g. a toast naming the new Next up).
  // A refused write says so and re-reads, which puts the true value back.
  var origProviderActions = {
    toggleWorking: DT.actions.toggleWorking, adjustCap: DT.actions.adjustCap, adjustCensus: DT.actions.adjustCensus,
    bulkWorking: DT.actions.bulkWorking, toggleRotation: DT.actions.toggleRotation, setShiftFor: DT.actions.setShiftFor,
    reorderProviders: DT.actions.reorderProviders, setAllCap: DT.actions.setAllCap, resetRotation: DT.actions.resetRotation,
  };
  function rotationWrite(what, request, local, onOk) {
    if (local) local();
    return request().then(function (r) {
      return rehydrate().then(function () { if (onOk) onOk(r); return r; });
    }, function (e) {
      if (localDemoSession && isNetworkError(e)) return null; // offline demo: the local change is all there is
      var why = String((e && e.message) || "");
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Couldn't " + what,
          msg: isNetworkError(e) ? "No connection — nothing changed on the server."
            : (e && e.status === 403 && /forbidden/i.test(why)) ? "Your role can't change the rotation."
            : (e && e.status === 404) ? "That provider no longer exists — the list has been refreshed."
            : "The server refused the change — the list shows what's actually set." };
        return s;
      });
      return rehydrate();
    });
  }
  function providerById(id) { return (DT.getState().providers || []).find(function (x) { return x.id === id; }) || null; }
  DT.actions.toggleWorking = function (id) {
    var p = providerById(id);
    if (!p) return;
    rotationWrite(p.working ? "take " + p.name + " off shift" : "put " + p.name + " on shift",
      function () { return api("PATCH", "/api/hospitalists/" + bid(id) + "/working-status", { working: !p.working }); },
      function () { origProviderActions.toggleWorking(id); });
  };
  // The hospitalist's OWN On shift (Settings → Availability, and the
  // dashboard's top-bar chip) is their rotation profile's `working` flag on
  // the server — the very flag round-robin reads (A.CON comms-account #1).
  // PATCH .../working-status (the server allows the provider themself); the
  // switch moves only when the server has answered, and a refusal says so.
  var onShiftBusy = false;
  DT.actions.toggleOnShift = function () {
    var mp = DT.getState().myProvider;
    if (!mp || mp.id == null) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not in the rotation", msg: "You have no rotation profile — a director adds you to the rotation." }; return s; });
      return Promise.resolve(false);
    }
    if (onShiftBusy) return Promise.resolve(false);
    onShiftBusy = true;
    var want = !mp.working;
    DT.set(function (s) { s.myProviderSaving = true; return s; });
    return api("PATCH", "/api/hospitalists/" + bid(mp.id) + "/working-status", { working: want }).then(function (h) {
      onShiftBusy = false;
      var now = h && typeof h.working === "boolean" ? h.working : want;
      DT.set(function (s) {
        s.myProviderSaving = false;
        if (s.myProvider && s.myProvider.id === mp.id) s.myProvider = Object.assign({}, s.myProvider, { working: now });
        s.__toast = now
          ? { tone: "accepted", title: "You're on shift", msg: mp.inRotation ? "Round-robin can send you new admissions." : "A director has taken you out of the round-robin, so it still skips you." }
          : { tone: "accepted", title: "You're off shift", msg: "Round-robin skips you until you go back on shift." };
        return s;
      });
      rehydrate();
      return true;
    }, function (e) {
      onShiftBusy = false;
      DT.set(function (s) {
        s.myProviderSaving = false;
        s.__toast = { tone: "rejected", title: "Shift status not changed",
          msg: (isNetworkError(e) ? "No connection" : e && e.status === 403 ? "The server refused it" : "The server refused the change") + " — you are still " + (mp.working ? "on" : "off") + " shift." };
        return s;
      });
      rehydrate();
      return false;
    });
  };
  // Unread-message reminder (PerfectServe parity #5, module
  // messaging.unreadReminder): my opt-in + interval live on the server, which
  // sends the content-free reminder itself (a sweep — not this tab). The
  // screen shows only what the server stored.
  function applyReminder(s, v) {
    s.reminderPrefs = { enabled: !!(v && v.enabled), intervalMin: (v && v.intervalMin) || 10, intervals: (v && Array.isArray(v.intervals)) ? v.intervals : [5, 10, 15, 30] };
    return s;
  }
  DT.actions.loadReminderPrefs = function () {
    if (DT.moduleOn && !DT.moduleOn("messaging.unreadReminder")) {
      DT.set(function (s) { s.reminderPrefs = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/messaging/unread-reminder").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { return applyReminder(s, v); });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.reminderPrefs = null; return s; });
      return null;
    });
  };
  var reminderBusy = false;
  DT.actions.setReminderPrefs = function (enabled, intervalMin) {
    if (reminderBusy) return Promise.resolve(false);
    reminderBusy = true;
    DT.set(function (s) { s.reminderSaving = true; return s; });
    return api("PUT", "/api/messaging/unread-reminder", { enabled: !!enabled, intervalMin: Number(intervalMin) }).then(function (v) {
      reminderBusy = false;
      DT.set(function (s) {
        s.reminderSaving = false;
        applyReminder(s, v);
        s.__toast = s.reminderPrefs.enabled
          ? { tone: "accepted", title: "Unread reminder on", msg: "While messages stay unread, the server sends a push every " + s.reminderPrefs.intervalMin + " min (never while do not disturb is on)." }
          : { tone: "accepted", title: "Unread reminder off", msg: "No more reminder pushes." };
        return s;
      });
      return true;
    }, function (e) {
      reminderBusy = false;
      var msg = moduleRefused(e) ? "Unread-message reminders are switched off for your organization."
        : isNetworkError(e) ? "No connection — nothing was changed."
        : "The server refused it — nothing was changed.";
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      DT.set(function (s) { s.reminderSaving = false; s.__toast = { tone: "rejected", title: "Reminder not changed", msg: msg }; return s; });
      return false;
    });
  };

  // Priority alert sounds (PerfectServe parity #8, module messaging.alertSounds).
  // The server stores my tone per priority (GET / PUT
  // /api/messaging/alert-sounds); THIS open app plays it when a live message
  // from someone else arrives. The tones are synthesised with WebAudio — no
  // audio files, nothing fetched, nothing for the CSP to allow. It is an
  // in-app sound only: an iPhone lock-screen notification (Web Push) plays the
  // system sound, and Settings says so. Nothing plays before the server has
  // answered with my choice, while I am do-not-disturb, or for my own
  // messages; a burst of messages plays one sound.
  var ALERT_TONES = {
    // [frequency Hz, start s, duration s, waveform, peak gain]
    siren: [[960, 0, 0.16, "square", 0.16], [770, 0.18, 0.16, "square", 0.16], [960, 0.36, 0.16, "square", 0.16], [770, 0.54, 0.16, "square", 0.16], [960, 0.72, 0.16, "square", 0.16], [770, 0.9, 0.16, "square", 0.16]],
    alarm: [[880, 0, 0.12, "triangle", 0.3], [880, 0.2, 0.12, "triangle", 0.3], [880, 0.4, 0.12, "triangle", 0.3]],
    chime: [[660, 0, 0.28, "sine", 0.35], [880, 0.22, 0.4, "sine", 0.3]],
    ping: [[1046, 0, 0.2, "sine", 0.3]],
    soft: [[523, 0, 0.35, "sine", 0.18]],
    none: [],
  };
  var audioCtx = null;
  function getAudio(create) {
    if (audioCtx || !create) return audioCtx;
    var AC = (typeof window !== "undefined") && (window.AudioContext || window.webkitAudioContext);
    if (!AC) return null;
    try { audioCtx = new AC(); } catch (e) { audioCtx = null; }
    return audioCtx;
  }
  // Browsers (iPhone Safari above all) only let a page make sound after a
  // tap: create / resume the context on the first gesture, once.
  function unlockAudio() {
    if (DT.moduleOn && !DT.moduleOn("messaging.alertSounds")) return;
    var c = getAudio(true);
    try { if (c && c.state === "suspended" && c.resume) c.resume(); } catch (e) {}
  }
  if (typeof window !== "undefined" && window.addEventListener) {
    ["pointerdown", "touchend", "keydown"].forEach(function (t) { window.addEventListener(t, unlockAudio, { capture: true, passive: true }); });
  }
  function playTone(name) {
    var notes = ALERT_TONES[name];
    if (!notes || !notes.length) return false;
    var c = getAudio(true);
    if (!c) return false;
    try {
      if (c.state === "suspended" && c.resume) c.resume();
      var t0 = c.currentTime + 0.02;
      notes.forEach(function (n) {
        var osc = c.createOscillator(), g = c.createGain();
        osc.type = n[3];
        osc.frequency.setValueAtTime(n[0], t0 + n[1]);
        g.gain.setValueAtTime(0.0001, t0 + n[1]);
        g.gain.exponentialRampToValueAtTime(n[4], t0 + n[1] + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + n[1] + n[2]);
        osc.connect(g); g.connect(c.destination);
        osc.start(t0 + n[1]); osc.stop(t0 + n[1] + n[2] + 0.02);
      });
      return true;
    } catch (e) { return false; }
  }
  DT.alertTones = Object.keys(ALERT_TONES);
  var lastAlertAt = 0;
  function alertSoundFor(raw) {
    if (!raw || raw.id == null || meId == null || raw.senderId === meId || recalled[raw.id]) return;
    if (DT.moduleOn && !DT.moduleOn("messaging.alertSounds")) return;
    var st = DT.getState();
    var prefs = st.soundPrefs;
    if (!prefs) return; // the server has not told us my choice
    if (st.myPrefs && st.myPrefs.dnd) return;
    var pr = raw.priority === "stat" || raw.priority === "urgent" ? raw.priority : "routine";
    var now = Date.now();
    if (now - lastAlertAt < 1500) return;
    if (playTone(prefs[pr])) lastAlertAt = now;
  }
  // The alert tone for a non-message event (a consult request or answer, an
  // admission answered), at the level given — my own choice of sounds, and
  // silent on Do Not Disturb, exactly as for messages.
  function eventSound(level) {
    if (DT.moduleOn && !DT.moduleOn("messaging.alertSounds")) return;
    var st = DT.getState();
    var prefs = st.soundPrefs;
    if (!prefs || (st.myPrefs && st.myPrefs.dnd)) return;
    var now = Date.now();
    if (now - lastAlertAt < 1500) return;
    if (playTone(prefs[level === "stat" || level === "urgent" ? level : "routine"])) lastAlertAt = now;
  }
  function applySounds(s, v) {
    if (!v || typeof v.stat !== "string") return s;
    s.soundPrefs = { stat: v.stat, urgent: v.urgent, routine: v.routine, sounds: Array.isArray(v.sounds) ? v.sounds : DT.alertTones, defaults: v.defaults || null };
    return s;
  }
  DT.actions.loadSoundPrefs = function () {
    if (DT.moduleOn && !DT.moduleOn("messaging.alertSounds")) {
      DT.set(function (s) { s.soundPrefs = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/messaging/alert-sounds").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { return applySounds(s, v); });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.soundPrefs = null; return s; });
      return null;
    });
  };
  // One priority changed: ONE PUT of all three (the server's row), then the
  // screen shows the server's answer.
  DT.actions.setSoundPref = function (priority, tone) {
    var cur = DT.getState().soundPrefs;
    if (!cur || !(priority in { stat: 1, urgent: 1, routine: 1 })) return Promise.resolve(false);
    var body = { stat: cur.stat, urgent: cur.urgent, routine: cur.routine };
    body[priority] = tone;
    return api("PUT", "/api/messaging/alert-sounds", body).then(function (v) {
      DT.set(function (s) { return applySounds(s, v); });
      return true;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      var msg = moduleRefused(e) ? "Alert sounds are switched off for your organization."
        : isNetworkError(e) ? "No connection — nothing was changed."
        : "The server refused it — nothing was changed.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Sound not changed", msg: msg }; return s; });
      return false;
    });
  };
  // Settings' Preview button (a tap, so the browser lets it play).
  DT.actions.previewSound = function (tone) { unlockAudio(); return playTone(tone); };

  // ---- the person's own display preset (module platform.userThemes) --------
  // GET / PUT /api/me/theme holds MY preset, text size and follow-device over
  // the ORGANIZATION's branding (which stays on PATCH /api/org/preferences for
  // its directors). The slice is never persisted: on a shared ward workstation
  // the next clinician must not inherit the previous one's theme, so a fresh
  // page shows the organization's palette until the server answers for whoever
  // is signed in. A save shows the server's answer — a refusal rolls the
  // screen back to what the server holds and says why.
  function applyUserTheme(s, v) {
    if (!v || typeof v.preset !== "string") return s;
    s.userTheme = {
      preset: v.preset, textSize: v.textSize, followDevice: !!v.followDevice,
      presets: Array.isArray(v.presets) ? v.presets : null,
      textSizes: Array.isArray(v.textSizes) ? v.textSizes : null,
      followDevicePresets: Array.isArray(v.followDevicePresets) ? v.followDevicePresets : null,
      defaults: v.defaults || null,
    };
    return s;
  }
  DT.actions.loadMyTheme = function () {
    if (DT.moduleOn && !DT.moduleOn("platform.userThemes")) {
      DT.set(function (s) { s.userTheme = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/me/theme").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { return applyUserTheme(s, v); });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.userTheme = null; return s; });
      return null;
    });
  };
  // One key changed → ONE PUT of the whole row (the server owns all three), and
  // the screen follows the answer. Shown at once so the preview is live, then
  // kept or rolled back by the server.
  DT.actions.setMyTheme = function (patch) {
    var cur = DT.getState().userTheme;
    if (!cur || !patch) return Promise.resolve(false);
    var body = { preset: cur.preset, textSize: cur.textSize, followDevice: !!cur.followDevice };
    ["preset", "textSize", "followDevice"].forEach(function (k) { if (patch[k] !== undefined) body[k] = patch[k]; });
    body.followDevice = !!body.followDevice;
    DT.set(function (s) { s.userTheme = Object.assign({}, cur, body); s.userThemeSave = { state: "saving" }; return s; });
    return api("PUT", "/api/me/theme", body).then(function (v) {
      DT.set(function (s) { s.userThemeSave = { state: "saved", at: Date.now() }; return applyUserTheme(s, v); });
      return true;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      var msg = moduleRefused(e) ? "Personal display presets are switched off for your organization."
        : isNetworkError(e) ? "No connection — nothing was changed."
        : "The server refused it — nothing was changed.";
      DT.set(function (s) { s.userTheme = cur; s.userThemeSave = { state: "error", msg: msg }; s.__toast = { tone: "rejected", title: "Theme not changed", msg: msg }; return s; });
      return false;
    });
  };

  // PIN unlock (PerfectServe parity #7, module security.pin, default off).
  // A PIN re-opens THIS authenticated, locked session; it is not a sign-in.
  // The server holds the scrypt hash and the per-session failure count; this
  // side keeps nothing — not the PIN, not whether one is set — in storage.
  // Settings: GET / PUT (password re-entered) / DELETE /api/security/pin.
  // Lock screen: GET /api/user (lock-exempt) says whether the PIN may be used
  // for this session; POST /api/session/unlock-pin lifts the server's lock.
  function applyPin(s, v) { s.pinStatus = { set: !!(v && v.set), minLength: (v && v.minLength) || 4, maxLength: (v && v.maxLength) || 8 }; return s; }
  /* ── E2 session policy (module enterprise.sessionPolicy) ──────────────────
   * The card shows what the SERVER holds: the stored values, the values in
   * force and the bounds it will accept. Every control sends one request and
   * takes the server's answer back — nothing is enforced here.
   */
  function sessionPolicyRefusal(e, title) {
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    var msg = moduleRefused(e) ? "Session policy is switched off for your organization."
      : (e && e.status === 403) ? "Only a hospitalist director can change the session policy."
      : (e && e.status === 400) ? "The server refused that value — pick one from the list."
      : isNetworkError(e) ? "No connection — nothing was changed."
      : "The server refused the change — nothing was saved.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
  }
  DT.actions.loadSessionPolicy = function () {
    if (DT.moduleOn && !DT.moduleOn("enterprise.sessionPolicy")) {
      DT.set(function (s) { s.sessionPolicy = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/org/session-policy").then(function (v) {
      // A page refresh on Settings asks before the session has been confirmed;
      // that answer belongs to the earlier identity, so ask again as this one
      // rather than leave the card reading "loading" for good.
      if (epoch !== authEpoch) return DT.getState().session ? DT.actions.loadSessionPolicy() : null;
      if (!v) return null;
      DT.set(function (s) { s.sessionPolicy = v; return s; });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.sessionPolicy = null; return s; });
      return null;
    });
  };
  // `patch` carries only the fields being changed; null clears one back to the
  // platform default.
  DT.actions.saveSessionPolicy = function (patch) {
    DT.set(function (s) { s.sessionPolicySaving = true; return s; });
    return api("PUT", "/api/org/session-policy", patch || {}).then(function (v) {
      DT.set(function (s) {
        s.sessionPolicy = v; s.sessionPolicySaving = false;
        s.__toast = { tone: "accepted", title: "Session policy updated", msg: sessionPolicySentence(v && v.effective) };
        return s;
      });
      return v;
    }, function (e) {
      DT.set(function (s) { s.sessionPolicySaving = false; return s; });
      sessionPolicyRefusal(e, "Not saved");
      return null;
    });
  };
  DT.actions.clearSessionPolicy = function () {
    DT.set(function (s) { s.sessionPolicySaving = true; return s; });
    return api("DELETE", "/api/org/session-policy").then(function (v) {
      DT.set(function (s) {
        s.sessionPolicy = v; s.sessionPolicySaving = false;
        s.__toast = { tone: "accepted", title: "Back to the default", msg: sessionPolicySentence(v && v.effective) };
        return s;
      });
      return v;
    }, function (e) {
      DT.set(function (s) { s.sessionPolicySaving = false; return s; });
      sessionPolicyRefusal(e, "Not cleared");
      return null;
    });
  };
  // One sentence describing what the server now enforces — never a promise it
  // does not keep.
  function sessionPolicySentence(eff) {
    if (!eff) return "The server's answer was read back.";
    var parts = ["signed out after " + eff.idleMinutes + " minutes idle"];
    if (eff.maxConcurrent != null) parts.push(eff.maxConcurrent + " session" + (eff.maxConcurrent === 1 ? "" : "s") + " at a time per person (the oldest ends)");
    if (eff.absoluteHours != null) parts.push("every session ends after " + eff.absoluteHours + " hour" + (eff.absoluteHours === 1 ? "" : "s"));
    return "Now in force: " + parts.join("; ") + ".";
  }
  // "Sign out everywhere else" — mine. This session keeps working; every
  // other one of mine is over, on every device.
  DT.actions.signOutEverywhere = function () {
    return api("POST", "/api/account/sessions/revoke-all", {}).then(function (v) {
      var n = (v && v.sessionsEnded) || 0;
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Signed out everywhere else",
          msg: n ? "The server ended " + n + " other session" + (n === 1 ? "" : "s") + ". This device stays signed in." : "No other session was open. This device stays signed in." };
        return s;
      });
      return v;
    }, function (e) { sessionPolicyRefusal(e, "Not signed out"); return null; });
  };
  // A director / the operator signing ONE person out of every device.
  DT.actions.signOutUserEverywhere = function (userId, name) {
    return api("POST", "/api/accounts/" + Number(userId) + "/sessions/revoke-all", {}).then(function (v) {
      var n = (v && v.sessionsEnded) || 0;
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Signed out everywhere",
          msg: (name ? name : "That person") + (n ? " was signed out of " + n + " session" + (n === 1 ? "" : "s") + "." : " had no session open.") + " Their account still works — they can sign in again." };
        return s;
      });
      return v;
    }, function (e) { sessionPolicyRefusal(e, "Not signed out"); return null; });
  };

  /* ── E2 single sign-on (module enterprise.sso) ────────────────────────────
   * The sign-in screen asks the SERVER whether a typed org code has single
   * sign-on, and the server answers the same thing for an unknown code, so
   * nothing here can be used to discover which hospitals exist. The client
   * never holds an issuer, a client secret or a token: `startSso` hands the
   * browser the URL the server built and the identity provider takes over.
   */
  var ssoLookups = {};   // orgCode (upper) -> promise, so typing asks once
  DT.actions.ssoAvailable = function (orgCode) {
    var code = String(orgCode || "").trim().toUpperCase();
    if (code.length < 2) return Promise.resolve(null);
    if (ssoLookups[code]) return ssoLookups[code];
    var p = rawApi("POST", "/api/auth/sso/available", { orgCode: code }).then(function (d) {
      var v = (d && d.sso) ? { sso: true, label: String(d.label || "") } : { sso: false };
      DT.set(function (s) {
        s.ssoOffers = Object.assign({}, s.ssoOffers || {});
        s.ssoOffers[code] = v;
        return s;
      });
      return v;
    }, function () {
      // Unreachable server: offer nothing rather than a button that cannot work.
      delete ssoLookups[code];
      return null;
    });
    ssoLookups[code] = p;
    return p;
  };
  // Send the person to their identity provider. The server builds the URL
  // (PKCE, state and nonce are its session's, never the client's).
  DT.actions.startSso = function (orgCode) {
    var code = String(orgCode || "").trim();
    DT.set(function (s) { s.loginError = null; s.ssoStarting = true; return s; });
    return rawApi("POST", "/api/auth/sso/start", { orgCode: code }).then(function (d) {
      if (!d || !d.url) throw new Error("sso_unavailable");
      try { window.location.assign(d.url); } catch (e) { window.location.href = d.url; }
      return d.url;
    }, function (e) {
      DT.set(function (s) {
        s.ssoStarting = false;
        s.loginError = (e && e.status === 404)
          ? "Single sign-on isn't set up for that organization code."
          : "Couldn't reach your organization's sign-in service. Try again, or sign in with your password.";
        return s;
      });
      return null;
    });
  };
  // The sign-in screen reads ?sso=<code> after the identity provider sends
  // the browser back: "ok" is a successful sign-in (the session cookie is
  // already set), anything else is a refusal the server named.
  var SSO_RETURN = {
    ok: null,
    state: "That sign-in didn't complete — please start again.",
    expired: "That sign-in took too long. Please start again.",
    no_code: "Your organization's sign-in service didn't return a code.",
    idp_refused: "Your organization's sign-in service refused the sign-in.",
    not_available: "Single sign-on is no longer available for that organization.",
    no_username: "Your organization's sign-in service didn't send a username DocTurn can use.",
    no_role: "Your organization's sign-in service signed you in, but you are not in a group that DocTurn gives access to. Ask your administrator.",
    disabled: "That account has been deactivated. Ask a director to restore it.",
    mfa_required: "Your organization requires two-factor authentication for this role, and your sign-in service didn't confirm it did one. Ask your administrator to require MFA in its DocTurn policy.",
    discovery: "DocTurn couldn't reach your organization's sign-in service.",
    issuer_mismatch: "Your organization's sign-in service is misconfigured (its issuer does not match).",
    jwks: "DocTurn couldn't verify your organization's sign-in service.",
    token: "Your organization's sign-in service refused DocTurn's request.",
    id_token: "DocTurn couldn't verify the sign-in your organization's service returned.",
  };
  DT.actions.readSsoReturn = function () {
    var code = null;
    try { code = new URLSearchParams(window.location.search).get("sso"); } catch (e) { return null; }
    if (!code) return null;
    // Take it out of the address bar: it is a one-off result, not state.
    try {
      var clean = window.location.pathname + window.location.hash;
      if (window.history && window.history.replaceState) window.history.replaceState({}, "", clean);
    } catch (e) {}
    var msg = SSO_RETURN[code];
    if (msg === undefined) msg = "That sign-in didn't complete — please start again.";
    if (msg) DT.set(function (s) { s.loginError = msg; return s; });
    return code;
  };

  /* ── E2 the director's single-sign-on card ─────────────────────────────── */
  function ssoAdminRefusal(e, title) {
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    var msg = moduleRefused(e) ? "Single sign-on is switched off for your organization."
      : (e && e.status === 403) ? "Only a hospitalist director can change single sign-on."
      : (e && e.body && e.body.message) ? e.body.message
      : isNetworkError(e) ? "No connection — nothing was changed."
      : "The server refused it — nothing was saved.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
  }
  DT.actions.loadSsoConnection = function () {
    if (DT.moduleOn && !DT.moduleOn("enterprise.sso")) {
      DT.set(function (s) { s.ssoConnection = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/org/sso").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { s.ssoConnection = v; return s; });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.ssoConnection = null; return s; });
      return null;
    });
  };
  DT.actions.saveSsoConnection = function (patch) {
    DT.set(function (s) { s.ssoSaving = true; return s; });
    return api("PUT", "/api/org/sso", patch || {}).then(function (v) {
      DT.set(function (s) {
        s.ssoConnection = v; s.ssoSaving = false; s.ssoTest = null;
        s.__toast = { tone: "accepted", title: "Single sign-on saved",
          msg: v && v.ssoRequired ? "Your staff now sign in through your identity provider; passwords are refused." : "Your staff can now sign in through your identity provider." };
        return s;
      });
      return v;
    }, function (e) {
      DT.set(function (s) { s.ssoSaving = false; return s; });
      ssoAdminRefusal(e, "Not saved");
      return null;
    });
  };
  DT.actions.removeSsoConnection = function () {
    DT.set(function (s) { s.ssoSaving = true; return s; });
    return api("DELETE", "/api/org/sso").then(function (v) {
      DT.set(function (s) {
        s.ssoConnection = v; s.ssoSaving = false; s.ssoTest = null;
        s.__toast = { tone: "accepted", title: "Single sign-on removed", msg: "Your staff sign in with their DocTurn passwords again." };
        return s;
      });
      return v;
    }, function (e) {
      DT.set(function (s) { s.ssoSaving = false; return s; });
      ssoAdminRefusal(e, "Not removed");
      return null;
    });
  };
  // "Test connection": the SERVER fetches the issuer and reports what came
  // back. The client shows that answer and nothing of its own.
  DT.actions.testSsoConnection = function () {
    DT.set(function (s) { s.ssoTesting = true; s.ssoTest = null; return s; });
    return api("POST", "/api/org/sso/test", {}).then(function (v) {
      DT.set(function (s) { s.ssoTesting = false; s.ssoTest = v || null; return s; });
      return v;
    }, function (e) {
      DT.set(function (s) { s.ssoTesting = false; s.ssoTest = { ok: false, reason: (e && e.message) || "error", message: "The test could not be run." }; return s; });
      ssoAdminRefusal(e, "Not tested");
      return null;
    });
  };

  /* ── E2 SCIM provisioning (module enterprise.scim) ────────────────────────
   * The card holds no secret: the token exists in the POST response only, is
   * shown once and is never stored, persisted or re-read.
   */
  function scimRefusal(e, title) {
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    var msg = moduleRefused(e) ? "SCIM provisioning is switched off for your organization."
      : (e && e.status === 403) ? "Only a hospitalist director can manage SCIM tokens."
      : (e && e.status === 409) ? "You already have five active tokens — revoke one first."
      : (e && e.status === 400) ? "Give the token a short label (what it is for)."
      : isNetworkError(e) ? "No connection — nothing was changed."
      : "The server refused it — nothing was changed.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
  }
  DT.actions.loadScimTokens = function () {
    if (DT.moduleOn && !DT.moduleOn("enterprise.scim")) {
      DT.set(function (s) { s.scim = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/org/scim-tokens").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { s.scim = v; return s; });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.scim = null; return s; });
      return null;
    });
  };
  // Returns the token ONCE, for the screen to show; it is deliberately not put
  // in the store (nothing persists it, nothing re-renders it later).
  DT.actions.createScimToken = function (label) {
    return api("POST", "/api/org/scim-tokens", { label: String(label || "").trim() }).then(function (v) {
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Token created", msg: "Copy it now — DocTurn keeps only a hash of it and cannot show it again." };
        return s;
      });
      return DT.actions.loadScimTokens().then(function () { return v; });
    }, function (e) { scimRefusal(e, "Not created"); return null; });
  };
  DT.actions.revokeScimToken = function (id) {
    return api("DELETE", "/api/org/scim-tokens/" + Number(id)).then(function (v) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Token revoked", msg: "Any connector using it is refused from now on." }; return s; });
      return DT.actions.loadScimTokens().then(function () { return v; });
    }, function (e) { scimRefusal(e, "Not revoked"); return null; });
  };

  /* ── Organization billing (module `billing`; docs/BILLING.md) ─────────────
   * Every number on either billing screen is the server's. Nothing here
   * decides a price, a seat count or whether an invoice is paid: the client
   * reads /api/billing (the hospital) and /api/dev/billing/* (the operator)
   * and sends the operator's actions back. A refused request says WHICH
   * feature is off and re-reads the module map at once, so the control
   * disappears instead of lying for a minute.
   */
  function billingRefusal(e, title, fallback) {
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    var msg = moduleRefused(e) ? "Billing is switched off for your organization."
      : (e && e.status === 403) ? "Your role cannot see or change billing."
      : (e && e.status === 402) ? ((e.body && e.body.message) || "A billing limit refused it — nothing was changed.")
      : (e && e.status === 409) ? ((e.body && e.body.message) || "The server refused it — nothing was changed.")
      : (e && e.status === 400) ? ((e.body && e.body.message) || "Check the values — the server refused them and nothing was changed.")
      : (e && e.status === 502 && e.body && e.body.message) ? e.body.message
      : isNetworkError(e) ? "No connection — nothing was changed."
      : (fallback || "The server refused it — nothing was changed.");
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
  }

  DT.actions.loadBilling = function () {
    if (DT.moduleOn && !DT.moduleOn("billing")) {
      DT.set(function (s) { s.billing = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/billing").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { s.billing = v; return s; });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.billing = null; return s; });
      return null;
    });
  };

  DT.actions.saveBillingContact = function (body) {
    DT.set(function (s) { if (s.billing) s.billing = Object.assign({}, s.billing, { contactSaving: true }); return s; });
    return api("PATCH", "/api/billing/contact", body).then(function (v) {
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Billing contact saved", msg: "DocTurn will send your invoices to this contact." };
        return s;
      });
      return DT.actions.loadBilling().then(function () { return v; });
    }, function (e) {
      DT.set(function (s) { if (s.billing) s.billing = Object.assign({}, s.billing, { contactSaving: false }); return s; });
      billingRefusal(e, "Not saved");
      return null;
    });
  };

  /** Stream one invoice to a file. The server renders it; nothing is built here. */
  DT.actions.downloadInvoice = function (id) {
    var path = "/api/billing/invoices/" + Number(id) + "/download";
    var headers = {};
    if (DEMO_TOKEN) headers.Authorization = "Bearer " + DEMO_TOKEN;
    var req = lockActive() ? Promise.reject(lockedError()) : fetch(path, { credentials: "include", headers: headers });
    return req.then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          var code = "download_failed";
          try { var b = JSON.parse(t); if (b && b.error) code = b.error; } catch (_) {}
          var e = new Error(code); e.status = res.status; throw e;
        });
      }
      var cd = (res.headers && res.headers.get && res.headers.get("Content-Disposition")) || "";
      var m = cd.match(/filename="([^"]+)"/);
      var name = m ? m[1] : "docturn-invoice.csv";
      return res.text().then(function (text) {
        var url = URL.createObjectURL(new Blob([text], { type: res.headers.get("Content-Type") || "text/csv" }));
        var link = document.createElement("a"); link.href = url; link.download = name;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Invoice downloaded", msg: name }; return s; });
        return { name: name };
      });
    }).catch(function (e) {
      billingRefusal(e, "Download failed", "The server refused the download — nothing was saved.");
      return null;
    });
  };

  /* ── the operator's console ─────────────────────────────────────────────── */

  function devBillingBusy(on) {
    DT.set(function (s) { s.devBilling = Object.assign({}, s.devBilling || {}, { busy: !!on }); return s; });
  }

  /* ── Live demo (synthetic instances only) ─────────────────────────────────
     The server drives the demo accounts through the real endpoints. This poll
     shows its status and tells the server which accounts have the app open,
     so it never acts as them. Nothing is polled on a real-PHI instance. */
  var liveDemoTimer = null, liveDemoSeq = 0;
  function pollLiveDemo() {
    var st = DT.getState();
    if (!st.session || st.syntheticData === false || lockActive() || localDemoSession) return;
    // Hidden tabs do not poll — unless a demo is running: the poll is also how
    // the server knows this account is being presented and must not be driven.
    if (typeof document !== "undefined" && document.hidden && !(st.liveDemo && st.liveDemo.running)) return;
    // Nothing to ask where the server said the feature does not exist here.
    if (st.liveDemo && st.liveDemo.available === false) return;
    // A quiet read: a 401 here is NOT how a session ends (the identity probe
    // owns that), so this never goes through api()'s sign-out handling.
    var seq = liveDemoSeq;
    fetch("/api/demo/live", { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (x) { return x.ok ? x.json() : null; })
      .then(function (r) {
        // Dropped when a Go live / Stop / Next was sent meanwhile (its answer
        // is newer), and skipped when nothing changed (no re-render).
        if (!r || seq !== liveDemoSeq || DT.getState().session !== st.session) return;
        if (JSON.stringify(DT.getState().liveDemo) === JSON.stringify(r)) return;
        DT.set(function (s) { s.liveDemo = r; return s; });
      }, function () {});
  }
  // Every 5 s; every 1.5 s while the guided story runs, so its caption card
  // keeps pace with what happens on screen.
  function scheduleLiveDemoPoll() {
    clearTimeout(liveDemoTimer);
    var ld = DT.getState().liveDemo;
    var every = ld && ld.running && ld.mode === "story" ? 1500 : 5000;
    liveDemoTimer = setTimeout(function () { pollLiveDemo(); scheduleLiveDemoPoll(); }, every);
  }
  if (typeof window !== "undefined") { setTimeout(pollLiveDemo, 600); scheduleLiveDemoPoll(); }
  DT.actions.setLiveDemo = function (on, pace, mode) {
    var body = { on: !!on, pace: pace || "steady" };
    if (mode) body.mode = mode;
    var epoch = authEpoch;
    liveDemoSeq++;
    return api("POST", "/api/demo/live", body).then(function (r) {
      if (epoch !== authEpoch) return null;
      liveDemoSeq++;
      DT.set(function (s) {
        var wasStory = s.liveDemo && s.liveDemo.running && s.liveDemo.mode === "story";
        s.liveDemo = r;
        if (!on) s.__toast = { tone: "accepted", title: "Live demo stopped", msg: "Everything it created stays on the board until you clear it." };
        else if (mode === "story") s.__toast = null; // the story card speaks for itself
        else if (!wasStory || mode === "free") s.__toast = { tone: "accepted", title: "Live demo on", msg: "Admissions, messages and consults will start arriving. It stops by itself after 30 minutes." };
        return s;
      });
      scheduleLiveDemoPoll();
      return r;
    }, function () {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Live demo unavailable", msg: "It runs only on a test-data instance, inside a hospital (not the developer console)." }; return s; });
      return null;
    });
  };

  DT.actions.storyControl = function (action) {
    var epoch = authEpoch;
    liveDemoSeq++;
    return api("POST", "/api/demo/live", { on: true, story: action }).then(function (r) {
      if (epoch !== authEpoch) return null;
      liveDemoSeq++;
      DT.set(function (s) { s.liveDemo = r; return s; });
      return r;
    }, function () { return null; });
  };

  DT.actions.loadDevBilling = function () {
    var epoch = authEpoch;
    return Promise.all([
      get("/api/dev/billing/contracts"),
      // One failing side read never blanks the console: it shows as empty.
      get("/api/dev/billing/plans").catch(function () { return null; }),
      get("/api/dev/billing/invoices").catch(function () { return null; }),
      get("/api/dev/purchase-requests").catch(function () { return null; }),
    ]).then(function (r) {
      if (epoch !== authEpoch) return null;
      var contracts = r[0], plans = r[1], invoices = r[2];
      if (!contracts) { DT.set(function (s) { s.devBilling = s.devBilling && s.devBilling.tenants ? Object.assign({}, s.devBilling, { busy: false }) : { error: true }; return s; }); return null; }
      DT.set(function (s) {
        s.devBilling = {
          tenants: contracts.tenants || [],
          totals: contracts.totals || { tenants: 0, committedByCurrency: {} },
          stripe: contracts.stripe || null,
          plans: (plans && plans.plans) || [],
          invoices: (invoices && invoices.invoices) || [],
          invoiceTotals: (invoices && invoices.totals) || null,
          // Money Stripe received for an invoice voided here — the owner decides.
          attention: (invoices && invoices.attention) || [],
          seatRule: contracts.seatRule || null,
          purchaseRequests: (r[3] && r[3].requests) || [],
          busy: false,
        };
        return s;
      });
      return DT.getState().devBilling;
    }, function () {
      // Keep what is on screen after a failed re-read; a first load that
      // failed says so (with "Try again") instead of "Reading…" forever.
      if (epoch === authEpoch) DT.set(function (s) { s.devBilling = s.devBilling && s.devBilling.tenants ? Object.assign({}, s.devBilling, { busy: false }) : { error: true }; return s; });
      return null;
    });
  };

  function devBillingWrite(p, title, msg) {
    devBillingBusy(true);
    return p.then(function (v) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: title, msg: msg }; return s; });
      return DT.actions.loadDevBilling().then(function () { return v || true; });
    }, function (e) {
      devBillingBusy(false);
      billingRefusal(e, "Not saved");
      return null;
    });
  }

  DT.actions.createBillingPlan = function (body) {
    return devBillingWrite(api("POST", "/api/dev/billing/plans", body), "Plan created", "It is now offerable on a contract.");
  };
  DT.actions.setPlanOnWebsite = function (id, on) {
    return devBillingWrite(api("PATCH", "/api/dev/billing/plans/" + Number(id), { showOnWebsite: !!on }),
      on ? "Plan on the website" : "Plan hidden from the website",
      on ? "Its price now shows on /home#pricing." : "/home no longer lists it.");
  };
  DT.actions.setPurchaseRequestStatus = function (id, status) {
    return devBillingWrite(api("PATCH", "/api/dev/purchase-requests/" + Number(id), { status: status }),
      "Order request updated", "Marked " + status + ".");
  };
  DT.actions.saveDevContract = function (orgId, body) {
    return devBillingWrite(api("PUT", "/api/dev/billing/contracts/" + Number(orgId), body),
      "Contract saved", "Recorded in this hospital's own audit trail.");
  };
  DT.actions.clearDevContract = function (orgId) {
    return devBillingWrite(api("DELETE", "/api/dev/billing/contracts/" + Number(orgId)),
      "Contract removed", "This hospital is unbilled again. Its draft invoices were voided; issued ones stay owed.");
  };
  DT.actions.generateInvoice = function (orgId, periodStart, periodEnd) {
    devBillingBusy(true);
    return api("POST", "/api/dev/billing/invoices", { orgId: Number(orgId), periodStart: periodStart, periodEnd: periodEnd }).then(function (v) {
      var ch = v && v.charged;
      DT.set(function (s) {
        s.__toast = {
          tone: "accepted",
          title: "Draft invoice created",
          msg: ch && ch.clamped
            ? "Charged " + ch.periodStart + " to " + ch.periodEnd + " only — the days under the contract. Review it, then issue."
            : "Every line cites the daily account counts it used. Review it, then issue.",
        };
        return s;
      });
      return DT.actions.loadDevBilling().then(function () { return v || true; });
    }, function (e) {
      devBillingBusy(false);
      billingRefusal(e, "No invoice made");
      return null;
    });
  };
  DT.actions.issueInvoice = function (id) {
    return devBillingWrite(api("POST", "/api/dev/billing/invoices/" + Number(id) + "/issue", {}),
      "Invoice issued", "Its number is fixed and the hospital can download it.");
  };
  DT.actions.voidInvoice = function (id, reason) {
    return devBillingWrite(api("POST", "/api/dev/billing/invoices/" + Number(id) + "/void", { reason: reason }),
      "Invoice voided", "The number is kept forever and is never reused.");
  };
  /**
   * Push an ISSUED invoice to Stripe for collection (module `billing.stripe`).
   * The hospital is emailed by STRIPE only if the contract opted in, so the
   * confirmation says which of the two happened — never "emailed" when it was
   * not.
   */
  DT.actions.pushInvoiceToStripe = function (id) {
    devBillingBusy(true);
    return api("POST", "/api/dev/billing/invoices/" + Number(id) + "/stripe", {}).then(function (v) {
      DT.set(function (s) {
        s.__toast = {
          tone: "accepted",
          title: "Sent to Stripe",
          msg: (v && v.emailed)
            ? "Stripe will email the hospital's billing contact (this contract opted in)."
            : "Stripe is holding it for collection. It will NOT email the hospital — this contract has not opted in.",
        };
        return s;
      });
      return DT.actions.loadDevBilling().then(function () { return v || true; });
    }, function (e) {
      devBillingBusy(false);
      billingRefusal(e, "Not sent to Stripe",
        "The server refused it — nothing was sent to Stripe and nothing was changed.");
      return null;
    });
  };

  /** Record money received: { reference, amountCents?, receivedOn? } (a bare string is a reference). */
  DT.actions.markInvoicePaid = function (id, body) {
    var b = typeof body === "string" || body == null ? { reference: body || "" } : body;
    devBillingBusy(true);
    return api("POST", "/api/dev/billing/invoices/" + Number(id) + "/mark-paid", b).then(function (v) {
      var inv = v && v.invoice;
      DT.set(function (s) {
        s.__toast = inv && inv.status !== "paid"
          ? { tone: "accepted", title: "Partial payment recorded", msg: "The invoice stays open for the balance still owed." }
          : { tone: "accepted", title: "Invoice paid", msg: "Recorded with your name, the date and the reference, in the hospital's trail." };
        return s;
      });
      return DT.actions.loadDevBilling().then(function () { return v || true; });
    }, function (e) {
      devBillingBusy(false);
      billingRefusal(e, "Payment not recorded");
      return null;
    });
  };

  DT.actions.loadPin = function () {
    if (DT.moduleOn && !DT.moduleOn("security.pin")) {
      DT.set(function (s) { s.pinStatus = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/security/pin").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { return applyPin(s, v); });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.pinStatus = null; return s; });
      return null;
    });
  };
  function pinRefusal(e, title) {
    var why = String((e && e.message) || "");
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    var msg = moduleRefused(e) ? "PIN unlock is switched off for your organization."
      : why === "wrong_password" ? "That password is not right — nothing was changed."
      : why === "weak_pin" ? "Use 4–8 digits that are not one repeated digit or a straight run like 1234."
      : why === "validation_error" ? "A PIN is 4–8 digits, and your password is required."
      : (e && e.status === 429) ? "Too many attempts — wait a minute and try again."
      : isNetworkError(e) ? "No connection — nothing was changed."
      : "The server refused it — nothing was changed.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
  }
  DT.actions.setPin = function (currentPassword, pin) {
    return api("PUT", "/api/security/pin", { currentPassword: String(currentPassword || ""), pin: String(pin || "") }).then(function (v) {
      DT.set(function (s) {
        var had = s.pinStatus && s.pinStatus.set;
        applyPin(s, v);
        s.__toast = { tone: "accepted", title: had ? "PIN changed" : "PIN set", msg: "Your PIN re-opens this account when it is locked. Five wrong PINs and the password is required." };
        return s;
      });
      return true;
    }, function (e) { pinRefusal(e, "PIN not saved"); return false; });
  };
  DT.actions.removePin = function () {
    return api("DELETE", "/api/security/pin").then(function (v) {
      DT.set(function (s) { applyPin(s, v); s.__toast = { tone: "accepted", title: "PIN removed", msg: "Unlocking needs your password." }; return s; });
      return true;
    }, function (e) { pinRefusal(e, "PIN not removed"); return false; });
  };
  // Lock screen: may this locked session be re-opened with a PIN? Asked of the
  // server each time the lock screen opens (never remembered).
  // The lock screen opens before POST /api/session/lock has landed, so the
  // question waits for that call first (the server only says pinUnlock for a
  // session it has locked).
  DT.actions.pinUnlockAvailable = function () {
    return Promise.resolve(lockInFlight).then(function () {
      return rawApi("GET", "/api/user");
    }).then(function (u) { return !!(u && u.locked && u.pinUnlock); }, function () { return false; });
  };
  // Re-open the locked session with the PIN. On success the server lifted its
  // lock on this same session: clear the tab's lock flag and re-establish
  // everything the lock dropped (socket, data) through the normal restore.
  // Resolves { ok } or { ok:false, error, attemptsLeft?, passwordRequired? }.
  DT.actions.unlockWithPin = function (pin) {
    return rawApi("POST", "/api/session/unlock-pin", { pin: String(pin || "") }).then(function () {
      try { if (window.__dtLock) window.__dtLock.clear(); } catch (e) {}
      return Promise.resolve(restoreSession()).then(function () { return { ok: true }; });
    }, function (e) {
      var b = (e && e.body) || {};
      if (e && e.status === 401) return { ok: false, error: "signed_out", passwordRequired: true };
      if (e && e.status === 429) return { ok: false, error: "rate_limited" };
      if (moduleRefused(e)) return { ok: false, error: "module_disabled", passwordRequired: true };
      if (isNetworkError(e)) return { ok: false, error: "network" };
      return { ok: false, error: String((e && e.message) || "refused"), attemptsLeft: typeof b.attemptsLeft === "number" ? b.attemptsLeft : undefined, passwordRequired: !!b.passwordRequired };
    });
  };

  // End shift / Start shift (PerfectServe parity #4, module shift.handoff).
  // ONE server action each (POST /api/shift/end | /start, one transaction on
  // the server); the screen shows the server's answer — shiftStatus, my
  // profile's On shift, my DND / covering / away message — never a guess.
  function applyShift(s, v) {
    s.shiftStatus = { hasProfile: !!v.hasProfile, working: !!v.working, pendingCount: v.pendingCount | 0, acceptedCount: v.acceptedCount | 0,
      coveringUserId: v.coveringUserId != null ? v.coveringUserId : null, dnd: !!v.dnd, awayMessage: v.awayMessage || "" };
    if (s.myProvider) s.myProvider = Object.assign({}, s.myProvider, { working: !!v.working });
    var p = Object.assign({}, s.myPrefs);
    p.dnd = !!v.dnd; p.coveringUserId = s.shiftStatus.coveringUserId; p.awayMessage = s.shiftStatus.awayMessage;
    s.myPrefs = p;
    return s;
  }
  var SHIFT_REFUSALS = {
    covering_required: function (b) { var n = (b && b.pendingCount) | 0; return "You have " + n + " pending request" + (n === 1 ? "" : "s") + " — choose a covering provider to hand " + (n === 1 ? "it" : "them") + " to."; },
    covering_not_in_rotation: function () { return "Your pending requests can only go to someone in the rotation — choose a covering provider with a rotation profile."; },
    covering_off_shift: function () { return "That covering provider is off shift, so they could not answer your pending requests — choose someone on shift."; },
    covering_is_consultant: function () { return "That doctor is a consultant and does not take admissions — choose a hospitalist on shift."; },
    covering_not_found: function () { return "That covering provider is not in your organization."; },
    covering_inactive: function () { return "That account is deactivated — choose another covering provider."; },
    covering_is_self: function () { return "Choose someone other than yourself to cover."; },
    not_on_shift: function () { return "You are already off shift."; },
    already_on_shift: function () { return "You are already on shift."; },
    no_rotation_profile: function () { return "You have no rotation profile — a director adds you to the rotation."; },
  };
  function shiftRefused(e, title) {
    var why = String((e && e.message) || "");
    var body = e && e.body;
    var msg = moduleRefused(e)
      ? (body && body.module === "messaging.dnd" ? "Do not disturb is switched off for your organization — end the shift without it." : "End shift is switched off for your organization.")
      : SHIFT_REFUSALS[why] ? SHIFT_REFUSALS[why](body)
      : isNetworkError(e) ? "No connection — nothing was changed."
      : "The server refused it — nothing was changed.";
    if (moduleRefused(e)) refreshModulesAfterRefusal();
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
    return { ok: false, error: why };
  }
  DT.actions.loadShift = function () {
    if (DT.moduleOn && !DT.moduleOn("shift.handoff")) {
      DT.set(function (s) { s.shiftStatus = null; return s; });
      return Promise.resolve(null);
    }
    var epoch = authEpoch;
    return get("/api/shift").then(function (v) {
      if (epoch !== authEpoch || !v) return null;
      DT.set(function (s) { return applyShift(s, v); });
      return v;
    }, function (e) {
      if (moduleRefused(e)) refreshModulesAfterRefusal();
      if (epoch === authEpoch) DT.set(function (s) { s.shiftStatus = null; return s; });
      return null;
    });
  };
  var shiftBusy = false;
  DT.actions.endShift = function (opts) {
    if (shiftBusy) return Promise.resolve({ ok: false, error: "busy" });
    var o = opts || {};
    var body = {};
    if (o.coveringUserId != null) body.coveringUserId = Number(o.coveringUserId);
    // DND and the away message are messaging.dnd's: never sent while it is off.
    var dndOn = !DT.moduleOn || DT.moduleOn("messaging.dnd");
    if (dndOn && o.dnd === true) body.dnd = true;
    if (dndOn && typeof o.awayMessage === "string" && o.awayMessage.trim()) body.awayMessage = o.awayMessage.trim().slice(0, 280);
    shiftBusy = true;
    DT.set(function (s) { s.shiftSaving = true; return s; });
    return api("POST", "/api/shift/end", body).then(function (v) {
      shiftBusy = false;
      var moved = (v && v.handedOff) | 0, kept = (v && v.acceptedKept) | 0;
      DT.set(function (s) {
        s.shiftSaving = false;
        applyShift(s, v || {});
        s.__toast = { tone: "accepted", title: "Shift ended",
          msg: "You're off shift — round-robin skips you." +
            (moved ? " " + moved + " pending request" + (moved === 1 ? "" : "s") + " handed to your covering provider." : "") +
            (kept ? " " + kept + " accepted patient" + (kept === 1 ? "" : "s") + " stay with you." : "") };
        return s;
      });
      rehydrate();
      return { ok: true, handedOff: moved, acceptedKept: kept };
    }, function (e) {
      shiftBusy = false;
      DT.set(function (s) { s.shiftSaving = false; return s; });
      var out = shiftRefused(e, "Shift not ended");
      DT.actions.loadShift();
      return out;
    });
  };
  DT.actions.startShift = function () {
    if (shiftBusy) return Promise.resolve({ ok: false, error: "busy" });
    shiftBusy = true;
    DT.set(function (s) { s.shiftSaving = true; return s; });
    return api("POST", "/api/shift/start", {}).then(function (v) {
      shiftBusy = false;
      DT.set(function (s) {
        s.shiftSaving = false;
        applyShift(s, v || {});
        s.__toast = { tone: "accepted", title: "Shift started", msg: "You're on shift and do not disturb is off — round-robin can send you new admissions." };
        return s;
      });
      rehydrate();
      return { ok: true };
    }, function (e) {
      shiftBusy = false;
      DT.set(function (s) { s.shiftSaving = false; return s; });
      var out = shiftRefused(e, "Shift not started");
      DT.actions.loadShift();
      return out;
    });
  };
  DT.actions.adjustCap = function (id, d) {
    var p = providerById(id);
    if (!p) return;
    rotationWrite("change " + p.name + "'s cap",
      function () { return api("PATCH", "/api/physicians/" + bid(id) + "/capacity", { patientCap: Math.max(1, p.cap + d) }); },
      function () { origProviderActions.adjustCap(id, d); });
  };
  DT.actions.adjustCensus = function (id, d) {
    var p = providerById(id);
    if (!p) return;
    rotationWrite("change " + p.name + "'s census",
      function () { return api("PATCH", "/api/hospitalists/" + bid(id) + "/census", { currentPatientCount: Math.max(0, p.census + d), reason: "manual adjustment" }); },
      function () { origProviderActions.adjustCensus(id, d); });
  };
  // Typed census / cap (the Director's provider row). The server's limits,
  // said BEFORE anything is sent: a cap is 1–50, and a census cannot exceed
  // that provider's cap (the server would otherwise clamp it silently).
  function refuseNumber(title, msg) {
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
    return Promise.resolve(false);
  }
  DT.actions.setCap = function (id, n) {
    var p = providerById(id);
    if (!p) return Promise.resolve(false);
    var cap = Number(n);
    if (!(Number.isInteger(cap) && cap >= 1 && cap <= 50)) return refuseNumber("Cap not changed", "Enter a daily census limit from 1 to 50.");
    if (cap === p.cap) return Promise.resolve(true);
    var lowered = cap < p.census;
    return rotationWrite("change " + p.name + "'s cap",
      function () { return api("PATCH", "/api/physicians/" + bid(id) + "/capacity", { patientCap: cap }); },
      function () { origProviderActions.adjustCap(id, cap - p.cap); },
      function () {
        DT.set(function (s) {
          s.__toast = { tone: "accepted", title: p.name + "'s cap is " + cap,
            msg: lowered ? "They already have " + p.census + " patients, so round-robin won't send them more until they're under it." : "" };
          return s;
        });
      }).then(function () { return true; });
  };
  DT.actions.setCensus = function (id, n) {
    var p = providerById(id);
    if (!p) return Promise.resolve(false);
    var c = Number(n);
    if (!(Number.isInteger(c) && c >= 0)) return refuseNumber("Census not changed", "Enter a whole number of patients.");
    if (c > p.cap) return refuseNumber("Census not changed", p.name + "'s cap is " + p.cap + ". Raise the cap first, then set the census to " + c + ".");
    if (c === p.census) return Promise.resolve(true);
    return rotationWrite("change " + p.name + "'s census",
      function () { return api("PATCH", "/api/hospitalists/" + bid(id) + "/census", { currentPatientCount: c, reason: "manual adjustment (typed)" }); },
      function () { origProviderActions.adjustCensus(id, c - p.census); }).then(function () { return true; });
  };
  DT.actions.bulkWorking = function (on) {
    rotationWrite(on ? "put everyone on shift" : "take everyone off shift",
      function () { return api("PATCH", "/api/hospitalists/working-status", { all: !!on }); },
      function () { origProviderActions.bulkWorking(on); });
  };
  // "Rotation / Off": out of round-robin while staying on shift.
  DT.actions.toggleRotation = function (id) {
    var p = providerById(id);
    if (!p) return;
    rotationWrite(p.inRotation ? "take " + p.name + " off rotation" : "put " + p.name + " back in rotation",
      function () { return api("PATCH", "/api/hospitalists/" + bid(id) + "/rotation", { inRotation: !p.inRotation }); },
      function () { origProviderActions.toggleRotation(id); });
  };
  // Shift selector (Day / Swing / Night): only round-robin shifts are routable.
  DT.actions.setShiftFor = function (id, sid) {
    var p = providerById(id);
    if (!p || p.shift === sid) return;
    rotationWrite("move " + p.name + " to another shift",
      function () { return api("PATCH", "/api/hospitalists/" + bid(id) + "/shift", { shiftType: sid }); },
      function () { origProviderActions.setShiftFor(id, sid); });
  };
  // Drag to reorder: the whole roster's order becomes the rotation order.
  DT.actions.reorderProviders = function (dragId, targetId) {
    if (!dragId || dragId === targetId) return;
    rotationWrite("reorder the rotation",
      function () {
        var order = (DT.getState().providers || []).map(function (x) { return bid(x.id); });
        return api("PATCH", "/api/hospitalists/rotation-order", { order: order });
      },
      function () { origProviderActions.reorderProviders(dragId, targetId); });
  };
  // "Mass set daily census limit → Apply to all".
  DT.actions.setAllCap = function (n) {
    var cap = parseInt(n, 10);
    if (!(cap >= 1 && cap <= 50)) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Cap not applied", msg: "Enter a daily census limit from 1 to 50." }; return s; });
      return;
    }
    rotationWrite("apply the cap",
      function () { return api("PATCH", "/api/physicians/capacity", { patientCap: cap }); },
      null,
      function () { DT.set(function (s) { s.__toast = { tone: "accepted", title: "Cap applied", msg: "Daily census limit set to " + cap + " for all providers." }; return s; }); });
  };
  // Reset the sequential cursor, then re-read who is next NOW (it changed
  // for every session; the others hear ROTATION_UPDATED) and name them. A
  // refused reset never shows a success toast.
  DT.actions.resetRotation = function () {
    return api("POST", "/api/round-robin/reset").then(function () {
      return rehydrate().then(function () {
        var nx = DT.nextUp && DT.nextUp();
        DT.set(function (s) {
          s.__toast = { tone: "accepted", title: "Rotation index reset",
            msg: nx ? "Round-robin restarts from the top — next up: " + nx.name + "." : "Round-robin restarts from the top." };
          return s;
        });
      });
    }, function (e) {
      if (localDemoSession && isNetworkError(e)) { if (origProviderActions.resetRotation) origProviderActions.resetRotation(); return; }
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Couldn't reset rotation",
          msg: isNetworkError(e) ? "No connection — the rotation index was NOT reset."
            : e && e.status === 403 ? "Only a director can reset it — the rotation index is unchanged."
            : "The server refused the reset — the rotation index is unchanged." };
        return s;
      });
      return rehydrate();
    });
  };
  // Emergency broadcast: persisted and fanned out by the server — to everyone
  // or to the chosen roles (`audience`, FR-6.5), with the recipient set fixed
  // at send time. The kit offers info / warning / critical; the server's
  // levels are info / urgent / critical, and the server decides the ack rule
  // (urgent and critical need one, info does not) — A.CON comms-account
  // #10-#12. The toast reports what the server did: how many people, which
  // roles.
  var AUDIENCE_LABEL = { hospitalist: "hospitalists", er_doctor: "ER physicians", er_director: "ER directors", director: "directors", staff: "nurses and staff" };
  DT.actions.sendBroadcast = function (data) {
    var SEV_MAP = { info: "info", warning: "urgent", critical: "critical" };
    var msg = (data.title || "").trim() + (data.message && data.message.trim() ? " — " + data.message.trim() : "");
    var sev = SEV_MAP[data.severity];
    if (!msg || !sev) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Broadcast not sent", msg: !msg ? "Write the broadcast first." : "Pick a severity." }; return s; });
      return Promise.resolve(false);
    }
    var aud = Array.isArray(data.audience) && data.audience.length && data.audience.indexOf("all") < 0 ? data.audience.slice() : "all";
    return api("POST", "/api/broadcasts", { message: msg, severity: sev, audience: aud }).then(function (b) {
      var n = b && typeof b.total === "number" ? b.total : 0;
      var to = aud === "all" ? "everyone in your organization" : aud.map(function (r) { return AUDIENCE_LABEL[r] || r; }).join(", ");
      DT.set(function (s) {
        if (b && !(s.broadcasts || []).some(function (x) { return x.id === b.id; })) s.broadcasts = [mapBroadcast(Object.assign({ senderName: (s.me && s.me.name) || "" }, b))].concat(s.broadcasts || []);
        s.__toast = { tone: "sent", title: "Broadcast sent", msg: "Sent to " + n + " " + (n === 1 ? "person" : "people") + " (" + to + ")" + (sev !== "info" ? " · acknowledgement required" : "") + "." };
        return s;
      });
      hydrateBroadcasts();
      return true;
    }).catch(function (e) {
      // Nobody was alerted unless the server said so — say that, never a
      // local "sent".
      var offline = isNetworkError(e);
      var nobody = e && e.status === 422 && String(e.message) === "no_recipients";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Broadcast not delivered", msg: offline ? "No connection — nobody was alerted. Send it again when you're back online."
        : nobody ? "Nobody else in your organization holds the selected roles — nobody was alerted."
        : "The server rejected it — nobody was alerted." }; return s; });
      return false;
    });
  };
  DT.actions.addProvider = function (data) {
    var name = (data.name || "").trim();
    if (!name) return;
    // Never allow provisioning a developer/super-admin from the director UI;
    // the server enforces this too, but keep the client from ever asking.
    var role = data.role && data.role !== "developer" ? data.role : "hospitalist";
    var uname = name.toLowerCase().replace(/[^a-z]+/g, ".").replace(/^\.|\.$/g, "").slice(0, 20) || ("dr" + Date.now());
    // No password is chosen here: the server mints a one-time credential and
    // returns it exactly once, which we show the director to hand over.
    var body = { username: uname, displayName: name, role: role };
    // Specialty/cap/shift only apply to hospitalists (who join the rotation).
    if (role === "hospitalist") {
      body.specialty = data.specialty || "Hospital Medicine";
      body.patientCap = parseInt(data.cap, 10) || 12;
      body.shiftType = data.shift || "day";
    }
    var roleLabel = { hospitalist: "Provider", er_doctor: "ER doctor", er_director: "ER director", director: "Director" }[role] || "Provider";
    return api("POST", "/api/director/hospitalists", body).then(function (res) {
      rehydrate(); hydrateDevUsers();
      revealCredential({ title: roleLabel + " added", name: name, username: (res && res.user && res.user.username) || uname, temporaryPassword: res && res.temporaryPassword });
    }).catch(function (e) {
      var msg = String(e && e.message) === "username_taken" ? "That username already exists in this organization." : "The server rejected the request.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not add " + roleLabel.toLowerCase(), msg: msg }; return s; });
    });
  };
  // Show a freshly minted one-time password to the administrator — in a modal
  // they must dismiss (never a toast that vanishes), and only in memory.
  function revealCredential(c) {
    DT.set(function (s) {
      // The hospital code goes into the welcome pack (ChangePasswordScreen.jsx):
      // a director's own hospital, or the person's hospital for the operator.
      if (c && !c.orgCode) {
        var du = (s.devUsers || []).find(function (x) { return x.username === c.username && c.username; });
        c.orgCode = (du && du.org) || ((s.session || {}).role !== "developer" ? (s.session || {}).org : null) || null;
      }
      s.__credentialReveal = c;
      return s;
    });
  }
  DT.actions.dismissCredentialReveal = function () {
    DT.set(function (s) { s.__credentialReveal = null; return s; });
  };
  // Remove a provider from the rotation (DELETE /api/physicians/:id — the
  // rotation profile; the ACCOUNT stays, managed in People). The row leaves
  // only when the server agrees: a refusal (409 — they hold a pending
  // admission request) is said in words and the list is re-read
  // (A.CON clinical #12).
  DT.actions.removeProvider = function (id) {
    var p = providerById(id);
    if (!p) return Promise.resolve(false);
    return api("DELETE", "/api/physicians/" + bid(id)).then(function () {
      DT.set(function (s) { s.__toast = { tone: "sent", title: p.name + " removed from the rotation", msg: "Their account stays — manage it in People." }; return s; });
      return rehydrate().then(function () { return true; });
    }, function (e) {
      var code = String((e && e.message) || "");
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Couldn't remove " + p.name,
          msg: code === "has_pending_assignments" ? "They have an admission request waiting — reassign or resolve it first."
            : isNetworkError(e) ? "No connection — nothing changed."
            : e && e.status === 403 ? "Only a director can remove providers."
            : e && e.status === 404 ? "That provider no longer exists — the list has been refreshed."
            : "The server refused it — nothing changed." };
        return s;
      });
      return rehydrate().then(function () { return false; });
    });
  };
  // The Director's inline name / specialty edit (A.CON clinical #11):
  // PATCH /api/hospitalists/:id/profile — the account's display name and the
  // rotation profile's specialty (the routing planner's preference). Shown at
  // once, kept only when the server agrees; a refusal re-reads the list.
  DT.actions.updateProvider = function (id, patch) {
    var p = providerById(id);
    if (!p || !patch) return Promise.resolve(false);
    var body = {};
    if (patch.name != null) body.displayName = String(patch.name).trim();
    if (patch.specialty != null) body.specialty = String(patch.specialty).trim();
    if (body.displayName === "" || body.specialty === "") {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: body.displayName === "" ? "A provider needs a name." : "Enter a specialty." }; return s; });
      return Promise.resolve(false);
    }
    if (body.displayName === p.name) delete body.displayName;
    if (body.specialty === p.specialty) delete body.specialty;
    if (!Object.keys(body).length) return Promise.resolve(true);
    return rotationWrite("save " + p.name + "'s details",
      function () { return api("PATCH", "/api/hospitalists/" + bid(id) + "/profile", body); },
      function () {
        DT.set(function (s) {
          s.providers = (s.providers || []).map(function (x) {
            if (x.id !== id) return x;
            var n = Object.assign({}, x);
            if (body.displayName) { n.name = body.displayName; n.avatar = initials(body.displayName); }
            if (body.specialty) n.specialty = body.specialty;
            return n;
          });
          return s;
        });
      },
      function () { DT.set(function (s) { s.__toast = { tone: "accepted", title: "Saved", msg: (body.displayName || p.name) + (body.specialty ? " · " + body.specialty : "") + " — for everyone in your organization." }; return s; }); });
  };

  // Import providers parsed from an external schedule (Amion) as real users.
  // Role-aware: a developer provisions into the named org via /api/dev/users;
  // a director provisions into their own org via /api/director/hospitalists.
  // Each provider is created sequentially; existing ones (409) are skipped.
  function unameFor(name) {
    return (name || "user").toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "").slice(0, 24) || ("u" + Date.now());
  }
  DT.actions.importProviders = function (orgCode, providers) {
    var role = (DT.getState().session || {}).role;
    var list = providers || [];
    function createInOrg(orgId, p) {
      return api("POST", "/api/dev/users", {
        organizationId: orgId, role: "hospitalist", displayName: p.name,
        username: unameFor(p.name), specialty: p.group || undefined,
        patientCap: 12, shiftType: p.shift || "day",
        // Imported from the schedule → on-shift, so they appear in the on-call
        // roster (consult services) immediately, not as inactive providers.
        working: true,
      });
    }
    function createOwn(p) {
      // Server mints the one-time password; imported accounts are unusable
      // until the director issues it (Reset password in People).
      return api("POST", "/api/director/hospitalists", {
        username: unameFor(p.name), displayName: p.name,
        specialty: p.group || "Hospital Medicine", patientCap: 12,
        shiftType: p.shift || "day", role: "hospitalist", working: true,
      });
    }
    function runSeq(make) {
      var added = 0, skipped = 0;
      return list.reduce(function (pr, p) {
        return pr.then(function () {
          return make(p).then(function () { added++; }, function () { skipped++; });
        });
      }, Promise.resolve()).then(function () { return { added: added, skipped: skipped }; });
    }
    var chain = role === "developer"
      ? get("/api/dev/organizations").then(function (orgs) {
          var o = (orgs || []).find(function (x) { return String(x.code).toUpperCase() === String(orgCode).toUpperCase(); });
          if (!o) throw new Error("Organization not found.");
          return runSeq(function (p) { return createInOrg(o.id, p); });
        })
      : runSeq(createOwn);
    return chain.then(function (res) {
      hydrateDevUsers(); hydrateOrgs(); rehydrate();
      DT.set(function (s) {
        s.__toast = res.added
          ? { tone: "accepted", title: "Imported " + res.added + " provider(s)", msg: (res.skipped ? res.skipped + " already existed · " : "") + "added to " + orgCode + "." }
          : { tone: "rejected", title: "Nothing imported", msg: "All selected providers already exist." };
        return s;
      });
      return res;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Import failed", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };

  // ---- Amion schedule feed (server-side, env-configured) --------------------
  // Status is readable by any authed role (the server scopes it to the Amion
  // org); sync-now is director/developer only. The feed URL/token never
  // reaches the client — these return only the parsed grid + sync metadata.
  DT.actions.amionStatus = function () { return get("/api/amion/status"); };
  DT.actions.amionSyncNow = function () { return api("POST", "/api/amion/sync-now", {}); };

  // Developer: hydrate real cross-tenant users into the kit's devUsers shape.
  // People an administrator may manage: developers read the cross-tenant list,
  // directors / ER directors read their own org via /api/accounts (same shape).
  function hydrateDevUsers() {
    var role = (DT.getState().session || {}).role;
    if (role !== "developer") return DT.actions.loadAccounts();
    return get("/api/dev/users").then(function (users) {
      DT.set(function (s) {
        // Every developer account is platform-wide (cross-tenant root) — the
        // server has no single-organization developer (A.CON developer #1).
        s.devUsers = (users || []).map(function (u) {
          return { id: u.id, name: u.name, username: u.username || "", role: u.role, org: u.org, specialty: u.specialty || "", credential: u.credential || "",
            jobTitle: u.jobTitle || "", disabled: !!u.disabled, mustChangePassword: !!u.mustChangePassword };
        });
        s.devUsersLoaded = true;
        return s;
      });
    }).catch(function () {
      DT.set(function (s) { if (s.devUsersLoaded !== true) s.devUsersLoaded = "error"; return s; });
    });
  }
  // Directory → People / Roles (director, ER director): the people of the
  // SESSION's org as the server lists them (GET /api/accounts) — never the
  // store's demo users or its demo "selected org" (A.CON org-admin #1). Rows
  // are tagged with the org they were read for, so a screen never shows one
  // org's people under another's session.
  DT.actions.loadAccounts = function () {
    var sess = DT.getState().session || {};
    if (sess.role !== "director" && sess.role !== "er_director") return Promise.resolve(null);
    var org = sess.org;
    return get("/api/accounts").then(function (users) {
      DT.set(function (s) {
        if (!s.session || s.session.org !== org) return s; // someone else signed in meanwhile
        var myId = s.me && s.me.id != null ? s.me.id : meId;
        s.accounts = (users || []).map(function (u) {
          return { id: u.id, name: u.name, username: u.username || "", role: u.role, org: u.org, specialty: u.specialty || "", credential: u.credential || "",
            jobTitle: u.jobTitle || "", phone: u.phone || null, disabled: !!u.disabled, mustChangePassword: !!u.mustChangePassword, self: u.id === myId };
        });
        s.accountsOrg = org;
        s.accountsError = null;
        return s;
      });
      return users;
    }).catch(function (e) {
      DT.set(function (s) { s.accountsError = isNetworkError(e) ? "No connection — the list couldn't be loaded." : "The server didn't return the list. Try again."; return s; });
      return null;
    });
  };
  // Directory → People → Add person (director, ER director): the director
  // route, which mints the one-time password. A director may add any clinical
  // role (a PA/NP is a hospitalist account with that credential); an ER
  // director only ER physicians — the server enforces both, and its refusal
  // is reported as such, never as a form error (A.CON org-admin #2).
  var PERSON_WHY = {
    forbidden: "Your role can't add this kind of account.",
    username_taken: "That username is already taken in your organization.",
    validation_error: "Enter a full name and a username of at least 3 characters.",
    other: "The server didn't create the account. Try again.",
  };
  // Consultant (specialist) or hospitalist — PATCH /api/hospitalists/:id/
  // consultant (hospitalist director). A consultant answers consults and is
  // never offered an admission; requests waiting on them move on at once.
  DT.actions.setConsultantOnly = function (person, on) {
    if (!person || person.hospitalistId == null) return Promise.resolve(false);
    return api("PATCH", "/api/hospitalists/" + Number(person.hospitalistId) + "/consultant", { consultantOnly: !!on }).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: on ? person.name + " is now a consultant" : person.name + " is now a hospitalist", msg: on ? "They answer consults and are never sent admissions. Patients they already have stay with them." : "They are back in the admission rotation (off shift until they start one)." }; return s; });
      DT.actions.loadAccounts();
      rehydrate();
      return true;
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not changed", msg: isNetworkError(e) ? "No connection — nothing changed." : e && e.status === 403 ? "Only a hospitalist director can change this." : "Try again." }; return s; });
      return false;
    });
  };
  DT.actions.addPerson = function (form) {
    var name = String((form && form.name) || "").trim();
    var username = String((form && form.username) || "").trim().toLowerCase();
    var role = form && form.role;
    // "specialist" = a consultant physician (the server's "consultant" role:
    // answers consults for a service, never offered an admission).
    var body = { username: username, displayName: name, role: role === "consultant" ? "hospitalist" : role === "specialist" ? "consultant" : role };
    if (role === "consultant") { body.credential = form.credential === "PA" ? "PA" : "NP"; body.specialty = String(form.specialty || "").trim() || "Hospital Medicine"; }
    else if (role === "specialist") { body.specialty = String(form.specialty || "").trim().slice(0, 80) || "Consults"; }
    else if (role === "hospitalist") { body.specialty = String(form.specialty || "").trim() || "Hospital Medicine"; }
    // Staff: a job title, and RN when they are a nurse. No rotation profile.
    else if (role === "staff") { body.jobTitle = String(form.jobTitle || "").trim(); if (form.staffRn) body.credential = "RN"; }
    return api("POST", "/api/director/hospitalists", body).then(function (res) {
      DT.actions.loadAccounts();
      if (body.role === "hospitalist" || body.role === "consultant") rehydrate();
      revealCredential({ title: "Person added", name: name, username: (res && res.user && res.user.username) || username, temporaryPassword: res && res.temporaryPassword });
      return true;
    }).catch(function (e) {
      var why = isNetworkError(e) ? "No connection — nobody was added." : e && e.status === 403 ? PERSON_WHY.forbidden : (PERSON_WHY[String((e && e.message) || "")] || PERSON_WHY.other);
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not add " + (name || "person"), msg: why }; return s; });
      return false;
    });
  };
  // Settings → Shift types: the org's ROUTABLE shift types
  // (organizations.round_robin_shift_types, PATCH /api/org/config — director
  // only). Shown at once; a refusal puts back the server's set with a reason.
  DT.actions.setRotationShiftTypes = function (list) {
    var prev = ((DT.getState().orgIdentity || {}).roundRobinShiftTypes || null);
    var put = function (v) { DT.set(function (s) { if (s.orgIdentity) s.orgIdentity = Object.assign({}, s.orgIdentity, { roundRobinShiftTypes: v }); return s; }); };
    put(list.slice());
    return api("PATCH", "/api/org/config", { roundRobinShiftTypes: list }).then(function (r) {
      var saved = r && Array.isArray(r.roundRobinShiftTypes) ? r.roundRobinShiftTypes : list;
      put(saved.slice());
      var NAMES = { day: "Day", swing: "Swing", night: "Night" };
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Rotation shifts saved", msg: "New admissions rotate to hospitalists on: " + saved.map(function (x) { return NAMES[x] || x; }).join(", ") + "." }; return s; });
      return true;
    }).catch(function (e) {
      put(prev);
      var why = isNetworkError(e) ? "No connection — nothing was saved." : e && e.status === 403 ? "Only a director can change this." : String((e && e.message) || "") === "validation_error" ? "At least one shift must stay in rotation." : "Try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: why }; return s; });
      return false;
    });
  };
  // Developer → Platform → Security → "Sign out all": every session on every
  // tenant ends now (server: POST /api/dev/sessions/revoke-all); the operator's
  // own stays. The toast follows the server's answer (A.CON org-admin #15).
  DT.actions.revokeAllSessions = function () {
    return api("POST", "/api/dev/sessions/revoke-all", {}).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Everyone else is signed out", msg: "Every other session on every organization must sign in again. Yours stays open." }; return s; });
      return true;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Nobody was signed out", msg: isNetworkError(e) ? "No connection — try again." : e && e.status === 403 ? "Only the DocTurn operator can do this." : "The server refused. Try again." }; return s; });
      return false;
    });
  };
  var SHIFT_MAP = { rounding: "day", swing: "swing", nocturnist: "night", day: "day", night: "night" };

  // developer — cross-tenant user provisioning (POST /api/dev/users). What is
  // sent is exactly what the form shows: the typed username (no e-mail — the
  // server stores none, A.CON developer #21). A developer account is
  // platform-wide, so it is created in the platform org — there is no
  // "local" developer (#1). Resolves true only once the server created it.
  var ADD_USER_WHY = {
    developer_platform_org_only: "Developer accounts are platform-wide; they are created in the platform organization.",
    platform_org_operators_only: "Clinical accounts belong to a hospital organization, not the platform.",
    organization_not_found: "That organization no longer exists.",
    forbidden: "Only the DocTurn operator can create accounts here.",
  };
  function addUserRefused(title, msg) {
    DT.set(function (s) { s.__toast = { tone: "rejected", title: title, msg: msg }; return s; });
    return false;
  }
  DT.actions.addUser = function (form) {
    var st = DT.getState();
    var role = form && form.role;
    var isDev = role === "developer";
    var name = String((form && form.name) || "").trim();
    var username = String((form && form.username) || "").trim().toLowerCase();
    var org = isDev ? st.platformOrg : (st.orgs || []).find(function (o) { return o.code === form.org; });
    if (!org) return Promise.resolve(addUserRefused(isDev ? "Platform not loaded" : "Pick an organization", isDev ? "The organization list hasn't loaded yet — try again in a moment." : "Choose a tenant first."));
    if (!name || !/^\S{3,}$/.test(username)) return Promise.resolve(addUserRefused("Check the form", "Enter a full name and a username of at least 3 characters, without spaces."));
    var body = { organizationId: org.id, role: role, displayName: name, username: username };
    if (role === "hospitalist") {
      var cap = String(form.cap == null ? "" : form.cap).trim();
      if (cap) {
        var n = Number(cap);
        if (!(Number.isInteger(n) && n >= 1 && n <= 50)) return Promise.resolve(addUserRefused("Check the form", "Patient cap must be a whole number from 1 to 50."));
        body.patientCap = n;
      }
      body.specialty = String(form.specialty || "").trim() || undefined;
      body.shiftType = SHIFT_MAP[form.shift] || "day";
      // A PA / NP is a credentialed hospitalist account.
      if (form.credential) body.credential = form.credential;
    }
    var where = isDev ? "the platform" : org.code;
    return api("POST", "/api/dev/users", body).then(function (u) {
      hydrateDevUsers(); hydrateOrgs();
      revealCredential({ title: isDev ? "Developer created (all organizations)" : "User created in " + org.code, name: name, username: (u && u.username) || username, temporaryPassword: u && u.temporaryPassword });
      return true;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var msg = isNetworkError(e) ? "No connection — no account was created."
        : m === "username_taken" ? "That username is already taken in " + where + "."
        : m === "validation_error" ? "Enter a full name and a username of at least 3 characters."
        : e && e.status === 403 ? ADD_USER_WHY.forbidden
        : (ADD_USER_WHY[m] || "The server didn't create the account. Try again.");
      return addUserRefused("Could not create " + (name || "user"), msg);
    });
  };
  // ---- account lifecycle (director / ER director / developer) --------------
  function refreshPeople() { hydrateDevUsers(); if ((DT.getState().session || {}).role === "developer") hydrateOrgs(); rehydrate(); }
  function accountError(e, what) {
    var m = String((e && e.message) || "");
    var msg = m === "cannot_act_on_self" ? "You can't " + what + " your own account."
      : m === "not_found" ? "That account isn't one you manage."
      : m === "forbidden" ? "Your role can't " + what + " accounts."
      // Reactivating restores a seat, so the contract's seat limit applies
      // exactly as it does to adding an account; the server's own sentence.
      : (e && e.status === 402) ? ((e.body && e.body.message) || "A billing limit refused it — nothing was changed.")
      : "The server rejected the request.";
    DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not " + what, msg: msg }; return s; });
  }
  DT.actions.deactivateUser = function (id) {
    return api("POST", "/api/accounts/" + id + "/deactivate").then(function (r) {
      refreshPeople();
      // The consult services that now have nobody on call (finding 51): say
      // so, and offer to pick someone straight away.
      var gone = (r && r.uncoveredServices) || [];
      var names = gone.map(function (x) { return x.name; }).join(", ");
      DT.set(function (s) { s.__toast = gone.length
        ? { tone: "rejected", title: "Access removed: " + names + " now has nobody on call", msg: "Consult requests to " + (gone.length === 1 ? "it" : "them") + " alert nobody until you pick someone." }
        : { tone: "accepted", title: "Access removed", msg: "The account can no longer sign in; any open sessions end on their next request." }; return s; });
      if (gone.length && typeof window.confirm === "function" && window.confirm(names + (gone.length === 1 ? " has" : " have") + " nobody on call now. Pick a replacement now?")) DT.actions.setNav("consult");
      return r;
    }).catch(function (e) { accountError(e, "deactivate"); });
  };
  // The confirmation names the consult services this person is on call or
  // backup for (finding 51), read from the server first.
  DT.actions.confirmDeactivate = function (id, name) {
    var pins = DT.actions.loadOnCallPins ? DT.actions.loadOnCallPins(id) : Promise.resolve([]);
    return Promise.resolve(pins).then(function (list) {
      list = list || [];
      var on = list.filter(function (p) { return p.as === "on_call"; }).map(function (p) { return p.name; });
      var back = list.filter(function (p) { return p.as === "backup"; }).map(function (p) { return p.name; });
      var text = "Remove " + name + "'s access? They are signed out now and cannot sign in until restored.";
      if (on.length) text += "\n\n" + name + " is on call for " + on.join(", ") + ". " + (on.length === 1 ? "That service" : "Those services") + " will have nobody on call, and consult requests will alert nobody until you pick someone.";
      if (back.length) text += "\n\n" + name + " is the backup for " + back.join(", ") + ".";
      if (!window.confirm(text)) return false;
      return DT.actions.deactivateUser(id);
    });
  };
  DT.actions.reactivateUser = function (id) {
    return api("POST", "/api/accounts/" + id + "/reactivate").then(function () {
      refreshPeople();
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Access restored", msg: "The account can sign in again." }; return s; });
    }).catch(function (e) { accountError(e, "reactivate"); });
  };
  DT.actions.resetUserPassword = function (id, name) {
    return api("POST", "/api/accounts/" + id + "/reset-password").then(function (r) {
      refreshPeople();
      var who = (DT.getState().devUsers || []).find(function (x) { return Number(x.id) === Number(id); });
      revealCredential({ title: "Password reset", name: name || (r && r.username), username: r && r.username, temporaryPassword: r && r.temporaryPassword, orgCode: (who && who.org) || null });
    }).catch(function (e) { accountError(e, "reset the password"); });
  };
  DT.actions.removeUser = function (id) {
    api("DELETE", "/api/dev/users/" + id).then(function () {
      hydrateDevUsers(); hydrateOrgs();
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "User removed", msg: "Account deleted." }; return s; });
    }).catch(function (e) {
      var msg = String(e.message) === "user_has_activity"
        ? "This user has activity (assignments/messages) — can't delete."
        : "Delete failed.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not delete", msg: msg }; return s; });
    });
  };
  // Gate state carried by a session-swap answer (impersonate / manage-org /
  // stop, and GET /api/user): `mustChangePassword` and `mfaEnrollmentRequired`
  // of the identity the session now holds. The de-dupe flags move with the UI
  // flags so a later 403 can raise them again, and leaving a held portal
  // clears them (A.CON-SHO-38).
  function swapGates(u) {
    var g = { mfa: !!(u && u.mfaEnrollmentRequired), pw: !!(u && u.mustChangePassword) };
    mfaFlagged = g.mfa; pwChangeFlagged = g.pw;
    return g;
  }
  // A held identity answers 403 on everything but its exemptions: stop the
  // previous identity's socket instead of reconnecting one that is refused.
  function dropWs() {
    try { if (ws) { ws.onclose = null; ws.close(); ws = null; } } catch (e) {}
    try { if (wsTimer) { clearTimeout(wsTimer); wsTimer = null; } } catch (e) {}
  }

  // developer ROOT access — open any user's portal (audited session swap) to
  // see exactly what they see and fix things in place.
  // Read-only "View as" (owner's console): the server refuses every write in
  // the borrowed session and needs a typed reason, filed in the hospital's
  // trail. Without a reason the console's reason dialog opens first
  // (OwnerConsole.jsx ViewAsReasonDialog).
  DT.actions.impersonate = function (user, reason) {
    if (!user || user.id == null) return;
    if (user.role === "developer") { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not available", msg: "DocTurn staff accounts can't be viewed as." }; return s; }); return; }
    if (!reason) { DT.set(function (s) { s.__viewAsAsk = { kind: "user", target: user }; return s; }); return Promise.resolve(false); }
    return api("POST", "/api/dev/impersonate", { userId: Number(user.id), reason: String(reason) })
      .then(function () { return get("/api/user"); })
      .then(function (u) {
        newAuthEpoch();
        var switched = adoptIdentity(u.id);
        auditLoaded = false;
        prefsLoaded = false;
        var g = swapGates(u);
        DT.set(function (s) {
          dropPreviousThreads(s, switched);
          s.session = { role: u.role, org: user.org || s.selectedOrg, user: u.username, name: u.displayName };
          s.me = { name: u.displayName, avatar: initials(u.displayName), role: u.credential || (u.role === "staff" ? "" : "MD"), id: u.id, jobTitle: u.jobTitle || "" };
          s.impersonating = { name: u.displayName, role: u.role, org: user.org || s.selectedOrg, orgName: user.orgName || null, readOnly: true };
          s.__viewAsAsk = null;
          s.mfaEnrollmentRequired = g.mfa; s.passwordChangeRequired = g.pw;
          s.ui.nav = "dashboard"; s.ui.notifOpen = false;
          return s;
        });
        // The account is held by its own gate: the shell shows why, with the
        // way back (index.html ImpersonationGateHold); nothing else would answer.
        if (g.mfa || g.pw) { dropWs(); return u; }
        connectWs();
        return hydrate(u.role).then(function (r) { hydrateConversations(); return r; });
      })
      .catch(function (e) { var b = (e && e.body) || {}; DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't open their screens", msg: b.message || "Nothing was opened." }; return s; }); });
  };
  // Leave the impersonated / managed-org portal. The SERVER swaps the session
  // back to the developer it recorded at entry (POST /api/dev/impersonate/stop)
  // — no password, no demo account, works on real-PHI deployments.
  DT.actions.stopImpersonating = function () {
    return api("POST", "/api/dev/impersonate/stop", {}).then(function (u) {
      newAuthEpoch();
      var switched = adoptIdentity(u.id);
      auditLoaded = false; prefsLoaded = false;
      dashHydrated = false; lastDashSnap = null;
      // The borrowed account's gate flags go with it; the developer's own (if
      // any — e.g. the platform org began requiring MFA) come from the answer.
      var g = swapGates(u);
      DT.set(function (s) {
        dropPreviousThreads(s, switched);
        s.impersonating = null;
        s.session = { role: u.role, org: PLATFORM_ORG, user: u.username, name: u.displayName };
        s.me = { name: u.displayName, avatar: initials(u.displayName), role: u.credential || (u.role === "staff" ? "" : "MD"), id: u.id, jobTitle: u.jobTitle || "" };
        s.mfaEnrollmentRequired = g.mfa; s.passwordChangeRequired = g.pw;
        s.ui.nav = "dashboard"; s.ui.notifOpen = false;
        return s;
      });
      if (g.mfa || g.pw) { dropWs(); return u; } // held at the developer's own enrolment / change screen
      return bootSession(u);
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't leave portal", msg: "Sign out and sign back in as the developer." }; return s; });
      console.error("[DocTurn] stopImpersonating failed:", e);
    });
  };

  // developer enters an ORGANIZATION's context (as its senior admin) to manage
  // that tenant's full portal — compliance, directory, approvals, board,
  // settings — every surface individualized to that org. Audited session swap.
  DT.actions.manageOrg = function (org, reason) {
    var code = (org && org.code) || org;
    var id = (org && org.id != null) ? org.id : orgIdForCode(code);
    if (id == null) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't open the hospital", msg: "Unknown hospital." }; return s; }); return; }
    if (!reason) { DT.set(function (s) { s.__viewAsAsk = { kind: "org", target: { id: id, code: code, name: (org && org.name) || code } }; return s; }); return Promise.resolve(false); }
    return api("POST", "/api/dev/manage-org", { orgId: Number(id), reason: String(reason) })
      .then(function (u) {
        newAuthEpoch();
        var switched = adoptIdentity(u.id);
        auditLoaded = false;
        prefsLoaded = false;
        var g = swapGates(u);
        DT.set(function (s) {
          dropPreviousThreads(s, switched);
          s.session = { role: u.role, org: u.orgCode || code, user: u.username, name: u.displayName };
          s.me = { name: u.displayName, avatar: initials(u.displayName), role: u.credential || (u.role === "staff" ? "" : "MD"), id: u.id, jobTitle: u.jobTitle || "" };
          s.selectedOrg = u.orgCode || code;
          s.impersonating = { name: u.displayName, orgName: u.orgName || code, role: u.role, org: u.orgCode || code, managing: true, readOnly: true };
          s.__viewAsAsk = null;
          s.mfaEnrollmentRequired = g.mfa; s.passwordChangeRequired = g.pw;
          s.ui.nav = "dashboard"; s.ui.notifOpen = false;
          return s;
        });
        // The tenant's admin is still held by its own gate (a brand-new
        // tenant's first director has a one-time password): show the hold.
        if (g.mfa || g.pw) { dropWs(); return u; }
        connectWs();
        return hydrate(u.role).then(function (r) { hydrateConversations(); return r; });
      })
      .catch(function (e) {
        var m = String((e && e.message) || "");
        var b = (e && e.body) || {};
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't open the hospital", msg: /no_admin/.test(m) ? "This hospital has no people yet. Add one first." : (b.message || "Try again.") }; return s; });
      });
  };

  // Developer console → System health + the instance-uptime tile: the
  // server's MEASURED numbers for the instance that answered (A.CON
  // developer #15/#16). Nothing is shown until it answers; a failure says so.
  DT.actions.loadPlatformHealth = function () {
    return get("/api/dev/platform-health").then(function (h) {
      DT.set(function (s) { s.platformHealth = Object.assign({}, h, { receivedAt: Date.now() }); return s; });
      return h;
    }).catch(function (e) {
      DT.set(function (s) { s.platformHealth = { error: isNetworkError(e) ? "No connection to the server." : "The server didn't return its health." }; return s; });
      return null;
    });
  };
  // Developer console → Cluster view (E1 multi-instance safety, module
  // enterprise.multiInstance): this instance's id, the realtime bus it fans
  // out through, every job lease and its holder, the limiter / session store
  // — every value the server's, read from live state. A 404 module_disabled
  // is an honest "switched off" (and the module map is re-read at once so
  // the card follows the switch); a failure says so instead of showing numbers.
  DT.actions.loadCluster = function () {
    return get("/api/dev/cluster").then(function (c) {
      DT.set(function (s) { s.cluster = Object.assign({}, c, { receivedAt: Date.now() }); return s; });
      return c;
    }).catch(function (e) {
      var code = String((e && e.message) || "");
      if (e && e.status === 404 && code === "module_disabled") {
        DT.set(function (s) { s.cluster = { off: true, module: (e.body && e.body.module) || "enterprise.multiInstance" }; return s; });
        refreshModulesAfterRefusal();
        return null;
      }
      DT.set(function (s) { s.cluster = { error: isNetworkError(e) ? "No connection to the server." : "The server didn't return the cluster view." }; return s; });
      return null;
    });
  };
  // Developer console → Compliance: the server's trail, read fresh each time
  // the tab opens — the platform org's (GET /api/audit) or one tenant's
  // (GET /api/dev/organizations/:id/audit) — with its TRUE size, never a page
  // length and never a locally made-up row (A.CON developer #12/#14).
  DT.actions.loadAuditTrail = function (orgId) {
    var path = orgId == null ? "/api/audit" : "/api/dev/organizations/" + orgId + "/audit";
    return get(path).then(function (d) {
      return { rows: Array.isArray(d && d.audit) ? d.audit : [], count: typeof (d && d.auditCount) === "number" ? d.auditCount : null };
    });
  };

  DT.actions.runDiagnostics = function () {
    api("GET", "/api/dev/ai-diagnostics").then(function (d) {
      DT.set(function (s) {
        s.diagnostics = {
          text: "Extractor " + (d.extractor || "?") + " · live AI " + (d.liveAi ? "enabled" : "stub (no key)") +
            (d.sample ? " · sample → " + d.sample.initials + ", " + d.sample.specialty : ""),
        };
        s.__toast = { tone: "accepted", title: "Diagnostics complete", msg: "AI extractor checked." };
        return s;
      });
    }).catch(function () {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Diagnostics failed", msg: "Could not reach the extractor." }; return s; });
    });
  };

  // developer — organization CRUD
  // Sends exactly what the modal shows: name, code, time zone, and a city /
  // state only when the hospital lookup supplied them (A.CON developer #22).
  // Resolves true only once the server created the tenant.
  DT.actions.addTenant = function (form) {
    return api("POST", "/api/dev/organizations", {
      name: form.name, code: form.code || undefined,
      city: form.city || undefined, state: form.state || undefined, timezone: form.timezone,
    }).then(function () {
      hydrateOrgs();
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Organization created", msg: form.name + " provisioned." }; return s; });
      return true;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not create", msg: isNetworkError(e) ? "No connection — nothing was created." : String(e.message) === "code_taken" ? "That code is already in use." : "Create failed." }; return s; });
      return false;
    });
  };
  // Persist org settings edits (name/code/timezone/city/state) from OrgSettings.
  var origUpdateOrg = DT.actions.updateOrg;
  DT.actions.updateOrg = function (code, patch) {
    if (origUpdateOrg) origUpdateOrg(code, patch); // snappy local update
    var orgs = DT.getState().orgs || [];
    var o = orgs.find(function (x) { return x.code === code; });
    var resolve = o && o.id
      ? Promise.resolve(o.id)
      : get("/api/dev/organizations").then(function (l) {
          var m = (l || []).find(function (x) { return x.code === code; });
          return m ? m.id : null;
        });
    resolve.then(function (id) {
      if (id) return api("PATCH", "/api/dev/organizations/" + id, patch).then(hydrateOrgs);
    }).catch(function (e) { console.error("[DocTurn] updateOrg failed", e); });
  };

  DT.actions.deleteTenant = function (o) {
    if (!o) return Promise.reject(new Error("No organization selected."));
    // Always resolve against the authoritative backend list by CODE (get()
    // self-heals a missing session). Never trust a local id — in demo mode the
    // ids are fabricated and could collide with real ones.
    return get("/api/dev/organizations").then(function (list) {
      var m = (list || []).find(function (x) { return String(x.code).toUpperCase() === String(o.code).toUpperCase(); });
      if (!m) {
        // The selected row was demo data (it doesn't exist on the server). We're
        // now signed in for real — swap the UI to the real org list and explain.
        hydrateOrgs();
        throw new Error("That was demo data — your real organizations are now loaded. Pick one to delete.");
      }
      // force=true cascades the org's users + all tenant data (Danger Zone has
      // already required typing the org name to confirm).
      return api("DELETE", "/api/dev/organizations/" + m.id + "?force=true");
    }).then(function () {
      // Optimistic local removal + authoritative re-hydrate.
      DT.set(function (s) {
        s.orgs = (s.orgs || []).filter(function (x) { return x.code !== o.code; });
        s.__toast = { tone: "rejected", title: "Organization deleted", msg: o.name + " removed." };
        return s;
      });
      hydrateOrgs();
      return true;
    }).catch(function (e) {
      var m = String(e && e.message);
      var msg = m === "cannot_delete_own_org" ? "You can't delete the organization your own account belongs to."
        : m === "org_not_empty" ? "This organization still has users — remove them first."
        : m === "forbidden" ? "You must be signed in as a Developer."
        : (m || "Delete failed.");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not delete", msg: msg }; return s; });
      console.error("[DocTurn] deleteTenant failed:", e);
      throw new Error(msg);
    });
  };

  // Demo console bootstrap: a token-bearing pane skips the login screen and
  // enters directly as that token's user (same path as a successful login).
  if (DEMO_TOKEN) {
    get("/api/user").then(function (u) {
      if (u && u.locked) { engageLock({ org: u.orgCode, user: u.username, name: u.displayName, role: u.role }); return; }
      sessionConfirmed = true;
      lastAuth = { role: u.role, org: u.role === "developer" ? PLATFORM_ORG : "ISPN" };
      var switched = adoptIdentity(u.id);
      DT.set(function (s) {
        dropPreviousThreads(s, switched);
        s.session = { role: u.role, org: lastAuth.org, user: u.username, name: u.displayName };
        s.me = { name: u.displayName, avatar: initials(u.displayName), role: u.credential || (u.role === "staff" ? "" : "MD"), id: u.id, jobTitle: u.jobTitle || "" };
        s.ui.nav = "dashboard"; s.ui.notifOpen = false; s.loginError = null;
        s.mfaEnrollmentRequired = !!u.mfaEnrollmentRequired;
        return s;
      });
      mfaFlagged = !!u.mfaEnrollmentRequired;
      if (u.mfaEnrollmentRequired) return; // held at the enrolment screen
      connectWs();
      if (u.role === "developer") hydrateOrgs();
      if (u.role === "developer" || u.role === "director" || u.role === "er_director") hydrateDevUsers(); // people they may manage
      hydrateBroadcasts();
      hydrate(u.role).then(function () { hydrateConversations(); });
    }).catch(function (e) { console.error("[DocTurn] demo token bootstrap failed", e); });
  }

  // Session restore on load. The store no longer persists any clinical slice
  // (PHI never touches localStorage), so a page refresh must re-establish who
  // the user is from the server's session cookie and re-fetch everything.
  // Deliberately rawApi, NOT the self-healing api(): an expired/absent session
  // must land on the login screen, never silently sign in a demo account.
  // Asks GET /api/session, which answers 200 { authenticated:false } when
  // signed out: that is the normal state of an app being opened, so a cold
  // start logs nothing (GET /api/user's 401 shows up in every browser console
  // as "Failed to load resource"). Same session semantics and user body.
  function restoreSession() {
    var savedSess = (DT.getState() && DT.getState().session) || null;
    // The shell is already drawn from the saved session (name, role, the
    // screen that was open), but that screen's own first reads must not start
    // until the server has answered: a read sent before the answer belongs to
    // the previous auth epoch and is dropped when it lands, and nothing asks
    // again — a reload on Settings or Quick responses then showed the page
    // without what the server stores. The shell holds the screen (index.html,
    // `__restoring`) until this settles either way.
    if (savedSess) DT.set(function (s) { s.__restoring = true; return s; });
    function release() { if (DT.getState().__restoring) DT.set(function (s) { s.__restoring = false; return s; }); }
    return rawApi("GET", "/api/session").then(function (probe) {
      var u = probe && probe.authenticated ? probe.user : null;
      if (!u || u.id == null) throw new Error("no_session");
      var orgCode = u.orgCode || orgForRole(u.role, savedSess && savedSess.org);
      // The SERVER says this session is locked (A.CON-SHO-7): the lock screen
      // and nothing else — even if this browser's own lock flag is gone.
      if (u.locked) {
        engageLock({ org: orgCode, user: u.username, name: u.displayName, role: u.role });
        return;
      }
      // Locked here but not on the server (the lock call never reached it):
      // bring the server in line and boot nothing.
      if (lockActive()) { DT.actions.lockSession(0); return; }
      sessionConfirmed = true;
      localDemoSession = false;
      lastAuth = { role: u.role, org: orgCode };
      newAuthEpoch();
      // A later rehydrate can find a different person behind the shared
      // cookie (another tab signed out and in as someone else).
      var switched = adoptIdentity(u.id);
      auditLoaded = false;
      prefsLoaded = false;
      dashHydrated = false; lastDashSnap = null;
      DT.set(function (s) {
        dropPreviousThreads(s, switched);
        s.session = { role: u.role, org: orgCode, user: u.username, name: u.displayName };
        s.me = { name: u.displayName, avatar: initials(u.displayName), role: u.credential || (u.role === "staff" ? "" : "MD"), id: u.id, jobTitle: u.jobTitle || "" };
        s.loginError = null;
        s.mfaChallenge = null;
        s.mfaEnrollmentRequired = !!u.mfaEnrollmentRequired;
        s.passwordChangeRequired = !!u.mustChangePassword;
        return s;
      });
      mfaFlagged = !!u.mfaEnrollmentRequired;
      pwChangeFlagged = !!u.mustChangePassword;
      if (u.mfaEnrollmentRequired) return; // held at the enrolment screen; mfaEnrollmentDone() boots the rest
      if (u.mustChangePassword) return;    // held at the change-password screen; passwordChangeDone() boots the rest
      connectWs();
      if (u.role === "developer") hydrateOrgs();
      if (u.role === "developer" || u.role === "director" || u.role === "er_director") hydrateDevUsers(); // people they may manage
      hydrateMyPrefs();
      ensurePushSubscription(); // never prompts on a reload (no user gesture) — A.CON-NEE-1
      if (u.role === "director" || u.role === "er_director" || u.role === "developer") hydrateOpsReport();
      hydrateBroadcasts();
      hydrateAwayMessage();
      hydrate(u.role).then(function () { hydrateConversations(); });
    }).catch(function () {
      // No live server session — drop the restored shell back to the login
      // screen rather than showing a signed-in UI with no data behind it.
      if (savedSess) DT.set(function (s) { s.session = null; return s; });
    }).then(release, release);
  }
  // Lock this session on the server (A.CON-SHO-7). Called by the shell's lock
  // button / idle timer AFTER it set the lock flag; `idleMs` = how long the
  // user had already been idle (the 15-minute idle lock passes 15 min, which
  // ends the server session outright — a real automatic logoff). The socket
  // goes first so no event can trigger a fetch meanwhile. A failure (offline,
  // session already gone) leaves the local lock in place; the next restore
  // re-sends it.
  var lockInFlight = null; // the lock call, so the lock screen asks about the PIN after it landed
  DT.actions.lockSession = function (idleMs) {
    dropSocket();
    var idle = Math.max(0, Number(idleMs) || 0);
    var p = rawApi("POST", "/api/session/lock", { idleMs: idle }).catch(function () { return null; });
    lockInFlight = p;
    p.then(function () { if (lockInFlight === p) lockInFlight = null; });
    return p;
  };
  if (!DEMO_TOKEN) restoreSession();
  // Re-run the restore on demand: the shell calls this when the app lock is
  // cleared in ANOTHER tab (index.html), whose re-authentication may have
  // replaced the session cookie while this tab's socket and clinical slices
  // went stale. Returns the restore promise.
  DT.actions.rehydrate = function () { return restoreSession(); };

  // Load public client config (synthetic-data flag + app name) before/after login
  // so the test-only banner reflects the server. Defaults to synthetic ON.
  rawApi("GET", "/api/config").then(function (cfg) {
    if (cfg) {
      batchOn = cfg.batch === true;
      serverSaidSynthetic = cfg.syntheticData === true;
      // demoConfirmed: the server itself said "synthetic" in this page load —
      // the only thing that may pre-fill demo credentials (finding 84). Never
      // persisted.
      DT.set(function (s) { s.syntheticData = cfg.syntheticData !== false; s.demoConfirmed = cfg.syntheticData === true; return s; });
    }
  }).catch(function () { /* keep the banner default (synthetic on); serverSaidSynthetic stays false */ });

  // ---- what api-bridge-features.js builds on --------------------------------
  // Values that change over a session (who is signed in, whether this tab is
  // locked) are handed over as functions, so that file always reads the
  // current one.
  DT._bridge = {
    rawApi: rawApi, api: api, get: get, isNetworkError: isNetworkError, rehydrate: rehydrate, rehydrateSoon: rehydrateSoon,
    lockActive: lockActive, lockedError: lockedError, failedRead: failedRead, hydrateBroadcasts: hydrateBroadcasts, bid: bid,
    authEpoch: function () { return authEpoch; }, sessionConfirmed: function () { return sessionConfirmed; },
    localDemoSession: function () { return localDemoSession; }, demoToken: function () { return DEMO_TOKEN; },
    features: {},
  };


  console.log("[DocTurn] live API bridge active — actions wired to /api");
})();
