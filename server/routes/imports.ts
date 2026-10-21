import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { IntegrityMonitor } from "../domain/issue-recovery.js";
import { DomainError } from "../domain/errors.js";
import { importReceipt, MAX_IMPORT_PDF_BYTES, reviewDuplicate } from "../domain/imports.js";

export function importRoutes(app: FastifyInstance, deps: { db: DB; files: FileStore; integrity: IntegrityMonitor }): void {
  const { db } = deps;

  // A receipt issued earlier in another system, with its original PDF (base64 in JSON). Step 10.
  app.post(
    "/api/receipts/import",
    { bodyLimit: Math.ceil((MAX_IMPORT_PDF_BYTES * 4) / 3) + 64 * 1024 },
    async (req, reply) => reply.code(201).send(await importReceipt(deps, req.body)),
  );

  // Duplicate review (D4): an append-only decision about this receipt.
  app.post<{ Params: { id: string } }>("/api/receipts/:id/duplicate-review", async (req) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new DomainError("not_found", "הקבלה לא נמצאה.", 404);
    return reviewDuplicate(db, id, req.body);
  });
}
