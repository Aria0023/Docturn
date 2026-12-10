/* DocTurn public website behaviour. Kept in its own file so the page can be
   served with a policy that refuses any script written into the page itself. */
(function () {
  "use strict";
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var yr = $("[data-year]"); if (yr) yr.textContent = "© " + new Date().getFullYear();

  // The demo is by invitation. Someone who followed a link into the app
  // without one (or with one that has ended) lands here and is told so.
  var demo = (/[?&]demo=(invite|expired)/.exec(window.location.search) || [])[1];
  if (demo) {
    var note = document.createElement("div");
    note.setAttribute("role", "status");
    note.setAttribute("data-demo-notice", demo);
    note.style.cssText = "position:sticky;top:0;z-index:50;padding:12px 18px;text-align:center;font:600 14px/1.45 'Instrument Sans',system-ui,sans-serif;background:#0B7A72;color:#fff";
    note.textContent = demo === "expired"
      ? "That demo link has ended or is no longer valid. Ask us for a new one using the form below."
      : "The DocTurn demo is by invitation. Request access using the form below and we will send you a link.";
    document.body.insertBefore(note, document.body.firstChild);
    try { window.history.replaceState(null, "", window.location.pathname + window.location.hash); } catch (e) {}
  }

  var INCLUDED = ["HIPAA-compliant messaging and STAT alerts", "Admissions and consults", "Live service oversight", "Single sign-on and audit trail", "Onboarding and support"];
  var plans = [];
  var money = function (cents, cur) {
    try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur, minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100); }
    catch (e) { return (cents / 100).toFixed(2) + " " + cur; }
  };
  var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); };
  var list = function (items) { return "<ul>" + items.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + "</ul>"; };

  function renderPlans() {
    var box = $("[data-plans]");
    var cards = [];
    cards.push('<div class="plan" data-site-plan="pilot"><h3>Pilot</h3><div class="price word">Evaluation</div><div class="per">One service, for a fixed term</div>' +
      list(["Full product for one service", "Start on test data", "Onboarding and check-ins"]) +
      '<a class="btn line" href="#buy" data-choose="pilot">Start a pilot</a></div>');
    if (plans.length) {
      plans.forEach(function (p, i) {
        cards.push('<div class="plan' + (i === 0 ? " lead" : "") + '" data-site-plan="' + esc(p.code) + '"><h3>' + esc(p.name) +
          '</h3><div class="price">' + esc(money(p.perSeatPriceCents, p.currency)) + '<small> / clinician / month</small></div><div class="per">Billed monthly for active accounts</div>' +
          list(INCLUDED) + '<a class="btn ' + (i === 0 ? "solid" : "line") + '" href="#buy" data-choose="' + esc(p.code) + '">Purchase ' + esc(p.name) + "</a></div>");
      });
    } else {
      cards.push('<div class="plan lead" data-site-plan="quote"><h3>Hospital</h3><div class="price word">Custom quote</div><div class="per">Per clinician, sized to your group</div>' +
        list(INCLUDED) + '<a class="btn solid" href="#buy" data-choose="">Request pricing</a></div>');
    }
    box.innerHTML = cards.join("");
    var sel = $("[data-plan-select]");
    sel.innerHTML = '<option value="pilot">Pilot</option>' + (plans.length
      ? plans.map(function (p) { return '<option value="' + esc(p.code) + '">' + esc(p.name) + ", " + esc(money(p.perSeatPriceCents, p.currency)) + "/mo</option>"; }).join("")
      : '<option value="">Hospital (quote)</option>');
    sel.value = plans.length ? plans[0].code : "";
    $("select[name=term]").value = plans.length ? "annual" : "pilot";
    box.querySelectorAll("[data-choose]").forEach(function (a) {
      a.addEventListener("click", function () {
        var c = a.getAttribute("data-choose");
        sel.value = c;
        var term = $("select[name=term]"); term.value = c === "pilot" ? "pilot" : (term.value === "pilot" ? "annual" : term.value);
        estimate();
      });
    });
    estimate();
  }

  function estimate() {
    var sel = $("[data-plan-select]"), seats = Number($("input[name=seats]").value) || 0, box = $("[data-estimate]");
    var p = plans.filter(function (x) { return x.code === sel.value; })[0];
    if (!p || seats < 1) { box.hidden = true; return; }
    box.hidden = false;
    $("[data-estimate-label]").textContent = "Estimated for " + seats + " clinician" + (seats === 1 ? "" : "s");
    $("[data-estimate-value]").textContent = money(p.perSeatPriceCents * seats, p.currency) + " / month";
  }

  fetch("/api/public/plans", { credentials: "omit" }).then(function (r) { return r.ok ? r.json() : { plans: [] }; })
    .then(function (j) { plans = (j && j.plans) || []; }, function () { plans = []; })
    .then(renderPlans);

  var form = $("[data-buy-form]");
  form.addEventListener("input", function (e) { if (e.target.name === "seats") estimate(); e.target.removeAttribute("aria-invalid"); });
  form.addEventListener("change", function (e) { if (e.target.name === "planCode") estimate(); });

  var LABELS = { organizationName: "hospital or group", contactName: "your name", email: "work email", phone: "phone", seats: "clinician accounts", agreeTerms: "the terms box", term: "term", contactTitle: "title", message: "message" };
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var err = $("[data-buy-error]"), btn = $("[data-buy-submit]");
    err.hidden = true;
    var f = form.elements;
    var body = {
      organizationName: f.organizationName.value.trim(), contactName: f.contactName.value.trim(), contactTitle: f.contactTitle.value.trim(),
      email: f.email.value.trim(), phone: f.phone.value.trim(), seats: Math.floor(Number(f.seats.value)), planCode: f.planCode.value,
      term: f.term.value, message: f.message.value.trim(), agreeTerms: f.agreeTerms.checked, website: f.website.value,
    };
    var bad = [];
    if (body.organizationName.length < 2) bad.push("organizationName");
    if (body.contactName.length < 2) bad.push("contactName");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) bad.push("email");
    if (!(body.seats >= 1 && body.seats <= 100000)) bad.push("seats");
    if (!body.agreeTerms) bad.push("agreeTerms");
    if (bad.length) return showBad(bad);
    btn.disabled = true; btn.textContent = "Sending…";
    fetch("/api/public/purchase-request", { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { s: r.status, j: j }; }); })
      .then(function (res) {
        if (res.s === 201) {
          form.innerHTML = '<div class="done" data-buy-done><h3>Request received</h3><p>' +
            (res.j.reference ? "Your reference is <code>" + esc(res.j.reference) + "</code>. " : "") +
            "We'll email " + esc(body.email) + " with the paperwork. Nothing is charged until it is signed.</p></div>";
          return;
        }
        btn.disabled = false; btn.textContent = "Send order request";
        if (res.s === 400 && res.j.fields) return showBad(res.j.fields);
        err.textContent = res.s === 429 ? "Too many requests from this network. Try again in an hour." : "Your request didn't send. Try again.";
        err.hidden = false;
      }, function () {
        btn.disabled = false; btn.textContent = "Send order request";
        err.textContent = "No connection. Check your network and try again."; err.hidden = false;
      });
  });
  function showBad(fields) {
    var err = $("[data-buy-error]");
    fields.forEach(function (n) { var el = form.elements[n]; if (el && el.setAttribute) el.setAttribute("aria-invalid", "true"); });
    err.textContent = "Check " + fields.map(function (n) { return LABELS[n] || n; }).join(", ") + ".";
    err.hidden = false;
    var first = form.elements[fields[0]]; if (first && first.focus) first.focus();
  }
})();
