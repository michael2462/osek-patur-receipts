import crypto from "node:crypto";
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
import { integrityRoutes } from "./routes/integrity.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { backupRoutes } from "./routes/backups.js";
import { importRoutes } from "./routes/imports.js";
import { IntegrityMonitor } from "./domain/issue-recovery.js";
import { loadConfig } from "./config.js";
import { ChromePdfRenderer, findBrowserExecutable, type PdfRenderer } from "./pdf/renderer.js";

export interface AppDeps {
  db: DB;
  files: FileStore;
  /** Defaults to the installed Chrome/Edge (CHROME_PATH overrides); started on first use. */
  pdf?: PdfRenderer;
  /** Demo mode: reported to the UI, which marks every page DEMO. */
  demo?: boolean;
  /** Where the automatic database backups live; scanned for a backup newer than the live database. */
  backupsDir?: string;
  /** The data directory itself: full backups copy it (database, archive, assets). */
  dataDir?: string;
  /**
   * Desktop app: every request must carry this per-launch secret in the session cookie, which only the
   * app's own window has. Other local programs and web pages that find the port get 401.
   */
  accessToken?: string;
  /** Desktop app: shown in the UI (where the data lives, app version). */
  desktop?: { dataDir: string; version: string };
}

export const SESSION_COOKIE = "receipt_app_session";

function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function sameSecret(given: string | null, expected: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** "127.0.0.1:4317", "localhost" … (any port: the Vite dev server proxies with its own). */
function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return LOCAL_HOSTNAMES.has(name.toLowerCase());
}

function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && LOCAL_HOSTNAMES.has(url.hostname.toLowerCase());
  } catch {
    return false; // includes "null" (sandboxed frames, file://)
  }
}

export function buildApp({
  db,
  files,
  pdf = new ChromePdfRenderer(findBrowserExecutable(loadConfig().chromePath)),
  demo = false,
  backupsDir,
  dataDir,
  accessToken,
  desktop,
}: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addHook("onClose", () => pdf.close());

  // Local only: binding to 127.0.0.1 keeps other machines out, but a web page whose domain is made to
  // resolve to 127.0.0.1 (DNS rebinding) would still reach this server as "its own" site. Requests must
  // be addressed to this machine by name, and changes must not come from another site's page.
  app.addHook("onRequest", async (req, reply) => {
    if (!isLocalHost(req.headers.host)) {
      return reply.code(421).send({ error: "wrong_host", message: "הבקשה לא נשלחה לשרת המקומי." });
    }
    const origin = req.headers.origin;
    if (req.method !== "GET" && req.method !== "HEAD" && origin !== undefined && !isLocalOrigin(origin)) {
      return reply.code(403).send({ error: "cross_site", message: "בקשה מאתר אחר נדחתה." });
    }
    if (accessToken !== undefined && !sameSecret(cookieValue(req.headers.cookie, SESSION_COOKIE), accessToken)) {
      return reply.code(401).send({ error: "unauthorized", message: "הגישה מותרת רק מחלון האפליקציה." });
    }
  });
  app.addHook("onSend", async (_req, reply) => {
    reply.header("X-Frame-Options", "DENY");
    reply.header("X-Content-Type-Options", "nosniff");
    if (String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      reply.header(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
    }
  });

  // Before serving anything: settle files left by an interrupted issue, verify every stored original,
  // and find out whether the data directory is consistent (RECOVERY.md). While it isn't, issuing is blocked.
  const integrity = IntegrityMonitor.start(db, files, backupsDir);
  const report = integrity.current();
  for (const q of report.quarantined) console.warn(`File of an interrupted issue moved aside (never issued): ${q}`);
  for (const r of report.recovered) console.warn(`Issued receipt's file moved into the archive after an interruption: ${r}`);
  for (const u of report.unrecorded) {
    console.error(`INTEGRITY: archive file with no database record${u.acknowledged ? " (acknowledged)" : ""}: ${u.path}`);
  }
  for (const n of report.missingNumbers) console.error(`INTEGRITY: receipt ${n} has neither a database record nor a file`);
  for (const p of report.problems) {
    console.error(`INTEGRITY: receipt ${p.number} original is ${p.problem}${p.acknowledged ? " (acknowledged)" : ""}: ${p.path}`);
  }
  for (const b of report.newerBackups) {
    console.error(`INTEGRITY: backup ${b.file} holds ${b.receiptCount} receipts (up to ${b.highestNumber}); the live database is older`);
  }
  if (report.blocked) {
    console.error("INTEGRITY: issuing receipts is BLOCKED until the data is restored or the gap is acknowledged. See RECOVERY.md.");
    for (const reason of report.blockReasons) console.error(`  - ${reason}`);
  }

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
    desktop: desktop ?? null,
    schemaVersion: currentVersion(db),
    nextReceiptNumber: getNextReceiptNumber(db),
    integrity: integrity.current(),
  }));

  settingsRoutes(app, { db, files, integrity });
  customerRoutes(app, { db });
  workEntryRoutes(app, { db });
  receiptRoutes(app, { db, files, pdf, integrity });
  integrityRoutes(app, { db, integrity });
  dashboardRoutes(app, { db });
  backupRoutes(app, { db, dataDir, backupsDir, desktop });
  importRoutes(app, { db, files, integrity });

  return app;
}
