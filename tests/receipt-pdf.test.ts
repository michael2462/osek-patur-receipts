/**
 * End-to-end PDF checks with the installed Chrome/Edge: page size, fonts, text layer, metadata,
 * page numbering, and the Settings template preview. Skipped when no browser is installed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromePdfRenderer, findBrowserExecutable } from "../server/pdf/renderer.js";
import { renderReceiptPdf } from "../server/pdf/receipt-pdf.js";
import type { ReceiptDocument } from "../server/pdf/receipt-template.js";
import { draftReceipt, longReceipt, minimalReceipt, overflowReceipt, typicalReceipt } from "./fixtures/receipts.js";
import { hasPdftotext, inspectPdf, mappedCharacters, pdftotext } from "./helpers/pdf.js";
import { testApp, TINY_PNG, VALID_SETTINGS } from "./helpers/app.js";

const browser = findBrowserExecutable(process.env.CHROME_PATH);

/**
 * True if one line holds every part, intact and in this order. Hebrew phrases and numbers must come out
 * whole and in reading order; where a tool puts a neutral (":", "/", "(") next to a number differs
 * between extractors (Xpdf, Poppler, PDFium), so separators between the parts aren't pinned.
 */
function lineWith(text: string, ...parts: string[]): boolean {
  return text.split(/\r?\n/).some((line) => {
    let at = 0;
    for (const part of parts) {
      const i = line.indexOf(part, at);
      if (i < 0) return false;
      at = i + part.length;
    }
    return true;
  });
}

describe.skipIf(!browser)("receipt PDF (Chrome/Edge)", () => {
  const renderer = new ChromePdfRenderer(browser);
  const pdfs = {} as Record<"typical" | "draft" | "minimal" | "long" | "overflow", Buffer>;
  const docs: Record<keyof typeof pdfs, ReceiptDocument> = {
    typical: typicalReceipt,
    draft: draftReceipt,
    minimal: minimalReceipt,
    long: longReceipt,
    overflow: overflowReceipt,
  };

  beforeAll(async () => {
    const createdAt = new Date("2026-10-14T09:30:00Z");
    for (const [name, doc] of Object.entries(docs)) {
      pdfs[name as keyof typeof pdfs] = await renderReceiptPdf(renderer, doc, createdAt);
    }
  }, 60_000);
  afterAll(() => renderer.close());

  it("is A4 portrait, one page for every ordinary receipt", () => {
    for (const name of ["typical", "draft", "minimal", "long"] as const) {
      const s = inspectPdf(pdfs[name]);
      expect(s.pageCount, name).toBe(1);
      const [x0, y0, w, h] = s.mediaBoxes[0]!;
      expect([x0, y0]).toEqual([0, 0]);
      // A4 is 595.28 × 841.89 pt; Chrome rounds the page size by up to 0.7 pt (0.25 mm).
      expect(Math.abs(w! - 595.28), `${name} width ${w}`).toBeLessThan(1);
      expect(Math.abs(h! - 841.89), `${name} height ${h}`).toBeLessThan(1);
    }
  });

  it("embeds only the bundled Heebo, Regular and Bold, each with a ToUnicode map", () => {
    for (const [name, pdf] of Object.entries(pdfs)) {
      const { fonts } = inspectPdf(pdf);
      expect(fonts.length, name).toBeGreaterThan(0);
      for (const f of fonts) {
        expect(f.baseFont, name).toMatch(/^[A-Z]{6}\+Heebo-(Regular|Bold)$/); // subset of Heebo, never a system font
        expect(f.embedded, `${name} ${f.baseFont}`).toBe(true);
        expect(f.hasToUnicode, `${name} ${f.baseFont}`).toBe(true);
      }
      expect(new Set(fonts.map((f) => f.baseFont.split("+")[1]))).toEqual(new Set(["Heebo-Regular", "Heebo-Bold"]));
    }
  });

  it("is a tagged Hebrew document whose RTL runs are marked for logical-order extraction", () => {
    const s = inspectPdf(pdfs.typical);
    expect(s.lang).toBe("he");
    expect(s.tagged).toBe(true);
    expect(s.reversedChars).toBe(true);
    expect(s.hasSignature).toBe(false); // no signature dictionary: nothing claims to be signed (D6)
  });

  it("maps every printed character back to Unicode, so it can be copied and searched", () => {
    const chars = mappedCharacters(pdfs.long);
    const printed = 'קבלה 800007 (מקור) הופק ב: לכבוד: עוסק פטור: אימייל: העברה בנקאית סה"כ ניכוי מס במקור ₪ 1,234,567.89 הערות: חתימה: מסמך ממוחשב דף מתוך';
    const missing = [...new Set(printed.replace(/\s/g, ""))].filter((c) => !chars.has(c));
    expect(missing).toEqual([]);
  });

  it("sets Title, Author and CreationDate", () => {
    expect(inspectPdf(pdfs.typical).info).toEqual({
      title: "קבלה 800005 (מקור)",
      author: "Sample Studio",
      creationDate: "D:20261014093000Z",
    });
    expect(inspectPdf(pdfs.draft).info.title).toBe("קבלה 000000 (טיוטה)");
  });

  it("numbers the pages of a receipt that overflows: דף N מתוך M on every page", () => {
    const s = inspectPdf(pdfs.overflow);
    expect(s.pageCount).toBeGreaterThan(1);
    expect(s.mediaBoxes).toHaveLength(s.pageCount);
    const text = pdftotext(pdfs.overflow);
    if (text === null) return;
    const pages = text.split("\f").filter((p) => p.trim());
    expect(pages).toHaveLength(s.pageCount);
    pages.forEach((page, i) => {
      expect(lineWith(page, "דף", String(i + 1), "מתוך", String(s.pageCount)), `page ${i + 1}`).toBe(true);
      expect(page).toContain("מסמך ממוחשב");
    });
  });

  describe.skipIf(!hasPdftotext)("multi-page documents", () => {
    // Three pages: the overflow receipt with a longer description, as a draft and as an original.
    const threePage = (variant: ReceiptDocument["variant"]): ReceiptDocument => ({
      ...overflowReceipt,
      variant,
      description: Array.from({ length: 130 }, (_, i) => `שורה ${i + 1}: פירוט עבודה לדוגמה לבדיקת עמודי המשך.`).join("\n"),
    });
    const pages = async (doc: ReceiptDocument) => {
      const pdf = await renderReceiptPdf(renderer, doc);
      return { count: inspectPdf(pdf).pageCount, text: pdftotext(pdf)!.split("\f").filter((p) => p.trim()) };
    };

    it("shows the continuation header (number + business) on every page after the first, and only there", async () => {
      const { count, text } = await pages(threePage("original"));
      expect(count).toBe(3);
      expect(text).toHaveLength(3);
      // Page 1 has the full header and no continuation line.
      expect(text[0]).toContain("Sample Studio for Design");
      expect(text[0]).not.toContain("·");
      for (const page of text.slice(1)) {
        expect(lineWith(page, "קבלה", "800008", "מקור")).toBe(true);
        expect(page).toContain("·");
        expect(page).toContain("Sample Studio for Design, Illustration & Interactive Media");
        expect(page).not.toContain("הופק ב"); // the first-page header isn't repeated
      }
      text.forEach((page, i) => expect(lineWith(page, "דף", String(i + 1), "מתוך", "3"), `page ${i + 1}`).toBe(true));
    }, 30_000);

    it("draws the whole draft watermark and the draft notice on every page", async () => {
      const { count, text } = await pages(threePage("draft"));
      expect(count).toBe(3);
      for (const [i, page] of text.entries()) {
        expect(page, `page ${i + 1} notice`).toContain("טיוטה לבדיקה בלבד · אינה קבלה");
        // Three per page: the watermark itself, the footer notice, and the title (page 1) or the
        // continuation header (pages 2+), both of which read "(טיוטה)".
        expect(page.match(/טיוטה/g)?.length ?? 0, `page ${i + 1} watermark`).toBeGreaterThanOrEqual(3);
        if (i > 0) expect(lineWith(page, "קבלה", "000000", "טיוטה")).toBe(true);
      }
    }, 30_000);
  });

  describe.skipIf(!hasPdftotext)("text layer as pdftotext reads it", () => {
    it("extracts Hebrew in logical reading order", () => {
      const text = pdftotext(pdfs.typical)!;
      const lines: string[][] = [
        ["קבלה", "800005", "מקור"],
        ["הופק ב", "14/10/2026"],
        ["עבור", 'לקוחה לדוגמה בע"מ'],
        ["בנק", "12", "סניף", "0345", "חשבון", "0067890123", "אסמכתא", "4455"],
        ["דף", "1", "מתוך", "1"],
        ["ליווי ועיצוב (חודש ספטמבר)"],
      ];
      for (const parts of lines) expect(lineWith(text, ...parts), parts.join(" ")).toBe(true);
      for (const phrase of [
        "Sample Studio", "עוסק פטור", "000000018", "studio@example.com", "אמצעי תשלום", "העברה בנקאית",
        "12/10/2026", "₪ 3,200.00", 'סה"כ', "הערות", "חתימה", "מסמך ממוחשב",
      ]) {
        expect(text, phrase).toContain(phrase);
      }
    });

    it("draft text says it is a draft and not a receipt; an original never says טיוטה", () => {
      const draft = pdftotext(pdfs.draft)!;
      expect(lineWith(draft, "קבלה", "000000", "טיוטה")).toBe(true);
      expect(draft).toContain("טיוטה לבדיקה בלבד · אינה קבלה");
      expect(draft).not.toContain("800005");
      expect(pdftotext(pdfs.typical)).not.toContain("טיוטה");
    });

    it("keeps long names and large amounts intact, and prints withholding rows only when set", () => {
      const long = pdftotext(pdfs.long)!;
      expect(long).toContain("₪ 1,234,567.89");
      expect(long).toContain("ניכוי מס במקור");
      expect(long).toContain("₪ 1,246,912.89");
      expect(long).toContain("Sample Studio for Design, Illustration & Interactive");
      expect(long).toContain("העמותה הישראלית לקידום חינוך");
      const minimal = pdftotext(pdfs.minimal)!;
      expect(minimal).not.toContain("ניכוי מס במקור");
      expect(minimal).not.toContain("הערות");
      expect(minimal).not.toContain("טלפון");
    });

    it("never contains a signature claim", () => {
      for (const pdf of Object.values(pdfs)) expect(pdftotext(pdf)).not.toMatch(/חתום דיגיטלית|חתימה דיגיטלית|חתום אלקטרונית/);
    });
  });
});

describe.skipIf(!browser)("GET /api/receipts/template-preview.pdf", () => {
  it("renders a draft from the saved settings and logo, and uses no receipt number", async () => {
    const t = testApp();
    try {
      await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
      await t.app.inject({ method: "PUT", url: "/api/settings/logo", payload: TINY_PNG, headers: { "content-type": "image/png" } });
      const before = (await t.app.inject({ method: "GET", url: "/api/health" })).json().nextReceiptNumber;

      const res = await t.app.inject({ method: "GET", url: "/api/receipts/template-preview.pdf" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      expect(res.headers["cache-control"]).toBe("no-store");
      const pdf = res.rawPayload;
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
      const s = inspectPdf(pdf);
      expect(s.info.title).toBe("קבלה 000000 (טיוטה)");
      expect(s.info.author).toBe(VALID_SETTINGS.businessName);
      expect(pdf.includes(Buffer.from("/Subtype /Image"))).toBe(true); // the logo

      const text = pdftotext(pdf);
      if (text !== null) {
        expect(text).toContain(VALID_SETTINGS.businessName);
        expect(text).toContain("לקוח לדוגמה");
        expect(text).toContain("טיוטה לבדיקה בלבד · אינה קבלה");
      }
      // Nothing was issued: the counter didn't move and no receipt row exists.
      expect((await t.app.inject({ method: "GET", url: "/api/health" })).json().nextReceiptNumber).toBe(before);
      expect(t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(0);
    } finally {
      await t.cleanup();
    }
  }, 30_000);

  it("shows placeholders while business details are still empty", async () => {
    const t = testApp();
    try {
      const res = await t.app.inject({ method: "GET", url: "/api/receipts/template-preview.pdf" });
      expect(res.statusCode).toBe(200);
      const text = pdftotext(res.rawPayload);
      if (text !== null) expect(text).toContain("[שם העסק]");
    } finally {
      await t.cleanup();
    }
  }, 30_000);
});

describe("PDF renderer without a browser", () => {
  it("fails with a clear 503 instead of crashing", async () => {
    const t = testApp();
    try {
      const { buildApp } = await import("../server/app.js");
      const app = buildApp({ db: t.db, files: t.files, pdf: new ChromePdfRenderer(null) });
      const res = await app.inject({ method: "GET", url: "/api/receipts/template-preview.pdf" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: "pdf_unavailable" });
      await app.close();
    } finally {
      await t.cleanup();
    }
  });

  it("finds no executable for a CHROME_PATH that doesn't exist", () => {
    expect(findBrowserExecutable("C:/nope/chrome.exe")).toBeNull();
  });
});
