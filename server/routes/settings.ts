import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { IntegrityMonitor } from "../domain/issue-recovery.js";
import { DomainError } from "../domain/errors.js";
import {
  clearAsset,
  getSettings,
  readAsset,
  saveAsset,
  setNextReceiptNumber,
  updateSettings,
  type AssetKind,
} from "../domain/settings.js";

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/svg+xml"];

export function settingsRoutes(
  app: FastifyInstance,
  { db, files, integrity }: { db: DB; files: FileStore; integrity: IntegrityMonitor },
): void {
  // Images are uploaded as the raw request body; the server sniffs the real type from the bytes.
  app.addContentTypeParser(IMAGE_TYPES, { parseAs: "buffer", bodyLimit: 1024 * 1024 + 1 }, (_req, body, done) =>
    done(null, body),
  );

  app.get("/api/settings", async () => getSettings(db));
  app.put("/api/settings", async (req) => updateSettings(db, req.body));
  // Moving the counter while records are missing would skip numbers over the gap and hide it. The
  // gap must be restored or acknowledged first (RECOVERY.md); acknowledging moves the counter itself.
  app.put("/api/settings/receipt-counter", async (req) => {
    const report = integrity.current();
    if (report.blocked) {
      throw new DomainError(
        "data_inconsistent",
        `אי אפשר לשנות את מספור הקבלות כשהנתונים אינם עקביים. ${report.blockReasons.join(" ")} יש לשחזר את הנתונים או לאשר את הפער בעמוד „שלמות הנתונים”.`,
        409,
      );
    }
    return setNextReceiptNumber(db, req.body);
  });

  for (const kind of ["logo", "signature"] as AssetKind[]) {
    app.put(`/api/settings/${kind}`, async (req) => saveAsset(db, files, kind, req.body as Buffer));
    app.delete(`/api/settings/${kind}`, async () => clearAsset(db, kind));
  }

  app.get<{ Params: { sha: string } }>("/api/assets/:sha", async (req, reply) => {
    const asset = readAsset(db, files, req.params.sha);
    if (!asset) return reply.code(404).send({ error: "not_found", message: "הקובץ לא נמצא." });
    return reply
      .header("Content-Type", asset.mime)
      .header("Cache-Control", "public, max-age=31536000, immutable")
      // SVGs are only ever shown via <img>, but block scripts even if opened directly.
      .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .header("X-Content-Type-Options", "nosniff")
      .send(asset.data);
  });
}
