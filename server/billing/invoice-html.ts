/**
 * Billing — the PRINTABLE invoice (one self-contained HTML page).
 *
 * The operator and the hospital's director open it and use the browser's own
 * Print → "Save as PDF". There is deliberately NO script on the page: it is
 * served under a Content-Security-Policy of `default-src 'none'` whose only
 * allowance is this file's own stylesheet, by hash. Every value that reaches
 * the markup goes through `esc`.
 *
 * PHI-free by construction: an invoice number, a status, the hospital's own
 * name and billing contact, dates, counts and money.
 */
import { createHash } from "node:crypto";
import { formatCents } from "@shared/billing";
import type { BillingInvoice } from "@shared/schema";
import { invoiceTaxCents } from "./invoices.js";

export function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
*{box-sizing:border-box}
body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#111;margin:0;background:#fff}
main{max-width:800px;margin:0 auto;padding:32px 24px}
header{display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap;border-bottom:2px solid #111;padding-bottom:16px;margin-bottom:20px}
h1{font-size:26px;margin:0 0 4px}
.brand{font-size:18px;font-weight:700}
.muted{color:#555}
.status{display:inline-block;padding:2px 10px;border:1px solid #111;border-radius:999px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px;margin-bottom:20px}
.label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#555}
table{width:100%;border-collapse:collapse;margin-top:8px}
th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#555;border-bottom:1px solid #111;padding:6px 8px}
td{padding:8px;border-bottom:1px solid #ddd;vertical-align:top;overflow-wrap:anywhere}
td.n,th.n{text-align:right;white-space:nowrap}
.cited{font-size:12px;color:#555}
tfoot td{border-bottom:none}
tfoot tr.total td{border-top:2px solid #111;font-weight:700;font-size:16px}
.note{margin-top:24px;font-size:12px;color:#555}
.banner{border:2px solid #111;padding:8px 12px;font-weight:700;margin-bottom:16px}
.printhint{margin-bottom:16px;padding:8px 12px;background:#f2f2f2;font-size:12.5px}
.pre{white-space:pre-line}
.pay{margin-top:24px;border-top:1px solid #111;padding-top:12px}
@media print{.printhint{display:none}main{padding:0}}
`;

/** `sha256-…` of the stylesheet above — the page's one CSP allowance. */
const STYLE_HASH = "sha256-" + createHash("sha256").update(STYLE, "utf8").digest("base64");

/** No script, no network, no framing; only this file's stylesheet. */
export const INVOICE_HTML_CSP =
  `default-src 'none'; style-src '${STYLE_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export interface InvoiceHtmlContext {
  orgName: string;
  /** The operator's own details (server/billing/business.ts). Empty fields are not printed. */
  seller?: {
    businessName?: string | null;
    address?: string | null;
    taxId?: string | null;
    paymentInstructions?: string | null;
    billingEmail?: string | null;
  } | null;
  orgCode?: string | null;
  poNumber?: string | null;
  billingContactName?: string | null;
  billingContactEmail?: string | null;
}

export function renderInvoiceHtml(
  invoice: Pick<
    BillingInvoice,
    | "number"
    | "status"
    | "periodStart"
    | "periodEnd"
    | "issuedAt"
    | "dueOn"
    | "paidAt"
    | "paidSource"
    | "paidReference"
    | "voidReason"
    | "lines"
    | "subtotalCents"
    | "totalCents"
    | "currency"
  > &
    Partial<Pick<BillingInvoice, "paidCents" | "refundedCents">>,
  ctx: InvoiceHtmlContext,
): string {
  const seller = ctx.seller ?? {};
  const sellerBlock =
    `<div><div class="brand" data-invoice-seller>${esc(seller.businessName || "DocTurn")}</div>` +
    (seller.address ? `<div class="pre muted" data-invoice-seller-address>${esc(seller.address)}</div>` : "") +
    (seller.taxId ? `<div class="muted" data-invoice-seller-taxid>Tax ID ${esc(seller.taxId)}</div>` : "") +
    (seller.billingEmail ? `<div class="muted" data-invoice-seller-email>${esc(seller.billingEmail)}</div>` : "") +
    `<div class="muted">Invoice</div></div>`;
  const paidSoFar = invoice.paidCents ?? 0;
  const refunded = invoice.refundedCents ?? 0;
  const money = (cents: number) => esc(formatCents(cents, invoice.currency));
  const taxCents = invoiceTaxCents(invoice.lines);
  const rows = invoice.lines
    .filter((l) => l.kind !== "tax")
    .map((l) => {
      // Quantity × price is shown only where it is a head count at a price.
      const seat = !l.kind || l.kind === "seats" || l.kind === "trial";
      return (
        "<tr><td>" +
        esc(l.description) +
        (l.citedDates.length ? `<div class="cited">Seat snapshot${l.citedDates.length === 1 ? "" : "s"}: ${esc(l.citedDates.join(", "))}</div>` : "") +
        `</td><td class="n">${seat ? esc(l.quantity) : ""}</td><td class="n">${seat ? money(l.unitCents) : ""}</td>` +
        `<td class="n">${money(l.amountCents)}</td></tr>`
      );
    })
    .join("");
  const taxLine = invoice.lines.find((l) => l.kind === "tax");
  const banner =
    invoice.status === "draft"
      ? '<div class="banner">DRAFT — not issued. This is the operator\'s working copy, not a request for payment.</div>'
      : invoice.status === "void"
        ? `<div class="banner">VOID${invoice.voidReason ? " — " + esc(invoice.voidReason) : ""}. Nothing is owed on this invoice.</div>`
        : "";
  const paid =
    invoice.status === "paid"
      ? `<div><div class="label">Paid</div>${esc(invoice.paidAt ? invoice.paidAt.toISOString().slice(0, 10) : "")}` +
        ` <span class="muted">(${invoice.paidSource === "stripe" ? "recorded by Stripe" : "recorded by DocTurn"}` +
        `${invoice.paidSource !== "stripe" && invoice.paidReference ? ", ref. " + esc(invoice.paidReference) : ""})</span></div>`
      : "";
  return (
    "<!doctype html>\n" +
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>Invoice ${esc(invoice.number)}</title><style>${STYLE}</style></head><body><main>` +
    `<div class="printhint">To save this invoice as a PDF, use your browser's Print command and choose "Save as PDF".</div>` +
    banner +
    `<header>${sellerBlock}` +
    `<div><h1 data-invoice-number>${esc(invoice.number)}</h1><span class="status" data-invoice-status>${esc(invoice.status)}</span></div></header>` +
    `<div class="grid">` +
    `<div><div class="label">Billed to</div><div data-invoice-org>${esc(ctx.orgName)}</div>` +
    (ctx.billingContactName ? `<div>${esc(ctx.billingContactName)}</div>` : "") +
    (ctx.billingContactEmail ? `<div class="muted">${esc(ctx.billingContactEmail)}</div>` : "") +
    `</div>` +
    `<div><div class="label">Period</div>${esc(invoice.periodStart)} to ${esc(invoice.periodEnd)}</div>` +
    `<div><div class="label">Issued</div>${invoice.issuedAt ? esc(invoice.issuedAt.toISOString().slice(0, 10)) : "Not issued"}</div>` +
    `<div><div class="label">Due</div>${invoice.dueOn ? esc(invoice.dueOn) : "—"}</div>` +
    (ctx.poNumber ? `<div><div class="label">PO number</div>${esc(ctx.poNumber)}</div>` : "") +
    paid +
    `</div>` +
    `<table><thead><tr><th>Description</th><th class="n">Accounts</th><th class="n">Per month</th><th class="n">Amount</th></tr></thead>` +
    `<tbody>${rows}</tbody><tfoot>` +
    `<tr><td colspan="3" class="n">Subtotal</td><td class="n" data-invoice-subtotal>${money(invoice.subtotalCents)}</td></tr>` +
    (taxLine ? `<tr><td colspan="3" class="n">${esc(taxLine.description)}</td><td class="n" data-invoice-tax>${money(taxCents)}</td></tr>` : "") +
    `<tr class="total"><td colspan="3" class="n">Total (${esc(invoice.currency)})</td><td class="n" data-invoice-total>${money(invoice.totalCents)}</td></tr>` +
    (invoice.status === "issued" && paidSoFar > 0
      ? `<tr><td colspan="3" class="n">Paid so far</td><td class="n" data-invoice-paid-so-far>${money(paidSoFar)}</td></tr>` +
        `<tr><td colspan="3" class="n"><b>Balance due</b></td><td class="n" data-invoice-balance><b>${money(invoice.totalCents - paidSoFar)}</b></td></tr>`
      : "") +
    (refunded > 0 ? `<tr><td colspan="3" class="n">Refunded or credited</td><td class="n" data-invoice-refunded>${money(refunded)}</td></tr>` : "") +
    `</tfoot></table>` +
    `<p class="note">Prices are per account per month, at the price in effect when this invoice was made. A period is charged as its whole months plus 1/30 of a month for each remaining day. ` +
    `Account counts come from the daily snapshots cited on each line.</p>` +
    // Nothing is owed on a void invoice, so it carries no payment instructions.
    (seller.paymentInstructions && invoice.status !== "void"
      ? `<div class="pay" data-invoice-payment-instructions><div class="label">How to pay</div><div class="pre">${esc(seller.paymentInstructions)}</div></div>`
      : "") +
    `</main></body></html>\n`
  );
}
