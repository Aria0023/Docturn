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
            : /not_your_patient/.test(code) ? "Only the provider who has this patient, or a director, can discharge them."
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
              : /not_your_patient/.test(code) ? "Only the provider who had this patient, or a director, can undo it."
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
  // "Add admission" (#14): a real patient (POST /api/patients) routed at once
  // (POST /api/assignments) — to the chosen hospitalist, or round-robin.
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
    var created = null;
    return api("POST", "/api/patients", patientBody).then(function (p) {
      created = p;
      return api("POST", "/api/assignments", prov ? { patientId: p.id, mode: "manual", hospitalistId: bid(prov.id) } : { patientId: p.id, mode: "round_robin" });
    }).then(function (a) {
      var who = (a && (DT.getState().providers || []).find(function (x) { return x.id === "h" + a.hospitalistId; })) || prov;
      DT.set(function (s) { s.__toast = { tone: "sent", title: "Admission added", msg: "Patient " + init + " sent to " + (who ? who.name : "the next eligible hospitalist") + " — awaiting their accept." }; return s; });
      return rehydrate().then(function () { return true; });
    }).catch(function (e) {
      var code = String((e && e.message) || "");
      DT.set(function (s) {
        s.__toast = created
          ? { tone: "rejected", title: "Patient " + init + " added but not routed", msg: (/no.?provider|no eligible/i.test(code) ? "No eligible hospitalist is on shift." : isNetworkError(e) ? "No connection." : "The server refused the routing.") + " Use Assign… on the board to send it." }
          : { tone: "rejected", title: "Admission NOT added", msg: boardWhy(e) };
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

  // What api-bridge.js calls back into.
  B.features = {
    hydrateModules: hydrateModules, admissionsFailure: admissionsFailure, identityOf: identityOf, mapShifts: mapShifts,
    applyAdmissions: applyAdmissions, codesRefresh: codesRefresh,
    handoffNotify: function () { handoffSubs.slice().forEach(function (fn) { try { fn(); } catch (e) {} }); },
  };
})();
