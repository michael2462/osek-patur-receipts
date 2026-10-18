import type { PdfRenderer } from "./renderer.js";
import { setPdfInfo } from "./pdf-info.js";
import { receiptTitle, renderReceiptFooter, renderReceiptHtml, type ReceiptDocument } from "./receipt-template.js";

/**
 * Renders a receipt to PDF bytes. `createdAt` becomes the PDF CreationDate (issued_at for an original,
 * now for a draft). This only produces bytes: storing an issued original is the issue flow's job (Step 5).
 */
export async function renderReceiptPdf(renderer: PdfRenderer, doc: ReceiptDocument, createdAt = new Date()): Promise<Buffer> {
  const pdf = await renderer.render(renderReceiptHtml(doc), renderReceiptFooter(doc));
  return setPdfInfo(pdf, { title: receiptTitle(doc), author: doc.business.name, createdAt });
}
