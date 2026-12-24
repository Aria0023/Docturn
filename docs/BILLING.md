# Organization billing

DocTurn — the **platform operator**, organization code `DOCTURN`, role
`developer` — bills each **hospital** (a tenant organization). A hospital's
directors see their own billing; the developer console is the operator's view.
Nobody else in a hospital sees billing at all.

Sales-led, enterprise. There is no self-serve checkout, no card on file by
default, and no price anywhere that a human did not type. Money is **integer
cents** everywhere; a contract's currency is fixed.

---

## 1. The safety invariant

DocTurn carries STAT messages and admission routing. **Billing must never be
able to interrupt patient care.**

Entitlement checks exist in **exactly two places**:

1. creating a **seat** (a new user account), and
2. creating a new **organization**.

Nothing else is ever gated by billing — not messaging, not STAT, not
escalation, not broadcasts, not assignments, not on-call, not the schedule, not
sign-in. A lapsed contract degrades to **warnings** and **"cannot add
accounts"**, never to a clinician unable to send or receive.

### How it is proved, not merely intended

`tests/billing-safety-invariant.test.ts` holds two halves, and both run in
every later gate:

* **Static.** `server/billing/entitlements.ts` is the one module that can
  refuse anything. The test walks every `.ts` file under `server/` and asserts
  that the set which imports it equals an exact allow-list
  (`server/routes/providers.ts`, `server/auth.ts`, `server/routes/dev.ts`,
  `server/routes/accounts.ts` — reactivation, see §2 — and
  the two billing read surfaces `server/routes/billing.ts` and
  `server/routes/dev-billing.ts`). Adding the import anywhere else fails the
  suite. It also asserts that no care-path file mentions billing at all, and
  that the single billing rule in `GATE_TABLE` cannot match `/api/messaging/send`,
  `/api/broadcasts`, `/api/assignments`, `/api/oncall/board`, `/api/admissions`,
  `/api/er/diversion`, `/api/login`, `/api/shift/end` or `/api/rotation/next`.
* **Behavioural.** With the organization's contract `past_due`, and again with
  it `expired`, and with `committedSeats` already exceeded: an ER doctor signs
  in, opens a conversation and sends a **STAT** message; a patient is created
  and **round-robin routed**; a hospitalist **accepts** the admission; a
  director raises a **critical broadcast** and a hospitalist **acknowledges**
  it; the **on-call board** and the escalation-facing on-call targets both
  answer 200. The only thing refused is adding a new account.

### Past due

A past-due contract behaves **exactly** like an active one for
`PAST_DUE_GRACE_DAYS` = **30 days** from `org_contracts.past_due_at`. The
hospital's directors and the operator are warned from the first day, on both
billing screens, with the number of days left. When the grace period runs out
the **only** change is that a new account is refused. The grace clock is not
reset by an unrelated edit to the contract.

---

## 2. What a billable seat is

> A **billable seat** is a user in a tenant organization who is **not
> deactivated**, whose role is **not `developer`**, and who has **signed in
> at least once** (`users.first_signed_in_at`).

An account nobody has ever used is **not billed**: a name imported from an
on-call schedule (`server/services/amion.ts` creates one per provider, with a
password nobody has), an invitation never taken up, a SCIM account whose
person never signed in. `first_signed_in_at` is stamped once, at the single
sign-in chokepoint (`passport.serializeUser` in `server/auth.ts`) — password,
second factor and single sign-on alike — and **never** by the operator's
borrowed portal session (impersonation / manage-org), which is not the
account holder signing in. When the column first arrives on an existing
database it is filled once from the completed sign-ins already in the audit
trail. Both billing screens state the rule in words (`BILLABLE_SEAT_RULE`).

**What the seat LIMIT counts is wider.** The entitlement check ("this
hospital may have N accounts", §1) counts every active account, signed in or
not (`isAccountSeat` / `countAccountSeats`), so a director at the commitment
cannot get round it by creating accounts nobody has used yet. Both screens
show the two numbers separately: accounts billed, and accounts never signed in
(not billed, but counted toward the contract's number).

Written once, in one function — `isBillableSeat` in `server/billing/seats.ts`,
over `BILLABLE_SEAT_ROLES` in `shared/billing.ts`, which is derived from
`ROLES` so a new clinical role becomes billable the day it is added rather than
silently escaping the count. The SCIM path, the People screen, the entitlement
check and the invoice all call it, so they cannot disagree about who is being
charged for. Developers are the operator's own staff, and the platform
organization is never counted and never snapshotted.

Deactivating a leaver frees the seat immediately — the same
`users.disabled_at` the account routes and SCIM `active:false` already set.

**Reactivating is creating a seat.** Because a deactivated account is not a
seat, restoring one goes through the same single check as adding an account
(`POST /api/accounts/:id/reactivate`): a director at the commitment, or on a
contract whose grace has run out, is refused `402 seat_refused` with the same
sentence, audited `billing.seat_refused` (`via: "reactivation"`); the operator
is never refused. Without this, "deactivate one person, add another,
reactivate the first" walked past the limit the Add screen enforces. A SCIM
`active:true` is still never refused (§4) — it becomes an overage line.

### Seat snapshots

`seat_snapshots` holds one row per organization per **calendar day in that
organization's own timezone** (`organizations.timezone`), because that is the
day a hospital will argue about: an invoice line cites these dates, so
"you charged me for 47 accounts on 3 March" can be answered from the row.

Consequences, both deliberate:

* The sweep ticks **hourly**, not daily, through one job lease
  (`seat-snapshot`): every organization's local midnight falls inside some
  hour. With N instances exactly one writes each tick.
* The write is an **upsert on `(organization_id, snapshot_date)`**, so the row
  for the organization's current local day is corrected as people are added or
  deactivated, and stops changing once the sweep moves to the next local day.

An unknown `organizations.timezone` falls back to UTC rather than throwing away
the whole sweep; the row records the timezone it used.

### A suspended hospital accrues nothing

While an organization is suspended (developer console → Organizations) the
sweep writes its day as **suspended** with a count of 0
(`seat_snapshots.suspended`). A day is a suspended day only if the hospital
was suspended at **every** hourly check that day — a check that found it in
service keeps its count. An invoice does not charge suspended days: each
charged stretch is reduced in proportion (a month fully suspended charges
nothing, whatever its length) and the line says "less N suspended days". The
console marks the hospital **Suspended — not accruing** and leaves it out of
the monthly estimate.

Its background jobs pause too, and resume by themselves when it is
reactivated: unread-message reminders, STAT re-alerts and escalation, and the
scheduled Amion and Epic schedule syncs. (Assignment and consult expiry are
not paused — nobody in a suspended hospital can sign in to answer either
way.)

Every tenant is snapshotted whether or not the `billing` module is on, so the
day the operator puts a hospital on a contract there is already history to
invoice from. A seat count and a role breakdown are not PHI.

---

## 3. Plans and contracts

`billing_plans` — the operator's catalogue: a code, a name, the module ids the
plan **grants**, a per-seat price in integer cents, a currency. **Nothing is
seeded**: a price nobody typed would be demo data shown as real. Plans are
created in the developer console.

`org_contracts` — **one per hospital**, the operator's own record of what was
agreed: plan, term (`monthly` | `annual`), start date, optional end date,
committed seats, optional price override, PO number, billing contact name and
email, status (`trial` | `active` | `past_due` | `cancelled` | `expired`),
`past_due_at`, net terms (`days_until_due`), and the Stripe fields.

* A **trial is a plan with an end date**, not a special mode. A trial
  **creates no charge** unless the operator types a **trial price** on the
  contract (`trial_price_cents`, per account per month): while the status is
  `trial`, days up to the end date are a "free trial … no charge" line, or a
  line at the trial price. (The older "Trial is free" switch, `trial_free`, is
  no longer read.)
* **Two operators, one contract.** The form sends back the version it was
  opened with (`expectedUpdatedAt`); a save over someone else's newer change is
  refused, `409 contract_changed`, with a plain sentence, and nothing changes.
* **Dates** are picked from a calendar. A date the server cannot read is
  refused naming the field ("Start date: use a real date such as 2026-12-01");
  every billing form answers `{ error, field, message }`.
* **Changing a plan's price** reprices every hospital on it whose contract
  does not fix its own price. The server refuses the change, `409
  confirm_reprice`, naming how many hospitals and which, until the request
  repeats that number (`confirmRepriceCount`); the console asks "This changes
  the price for N hospitals … Confirm, or create a new plan instead". The
  operator's trail records the old and new price, and **each affected
  hospital's own trail** gets `billing.contract_repriced` with both.
* `expired` is computed **on read** from the end date, so a contract can never
  look live because a timer was down.
* Every operator write is audited **in the tenant's own trail** at medium risk
  (`billing.contract_set`, `billing.contract_clear`,
  `billing.contract_read`), with ids, a plan code, a term, a status and counts
  — never the billing contact's name or email.

### Plans only GRANT

The per-org module switches (`shared/modules.ts`) stay authoritative. A plan
**never** switches a module off, never changes the effective module map, and
never hides a screen. Its single effect is that a **director's** attempt to
switch **on** a module the plan does not include is refused with
`not_in_plan`; the operator can still switch it on from the developer console,
which is already how every module works.

---

### The public website and order requests

`/home` is the public website (`webapp/site/index.html`, served by
`server/routes/website.ts`; `/pricing` redirects to its pricing section).
It shows a price **only** for a plan the operator ticked "On website" in
Developer console → Billing → Plans (`showOnWebsite`); with none ticked it
shows "Custom quote". The site never invents a price.

"Purchase" files an **order request**, not a payment: a hospital needs a
signed order form and BAA before go-live. `POST /api/public/purchase-request`
(no session; zod-validated; terms box required; honeypot; rate-limited like
self-registration) stores business contact details in `purchase_requests`
and audits `website.purchase_request` in the platform org. The operator works
the queue in Developer console → Billing → Website order requests (new →
contacted → converted / declined) and then creates the contract as usual.
DocTurn sends **no email** for a new request — check that list.

## 4. Judgment calls

### A tenant with no contract is unlimited and unbilled

Not "implicitly on a default plan". An implicit plan would have to name its
module set and its seat count, and both would immediately change what existing
hospitals see — a plan-excluded module would start telling directors "not in
your plan", and a default seat count would start refusing accounts. The brief
requires that an existing tenant's behaviour not change **at all** until the
operator puts it on a contract, so: **no contract means no billing
relationship** — no plan restriction, no seat limit, no invoice. Every tenant
today is in this state.

A **storage failure** reading the contract or counting seats is treated the
same way: allow, and log the error type only. A hiccup in a billing table must
never stop a director adding a clinician.

### What the director sees with billing on and no contract yet

The real seat count (live, and the latest snapshot **with its date**), and one
plain sentence: *"No billing contract is on file for this organization. Nothing
is billed. DocTurn will tell you before that changes."* No plan name, no
editable billing contact (it is a contract field), no price. Nothing is
invented.

A hospital taken off its contract that still has invoices issued earlier never
reads "Nothing is billed" beside them: it reads *"No current contract is on
file for this organization. The invoices below were issued under an earlier
contract and stand as shown."*, with those invoices listed.

### An identity provider is never refused a seat

SCIM and SSO just-in-time accounts (`server/services/provisioning.ts`) and
schedule-sync accounts (`server/services/amion.ts`) do **not** consult the
entitlement module at all. A refused IdP push strands a clinician outside
DocTurn's own UI, with nothing on any screen to explain it — exactly the silent
failure the invariant exists to prevent. Those seats simply appear, show up in
the next snapshot, and are charged as an **overage line**. Over-committed usage
is an invoice line item, never a blocker.

### The operator is never refused

A developer adding an account from the console is never blocked by billing —
they are the party doing the billing. An add that takes a hospital past its
committed seats is recorded as `billing.seat_override` in **that hospital's**
trail, so the overage line on the next invoice is not a surprise.
## 5. Invoices — the manual path

An invoice is generated from the contract and the seat snapshots, and it
**cites the snapshot dates it counted**, so every number is auditable against
`seat_snapshots`.

* The billable count for a period is the period's **daily maximum** — the most
  accounts the hospital had on the system — and the line names the date(s) it
  occurred on.
* There are at most two lines: the **committed accounts**, and any accounts
  **above the commitment** at the same per-seat price. Over-committed usage is a
  line item, never a refusal.
* With **no snapshot in the period** the generator refuses (409 `no_snapshots`)
  rather than invent a count. There is nothing a line could cite. A
  brand-new hospital does not have to wait for the hourly sweep: when today
  (in the hospital's timezone) is inside the period, today's snapshot is taken
  on the spot.

### Only days under the contract

One function (`server/billing/generate.ts`, used by the button and by the
monthly cycle) decides what may be charged:

* a contract whose status is **cancelled** or **expired** is refused outright
  (409 `contract_cancelled` / `contract_expired`, with a plain sentence);
* otherwise the period is **clamped to the contract's own start and end
  dates** — the stored invoice period is the clamped one, and the console says
  "Charged 16 Mar to 31 Mar only — the days under the contract"; a period with
  no day inside them is refused (`outside_contract`);
* what is left may be at most **a year** (`period_too_long`);
* a total larger than an invoice can hold ($21,474,836.47) is a plain `400
  amount_too_large`, never a database error; ids past 32 bits are a `400`
  naming the field.

An end date that has simply passed is not a refusal: the contract's last
month can still be invoiced, up to its end date. Issuing re-checks: a draft is
not issued when the hospital is no longer on a contract (`409 no_contract`) or
its contract is cancelled or expired.

**Taking a hospital off its contract** voids its open drafts (reason "The
hospital was taken off its contract before this draft was issued", audited
each). Issued and paid invoices stay as they are.

### A period is invoiced once

Generating an invoice whose period overlaps a **draft, issued or paid**
invoice of the same hospital is refused — `409 period_already_invoiced`,
naming the invoice in the way — so the same seats cannot be billed twice by a
second click or a mistyped date. A **voided** invoice does not block: voiding
is how a period is corrected and billed again. When the invoice in the way has
been paid, the refusal says so and points to a refund or credit note — never
"void it first", which a paid invoice cannot be.

### Invoice numbers are gap-free and never reused

The number is allocated from a `billing_counters` row **inside the same
transaction** as the invoice row (`UPDATE … SET value = value + 1 RETURNING
value`, which takes a row lock, so concurrent generations serialise). A
transaction that rolls back gives the number back; a committed one can never
be issued twice. A **void keeps its number forever** — the sequence stays
gap-free and the hospital's records still line up.

### Lifecycle

`draft` → `issued` → `paid`, with `void` reachable from `draft` and from an
`issued` invoice nothing has been paid on. Every change of status is **one
conditional statement** (`UPDATE … WHERE id = $1 AND status IN (…)`,
`storage.transitionInvoice`); money movements run in a transaction with the
invoice row locked (`SELECT … FOR UPDATE`). Two operators, or an operator and
a Stripe webhook, can never both win: the loser is answered 409.

* A **draft** is the operator's working copy. The hospital cannot download it,
  because it has not been issued to anybody.
* **Issuing** stamps the time and computes the due date from the contract's net
  terms (`days_until_due`). An issued invoice is immutable except for its
  status.
* **Void** requires a reason. An invoice that was sent to Stripe is voided
  **in Stripe first** (`POST /v1/invoices/:id/void`, idempotency key
  `docturn-invoice-<id>-void`) so the hospital can no longer pay it there; if
  Stripe refuses, nothing changes here (502, plain message). With Stripe not
  configured on the server there is nothing to call. An invoice with a payment
  recorded on it cannot be voided (`409 has_payments`).
* **Payments.** Money received is recorded as a row in `billing_payments` —
  the day it arrived, the amount, the payer's reference (**required**), who
  recorded it. The amount defaults to the balance; less is a **partial
  payment** and the invoice stays issued showing what is still owed (more than
  the balance is refused). The invoice becomes **paid** when its payments
  reach the total. `billing_invoices.paid_cents` is the running sum.
* **Reversing a payment.** A payment recorded by mistake is reversed with a
  reason (`POST …/payments/:id/reverse`): the row stays, marked reversed with
  who, when and why; it stops counting; a paid invoice goes back to issued.
  Audited `billing.payment_reversed` at **high** risk. (Today every operator
  is a developer; when operator roles arrive this is an owner-only action.)
* **Refunds and credit notes.** Against money already received, the operator
  records a **refund** (money paid back) or a **credit note**, with a reason
  — never more than was paid and not yet refunded (`POST …/refunds`). The
  invoice keeps its status; it shows what was refunded or credited, and the
  month-end export lists it.
* **Paid** has exactly two possible sources, both recorded: the operator's own
  payment rows (`paid_source = 'operator'`, their user id, their reference) or
  a Stripe webhook event (`paid_source = 'stripe'`, the **event id** as the
  reference). There is no third source and there are no mock invoices.
* **Overdue.** An issued invoice is overdue the day after its due date (the
  contract's net terms, set when it was issued), until it is paid or voided.
  It is computed from the due date on every read, so it is never stale; the
  hourly cycle also notes it once in the hospital's trail
  (`billing.invoice_overdue`). The console has an **Overdue** list with days
  late and the total owed, an Overdue tile, and an Overdue filter.

Both money actions — **Issue** and **Record payment** — ask to confirm in a
dialog that names the hospital, the invoice number and the amount.

Every operator action — generate, issue, void, mark paid, change a plan or a
contract — is audited **in the tenant's own trail** at medium risk.

### A price change

**Each invoice uses the price in effect when it is made, for its whole
period.** There is no split at the day a price changed: change a price on 20
December and the December invoice, made afterwards, charges the new price for
all of December. An issued invoice is never recomputed; the only way to
correct one is to void it and reissue (or, once paid, a refund or credit
note). Both billing screens say exactly this. (An earlier wording said a
change was "prorated on the next invoice"; nothing was ever split, so the
claim was removed.)

### The monthly cycle

A job lease (`billing-cycle`, hourly, `server/billing/cycle.ts`) drafts — never
issues, never sends — an invoice for **the calendar month that has just
ended** for every contract, through the same generator as the button, so the
same rules apply (contract days only, no cancelled or expired contract, no
overlap). A month that already has any invoice, **even a voided one**, is left
alone, so a draft the operator voided is not made again behind their back. A
month that would charge nothing — a free trial, a hospital suspended all month
— makes no draft. Drafts made this way say "made by the monthly cycle —
review, then issue". The same tick notes overdue invoices.

### Who to pay, and how

Developer console → Billing → **Your business details**: business name,
address, tax ID, billing email and payment instructions (bank / ACH, cheque
address, payment link). Stored as one setting on the platform organization
and printed on every printable invoice — the name at the top, the rest under
it, and the instructions under "How to pay" (not on a void invoice). **A field
left empty is simply not printed; there is no placeholder text.** With no
business name the invoice is headed "DocTurn".

### Month-end export

Developer console → Billing → **Month-end export**, two dates, **Download
CSV** (`GET /api/dev/billing/export?from=&to=`): one row per invoice **issued**
in the period (including invoices of hospitals since deleted, from
`retained_invoices`) with subtotal, tax, total, paid to date and balance, and
one row per payment, refund and credit note **dated** in the period (reversed
ones marked). At most about a year at a time. Every cell goes through
`csvCell`; audited `billing.export` in the operator's own trail.

### The hospital's download

`GET /api/billing/invoices/:id/download` streams CSV in the audit-export shape:
rows written as they are produced, every cell through `csvCell` so nothing a
spreadsheet would run as a formula escapes, and its own rate-limit budget. The
columns are an invoice number, a status, the hospital's own name, dates, counts
and cents — no PHI by construction. The download is audited.

### Tenant delete — decided and documented

* `seat_snapshots` and `org_contracts` **leave with the tenant**: a seat count
  and a commitment mean nothing without the organization they describe.
* `billing_invoices` **do not**. An invoice is a financial record of the
  operator's own business, so inside the delete transaction each one is copied
  into `retained_invoices` — no foreign keys, denormalized, carrying the
  organization's code and name — and only then deleted, exactly the way
  `retained_compliance_records` keeps the compliance trail and `dev.org_delete`
  retains its record. `tests/billing-invoices.test.ts` and the `dev-audit`
  atomicity test both assert it.
* An organization holding an **issued or paid** invoice cannot be deleted at
  all (409 `org_has_invoices`, even with force): suspend it instead. Only
  draft and void invoices travel through the archive path above.

---

## 6. Stripe — the collection rail

Module `billing.stripe`, default **off**, requires `billing`. A platform-scope
entry in the existing integration registry, so it inherits the real "Test
connection", the statuses (`active` / `off` / `not_configured` / `error`) and
the Integrations panel.

**Stripe is not the source of truth.** The contract is ours, the invoice is
ours, the seat counts are ours. Stripe collects money and tells us when it
arrived.

**Stripe Subscription objects are deliberately not used.** A hospital's terms
live in a signed contract with net terms and a PO number; a Subscription would
become a second, divergent source of truth for the price, the seat count and
the renewal date. Instead, per invoice: ensure a **Customer** for the hospital
(remembered on the contract), create one **Invoice Item** per line of our
invoice, create a Stripe **Invoice** with `collection_method: "send_invoice"`
and `days_until_due` from the contract — the ACH / PO / net-30 path hospitals
actually use — and finalize it. An invoice with a payment already recorded on it is not sent
(`409 has_payments`): Stripe would ask for the whole total again.

### What is sent, and why it is not PHI

Only billing facts leave DocTurn:

* the hospital's **name**, and its **billing contact's** name and email — the
  people who pay the bill, named on the bill, exactly as on a paper invoice;
* the **PO number**, the **currency**, the **net terms**;
* **seat counts**, and the invoice line descriptions and cents;
* reconciliation ids (`docturn_org_id`, `docturn_invoice_number`, the cited
  snapshot dates).

**None of this is PHI and no BAA is required.** There is no patient, no
patient–clinician relationship, no clinical content, no message text, no room,
no initials and no identifier of a person receiving care in any of it.

That is enforced, not intended. Every payload is built by projecting a
candidate object through a **positive allow-list** (the same pattern as the
audit export's `safeDetails`), and `buildStripePayload` **throws** on any key
outside the list. A test feeds it patient-shaped fields and asserts the refusal.
The local stub records every request body, so the end-to-end test asserts what
actually went over the wire.

### Outbound email is off by default

`send_invoice` makes **Stripe email the hospital**, so emailing is **one
explicit call**, not a flag:

* the Stripe Invoice is created and finalized with `auto_advance: false` at
  both ends, so Stripe never chases or emails it on its own;
* **only** when the contract carries `stripe_send_invoice_email` (false by
  default) does DocTurn then call `POST /v1/invoices/:id/send`.

With no opt-in that call is never made, so there is no setting anywhere that
could quietly send one — and the route reports `emailed: true`, and the console
says "Stripe will email the hospital's billing contact", only when that call
actually succeeded. The audit row records both the opt-in and what happened.

(An earlier shape passed the opt-in as `auto_advance` on the create and then
finalized with `auto_advance: false`, silently overwriting it: the screen would
have claimed an email the server never sent. `tests/billing-stripe.test.ts` now
asserts the **finalize** form as well as the create form, and that the `send`
call is absent without the opt-in and present with it.)

### Webhooks

`POST /webhooks/stripe`, mounted **outside** `/api`: it is unauthenticated (the
signature is the authentication), it must not share the `/api` rate-limit
budget with a hospital's clinicians, and it must read the **raw** body — so
`server/app.ts` excludes that one path from the global JSON parser and the route
mounts `express.raw` itself.

* **Signature verification first**, on the raw bytes: `t=…,v1=…`, signed
  payload `${t}.${rawBody}`, HMAC-SHA256 under `STRIPE_WEBHOOK_SECRET`,
  timing-safe, every `v1` in the header (Stripe sends two during a rotation),
  300-second tolerance. An unsigned, mis-signed or stale delivery changes
  nothing and is answered with one shape, so the endpoint is not an oracle.
* **Idempotency keyed on the Stripe event id**: the row goes into
  `billing_events` **first**, under a unique index, so a redelivery is
  recognised before anything is applied and answered 200 — Stripe must not keep
  retrying a delivery we already honoured. `billing_events` also records every
  status transition, whoever caused it.
* The tenant is resolved from **our** records — the Stripe Customer we created
  or the invoice id we put in the metadata ourselves — never from anything the
  payload claims about an organization. An event whose customer and invoice
  disagree changes nothing.
* `invoice.paid` → the balance is recorded as one payment with the event id as
  its reference, and our invoice becomes paid with `paid_source = 'stripe'`.
  **For an invoice already voided here** the money is not ignored: the invoice
  is flagged (`paid_after_void_at`, the event id), audited
  `billing.stripe_paid_after_void` at high risk, and listed in the console
  under **Needs your attention** — whether to refund it or reissue is the
  owner's decision. `invoice.voided` → our invoice becomes void (unless a
  payment is recorded on it).
  `invoice.payment_failed` → **the contract goes past due**, which starts 30
  days of warnings; the invoice stays issued, because it has not been paid.

### No key in this repository

There is no Stripe key in the development environment and none is committed.
Everything above is built and tested against a **local Stripe-shaped stub**
(`tests/fixtures/stripe-stub.ts`), the way `tests/fixtures/oidc-issuer.ts` is
used for OIDC. The stub's secrets are assembled from fragments at runtime so no
string in the repository looks like a credential to a secret scanner.

---

## 7. Who sees billing

| | Hospital's Settings → Billing | Developer console → Billing |
|---|---|---|
| director | yes (module `billing` on) | no |
| developer (operator) | n/a | yes |
| er_director, er_doctor, hospitalist | **no** (403) | no |

The operator's console routes (`/api/dev/billing/*`) are developer-only and are
deliberately **not** gated by the `billing` module: the console has to work in
order to switch billing on for a hospital.

---

## 8. Operator runbook

**Put a hospital on a plan**

1. Developer console → Billing → **Plans**. Create the plan if it does not
   exist: a lower-case code, a name, the price **in integer cents** per
   account, the currency, and the modules the plan grants. Nothing is seeded,
   so the first plan is always created by hand.
2. Find the hospital under **Hospitals** and press **Set up**. Choose the plan
   and the term, set the start date, the committed accounts, the net terms, the
   PO number and the billing contact. For a **trial**, set status `trial` and
   give it an **end date** — that is all a trial is.
3. Developer console → the hospital's modules → switch **Organization
   billing** on. Until you do, the hospital's directors see no billing screen
   at all and nothing changes for them.

**Issue the first invoice**

4. Fill in **Your business details** once — they are printed on every
   invoice.
5. On the 1st of each month the server drafts last month's invoice for every
   hospital on a contract. You can also make one by hand: under the hospital,
   pick the period (the current month is filled in) and press **Generate
   draft**. Only days under the contract are charged. Read the lines: the
   committed accounts, and any accounts above the commitment with the snapshot
   date(s) they peaked on.
6. Press **Issue** and confirm the hospital and amount. The number is already
   fixed; issuing sets the due date from the net terms and makes the invoice
   downloadable by the hospital.

**Record the payment**

7. When money arrives, open the invoice, enter the **date received**, the
   **amount** (it starts at what is still owed; less is a partial payment) and
   the **reference** (cheque / ACH / wire — required), press **Record
   payment** and confirm. The row records your user id; the action is audited
   in the hospital's own trail. A payment recorded by mistake is **Reversed**
   with a reason. Money paid back, or a credit given, is recorded under
   **Record a refund or credit note**.
8. Watch the **Overdue** list. At month end, **Download CSV** under Month-end
   export for your accountant.

**Handle past due**

9. Set the contract's status to `past_due`. The clock starts that moment: the
   hospital's directors and you see a warning from day one, with the number of
   days left, and **nothing else changes for 30 days**.
10. After 30 days the only change is that the hospital cannot add a new account.
   Messaging, STAT alerts, escalation, broadcasts, admission routing, the
   on-call board, the schedule and sign-in are never affected — not during the
   grace period and not after it.
11. When it is settled, set the status back to `active`. The grace clock is
    cleared.

**A wrong invoice**

12. **Void** it with a reason and generate a new one. Never edit an issued
    invoice: the number is kept forever, and the new invoice gets the next
    number in the sequence.

---

## 9. What the founder has to do

Nothing in this pass needs a Stripe account to work: the whole manual path —
plans, contracts, seat snapshots, invoices, issuing, marking paid, the
hospital's download — is complete on its own, and that is how the first
hospitals should be billed.

To switch the Stripe rail on, the founder must:

1. Create a Stripe account for the operating company and complete **business
   verification** (legal entity, tax id, representative).
2. Add the company's **bank details** for payouts, and enable **ACH / bank
   debit** and bank transfer as payment methods — those are what hospitals use;
   cards are rarely accepted for this.
3. Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` as server settings on
   the deployment (Render dashboard / AWS SSM). Never in the repository. A
   **restricted** key is enough, and these are the only permissions DocTurn
   uses: **Customers** read + write, **Invoice Items** write, **Invoices**
   read + write. "Test connection" deliberately reads `GET /v1/customers?limit=1`
   — inside that same scope — rather than the account balance, so a key scoped
   as above does not fail the test.
4. Add the webhook endpoint `https://<host>/webhooks/stripe` in the Stripe
   dashboard, subscribed to `invoice.paid`, `invoice.payment_failed` and
   `invoice.voided`, and copy its signing secret into
   `STRIPE_WEBHOOK_SECRET`.
5. Switch `billing.stripe` on for the hospitals to be collected through
   Stripe, and press **Test connection** on the Stripe integration card.
6. Check that the API version DocTurn pins (`Stripe-Version: 2024-06-20`, in
   `server/billing/stripe.ts`) is accepted by the account. It could not be
   verified from the development environment, which has no Stripe account; if
   Stripe has retired it, bump the constant and re-run
   `tests/billing-stripe.test.ts`.
7. **Decide the outbound-email question.** `send_invoice` means Stripe emails
   the hospital's billing contact. It is off until the founder says otherwise,
   per contract. Turning it on sends real email to a real customer from
   Stripe's domain, with Stripe's branding and a hosted payment page — that is
   a commercial decision, not a technical one.

## Pricing rules the operator console applies (server/billing/invoices.ts)

All money is computed on the server; the console sends a period, a description
or a signed amount, never a total.

- **A price is per account, per month.** `term` (monthly / annual) is the
  length of the commitment, not a different price.
- **Proration.** An invoice period is its whole months, counted from the
  period's first day (1 Mar–31 Mar = 1; 15 Mar–14 Apr = 1; 1 Jan–31 Dec = 12),
  plus 1/30 of a month for each remaining day. Each seat line is
  `accounts × price × (30 × months + days) ÷ 30`, rounded to the cent, and the
  line text states the measure.
- **Per-role prices (optional).** A plan may price a role differently
  (`rolePrices`), and a contract may override that (`rolePriceOverrides`).
  Most specific wins: contract role price → plan role price → contract price →
  plan price. `0` = free. When any role is priced differently the invoice is
  split using the peak day's role breakdown; committed-but-unused accounts are
  charged at the standard price. With no role prices the invoice is the
  original committed + additional-accounts lines.
- **Trial.** While the contract's status is `trial`, days up to its end date
  are charged at the contract's trial price — and with no trial price, nothing
  (one 0 line that says so). Only the days after the end date are charged at
  the normal price (and an invoice never reaches past the end date anyway).
- **Suspended days** are not charged (§2, "A suspended hospital accrues
  nothing").
- **Only contract days.** The period is clamped to the contract's dates; a
  cancelled or expired contract is not invoiced (§5).
- **Discount.** A percentage (0–100, two decimals) off the seat charges.
- **Adjustments.** One-off credits (negative) or charges on a DRAFT only, after
  the discount. A credit that would make the invoice negative is refused.
- **Tax.** A contract-level percentage on the subtotal (seat charges − discount
  + adjustments), as its own line. `subtotal_cents` excludes it, `total_cents`
  includes it.
- **Archived plans** cannot be newly assigned and are not on the public list;
  hospitals already on one keep it.
- **Downloads.** `GET /api/dev/billing/invoices/:id/download` (operator, any
  status) and `GET /api/billing/invoices/:id/download` (the hospital's own,
  never a draft): CSV, or `?format=html` — a script-free printable page served
  under `default-src 'none'`; the browser's Print saves it as a PDF.
