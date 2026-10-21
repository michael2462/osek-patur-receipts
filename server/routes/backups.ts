import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DB } from "../db/connection.js";
import type { BackupsOverview } from "../../shared/api-types.js";
import { DomainError } from "../domain/errors.js";
import { AUTO_BACKUP_DIR, createFullBackup, listFullBackups, MANIFEST, verifyFullBackup } from "../domain/full-backup.js";

const createSchema = z.object({ target: z.string().trim().min(1).max(1000).nullish() }, "הבקשה אינה תקינה.");
const verifySchema = z.object({ path: z.string().trim().min(1).max(1000) }, "הבקשה אינה תקינה.");

export function backupRoutes(
  app: FastifyInstance,
  {
    db,
    dataDir,
    backupsDir,
    desktop,
  }: { db: DB; dataDir?: string; backupsDir?: string; desktop?: { dataDir: string; version: string } },
): void {
  const autoDir = backupsDir ? path.join(backupsDir, AUTO_BACKUP_DIR) : null;
  const unavailable = () => new DomainError("backup_unavailable", "גיבוי מלא אינו זמין בהפעלה הזאת.", 503);

  app.get("/api/backups", async (): Promise<BackupsOverview> => {
    const snapshots =
      backupsDir && fs.existsSync(backupsDir)
        ? fs
            .readdirSync(backupsDir, { withFileTypes: true })
            .filter((e) => e.isFile() && /\.db$/i.test(e.name))
            .map((e) => {
              const st = fs.statSync(path.join(backupsDir, e.name));
              return { file: e.name, size: st.size, modifiedAt: st.mtime.toISOString() };
            })
            .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
        : [];
    return {
      dataDir: dataDir ?? null,
      autoDir,
      backups: autoDir ? listFullBackups(autoDir) : [],
      snapshots,
      live: {
        receiptCount: db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number,
        highestNumber: db.prepare("SELECT MAX(number) FROM receipts WHERE series = 'main'").pluck().get() as number | null,
        nextNumber: db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number,
      },
      canChooseFolder: desktop !== undefined,
    };
  });

  // A manual full backup, into the automatic folder or (desktop app) a folder the user picked.
  app.post("/api/backups", async (req, reply) => {
    if (!dataDir || !autoDir) throw unavailable();
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new DomainError("validation", "הבקשה אינה תקינה.", 400);
    const target = parsed.data.target;
    if (target && !desktop) throw new DomainError("validation", "בחירת תיקייה לגיבוי זמינה באפליקציית שולחן העבודה בלבד.", 400);
    if (target && (!path.isAbsolute(target) || !fs.existsSync(target) || !fs.statSync(target).isDirectory())) {
      throw new DomainError("validation", "התיקייה שנבחרה לא נמצאה.", 400);
    }
    const summary = await createFullBackup(db, dataDir, target || autoDir, {
      kind: "manual",
      appVersion: desktop?.version ?? null,
    });
    return reply.code(201).send(summary);
  });

  // Re-checks a backup folder: one listed here, or (desktop app) any folder holding a backup manifest.
  app.post("/api/backups/verify", async (req) => {
    const parsed = verifySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new DomainError("validation", "הבקשה אינה תקינה.", 400);
    const dir = path.resolve(parsed.data.path);
    const known = autoDir !== null && path.dirname(dir) === path.resolve(autoDir);
    if (!known && !desktop) throw new DomainError("validation", "אפשר לבדוק רק גיבויים מהרשימה.", 400);
    if (!fs.existsSync(path.join(dir, MANIFEST))) {
      throw new DomainError("validation", "בתיקייה שנבחרה אין גיבוי של האפליקציה (manifest.json).", 400);
    }
    return verifyFullBackup(dir);
  });
}
