/**
 * Sets the PDF document information (Title, Author, CreationDate) with a standard incremental update:
 * a new Info object, an xref section for it and a trailer that points back to the original (/Prev).
 * The bytes Chrome wrote are kept unchanged in front. Chrome only sets the title, from <title>.
 */

export interface PdfInfo {
  title: string;
  author: string;
  createdAt: Date;
}

/** UTF-16BE hex string with BOM: the PDF encoding for non-Latin text strings. */
function pdfTextString(text: string): string {
  let hex = "FEFF";
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return `<${hex}>`;
}

/** D:YYYYMMDDHHmmSSZ (UTC). */
function pdfDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `(D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z)`;
}

export function setPdfInfo(pdf: Buffer, info: PdfInfo): Buffer {
  // The last trailer and startxref (latin1 keeps byte offsets equal to string offsets).
  const tail = pdf.subarray(Math.max(0, pdf.length - 4096)).toString("latin1");
  const startxref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  const trailer = [...tail.matchAll(/trailer\s*<<([\s\S]*?)>>\s*startxref/g)].pop();
  const size = trailer && /\/Size\s+(\d+)/.exec(trailer[1]!);
  const root = trailer && /\/Root\s+(\d+\s+\d+\s+R)/.exec(trailer[1]!);
  if (!startxref || !size || !root) {
    // A cross-reference stream (not what Chrome writes today): keep Chrome's own Info rather than risk the file.
    return pdf;
  }
  const id = /\/ID\s*(\[[^\]]*\])/.exec(trailer![1]!);
  const objNum = Number(size[1]);
  const date = pdfDate(info.createdAt);

  const sep = pdf[pdf.length - 1] === 0x0a ? "" : "\n";
  const objOffset = pdf.length + sep.length;
  const obj =
    `${objNum} 0 obj\n<< /Title ${pdfTextString(info.title)} /Author ${pdfTextString(info.author)}` +
    ` /CreationDate ${date} /ModDate ${date} >>\nendobj\n`;
  const xrefOffset = objOffset + Buffer.byteLength(obj, "latin1");
  const update =
    sep +
    obj +
    `xref\n${objNum} 1\n${String(objOffset).padStart(10, "0")} 00000 n \n` +
    `trailer\n<< /Size ${objNum + 1} /Root ${root[1]} /Info ${objNum} 0 R /Prev ${startxref[1]}${id ? ` /ID ${id[1]}` : ""} >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.concat([pdf, Buffer.from(update, "latin1")]);
}
