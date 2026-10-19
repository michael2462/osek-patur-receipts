import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { PdfRenderer } from "../pdf/renderer.js";
import { renderReceiptPdf } from "../pdf/receipt-pdf.js";
import { templatePreviewDocument } from "../domain/receipt-preview.js";
import {
  checkReceipt,
  getReceipt,
  issueReceipt,
  lastPaymentFor,
  listReceipts,
  previewReceipt,
  readReceiptPdf,
} from "../domain/receipts.js";
import { DomainError } from "../domain/errors.js";
import { cancelReceipt, readCancellationPdf } from "../domain/cancellations.js";
import { hoursDraft, parseIdList } from "../domain/hours-billing.js";
import { getReceiptArchive, parseArchiveQuery } from "../domain/receipt-archive.js";
import type { IntegrityMonitor } from "../domain/issue-recovery.js";

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DomainError("not_found", "הקבלה לא נמצאה.", 404);
  return id;
}

const pdfHeaders = (disposition: string) => ({
  "Content-Type": "application/pdf",
  "Content-Disposition": disposition,
  "X-Content-Type-Options": "nosniff",
});

type IdParams = { Params: { id: string } };

export function receiptRoutes(
  app: FastifyInstance,
  deps: { db: DB; files: FileStore; pdf: PdfRenderer; integrity: IntegrityMonitor },
): void {
  const { db, files, pdf, integrity } = deps;

  // A draft rendered on the fly from Settings and sample data. Nothing is stored and no number is used.
  app.get("/api/receipts/template-preview.pdf", async (_req, reply) => {
    const bytes = await renderReceiptPdf(pdf, templatePreviewDocument(db, files));
    return reply
      .headers(pdfHeaders('inline; filename="receipt-preview.pdf"'))
      .header("Cache-Control", "no-store")
      .send(bytes);
  });

  app.get("/api/receipts", async () => listReceipts(db));

  // The archive: year → month by payment date (D2), search and filters, with totals (receipt-archive.ts).
  // Query: year (YYYY | all), month (1–12), q, from, to (YYYY-MM-DD), customerId, status, method.
  app.get<{ Querystring: Record<string, unknown> }>("/api/receipts/archive", async (req) =>
    getReceiptArchive(db, parseArchiveQuery(req.query ?? {})),
  );

  app.get<{ Querystring: { customerId?: string } }>("/api/receipts/last-payment", async (req) => {
    const id = Number(req.query.customerId);
    return Number.isSafeInteger(id) && id > 0 ? lastPaymentFor(db, id) : null;
  });

  // The prefill for a receipt built from selected hours (Step 7): the lines that can be billed, the
  // ones that can't with their reason, totals and a suggested description. Nothing is stored.
  app.get<{ Querystring: { customerId?: string; ids?: string } }>("/api/receipts/hours-draft", async (req) => {
    const raw = req.query.customerId ?? "";
    const customerId = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(customerId) || customerId <= 0) {
      throw new DomainError("validation", "הבקשה אינה תקינה.", 400, { customerId: "יש לבחור לקוח" });
    }
    return hoursDraft(db, customerId, parseIdList(req.query.ids));
  });

  // Validation, warnings and the summary shown in the confirmation dialog.
  // Also refuses up front when issuing would be refused because the data directory is inconsistent.
  app.post("/api/receipts/check", async (req) => {
    const check = checkReceipt(db, req.body);
    integrity.assertIssuable();
    return check;
  });

  // A draft PDF of exactly what was entered. Nothing is stored and no number is used.
  app.post("/api/receipts/preview", async (req, reply) => {
    const bytes = await previewReceipt(deps, req.body);
    return reply
      .headers(pdfHeaders('inline; filename="receipt-draft.pdf"'))
      .header("Cache-Control", "no-store")
      .send(bytes);
  });

  // Issue. 201 for a new receipt; 200 when the same issueToken was already issued (nothing new happens).
  app.post("/api/receipts", async (req, reply) => {
    const result = await issueReceipt(deps, req.body);
    return reply.code(result.replayed ? 200 : 201).send(result);
  });

  app.get<IdParams>("/api/receipts/:id", async (req) => getReceipt(db, parseId(req.params.id)));

  // Always the stored original, verified against its hash; never re-rendered.
  app.get<IdParams & { Querystring: { download?: string } }>("/api/receipts/:id/pdf", async (req, reply) => {
    const { data, receipt } = readReceiptPdf(db, files, parseId(req.params.id));
    const ascii = `receipt-${receipt.number}.pdf`;
    const kind = req.query.download === "1" ? "attachment" : "inline";
    return reply
      .headers(pdfHeaders(`${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(receipt.pdfFileName)}`))
      .header("Cache-Control", "private, no-cache")
      .send(data);
  });

  // Cancellation (Step 8): one append-only record and a separate document; the original is untouched.
  // 201 for a new cancellation; 200 when the same cancelToken already cancelled it (nothing new happens).
  app.post<IdParams>("/api/receipts/:id/cancel", async (req, reply) => {
    const result = await cancelReceipt(deps, parseId(req.params.id), req.body);
    return reply.code(result.replayed ? 200 : 201).send(result);
  });

  // The stored cancellation document, verified against its hash; never re-rendered.
  app.get<IdParams & { Querystring: { download?: string } }>("/api/receipts/:id/cancellation.pdf", async (req, reply) => {
    const { data, receipt, fileName } = readCancellationPdf(db, files, parseId(req.params.id));
    const ascii = `receipt-${receipt.number}-cancelled.pdf`;
    const kind = req.query.download === "1" ? "attachment" : "inline";
    return reply
      .headers(pdfHeaders(`${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`))
      .header("Cache-Control", "private, no-cache")
      .send(data);
  });
}
