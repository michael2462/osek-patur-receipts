import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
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

export function settingsRoutes(app: FastifyInstance, { db, files }: { db: DB; files: FileStore }): void {
  // Images are uploaded as the raw request body; the server sniffs the real type from the bytes.
  app.addContentTypeParser(IMAGE_TYPES, { parseAs: "buffer", bodyLimit: 1024 * 1024 + 1 }, (_req, body, done) =>
    done(null, body),
  );

  app.get("/api/settings", async () => getSettings(db));
  app.put("/api/settings", async (req) => updateSettings(db, req.body));
  app.put("/api/settings/receipt-counter", async (req) => setNextReceiptNumber(db, req.body));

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
