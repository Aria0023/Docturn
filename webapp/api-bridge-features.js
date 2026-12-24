/* ============================================================================
   DocTurn — live API bridge, per-feature actions.

   Loads right AFTER api-bridge.js and builds on what it hands over in
   DT._bridge (the request helpers and the session's current state). Holds the
   actions for: module switches, schedule and admissions log, the on-call board
   and EHR links, integrations, hand-off notes, bed status and the EHR feed,
   code protocols, reports, and the clinical screens.
   ============================================================================ */
(function () {
  "use strict";
  var DT = window.DT;
  var B = DT && DT._bridge;
  if (!B) return; // api-bridge.js did not run (no store): nothing to add
  var rawApi = B.rawApi, api = B.api, get = B.get, isNetworkError = B.isNetworkError, rehydrate = B.rehydrate, rehydrateSoon = B.rehydrateSoon,
    lockActive = B.lockActive, lockedError = B.lockedError, failedRead = B.failedRead, hydrateBroadcasts = B.hydrateBroadcasts, bid = B.bid;

  // ==== modules: per-org feature switches (server-enforced) — BEGIN =========
  // Registry + effective map come from /api/modules (shared/modules.ts). The
  // developer console flips one switch per org via PATCH /api/dev/modules/:id;
  // the server's moduleGate answers 404 module_disabled for anything switched
  // off, so the UI hides nav/controls with DT.moduleOn(id) but never decides.
  // rawApi, not the self-healing api(): a stale saved session must never be
  // "healed" into a demo login just because this refetch got a 401.
  function hydrateModules() {
    return rawApi("GET", "/api/modules").then(function (r) {
      if (!r) return;
      DT.set(function (s) { s.modules = r.modules || {}; s.moduleRegistry = r.registry || []; return s; });
      followSoundModule();
      followUserThemeModule();
    }).catch(function () {});
  }
  // Re-read the org's switches now (a screen that just flipped one, a check
  // script) instead of waiting for the minute timer.
  DT.actions.loadModules = function () { return hydrateModules(); };
  // Alert sounds follow the module map (re-read on every identity change and
  // each minute): switched on → read my choice once; off → forget it.
  function followSoundModule() {
    var st = DT.getState();
    if (!st.session || lockActive()) return;
    if (!DT.moduleOn("messaging.alertSounds")) { if (st.soundPrefs) DT.set(function (s) { s.soundPrefs = null; return s; }); return; }
    if (!st.soundPrefs) DT.actions.loadSoundPrefs();
  }
  // The person's own display preset follows the module map the same way:
  // switched on → read my choice once; off → forget it, so the app falls back
  // to the organization's palette and the Appearance section disappears.
  function followUserThemeModule() {
    var st = DT.getState();
    if (!st.session || lockActive()) return;
    if (!DT.moduleOn("platform.userThemes")) { if (st.userTheme) DT.set(function (s) { s.userTheme = null; return s; }); return; }
    if (!st.userTheme) DT.actions.loadMyTheme();
  }
  function moduleOrgId(orgRef) {
    if (typeof orgRef === "number") return orgRef;
    var o = (DT.getState().orgs || []).find(function (x) { return x.code === orgRef || x.id === orgRef; });
    return o ? o.id : null;
  }
  function putOrgModules(id, map) {
    DT.set(function (s) {
      s.orgModules = Object.assign({}, s.orgModules || {});
      s.orgModules[id] = map || {};
      return s;
    });
  }
  // Developer: load one tenant's effective map into s.orgModules[orgId].
  DT.actions.loadOrgModules = function (orgRef) {
    var id = moduleOrgId(orgRef);
    if (id == null) return Promise.resolve(null);
    return get("/api/dev/modules/" + id).then(function (r) {
      putOrgModules(id, r && r.modules);
      if (r && r.registry) DT.set(function (s) { s.moduleRegistry = r.registry; return s; });
      return r && r.modules;
    });
  };
  // Developer: one click flips a switch — optimistic, then server truth.
  DT.actions.setModule = function (orgRef, moduleId, enabled) {
    var id = moduleOrgId(orgRef);
    if (id == null) return Promise.reject(new Error("unknown_org"));
    var before = (DT.getState().orgModules || {})[id] || {};
    var optimistic = Object.assign({}, before); optimistic[moduleId] = !!enabled;
    putOrgModules(id, optimistic);
    return api("PATCH", "/api/dev/modules/" + id, { id: moduleId, enabled: !!enabled }).then(function (r) {
      putOrgModules(id, r && r.modules);
      var sess = DT.getState().session;
      if (sess && moduleOrgId(sess.org) === id) hydrateModules(); // flipped our own org
      return r && r.modules;
    }).catch(function (e) {
      putOrgModules(id, before);
      DT.actions.loadOrgModules(id).catch(function () {});
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Could not change module", msg: (e && e.body && e.body.reason) || String((e && e.message) || e) }; return s; });
      throw e;
    });
  };
  // Components: `if (!DT.moduleOn("broadcasts")) return null;` — unknown ids and
  // a not-yet-hydrated map read as ON so nothing flickers away on first paint.
  DT.moduleOn = function (id) { var m = DT.getState().modules; return !m || m[id] !== false; };
  // Refetch whenever the signed-in identity changes (login, role switch,
  // session restore) and every minute while signed in, so a switch flipped by
  // the developer reaches an open portal without a reload.
  // Compared by REFERENCE: store.set() shallow-clones the top level, so the
  // session object only changes when a login/restore assigns a new one — which
  // also catches re-login as the same user (switches may have flipped since).
  var lastModuleSess = null;
  function syncModulesForSession() {
    var sess = DT.getState().session || null;
    if (sess === lastModuleSess) return;
    lastModuleSess = sess;
    if (sess && (B.sessionConfirmed() || B.localDemoSession())) hydrateModules();
    else DT.set(function (s) { s.modules = null; s.orgModules = {}; return s; });
  }
  if (DT.subscribe) DT.subscribe(syncModulesForSession);
  // The minute poll is the ONLY periodic request the shell makes on its own, and
  // every request renews the server's 15-minute rolling session. It therefore
  // pauses while the app is locked (window.__dtLock, index.html) or the tab is
  // hidden, so an idle locked/backgrounded tab lets the server session expire
  // on schedule instead of keeping it alive indefinitely (A.CON-SHO-7). A tab
  // returning to the foreground refetches at once.
  function pollingAllowed() {
    try { if (window.__dtLock && window.__dtLock.isLocked()) return false; } catch (e) {}
    try { if (typeof document !== "undefined" && document.visibilityState === "hidden") return false; } catch (e) {}
    return true;
  }
  function pollModules() { if (DT.getState().session && B.sessionConfirmed() && pollingAllowed()) hydrateModules(); }
  setInterval(pollModules, 60000);
  try { document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") pollModules(); }); } catch (e) {}
  // ==== modules — END =======================================================

  // ==== schedule: shift names/hours + admissions log (A.CON schedule) — BEGIN ====
  // Shift names and published hours are the ORG's (PATCH /api/org/shifts/:id,
  // director/developer, audited); the admissions log, its counts and the
  // counter reset are the SERVER's (GET /api/admissions, POST
  // /api/admissions/reset). None of these is kept in this browser.
  var SHIFT_ORDER = ["day", "swing", "night"];
  var SHIFT_DEFAULT = { day: "Day", swing: "Swing", night: "Night" };
  function mapShifts(list) {
    var byId = {};
    (list || []).forEach(function (x) { if (x && SHIFT_DEFAULT[x.id]) byId[x.id] = x; });
    return SHIFT_ORDER.map(function (id) {
      var x = byId[id] || {};
      return { id: id, label: typeof x.label === "string" && x.label ? x.label : SHIFT_DEFAULT[id], start: x.start || null, end: x.end || null };
    });
  }
  function admissionsFailure(e) {
    var m = String((e && e.message) || "");
    return { __error: m === "module_disabled" ? "module_disabled" : (isNetworkError(e) ? "offline" : (e && e.status === 403 ? "forbidden" : "unavailable")) };
  }
  var VIA_LABEL = { round_robin: "Round-robin", manual: "Manual" };
  function applyAdmissions(s, r) {
    if (!r) return s;
    if (r.__error) {
      // Keep what the server last said (if anything); say why it isn't fresh.
      s.admissionsInfo = Object.assign({}, s.admissionsInfo || {}, { error: r.__error });
      if (!s.admissionsInfo.loaded) s.admissions = [];
      return s;
    }
    s.admissions = (r.rows || []).map(function (x) {
      return {
        id: "adm" + x.patientId, patientId: x.patientId,
        at: new Date(x.routedAt).getTime(), lastAt: x.lastRoutedAt ? new Date(x.lastRoutedAt).getTime() : null,
        initials: x.initials, room: x.room || "—", provider: x.provider || "—", specialty: x.specialty || "—",
        via: VIA_LABEL[x.via] || x.via || "—", status: x.status, routings: x.routings || 1,
      };
    });
    s.admissionsInfo = {
      loaded: true, error: null,
      total: r.total, last24h: r.last24h, sinceReset: r.sinceReset, shown: (r.rows || []).length,
      // The counts come from the admissions ledger and keep patients that
      // auto-clean / Clear removed; the log rows do not (A.CON schedule #6).
      sinceResetRemoved: typeof r.sinceResetRemoved === "number" ? r.sinceResetRemoved : 0,
      autoCleanHours: typeof r.autoCleanHours === "number" ? r.autoCleanHours : null,
      resetAt: r.reset && r.reset.at ? new Date(r.reset.at).getTime() : null,
      resetBy: r.reset && r.reset.by ? (r.reset.by.name || "a director") : null,
    };
    s.admissionsResetAt = s.admissionsInfo.resetAt || 0;
    return s;
  }
  DT.actions.loadAdmissions = function () {
    var epoch = B.authEpoch();
    return get("/api/admissions").then(function (r) { return r; }, admissionsFailure).then(function (r) {
      if (epoch !== B.authEpoch()) return null;
      DT.set(function (s) { return applyAdmissions(s, r); });
      return r;
    });
  };
  // "Reset count": an org-wide marker the server stores and audits; the toast
  // follows the server's answer and the counts are the server's.
  DT.actions.resetAdmissionsCount = function () {
    return api("POST", "/api/admissions/reset", {}).then(function (r) {
      DT.set(function (s) {
        if (r) {
          s.admissionsInfo = Object.assign({}, s.admissionsInfo || {}, {
            loaded: true, error: null, total: r.total, last24h: r.last24h, sinceReset: r.sinceReset,
            sinceResetRemoved: typeof r.sinceResetRemoved === "number" ? r.sinceResetRemoved : 0,
            autoCleanHours: typeof r.autoCleanHours === "number" ? r.autoCleanHours : (s.admissionsInfo || {}).autoCleanHours,
            resetAt: r.reset && r.reset.at ? new Date(r.reset.at).getTime() : null,
            resetBy: r.reset && r.reset.by ? (r.reset.by.name || "a director") : null,
          });
          s.admissionsResetAt = s.admissionsInfo.resetAt || 0;
        }
        var org = (s.orgIdentity && s.orgIdentity.name) || (s.session && s.session.org) || "your organization";
        // Nothing is deleted by a reset — and the log never "keeps every
        // admission": its rows go with their patients (auto-clean / Clear).
        s.__toast = { tone: "accepted", title: "Admissions count reset", msg: "Counting from now for everyone at " + org + ". No admission or log row was deleted." };
        return s;
      });
      return DT.actions.loadAdmissions().then(function () { return true; });
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var why = isNetworkError(e) ? "No connection — nothing was reset."
        : e && e.status === 403 ? "Only a director can reset the admissions count."
        : m === "module_disabled" ? "Admission routing is switched off for this organization."
        : "The server didn't reset it — try again.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Count not reset", msg: why }; return s; });
      return false;
    });
  };
  DT.actions.loadShifts = function () {
    var epoch = B.authEpoch();
    return get("/api/org/shifts").then(function (r) {
      if (epoch !== B.authEpoch() || !r || !Array.isArray(r.shifts)) return null;
      DT.set(function (s) { s.shifts = mapShifts(r.shifts); return s; });
      return r.shifts;
    }).catch(function () { return null; });
  };
  // One shift's name / hours. Shown at once; the server's answer replaces it,
  // a refusal puts back what the server holds and says why. Resolves true
  // when saved.
  function saveShift(sid, patch, what) {
    var before = (DT.getState().shifts || []).map(function (x) { return Object.assign({}, x); });
    DT.set(function (s) { s.shifts = (s.shifts || []).map(function (x) { return x.id === sid ? Object.assign({}, x, patch) : x; }); return s; });
    return api("PATCH", "/api/org/shifts/" + encodeURIComponent(sid), patch).then(function (r) {
      var list = r && Array.isArray(r.shifts) ? mapShifts(r.shifts) : null;
      DT.set(function (s) {
        if (list) s.shifts = list;
        var x = (list || s.shifts || []).find(function (y) { return y.id === sid; }) || {};
        s.__toast = { tone: "accepted", title: what === "label" ? "Shift renamed" : "Shift hours saved",
          msg: what === "label" ? "Everyone at your organization now sees “" + x.label + "”."
            : (x.start && x.end ? x.label + ": " + x.start + "–" + x.end + " for everyone at your organization. Hours are for reference — the On/Off switch decides who is on shift."
              : x.label + " hours cleared for everyone at your organization.") };
        return s;
      });
      return true;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var why = isNetworkError(e) ? "No connection — nothing was saved."
        : e && e.status === 403 ? "Only a director can change shift names and hours."
        : m === "validation_error" ? (what === "label" ? "Use 1–40 characters." : "Enter a time as HH:MM.")
        : "Try again.";
      DT.set(function (s) { s.shifts = before; s.__toast = { tone: "rejected", title: "Not saved", msg: why }; return s; });
      return false;
    });
  }
  DT.actions.renameShift = function (sid, label) {
    var v = String(label == null ? "" : label).trim();
    if (!v || v.length > 40) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: "A shift name needs 1–40 characters." }; return s; });
      return Promise.resolve(false);
    }
    return saveShift(sid, { label: v }, "label");
  };
  // patch: { start?: "HH:MM" | "" | null, end?: … } — empty clears the hour.
  DT.actions.updateShift = function (sid, patch) {
    var body = {};
    ["start", "end"].forEach(function (k) { if (patch && patch[k] !== undefined) body[k] = patch[k] ? String(patch[k]) : null; });
    if (!Object.keys(body).length) return Promise.resolve(false);
    return saveShift(sid, body, "hours");
  };
  // ==== schedule — END ========================================================

  // ==== oncall / ehr: who's-on-call board + EHR deep links — BEGIN ==========
  // The board is server-merged (selected schedule source + consult services +
  // next hospitalist, DND → covering already applied). The MRN never reaches
  // the browser: "Open in EHR" asks the server for the resolved URL per click.
  DT.actions.loadOnCallBoard = function () {
    return get("/api/oncall/board").then(function (r) {
      DT.set(function (s) { s.onCallBoard = r || null; return s; });
      return r;
    }).catch(function (e) {
      var msg = String((e && e.message) || "unavailable");
      DT.set(function (s) { s.onCallBoard = { error: msg === "module_disabled" ? "the on-call board is switched off for this organization" : msg, rows: [] }; return s; });
      return null;
    });
  };
  // The org's schedule source as the SERVER reports it (selected source, each
  // source's configured / lastSyncAt / lastStatus). The Director dashboard's
  // schedule panel and Settings → On-call schedule sync both read this —
  // never a browser-side source map (A.CON schedule #1-#3).
  DT.actions.loadOnCallSources = function () {
    var epoch = B.authEpoch();
    return get("/api/oncall/sources").then(function (r) {
      if (epoch !== B.authEpoch()) return null;
      DT.set(function (s) { s.onCallSources = r || null; s.onCallSourcesError = null; return s; });
      return r;
    }).catch(function (e) {
      if (epoch !== B.authEpoch()) return null;
      var m = String((e && e.message) || "");
      DT.set(function (s) { s.onCallSourcesError = m === "module_disabled" ? "module_disabled" : (isNetworkError(e) ? "offline" : "unavailable"); return s; });
      return null;
    });
  };
  DT.actions.setOnCallSource = function (source) {
    return api("PATCH", "/api/oncall/source", { source: source }).then(function (r) {
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Schedule source: " + ({ amion: "Amion", epic: "Epic", manual: "Manual" }[source] || source), msg: r && r.status && !r.status.configured ? (r.status.message || "Not configured yet.") : "The on-call board now reads from this source." };
        return s;
      });
      return r;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't change source", msg: m === "module_disabled" ? "That source's module is switched off for this organization." : (m || "Try again.") }; return s; });
      throw e;
    });
  };
  DT.actions.loadManualSlots = function () {
    return get("/api/oncall/manual").then(function (r) { DT.set(function (s) { s.manualOnCall = r || []; return s; }); return r; }).catch(function () { return []; });
  };
  DT.actions.addManualSlot = function (slot) {
    return api("POST", "/api/oncall/manual", slot).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Slot added", msg: r.slot + " · " + r.providerName }; return s; });
      return DT.actions.loadManualSlots().then(function () { return r; });
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't add slot", msg: String((e && e.message) || "Try again.") }; return s; });
      return false;
    });
  };
  DT.actions.removeManualSlot = function (id) {
    return api("DELETE", "/api/oncall/manual/" + encodeURIComponent(id)).then(function () { return DT.actions.loadManualSlots(); }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't remove slot", msg: String((e && e.message) || "Try again.") }; return s; });
    });
  };
  DT.actions.epicSyncNow = function () {
    return api("POST", "/api/oncall/epic/sync-now", {}).then(function (r) {
      DT.set(function (s) { s.__toast = r && r.lastStatus === "error" ? { tone: "rejected", title: "Epic sync failed", msg: r.error || "See the board's source status." } : { tone: "accepted", title: "Epic synced", msg: (r && r.rowCount) + " on-call rows." }; return s; });
      return r;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Epic not synced", msg: m === "epic_not_configured" ? "Needs Epic app credentials (App Orchard/Vendor Services registration) on the server." : m === "module_disabled" ? "Epic on-call is switched off for this organization." : (m || "Try again.") }; return s; });
      return null;
    });
  };
  // Message whoever actually answers for a board row (the covering provider
  // when the holder is on DND). Reuses the role-conversation flow so the thread
  // is named after the role, then jumps to Messages.
  DT.actions.messageOnCallRow = function (row) {
    if (!row || !row.messageable || row.messageUserId == null) return Promise.resolve();
    var label = row.label + (row.covering ? " · covering: " + row.covering.name : "");
    return Promise.resolve(DT.actions.startRoleConversation({ userId: row.messageUserId, label: label })).then(function () {
      DT.set(function (s) { s.ui.nav = "messages"; return s; });
    });
  };
  // EHR deep links (org setting "ehrDeepLink": vendor + template; presets from the server).
  var ehrConfigInflight = null; // many patient rows mount at once — one fetch serves them all
  DT.actions.loadEhrConfig = function () {
    if (ehrConfigInflight) return ehrConfigInflight;
    DT.set(function (s) { if (s.ehrConfig === undefined) s.ehrConfig = null; return s; });
    ehrConfigInflight = get("/api/ehr/config").then(function (r) { DT.set(function (s) { s.ehrConfig = r || null; return s; }); return r; })
      .catch(function () { return null; })
      .finally(function () { ehrConfigInflight = null; });
    return ehrConfigInflight;
  };
  DT.actions.saveEhrConfig = function (vendor, template) {
    return api("PATCH", "/api/ehr/config", { vendor: vendor, template: template || "" }).then(function (r) {
      DT.set(function (s) { s.ehrConfig = Object.assign({}, s.ehrConfig || {}, r || {}); s.__toast = { tone: "accepted", title: "EHR link saved", msg: r && r.configured ? "\"Open in EHR\" is now available on patient rows." : (template ? "Template stored — replace the placeholder host to activate it." : "EHR deep links cleared.") }; return s; });
      return r;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var why = { template_missing_placeholder: "The template must contain {ehrId}.", template_scheme: "That URL scheme isn't allowed.", template_whitespace: "The template can't contain spaces.", template_required: "Enter a template." }[m] || (m || "Try again.");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "EHR link not saved", msg: why }; return s; });
      throw e;
    });
  };
  DT.actions.openInEhr = function (patientId) {
    if (patientId == null) return Promise.resolve();
    // Open the window synchronously (popup blockers), then point it at the URL
    // the server resolves. Custom schemes (epichaiku://) navigate in place.
    var win = null;
    try { win = window.open("", "_blank", "noopener"); } catch (e) { win = null; }
    return get("/api/patients/" + Number(patientId) + "/ehr-link").then(function (r) {
      var url = r && r.url;
      if (!url) throw new Error("no_link");
      if (/^https?:/i.test(url)) { if (win) win.location.href = url; else window.open(url, "_blank", "noopener"); }
      else { if (win) { try { win.close(); } catch (e) {} } window.location.assign(url); }
    }).catch(function (e) {
      if (win) { try { win.close(); } catch (_) {} }
      var m = String((e && e.message) || "");
      var msg = m === "no_ehr_id" ? "No EHR id (MRN) on file for this patient." : m === "forbidden" ? "Only the patient's care team can open their chart." : m === "ehr_not_configured" ? "Ask a director to set the EHR link template in Settings." : m === "module_disabled" ? "EHR deep links are switched off for this organization." : "Couldn't open the chart.";
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Open in EHR", msg: msg }; return s; });
    });
  };
  // ==== oncall / ehr — END ==================================================

  // ==== schedule self-service: swaps + time off (module schedule.selfService) — BEGIN ==
  // Everything the server owns: a swap moves the slot holder on acceptance; an
  // approved time-off drops the person from routing. The reason / note free
  // text is sent to the server but never kept in the store beyond the view.
  DT.actions.loadScheduleSelf = function () {
    return get("/api/schedule/self").then(function (r) {
      DT.set(function (s) { s.scheduleSelf = r || null; s.scheduleSelfError = null; return s; });
      return r;
    }).catch(function (e) {
      var m = String((e && e.message) || "unavailable");
      DT.set(function (s) { s.scheduleSelfError = m === "module_disabled" ? "module_disabled" : m; return s; });
      return null;
    });
  };
  DT.actions.loadScheduleApprovals = function () {
    return get("/api/schedule/approvals").then(function (r) {
      DT.set(function (s) { s.scheduleApprovals = r || null; return s; });
      return r;
    }).catch(function () { return null; });
  };
  DT.actions.requestSwap = function (slotId, toUserId, note) {
    var body = { slotId: slotId };
    if (toUserId != null) body.toUserId = Number(toUserId);
    if (note) body.note = String(note);
    return api("POST", "/api/schedule/swaps", body).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Swap offered", msg: toUserId != null ? "Your colleague has been notified." : "Offered to every eligible colleague." }; return s; });
      return DT.actions.loadScheduleSelf().then(function () { return r; });
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var why = { source_not_manual: "This org's on-call comes from Amion/Epic — make the change there, or ask a director to switch the board to the manual list.", not_slot_holder: "You can only offer a slot you hold.", target_ineligible: "That colleague can't hold this slot.", target_is_self: "Pick a different colleague.", swap_exists: "You already have an open offer for this slot." }[m] || (m || "Try again.");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't offer the swap", msg: why }; return s; });
      throw e;
    });
  };
  DT.actions.respondSwap = function (id, decision) {
    return api("POST", "/api/schedule/swaps/" + Number(id) + "/respond", { decision: decision }).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: decision === "accept" ? "accepted" : "neutral", title: decision === "accept" ? "Swap accepted" : "Swap declined", msg: decision === "accept" ? "The slot is yours now." : "The requester has been told." }; return s; });
      return DT.actions.loadScheduleSelf().then(function () { return r; });
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var why = { not_pending: "This offer was already answered.", slot_changed: "The slot changed — the offer is no longer valid.", source_not_manual: "The schedule source changed; this swap can't apply.", forbidden: "This offer isn't addressed to you." }[m] || (m || "Try again.");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't respond", msg: why }; return s; });
      throw e;
    });
  };
  DT.actions.cancelSwap = function (id) {
    return api("POST", "/api/schedule/swaps/" + Number(id) + "/cancel", {}).then(function (r) {
      return DT.actions.loadScheduleSelf().then(function () { return r; });
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't withdraw", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };
  DT.actions.requestTimeOff = function (startDate, endDate, reason) {
    var body = { startDate: startDate, endDate: endDate };
    if (reason) body.reason = String(reason);
    return api("POST", "/api/schedule/time-off", body).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Time off requested", msg: "A director will review it." }; return s; });
      return DT.actions.loadScheduleSelf().then(function () { return r; });
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var why = { overlaps: "You already have a request covering those dates.", validation_error: "Check the dates.", end_before_start: "The end date is before the start date." }[m] || (m || "Try again.");
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't request time off", msg: why }; return s; });
      throw e;
    });
  };
  DT.actions.cancelTimeOff = function (id) {
    return api("POST", "/api/schedule/time-off/" + Number(id) + "/cancel", {}).then(function (r) {
      return DT.actions.loadScheduleSelf().then(function () { return r; });
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't withdraw", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };
  // Director review. Without confirm the server may answer 409 coverage_warning;
  // the caller re-submits with confirm=true after showing who would be left.
  DT.actions.reviewTimeOff = function (id, decision, opts) {
    opts = opts || {};
    var body = { decision: decision };
    if (opts.reviewNote) body.reviewNote = String(opts.reviewNote);
    if (opts.confirm) body.confirm = true;
    return rawApi("POST", "/api/schedule/time-off/" + Number(id) + "/review", body).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: decision === "approve" ? "accepted" : "neutral", title: decision === "approve" ? "Time off approved" : "Time off declined", msg: "" }; return s; });
      return DT.actions.loadScheduleApprovals().then(function () { return { ok: true, result: r }; });
    }).catch(function (e) {
      // The server warns (409) when approving would leave a shift/service with
      // nobody; hand the warning back so the UI can confirm before overriding.
      if (e && e.status === 409 && e.body && e.body.error === "coverage_warning") {
        return { ok: false, warning: e.body.warning };
      }
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't update", msg: String((e && e.message) || "Try again.") }; return s; });
      throw e;
    });
  };
  // (A SCHEDULE_UPDATED / SCHEDULE_SELF_UPDATED realtime frame re-reads this
  // view — handled centrally in api-bridge.js's WS switch.)
  // ==== schedule self-service — END =========================================

  // ==== integrations: Settings → Integrations (server-enforced) — BEGIN =====
  // Every card, switch and test result is the server's answer
  // (/api/integrations, server/integrations/registry.ts). Nothing about an
  // integration is decided or remembered in the browser: there is no local
  // "Connected" flag any more. Errors carry the server's reason through.
  function integrationsQuery(orgId) {
    return orgId != null && orgId !== "" ? "?orgId=" + encodeURIComponent(orgId) : "";
  }
  function serverError(e) {
    return String((e && e.message) || "unavailable");
  }
  // api() with the server's reason / invalid field lifted onto the error.
  function apiWithBody(method, path, body) {
    return api(method, path, body).catch(function (e) {
      var d = (e && e.body) || {};
      if (e) { e.detail = d.message || d.reason || null; e.field = d.field || null; }
      throw e;
    });
  }
  function refreshOwnModules(orgId) {
    var sess = DT.getState().session;
    if (orgId == null || (sess && moduleOrgId(sess.org) === Number(orgId))) hydrateModules();
  }
  // Demo invitations (platform operator; server/demo-gate.ts).
  DT.actions.demoInvites = {
    list: function () { return apiWithBody("GET", "/api/dev/demo-invites"); },
    create: function (label, days) { return apiWithBody("POST", "/api/dev/demo-invites", { label: label, days: days }); },
    revoke: function (id) { return apiWithBody("DELETE", "/api/dev/demo-invites/" + Number(id)); },
  };

  // A staff member's job title (server/routes/accounts.ts). The list is re-read.
  DT.actions.setUserJobTitle = function (id, name, title) {
    return apiWithBody("POST", "/api/accounts/" + Number(id) + "/job-title", { jobTitle: String(title || "").trim().slice(0, 60) }).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Job title saved", msg: name }; return s; });
      if (DT.actions.loadAccounts) DT.actions.loadAccounts();
      return true;
    }).catch(function () {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't save the job title", msg: "The server did not accept that. Nothing changed." }; return s; });
      return false;
    });
  };

  // ── Hand-off notes (clinical text: handed to the screen, never stored) ────
  var handoffSubs = [];
  DT.actions.handoffs = {
    load: function () { return apiWithBody("GET", "/api/handoffs"); },
    save: function (patientId, note) { return apiWithBody("PUT", "/api/handoffs/" + Number(patientId), note); },
    ack: function (id) { return apiWithBody("POST", "/api/handoffs/" + Number(id) + "/ack"); },
    subscribe: function (fn) { handoffSubs.push(fn); return function () { handoffSubs = handoffSubs.filter(function (x) { return x !== fn; }); }; },
  };

  // ── Bed ready, and the EHR admission feed ──────────────────────────────────
  DT.actions.setBedReady = function (patientId, ready, unit) {
    return apiWithBody("POST", "/api/patients/" + Number(patientId) + "/bed", { ready: !!ready, unit: String(unit || "") }).then(function (r) { rehydrateSoon(); return r; });
  };
  // Discharge (POST /api/patients/:id/discharge): off the boards and off the
  // provider's census. The server decides who may; the toast says what happened.
  DT.actions.dischargePatient = function (patientId, initials) {
    var who = "Patient " + (initials || "");
    return api("POST", "/api/patients/" + Number(patientId) + "/discharge").then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: who + " discharged", msg: "Off the board and off the census for everyone. Undo is under Discharged in the last 24 hours." }; return s; });
      dischargedChanged();
      return rehydrate().then(function () { return true; });
    }, function (e) {
      var code = String((e && e.message) || "");
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: who + " NOT discharged",
          msg: isNetworkError(e) ? "No connection — nothing changed."
            : /not_your_patient/.test(code) ? "Only the provider who has this patient, the colleague covering them, or a director can discharge them."
            : /already_discharged/.test(code) ? "They were already discharged — the list has been refreshed."
            : "The server refused it — the list shows what's actually saved." };
        return s;
      });
      return rehydrate().then(function () { return false; });
    });
  };
  // Recently discharged (GET /api/discharged-patients) and undo. Names can be
  // in these rows, so they live in the asking screen's memory only.
  var dischargedSubs = [];
  function dischargedChanged() { dischargedSubs.slice().forEach(function (fn) { try { fn(); } catch (e) {} }); }
  DT.actions.discharged = {
    load: function () { return apiWithBody("GET", "/api/discharged-patients").then(function (r) { return (r && r.patients) || []; }); },
    subscribe: function (fn) { dischargedSubs.push(fn); return function () { dischargedSubs = dischargedSubs.filter(function (x) { return x !== fn; }); }; },
    undo: function (patientId, initials) {
      var who = "Patient " + (initials || "");
      return api("POST", "/api/patients/" + Number(patientId) + "/undo-discharge").then(function (r) {
        DT.set(function (s) {
          s.__toast = { tone: "accepted", title: who + " is back",
            msg: r && r.status === "assigned" ? "Back on the board and on their provider's census." : "Back on the board, waiting for a hospitalist. Send the request again if one is needed." };
          return s;
        });
        dischargedChanged();
        return rehydrate().then(function () { return true; });
      }, function (e) {
        var code = String((e && e.message) || "");
        DT.set(function (s) {
          s.__toast = { tone: "rejected", title: who + " NOT brought back",
            msg: isNetworkError(e) ? "No connection — nothing changed."
              : /not_your_patient/.test(code) ? "Only the provider who had this patient, the colleague covering them, or a director can undo it."
              : "They are no longer discharged, or the record has been cleared — the list has been refreshed." };
          return s;
        });
        dischargedChanged();
        return false;
      });
    },
  };
  DT.actions.adtFeed = {
    status: function () { return apiWithBody("GET", "/api/ehr/adt/token"); },
    issue: function () { return apiWithBody("POST", "/api/ehr/adt/token"); },
    revoke: function () { return apiWithBody("DELETE", "/api/ehr/adt/token"); },
  };

  // ── Code protocols (module codes.protocols; server/routes/codes.ts) ────────
  // The board can name a patient, so it is kept here in memory for the
  // screens that subscribe — never in the store, never on the device — and it
  // belongs to one sign-in: a new session starts empty.
  var codesState = { epoch: -1, loaded: false, error: null, data: null };
  var codesSubs = [];
  function codesSnapshot() {
    return codesState.epoch === B.authEpoch() ? codesState : { epoch: B.authEpoch(), loaded: false, error: null, data: null };
  }
  function codesEmit() { codesSubs.slice().forEach(function (fn) { try { fn(codesSnapshot()); } catch (e) {} }); }
  var codesSeq = 0;
  function codesRefresh() {
    var sess = DT.getState().session;
    if (!sess || !sess.role || (DT.moduleOn && !DT.moduleOn("codes.protocols"))) return Promise.resolve(null);
    var epoch = B.authEpoch(), mine = ++codesSeq;
    return get("/api/codes").then(function (d) {
      if (epoch !== B.authEpoch() || mine !== codesSeq) return null;
      // Anything but the board's own shape is a failed read, not an empty board.
      if (!d || !Array.isArray(d.activations) || !Array.isArray(d.protocols)) throw new Error("unavailable");
      if (!Array.isArray(d.templates)) d.templates = [];
      codesState = { epoch: epoch, loaded: true, error: null, data: d };
      codesEmit();
      return d;
    }).catch(function (e) {
      if (epoch !== B.authEpoch() || mine !== codesSeq) return null;
      // A failed read shows as a failure, never as "no active codes".
      codesState = { epoch: epoch, loaded: true, error: String((e && e.message) || "unavailable"), data: null };
      codesEmit();
      return null;
    });
  }
  function codesDo(method, path, body) {
    return apiWithBody(method, path, body).then(function (r) { codesRefresh(); return r; });
  }
  DT.actions.codes = {
    get: codesSnapshot,
    refresh: codesRefresh,
    subscribe: function (fn) { codesSubs.push(fn); return function () { codesSubs = codesSubs.filter(function (x) { return x !== fn; }); }; },
    teamOptions: function () { return apiWithBody("GET", "/api/codes/team-options"); },
    previewTeam: function (protocolId) { return apiWithBody("GET", "/api/codes/protocols/" + Number(protocolId) + "/team").then(function (r) { return (r && r.team) || []; }); },
    saveProtocol: function (id, input) { return codesDo(id ? "PATCH" : "POST", "/api/codes/protocols" + (id ? "/" + Number(id) : ""), input); },
    removeProtocol: function (id) { return codesDo("DELETE", "/api/codes/protocols/" + Number(id)); },
    activate: function (input) { return codesDo("POST", "/api/codes/activate", input); },
    ack: function (id) { return codesDo("POST", "/api/codes/activations/" + Number(id) + "/ack"); },
    arrived: function (id) { return codesDo("POST", "/api/codes/activations/" + Number(id) + "/arrived"); },
    step: function (id, stepId, done) { return codesDo("POST", "/api/codes/activations/" + Number(id) + "/steps/" + Number(stepId), { done: !!done }); },
    close: function (id, outcome) { return codesDo("POST", "/api/codes/activations/" + Number(id) + "/close", { outcome: outcome }); },
  };

  // ── Reports (module ops.reports; server/routes/reporting.ts) ───────────────
  // Rows are clinical content: they are handed to the screen that asked and
  // never put in the store, so they are never persisted on this device.
  DT.actions.reporting = {
    catalog: function () { return get("/api/reporting/catalog"); },
    review: function (hours) { return apiWithBody("GET", "/api/reports/review?hours=" + Number(hours)); },
    list: function () { return get("/api/reporting/reports").then(function (r) { return (r && r.reports) || []; }); },
    run: function (target) { return apiWithBody("POST", "/api/reporting/run", target); },
    save: function (id, input) {
      return id ? apiWithBody("PATCH", "/api/reporting/reports/" + encodeURIComponent(id), input)
                : apiWithBody("POST", "/api/reporting/reports", input);
    },
    remove: function (id) { return apiWithBody("DELETE", "/api/reporting/reports/" + encodeURIComponent(id)); },
    allowEhrList: function (listId, allowed) { return apiWithBody("PUT", "/api/reporting/ehr/allowed", { listId: String(listId), allowed: !!allowed }); },
    ehrLists: function () { return apiWithBody("GET", "/api/reporting/ehr/lists").then(function (r) { return (r && r.lists) || []; }); },
    exportCsv: function (target, name) {
      var headers = { "Content-Type": "application/json" };
      if (B.demoToken()) headers.Authorization = "Bearer " + B.demoToken();
      var req = lockActive() ? Promise.reject(lockedError())
        : fetch("/api/reporting/export", { method: "POST", credentials: "include", headers: headers, body: JSON.stringify(target) });
      return req.then(function (res) {
        return res.text().then(function (text) {
          if (!res.ok) {
            var code = "export_failed";
            try { var b = JSON.parse(text); if (b && b.error) code = b.error; } catch (_) {}
            var e = new Error(code); e.status = res.status; throw e;
          }
          var file = String(name || "report").replace(/[^A-Za-z0-9 _-]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "report";
          var url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
          var link = document.createElement("a"); link.href = url; link.download = "docturn-" + file.toLowerCase() + ".csv";
          document.body.appendChild(link); link.click(); link.remove();
          setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
          DT.set(function (s) { s.__toast = { tone: "accepted", title: "Report downloaded", msg: link.download }; return s; });
          return true;
        });
      });
    },
  };
  DT.actions.loadIntegrations = function (orgId) {
    return get("/api/integrations" + integrationsQuery(orgId));
  };
  // The signed-in user's OWN organization as the server knows it (Settings
  // header for every non-developer role) — never the demo store's org list.
  function identityOf(r) {
    return r && r.code ? {
      name: r.name || r.code, code: r.code, timezone: r.timezone || "",
      // The org's ROUTABLE shift types (Settings → Shift types).
      roundRobinShiftTypes: Array.isArray(r.roundRobinShiftTypes) ? r.roundRobinShiftTypes.slice() : null,
      // The hospital's own units (finding 49) — the patient board's choices.
      units: Array.isArray(r.units) ? r.units.slice() : null,
    } : null;
  }
  DT.actions.loadOrgIdentity = function () {
    return get("/api/org/config").then(function (r) {
      var id = identityOf(r);
      DT.set(function (s) { s.orgIdentity = id; return s; });
      return id;
    }).catch(function () { return null; });
  };
  DT.actions.loadIntegrationsOverview = function () {
    return get("/api/dev/integrations");
  };
  DT.actions.setIntegrationEnabled = function (id, enabled, orgId) {
    return apiWithBody("PATCH", "/api/integrations/" + encodeURIComponent(id) + integrationsQuery(orgId), { enabled: !!enabled }).then(function (r) {
      var c = r && r.integration;
      refreshOwnModules(orgId);
      DT.set(function (s) {
        s.__toast = { tone: enabled ? "accepted" : "sent", title: (c ? c.name : id) + (enabled ? " switched on" : " switched off"), msg: c ? c.statusText : "" };
        return s;
      });
      return r;
    }).catch(function (e) {
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: enabled ? "Can't switch it on yet" : "Couldn't switch it off", msg: e.detail || serverError(e) };
        return s;
      });
      throw e;
    });
  };
  DT.actions.testIntegration = function (id, orgId) {
    return apiWithBody("POST", "/api/integrations/" + encodeURIComponent(id) + "/test" + integrationsQuery(orgId), {}).then(function (r) {
      DT.set(function (s) {
        s.__toast = r && r.ok
          ? { tone: "accepted", title: "Test passed", msg: r.message }
          : { tone: "rejected", title: "Test failed", msg: (r && r.message) || "The connection did not work." };
        return s;
      });
      return r;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Nothing to test yet", msg: e.detail || serverError(e) }; return s; });
      return null;
    });
  };
  DT.actions.saveIntegrationCredentials = function (id, values, orgId) {
    // Values are sent once over TLS and never kept in the store.
    return apiWithBody("PUT", "/api/integrations/" + encodeURIComponent(id) + "/credentials" + integrationsQuery(orgId), values || {}).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Saved (encrypted)", msg: r && r.integration ? r.integration.statusText : "" }; return s; });
      return r;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: e.detail || serverError(e) }; return s; });
      throw e;
    });
  };
  DT.actions.clearIntegrationCredentials = function (id, orgId) {
    return apiWithBody("DELETE", "/api/integrations/" + encodeURIComponent(id) + "/credentials" + integrationsQuery(orgId)).then(function (r) {
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Credentials removed", msg: r && r.integration ? r.integration.statusText : "" }; return s; });
      return r;
    }).catch(function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't remove them", msg: e.detail || serverError(e) }; return s; });
      throw e;
    });
  };
  // ==== integrations — END ==================================================

  // ==== clinical screens (A.CON clinical #1-#23) ============================
  // Every control on the ER director / ER doctor / hospitalist / director /
  // patient-board screens below writes to the server and shows the server's
  // answer. A refusal says why and re-reads; nothing is kept that the server
  // did not take.

  // ---- ER diversion (#1): PUT /api/er/diversion ----------------------------
  DT.actions.loadErDiversion = function () {
    return get("/api/er/diversion").then(function (r) {
      DT.set(function (s) { s.erDiversion = r; s.erDiversionError = null; return s; });
      return r;
    }, function (e) {
      var why = failedRead(e).why;
      DT.set(function (s) { s.erDiversionError = why; return s; });
      return null;
    });
  };
  var diversionBusy = false;
  DT.actions.setDiversion = function (active) {
    if (diversionBusy) return Promise.resolve(false);
    diversionBusy = true;
    DT.set(function (s) { s.erDiversionBusy = true; return s; });
    var done = function (v) { diversionBusy = false; DT.set(function (s) { s.erDiversionBusy = false; return s; }); return v; };
    return api("PUT", "/api/er/diversion", { active: !!active }).then(function (r) {
      var b = r && r.broadcast;
      DT.set(function (s) {
        s.erDiversion = r.diversion; s.erDiversionError = null;
        // DocTurn has no EMS integration: the toast says who WAS told — the
        // org, through the broadcast — and that EMS was not.
        var skipped = r && r.broadcastSkipped === "failed" ? "the broadcast failed" : "broadcasts are switched off";
        s.__toast = active
          ? { tone: "rejected", title: "Diversion declared",
              msg: (b ? "Critical broadcast sent to " + b.total + " " + (b.total === 1 ? "person" : "people") + " in your organization." : "Saved for your organization, but " + skipped + " — nobody was alerted.") + " DocTurn does not notify EMS — tell them through your usual channel." }
          : { tone: "accepted", title: "Diversion lifted",
              msg: b ? "Broadcast sent to " + b.total + " " + (b.total === 1 ? "person" : "people") + " in your organization." : "Saved — " + skipped + ", so nobody was alerted." };
        return s;
      });
      hydrateBroadcasts();
      return done(true);
    }, function (e) {
      if (e && e.status === 409 && e.body && e.body.diversion) {
        var d = e.body.diversion;
        DT.set(function (s) { s.erDiversion = d; s.__toast = { tone: "rejected", title: d.active ? "Already on diversion" : "Already accepting patients", msg: "Someone changed it first — this is your organization's current state." }; return s; });
        return done(false);
      }
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: active ? "Diversion NOT declared" : "Diversion NOT lifted",
          msg: isNetworkError(e) ? "No connection — nothing changed and nobody was alerted."
            : e && e.status === 403 ? "Only an ER director or director can change it."
            : "The server refused it — nothing changed." };
        return s;
      });
      DT.actions.loadErDiversion();
      return done(false);
    });
  };

  // ---- ER physicians roster (#2): GET / PATCH /api/er/roster ----------------
  DT.actions.loadErRoster = function () {
    return get("/api/er/roster").then(function (r) {
      DT.set(function (s) { s.erRoster = r; s.erRosterError = null; return s; });
      return r;
    }, function (e) {
      var why = failedRead(e).why;
      DT.set(function (s) { s.erRosterError = why; return s; });
      return null;
    });
  };
  function erRosterWrite(userId, body, what) {
    var who = ((DT.getState().erRoster || {}).physicians || []).find(function (p) { return p.userId === userId; });
    DT.set(function (s) {
      if (s.erRoster && s.erRoster.physicians) {
        var phys = s.erRoster.physicians.map(function (p) { return p.userId === userId ? Object.assign({}, p, body) : p; });
        s.erRoster = Object.assign({}, s.erRoster, { physicians: phys, onShift: phys.filter(function (p) { return p.onShift; }).length });
      }
      return s;
    });
    return api("PATCH", "/api/er/roster/" + Number(userId), body).then(function () {
      return DT.actions.loadErRoster().then(function () { return true; });
    }, function (e) {
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Couldn't " + what + (who ? " for " + who.displayName : ""),
          msg: isNetworkError(e) ? "No connection — nothing changed."
            : e && e.status === 403 ? "Only an ER director or director can change the ER roster."
            : e && e.status === 404 ? "That physician is no longer on the roster — it has been refreshed."
            : "The server refused it — the roster shows what's actually set." };
        return s;
      });
      return DT.actions.loadErRoster().then(function () { return false; });
    });
  }
  DT.actions.setErOnShift = function (userId, onShift) { return erRosterWrite(userId, { onShift: !!onShift }, onShift ? "start the shift" : "end the shift"); };
  DT.actions.setErShift = function (userId, shiftType) { return erRosterWrite(userId, { shiftType: shiftType }, "change the shift"); };

  // ---- ER throughput (#3): GET /api/reports/er ------------------------------
  DT.actions.loadErReport = function () {
    return get("/api/reports/er").then(function (r) {
      DT.set(function (s) { s.erReport = r; s.erReportError = null; return s; });
      return r;
    }, function (e) {
      var why = failedRead(e).why;
      DT.set(function (s) { s.erReportError = why; if (why === "module_disabled" || why === "forbidden") s.erReport = null; return s; });
      return null;
    });
  };

  // ---- My care team (#4): /api/care-team/members ----------------------------
  function teamMember(userId) { return (DT.getState().team || []).find(function (m) { return m.userId === userId; }) || null; }
  function careTeamWhy(e) {
    var code = String((e && e.message) || "");
    return isNetworkError(e) ? "No connection — nothing changed."
      : code === "already_linked" ? "They're already in your unit — the list has been refreshed."
      : code === "user_deactivated" ? "That account is deactivated."
      : code === "self_link_forbidden" ? "You can't link yourself."
      : code === "member_cannot_accept" ? "Only hospitalists and directors can join a unit — they're the roles that can accept a request."
      : e && e.status === 404 ? "That person is no longer in your organization — the list has been refreshed."
      : "The server refused it — nothing changed.";
  }
  DT.actions.addMember = function (userId) {
    var c = (DT.getState().candidates || []).find(function (x) { return x.userId === userId; });
    var name = c ? c.name : "They";
    return api("POST", "/api/care-team/members", { memberUserId: Number(userId) }).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: name + " added to your on-call unit", msg: "While On call they get your new assignment requests too, and can accept them." }; return s; });
      return rehydrate().then(function () { return true; });
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't add " + name, msg: careTeamWhy(e) }; return s; });
      return rehydrate().then(function () { return false; });
    });
  };
  DT.actions.removeMember = function (userId) {
    var m = teamMember(userId);
    var name = m ? m.name : "They";
    return api("DELETE", "/api/care-team/members/" + Number(userId)).then(function () {
      DT.set(function (s) { s.__toast = { tone: "sent", title: name + " removed from your unit", msg: "They no longer get your assignment requests." }; return s; });
      return rehydrate().then(function () { return true; });
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't remove " + name, msg: careTeamWhy(e) }; return s; });
      return rehydrate().then(function () { return false; });
    });
  };
  DT.actions.toggleMemberCall = function (userId) {
    var m = teamMember(userId);
    if (!m) return Promise.resolve(false);
    var on = !m.onCall;
    return api("PATCH", "/api/care-team/members/" + Number(userId), { onCall: on }).then(function () {
      DT.set(function (s) { s.__toast = { tone: on ? "accepted" : "sent", title: m.name + (on ? " is on call with you" : " is off call"), msg: on ? "They get your new assignment requests too." : "They no longer get your new assignment requests." }; return s; });
      return rehydrate().then(function () { return true; });
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Couldn't change " + m.name, msg: careTeamWhy(e) }; return s; });
      return rehydrate().then(function () { return false; });
    });
  };

  // ---- Patient board edits (#13-#15) ---------------------------------------
  function boardRowById(rowId) { return (DT.getState().board || []).find(function (b) { return b.id === rowId; }) || null; }
  function boardWhy(e) {
    return isNetworkError(e) ? "No connection — nothing changed."
      : e && e.status === 403 ? "Only a director or ER director can change the board."
      : e && e.status === 404 ? "That patient is no longer on the board — it has been refreshed."
      : e && e.status === 400 ? "That value isn't allowed (1–40 characters for a room, 1–500 for an issue)."
      : "The server refused it — the board shows what's actually saved.";
  }
  // Inline room / issue (PATCH /api/patients/:id). Status is not editable:
  // it is the patient's routing state, which the server derives.
  DT.actions.updateBoardRow = function (rowId, patch) {
    var row = boardRowById(rowId);
    if (!row || row.patientId == null || !patch) return Promise.resolve(false);
    var body = {};
    if (patch.room != null) body.roomNumber = String(patch.room).trim();
    if (patch.issue != null) body.issueSummary = String(patch.issue).trim();
    if (patch.dept != null) body.department = String(patch.dept).trim();
    if (!Object.keys(body).length) return Promise.resolve(false);
    DT.set(function (s) {
      s.board = (s.board || []).map(function (b) {
        if (b.id !== rowId) return b;
        return Object.assign({}, b, body.roomNumber != null ? { room: body.roomNumber } : {}, body.issueSummary != null ? { issue: body.issueSummary } : {}, body.department != null ? { dept: body.department } : {});
      });
      return s;
    });
    return api("PATCH", "/api/patients/" + Number(row.patientId), body).then(function () {
      DT.set(function (s) { s.__toast = { tone: "accepted", title: "Saved", msg: "Patient " + row.initials + " updated for everyone." }; return s; });
      return rehydrate().then(function () { return true; });
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: boardWhy(e) }; return s; });
      return rehydrate().then(function () { return false; });
    });
  };
  // "Add admission" (#14): a real patient made and routed in ONE server call
  // (POST /api/admissions/send) — to the chosen hospitalist, or round-robin.
  // A refused send leaves no patient behind; a send whose answer was lost is
  // re-sent with the same one-time key, so the patient is never entered
  // twice.
  var boardSendKey = null; // { sig, key, at } — see addBoardPatient
  DT.actions.addBoardPatient = function (data) {
    var init = String((data && data.initials) || "").trim().toUpperCase();
    if (!init) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Initials required", msg: "Enter the patient's initials." }; return s; });
      return Promise.resolve(false);
    }
    var prov = data.attending ? (DT.getState().providers || []).find(function (p) { return p.name === data.attending; }) : null;
    var patientBody = { initials: init, issueSummary: String(data.issue || "").trim() };
    if (String(data.room || "").trim()) patientBody.roomNumber = String(data.room).trim();
    if (data.dept) patientBody.department = data.dept;
    // The same patient added again after a lost answer reuses the key.
    var sig = [init, patientBody.roomNumber || "", patientBody.issueSummary, patientBody.department || "", prov ? prov.id : ""].join("|");
    if (!boardSendKey || boardSendKey.sig !== sig || Date.now() - boardSendKey.at > 15 * 60000) {
      boardSendKey = { sig: sig, at: Date.now(), key: "brd-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) };
    }
    var mine = boardSendKey;
    var body = prov ? { patient: patientBody, mode: "manual", hospitalistId: bid(prov.id), requestKey: mine.key } : { patient: patientBody, mode: "round_robin", requestKey: mine.key };
    return api("POST", "/api/admissions/send", body).then(function (res) {
      if (boardSendKey === mine) boardSendKey = null;
      var a = res && res.assignment;
      var who = (a && (DT.getState().providers || []).find(function (x) { return x.id === "h" + a.hospitalistId; })) || prov;
      if (!a && res && res.held) {
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Added, but nobody has room", msg: "Every hospitalist on shift is at their cap, so nobody was asked about " + init + ". Raise a cap, or pick someone with Assign on the board." }; return s; });
        return rehydrate().then(function () { return true; });
      }
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Admission added", msg: "Patient " + init + " sent to " + (who ? who.name : "the next eligible hospitalist") + " — awaiting their accept." }; return s; });
      return rehydrate().then(function () { return true; });
    }).catch(function (e) {
      // Refused by the server: nothing was made, so the key is spent. A lost
      // answer keeps it for an identical resend.
      if (!isNetworkError(e) && boardSendKey === mine) boardSendKey = null;
      var code = String((e && e.message) || "");
      DT.set(function (s) {
        s.__toast = { tone: "rejected", title: "Admission NOT added",
          msg: (e && e.body && e.body.message) ? String(e.body.message)
            : /no.?provider|no eligible/i.test(code) ? "No eligible hospitalist can take this right now — nothing was added. Pick a hospitalist by name."
            : /consultant/i.test(code) ? "That doctor is a consultant and does not take admissions — nothing was added."
            : boardWhy(e) };
        return s;
      });
      return rehydrate().then(function () { return false; });
    });
  };
  // "Remove admission" (#15): DELETE /api/patients/:id — the patient and its
  // assignments, consults and care-team thread, in one audited transaction.
  DT.actions.removeBoardPatient = function (rowId) {
    var row = boardRowById(rowId);
    if (!row || row.patientId == null) return Promise.resolve(false);
    return api("DELETE", "/api/patients/" + Number(row.patientId)).then(function () {
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Patient " + row.initials + " removed", msg: "With its assignments, consults and care-team thread — for everyone." }; return s; });
      return rehydrate().then(function () { return true; });
    }, function (e) {
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Patient " + row.initials + " NOT removed", msg: boardWhy(e) }; return s; });
      return rehydrate().then(function () { return false; });
    });
  };

  // ---- Intake extraction (#17/#18): POST /api/patients/extract --------------
  // The org's extractor on the server (OpenAI when the org has it on, else
  // DocTurn's keyword rules); the answer names the engine that ran.
  DT.actions.extractIntake = function (note) {
    var text = String(note || "").trim();
    if (!text) return Promise.reject(Object.assign(new Error("empty_note"), { status: 400 }));
    return api("POST", "/api/patients/extract", { note: text });
  };
  // ==== clinical screens — END ===============================================

  // ── track B: billing ──
  // The operator's billing console, beyond what api-bridge.js already wires:
  // edit / archive a plan, credits on a draft, downloads, a plan's features,
  // and turning a website order request into an organization. Every action is
  // a server write; nothing is computed or remembered here.
  function billToast(tone, title, msg) { DT.set(function (s) { s.__toast = { tone: tone, title: title, msg: msg }; return s; }); }
  function billWhy(e, fallback) {
    if (isNetworkError(e)) return "No connection — nothing was changed.";
    if (e && e.body && e.body.message) return e.body.message;
    if (e && e.status === 403) return "Your role cannot do this.";
    if (e && e.status === 400) return "Check the values — the server refused them and nothing was changed.";
    if (e && e.status === 409 && e.body && e.body.error === "code_taken") return "That code is already in use.";
    return fallback || "The server refused it — nothing was changed.";
  }
  function billBusy(on) { DT.set(function (s) { s.devBilling = Object.assign({}, s.devBilling || {}, { busy: !!on }); return s; }); }
  function billWrite(p, title, msg) {
    billBusy(true);
    return p.then(function (v) {
      billToast("accepted", title, msg);
      return DT.actions.loadDevBilling().then(function () { return v || true; });
    }, function (e) {
      billBusy(false);
      billToast("rejected", "Not saved", billWhy(e));
      return null;
    });
  }

  // The console also lists ARCHIVED plans (so one can be unarchived) and keeps
  // what the last "turn on features" / "create organization" answered across
  // the re-read that follows every write.
  var baseLoadDevBilling = DT.actions.loadDevBilling;
  DT.actions.loadDevBilling = function () {
    var keep = DT.getState().devBilling || {};
    var allPlans = get("/api/dev/billing/plans?archived=true").catch(function () { return null; });
    var business = get("/api/dev/billing/business").catch(function () { return null; });
    return Promise.resolve(baseLoadDevBilling()).then(function (v) {
      if (!v) return v;
      return Promise.all([allPlans, business]).then(function (both) {
        var r = both[0], biz = both[1];
        DT.set(function (s) {
          if (!s.devBilling || !s.devBilling.tenants) return s;
          s.devBilling = Object.assign({}, s.devBilling, {
            plans: (r && r.plans) || s.devBilling.plans,
            business: (biz && biz.business) || keep.business || null,
            featureResults: keep.featureResults || {},
            conversions: keep.conversions || {},
          });
          return s;
        });
        return DT.getState().devBilling;
      });
    });
  };

  /**
   * A price change on a plan hospitals are on reprices each of them. The
   * server refuses it first, naming how many; the operator confirms that
   * number here and the request is sent again carrying it.
   */
  DT.actions.updateBillingPlan = function (id, patch) {
    billBusy(true);
    var send = function (body) { return api("PATCH", "/api/dev/billing/plans/" + Number(id), body); };
    return send(patch).catch(function (e) {
      if (!(e && e.status === 409 && e.body && e.body.error === "confirm_reprice")) throw e;
      if (!window.confirm(e.body.message)) {
        var stop = new Error("cancelled"); stop.cancelled = true; throw stop;
      }
      return send(Object.assign({}, patch, { confirmRepriceCount: e.body.count }));
    }).then(function (v) {
      billToast("accepted", "Plan saved", "Invoices already issued are unchanged; the next invoice for each hospital on this plan uses the new values. Each repriced hospital's audit trail records the change.");
      return DT.actions.loadDevBilling().then(function () { return v || true; });
    }, function (e) {
      billBusy(false);
      if (e && e.cancelled) { billToast("pending", "Plan not changed", "Nothing was saved. To charge new customers a different price, create a new plan."); return null; }
      billToast("rejected", "Not saved", billWhy(e));
      return null;
    });
  };
  DT.actions.reverseInvoicePayment = function (id, paymentId, reason) {
    return billWrite(api("POST", "/api/dev/billing/invoices/" + Number(id) + "/payments/" + Number(paymentId) + "/reverse", { reason: reason }),
      "Payment reversed", "It stays on record as reversed, and the invoice shows what is still owed.");
  };
  DT.actions.recordInvoiceRefund = function (id, body) {
    return billWrite(api("POST", "/api/dev/billing/invoices/" + Number(id) + "/refunds", body),
      body && body.kind === "credit_note" ? "Credit note recorded" : "Refund recorded", "It is on the invoice and in the month-end export.");
  };
  DT.actions.saveBillingBusiness = function (body) {
    return billWrite(api("PUT", "/api/dev/billing/business", body), "Business details saved", "They are printed on every invoice from now on.");
  };
  /** The month-end CSV: invoices issued and money moved between two days. */
  DT.actions.downloadBillingExport = function (from, to) {
    if (lockActive()) return Promise.reject(lockedError());
    var headers = {};
    var token = B.demoToken && B.demoToken();
    if (token) headers.Authorization = "Bearer " + token;
    var path = "/api/dev/billing/export?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to);
    return fetch(path, { credentials: "include", headers: headers }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          var e = new Error("export_failed"); e.status = res.status;
          try { e.body = JSON.parse(t); } catch (_) {}
          throw e;
        });
      }
      var m = ((res.headers.get("Content-Disposition")) || "").match(/filename="([^"]+)"/);
      var name = m ? m[1] : "docturn-billing.csv";
      return res.text().then(function (text) {
        var url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
        var link = document.createElement("a"); link.href = url; link.download = name;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        billToast("accepted", "Export downloaded", name);
        return { name: name };
      });
    }).catch(function (e) {
      billToast("rejected", "Export failed", billWhy(e, "The server refused the export."));
      return null;
    });
  };
  DT.actions.archiveBillingPlan = function (id, archived) {
    return billWrite(api("PATCH", "/api/dev/billing/plans/" + Number(id), { archived: !!archived }),
      archived ? "Plan archived" : "Plan restored",
      archived ? "It can no longer be assigned and is off the website. Hospitals already on it are unaffected." : "It can be assigned again.");
  };
  DT.actions.addInvoiceAdjustment = function (id, description, amountCents) {
    return billWrite(api("POST", "/api/dev/billing/invoices/" + Number(id) + "/adjustments", { description: description, amountCents: amountCents }),
      amountCents < 0 ? "Credit added" : "Charge added", "The server recomputed the tax and the total.");
  };
  DT.actions.removeInvoiceAdjustment = function (id, index) {
    return billWrite(api("DELETE", "/api/dev/billing/invoices/" + Number(id) + "/adjustments/" + Number(index)),
      "Line removed", "The server recomputed the tax and the total.");
  };

  // The printable invoice is a page the SERVER renders (no script on it); it
  // opens in a new tab and the browser's own Print saves it as a PDF.
  function openInvoicePage(path) {
    if (lockActive()) { billToast("rejected", "Locked", "Unlock DocTurn first."); return false; }
    var w = window.open(path, "_blank", "noopener");
    if (w === null && typeof document !== "undefined") {
      // A blocked pop-up: fall back to a plain link click.
      var link = document.createElement("a"); link.href = path; link.target = "_blank"; link.rel = "noopener";
      document.body.appendChild(link); link.click(); link.remove();
    }
    return true;
  }
  DT.actions.printInvoice = function (id) { return openInvoicePage("/api/billing/invoices/" + Number(id) + "/download?format=html"); };
  DT.actions.printDevInvoice = function (id) { return openInvoicePage("/api/dev/billing/invoices/" + Number(id) + "/download?format=html"); };
  DT.actions.downloadDevInvoice = function (id) {
    if (lockActive()) return Promise.reject(lockedError());
    var headers = {};
    var token = B.demoToken && B.demoToken();
    if (token) headers.Authorization = "Bearer " + token;
    return fetch("/api/dev/billing/invoices/" + Number(id) + "/download", { credentials: "include", headers: headers }).then(function (res) {
      if (!res.ok) { var e = new Error("download_failed"); e.status = res.status; throw e; }
      var m = ((res.headers.get("Content-Disposition")) || "").match(/filename="([^"]+)"/);
      var name = m ? m[1] : "docturn-invoice.csv";
      return res.text().then(function (text) {
        var url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
        var link = document.createElement("a"); link.href = url; link.download = name;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        billToast("accepted", "Invoice downloaded", name);
        return { name: name };
      });
    }).catch(function (e) {
      billToast("rejected", "Download failed", billWhy(e, "The server refused the download."));
      return null;
    });
  };

  function featureSummary(r) {
    var on = (r.enabled || []).length, already = (r.alreadyOn || []).length, skipped = r.skipped || [];
    return on + " switched on, " + already + " already on" +
      (skipped.length ? ", " + skipped.length + " NOT switched on: " + skipped.map(function (x) { return x.label; }).join(", ") : "") + ".";
  }
  function rememberBilling(key, id, value) {
    DT.set(function (s) {
      if (!s.devBilling) return s;
      var map = Object.assign({}, s.devBilling[key] || {}); map[id] = value;
      s.devBilling = Object.assign({}, s.devBilling, { [key]: map });
      return s;
    });
  }
  /** Switch ON every feature the hospital's plan grants (never switches one off). */
  DT.actions.applyPlanFeatures = function (orgId) {
    billBusy(true);
    return api("POST", "/api/dev/billing/contracts/" + Number(orgId) + "/apply-plan-features", {}).then(function (r) {
      rememberBilling("featureResults", Number(orgId), r);
      billToast((r.skipped || []).length ? "pending" : "accepted", "Plan features", featureSummary(r));
      return DT.actions.loadDevBilling().then(function () { return r; });
    }, function (e) {
      billBusy(false);
      billToast("rejected", "Features not changed", billWhy(e));
      return null;
    });
  };

  /**
   * "Create organization from this request": the organization (with its first
   * director, when one is given), then its contract, then the request is
   * marked converted and linked to the organization. Each step is its own
   * server write and the result says exactly which ones happened — an
   * organization that was created is always linked, so a retry can never
   * create it twice.
   */
  // The first director's one-time password is handed to the screen that asked
  // (shown once) and never kept in the store.
  function withoutSecret(out) { return Object.assign({}, out, { director: out.director ? { username: out.director.username } : null }); }
  DT.actions.convertPurchaseRequest = function (requestId, form) {
    billBusy(true);
    var out = { orgId: null, orgCode: null, orgName: null, director: null, contract: false, contractError: null, features: null };
    var orgBody = { name: form.name, code: form.code, timezone: form.timezone };
    if (form.city) orgBody.city = form.city;
    if (form.state) orgBody.state = form.state;
    if (form.directorUsername && form.directorName) orgBody.director = { username: form.directorUsername, displayName: form.directorName };
    return api("POST", "/api/dev/organizations", orgBody).then(function (made) {
      var org = (made && (made.organization || made.org)) || made;
      out.orgId = org.id; out.orgCode = org.code; out.orgName = org.name;
      var dir = made && made.director;
      if (dir) out.director = { username: dir.username, temporaryPassword: dir.temporaryPassword || null };
      return api("PUT", "/api/dev/billing/contracts/" + Number(org.id), form.contract).then(function () {
        out.contract = true;
        if (!form.applyFeatures) return null;
        return api("POST", "/api/dev/billing/contracts/" + Number(org.id) + "/apply-plan-features", {}).then(function (r) { out.features = r; }, function () {});
      }, function (e) { out.contractError = billWhy(e, "The contract was refused."); })
        .then(function () { return api("PATCH", "/api/dev/purchase-requests/" + Number(requestId), { status: "converted", orgId: org.id }); })
        .then(function () {
          billToast(out.contract ? "accepted" : "pending", "Organization " + out.orgCode + " created",
            out.contract
              ? "Its contract is saved and the request is linked to it." + (out.features ? " Features: " + featureSummary(out.features) : "")
              : "The request is linked to it, but the contract was NOT saved: " + out.contractError + " Set it up under Hospitals.");
          rehydrateSoon();
          return DT.actions.loadDevBilling().then(function () { rememberBilling("conversions", Number(requestId), withoutSecret(out)); return out; });
        }, function (e) {
          billToast("pending", "Organization " + out.orgCode + " created", "But the request could not be linked: " + billWhy(e));
          return DT.actions.loadDevBilling().then(function () { rememberBilling("conversions", Number(requestId), withoutSecret(out)); return out; });
        });
    }, function (e) {
      billBusy(false);
      var field = e && e.body && e.body.field;
      billToast("rejected", "Organization not created",
        field ? "The server refused the " + (field === "director" ? "first director's details" : field) + ". Nothing was created."
          : billWhy(e, "The server refused it. Nothing was created."));
      return null;
    });
  };
  // ── end track B ──

  // ── track C: security & platform ──
  // The operator console's Security tab, audit view, roles matrix, "apply to
  // all" and platform notice read and write the server directly: nothing is
  // kept in the store, so every screen shows what the server answered.
  // rawApi (not the self-healing api()): a refusal is shown, never "healed".
  DT.actions.secCall = function (method, path, body) { return rawApi(method, path, body || undefined); };
  // Why a call was refused, in words (the server's own code first).
  DT.secWhy = function (e) {
    if (isNetworkError(e)) return "No connection — nothing was changed.";
    var b = (e && e.body) || {};
    var code = b.error || (e && e.message) || "";
    if (code === "module_disabled") return "That feature module is switched off for this organization. Switch it on first.";
    if (code === "would_lock_you_out") return "Your own address (" + (b.yourIp || "unknown") + ") is not in that list, so saving it would shut you out. Add your network first.";
    if (code === "invalid_cidr") return "“" + (b.entry || "") + "” is not a valid address or CIDR block (for example 203.0.113.0/24 or 2001:db8::/32).";
    if (code === "developer_only") return "Only the DocTurn operator can switch that on or off.";
    if (code === "not_removable") return "That role cannot lose this permission.";
    if (code === "capability_removed") return "Your organization has removed that permission from your role.";
    if (code === "too_many_tokens") return "This organization already has five active tokens. Revoke one first.";
    if (code === "invalid_connection") return b.message || "The connection details were refused.";
    if (code === "unknown_organization") return "One of the chosen organizations is not a hospital. Nothing was sent.";
    if (code === "no_recipients") return "There is no organization to send to.";
    if (code === "integration_not_ready") return b.reason || "That integration is not configured for this organization.";
    if (e && e.status === 403) return "Your role can't do that.";
    if (e && e.status === 404) return "The server has no such organization or setting.";
    if (e && e.status === 400) return "The server refused those values.";
    return "The server refused. Nothing was changed.";
  };
  // A file from the server, saved by the browser; resolves with its name and
  // data-row count (one header line for CSV), or rejects with the server's code.
  DT.actions.secDownload = function (path, fallbackName) {
    var headers = {};
    if (B.demoToken && B.demoToken()) headers.Authorization = "Bearer " + B.demoToken();
    var req = lockActive() ? Promise.reject(lockedError()) : fetch(path, { credentials: "include", headers: headers });
    return req.then(function (res) {
      return res.text().then(function (t) {
        if (!res.ok) {
          var body = null; try { body = JSON.parse(t); } catch (_) {}
          var e = new Error((body && body.error) || "export_failed"); e.status = res.status; e.body = body; throw e;
        }
        var cd = (res.headers && res.headers.get && res.headers.get("Content-Disposition")) || "";
        var m = cd.match(/filename="([^"]+)"/);
        var name = m ? m[1] : fallbackName;
        var url = URL.createObjectURL(new Blob([t], { type: res.headers.get("Content-Type") || "text/csv" }));
        var link = document.createElement("a"); link.href = url; link.download = name;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        var lines = String(t).split(/\r?\n/).filter(function (l) { return l.length > 0; });
        return { name: name, rows: Math.max(0, lines.length - 1) };
      });
    });
  };
  // Changing a password: the same call api-bridge.js makes, but a refusal is
  // explained with the ORGANIZATION's own policy (the server sends the
  // sentence — length, character classes, reuse), not a fixed "8 characters".
  DT.actions.changePassword = function (currentPassword, newPassword) {
    return api("PATCH", "/api/account/password", { currentPassword: currentPassword, newPassword: newPassword })
      .then(function () {
        DT.set(function (s) { s.__toast = { tone: "accepted", title: "Password updated", msg: "Use your new password next time you sign in." }; return s; });
        return { ok: true };
      })
      .catch(function (e) {
        var m = String((e && e.message) || "");
        var b = (e && e.body) || {};
        var msg = /weak/.test(m)
          ? (b.reason === "reused" ? "You have used that password before. " : "") + (b.message || "Use at least 8 characters, and not the demo password.")
          : /wrong/.test(m) ? "Current password is incorrect." : "Couldn't update password.";
        DT.set(function (s) { s.__toast = { tone: "rejected", title: "Password not changed", msg: msg }; return s; });
        return { ok: false, error: msg, code: m };
      });
  };
  // ── end track C ──

  // ── track A: orgs & users ──
  // Developer console → Organizations & users. Every action here resolves
  // only on the SERVER's answer and re-reads the lists from it; a refusal is
  // said in words and changes nothing on screen.
  var PLATFORM_CODE = "DOCTURN";
  function devToast(tone, title, msg) {
    DT.set(function (s) { s.__toast = { tone: tone, title: title, msg: msg }; return s; });
  }
  function isDeveloper() { return ((DT.getState().session || {}).role) === "developer"; }
  // The organization list (same row shape api-bridge.js hydrates) …
  function reloadOrgs() {
    return get("/api/dev/organizations").then(function (orgs) {
      var platform = (orgs || []).find(function (o) { return String(o.code).toUpperCase() === PLATFORM_CODE; }) || null;
      DT.set(function (s) {
        s.orgs = (orgs || []).filter(function (o) { return String(o.code).toUpperCase() !== PLATFORM_CODE; }).map(function (o) {
          return { id: o.id, code: o.code, name: o.name, city: o.city, state: o.state, timezone: o.timezone,
            users: o.userCount || 0, assignments: typeof o.assignments24h === "number" ? o.assignments24h : null };
        });
        s.orgsLoaded = true;
        s.platformOrg = platform ? { id: platform.id, code: platform.code, name: platform.name } : null;
        if (s.orgs.length && !s.orgs.some(function (o) { return o.code === s.selectedOrg; })) s.selectedOrg = s.orgs[0].code;
        return s;
      });
    });
  }
  // … and what the list does not carry: each organization's suspension state
  // and usage (GET /api/dev/org-usage — counts and one timestamp, no content).
  // Kept under its own key so the core list re-read never drops it.
  function loadOrgAdmin() {
    if (!isDeveloper()) return Promise.resolve(null);
    return get("/api/dev/org-usage").then(function (d) {
      var byId = {};
      ((d && d.organizations) || []).forEach(function (o) { byId[o.id] = o; });
      DT.set(function (s) { s.orgAdmin = { loaded: true, windowDays: (d && d.windowDays) || 30, byId: byId, readAt: Date.now() }; return s; });
      return d;
    }).catch(function () {
      DT.set(function (s) { s.orgAdmin = Object.assign({}, s.orgAdmin || { byId: {} }, { loaded: "error" }); return s; });
      return null;
    });
  }
  DT.actions.loadOrgAdmin = loadOrgAdmin;
  function reloadDevUsers() {
    if (!isDeveloper()) return DT.actions.loadAccounts ? DT.actions.loadAccounts() : Promise.resolve();
    return get("/api/dev/users").then(function (users) {
      DT.set(function (s) {
        s.devUsers = (users || []).map(function (u) {
          return { id: u.id, name: u.name, username: u.username || "", role: u.role, org: u.org, specialty: u.specialty || "", credential: u.credential || "",
            jobTitle: u.jobTitle || "", disabled: !!u.disabled, mustChangePassword: !!u.mustChangePassword, twoFactorEnabled: !!u.twoFactorEnabled };
        });
        s.devUsersLoaded = true;
        return s;
      });
    }).catch(function () {});
  }
  function reloadOrgsAndUsers() { return Promise.all([reloadOrgs().catch(function () {}), loadOrgAdmin(), reloadDevUsers()]); }

  var ORG_WHY = {
    code_taken: "That code is already in use.",
    platform_org_code_locked: "The platform organization's code can't be changed.",
    cannot_suspend_platform_org: "The platform organization can't be suspended — it holds the operator accounts.",
    not_found: "That organization no longer exists.",
    forbidden: "Only the DocTurn operator can do this.",
    confirm_name_required: "Type the organization's name to confirm.",
    confirm_name_mismatch: "The name you typed doesn't match the organization's name.",
    org_not_empty: "This organization still has users.",
    org_has_invoices: "This organization has issued or paid invoices, which are financial records. It can't be deleted — suspend it instead.",
    org_has_linked_records: "The server couldn't remove everything linked to this organization. Nothing was deleted.",
    cannot_delete_own_org: "You can't delete the organization your own account belongs to.",
    username_taken: "That username is already taken in the organization.",
  };
  var ORG_FIELD = { name: "name (1–160 characters)", code: "code (2–8 letters or digits)", timezone: "time zone", city: "city", state: "state", director: "first director (a name, and a username of 3+ characters without spaces)", reason: "reason (up to 200 characters)" };
  function orgWhy(e, nothing) {
    if (isNetworkError(e)) return "No connection — " + nothing;
    var m = String((e && e.message) || "");
    if (m === "validation_error") {
      var f = e && e.body && e.body.field;
      return "The server didn't accept the " + (ORG_FIELD[f] || "values") + ". " + nothing.charAt(0).toUpperCase() + nothing.slice(1);
    }
    return ORG_WHY[m] || ("The server refused (" + (m || "error") + ") — " + nothing);
  }
  function orgIdOf(o) {
    if (o && typeof o.id === "number") return Promise.resolve(o.id);
    return get("/api/dev/organizations").then(function (l) {
      var m = (l || []).find(function (x) { return String(x.code).toUpperCase() === String(o && o.code).toUpperCase(); });
      return m ? m.id : null;
    });
  }

  // Suspend / reactivate (POST /api/dev/organizations/:id/suspend|reactivate).
  // Resolves true once the server changed it; rejects with the reason in words.
  DT.actions.suspendOrg = function (o, reason) {
    return api("POST", "/api/dev/organizations/" + Number(o.id) + "/suspend", { reason: String(reason || "").trim() || undefined }).then(function () {
      devToast("accepted", "Organization suspended", o.name + ": nobody there can sign in, and its open sessions were ended.");
      return reloadOrgsAndUsers().then(function () { return true; });
    }, function (e) { throw new Error(orgWhy(e, "nothing was changed.")); });
  };
  DT.actions.reactivateOrg = function (o) {
    return api("POST", "/api/dev/organizations/" + Number(o.id) + "/reactivate", {}).then(function () {
      devToast("accepted", "Organization reactivated", o.name + ": its people can sign in again.");
      return reloadOrgsAndUsers().then(function () { return true; });
    }, function (e) { throw new Error(orgWhy(e, "nothing was changed.")); });
  };
  // Edit details (PATCH /api/dev/organizations/:id): only what changed is sent.
  DT.actions.editOrg = function (o, patch) {
    return api("PATCH", "/api/dev/organizations/" + Number(o.id), patch).then(function (saved) {
      devToast("accepted", "Organization saved", (saved && saved.name) || o.name);
      // The selected org is tracked by code; follow a code change.
      if (saved && saved.code && saved.code !== o.code) {
        DT.set(function (s) { if (s.selectedOrg === o.code) s.selectedOrg = saved.code; return s; });
      }
      return reloadOrgsAndUsers().then(function () { return true; });
    }, function (e) { throw new Error(orgWhy(e, "nothing was saved.")); });
  };
  // New tenant, optionally WITH its first director (one transaction on the
  // server). The director's one-time password is shown once, then forgotten.
  DT.actions.addTenant = function (form) {
    var body = { name: String(form.name || "").trim(), code: form.code || undefined, city: form.city || undefined, state: form.state || undefined, timezone: form.timezone };
    var dName = String(form.directorName || "").trim(), dUser = String(form.directorUsername || "").trim().toLowerCase();
    if (dName || dUser) body.director = { displayName: dName, username: dUser };
    return api("POST", "/api/dev/organizations", body).then(function (org) {
      var d = org && org.director;
      DT.set(function (s) {
        s.__toast = { tone: "accepted", title: "Organization created", msg: body.name + " provisioned" + (d ? " with its first director." : ".") };
        if (d) s.__credentialReveal = { title: "First director of " + org.name, name: d.displayName || dName, username: d.username, temporaryPassword: d.temporaryPassword, orgCode: org.code, orgName: org.name };
        return s;
      });
      return reloadOrgsAndUsers().then(function () { return true; });
    }).catch(function (e) {
      devToast("rejected", "Could not create", orgWhy(e, "nothing was created."));
      return false;
    });
  };
  // Delete: the server requires the organization's own name (type-to-confirm
  // is its rule, not only the dialog's) and refuses while invoices exist.
  DT.actions.deleteTenant = function (o, typedName) {
    if (!o) return Promise.reject(new Error("No organization selected."));
    return orgIdOf(o).then(function (id) {
      if (!id) { reloadOrgs().catch(function () {}); throw new Error("That organization isn't on the server any more — the list was re-read."); }
      return api("DELETE", "/api/dev/organizations/" + id + "?force=true", { confirmName: String(typedName == null ? "" : typedName) });
    }).then(function () {
      devToast("rejected", "Organization deleted", o.name + " removed.");
      return reloadOrgsAndUsers().then(function () { return true; });
    }, function (e) {
      var msg = (e && e.status == null && !isNetworkError(e)) ? String(e.message) : orgWhy(e, "nothing was deleted.");
      devToast("rejected", "Could not delete", msg);
      throw new Error(msg);
    });
  };

  // ---- users ---------------------------------------------------------------
  function userWhy(e, what) {
    if (isNetworkError(e)) return "No connection — nothing was changed.";
    var m = String((e && e.message) || "");
    if (m === "module_disabled") return "Session policy is switched off for that person's organization (Modules tab), so this isn't available there.";
    if (m === "cannot_act_on_self") return "You can't " + what + " your own account here.";
    if (m === "not_found") return "That account no longer exists.";
    if (m === "username_taken") return ORG_WHY.username_taken;
    if (m === "user_has_activity") return "This person has activity on record (assignments, messages or audit entries), so the account can't be deleted. Deactivate it instead.";
    if (m === "user_deactivated") return "Restore this person's access first.";
    if (m === "validation_error") return "The server didn't accept " + ({ displayName: "the name", username: "the username (3+ characters: letters, digits, . _ @ + -)", credential: "the credential", jobTitle: "the job title (up to 60 characters)" }[(e.body || {}).field] || "those values") + ". Nothing was saved.";
    if (e && e.status === 402) return (e.body && e.body.message) || "A billing limit refused it — nothing was changed.";
    return "The server refused (" + (m || "error") + ") — nothing was changed.";
  }
  // Edit name / username / credential / job title (PATCH /api/accounts/:id/profile).
  DT.actions.editUserProfile = function (u, patch) {
    return api("PATCH", "/api/accounts/" + Number(u.id) + "/profile", patch).then(function (r) {
      devToast("accepted", r && r.changed === false ? "Nothing to change" : "Profile saved", (r && r.user && r.user.name) || u.name);
      return reloadDevUsers().then(function () { return true; });
    }, function (e) { throw new Error(userWhy(e, "edit")); });
  };
  // Delete (DELETE /api/dev/users/:id) — from the confirm dialog only.
  DT.actions.deleteUserConfirmed = function (u) {
    return api("DELETE", "/api/dev/users/" + Number(u.id)).then(function () {
      devToast("rejected", "User deleted", u.name + " (" + u.org + ") — the account is gone.");
      return reloadOrgsAndUsers().then(function () { return true; });
    }, function (e) { throw new Error(userWhy(e, "delete")); });
  };
  // Sign ONE person out everywhere, worded for the operator (the switch that
  // governs it is the person's organization's, not the operator's).
  DT.actions.devSignOutUser = function (u) {
    return api("POST", "/api/accounts/" + Number(u.id) + "/sessions/revoke-all", {}).then(function (v) {
      var n = (v && v.sessionsEnded) || 0;
      // A count only when the server kept one; 0 does not mean "nothing was open"
      // (the cut-off ends every session either way — finding 29/30).
      devToast("accepted", "Signed out everywhere", u.name + (n ? " was signed out of " + n + " session" + (n === 1 ? "" : "s") + "." : " is signed out on every phone and browser.") + " The account still works.");
      return true;
    }, function (e) { throw new Error(userWhy(e, "sign out")); });
  };
  // Add user / provider with a credential and a job title for ANY clinical
  // role (POST /api/dev/users). Same body as before when both are left empty.
  var ADD_SHIFT = { rounding: "day", swing: "swing", nocturnist: "night", day: "day", night: "night" };
  var ADD_WHY = {
    developer_platform_org_only: "Developer accounts are platform-wide; they are created in the platform organization.",
    platform_org_operators_only: "Clinical accounts belong to a hospital organization, not the platform.",
    organization_not_found: "That organization no longer exists.",
  };
  DT.actions.addUser = function (form) {
    var st = DT.getState();
    var role = form && form.role, isDev = role === "developer";
    var refuse = function (title, msg) { devToast("rejected", title, msg); return false; };
    var name = String((form && form.name) || "").trim();
    var username = String((form && form.username) || "").trim().toLowerCase();
    var org = isDev ? st.platformOrg : (st.orgs || []).find(function (o) { return o.code === form.org; });
    if (!org) return Promise.resolve(refuse(isDev ? "Platform not loaded" : "Pick an organization", isDev ? "The organization list hasn't loaded yet — try again in a moment." : "Choose a tenant first."));
    if (!name || !/^\S{3,}$/.test(username)) return Promise.resolve(refuse("Check the form", "Enter a full name and a username of at least 3 characters, without spaces."));
    var body = { organizationId: org.id, role: role, displayName: name, username: username };
    // A new operator's role (owner's console Settings → Operators).
    if (isDev && form.operatorRole) body.operatorRole = form.operatorRole;
    if (role === "hospitalist") {
      var cap = String(form.cap == null ? "" : form.cap).trim();
      if (cap) {
        var n = Number(cap);
        if (!(Number.isInteger(n) && n >= 1 && n <= 50)) return Promise.resolve(refuse("Check the form", "Patient cap must be a whole number from 1 to 50."));
        body.patientCap = n;
      }
      body.specialty = String(form.specialty || "").trim() || undefined;
      body.shiftType = ADD_SHIFT[form.shift] || "day";
    }
    if (!isDev) {
      if (form.credential) body.credential = form.credential;
      var title = String(form.jobTitle || "").trim();
      if (title) body.jobTitle = title.slice(0, 60);
    }
    var where = isDev ? "the platform" : org.code;
    return api("POST", "/api/dev/users", body).then(function (u) {
      DT.set(function (s) {
        s.__credentialReveal = { title: isDev ? "Operator added" : "Person added to " + (org.name || org.code), name: name, username: (u && u.username) || username, temporaryPassword: u && u.temporaryPassword, orgCode: org.code, orgName: org.name || null };
        return s;
      });
      reloadOrgsAndUsers();
      return true;
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      var msg = isNetworkError(e) ? "No connection — no account was created."
        : m === "username_taken" ? "That username is already taken in " + where + "."
        : m === "validation_error" ? "Enter a full name and a username of at least 3 characters."
        : e && e.status === 403 ? "Only the DocTurn operator can create accounts here."
        : (ADD_WHY[m] || "The server didn't create the account. Try again.");
      return refuse("Could not create " + (name || "user"), msg);
    });
  };
  // ── end track A ──


  // ==== setting up and running a hospital (audit package 5) — BEGIN =========
  // Every value below is the SERVER's: read from it, written to it, and shown
  // only as it answers. Nothing here is kept in browser storage except the
  // "not today" dismissal of the turn-on-alerts prompt (a per-device nicety).
  function why(e, fallback) {
    if (isNetworkError(e)) return "No connection. Nothing was changed.";
    if (e && e.status === 403) return "Only a director can change this.";
    return fallback || "The server didn't accept it. Try again.";
  }
  // Finding 43: the director's set-up checklist (ticked by server state).
  DT.actions.loadSetupChecklist = function () {
    return get("/api/org/setup-checklist").then(function (r) {
      DT.set(function (s) { s.setupChecklist = r || null; return s; });
      return r;
    }).catch(function () { return null; });
  };
  DT.actions.dismissSetupChecklist = function () {
    return api("POST", "/api/org/setup-checklist/dismiss", {}).then(function () {
      DT.set(function (s) { s.setupChecklist = Object.assign({}, s.setupChecklist, { show: false, dismissed: true }); return s; });
      return true;
    }).catch(function (e) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not hidden", msg: why(e) }; return s; }); return false; });
  };
  // Findings 55 / 88: who will be alerted with the app closed.
  DT.actions.loadAlertReach = function () {
    return get("/api/org/alert-reach").then(function (r) {
      DT.set(function (s) { s.alertReach = r || null; s.alertReachError = null; return s; });
      return r;
    }).catch(function (e) { DT.set(function (s) { s.alertReachError = why(e, "Couldn't read who has alerts on."); return s; }); return null; });
  };
  DT.actions.remindAlerts = function (userId, name) {
    return api("POST", "/api/org/alert-reach/" + Number(userId) + "/remind", {}).then(function () {
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Reminder sent", msg: (name || "They") + " will find it in their DocTurn messages." }; return s; });
      return true;
    }).catch(function (e) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Reminder not sent", msg: why(e) }; return s; }); return false; });
  };
  DT.actions.loadMyAlerts = function () {
    return get("/api/me/alerts").then(function (r) {
      DT.set(function (s) { s.myAlerts = r || null; return s; });
      return r;
    }).catch(function () { return null; });
  };
  // Finding 48: the hospital's time zone (director).
  DT.actions.setOrgTimezone = function (tz) {
    return api("PATCH", "/api/org/config", { timezone: String(tz || "") }).then(function (r) {
      DT.set(function (s) {
        if (s.orgIdentity) s.orgIdentity = Object.assign({}, s.orgIdentity, { timezone: (r && r.timezone) || tz });
        s.__toast = { tone: "accepted", title: "Time zone saved", msg: "Reports and shift times now use " + ((r && r.timezone) || tz) + "." };
        return s;
      });
      return true;
    }).catch(function (e) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Time zone not saved", msg: why(e, "Pick a time zone from the list.") }; return s; }); return false; });
  };
  // Finding 49: the hospital's units (director).
  DT.actions.saveOrgUnits = function (units) {
    return api("PUT", "/api/org/units", { units: units }).then(function (r) {
      DT.set(function (s) {
        if (s.orgIdentity) s.orgIdentity = Object.assign({}, s.orgIdentity, { units: (r && r.units) || units });
        s.__toast = { tone: "accepted", title: "Units saved", msg: "The patient board now offers these units." };
        return s;
      });
      return true;
    }).catch(function (e) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Units not saved", msg: why(e, "Each unit needs a name of up to 20 characters, with no repeats.") }; return s; }); return false; });
  };
  // Finding 126: DocTurn's support contact (read by everyone; set by the operator).
  DT.actions.loadSupportContact = function () {
    return rawApi("GET", "/api/support-contact").then(function (r) {
      DT.set(function (s) { s.supportContact = r || { email: null, phone: null }; return s; });
      return r;
    }).catch(function () { return null; });
  };
  DT.actions.saveSupportContact = function (email, phone) {
    return api("PUT", "/api/dev/support-contact", { email: String(email || ""), phone: String(phone || "") }).then(function (r) {
      DT.set(function (s) { s.supportContact = r; s.__toast = { tone: "accepted", title: "Support contact saved", msg: "Help screens show it now." }; return s; });
      return true;
    }).catch(function (e) {
      var f = e && e.body && e.body.field;
      DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: f === "email" ? "That e-mail address doesn't look right." : f === "phone" ? "That phone number doesn't look right." : why(e) }; return s; });
      return false;
    });
  };
  // Finding 87: my own mobile number.
  DT.actions.loadMyPhone = function () {
    return get("/api/me/phone").then(function (r) { DT.set(function (s) { s.myPhone = r ? r.phone : null; s.myPhoneLoaded = true; return s; }); return r; }).catch(function () { return null; });
  };
  DT.actions.saveMyPhone = function (phone) {
    return api("PUT", "/api/me/phone", { phone: String(phone || "") }).then(function (r) {
      DT.set(function (s) { s.myPhone = r ? r.phone : null; s.__toast = { tone: "accepted", title: r && r.phone ? "Mobile number saved" : "Mobile number removed", msg: r && r.phone ? "Saved as " + r.phone + "." : "" }; return s; });
      return true;
    }).catch(function (e) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: e && e.status === 400 ? "Enter a mobile number with its area code, e.g. 555 123 4567 or +44 20 7946 0958." : why(e) }; return s; }); return false; });
  };
  // Finding 87: a director records a clinician's mobile number.
  DT.actions.setUserPhone = function (id, name, phone) {
    return api("PATCH", "/api/accounts/" + Number(id) + "/profile", { phone: String(phone || "") }).then(function (r) {
      var p = r && r.user ? r.user.phone : null;
      DT.set(function (s) {
        s.accounts = (s.accounts || []).map(function (u) { return u.id === id ? Object.assign({}, u, { phone: p }) : u; });
        s.__toast = { tone: "accepted", title: p ? "Mobile number saved" : "Mobile number removed", msg: p ? (name || "Their") + " number is " + p + "." : "" };
        return s;
      });
      return true;
    }).catch(function (e) { DT.set(function (s) { s.__toast = { tone: "rejected", title: "Not saved", msg: e && e.status === 400 ? "Enter a mobile number with its area code, e.g. 555 123 4567 or +44 20 7946 0958." : why(e) }; return s; }); return false; });
  };
  // Finding 51: the services a person is on call for, before removing access.
  DT.actions.loadOnCallPins = function (userId) {
    return get("/api/accounts/" + Number(userId) + "/on-call-pins").then(function (r) { return (r && r.services) || []; }).catch(function () { return null; });
  };
  // Findings 47 / 99: someone is waiting for approval (a content-free frame).
  DT.onRegistrationPending = function () {
    var st = DT.getState();
    var role = st.session && st.session.role;
    if (role !== "director" && role !== "er_director") return;
    if (DT.actions.refreshRegistrations) DT.actions.refreshRegistrations();
    DT.set(function (s) { s.__toast = { tone: "sent", title: "Someone is waiting for approval", msg: "Open Directory, then Approvals." }; return s; });
  };
  // Finding 64: a new version was deployed while this app was open. The page's
  // own build is in <meta name="docturn-build"> (the bundled app); every API
  // answer names the server's. They differ → offer "Update now".
  var pageBuild = null;
  try { var bm = document.querySelector('meta[name="docturn-build"]'); pageBuild = bm ? bm.getAttribute("content") : null; } catch (e) { pageBuild = null; }
  DT._noteServerBuild = function (serverBuild) {
    if (!pageBuild || !serverBuild || serverBuild === pageBuild) return;
    if (DT.getState().updateReady === serverBuild) return;
    DT.set(function (s) { s.updateReady = serverBuild; return s; });
  };
  // ==== setting up and running a hospital — END ==============================

  // What api-bridge.js calls back into.
  B.features = {
    hydrateModules: hydrateModules, admissionsFailure: admissionsFailure, identityOf: identityOf, mapShifts: mapShifts,
    applyAdmissions: applyAdmissions, codesRefresh: codesRefresh,
    handoffNotify: function () { handoffSubs.slice().forEach(function (fn) { try { fn(); } catch (e) {} }); },
  };
})();
