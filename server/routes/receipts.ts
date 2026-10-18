import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { PdfRenderer } from "../pdf/renderer.js";
import { renderReceiptPdf } from "../pdf/receipt-pdf.js";
import { templatePreviewDocument } from "../domain/receipt-preview.js";

export function receiptRoutes(app: FastifyInstance, { db, files, pdf }: { db: DB; files: FileStore; pdf: PdfRenderer }): void {
  // A draft rendered on the fly. Nothing is stored and no receipt number is used.
  app.get("/api/receipts/template-preview.pdf", async (_req, reply) => {
    const bytes = await renderReceiptPdf(pdf, templatePreviewDocument(db, files));
    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", 'inline; filename="receipt-preview.pdf"')
      .header("Cache-Control", "no-store")
      .header("X-Content-Type-Options", "nosniff")
      .send(bytes);
  });
}
