/**
 * The desktop app prints receipts with Electron's own Chromium (desktop/pdf-renderer.ts), not with the
 * installed Chrome/Edge the browser setup uses. This renders the same fixtures with both and requires
 * the same result: page size, page count, fonts, metadata and the text as a reader extracts it, for
 * ordinary, draft, multi-page and cancellation documents. Run with `npm run test:desktop`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderReceiptPdf } from "../../server/pdf/receipt-pdf.js";
import { receiptTitle } from "../../server/pdf/receipt-template.js";
import { ChromePdfRenderer, findBrowserExecutable } from "../../server/pdf/renderer.js";
import { hasPdftotext, inspectPdf, pdftotext } from "../helpers/pdf.js";
import { removeDir } from "../helpers/app.js";
import { RENDER_FIXTURES } from "./render-fixtures.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const work = path.join(root, "build", "desktop-test", "electron-pdf");
const browser = findBrowserExecutable(process.env.CHROME_PATH);
const names = Object.keys(RENDER_FIXTURES);
const electronPdf: Record<string, Buffer> = {};
const chromePdf: Record<string, Buffer> = {};

beforeAll(async () => {
  removeDir(work);
  fs.mkdirSync(path.join(work, "out"), { recursive: true });
  await build({
    entryPoints: [path.join(import.meta.dirname, "electron-render.harness.ts")],
    outfile: path.join(work, "harness.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["electron", "puppeteer-core", "better-sqlite3"],
    banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
    logLevel: "warning",
  });
  const electron = createRequire(import.meta.url)("electron") as unknown as string;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(electron, [path.join(work, "harness.mjs"), path.join(work, "out")], { env, encoding: "utf8", timeout: 120_000 });
  if (r.status !== 0) throw new Error(`Electron render failed (${r.status}): ${r.stderr || r.stdout || r.error}`);
  for (const name of names) electronPdf[name] = fs.readFileSync(path.join(work, "out", `${name}.pdf`));

  if (browser) {
    const chrome = new ChromePdfRenderer(browser);
    try {
      for (const [name, doc] of Object.entries(RENDER_FIXTURES)) {
        chromePdf[name] = await renderReceiptPdf(chrome, doc, new Date("2026-10-14T09:30:00Z"));
      }
    } finally {
      await chrome.close();
    }
  }
}, 180_000);
afterAll(() => removeDir(work));

describe("receipt PDF printed by Electron (desktop app)", () => {
  it("is A4, with the expected number of pages", () => {
    const expected: Record<string, number> = { threePageOriginal: 3, threePageDraft: 3 };
    for (const name of names) {
      const s = inspectPdf(electronPdf[name]!);
      if (name !== "overflow") expect(s.pageCount, name).toBe(expected[name] ?? 1);
      expect(s.mediaBoxes, name).toHaveLength(s.pageCount);
      for (const [x0, y0, w, h] of s.mediaBoxes) {
        expect([x0, y0]).toEqual([0, 0]);
        expect(Math.abs(w! - 595.28), `${name} width ${w}`).toBeLessThan(1);
        expect(Math.abs(h! - 841.89), `${name} height ${h}`).toBeLessThan(1);
      }
    }
  });

  it("embeds only the bundled Heebo, with a text layer, in Hebrew, tagged, titled and never signed", () => {
    for (const name of names) {
      const s = inspectPdf(electronPdf[name]!);
      expect(s.fonts.length, name).toBeGreaterThan(0);
      for (const f of s.fonts) {
        expect(f.baseFont, name).toMatch(/^[A-Z]{6}\+Heebo-(Regular|Bold)$/);
        expect(f.embedded, `${name} ${f.baseFont}`).toBe(true);
        expect(f.hasToUnicode, `${name} ${f.baseFont}`).toBe(true);
      }
      expect(s.lang, name).toBe("he");
      expect(s.tagged, name).toBe(true);
      expect(s.reversedChars, name).toBe(true);
      expect(s.hasSignature, name).toBe(false);
      expect(s.info.title, name).toBe(receiptTitle(RENDER_FIXTURES[name]!));
    }
  });

  describe.skipIf(!hasPdftotext)("text, as a reader extracts it", () => {
    const pages = (name: string) => pdftotext(electronPdf[name]!)!.split("\f").filter((p) => p.trim());

    it("numbers every page and repeats the draft watermark and notice on each", () => {
      const original = pages("threePageOriginal");
      expect(original).toHaveLength(3);
      original.forEach((p, i) => expect(p.replace(/\s+/g, " "), `page ${i + 1}`).toMatch(new RegExp(`דף\\s*${i + 1}\\s*מתוך\\s*3`)));
      const draft = pages("threePageDraft");
      expect(draft).toHaveLength(3);
      for (const p of draft) expect(p).toContain("טיוטה לבדיקה בלבד · אינה קבלה");
    });

    it("prints the cancellation document's notice, date and reason", () => {
      const [p] = pages("cancelled");
      // Where an extractor puts the parentheses next to the number differs; the parts and their order don't.
      expect(p).toMatch(/קבלה[^\n]*800005[^\n]*מבוטלת/);
      expect(p).toContain("19/10/2026");
      expect(p).toContain("טעות בסכום (בדיקה)");
      expect(p).toContain("הודעת ביטול · הקבלה המקורית נשמרת ללא שינוי");
    });
  });

  describe.skipIf(!browser)("same output as the installed Chrome/Edge", () => {
    it("has the same pages, page size and fonts", () => {
      for (const name of names) {
        const e = inspectPdf(electronPdf[name]!);
        const c = inspectPdf(chromePdf[name]!);
        expect(e.pageCount, name).toBe(c.pageCount);
        expect(e.mediaBoxes, name).toEqual(c.mediaBoxes);
        expect(e.fonts.map((f) => f.baseFont.slice(7)).sort(), name).toEqual(c.fonts.map((f) => f.baseFont.slice(7)).sort());
      }
    });

    it.skipIf(!hasPdftotext)("extracts the same text", () => {
      const words = (pdf: Buffer) => pdftotext(pdf)!.split(/\s+/).filter(Boolean);
      for (const name of names) expect(words(electronPdf[name]!), name).toEqual(words(chromePdf[name]!));
    });
  });
});
