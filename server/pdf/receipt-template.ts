/**
 * The receipt template (receipt-template-spec.md): data → self-contained HTML for Chrome's PDF printer.
 * Pure and synchronous, so it is unit-tested without a browser. Layout follows the ypay receipts
 * (A4, RTL, measurements in pt) without any provider marks, seals or signature claims (D6).
 */
import type { CustomerLabel } from "../../shared/api-types.js";
import { formatDate, formatMoney } from "../../shared/format.js";
import { PAYMENT_METHOD_DEFS, paymentDetailSegments, type PaymentMethod } from "../../shared/payment-methods.js";
import { fontFaceCss, PDF_FONT_FAMILY } from "./fonts.js";

/** Stored on each issued receipt (receipts.template_version). Bump on any visible layout change. */
// 2: line breaks in "other" payment details are printed (they used to run together on one line); every
//    line of free text is its own direction isolate.
export const RECEIPT_TEMPLATE_VERSION = 2;

/**
 * draft: a preview. Number 000000, "(טיוטה)", a watermark and a footer notice on every page; never stored.
 * original: the one מקור, rendered once at issue (Step 5).
 * cancelled: the cancellation document (Step 8): the receipt as issued, titled "(מבוטלת)", with a
 *   "מבוטל" watermark, the cancellation date and reason under the header, and a footer notice. It is a
 *   separate document; the original is never re-rendered or changed.
 */
export type ReceiptVariant = "draft" | "original" | "cancelled";

export interface ReceiptImage {
  mime: "image/png" | "image/jpeg" | "image/svg+xml";
  data: Buffer;
}

export interface ReceiptPayment {
  method: PaymentMethod;
  /** 'YYYY-MM-DD' */
  date: string;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  reference: string | null;
  amountAgorot: number;
}

export interface ReceiptDocument {
  variant: ReceiptVariant;
  /** The receipt number; ignored for drafts, which always show 000000. */
  number: number | null;
  /** 'YYYY-MM-DD' */
  issueDate: string;
  business: { name: string; idLabel: string; businessId: string; phone: string | null; email: string };
  customerLabel: CustomerLabel;
  /** The only customer field printed (spec §C). */
  customerName: string;
  payments: ReceiptPayment[];
  withholdingAgorot: number;
  /** Printed in the "הערות:" row; the row is omitted when empty. The internal note is never part of this. */
  description: string | null;
  logo: ReceiptImage | null;
  signature: ReceiptImage | null;
  /** Required for the cancelled variant, forbidden otherwise: the cancellation date ('YYYY-MM-DD') and reason. */
  cancellation?: { date: string; reason: string } | null;
}

/** Page geometry in pt. Content box: x 31.2–564.1 (11 mm side margins), like the reference receipts. */
export const PAGE = {
  width: "210mm",
  height: "297mm",
  marginTop: 25,
  /** Pages 2+: room for the continuation header inside the printable area (≥ 5 mm from the edge). */
  marginTopContinuation: 40,
  marginBottom: 30,
  marginSide: 31.18,
} as const;

const DRAFT_NUMBER = "000000";
const DRAFT_NOTICE = "טיוטה לבדיקה בלבד · אינה קבלה";
const CANCELLED_NOTICE = "הודעת ביטול · הקבלה המקורית נשמרת ללא שינוי";

export function receiptNumberText(doc: ReceiptDocument): string {
  return doc.variant === "draft" ? DRAFT_NUMBER : String(doc.number);
}

export function copyLabel(doc: ReceiptDocument): string {
  return doc.variant === "draft" ? "טיוטה" : doc.variant === "cancelled" ? "מבוטלת" : "מקור";
}

/** "קבלה 800005 (מקור)" / "קבלה 000000 (טיוטה)" / "קבלה 800005 (מבוטלת)". Also the PDF title. */
export function receiptTitle(doc: ReceiptDocument): string {
  return `קבלה ${receiptNumberText(doc)} (${copyLabel(doc)})`;
}

export function receiptTotals(doc: ReceiptDocument): { totalAgorot: number; grossAgorot: number } {
  const totalAgorot = doc.payments.reduce((sum, p) => sum + p.amountAgorot, 0);
  return { totalAgorot, grossAgorot: totalAgorot + doc.withholdingAgorot };
}

function assertValid(doc: ReceiptDocument): void {
  const isAgorot = (n: number, min: number) => Number.isSafeInteger(n) && n >= min;
  if (doc.variant !== "draft" && !(doc.number && Number.isSafeInteger(doc.number) && doc.number > 0)) {
    throw new Error("receipt template: an original needs a receipt number");
  }
  if (doc.variant === "cancelled") {
    const c = doc.cancellation;
    if (!c || !c.reason.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(c.date)) throw new Error("receipt template: a cancellation needs a date and a reason");
  } else if (doc.cancellation) {
    throw new Error("receipt template: only the cancelled variant carries a cancellation");
  }
  if (doc.payments.length === 0) throw new Error("receipt template: at least one payment is required");
  if (!doc.payments.every((p) => isAgorot(p.amountAgorot, 1))) throw new Error("receipt template: invalid amount");
  if (!isAgorot(doc.withholdingAgorot, 0)) throw new Error("receipt template: invalid withholding");
  if (!doc.customerName.trim()) throw new Error("receipt template: customer name is required");
}

// ---------------------------------------------------------------------------------------------
// HTML helpers. Every piece of data goes through esc(); LTR runs are bidi-isolated (spec §4).
// ---------------------------------------------------------------------------------------------

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/** Isolated run whose direction follows its own first strong character (names, free text). */
const iso = (text: string) => `<bdi>${esc(text)}</bdi>`;
/** Isolated left-to-right run (numbers, dates, amounts, emails, phones, references). */
const ltr = (text: string) => `<bdi dir="ltr">${esc(text)}</bdi>`;
/**
 * Multi-line free text: one isolate per line, joined with <br>, so every line break is printed (also
 * where the cell has no `white-space: pre-line`) and each line takes its direction from its own text.
 */
export const isoLines = (text: string) => text.split(/\r?\n/).map(iso).join("<br>");

const imgSrc = (img: ReceiptImage) => `data:${img.mime};base64,${img.data.toString("base64")}`;

function partyRow(label: string, valueHtml: string, strong = false): string {
  return `<dt>${esc(label)}:</dt><dd${strong ? ' class="strong"' : ""}>${valueHtml}</dd>`;
}

function paymentRow(p: ReceiptPayment): string {
  const details = paymentDetailSegments(p.method, {
    bank_code: p.bankCode,
    branch: p.branch,
    account_number: p.accountNumber,
    payment_reference: p.reference,
  })
    .map((s) => (s.label ? `${esc(s.label)} ${ltr(s.value)}` : isoLines(s.value)))
    .join(" / ");
  return (
    `<tr class="payment">` +
    `<td>${esc(PAYMENT_METHOD_DEFS[p.method].label)}</td>` +
    `<td colspan="2" class="details">${details}</td>` +
    `<td class="nowrap">${ltr(formatDate(p.date))}</td>` +
    `<td class="money">${ltr(formatMoney(p.amountAgorot))}</td>` +
    `</tr>`
  );
}

function totalRow(label: string, agorot: number, cls: string): string {
  return (
    `<tr class="${cls}"><td colspan="2" class="spacer"></td>` +
    `<td colspan="2" class="total-label">${esc(label)}</td>` +
    `<td class="money">${ltr(formatMoney(agorot))}</td></tr>`
  );
}

const STYLE = `
@page { size: ${PAGE.width} ${PAGE.height}; margin-top: ${PAGE.marginTopContinuation}pt; }
@page :first { margin-top: ${PAGE.marginTop}pt; }
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: "${PDF_FONT_FAMILY}";
  font-size: 10pt;
  line-height: 12.5pt;
  color: #000;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
  font-kerning: normal;
}
bdi { unicode-bidi: isolate; }
.sheet {
  display: flex;
  flex-direction: column;
  /* One full page (less 1pt of rounding headroom), so the signature sits at the bottom of a
     one-page receipt; longer content simply flows onto more pages. */
  min-height: calc(${PAGE.height} - ${PAGE.marginTop + PAGE.marginBottom + 1}pt);
}
.head { display: grid; grid-template-columns: 1fr auto; grid-template-rows: 66pt auto auto; }
.logo-slot { grid-column: 2; grid-row: 1; display: flex; align-items: flex-start; justify-content: flex-end; padding-inline-end: 8.8pt; }
/* A fixed-height slot (the spec allows 54–80pt): SVGs without intrinsic size still render, and every logo
   sits in the same box, anchored to the top-left corner. */
.logo { display: block; height: 64pt; width: 170pt; object-fit: contain; object-position: left top; }
.title { grid-column: 1 / -1; grid-row: 2; margin: 0; font-size: 24pt; line-height: 30pt; font-weight: 700; }
.issued { grid-column: 1 / -1; grid-row: 3; margin: 3pt 0 0; }
.cancelled { grid-column: 1 / -1; grid-row: 4; margin: 8pt 0 0; padding: 6pt 8pt; border: 1.2pt solid #000; font-weight: 700; overflow-wrap: anywhere; }
.divider { border: 0; border-top: 1.6pt solid #DDE3E8; margin: 28pt 0 18pt; }
.parties { display: grid; grid-template-columns: 1fr 218pt; column-gap: 20pt; }
.party { display: grid; grid-template-columns: max-content 1fr; grid-auto-rows: minmax(16pt, auto); margin: 0; align-content: start; }
.party dt { font-weight: 700; min-width: 32pt; padding-inline-end: 12pt; }
.party dd { margin: 0; overflow-wrap: anywhere; }
.party dd.strong { font-weight: 700; }
table.payments {
  width: calc(100% - 8.8pt);
  margin-top: 30pt;
  border-collapse: collapse;
  table-layout: auto;
}
/* 100pt, not ypay's 120pt: Heebo is wider than FreeSans, and this keeps a full bank-transfer line on one row. */
.payments col.c-method { width: 100pt; }
.payments col.c-details-end { width: 60pt; }
.payments col.c-date { width: 80pt; }
.payments col.c-amount { width: 72pt; }
.payments th, .payments td { padding: 4pt 4pt; text-align: right; vertical-align: top; }
.payments thead th { font-weight: 700; border-top: 0.8pt solid #DDE3E8; border-bottom: 1.6pt solid #DDE3E8; }
.payments tr.payment td { background: #F7F7F7; }
.payments tr.payment + tr.payment td { border-top: 0.8pt solid #DDE3E8; }
.payments td.details { overflow-wrap: anywhere; }
.payments .nowrap, .payments .money { white-space: nowrap; }
.payments tr.total td:not(.spacer) { font-weight: 700; border-bottom: 1.6pt solid #DDE3E8; }
.payments tr.sub td:not(.spacer) { border-bottom: 0.8pt solid #DEDEDE; }
.payments tr.payment, .payments tbody.totals { break-inside: avoid; }
.notes { display: grid; grid-template-columns: 67pt 1fr; margin-top: 17pt; orphans: 2; widows: 2; }
.notes h2 { margin: 0; font-size: 10pt; font-weight: 700; text-decoration: underline; text-underline-offset: 2pt; }
.notes p { margin: 0; overflow-wrap: anywhere; }
.signature {
  margin-top: auto;
  padding-top: 24pt;
  display: flex;
  justify-content: flex-end;
  align-items: flex-end;
  gap: 4pt;
  font-size: 8pt;
  line-height: 10pt;
  break-inside: avoid;
}
.sig-line { width: 113.4pt; height: 54pt; border-bottom: 0.57pt solid #000; display: flex; align-items: flex-end; justify-content: center; }
.sig-line img { display: block; max-height: 50pt; max-width: 110pt; object-fit: contain; }
.sig-label { padding-bottom: 1pt; }
`;

/** A CSS string literal; "<" is escaped too, so data can never close the <style> element. */
function cssString(text: string): string {
  const escaped = text
    .replace(/[\\"]/g, (c) => `\\${c}`)
    .replace(/</g, "\\3C ")
    .replace(/[\r\n]+/g, " ");
  return `"${escaped}"`;
}

/** "קבלה 800008 (מקור) · Sample Studio": printed at the top of pages 2+ so a loose page can be traced. */
export function continuationHeaderText(doc: ReceiptDocument): string {
  return `${receiptTitle(doc)} · ${doc.business.name}`;
}

/**
 * The continuation header lives in the top page-margin box, so it can never overlap the content, and
 * :first removes it from page 1, which already has the full header.
 */
function continuationHeaderCss(doc: ReceiptDocument): string {
  return `@page {
  @top-right {
    content: ${cssString(continuationHeaderText(doc))};
    font-family: "${PDF_FONT_FAMILY}";
    font-size: 8pt;
    line-height: 10pt;
    color: #000;
    direction: rtl;
    unicode-bidi: plaintext;
    vertical-align: middle;
  }
}
@page :first { @top-right { content: none; } }`;
}

/** The page body. Footer (page numbering) is rendered separately; see renderReceiptFooter. */
export function renderReceiptHtml(doc: ReceiptDocument): string {
  assertValid(doc);
  const { totalAgorot, grossAgorot } = receiptTotals(doc);
  const b = doc.business;
  const description = doc.description?.trim();

  const businessRows = [
    partyRow("מאת", iso(b.name), true),
    partyRow(b.idLabel, ltr(b.businessId)),
    b.phone ? partyRow("טלפון", ltr(b.phone)) : "",
    partyRow("אימייל", ltr(b.email)),
  ].join("");

  // D3: the withholding rows appear only when withholding > 0.
  const totals = [
    totalRow('סה"כ', totalAgorot, "total"),
    doc.withholdingAgorot > 0 ? totalRow("ניכוי מס במקור", doc.withholdingAgorot, "sub") : "",
    doc.withholdingAgorot > 0 ? totalRow('סה"כ לפני ניכוי מס במקור', grossAgorot, "sub") : "",
  ].join("");

  return `<!doctype html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">
<title>${esc(receiptTitle(doc))}</title>
<style>
${fontFaceCss()}
${STYLE}
${continuationHeaderCss(doc)}
</style>
</head>
<body>
<main class="sheet">
<header class="head">
<div class="logo-slot">${doc.logo ? `<img class="logo" src="${imgSrc(doc.logo)}" alt="">` : ""}</div>
<h1 class="title">קבלה ${ltr(receiptNumberText(doc))} (${copyLabel(doc)})</h1>
<p class="issued">הופק ב: ${ltr(formatDate(doc.issueDate))}</p>
${doc.variant === "cancelled" && doc.cancellation ? `<p class="cancelled">קבלה זו בוטלה ב: ${ltr(formatDate(doc.cancellation.date))} · סיבת הביטול: ${isoLines(doc.cancellation.reason)}</p>` : ""}
</header>
<hr class="divider">
<section class="parties">
<dl class="party business">${businessRows}</dl>
<dl class="party customer">${partyRow(doc.customerLabel, iso(doc.customerName), true)}</dl>
</section>
<table class="payments">
<colgroup><col class="c-method"><col class="c-details"><col class="c-details-end"><col class="c-date"><col class="c-amount"></colgroup>
<thead><tr><th>אמצעי תשלום</th><th colspan="2">פרטים</th><th>תאריך</th><th>סכום</th></tr></thead>
<tbody>${doc.payments.map(paymentRow).join("")}</tbody>
<tbody class="totals">${totals}</tbody>
</table>
${description ? `<section class="notes"><h2>הערות:</h2><p>${isoLines(description)}</p></section>` : ""}
<footer class="signature">
<span class="sig-label">חתימה:</span>
<span class="sig-line">${doc.signature ? `<img src="${imgSrc(doc.signature)}" alt="">` : ""}</span>
</footer>
</main>
</body>
</html>`;
}

/**
 * Chrome's footer template, repeated on every page: "מסמך ממוחשב" on the right, "דף N מתוך M" on the
 * left (Chrome fills .pageNumber/.totalPages), and for drafts a notice in the centre plus the "טיוטה"
 * watermark. It is rendered in its own context, so it carries its own font and styles.
 *
 * The watermark is drawn here because the footer is painted whole, on top of the content, at the same
 * place on every page (297pt above the bottom edge, top ≈ 395pt). A watermark behind the content is
 * buried wherever dense text flows over it, which on continuation pages reads as a clipped word. On top
 * and translucent (#C8C8C8 at 42%), it shows as light grey (≈#E8E8E8) on paper and turns black text
 * under it dark grey (≈#545454, about 6:1 against the grey): the whole word stays visible over text,
 * and the text stays readable.
 */
export function renderReceiptFooter(doc: ReceiptDocument): string {
  return `<style>${fontFaceCss()}
.f { box-sizing: border-box; width: 100%; padding: 14pt ${PAGE.marginSide}pt 0; display: flex; justify-content: space-between;
  align-items: flex-start; font-family: "${PDF_FONT_FAMILY}"; font-size: 8pt; line-height: 10pt; color: #000;
  -webkit-print-color-adjust: exact; }
.f .draft { font-weight: 700; }
.wm { position: absolute; left: 0; right: 0; bottom: 297pt; text-align: center; font-family: "${PDF_FONT_FAMILY}";
  font-size: 150pt; line-height: 150pt; font-weight: 400; color: rgba(200, 200, 200, 0.42);
  -webkit-print-color-adjust: exact; print-color-adjust: exact; }
</style>
${doc.variant === "draft" ? `<div class="wm" aria-hidden="true">טיוטה</div>` : doc.variant === "cancelled" ? `<div class="wm" aria-hidden="true">מבוטל</div>` : ""}
<div class="f" dir="rtl" lang="he">
<span>מסמך ממוחשב</span>
${doc.variant === "draft" ? `<span class="draft">${esc(DRAFT_NOTICE)}</span>` : doc.variant === "cancelled" ? `<span class="draft">${esc(CANCELLED_NOTICE)}</span>` : ""}
<span>דף <span class="pageNumber"></span> מתוך <span class="totalPages"></span></span>
</div>`;
}
