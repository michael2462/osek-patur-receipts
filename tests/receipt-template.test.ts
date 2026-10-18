import { describe, expect, it } from "vitest";
import {
  continuationHeaderText,
  esc,
  receiptTitle,
  receiptTotals,
  renderReceiptFooter,
  renderReceiptHtml,
  type ReceiptDocument,
} from "../server/pdf/receipt-template.js";
import { setPdfInfo } from "../server/pdf/pdf-info.js";
import { paymentDetailSegments } from "../shared/payment-methods.js";
import { draftReceipt, longReceipt, minimalReceipt, overflowReceipt, typicalReceipt } from "./fixtures/receipts.js";
import { inspectPdf } from "./helpers/pdf.js";

/** Visible text only: no tags, no <style>, entities decoded. */
function visibleText(html: string): string {
  return html
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const SIGNATURE_CLAIMS = ["חתום דיגיטלית", "חתימה דיגיטלית", "חתום אלקטרונית", "חתימה אלקטרונית", "חתימה מאובטחת"];

describe("receipt template: content", () => {
  it("prints the header, parties, payment, totals and notes of a typical receipt", () => {
    const html = renderReceiptHtml(typicalReceipt);
    const text = visibleText(html);
    expect(html).toMatch(/^<!doctype html>\s*<html lang="he" dir="rtl">/);
    expect(text).toContain("קבלה 800005 (מקור)");
    expect(text).toContain("הופק ב: 14/10/2026");
    expect(text).toContain("מאת:Sample Studio");
    expect(text).toContain("עוסק פטור:000000018");
    expect(text).toContain("טלפון:050-0000000");
    expect(text).toContain("אימייל:studio@example.com");
    expect(text).toContain('עבור:לקוחה לדוגמה בע"מ');
    expect(text).toContain("העברה בנקאית");
    expect(text).toContain("בנק 12 / סניף 0345 / חשבון 0067890123 / אסמכתא 4455");
    expect(text).toContain("12/10/2026");
    expect(text).toContain("₪ 3,200.00");
    expect(text).toContain('סה"כ');
    expect(text).toContain("הערות:");
    expect(text).toContain("ליווי ועיצוב (חודש ספטמבר)");
    expect(text).toContain("חתימה:");
    expect(html).toContain('<img class="logo" src="data:image/svg+xml;base64,');
    // Headers in RTL reading order: אמצעי תשלום, פרטים, תאריך, סכום.
    expect(text).toMatch(/אמצעי תשלום\s*פרטים\s*תאריך\s*סכום/);
  });

  it("uses the business details and customer label exactly as given (no ypay abbreviations)", () => {
    const text = visibleText(renderReceiptHtml({ ...typicalReceipt, customerLabel: "לכבוד" }));
    expect(text).toContain("לכבוד:");
    expect(text).not.toContain("עבור:");
    expect(text).not.toContain("ע.פ.");
  });

  it("omits every optional row when the data is missing", () => {
    const html = renderReceiptHtml(minimalReceipt);
    const text = visibleText(html);
    expect(text).not.toContain("טלפון");
    expect(text).not.toContain("הערות");
    expect(text).not.toContain("ניכוי מס במקור");
    expect(html).not.toContain('class="logo"');
    expect(html).not.toContain("<img");
    expect(text).toContain("מזומן");
    // Cash has no details: the cell is empty, never a bare label.
    expect(html).toContain('<td colspan="2" class="details"></td>');
    // A whitespace-only description counts as empty.
    expect(visibleText(renderReceiptHtml({ ...minimalReceipt, description: "  \n " }))).not.toContain("הערות");
  });

  it("shows the withholding rows only when withholding > 0 (D3), with gross = total + withholding", () => {
    expect(visibleText(renderReceiptHtml(typicalReceipt))).not.toContain("ניכוי מס במקור");
    const text = visibleText(renderReceiptHtml(longReceipt));
    expect(receiptTotals(longReceipt)).toEqual({ totalAgorot: 123_456_789, grossAgorot: 124_691_289 });
    expect(text).toMatch(/סה"כ\s*₪ 1,234,567\.89/);
    expect(text).toMatch(/ניכוי מס במקור\s*₪ 12,345\.00/);
    expect(text).toMatch(/סה"כ לפני ניכוי מס במקור\s*₪ 1,246,912\.89/);
  });

  it("sums several payments into the total and prints each method's own details", () => {
    const text = visibleText(renderReceiptHtml(overflowReceipt));
    expect(text).toContain("בנק 20 / סניף 0500 / חשבון 123456 / מספר צ'ק 000777");
    expect(text).toContain("אסמכתא BIT-55501");
    expect(text).toContain("שובר מתנה מס׳ 12/34");
    expect(text).toMatch(/סה"כ\s*₪ 1,499\.50/);
  });

  it("never prints a signature claim (D6), with or without a signature image", () => {
    for (const doc of [typicalReceipt, draftReceipt, minimalReceipt, longReceipt]) {
      const all = visibleText(renderReceiptHtml(doc)) + visibleText(renderReceiptFooter(doc));
      for (const claim of SIGNATURE_CLAIMS) expect(all).not.toContain(claim);
    }
    expect(renderReceiptHtml(longReceipt)).toMatch(/<span class="sig-line"><img src="data:image\/svg\+xml;base64,/);
  });

  it("has no provider attribution", () => {
    const all = visibleText(renderReceiptHtml(typicalReceipt)) + visibleText(renderReceiptFooter(typicalReceipt));
    expect(all).not.toMatch(/הופק באמצעות|הופק על ידי|הופק במערכת|ypay|invoice4u|yeshinvoice|tcpdf|chrome/i);
  });
});

describe("receipt template: drafts can't pass for issued receipts", () => {
  it("marks a draft with 000000, (טיוטה), a watermark and a footer notice on every page", () => {
    const html = renderReceiptHtml({ ...draftReceipt, number: 800123 });
    const text = visibleText(html);
    expect(receiptTitle(draftReceipt)).toBe("קבלה 000000 (טיוטה)");
    expect(text).toContain("קבלה 000000 (טיוטה)");
    expect(text).not.toContain("800123"); // a draft never shows a real number
    expect(text).not.toContain("(מקור)");
    expect(html).toContain("<title>קבלה 000000 (טיוטה)</title>");
    // Watermark and notice live in Chrome's footer template, which is painted whole on every page.
    const footer = renderReceiptFooter(draftReceipt);
    expect(footer).toContain('<div class="wm" aria-hidden="true">טיוטה</div>');
    expect(footer).toMatch(/\.wm \{ position: absolute;[^}]*bottom: 297pt;/); // same place on every page
    expect(footer).toMatch(/\.wm \{[^}]*color: rgba\(200, 200, 200, 0\.42\);[^}]*print-color-adjust: exact;/);
    expect(visibleText(footer)).toContain("טיוטה לבדיקה בלבד · אינה קבלה");
    expect(html).not.toContain('class="wm"'); // not in the page body, where continuation pages clip it
  });

  it("an original has none of the draft marks", () => {
    const html = renderReceiptHtml(typicalReceipt);
    const footer = renderReceiptFooter(typicalReceipt);
    expect(html + footer).not.toContain("טיוטה");
    expect(footer).not.toContain('class="wm"');
  });

  it("refuses an original without a number and other invalid data", () => {
    const bad: Partial<ReceiptDocument>[] = [
      { number: null },
      { payments: [] },
      { payments: [{ ...typicalReceipt.payments[0]!, amountAgorot: 0 }] },
      { payments: [{ ...typicalReceipt.payments[0]!, amountAgorot: 12.5 }] },
      { withholdingAgorot: -1 },
      { customerName: "  " },
    ];
    for (const patch of bad) expect(() => renderReceiptHtml({ ...typicalReceipt, ...patch })).toThrow();
  });
});

describe("receipt template: continuation pages", () => {
  it("puts receipt number and business name in the top margin of pages 2+, never page 1", () => {
    expect(continuationHeaderText(typicalReceipt)).toBe("קבלה 800005 (מקור) · Sample Studio");
    expect(continuationHeaderText(draftReceipt)).toBe("קבלה 000000 (טיוטה) · Sample Studio");
    const html = renderReceiptHtml(typicalReceipt);
    // A page-margin box: it can't overlap content, and :first removes it from page 1.
    expect(html).toMatch(/@page \{\s*@top-right \{\s*content: "קבלה 800005 \(מקור\) · Sample Studio";[^}]*font-size: 8pt;/);
    expect(html).toContain("@page :first { @top-right { content: none; } }");
    // Pages 2+ get a 40pt top margin for it; page 1 keeps the approved 25pt.
    expect(html).toMatch(/@page \{ size: 210mm 297mm; margin-top: 40pt; \}\s*@page :first \{ margin-top: 25pt; \}/);
  });

  it("escapes the business name inside the CSS string, so it can't break out of the stylesheet", () => {
    const html = renderReceiptHtml({ ...typicalReceipt, business: { ...typicalReceipt.business, name: 'A "B" \\ </style><script>x</script>\nC' } });
    expect(html).toContain('content: "קבלה 800005 (מקור) · A \\"B\\" \\\\ \\3C /style>\\3C script>x\\3C /script> C";');
    expect(html).not.toContain("</style><script>");
    expect(html.match(/<\/style>/g)).toHaveLength(1);
  });
});

describe("receipt template: RTL and safety", () => {
  it("isolates LTR runs (numbers, dates, amounts, email, phone) and names", () => {
    const html = renderReceiptHtml(typicalReceipt);
    for (const ltr of ["800005", "14/10/2026", "000000018", "050-0000000", "studio@example.com", "₪ 3,200.00", "0067890123"]) {
      expect(html).toContain(`<bdi dir="ltr">${ltr}</bdi>`);
    }
    expect(html).toContain("<bdi>Sample Studio</bdi>");
    expect(html).toContain("<bdi>לקוחה לדוגמה בע&quot;מ</bdi>");
  });

  it("gives each line of multi-line free text its own direction", () => {
    const html = renderReceiptHtml({
      ...typicalReceipt,
      description: 'Website redesign\nשעות עבודה: 12, תעריף 150 ש"ח\nחודש 09/2026',
      payments: [{ ...typicalReceipt.payments[0]!, method: "other", bankCode: null, branch: null, accountNumber: null, reference: "שורה ראשונה\nLine two 123" }],
    });
    expect(html).toContain("<p><bdi>Website redesign</bdi><br><bdi>שעות עבודה: 12, תעריף 150 ש&quot;ח</bdi><br><bdi>חודש 09/2026</bdi></p>");
    expect(html).toContain("<bdi>שורה ראשונה</bdi><br><bdi>Line two 123</bdi>");
  });

  it("escapes all data, so names can't inject markup", () => {
    const html = renderReceiptHtml({
      ...typicalReceipt,
      customerName: `<script>alert(1)</script>"'&`,
      description: `<img src=x onerror=alert(1)>`,
      business: { ...typicalReceipt.business, name: "A & B <Studio>" },
    });
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(html).toContain("A &amp; B &lt;Studio&gt;");
    expect(esc(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
  });

  it("loads nothing from outside the document (CSP: data: fonts and images only, no scripts)", () => {
    const html = renderReceiptHtml(typicalReceipt);
    expect(html).toContain(`content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'"`);
    expect(html).not.toMatch(/(src|href)="https?:/);
    expect(html).toMatch(/@font-face\{font-family:"ReceiptHeebo";font-style:normal;font-weight:400;.*src:url\(data:font\/woff2;base64,/);
    expect(html).toMatch(/font-weight:700;/);
  });
});

describe("payment detail segments", () => {
  it("drops empty fields and labels each value", () => {
    expect(paymentDetailSegments("bank_transfer", { bank_code: "12", branch: " ", account_number: null, payment_reference: "4455" })).toEqual([
      { label: "בנק", value: "12" },
      { label: "אסמכתא", value: "4455" },
    ]);
  });

  it("prints 'other' as free text, ignores fields a method doesn't use, and gives cash nothing", () => {
    expect(paymentDetailSegments("other", { payment_reference: "שובר" })).toEqual([{ label: null, value: "שובר" }]);
    expect(paymentDetailSegments("bit", { bank_code: "10", payment_reference: "77" })).toEqual([{ label: "אסמכתא", value: "77" }]);
    expect(paymentDetailSegments("cash", { payment_reference: "x" })).toEqual([]);
  });
});

describe("PDF document info", () => {
  // A tiny classic-xref PDF, shaped like Chrome's output.
  function tinyPdf(): Buffer {
    const parts = ["%PDF-1.4\n"];
    const offsets: number[] = [];
    const add = (s: string) => (offsets.push(Buffer.byteLength(parts.join(""), "latin1")), parts.push(s));
    add("1 0 obj\n<</Title (old) /Creator (x)>>\nendobj\n");
    add("2 0 obj\n<</Type /Catalog /Pages 3 0 R>>\nendobj\n");
    add("3 0 obj\n<</Type /Pages /Count 0 /Kids []>>\nendobj\n");
    const xref = Buffer.byteLength(parts.join(""), "latin1");
    parts.push(`xref\n0 4\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
    parts.push(`trailer\n<</Size 4\n/Root 2 0 R\n/Info 1 0 R>>\nstartxref\n${xref}\n%%EOF`);
    return Buffer.from(parts.join(""), "latin1");
  }

  it("appends an incremental update with Hebrew Title, Author and CreationDate, keeping the original bytes", () => {
    const original = tinyPdf();
    const out = setPdfInfo(original, { title: "קבלה 800005 (מקור)", author: "Sample Studio", createdAt: new Date("2026-10-14T09:30:05Z") });
    expect(out.subarray(0, original.length).equals(original)).toBe(true);
    expect(inspectPdf(out).info).toEqual({ title: "קבלה 800005 (מקור)", author: "Sample Studio", creationDate: "D:20261014093005Z" });
    // The new xref entry points at the new Info object, and the trailer chains to the old xref.
    const text = out.toString("latin1");
    const entry = Number(/xref\n4 1\n(\d{10}) 00000 n \n/.exec(text)![1]);
    expect(text.slice(entry, entry + 10)).toBe("4 0 obj\n<<");
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 4)).toBe("xref");
    expect(text).toMatch(/\/Prev \d+ >>/);
  });

  it("leaves a file it can't safely update untouched", () => {
    const weird = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\nstartxref\n9\n%%EOF\n", "latin1");
    expect(setPdfInfo(weird, { title: "t", author: "a", createdAt: new Date() }).equals(weird)).toBe(true);
  });
});
