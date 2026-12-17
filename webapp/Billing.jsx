/* DocTurn web-app UI kit — Billing (REAL, server-backed).

   Two screens, one file:

     BillingSettings  the HOSPITAL's own Settings → Billing (directors only,
                      module `billing`, default OFF). Plan, seats in use vs
                      committed WITH the snapshot date, invoices + download,
                      and the billing contact.
     DevBilling       the DocTurn OPERATOR's console → Billing. Every tenant,
                      its seats, contract status and what it is worth; issue /
                      void / mark paid; change a plan or a contract.

   Nothing on either screen is decided or remembered in the browser. Every
   number comes from GET /api/billing or /api/dev/billing/*, every button is a
   server write, and "Paid" is only ever shown from a record whose source the
   server states — the operator's own action (their user id + timestamp,
   audited) or a Stripe webhook event id. There are no mock invoices.

   While Stripe is not configured the screen says, in plain words, that the
   DocTurn operator issues invoices and marks them paid BY HAND, because that
   is what happens.

   Money is INTEGER CENTS on the wire; the formatting below is presentation
   only (shared/billing.ts formatCents is the same rule server-side — the
   no-build client cannot import it). */

const BILL_STATUS = {
  trial:     { label: "Trial",     bg: "var(--status-pending-bg)",  fg: "var(--status-pending-fg)",  icon: "hourglass" },
  active:    { label: "Active",    bg: "var(--status-accepted-bg)", fg: "var(--status-accepted-fg)", icon: "circle-check-big" },
  past_due:  { label: "Past due",  bg: "var(--status-rejected-bg)", fg: "var(--status-rejected-fg)", icon: "triangle-alert" },
  cancelled: { label: "Cancelled", bg: "var(--status-neutral-bg)",  fg: "var(--status-neutral-fg)",  icon: "circle-pause" },
  expired:   { label: "Expired",   bg: "var(--status-rejected-bg)", fg: "var(--status-rejected-fg)", icon: "calendar-x" },
  unbilled:  { label: "Unbilled",  bg: "var(--status-neutral-bg)",  fg: "var(--status-neutral-fg)",  icon: "circle-dashed" },
};
const INV_STATUS = {
  draft:  { label: "Draft",  bg: "var(--status-neutral-bg)",  fg: "var(--status-neutral-fg)",  icon: "file-pen" },
  issued: { label: "Issued", bg: "var(--status-pending-bg)",  fg: "var(--status-pending-fg)",  icon: "send" },
  paid:   { label: "Paid",   bg: "var(--status-accepted-bg)", fg: "var(--status-accepted-fg)", icon: "circle-check-big" },
  void:   { label: "Void",   bg: "var(--status-neutral-bg)",  fg: "var(--status-neutral-fg)",  icon: "ban" },
};

function billMoney(cents, currency) {
  if (cents === null || cents === undefined) return "—";
  const neg = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = String(abs % 100).padStart(2, "0");
  const cur = currency || "USD";
  const sym = cur === "USD" || cur === "CAD" ? "$" : cur === "EUR" ? "€" : cur === "GBP" ? "£" : "";
  const body = sym + whole + "." + frac;
  return (neg ? "-" : "") + body + (sym ? (cur === "USD" ? "" : " " + cur) : " " + cur);
}

function BillBadge({ status, map, attr }) {
  const m = (map || BILL_STATUS)[status] || (map || BILL_STATUS).unbilled || { label: status, bg: "var(--secondary)", fg: "var(--muted-foreground)", icon: "circle" };
  const props = attr ? { [attr]: status } : {};
  return (
    <span {...props} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "2px 9px", borderRadius: "var(--radius-full)", fontSize: 12, fontWeight: 700, lineHeight: 1.6, background: m.bg, color: m.fg, whiteSpace: "nowrap" }}>
      <Icon name={m.icon} size={12} />{m.label}
    </span>
  );
}

function BillButton({ children, icon, onClick, disabled, primary, danger, dataAttr, title }) {
  const props = dataAttr ? { [dataAttr]: "" } : {};
  return (
    <button type="button" onClick={() => { if (!disabled && onClick) onClick(); }} disabled={disabled} title={title} {...props}
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 44, padding: "0 14px", borderRadius: "var(--radius-md)", fontSize: 13.5, fontWeight: 600, fontFamily: "var(--font-sans)", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1, whiteSpace: "nowrap", maxWidth: "100%",
        border: primary ? "1px solid var(--primary)" : danger ? "1px solid var(--destructive)" : "1px solid var(--border)",
        background: primary ? "var(--primary)" : "var(--card)", color: primary ? "var(--primary-foreground)" : danger ? "var(--destructive)" : "var(--foreground)" }}>
      {icon && <Icon name={icon} size={15} />}{children}
    </button>
  );
}

const BILL_DAY = /^\d{4}-\d{2}-\d{2}$/;
function billToday() { return new Date().toISOString().slice(0, 10); }
// ≥16px so iOS Safari never zooms the page when the field is focused.
const BILL_INPUT = { width: "100%", minHeight: 44, fontSize: 16, padding: "0 11px", borderRadius: "var(--radius-md)", border: "1px solid var(--border)", background: "var(--card)", color: "var(--foreground)", fontFamily: "var(--font-sans)", boxSizing: "border-box" };

function BillField({ label, children, hint }) {
  return (
    <label style={{ display: "block", minWidth: 0 }}>
      <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)", marginBottom: 4 }}>{label}</span>
      {children}
      {hint && <span style={{ display: "block", fontSize: 12, color: "var(--muted-foreground)", marginTop: 4, lineHeight: 1.45 }}>{hint}</span>}
    </label>
  );
}

function BillNote({ tone, icon, children, attr }) {
  const bg = tone === "warn" ? "var(--status-rejected-bg)" : tone === "info" ? "var(--status-pending-bg)" : "var(--secondary)";
  const fg = tone === "warn" ? "var(--status-rejected-fg)" : tone === "info" ? "var(--status-pending-fg)" : "var(--muted-foreground)";
  const props = attr ? { [attr]: "" } : {};
  return (
    <div {...props} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12.5, lineHeight: 1.5, padding: "9px 11px", borderRadius: "var(--radius-md)", background: bg, color: fg, minWidth: 0 }}>
      <Icon name={icon || "info"} size={14} style={{ flex: "none", marginTop: 2 }} />
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{children}</span>
    </div>
  );
}

/* A section heading with its icon and one line of explanation. (AppShell's
   SectionTitle renders only its children, so an icon/title/sub call drew an
   empty heading.) */
function BillTitle({ icon, title, sub }) {
  return (
    <div data-bill-title={title} style={{ margin: "4px 0 14px", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        {icon && <Icon name={icon} size={18} style={{ flex: "none" }} />}
        <h2 style={{ fontSize: 18, fontWeight: 700, margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{title}</h2>
      </div>
      {sub && <div style={{ fontSize: 13, color: "var(--muted-foreground)", marginTop: 3, lineHeight: 1.45, overflowWrap: "anywhere" }}>{sub}</div>}
    </div>
  );
}

/* ── the hospital's own screen ──────────────────────────────────────────── */

function SeatsCard({ seats, entitlement, committed, seatRule }) {
  const live = (seats && seats.live) || { total: 0, byRole: {} };
  const snap = seats && seats.snapshot;
  const roles = Object.keys(live.byRole || {}).sort();
  return (
    <div data-billing-seats style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 14, background: "var(--card)", minWidth: 0 }}>
      <div style={{ fontSize: 14.5, fontWeight: 700, marginBottom: 8 }}>Accounts</div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span data-seats-live style={{ fontSize: 28, fontWeight: 800, lineHeight: 1.1 }}>{live.total}</span>
        <span style={{ fontSize: 13.5, color: "var(--muted-foreground)" }}>
          {committed === null || committed === undefined ? "billed accounts" : "billed accounts · " + committed + " in your contract"}
        </span>
      </div>
      {seats && seats.neverSignedIn > 0 && (
        <div data-seats-never-signed-in style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 4 }}>
          Plus {seats.neverSignedIn} account{seats.neverSignedIn === 1 ? "" : "s"} nobody has signed in to yet — not billed, but counted toward your contract's number of accounts.
        </div>
      )}
      {roles.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
          {roles.map((r) => (
            <span key={r} style={{ fontSize: 12, fontWeight: 600, padding: "2px 8px", borderRadius: "var(--radius-full)", background: "var(--secondary)", color: "var(--muted-foreground)" }}>
              {r.replace(/_/g, " ")} {live.byRole[r]}
            </span>
          ))}
        </div>
      )}
      <div data-seats-snapshot style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 10, lineHeight: 1.5 }}>
        {snap
          ? "Last daily snapshot: " + snap.seatCount + " account" + (snap.seatCount === 1 ? "" : "s") + " on " + snap.snapshotDate + " (" + snap.timezone + "). An invoice line cites this date."
          : "No daily snapshot has been taken yet. An invoice line always cites the snapshot date it counted."}
      </div>
      {seatRule && (
        <div data-seats-rule style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 6, lineHeight: 1.5 }}>{seatRule}</div>
      )}
      {entitlement && entitlement.overageSeats > 0 && (
        <div style={{ marginTop: 10 }}>
          <BillNote tone="info" icon="plus" attr="data-seats-overage">
            {entitlement.overageSeats} account{entitlement.overageSeats === 1 ? "" : "s"} above your contract. Those that are billed appear as a line on your next invoice — they never stop anyone working.
          </BillNote>
        </div>
      )}
      {entitlement && entitlement.refused && (
        <div style={{ marginTop: 10 }}>
          <BillNote tone="warn" icon="user-x" attr="data-seats-refused">{entitlement.message}</BillNote>
        </div>
      )}
    </div>
  );
}

function PlanCard({ plan, contract, view, perSeatCents }) {
  return (
    <div data-billing-plan style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 14, background: "var(--card)", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <span style={{ fontSize: 14.5, fontWeight: 700 }}>{plan ? plan.name : "No plan"}</span>
        <BillBadge status={(view && view.status) || "unbilled"} attr="data-contract-status" />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
        <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Per account, per month</div><div data-plan-per-seat style={{ fontSize: 14 }}>{plan ? billMoney(perSeatCents != null ? perSeatCents : plan.perSeatPriceCents, plan.currency) : "—"}</div></div>
        {contract && contract.discountPercent > 0 && <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Discount</div><div style={{ fontSize: 14 }}>{contract.discountPercent}%</div></div>}
        {contract && contract.taxRatePercent > 0 && <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Tax</div><div style={{ fontSize: 14 }}>{contract.taxRatePercent}%</div></div>}
        <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Term</div><div style={{ fontSize: 14 }}>{contract ? contract.term : "—"}</div></div>
        <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Started</div><div style={{ fontSize: 14 }}>{contract ? contract.startDate : "—"}</div></div>
        <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Ends</div><div style={{ fontSize: 14 }}>{(contract && contract.endDate) || "No end date"}</div></div>
        <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>PO number</div><div style={{ fontSize: 14, overflowWrap: "anywhere" }}>{(contract && contract.poNumber) || "—"}</div></div>
        <div><div style={{ fontSize: 12, color: "var(--muted-foreground)", fontWeight: 700 }}>Payment terms</div><div style={{ fontSize: 14 }}>{contract ? "Net " + contract.daysUntilDue : "—"}</div></div>
      </div>
      {plan && plan.moduleIds && plan.moduleIds.length > 0 && (
        <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 10, lineHeight: 1.5 }}>
          Your plan includes {plan.moduleIds.length} optional feature{plan.moduleIds.length === 1 ? "" : "s"}. Anything already switched on for you stays on — a plan only ever adds.
        </div>
      )}
    </div>
  );
}

function InvoiceRows({ invoices, currency, onDownload, onPrint, busyId }) {
  if (!invoices || invoices.length === 0) {
    return <div data-billing-no-invoices style={{ fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.5 }}>No invoice has been issued yet.</div>;
  }
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {invoices.map((inv) => (
        <div key={inv.id} data-invoice={inv.number} data-invoice-status={inv.status}
          style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, background: "var(--card)", display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", minWidth: 0 }}>
          <div style={{ flex: "1 1 190px", minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 13.5, fontWeight: 700 }}>{inv.number}</span>
              <BillBadge status={inv.status} map={INV_STATUS} />
            </div>
            <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2 }}>
              {inv.periodStart} to {inv.periodEnd}{inv.dueOn ? " · due " + inv.dueOn : ""}
            </div>
            {inv.overdue && (
              <div data-invoice-overdue style={{ fontSize: 12, fontWeight: 700, color: "var(--status-rejected-fg)", marginTop: 2 }}>
                Overdue — {inv.daysLate} day{inv.daysLate === 1 ? "" : "s"} past the due date
              </div>
            )}
            {inv.status === "issued" && inv.paidCents > 0 && (
              <div data-invoice-partial style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2 }}>
                {billMoney(inv.paidCents, inv.currency)} received · {billMoney(inv.balanceCents, inv.currency)} still owed
              </div>
            )}
            {inv.refundedCents > 0 && (
              <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2 }}>{billMoney(inv.refundedCents, inv.currency)} refunded or credited</div>
            )}
            {inv.status === "paid" && (
              <div data-invoice-paid-source style={{ fontSize: 12, color: "var(--status-accepted-fg)", marginTop: 2, overflowWrap: "anywhere" }}>
                {inv.paidSource === "stripe" ? "Paid — recorded by Stripe" : "Paid — recorded by DocTurn"}
                {inv.paidAt ? " on " + String(inv.paidAt).slice(0, 10) : ""}
              </div>
            )}
            {inv.status === "void" && inv.voidReason && (
              <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2, overflowWrap: "anywhere" }}>Void — {inv.voidReason}</div>
            )}
          </div>
          <div style={{ fontSize: 15, fontWeight: 700, flex: "none" }}>{billMoney(inv.totalCents, inv.currency || currency)}</div>
          {onDownload && (
            <BillButton icon="download" dataAttr="data-invoice-download" disabled={busyId === inv.id}
              onClick={() => onDownload(inv)}>CSV</BillButton>
          )}
          {onPrint && (
            <BillButton icon="printer" dataAttr="data-invoice-print" title="Opens the printable invoice — use your browser's Print to save it as a PDF"
              onClick={() => onPrint(inv)}>Print / PDF</BillButton>
          )}
        </div>
      ))}
    </div>
  );
}

function BillingSettings() {
  const st = useStore();
  const a = useActions();
  const b = st.billing;
  const on = !window.DT || !window.DT.moduleOn || window.DT.moduleOn("billing");
  // The SERVER's rule (server/routes/billing.ts BILLING_ROLES): a hospitalist
  // director or the DocTurn operator, nobody else. An ER director can reach
  // this nav id, so the screen says so in the same words instead of waiting
  // forever for a read the server answers 403.
  const role = st.session && st.session.role;
  const maySee = role === "director" || role === "developer";
  const [name, setName] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [touched, setTouched] = React.useState(false);
  const [dl, setDl] = React.useState(0);

  React.useEffect(() => { if (on && maySee && a.loadBilling) a.loadBilling(); }, [on, maySee]);
  React.useEffect(() => {
    if (!b || !b.contract || touched) return;
    setName(b.contract.billingContactName || "");
    setEmail(b.contract.billingContactEmail || "");
  }, [b && b.contract && b.contract.id, b && b.contract && b.contract.billingContactEmail]);

  if (!on) {
    return (
      <>
      <SettingsTabs />
      <Card>
        <BillTitle icon="receipt" title="Billing" sub="Switched off for your organization" />
        <BillNote tone="plain" icon="circle-pause" attr="data-billing-module-off">
          Billing is not switched on for this organization, so this screen shows nothing — ask DocTurn if you expected to see your plan or invoices here.
        </BillNote>
      </Card>
      </>
    );
  }
  if (!maySee) {
    return (
      <>
      <SettingsTabs />
      <Card>
        <BillTitle icon="receipt" title="Billing" sub="Not your role" />
        <BillNote tone="plain" icon="lock" attr="data-billing-role-refused">
          Only a hospitalist director sees this organization's billing. The server refuses it for every other role.
        </BillNote>
      </Card>
      </>
    );
  }
  if (!b) {
    return (
      <>
      <SettingsTabs />
      <Card>
        <BillTitle icon="receipt" title="Billing" sub="Loading from the server…" />
        <div style={{ fontSize: 13, color: "var(--muted-foreground)" }}>Reading your organization's billing from the server.</div>
      </Card>
      </>
    );
  }

  const committed = b.contract ? b.contract.committedSeats : null;
  const dirty = !!b.contract && (name !== (b.contract.billingContactName || "") || email !== (b.contract.billingContactEmail || ""));

  return (
    <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
      {/* The same Settings sub-nav every other Settings screen renders, so
          Billing is reachable from Organization / Appearance / Compliance and
          back (webapp/AppShell.jsx SettingsTabs). */}
      <SettingsTabs />
      <Card>
        <BillTitle icon="receipt" title="Billing" sub={b.billed ? "Your DocTurn plan, accounts and invoices — from the server" : "What DocTurn holds for your organization"} />
        {b.notice && <BillNote tone="plain" icon="circle-dashed" attr="data-billing-no-contract">{b.notice}</BillNote>}
        {b.view && b.view.warning && (
          <div style={{ marginTop: b.notice ? 10 : 0 }}>
            <BillNote tone="warn" icon="triangle-alert" attr="data-billing-warning">{b.view.warning}</BillNote>
          </div>
        )}
        <div style={{ marginTop: 12, display: "grid", gap: 12 }}>
          <SeatsCard seats={b.seats} entitlement={b.entitlement} committed={committed} seatRule={b.seatRule} />
          {b.billed && <PlanCard plan={b.plan} contract={b.contract} view={b.view} perSeatCents={b.perSeatCents} />}
        </div>
      </Card>

      {(b.billed || (b.invoices && b.invoices.length > 0)) && (
        <Card>
          <BillTitle icon="file-text" title="Invoices" sub="Issued by DocTurn — download any of them" />
          <InvoiceRows invoices={b.invoices} currency={b.currency} busyId={dl}
            onPrint={(inv) => a.printInvoice && a.printInvoice(inv.id)}
            onDownload={(inv) => { setDl(inv.id); Promise.resolve(a.downloadInvoice && a.downloadInvoice(inv.id)).then(() => setDl(0), () => setDl(0)); }} />
          <div style={{ marginTop: 12, display: "grid", gap: 8 }}>
            {b.collection && (
              <BillNote tone="plain" icon={b.collection.via === "stripe" ? "credit-card" : "pen-line"} attr="data-billing-collection">
                {b.collection.note}
              </BillNote>
            )}
            {b.prorationNote && <BillNote tone="plain" icon="calendar-clock" attr="data-billing-proration">{b.prorationNote}</BillNote>}
          </div>
        </Card>
      )}

      {b.billed && (
        <Card>
          <BillTitle icon="mail" title="Billing contact" sub="Who DocTurn sends the invoice to" />
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
            <BillField label="Name">
              <input data-billing-contact-name style={BILL_INPUT} value={name} onChange={(e) => { setTouched(true); setName(e.target.value); }} placeholder="Accounts payable contact" />
            </BillField>
            <BillField label="Email" hint="DocTurn only uses this for billing.">
              <input data-billing-contact-email type="email" style={BILL_INPUT} value={email} onChange={(e) => { setTouched(true); setEmail(e.target.value); }} placeholder="billing@hospital.example" />
            </BillField>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
            <BillButton primary icon="save" dataAttr="data-billing-contact-save" disabled={!dirty || b.contactSaving}
              onClick={() => a.saveBillingContact && a.saveBillingContact({ billingContactName: name.trim() || null, billingContactEmail: email.trim() || null })}>
              {b.contactSaving ? "Saving…" : "Save contact"}
            </BillButton>
            {dirty && <BillButton icon="undo-2" onClick={() => { setTouched(false); setName(b.contract.billingContactName || ""); setEmail(b.contract.billingContactEmail || ""); }}>Discard</BillButton>}
          </div>
        </Card>
      )}
    </div>
  );
}

/* ── the operator's console (appended to webapp/Billing.jsx) ─────────────── */

// Money is typed and shown in the currency's own units ("30.00"); the wire and
// the database are integer cents. These two are the only conversions, and the
// server re-validates every value they produce.
function dollarsToCents(text, signed) {
  const t = String(text == null ? "" : text).trim().replace(/[$,\s]/g, "");
  if (!(signed ? /^-?\d+(\.\d{1,2})?$/ : /^\d+(\.\d{1,2})?$/).test(t)) return null;
  const neg = t.charAt(0) === "-";
  const parts = t.replace("-", "").split(".");
  const cents = Number(parts[0]) * 100 + Number(((parts[1] || "") + "00").slice(0, 2));
  return neg ? -cents : cents;
}
function centsToDollars(cents) {
  if (cents === null || cents === undefined) return "";
  const abs = Math.abs(Math.trunc(cents));
  return (cents < 0 ? "-" : "") + Math.floor(abs / 100) + "." + String(abs % 100).padStart(2, "0");
}
function percentValue(text) {
  const t = String(text == null ? "" : text).trim().replace(/%/g, "");
  if (t === "") return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return n >= 0 && n <= 100 ? n : null;
}

// Every role that has a billable account (shared/billing.ts BILLABLE_SEAT_ROLES).
const BILL_SEAT_ROLES = [
  ["staff", "staff (nurse / clerk)"],
  ["hospitalist", "hospitalist"],
  ["er_doctor", "ER doctor"],
  ["director", "director"],
  ["er_director", "ER director"],
];
function rolePriceFields(map) {
  const out = {};
  BILL_SEAT_ROLES.forEach((r) => { out[r[0]] = map && map[r[0]] != null ? centsToDollars(map[r[0]]) : ""; });
  return out;
}
/** { staff: "10.00", … } → { staff: 1000 } — or null when a typed value is not money. */
function rolePricesFromFields(fields) {
  const out = {};
  for (const r of BILL_SEAT_ROLES) {
    const raw = String(fields[r[0]] || "").trim();
    if (raw === "") continue;
    const cents = dollarsToCents(raw);
    if (cents === null) return null;
    out[r[0]] = cents;
  }
  return out;
}
function rolePriceSummary(map, currency) {
  const keys = Object.keys(map || {});
  if (keys.length === 0) return "";
  return BILL_SEAT_ROLES.filter((r) => map[r[0]] != null)
    .map((r) => r[1] + " " + (map[r[0]] === 0 ? "free" : billMoney(map[r[0]], currency))).join(" · ");
}

function RolePriceInputs({ values, onChange, attr, what }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
      {BILL_SEAT_ROLES.map((r, i) => (
        <BillField key={r[0]} label={"Price per " + r[1] + " seat"}
          hint={i === 0 ? "Leave blank to charge " + what + ". 0 means these accounts are free." : "Leave blank to charge " + what + "."}>
          <input {...{ [attr]: r[0] }} style={BILL_INPUT} inputMode="decimal" placeholder={"blank = " + what}
            value={values[r[0]] || ""} onChange={(e) => onChange(Object.assign({}, values, { [r[0]]: e.target.value }))} />
        </BillField>
      ))}
    </div>
  );
}

function moduleRegistryList() {
  const st = (window.DT && window.DT.getState && window.DT.getState()) || {};
  const reg = st.moduleRegistry || [];
  if (reg.length) return reg;
  return Object.keys(st.modules || {}).sort().map((id) => ({ id: id, label: id, group: "" }));
}
function moduleLabel(id) {
  const m = moduleRegistryList().find((x) => x.id === id);
  return m ? m.label : id;
}

const BLANK_PLAN = { code: "", name: "", price: "", currency: "USD", moduleIds: [], rolePrices: rolePriceFields(null) };

/** The one plan form: create a plan, or edit one. Prices are typed in dollars. */
function PlanEditor({ plan, busy, onSubmit, onCancel }) {
  const [f, setF] = React.useState(() => plan
    ? { code: plan.code, name: plan.name, price: centsToDollars(plan.perSeatPriceCents), currency: plan.currency, moduleIds: plan.moduleIds.slice(), rolePrices: rolePriceFields(plan.rolePrices) }
    : BLANK_PLAN);
  const up = (k) => (e) => setF(Object.assign({}, f, { [k]: e.target.value }));
  const registry = moduleRegistryList();
  const groups = [];
  registry.forEach((m) => { if (groups.indexOf(m.group || "") < 0) groups.push(m.group || ""); });
  const priceCents = dollarsToCents(f.price);
  const rolePrices = rolePricesFromFields(f.rolePrices);
  const valid = !!f.code.trim() && !!f.name.trim() && priceCents !== null && rolePrices !== null;
  const edit = !!plan;
  return (
    <div {...{ [edit ? "data-plan-editor" : "data-plan-new"]: edit ? plan.code : "" }} style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 12 }}>
        <BillField label="Code" hint="lower-case, e.g. enterprise"><input data-plan-code style={BILL_INPUT} value={f.code} onChange={up("code")} /></BillField>
        <BillField label="Name"><input data-plan-name style={BILL_INPUT} value={f.name} onChange={up("name")} /></BillField>
        <BillField label="Price per account, per month" hint="In the plan's currency, e.g. 30 or 29.50. This is the standard price.">
          <input data-plan-price style={BILL_INPUT} inputMode="decimal" placeholder="30.00" value={f.price} onChange={up("price")} />
        </BillField>
        <BillField label="Currency">
          <select data-plan-currency style={BILL_INPUT} value={f.currency} onChange={up("currency")}>
            {["USD", "CAD", "EUR", "GBP"].map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </BillField>
      </div>
      {f.price.trim() !== "" && priceCents === null && <BillNote tone="warn" icon="triangle-alert">The price must be an amount of money, such as 30 or 29.50.</BillNote>}
      <RolePriceInputs values={f.rolePrices} attr="data-plan-role-price" what="the standard price"
        onChange={(v) => setF(Object.assign({}, f, { rolePrices: v }))} />
      {rolePrices === null && <BillNote tone="warn" icon="triangle-alert">A role price must be an amount of money, such as 10 or 0 — or blank.</BillNote>}
      <BillField label="Features this plan includes" hint="A plan only ever adds. Nothing here switches a hospital's feature off.">
        <div style={{ display: "grid", gap: 8, maxHeight: 260, overflowY: "auto", padding: 2 }}>
          {groups.map((g) => (
            <div key={g || "all"} style={{ minWidth: 0 }}>
              {g && <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--muted-foreground)", margin: "2px 0 4px" }}>{g}</div>}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {registry.filter((m) => (m.group || "") === g).map((m) => {
                  const on = f.moduleIds.indexOf(m.id) >= 0;
                  return (
                    <button key={m.id} type="button" data-plan-module={m.id} aria-pressed={on} title={m.blurb || m.label}
                      onClick={() => setF(Object.assign({}, f, { moduleIds: on ? f.moduleIds.filter((x) => x !== m.id) : f.moduleIds.concat([m.id]) }))}
                      style={{ minHeight: 44, padding: "0 11px", borderRadius: "var(--radius-full)", fontSize: 12.5, fontWeight: 600, fontFamily: "var(--font-sans)", cursor: "pointer", maxWidth: "100%", textAlign: "left",
                        border: "1px solid " + (on ? "var(--primary)" : "var(--border)"), background: on ? "var(--primary)" : "var(--card)", color: on ? "var(--primary-foreground)" : "var(--foreground)" }}>
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </BillField>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <BillButton primary icon={edit ? "save" : "plus"} dataAttr={edit ? "data-plan-save" : "data-plan-create"} disabled={busy || !valid}
          onClick={() => Promise.resolve(onSubmit({ code: f.code.trim().toLowerCase(), name: f.name.trim(), perSeatPriceCents: priceCents, currency: f.currency, moduleIds: f.moduleIds, rolePrices: rolePrices }))
            .then((ok) => { if (ok && !edit) setF(BLANK_PLAN); })}>
          {busy ? "Saving…" : edit ? "Save plan" : "Create plan"}
        </BillButton>
        {onCancel && <BillButton icon="x" dataAttr="data-plan-cancel" onClick={onCancel}>Cancel</BillButton>}
      </div>
    </div>
  );
}

function PlansCard({ plans, onCreate, onUpdate, onArchive, onToggleWebsite, busy }) {
  const [editing, setEditing] = React.useState(0);
  return (
    <Card>
      <BillTitle icon="tags" title="Plans" sub="The catalogue you sell. Prices are per account, per month. Nothing is seeded — create the first plan here." />
      {plans.length === 0
        ? <BillNote tone="plain" icon="circle-dashed" attr="data-no-plans">No plan exists yet. A price nobody typed would be demo data, so DocTurn ships none.</BillNote>
        : (
          <div style={{ display: "grid", gap: 8 }}>
            {plans.map((p) => (
              <div key={p.id} data-plan={p.code} data-plan-archived={p.archived ? "true" : "false"}
                style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, minWidth: 0, opacity: p.archived ? 0.75 : 1 }}>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
                  <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, overflowWrap: "anywhere" }}>
                      {p.name}{p.archived && <span data-plan-archived-badge style={{ marginLeft: 8, fontSize: 11.5, fontWeight: 700, color: "var(--muted-foreground)" }}>ARCHIVED</span>}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--muted-foreground)", overflowWrap: "anywhere" }}>{p.code} · {p.contracts} contract{p.contracts === 1 ? "" : "s"}</div>
                    <div data-plan-features style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2, overflowWrap: "anywhere" }}>
                      {p.moduleIds.length === 0 ? "No features listed" : "Includes: " + p.moduleIds.map(moduleLabel).join(", ")}
                    </div>
                    {rolePriceSummary(p.rolePrices, p.currency) && (
                      <div data-plan-role-prices style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2, overflowWrap: "anywhere" }}>
                        Role prices: {rolePriceSummary(p.rolePrices, p.currency)}
                      </div>
                    )}
                  </div>
                  <div data-plan-price-shown style={{ fontSize: 14, fontWeight: 700 }}>{billMoney(p.perSeatPriceCents, p.currency)}<span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--muted-foreground)" }}>/account/month</span></div>
                  {onToggleWebsite && !p.archived && (
                    <BillButton icon={p.showOnWebsite ? "globe" : "eye-off"} dataAttr="data-plan-website" disabled={busy}
                      onClick={() => onToggleWebsite(p.id, !p.showOnWebsite)}>
                      {p.showOnWebsite ? "On website" : "Not on website"}
                    </BillButton>
                  )}
                  {!p.archived && (
                    <BillButton icon={editing === p.id ? "chevron-up" : "pencil"} dataAttr="data-plan-edit" disabled={busy}
                      onClick={() => setEditing(editing === p.id ? 0 : p.id)}>{editing === p.id ? "Close" : "Edit"}</BillButton>
                  )}
                  <BillButton icon={p.archived ? "archive-restore" : "archive"} dataAttr="data-plan-archive" disabled={busy}
                    title={p.archived ? "Make this plan assignable again" : "Stop selling this plan. Hospitals already on it are unaffected."}
                    onClick={() => { setEditing(0); onArchive(p.id, !p.archived); }}>{p.archived ? "Unarchive" : "Archive"}</BillButton>
                </div>
                {p.archived && (
                  <div style={{ marginTop: 8 }}>
                    <BillNote tone="plain" icon="archive">Archived: it cannot be put on a new contract and is not on the website. {p.contracts > 0 ? "The " + p.contracts + " hospital" + (p.contracts === 1 ? "" : "s") + " already on it keep it." : ""}</BillNote>
                  </div>
                )}
                {editing === p.id && !p.archived && (
                  <div style={{ borderTop: "1px solid var(--border)", marginTop: 11, paddingTop: 11 }}>
                    <PlanEditor plan={p} busy={busy} onCancel={() => setEditing(0)}
                      onSubmit={(body) => Promise.resolve(onUpdate(p.id, body)).then((ok) => { if (ok) setEditing(0); return ok; })} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      <div style={{ borderTop: "1px solid var(--border)", marginTop: 12, paddingTop: 12, minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 10 }}>New plan</div>
        <PlanEditor busy={busy} onSubmit={onCreate} />
      </div>
    </Card>
  );
}

function ContractForm({ row, plans, onSave, onClear, onApplyFeatures, featureResult, busy }) {
  const c = row.contract;
  // Archived plans are not offered — except the one this hospital is already on.
  const offered = plans.filter((p) => !p.archived || (c && c.planId === p.id));
  const [f, setF] = React.useState(() => ({
    planId: c ? String(c.planId) : offered[0] ? String(offered[0].id) : "",
    term: c ? c.term : "monthly",
    startDate: c ? c.startDate : new Date().toISOString().slice(0, 10),
    endDate: (c && c.endDate) || "",
    committedSeats: c ? String(c.committedSeats) : String(Math.max(1, (row.seats && row.seats.live && row.seats.live.total) || 1)),
    priceOverride: c && c.priceOverrideCents != null ? centsToDollars(c.priceOverrideCents) : "",
    rolePrices: rolePriceFields(c && c.rolePriceOverrides),
    discount: c && c.discountPercent ? String(c.discountPercent) : "",
    tax: c && c.taxRatePercent ? String(c.taxRatePercent) : "",
    trialPrice: c && c.trialPriceCents != null ? centsToDollars(c.trialPriceCents) : "",
    poNumber: (c && c.poNumber) || "",
    billingContactName: (c && c.billingContactName) || "",
    billingContactEmail: (c && c.billingContactEmail) || "",
    status: c ? c.status : "trial",
    daysUntilDue: c ? String(c.daysUntilDue) : "30",
  }));
  // The contract's version when this form was opened (see the save below).
  const [openedVersion] = React.useState(() => (c ? c.updatedAt || null : null));
  const up = (k) => (e) => setF(Object.assign({}, f, { [k]: e.target.value }));
  const sel = Object.assign({}, BILL_INPUT, { appearance: "auto" });
  const plan = plans.find((p) => String(p.id) === f.planId) || null;
  const override = f.priceOverride.trim() === "" ? null : dollarsToCents(f.priceOverride);
  const overrideBad = f.priceOverride.trim() !== "" && override === null;
  const trialPrice = f.trialPrice.trim() === "" ? null : dollarsToCents(f.trialPrice);
  const trialBad = f.trialPrice.trim() !== "" && trialPrice === null;
  const rolePrices = rolePricesFromFields(f.rolePrices);
  const discount = percentValue(f.discount);
  const tax = percentValue(f.tax);
  const datesOk = BILL_DAY.test(f.startDate) && (!f.endDate || BILL_DAY.test(f.endDate));
  const valid = !!f.planId && !overrideBad && !trialBad && rolePrices !== null && discount !== null && tax !== null && datesOk;
  const savedPlan = c ? plans.find((p) => p.id === c.planId) : null;
  return (
    <div data-contract-form={row.orgCode} style={{ borderTop: "1px solid var(--border)", marginTop: 11, paddingTop: 11, display: "grid", gap: 12, minWidth: 0 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
        <BillField label="Plan">
          <select data-contract-plan style={sel} value={f.planId} onChange={up("planId")}>
            {offered.length === 0 && <option value="">No plan exists yet</option>}
            {offered.map((p) => <option key={p.id} value={String(p.id)}>{p.name} · {billMoney(p.perSeatPriceCents, p.currency)}/account/month{p.archived ? " (archived)" : ""}</option>)}
          </select>
        </BillField>
        <BillField label="Term" hint="How long the hospital commits for. The price is always per month.">
          <select data-contract-term style={sel} value={f.term} onChange={up("term")}>
            <option value="monthly">monthly</option><option value="annual">annual</option>
          </select>
        </BillField>
        <BillField label="Status" hint="A trial is a plan with an end date.">
          <select data-contract-status-input style={sel} value={f.status} onChange={up("status")}>
            {["trial", "active", "past_due", "cancelled", "expired"].map((s) => <option key={s} value={s}>{s.replace("_", " ")}</option>)}
          </select>
        </BillField>
        <BillField label="Committed accounts">
          <input data-contract-seats style={BILL_INPUT} inputMode="numeric" value={f.committedSeats} onChange={up("committedSeats")} />
        </BillField>
        <BillField label="Start date" hint="Invoices never charge a day before it.">
          <input data-contract-start type="date" style={BILL_INPUT} value={f.startDate} onChange={up("startDate")} />
        </BillField>
        <BillField label="End date" hint="Leave empty for no end date. Invoices never charge a day after it.">
          <input data-contract-end type="date" style={BILL_INPUT} value={f.endDate} onChange={up("endDate")} />
        </BillField>
        <BillField label="This hospital's price per account, per month" hint={"Leave blank to charge the plan's price" + (plan ? " (" + billMoney(plan.perSeatPriceCents, plan.currency) + ")" : "") + "."}>
          <input data-contract-override style={BILL_INPUT} inputMode="decimal" placeholder="blank = the plan's price" value={f.priceOverride} onChange={up("priceOverride")} />
        </BillField>
        <BillField label="Discount (%)" hint="Taken off the account charges on every invoice. Blank = none.">
          <input data-contract-discount style={BILL_INPUT} inputMode="decimal" placeholder="0" value={f.discount} onChange={up("discount")} />
        </BillField>
        <BillField label="Tax rate (%)" hint="Added to the invoice subtotal as its own line. Blank = no tax.">
          <input data-contract-tax style={BILL_INPUT} inputMode="decimal" placeholder="0" value={f.tax} onChange={up("tax")} />
        </BillField>
        <BillField label="Net terms (days)">
          <input data-contract-net style={BILL_INPUT} inputMode="numeric" value={f.daysUntilDue} onChange={up("daysUntilDue")} />
        </BillField>
        <BillField label="PO number">
          <input data-contract-po style={BILL_INPUT} value={f.poNumber} onChange={up("poNumber")} />
        </BillField>
        <BillField label="Billing contact">
          <input data-contract-contact style={BILL_INPUT} value={f.billingContactName} onChange={up("billingContactName")} />
        </BillField>
        <BillField label="Billing email">
          <input data-contract-email type="email" style={BILL_INPUT} value={f.billingContactEmail} onChange={up("billingContactEmail")} />
        </BillField>
      </div>
      <RolePriceInputs values={f.rolePrices} attr="data-contract-role-price" what="the plan's price for that role"
        onChange={(v) => setF(Object.assign({}, f, { rolePrices: v }))} />
      <BillField label="Trial price per account, per month"
        hint={"Leave empty and the trial is free: while the status is trial, days up to the end date are charged nothing. Type a price to charge it for the trial instead."}>
        <input data-contract-trial-price style={BILL_INPUT} inputMode="decimal" placeholder="empty = free trial" value={f.trialPrice} onChange={up("trialPrice")} />
      </BillField>
      {!datesOk && <BillNote tone="warn" icon="triangle-alert">Pick the start date (and the end date, if there is one) from the calendar.</BillNote>}
      {(overrideBad || trialBad || rolePrices === null) && <BillNote tone="warn" icon="triangle-alert">A price must be an amount of money, such as 30 or 29.50 — or blank.</BillNote>}
      {(discount === null || tax === null) && <BillNote tone="warn" icon="triangle-alert">Discount and tax are percentages from 0 to 100, with at most two decimals.</BillNote>}
      <BillNote tone="plain" icon="calendar-clock">
        Prices are per account per month. An invoice charges its whole months, plus 1/30 of a month for each remaining day, and only days between the start and end dates. Each invoice uses the price in effect when it is made, for its whole period; one already issued is never recomputed — void and reissue it instead.
      </BillNote>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <BillButton primary icon="save" dataAttr="data-contract-save" disabled={busy || !valid}
          onClick={() => onSave({
            planId: Number(f.planId),
            term: f.term,
            startDate: f.startDate.trim(),
            endDate: f.endDate.trim() || null,
            committedSeats: Number(f.committedSeats),
            priceOverrideCents: override,
            rolePriceOverrides: rolePrices && Object.keys(rolePrices).length ? rolePrices : null,
            discountPercent: discount,
            taxRatePercent: tax,
            trialPriceCents: trialPrice,
            poNumber: f.poNumber.trim() || null,
            billingContactName: f.billingContactName.trim() || null,
            billingContactEmail: f.billingContactEmail.trim() || null,
            status: f.status,
            daysUntilDue: Number(f.daysUntilDue),
            // The version this form was opened with: a save over someone
            // else's newer change is refused by the server.
            expectedUpdatedAt: openedVersion,
          })}>{busy ? "Saving…" : c ? "Save contract" : "Put on contract"}</BillButton>
        {c && <BillButton danger icon="trash-2" dataAttr="data-contract-clear" disabled={busy}
          onClick={() => { if (window.confirm("Take " + row.orgName + " off its contract? Any draft invoices are voided. Invoices already issued stay owed.")) onClear(); }}>Take off contract</BillButton>}
      </div>
      {c && savedPlan && (
        <div data-plan-features-panel style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, display: "grid", gap: 8, minWidth: 0 }}>
          <div style={{ fontSize: 13, lineHeight: 1.5, overflowWrap: "anywhere" }}>
            <b>{savedPlan.name}</b> includes {savedPlan.moduleIds.length === 0 ? "no listed features." : savedPlan.moduleIds.map(moduleLabel).join(", ") + "."}
          </div>
          {savedPlan.moduleIds.length > 0 && (
            <div>
              <BillButton icon="toggle-right" dataAttr="data-apply-features" disabled={busy} onClick={onApplyFeatures}>Turn on this plan's features for the hospital</BillButton>
            </div>
          )}
          {featureResult && (
            <BillNote tone={(featureResult.skipped || []).length ? "info" : "plain"} icon="list-checks" attr="data-apply-features-result">
              {(featureResult.enabled || []).length} switched on{(featureResult.enabled || []).length ? " (" + featureResult.enabled.map((m) => m.label).join(", ") + ")" : ""}
              {" · "}{(featureResult.alreadyOn || []).length} already on
              {(featureResult.skipped || []).map((s) => (
                <span key={s.id} data-apply-skipped={s.id} style={{ display: "block", marginTop: 4 }}>Not switched on — {s.label}: {s.detail}</span>
              ))}
            </BillNote>
          )}
        </div>
      )}
    </div>
  );
}

function InvoiceLines({ inv, onRemove, busy }) {
  const lines = inv.lines || [];
  const hasExtra = lines.some((l) => l.kind && l.kind !== "seats");
  return (
    <div data-invoice-lines style={{ marginTop: 4, minWidth: 0 }}>
      {lines.map((l, i) => {
        const seat = !l.kind || l.kind === "seats" || l.kind === "trial";
        return (
          <div key={i} data-invoice-line={l.kind || "seats"} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, color: "var(--muted-foreground)", marginTop: 4, lineHeight: 1.45, minWidth: 0 }}>
            <span style={{ flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" }}>
              {seat ? l.quantity + " × " + billMoney(l.unitCents, inv.currency) + "/month — " : ""}{l.description}
              {l.citedDates && l.citedDates.length > 0 ? " [snapshots: " + l.citedDates.join(", ") + "]" : ""}
            </span>
            <span style={{ flex: "none", fontWeight: 700, color: "var(--foreground)" }}>{billMoney(l.amountCents, inv.currency)}</span>
            {l.kind === "adjustment" && inv.status === "draft" && onRemove && (
              <BillButton icon="x" dataAttr="data-adjust-remove" disabled={busy} title="Remove this line" onClick={() => onRemove(i)}>Remove</BillButton>
            )}
          </div>
        );
      })}
      {hasExtra && (
        <div data-invoice-sums style={{ fontSize: 12, marginTop: 6, color: "var(--muted-foreground)" }}>
          Subtotal {billMoney(inv.subtotalCents, inv.currency)}{inv.taxCents ? " · Tax " + billMoney(inv.taxCents, inv.currency) : ""} · Total {billMoney(inv.totalCents, inv.currency)}
        </div>
      )}
    </div>
  );
}

function PaymentRows({ inv, busy, onReverse }) {
  const [rev, setRev] = React.useState({ id: 0, reason: "" });
  const pays = inv.payments || [];
  if (pays.length === 0) return null;
  const KIND = { payment: "Payment", refund: "Refund", credit_note: "Credit note" };
  return (
    <div data-invoice-payments style={{ display: "grid", gap: 6, marginTop: 6, minWidth: 0 }}>
      {pays.map((p) => (
        <div key={p.id} data-payment={p.id} data-payment-reversed={p.reversed ? "true" : "false"}
          style={{ fontSize: 12.5, borderLeft: "3px solid var(--border)", paddingLeft: 8, minWidth: 0, opacity: p.reversed ? 0.7 : 1 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span style={{ fontWeight: 700, textDecoration: p.reversed ? "line-through" : "none" }}>
              {KIND[p.kind] || p.kind} {billMoney(p.amountCents, p.currency)}
            </span>
            <span style={{ color: "var(--muted-foreground)", overflowWrap: "anywhere" }}>
              {p.receivedOn}{p.reference ? " · " + p.reference : ""}{p.source === "stripe" ? " · recorded by Stripe" : ""}{p.note ? " · " + p.note : ""}
            </span>
            {!p.reversed && onReverse && p.source !== "stripe" && (
              <BillButton icon="undo-2" dataAttr="data-payment-reverse" disabled={busy}
                onClick={() => setRev({ id: rev.id === p.id ? 0 : p.id, reason: "" })}>{rev.id === p.id ? "Keep it" : "Reverse"}</BillButton>
            )}
          </div>
          {p.reversed && <div style={{ color: "var(--muted-foreground)" }}>Reversed{p.reversalReason ? " — " + p.reversalReason : ""}</div>}
          {rev.id === p.id && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8, alignItems: "end", marginTop: 6 }}>
              <BillField label="Why is it being reversed?" hint="Recorded in the hospital's audit trail.">
                <input data-payment-reverse-reason style={BILL_INPUT} value={rev.reason} onChange={(e) => setRev({ id: rev.id, reason: e.target.value })} placeholder="Recorded against the wrong invoice" />
              </BillField>
              <BillButton danger icon="undo-2" dataAttr="data-payment-reverse-confirm" disabled={busy || rev.reason.trim().length < 3}
                onClick={() => {
                  if (!window.confirm("Reverse the " + billMoney(p.amountCents, p.currency) + " " + (KIND[p.kind] || "").toLowerCase() + " on " + inv.number + "? It stays on record as reversed" + (p.kind === "payment" ? ", and the invoice is owed again." : "."))) return;
                  Promise.resolve(onReverse(p.id, rev.reason.trim())).then((ok) => { if (ok) setRev({ id: 0, reason: "" }); });
                }}>Reverse it</BillButton>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function InvoiceActions({ inv, orgName, onIssue, onVoid, onPaid, onReverse, onRefund, onStripe, onCsv, onPrint, onAdjust, stripeOn, busy }) {
  const [reason, setReason] = React.useState("");
  const balance = inv.balanceCents != null ? inv.balanceCents : inv.totalCents - (inv.paidCents || 0);
  const [pay, setPay] = React.useState(() => ({ on: billToday(), amount: centsToDollars(balance), reference: "" }));
  const [ref, setRef] = React.useState({ kind: "refund", amount: "", reason: "", reference: "" });
  const [adj, setAdj] = React.useState({ description: "", amount: "" });
  const adjCents = dollarsToCents(adj.amount, true);
  const adjOk = adj.description.trim().length >= 3 && adjCents !== null && adjCents !== 0;
  const payCents = dollarsToCents(pay.amount);
  const payOk = BILL_DAY.test(pay.on) && pay.reference.trim().length > 0 && payCents !== null && payCents > 0 && payCents <= balance;
  const refundable = (inv.paidCents || 0) - (inv.refundedCents || 0);
  const refCents = dollarsToCents(ref.amount);
  const refOk = refCents !== null && refCents > 0 && refCents <= refundable && ref.reason.trim().length >= 3;
  const money = (c) => billMoney(c, inv.currency);
  const who = orgName || "this hospital";
  return (
    <div style={{ display: "grid", gap: 8, marginTop: 8, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {inv.status === "draft" && (
          <BillButton primary icon="send" dataAttr="data-invoice-issue" disabled={busy}
            onClick={() => {
              if (!window.confirm("Issue " + inv.number + " to " + who + " for " + money(inv.totalCents) + "? Its due date is set from the contract's net terms, the hospital can then download it, and it can no longer be edited.")) return;
              onIssue();
            }}>Issue</BillButton>
        )}
        {/* Stripe is the COLLECTION rail, so this only appears for an invoice
            that has been issued, when Stripe is configured and this hospital's
            billing.stripe is on, and only until it has been sent once. */}
        {inv.status === "issued" && stripeOn && !inv.stripeInvoiceId && (
          <BillButton icon="credit-card" dataAttr="data-invoice-stripe" disabled={busy} onClick={onStripe}>Send to Stripe</BillButton>
        )}
        {inv.stripeInvoiceId && (
          <span data-invoice-stripe-id style={{ fontSize: 12, color: "var(--muted-foreground)", alignSelf: "center", overflowWrap: "anywhere" }}>
            Stripe {inv.stripeInvoiceId}
          </span>
        )}
        {onCsv && <BillButton icon="download" dataAttr="data-dev-invoice-csv" onClick={onCsv}>CSV</BillButton>}
        {onPrint && <BillButton icon="printer" dataAttr="data-dev-invoice-print" title="Opens the printable invoice — use your browser's Print to save it as a PDF" onClick={onPrint}>Print / PDF</BillButton>}
      </div>
      <PaymentRows inv={inv} busy={busy} onReverse={onReverse} />
      {inv.status === "draft" && onAdjust && (
        <div data-adjust-form style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, alignItems: "end" }}>
          <BillField label="Credit or extra charge — description">
            <input data-adjust-description style={BILL_INPUT} value={adj.description} onChange={(e) => setAdj({ description: e.target.value, amount: adj.amount })} placeholder="Goodwill credit" />
          </BillField>
          <BillField label="Amount" hint="A minus sign makes it a credit: -50.00">
            <input data-adjust-amount style={BILL_INPUT} inputMode="decimal" value={adj.amount} onChange={(e) => setAdj({ description: adj.description, amount: e.target.value })} placeholder="-50.00" />
          </BillField>
          <BillButton icon="plus" dataAttr="data-adjust-add" disabled={busy || !adjOk}
            onClick={() => Promise.resolve(onAdjust(adj.description.trim(), adjCents)).then((ok) => { if (ok) setAdj({ description: "", amount: "" }); })}>Add line</BillButton>
        </div>
      )}
      {inv.status === "issued" && balance > 0 && (
        <div data-payment-form style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 10, display: "grid", gap: 10, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>Record a payment received</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, alignItems: "end" }}>
            <BillField label="Date received">
              <input data-invoice-paid-on type="date" style={BILL_INPUT} value={pay.on} onChange={(e) => setPay(Object.assign({}, pay, { on: e.target.value }))} />
            </BillField>
            <BillField label="Amount received" hint={"Still owed: " + money(balance) + ". Less is recorded as a partial payment."}>
              <input data-invoice-paid-amount style={BILL_INPUT} inputMode="decimal" value={pay.amount} onChange={(e) => setPay(Object.assign({}, pay, { amount: e.target.value }))} />
            </BillField>
            <BillField label="Payment reference (cheque / ACH / wire)" hint="Required. Recorded with your name and the time.">
              <input data-invoice-ref style={BILL_INPUT} value={pay.reference} onChange={(e) => setPay(Object.assign({}, pay, { reference: e.target.value }))} />
            </BillField>
          </div>
          {pay.amount.trim() !== "" && payCents !== null && payCents > balance && <BillNote tone="warn" icon="triangle-alert">That is more than the {money(balance)} still owed.</BillNote>}
          <div>
            <BillButton primary icon="circle-check-big" dataAttr="data-invoice-paid" disabled={busy || !payOk}
              title={!pay.reference.trim() ? "Enter the payment reference first" : undefined}
              onClick={() => {
                const full = payCents === balance;
                if (!window.confirm("Record " + money(payCents) + " received from " + who + " on " + pay.on + " for " + inv.number + " (reference " + pay.reference.trim() + ")? " +
                  (full ? "This pays it in full." : "It stays open with " + money(balance - payCents) + " still owed."))) return;
                Promise.resolve(onPaid({ amountCents: payCents, receivedOn: pay.on, reference: pay.reference.trim() })).then((ok) => {
                  if (ok) setPay({ on: billToday(), amount: centsToDollars(Math.max(0, balance - payCents)), reference: "" });
                });
              }}>Record payment</BillButton>
          </div>
        </div>
      )}
      {refundable > 0 && onRefund && (
        <div data-refund-form style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 10, display: "grid", gap: 10, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>Record a refund or credit note</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, alignItems: "end" }}>
            <BillField label="What">
              <select data-refund-kind style={Object.assign({}, BILL_INPUT, { appearance: "auto" })} value={ref.kind} onChange={(e) => setRef(Object.assign({}, ref, { kind: e.target.value }))}>
                <option value="refund">Refund (money paid back)</option>
                <option value="credit_note">Credit note</option>
              </select>
            </BillField>
            <BillField label="Amount" hint={"At most " + money(refundable) + "."}>
              <input data-refund-amount style={BILL_INPUT} inputMode="decimal" value={ref.amount} onChange={(e) => setRef(Object.assign({}, ref, { amount: e.target.value }))} />
            </BillField>
            <BillField label="Reason">
              <input data-refund-reason style={BILL_INPUT} value={ref.reason} onChange={(e) => setRef(Object.assign({}, ref, { reason: e.target.value }))} placeholder="Outage credit under the service agreement" />
            </BillField>
            <BillField label="Reference (optional)">
              <input data-refund-reference style={BILL_INPUT} value={ref.reference} onChange={(e) => setRef(Object.assign({}, ref, { reference: e.target.value }))} />
            </BillField>
          </div>
          <div>
            <BillButton icon="receipt" dataAttr="data-refund-record" disabled={busy || !refOk}
              onClick={() => {
                if (!window.confirm("Record a " + (ref.kind === "refund" ? "refund" : "credit note") + " of " + money(refCents) + " to " + who + " against " + inv.number + "?")) return;
                Promise.resolve(onRefund({ kind: ref.kind, amountCents: refCents, reason: ref.reason.trim(), reference: ref.reference.trim() || null })).then((ok) => {
                  if (ok) setRef({ kind: "refund", amount: "", reason: "", reference: "" });
                });
              }}>Record</BillButton>
          </div>
        </div>
      )}
      {(inv.status === "draft" || (inv.status === "issued" && !(inv.paidCents > 0))) && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10, alignItems: "end" }}>
          <BillField label="Void reason">
            <input data-invoice-void-reason style={BILL_INPUT} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why this invoice is void" />
          </BillField>
          <BillButton danger icon="ban" dataAttr="data-invoice-void" disabled={busy || reason.trim().length < 3}
            title={reason.trim().length < 3 ? "Give a reason first" : undefined}
            onClick={() => {
              if (!window.confirm("Void " + inv.number + " (" + money(inv.totalCents) + ", " + who + ")? Its number is kept and never reused." + (inv.stripeInvoiceId ? " It is voided in Stripe as well, so it can no longer be paid there." : ""))) return;
              onVoid(reason.trim());
            }}>Void</BillButton>
        </div>
      )}
    </div>
  );
}

function TenantRow({ row, plans, invoices, actions, busy, stripeOn, featureResult }) {
  const [open, setOpen] = React.useState(false);
  // The current calendar month, pre-filled; the server charges only the days
  // inside the contract's own dates.
  const [gen, setGen] = React.useState(() => {
    const t = billToday();
    const end = new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)), 0)).toISOString().slice(0, 10);
    return { periodStart: t.slice(0, 8) + "01", periodEnd: end };
  });
  const ent = row.view || {};
  return (
    <div data-tenant={row.orgCode} data-tenant-status={ent.status || "unbilled"}
      style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 12, background: "var(--card)", minWidth: 0 }}>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
        <div style={{ flex: "1 1 200px", minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 14, fontWeight: 700, overflowWrap: "anywhere" }}>{row.orgName}</span>
            <span style={{ fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)" }}>{row.orgCode}</span>
            <BillBadge status={row.contract ? (ent.status || "active") : "unbilled"} />
            {row.suspended && (
              <span data-tenant-suspended style={{ fontSize: 12, fontWeight: 700, padding: "2px 9px", borderRadius: "var(--radius-full)", background: "var(--status-rejected-bg)", color: "var(--status-rejected-fg)" }}>
                Suspended — not accruing
              </span>
            )}
          </div>
          <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", marginTop: 3 }}>
            <span data-tenant-seats>{(row.seats && row.seats.live && row.seats.live.total) || 0}</span>
            {row.contract ? " billed · " + row.contract.committedSeats + " committed" : " billed accounts · unlimited and unbilled"}
            {row.seats && row.seats.neverSignedIn > 0 ? " · " + row.seats.neverSignedIn + " never signed in (not billed)" : ""}
            {row.overageSeats > 0 ? " · " + row.overageSeats + " over" : ""}
            {row.seats && row.seats.snapshot ? " · snapshot " + row.seats.snapshot.snapshotDate : " · no snapshot yet"}
          </div>
        </div>
        <div style={{ flex: "none", textAlign: "right" }}>
          <div data-tenant-monthly style={{ fontSize: 15, fontWeight: 700 }}>{row.monthlyCents == null ? "—" : billMoney(row.monthlyCents, row.plan && row.plan.currency)}</div>
          <div style={{ fontSize: 11.5, color: "var(--muted-foreground)" }}>{row.contract ? "a month at today's accounts · " + row.contract.term + " term" : "not billed"}</div>
        </div>
        <BillButton icon={open ? "chevron-up" : "pencil"} dataAttr="data-tenant-open" onClick={() => setOpen(!open)}>
          {open ? "Close" : row.contract ? "Contract" : "Set up"}
        </BillButton>
      </div>
      {ent.warning && <div style={{ marginTop: 10 }}><BillNote tone="warn" icon="triangle-alert">{ent.warning}</BillNote></div>}
      {open && (
        <>
          <ContractForm key={row.contract ? row.contract.id + ":" + row.contract.planId + ":" + (row.contract.updatedAt || "") : "none"} row={row} plans={plans} busy={busy} featureResult={featureResult}
            onSave={(body) => actions.saveContract(row.orgId, body)}
            onClear={() => actions.clearContract(row.orgId)}
            onApplyFeatures={() => actions.applyPlanFeatures(row.orgId)} />
          <div style={{ borderTop: "1px solid var(--border)", marginTop: 12, paddingTop: 12, display: "grid", gap: 10, minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 700 }}>Invoices</div>
            {!row.contract && <BillNote tone="plain" icon="info">Put this hospital on a contract before generating an invoice.</BillNote>}
            {row.contract && (
              <BillNote tone="plain" icon="calendar-range" attr="data-gen-contract-days">
                Only days under the contract are charged: {row.contract.endDate ? "from " + row.contract.startDate + " to " + row.contract.endDate : "from " + row.contract.startDate + " on"}.
                A period reaching outside it is shortened to it. The server also drafts each month's invoice for you on the 1st — you review and issue it.
              </BillNote>
            )}
            {row.contract && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, alignItems: "end" }}>
                <BillField label="Period start"><input data-gen-start type="date" style={BILL_INPUT} value={gen.periodStart} onChange={(e) => setGen({ periodStart: e.target.value, periodEnd: gen.periodEnd })} /></BillField>
                <BillField label="Period end"><input data-gen-end type="date" style={BILL_INPUT} value={gen.periodEnd} onChange={(e) => setGen({ periodStart: gen.periodStart, periodEnd: e.target.value })} /></BillField>
                <BillButton primary icon="file-plus" dataAttr="data-gen-invoice" disabled={busy || !BILL_DAY.test(gen.periodStart) || !BILL_DAY.test(gen.periodEnd)}
                  onClick={() => actions.generateInvoice(row.orgId, gen.periodStart.trim(), gen.periodEnd.trim())}>Generate draft</BillButton>
              </div>
            )}
            {(invoices || []).map((inv) => (
              <div key={inv.id} data-dev-invoice={inv.number} data-dev-invoice-status={inv.status} style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, minWidth: 0 }}>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <span style={{ fontSize: 13.5, fontWeight: 700 }}>{inv.number}</span>
                  <BillBadge status={inv.status} map={INV_STATUS} />
                  <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>{inv.periodStart} → {inv.periodEnd}</span>
                  {inv.autoGenerated && inv.status === "draft" && <span data-dev-invoice-auto style={{ fontSize: 12, color: "var(--muted-foreground)" }}>made by the monthly cycle — review, then issue</span>}
                  <span data-dev-invoice-total style={{ marginLeft: "auto", fontSize: 14, fontWeight: 700 }}>{billMoney(inv.totalCents, inv.currency)}</span>
                </div>
                {inv.overdue && (
                  <div data-dev-invoice-overdue style={{ fontSize: 12, fontWeight: 700, color: "var(--status-rejected-fg)", marginTop: 4 }}>
                    Overdue — {inv.daysLate} day{inv.daysLate === 1 ? "" : "s"} past {inv.dueOn}
                  </div>
                )}
                {inv.status === "issued" && inv.paidCents > 0 && (
                  <div data-dev-invoice-partial style={{ fontSize: 12, marginTop: 4 }}>
                    {billMoney(inv.paidCents, inv.currency)} received · <b>{billMoney(inv.balanceCents, inv.currency)} still owed</b>
                  </div>
                )}
                {inv.paidAfterVoid && (
                  <div style={{ marginTop: 6 }}>
                    <BillNote tone="warn" icon="triangle-alert" attr="data-dev-invoice-paid-after-void">
                      Stripe reported a payment for this invoice after it was voided here (event {inv.paidAfterVoid.reference}). The money arrived — refund it in Stripe or issue a replacement invoice.
                    </BillNote>
                  </div>
                )}
                <InvoiceLines inv={inv} busy={busy} onRemove={(i) => actions.removeInvoiceAdjustment(inv.id, i)} />
                {inv.status === "paid" && (
                  <div style={{ fontSize: 12, color: "var(--status-accepted-fg)", marginTop: 4, overflowWrap: "anywhere" }}>
                    Paid — {inv.paidSource === "stripe" ? "Stripe event " + (inv.paidReference || "") : "recorded by the operator" + (inv.paidReference ? " (" + inv.paidReference + ")" : "")}
                  </div>
                )}
                {inv.status === "void" && inv.voidReason && (
                  <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 4, overflowWrap: "anywhere" }}>Void — {inv.voidReason}</div>
                )}
                <InvoiceActions key={inv.id + ":" + inv.status + ":" + (inv.paidCents || 0)} inv={inv} orgName={row.orgName} busy={busy} stripeOn={stripeOn}
                  onIssue={() => actions.issueInvoice(inv.id)}
                  onVoid={(reason) => actions.voidInvoice(inv.id, reason)}
                  onPaid={(body) => actions.markInvoicePaid(inv.id, body)}
                  onReverse={actions.reverseInvoicePayment ? (pid, reason) => actions.reverseInvoicePayment(inv.id, pid, reason) : null}
                  onRefund={actions.recordInvoiceRefund ? (body) => actions.recordInvoiceRefund(inv.id, body) : null}
                  onStripe={() => actions.pushInvoiceToStripe(inv.id)}
                  onCsv={() => actions.downloadDevInvoice(inv.id)}
                  onPrint={() => actions.printDevInvoice(inv.id)}
                  onAdjust={(description, cents) => actions.addInvoiceAdjustment(inv.id, description, cents)} />
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Every hospital's invoices in one list, filtered by hospital and status. */
function AllInvoicesCard({ invoices, tenants, onCsv, onPrint }) {
  const [org, setOrg] = React.useState("");
  const [status, setStatus] = React.useState("");
  const sel = Object.assign({}, BILL_INPUT, { appearance: "auto" });
  const rows = (invoices || []).filter((i) => (!org || String(i.orgId) === org) && (!status || (status === "overdue" ? i.overdue : i.status === status)));
  const sum = (st) => {
    const out = {};
    // Outstanding is what is still OWED (partial payments count); paid is what was received.
    rows.filter((i) => (st === "issued" ? i.status === "issued" : i.status !== "void")).forEach((i) => {
      const cents = st === "issued" ? (i.balanceCents != null ? i.balanceCents : i.totalCents) : (i.paidCents != null ? i.paidCents : (i.status === "paid" ? i.totalCents : 0));
      out[i.currency] = (out[i.currency] || 0) + cents;
    });
    const keys = Object.keys(out).sort();
    return keys.length === 0 ? billMoney(0, "USD") : keys.map((c) => billMoney(out[c], c)).join(" · ");
  };
  return (
    <Card>
      <div data-all-invoices>
        <BillTitle icon="files" title="All invoices" sub="Every hospital's invoices in one list — filter by hospital and status" />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, alignItems: "end" }}>
          <BillField label="Hospital">
            <select data-allinv-org style={sel} value={org} onChange={(e) => setOrg(e.target.value)}>
              <option value="">All hospitals</option>
              {(tenants || []).map((t) => <option key={t.orgId} value={String(t.orgId)}>{t.orgName} ({t.orgCode})</option>)}
            </select>
          </BillField>
          <BillField label="Status">
            <select data-allinv-status style={sel} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Any status</option>
              {["draft", "issued", "paid", "void"].map((s) => <option key={s} value={s}>{INV_STATUS[s].label}</option>)}
              <option value="overdue">Overdue</option>
            </select>
          </BillField>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)" }}>Outstanding (still owed)</div>
            <div data-allinv-outstanding style={{ fontSize: 17, fontWeight: 800, overflowWrap: "anywhere" }}>{sum("issued")}</div>
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)" }}>Received</div>
            <div data-allinv-paid style={{ fontSize: 17, fontWeight: 800, overflowWrap: "anywhere" }}>{sum("paid")}</div>
          </div>
        </div>
        <div data-allinv-count style={{ fontSize: 12.5, color: "var(--muted-foreground)", margin: "10px 0 8px" }}>{rows.length} invoice{rows.length === 1 ? "" : "s"}</div>
        {rows.length === 0
          ? <BillNote tone="plain" icon="inbox" attr="data-allinv-empty">{(invoices || []).length === 0 ? "No invoice has been generated yet." : "No invoice matches these filters."}</BillNote>
          : (
            <div style={{ display: "grid", gap: 8 }}>
              {rows.map((inv) => (
                <div key={inv.id} data-allinv-row={inv.number} data-allinv-row-status={inv.status} data-allinv-row-org={inv.orgCode}
                  style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
                  <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700 }}>{inv.number}</span>
                      <BillBadge status={inv.status} map={INV_STATUS} />
                    </div>
                    <div style={{ fontSize: 12, color: "var(--muted-foreground)", marginTop: 2, overflowWrap: "anywhere" }}>
                      {inv.orgName} ({inv.orgCode}) · {inv.periodStart} to {inv.periodEnd}{inv.dueOn ? " · due " + inv.dueOn : ""}
                    </div>
                    {inv.overdue && <div data-allinv-overdue style={{ fontSize: 12, fontWeight: 700, color: "var(--status-rejected-fg)", marginTop: 2 }}>Overdue {inv.daysLate} day{inv.daysLate === 1 ? "" : "s"}</div>}
                  </div>
                  <div style={{ fontSize: 15, fontWeight: 700, flex: "none" }}>{billMoney(inv.totalCents, inv.currency)}</div>
                  <BillButton icon="download" dataAttr="data-allinv-csv" onClick={() => onCsv(inv.id)}>CSV</BillButton>
                  <BillButton icon="printer" dataAttr="data-allinv-print" onClick={() => onPrint(inv.id)}>Print / PDF</BillButton>
                </div>
              ))}
            </div>
          )}
      </div>
    </Card>
  );
}

// Order requests from the public website (/home). The site cannot take
// payment: each request becomes an organization and a contract here.
// Business contacts only.
const PURCHASE_STATUS = {
  new: { label: "New", tone: "var(--status-pending)" },
  contacted: { label: "Contacted", tone: "var(--primary)" },
  converted: { label: "Converted", tone: "var(--status-accepted)" },
  declined: { label: "Declined", tone: "var(--muted-foreground)" },
};
const CONVERT_TIMEZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "America/Toronto", "America/Vancouver", "Europe/London", "UTC"];
function codeFromOrgName(name) {
  const words = String(name || "").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  const initials = words.map((w) => w.charAt(0)).join("");
  return (initials.length >= 2 ? initials : (words[0] || "")).slice(0, 8);
}

/** Everything the request did not say is asked for here; the server validates all of it. */
function ConvertRequestForm({ request, plans, busy, onSubmit, onCancel }) {
  const offered = plans.filter((p) => !p.archived);
  const asked = offered.find((p) => p.code === request.planCode);
  const pilot = request.term === "pilot" || request.planCode === "pilot";
  const [f, setF] = React.useState(() => ({
    name: request.organizationName || "",
    code: codeFromOrgName(request.organizationName),
    timezone: "America/New_York",
    planId: asked ? String(asked.id) : "",
    committedSeats: String(request.seats || 1),
    term: pilot ? "monthly" : "annual",
    status: pilot ? "trial" : "active",
    startDate: new Date().toISOString().slice(0, 10),
    endDate: "",
    billingContactName: request.contactName || "",
    billingContactEmail: request.email || "",
    directorName: "",
    directorUsername: "",
    applyFeatures: true,
  }));
  const up = (k) => (e) => setF(Object.assign({}, f, { [k]: e.target.value }));
  const sel = Object.assign({}, BILL_INPUT, { appearance: "auto" });
  const codeOk = /^[A-Za-z0-9]{2,8}$/.test(f.code.trim());
  const seatsOk = /^\d+$/.test(f.committedSeats.trim());
  const dayOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const directorOk = (!f.directorName.trim() && !f.directorUsername.trim()) || (!!f.directorName.trim() && f.directorUsername.trim().length >= 3);
  const missing = [];
  if (!f.name.trim()) missing.push("the hospital's name");
  if (!codeOk) missing.push("a sign-in code of 2–8 letters or digits");
  if (!f.planId) missing.push("a plan");
  if (!seatsOk) missing.push("the number of accounts");
  if (!dayOk(f.startDate.trim())) missing.push("a start date");
  if (f.endDate.trim() && !dayOk(f.endDate.trim())) missing.push("a valid end date");
  if (!directorOk) missing.push("both the first director's name and username (or neither)");
  return (
    <div data-convert-form={request.id} style={{ borderTop: "1px solid var(--border)", paddingTop: 11, display: "grid", gap: 12, minWidth: 0 }}>
      <div style={{ fontSize: 13.5, fontWeight: 700 }}>Create organization from this request</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
        <BillField label="Hospital name"><input data-convert-name style={BILL_INPUT} value={f.name} onChange={up("name")} /></BillField>
        <BillField label="Sign-in code" hint="2–8 letters or digits. Staff type it when they sign in.">
          <input data-convert-code style={BILL_INPUT} value={f.code} onChange={(e) => setF(Object.assign({}, f, { code: e.target.value.toUpperCase() }))} />
        </BillField>
        <BillField label="Time zone">
          <select data-convert-tz style={sel} value={f.timezone} onChange={up("timezone")}>
            {CONVERT_TIMEZONES.map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
        </BillField>
        <BillField label="Plan" hint={asked ? "The plan they asked for." : "The request " + (request.planCode ? "asked for \"" + request.planCode + "\", which is not a plan you can assign" : "did not name a plan") + " — choose one."}>
          <select data-convert-plan style={sel} value={f.planId} onChange={up("planId")}>
            <option value="">Choose a plan…</option>
            {offered.map((p) => <option key={p.id} value={String(p.id)}>{p.name} · {billMoney(p.perSeatPriceCents, p.currency)}/account/month</option>)}
          </select>
        </BillField>
        <BillField label="Committed accounts"><input data-convert-seats style={BILL_INPUT} inputMode="numeric" value={f.committedSeats} onChange={up("committedSeats")} /></BillField>
        <BillField label="Term" hint={"They asked for: " + (request.term === "multi_year" ? "multi-year" : request.term) + "."}>
          <select data-convert-term style={sel} value={f.term} onChange={up("term")}>
            <option value="monthly">monthly</option><option value="annual">annual</option>
          </select>
        </BillField>
        <BillField label="Status">
          <select data-convert-status style={sel} value={f.status} onChange={up("status")}>
            <option value="trial">trial</option><option value="active">active</option>
          </select>
        </BillField>
        <BillField label="Start (YYYY-MM-DD)"><input data-convert-start style={BILL_INPUT} value={f.startDate} onChange={up("startDate")} /></BillField>
        <BillField label="End (blank = open-ended)"><input data-convert-end style={BILL_INPUT} value={f.endDate} onChange={up("endDate")} /></BillField>
        <BillField label="Billing contact"><input data-convert-contact style={BILL_INPUT} value={f.billingContactName} onChange={up("billingContactName")} /></BillField>
        <BillField label="Billing email"><input data-convert-email type="email" style={BILL_INPUT} value={f.billingContactEmail} onChange={up("billingContactEmail")} /></BillField>
        <BillField label="First director — name" hint="Optional. Creates the hospital's first sign-in; its one-time password is shown to you once.">
          <input data-convert-director-name style={BILL_INPUT} value={f.directorName} onChange={up("directorName")} />
        </BillField>
        <BillField label="First director — username">
          <input data-convert-director-username style={BILL_INPUT} autoCapitalize="none" value={f.directorUsername} onChange={up("directorUsername")} />
        </BillField>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <BillButton icon={f.applyFeatures ? "square-check-big" : "square"} dataAttr="data-convert-features"
          onClick={() => setF(Object.assign({}, f, { applyFeatures: !f.applyFeatures }))}>
          {f.applyFeatures ? "Turn on the plan's features: yes" : "Turn on the plan's features: no"}
        </BillButton>
      </div>
      {offered.length === 0 && <BillNote tone="warn" icon="triangle-alert">No plan exists yet. Create one under Plans first — a contract needs a plan.</BillNote>}
      {missing.length > 0 && <BillNote tone="plain" icon="info" attr="data-convert-missing">Still needed: {missing.join("; ")}.</BillNote>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <BillButton primary icon="building-2" dataAttr="data-convert-submit" disabled={busy || missing.length > 0}
          onClick={() => onSubmit({
            name: f.name.trim(), code: f.code.trim().toUpperCase(), timezone: f.timezone,
            directorName: f.directorName.trim(), directorUsername: f.directorUsername.trim(),
            applyFeatures: f.applyFeatures,
            contract: {
              planId: Number(f.planId), term: f.term, status: f.status,
              startDate: f.startDate.trim(), endDate: f.endDate.trim() || null,
              committedSeats: Number(f.committedSeats),
              billingContactName: f.billingContactName.trim() || null,
              billingContactEmail: f.billingContactEmail.trim() || null,
            },
          })}>{busy ? "Working…" : "Create organization and contract"}</BillButton>
        <BillButton icon="x" dataAttr="data-convert-cancel" disabled={busy} onClick={onCancel}>Cancel</BillButton>
      </div>
    </div>
  );
}

function PurchaseRequestRow({ r, plans, busy, onStatus, onConvert, conversion }) {
  const [open, setOpen] = React.useState(false);
  // The first director's one-time password: held here, shown once, never stored.
  const [secret, setSecret] = React.useState(null);
  const st = PURCHASE_STATUS[r.status] || PURCHASE_STATUS.new;
  const showOrg = (code) => {
    const el = document.querySelector('[data-tenant="' + code + '"]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "center" });
  };
  return (
    <div data-purchase-request={r.id} style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, display: "grid", gap: 8, minWidth: 0 }}>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "baseline", minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 700, overflowWrap: "anywhere", flex: "1 1 200px", minWidth: 0 }}>
          {r.organizationName} <span style={{ fontWeight: 500, color: "var(--muted-foreground)" }}>· DT-{String(r.id).padStart(5, "0")}</span>
        </div>
        <span data-purchase-status={r.status} style={{ fontSize: 12, fontWeight: 700, color: st.tone }}>{st.label}</span>
      </div>
      <div style={{ fontSize: 12.5, color: "var(--muted-foreground)", overflowWrap: "anywhere" }}>
        {r.contactName}{r.contactTitle ? ", " + r.contactTitle : ""} · <a href={"mailto:" + r.email} style={{ color: "var(--primary-ink)" }}>{r.email}</a>{r.phone ? " · " + r.phone : ""}
      </div>
      <div style={{ fontSize: 12.5 }}>
        {r.seats} account{r.seats === 1 ? "" : "s"} · {r.planCode || "quote"} · {r.term === "multi_year" ? "multi-year" : r.term} · {new Date(r.createdAt).toLocaleString()}
      </div>
      {r.message && <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--foreground)" }}>{r.message}</div>}
      {r.convertedOrg && (
        <div data-purchase-org={r.convertedOrg.code} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: 12.5 }}>
          <Icon name="building-2" size={14} />
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>Organization created from this request: <b>{r.convertedOrg.name}</b> ({r.convertedOrg.code})</span>
          <BillButton icon="arrow-up" dataAttr="data-purchase-org-show" onClick={() => showOrg(r.convertedOrg.code)}>Show under Hospitals</BillButton>
        </div>
      )}
      {!r.convertedOrg && r.convertedOrgId && (
        <div data-purchase-org-gone style={{ fontSize: 12.5, color: "var(--muted-foreground)" }}>The organization created from this request has since been deleted.</div>
      )}
      {conversion && (
        <BillNote tone={conversion.contract ? "plain" : "warn"} icon="list-checks" attr="data-convert-result">
          Organization {conversion.orgCode} created.{" "}
          {conversion.contract ? "Contract saved." : "The contract was NOT saved: " + conversion.contractError + " Set it up under Hospitals."}
          {conversion.features ? " Features: " + (conversion.features.enabled || []).length + " switched on, " + (conversion.features.alreadyOn || []).length + " already on" + ((conversion.features.skipped || []).length ? ", not switched on: " + conversion.features.skipped.map((s) => s.label).join(", ") : "") + "." : ""}
          {conversion.director ? " First director: " + conversion.director.username + "." : ""}
        </BillNote>
      )}
      {secret && (
        <BillNote tone="info" icon="key-round" attr="data-convert-password">
          One-time password for {secret.username}: <b style={{ fontFamily: "var(--font-mono, monospace)" }}>{secret.temporaryPassword}</b>. It is shown only now and is not stored — pass it on securely.
        </BillNote>
      )}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {!r.convertedOrgId && r.status !== "declined" && (
          <BillButton primary={!open} icon={open ? "chevron-up" : "building-2"} dataAttr="data-purchase-convert" disabled={busy} onClick={() => setOpen(!open)}>
            {open ? "Close" : "Create organization from this request"}
          </BillButton>
        )}
        {["contacted", "converted", "declined"].filter((s) => s !== r.status).map((s) => (
          <BillButton key={s} dataAttr={"data-purchase-set-" + s} disabled={busy} onClick={() => onStatus && onStatus(r.id, s)}>
            Mark {PURCHASE_STATUS[s].label.toLowerCase()}
          </BillButton>
        ))}
      </div>
      {open && !r.convertedOrgId && (
        <ConvertRequestForm request={r} plans={plans} busy={busy} onCancel={() => setOpen(false)}
          onSubmit={(form) => Promise.resolve(onConvert(r.id, form)).then((out) => {
            if (!out) return;
            setOpen(false);
            if (out.director && out.director.temporaryPassword) setSecret(out.director);
          })} />
      )}
    </div>
  );
}

function PurchaseRequestsCard({ rows, plans, busy, onStatus, onConvert, conversions }) {
  const fresh = rows.filter((r) => r.status === "new").length;
  return (
    <Card>
      <div data-purchase-requests>
        <BillTitle icon="shopping-cart" title="Website order requests"
          sub={rows.length ? (fresh + " new · " + rows.length + " total — from the Purchase form at /home") : "Requests from the Purchase form on /home appear here."} />
        {rows.length === 0
          ? <BillNote tone="plain" icon="inbox" attr="data-no-purchase-requests">No order requests yet. DocTurn sends no email for them — check this list.</BillNote>
          : (
            <div style={{ display: "grid", gap: 8 }}>
              {rows.map((r) => (
                <PurchaseRequestRow key={r.id} r={r} plans={plans} busy={busy} onStatus={onStatus} onConvert={onConvert}
                  conversion={(conversions || {})[r.id]} />
              ))}
            </div>
          )}
      </div>
    </Card>
  );
}

/** Issued invoices past their due date, oldest first, with the total owed. */
function OverdueCard({ invoices }) {
  const rows = (invoices || []).filter((i) => i.overdue).sort((a, b) => (b.daysLate || 0) - (a.daysLate || 0));
  const totals = {};
  rows.forEach((i) => { totals[i.currency] = (totals[i.currency] || 0) + (i.balanceCents != null ? i.balanceCents : i.totalCents); });
  const keys = Object.keys(totals).sort();
  return (
    <Card>
      <div data-overdue-card>
        <BillTitle icon="alarm-clock" title="Overdue" sub="Issued invoices past their due date (the contract's net terms). Checked by the server every hour." />
        <div data-overdue-total style={{ fontSize: 17, fontWeight: 800, marginBottom: 8 }}>
          {rows.length === 0 ? "Nothing overdue" : rows.length + " invoice" + (rows.length === 1 ? "" : "s") + " · " + keys.map((c) => billMoney(totals[c], c)).join(" · ") + " owed"}
        </div>
        {rows.length > 0 && (
          <div style={{ display: "grid", gap: 6 }}>
            {rows.map((i) => (
              <div key={i.id} data-overdue-row={i.number} style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 13, borderBottom: "1px solid var(--border)", paddingBottom: 6, minWidth: 0 }}>
                <span style={{ fontWeight: 700 }}>{i.number}</span>
                <span style={{ flex: "1 1 160px", minWidth: 0, overflowWrap: "anywhere" }}>{i.orgName}</span>
                <span style={{ color: "var(--status-rejected-fg)", fontWeight: 700 }}>{i.daysLate} day{i.daysLate === 1 ? "" : "s"} late</span>
                <span style={{ fontWeight: 700 }}>{billMoney(i.balanceCents != null ? i.balanceCents : i.totalCents, i.currency)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}

/** Things only the owner can decide — money Stripe received for an invoice voided here. */
function AttentionCard({ rows }) {
  if (!rows || rows.length === 0) return null;
  return (
    <Card>
      <div data-billing-attention>
        <BillTitle icon="triangle-alert" title="Needs your attention" sub="Stripe reported a payment for an invoice you had voided. The money arrived — decide whether to refund it or issue a replacement." />
        <div style={{ display: "grid", gap: 6 }}>
          {rows.map((i) => (
            <div key={i.id} data-attention-row={i.number} style={{ fontSize: 13, overflowWrap: "anywhere" }}>
              <b>{i.number}</b> · {i.orgName} · {billMoney(i.totalCents, i.currency)} · Stripe event {i.paidAfterVoid && i.paidAfterVoid.reference}
            </div>
          ))}
        </div>
      </div>
    </Card>
  );
}

/** Month-end CSV for the accountant: invoices issued and money moved in a period. */
function ExportCard({ onExport, busy }) {
  const [p, setP] = React.useState(() => {
    const t = new Date();
    const first = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 0)).toISOString().slice(0, 10);
    return { from: first, to: last };
  });
  const ok = BILL_DAY.test(p.from) && BILL_DAY.test(p.to) && p.to >= p.from;
  return (
    <Card>
      <div data-billing-export>
        <BillTitle icon="file-spreadsheet" title="Month-end export" sub="One spreadsheet for your accountant: every invoice issued in the period, and every payment, refund and credit note dated in it — including invoices of hospitals since deleted." />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, alignItems: "end" }}>
          <BillField label="From"><input data-export-from type="date" style={BILL_INPUT} value={p.from} onChange={(e) => setP({ from: e.target.value, to: p.to })} /></BillField>
          <BillField label="To"><input data-export-to type="date" style={BILL_INPUT} value={p.to} onChange={(e) => setP({ from: p.from, to: e.target.value })} /></BillField>
          <BillButton icon="download" dataAttr="data-export-download" disabled={busy || !ok} onClick={() => onExport && onExport(p.from, p.to)}>Download CSV</BillButton>
        </div>
      </div>
    </Card>
  );
}

/** The owner's own details, printed on every invoice. Empty fields are left off. */
function BusinessCard({ business, onSave, busy }) {
  const blank = { businessName: "", address: "", taxId: "", paymentInstructions: "", billingEmail: "" };
  const from = (b) => Object.keys(blank).reduce((o, k) => { o[k] = (b && b[k]) || ""; return o; }, {});
  const [f, setF] = React.useState(() => from(business));
  React.useEffect(() => { setF(from(business)); }, [business && JSON.stringify(business)]);
  const up = (k) => (e) => setF(Object.assign({}, f, { [k]: e.target.value }));
  const dirty = JSON.stringify(f) !== JSON.stringify(from(business));
  const area = Object.assign({}, BILL_INPUT, { minHeight: 88, padding: "8px 11px", resize: "vertical" });
  return (
    <Card>
      <div data-billing-business>
        <BillTitle icon="landmark" title="Your business details" sub="Printed on every invoice so a hospital's accounts-payable office knows who is billing and how to pay. Anything left empty is simply not printed." />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          <BillField label="Business name"><input data-business-name style={BILL_INPUT} value={f.businessName} onChange={up("businessName")} /></BillField>
          <BillField label="Tax ID (EIN)"><input data-business-taxid style={BILL_INPUT} value={f.taxId} onChange={up("taxId")} /></BillField>
          <BillField label="Billing email"><input data-business-email type="email" style={BILL_INPUT} value={f.billingEmail} onChange={up("billingEmail")} /></BillField>
          <BillField label="Address"><textarea data-business-address style={area} value={f.address} onChange={up("address")} /></BillField>
          <BillField label="How to pay" hint="Bank / ACH details, where to send a cheque, or a payment link."><textarea data-business-instructions style={area} value={f.paymentInstructions} onChange={up("paymentInstructions")} /></BillField>
        </div>
        <div style={{ marginTop: 12 }}>
          <BillButton primary icon="save" dataAttr="data-business-save" disabled={busy || !dirty}
            onClick={() => onSave && onSave(Object.keys(f).reduce((o, k) => { o[k] = f[k].trim() || null; return o; }, {}))}>Save business details</BillButton>
        </div>
      </div>
    </Card>
  );
}

function DevBilling() {
  const st = useStore();
  const a = useActions();
  const d = st.devBilling;
  React.useEffect(() => { if (a.loadDevBilling) a.loadDevBilling(); }, []);
  if (!d) {
    return (
      <Card>
        <BillTitle icon="receipt" title="Billing" sub="Reading every tenant's contract from the server…" />
      </Card>
    );
  }
  if (d.error) {
    return (
      <Card>
        <div data-dev-billing-error>
          <BillTitle icon="receipt" title="Billing" sub="The billing data could not be read from the server." />
          <BillButton icon="refresh-cw" onClick={() => a.loadDevBilling && a.loadDevBilling()}>Try again</BillButton>
        </div>
      </Card>
    );
  }
  const plans = d.plans || [];
  const byOrg = {};
  (d.invoices || []).forEach((i) => { (byOrg[i.orgId] = byOrg[i.orgId] || []).push(i); });
  const overdue = (d.tenants || []).filter((t) => t.view && (t.view.status === "past_due" || t.view.status === "expired"));
  // Money is summed PER CURRENCY. A contract's currency is fixed per contract,
  // so one number across currencies would be meaningless.
  const byCurrency = (rows, pick) => {
    const out = {};
    (rows || []).forEach(function (r) { const c = pick(r); if (c) out[c.cur] = (out[c.cur] || 0) + c.cents; });
    return out;
  };
  const unpaidByCurrency = byCurrency((d.invoices || []).filter((i) => i.status === "issued"), (i) => ({ cur: i.currency, cents: i.balanceCents != null ? i.balanceCents : i.totalCents }));
  const overdueByCurrency = byCurrency((d.invoices || []).filter((i) => i.overdue), (i) => ({ cur: i.currency, cents: i.balanceCents != null ? i.balanceCents : i.totalCents }));
  const estimate = (d.totals && (d.totals.estimatedMonthlyByCurrency || d.totals.committedByCurrency)) || {};
  const moneyLines = (map) => {
    const keys = Object.keys(map).sort();
    return keys.length === 0 ? "—" : keys.map((c) => billMoney(map[c], c)).join(" · ");
  };
  return (
    <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
      <Card>
        <BillTitle icon="receipt" title="Billing" sub="Every hospital, its accounts and its contract — from the server" />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(135px, 1fr))", gap: 10 }}>
          {[
            ["Tenants", String((d.totals && d.totals.tenants) || 0), "building-2"],
            ["Estimated monthly bill (today's accounts)", moneyLines(estimate), "banknote"],
            ["Issued, still owed", moneyLines(unpaidByCurrency), "clock"],
            ["Overdue invoices", moneyLines(overdueByCurrency), "alarm-clock"],
            ["Contracts past due / expired", String(overdue.length), "triangle-alert"],
          ].map((t) => (
            <div key={t[0]} data-dev-billing-kpi={t[0]} style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-md)", padding: 11, background: "var(--card)", minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, fontWeight: 700, color: "var(--muted-foreground)" }}>
                <Icon name={t[2]} size={13} />{t[0]}
              </div>
              <div style={{ fontSize: 20, fontWeight: 800, marginTop: 4, overflowWrap: "anywhere" }}>{t[1]}</div>
            </div>
          ))}
        </div>
        <div style={{ marginTop: 12 }}>
          <BillNote tone="plain" icon="users" attr="data-dev-billing-seat-rule">
            {d.seatRule || "An account is billed once its owner has signed in at least once, until it is deactivated."} The estimate leaves out suspended hospitals and moves with head count; it is not contracted revenue.
          </BillNote>
        </div>
        {d.stripe && !d.stripe.configured && (
          <div style={{ marginTop: 12 }}>
            <BillNote tone="plain" icon="pen-line" attr="data-dev-billing-manual">
              Stripe is not configured{d.stripe.missing && d.stripe.missing.length ? " (" + d.stripe.missing.join(", ") + " missing on the server)" : ""}.
              You issue invoices and mark them paid here, by hand; every action is recorded with your user id in the hospital's own audit trail.
            </BillNote>
          </div>
        )}
      </Card>

      <Card>
        <BillTitle icon="building-2" title="Hospitals" sub="Accounts in use, the contract, and the invoices" />
        <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
          {(d.tenants || []).map((row) => (
            <TenantRow key={row.orgId} row={row} plans={plans} invoices={byOrg[row.orgId]} busy={!!d.busy}
              stripeOn={!!(d.stripe && d.stripe.configured)}
              featureResult={(d.featureResults || {})[row.orgId]}
              actions={{
                saveContract: a.saveDevContract, clearContract: a.clearDevContract,
                generateInvoice: a.generateInvoice, issueInvoice: a.issueInvoice,
                voidInvoice: a.voidInvoice, markInvoicePaid: a.markInvoicePaid,
                reverseInvoicePayment: a.reverseInvoicePayment, recordInvoiceRefund: a.recordInvoiceRefund,
                pushInvoiceToStripe: a.pushInvoiceToStripe,
                applyPlanFeatures: a.applyPlanFeatures,
                addInvoiceAdjustment: a.addInvoiceAdjustment, removeInvoiceAdjustment: a.removeInvoiceAdjustment,
                downloadDevInvoice: a.downloadDevInvoice, printDevInvoice: a.printDevInvoice,
              }} />
          ))}
        </div>
      </Card>

      <AttentionCard rows={d.attention || []} />

      <OverdueCard invoices={d.invoices || []} />

      <AllInvoicesCard invoices={d.invoices || []} tenants={d.tenants || []} onCsv={a.downloadDevInvoice} onPrint={a.printDevInvoice} />

      <ExportCard busy={!!d.busy} onExport={a.downloadBillingExport} />

      <BusinessCard business={d.business || null} busy={!!d.busy} onSave={a.saveBillingBusiness} />

      <PurchaseRequestsCard rows={d.purchaseRequests || []} plans={plans} busy={!!d.busy} onStatus={a.setPurchaseRequestStatus}
        onConvert={a.convertPurchaseRequest} conversions={d.conversions} />

      <PlansCard plans={plans} busy={!!d.busy} onCreate={(body) => Promise.resolve(a.createBillingPlan && a.createBillingPlan(body))}
        onUpdate={a.updateBillingPlan} onArchive={a.archiveBillingPlan}
        onToggleWebsite={a.setPlanOnWebsite} />
    </div>
  );
}


Object.assign(window, { BillingSettings, DevBilling, billMoney, BillBadge, BILL_STATUS, INV_STATUS, dollarsToCents, centsToDollars });
