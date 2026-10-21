/**
 * Starts the whole app over one data directory: database (locked, backed up, migrated), file store,
 * startup integrity pass, API and, if given, the built UI. Used by `npm start`/`npm run demo`
 * (server/index.ts) and by the desktop app (desktop/main.ts), which passes its own paths and renderer.
 */
import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import type { AppConfig } from "./config.js";
import type { DB } from "./db/connection.js";
import { initDatabase } from "./db/init.js";
import { serialized } from "./domain/issue-lock.js";
import { buildApp } from "./app.js";
import { LocalFileStore } from "./storage/file-store.js";
import { ChromePdfRenderer, findBrowserExecutable, type PdfRenderer } from "./pdf/renderer.js";
import { demoDataDirProblem, markDemoDataDir, seedDemoData } from "./demo.js";
import path from "node:path";
import { AUTO_BACKUP_DIR, createFullBackup, hasAutoBackupFor, pruneAutoBackups } from "./domain/full-backup.js";

export interface StartOptions {
  config: AppConfig;
  /** Defaults to the installed Chrome/Edge. */
  pdf?: PdfRenderer;
  /** The built UI (web/dist) to serve next to the API; null serves the API only. */
  webDist?: string | null;
  /** When set, every request must carry this value in the session cookie (desktop app). */
  accessToken?: string;
  /** Desktop: where the user's backups and data live, shown in the UI. */
  desktop?: { dataDir: string; version: string };
  log?: (message: string) => void;
  /** How long to wait for another process to release the database before giving up. */
  lockWaitMs?: number;
  /**
   * Once a day, right after starting: a full backup (database + archive + assets) into
   * backups/full/, keeping the newest automatic ones (desktop app).
   */
  autoBackup?: boolean;
}

export interface RunningServer {
  app: FastifyInstance;
  db: DB;
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startServer({
  config,
  pdf,
  webDist = null,
  accessToken,
  desktop,
  log = console.log,
  lockWaitMs,
  autoBackup = false,
}: StartOptions): Promise<RunningServer> {
  // Demo mode must never run on the real data directory (database, archive, numbering).
  if (config.demo) {
    const problem = demoDataDirProblem(config.dataDir, config.defaultDataDir);
    if (problem) throw new Error(problem);
    markDemoDataDir(config.dataDir);
  }

  // Exclusive: a second process on the same data directory fails here instead of writing alongside.
  const { db, applied, backup } = initDatabase(config, { exclusive: true, lockWaitMs });
  let renderer = pdf;
  try {
    if (applied.length) log(`Applied migrations: ${applied.join(", ")}`);
    if (backup) log(`Daily backup: ${backup}`);

    if (!renderer) {
      const browser = findBrowserExecutable(config.chromePath);
      log(browser ? `PDF rendering: ${browser}` : "PDF rendering unavailable: Chrome/Edge not found (set CHROME_PATH).");
      renderer = new ChromePdfRenderer(browser);
    }

    const files = new LocalFileStore(config.dataDir);
    if (config.demo) {
      log(`DEMO MODE. Data: ${config.dataDir}`);
      if (seedDemoData(db, files)) log("Demo data created (fictional business and customers).");
    }

    const app = buildApp({
      db,
      files,
      pdf: renderer,
      demo: config.demo,
      backupsDir: config.backupsDir,
      accessToken,
      dataDir: config.dataDir,
      desktop,
    });

    if (webDist && fs.existsSync(webDist)) {
      await app.register(fastifyStatic, { root: webDist });
      app.setNotFoundHandler((req, reply) => {
        if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not_found" });
        return reply.sendFile("index.html");
      });
    }

    await app.listen({ host: config.host, port: config.port });
    const address = app.server.address();
    const port = typeof address === "object" && address ? address.port : config.port;
    const url = `http://${config.host}:${port}`;

    if (autoBackup) {
      const autoDir = path.join(config.backupsDir, AUTO_BACKUP_DIR);
      if (!hasAutoBackupFor(autoDir)) {
        // In the background, under the issue lock: an issue started meanwhile simply waits for it.
        void createFullBackup(db, config.dataDir, autoDir, { kind: "auto", appVersion: desktop?.version ?? null })
          .then((b) => {
            log(`Automatic full backup: ${b.path}`);
            for (const removed of pruneAutoBackups(autoDir)) log(`Old automatic backup removed: ${removed}`);
          })
          .catch((err) => log(`Automatic full backup FAILED: ${err instanceof Error ? err.message : String(err)}`));
      }
    }

    let closing: Promise<void> | null = null;
    const close = () =>
      (closing ??= (async () => {
        await app.close(); // also closes the PDF renderer (onClose hook)
        await serialized(db, async () => {}); // let a running issue, cancellation or backup finish
        db.close();
      })());
    return { app, db, url, port, close };
  } catch (err) {
    await renderer?.close().catch(() => {});
    db.close();
    throw err;
  }
}
