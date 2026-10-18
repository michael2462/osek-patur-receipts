/**
 * Minimal, dependency-free PDF inspection for tests of Chrome's output (classic xref, uncompressed
 * object dictionaries, Flate content streams). Not a general PDF parser.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

/** The file with stream bodies blanked out, so dictionary regexes never match binary data. */
function dictionaries(pdf: Buffer): string {
  return pdf.toString("latin1").replace(/stream\r?\n[\s\S]*?endstream/g, "stream endstream");
}

function decodeTextString(raw: string): string {
  const hex = /^<FEFF([0-9A-Fa-f]*)>$/.exec(raw.trim());
  if (hex) return String.fromCharCode(...(hex[1]!.match(/.{4}/g) ?? []).map((h) => parseInt(h, 16)));
  return raw.trim().replace(/^\(|\)$/g, "");
}

export interface PdfFont {
  baseFont: string;
  subtype: string;
  embedded: boolean;
  hasToUnicode: boolean;
}

export interface PdfStructure {
  pageCount: number;
  mediaBoxes: number[][];
  fonts: PdfFont[];
  lang: string | null;
  tagged: boolean;
  /** RTL runs marked as visually ordered, so readers recover logical order (PDF 1.5, §14.8.2.3.3). */
  reversedChars: boolean;
  info: { title: string | null; author: string | null; creationDate: string | null };
  /** A signature field or signature dictionary: these receipts must never contain one. */
  hasSignature: boolean;
}

export function inspectPdf(pdf: Buffer): PdfStructure {
  const d = dictionaries(pdf);
  const objects = new Map<string, string>();
  for (const m of d.matchAll(/(\d+) 0 obj\s*([\s\S]*?)endobj/g)) objects.set(m[1]!, m[2]!);
  const deref = (ref: string | undefined) => (ref ? objects.get(ref) ?? "" : "");

  const fonts: PdfFont[] = [];
  for (const body of objects.values()) {
    if (!/\/Type\s*\/Font\b/.test(body) || /\/Subtype\s*\/CIDFontType/.test(body)) continue;
    const subtype = /\/Subtype\s*\/(\w+)/.exec(body)?.[1] ?? "";
    const baseFont = /\/BaseFont\s*\/([^\s/>]+)/.exec(body)?.[1] ?? "";
    // Type0 fonts keep their descriptor on the descendant CIDFont.
    const descendant = deref(/\/DescendantFonts\s*\[\s*(\d+) 0 R/.exec(body)?.[1]);
    const descriptor = deref(/\/FontDescriptor\s+(\d+) 0 R/.exec(descendant || body)?.[1]);
    fonts.push({
      baseFont,
      subtype,
      embedded: /\/FontFile[23]?\s+\d+ 0 R/.test(descriptor),
      hasToUnicode: /\/ToUnicode\s+\d+ 0 R/.test(body),
    });
  }

  // The last trailer wins (incremental updates append a newer one).
  const infoRef = [...d.matchAll(/trailer\s*<<([\s\S]*?)>>/g)].map((m) => /\/Info\s+(\d+) 0 R/.exec(m[1]!)?.[1]).pop();
  const info = deref(infoRef);
  const field = (name: string) => {
    const m = new RegExp(`/${name}\\s*(<[0-9A-Fa-f]*>|\\((?:\\\\.|[^\\\\)])*\\))`).exec(info);
    return m ? decodeTextString(m[1]!) : null;
  };

  return {
    pageCount: [...objects.values()].filter((b) => /\/Type\s*\/Page\b(?!s)/.test(b)).length,
    mediaBoxes: [...d.matchAll(/\/MediaBox\s*\[([^\]]*)\]/g)].map((m) => m[1]!.trim().split(/\s+/).map(Number)),
    fonts,
    lang: /\/Lang\s*\(([^)]*)\)/.exec(d)?.[1] ?? null,
    tagged: /\/StructTreeRoot\s+\d+ 0 R/.test(d) && /\/Marked\s+true/.test(d),
    reversedChars: inflatedStreams(pdf).some((s) => s.includes("/ReversedChars")),
    info: { title: field("Title"), author: field("Author"), creationDate: field("CreationDate") },
    hasSignature: /\/FT\s*\/Sig\b|\/Type\s*\/Sig\b|\/ByteRange\s*\[/.test(d),
  };
}

function inflatedStreams(pdf: Buffer): string[] {
  const out: string[] = [];
  const text = pdf.toString("latin1");
  for (const m of text.matchAll(/stream\r?\n/g)) {
    const start = m.index! + m[0].length;
    const end = text.indexOf("endstream", start);
    try {
      out.push(zlib.inflateSync(pdf.subarray(start, end)).toString("latin1"));
    } catch {
      // not Flate (font programs are, images may not be): skip
    }
  }
  return out;
}

/** Every character any ToUnicode CMap maps to: what copy/paste and search can produce. */
export function mappedCharacters(pdf: Buffer): Set<string> {
  const chars = new Set<string>();
  const fromHex = (hex: string) => String.fromCharCode(...(hex.match(/.{4}/g) ?? []).map((h) => parseInt(h, 16)));
  for (const s of inflatedStreams(pdf)) {
    if (!s.includes("begincmap")) continue;
    for (const block of s.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const m of block[1]!.matchAll(/<[0-9A-Fa-f]+>\s*<([0-9A-Fa-f]+)>/g)) for (const c of fromHex(m[1]!)) chars.add(c);
    }
    for (const block of s.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const m of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const count = parseInt(m[2]!, 16) - parseInt(m[1]!, 16);
        const first = parseInt(m[3]!, 16);
        for (let i = 0; i <= count; i++) chars.add(String.fromCharCode(first + i));
      }
    }
  }
  return chars;
}

const pdftotextAvailable = spawnSync("pdftotext", ["-v"], { encoding: "utf8" }).error === undefined;

/**
 * Text as an extraction tool reads it (pdftotext from Xpdf or Poppler), with bidi control characters
 * removed so the result can be compared with plain strings. null when pdftotext isn't installed.
 */
export function pdftotext(pdf: Buffer): string | null {
  if (!pdftotextAvailable) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-pdf-"));
  try {
    const file = path.join(dir, "r.pdf");
    fs.writeFileSync(file, pdf);
    const r = spawnSync("pdftotext", ["-enc", "UTF-8", file, path.join(dir, "r.txt")], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`pdftotext failed: ${r.stderr}`);
    return fs.readFileSync(path.join(dir, "r.txt"), "utf8").replace(/[‎‏‪-‮⁦-⁩]/g, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const hasPdftotext = pdftotextAvailable;
