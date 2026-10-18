import Fastify, { type FastifyInstance } from "fastify";
import type { DB } from "./db/connection.js";
import type { FileStore } from "./storage/file-store.js";
import { currentVersion } from "./db/migrate.js";
import { DomainError, translateDbError } from "./domain/errors.js";
import { getNextReceiptNumber } from "./domain/settings.js";
import { settingsRoutes } from "./routes/settings.js";
import { customerRoutes } from "./routes/customers.js";
import { workEntryRoutes } from "./routes/work-entries.js";
import { receiptRoutes } from "./routes/receipts.js";
import { recoverAndVerifyArchive } from "./domain/issue-recovery.js";
import { loadConfig } from "./config.js";
import { ChromePdfRenderer, findBrowserExecutable, type PdfRenderer } from "./pdf/renderer.js";

export interface AppDeps {
  db: DB;
  files: FileStore;
  /** Defaults to the installed Chrome/Edge (CHROME_PATH overrides); started on first use. */
  pdf?: PdfRenderer;
  /** Demo mode: reported to the UI, which marks every page DEMO. */
  demo?: boolean;
}

export function buildApp({
  db,
  files,
  pdf = new ChromePdfRenderer(findBrowserExecutable(loadConfig().chromePath)),
  demo = false,
}: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addHook("onClose", () => pdf.close());

  // Before serving anything: move aside files left by an interrupted issue, verify every stored original.
  const integrity = recoverAndVerifyArchive(db, files);
  for (const q of integrity.quarantined) console.warn(`Archive file from an interrupted issue moved aside (never issued): ${q}`);
  for (const p of integrity.problems) console.error(`INTEGRITY: receipt ${p.number} original is ${p.problem}: ${p.path}`);

  app.setErrorHandler((err, _req, reply) => {
    const domain = err instanceof DomainError ? err : translateDbError(err);
    if (domain) {
      return reply.code(domain.status).send({ error: domain.code, message: domain.message, fields: domain.fields });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.code(status).send({ error: "bad_request", message: "הבקשה אינה תקינה." });
    }
    console.error(err);
    return reply.code(500).send({ error: "internal", message: "שגיאה לא צפויה. הנתונים לא שונו." });
  });

  app.get("/api/health", async () => ({
    ok: true,
    demo,
    schemaVersion: currentVersion(db),
    nextReceiptNumber: getNextReceiptNumber(db),
    integrity,
  }));

  settingsRoutes(app, { db, files });
  customerRoutes(app, { db });
  workEntryRoutes(app, { db });
  receiptRoutes(app, { db, files, pdf });

  return app;
}
