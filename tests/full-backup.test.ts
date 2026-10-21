/**
 * Full backups (database + archive + assets + manifest) and restoring one. Synthetic data only, in
 * throwaway directories.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUTO_BACKUP_DIR,
  createFullBackup,
  hasAutoBackupFor,
  listFullBackups,
  pruneAutoBackups,
  restoreFullBackup,
  verifyFullBackup,
  type BackupManifest,
} from "../server/domain/full-backup.js";
import { openDatabase } from "../server/db/connection.js";
import type { BackupSummary, BackupsOverview, BackupVerification, IssueResult } from "../shared/api-types.js";
import { todayInIsrael } from "../shared/format.js";
import { removeDir, testApp, TINY_PNG, VALID_SETTINGS } from "./helpers/app.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

let t: ReturnType<typeof testApp>;
let fake: FakePdfRenderer;
let customerId: number;
const extraDirs: string[] = [];
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-backup-test-"));
  extraDirs.push(d);
  return d;
};
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

async function issue(amountAgorot = 120_000) {
  const res = await t.app.inject({
    method: "POST",
    url: "/api/receipts",
    payload: { issueToken: crypto.randomUUID(), customerId, paymentDate: todayInIsrael(), amountAgorot, paymentMethod: "cash" },
  });
  expect(res.statusCode, res.payload).toBe(201);
  return (res.json() as IssueResult).receipt;
}

beforeEach(async () => {
  fake = new FakePdfRenderer();
  t = testApp({ pdf: fake });
  await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
  await t.app.inject({ method: "PUT", url: "/api/settings/logo", payload: TINY_PNG, headers: { "content-type": "image/png" } });
  customerId = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוחה לגיבוי" } })).json().id;
});
afterEach(async () => {
  await t.cleanup();
  for (const d of extraDirs.splice(0)) removeDir(d);
});

describe("creating a full backup", () => {
  it("copies the database, every original and the assets, with a manifest, and verifies it", async () => {
    const a = await issue();
    const b = await issue(80_000);
    const res = await t.app.inject({ method: "POST", url: "/api/backups", payload: {} });
    expect(res.statusCode, res.payload).toBe(201);
    const summary = res.json() as BackupSummary;
    expect(summary.verified).toBe(true);
    expect(summary.kind).toBe("manual");
    expect(summary.receiptCount).toBe(2);
    expect(summary.highestNumber).toBe(b.number);
    expect(path.dirname(summary.path)).toBe(path.join(t.dataDir, "backups", AUTO_BACKUP_DIR));

    const manifest = JSON.parse(fs.readFileSync(path.join(summary.path, "manifest.json"), "utf8")) as BackupManifest;
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toContain("app.db");
    for (const r of [a, b]) {
      const rel = t.db.prepare("SELECT pdf_path FROM receipts WHERE id = ?").pluck().get(r.id) as string;
      expect(paths).toContain(rel);
      expect(fs.readFileSync(path.join(summary.path, rel)).equals(t.files.read(rel))).toBe(true);
    }
    expect(paths.some((p) => p.startsWith("assets/"))).toBe(true);
    expect(manifest.receipts).toMatchObject({ count: 2, nextNumber: b.number + 1 });

    // The copy is a working database with the same records.
    const copy = openDatabase(path.join(summary.path, "app.db"));
    expect(copy.prepare("SELECT number FROM receipts ORDER BY number").pluck().all()).toEqual([a.number, b.number]);
    copy.close();

    const list = (await t.app.inject({ method: "GET", url: "/api/backups" })).json() as BackupsOverview;
    expect(list.backups.map((x) => x.path)).toEqual([summary.path]);
    expect(list.live).toMatchObject({ receiptCount: 2, nextNumber: b.number + 1 });
    expect(list.canChooseFolder).toBe(false);
  });

  it("detects any change to a backup afterwards", async () => {
    await issue();
    const summary = await createFullBackup(t.db, t.dataDir, tempDir(), { kind: "manual" });
    expect(verifyFullBackup(summary.path).ok).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(summary.path, "manifest.json"), "utf8")) as BackupManifest;
    const pdf = manifest.files.find((f) => f.path.startsWith("archive/"))!;
    const file = path.join(summary.path, pdf.path);
    fs.chmodSync(file, 0o666);
    fs.appendFileSync(file, "tampered");
    const check = verifyFullBackup(summary.path);
    expect(check.ok).toBe(false);
    expect(check.problems.join(" ")).toMatch(/שונה/);

    const res = await t.app.inject({ method: "POST", url: "/api/backups/verify", payload: { path: summary.path } });
    expect(res.statusCode).toBe(400); // outside the app's own backup folder, and this isn't the desktop app
  });

  it("never writes into the live archive, and only the desktop app may choose a folder", async () => {
    await expect(createFullBackup(t.db, t.dataDir, path.join(t.dataDir, "archive", "x"), { kind: "manual" })).rejects.toThrow(/ארכיון/);
    const res = await t.app.inject({ method: "POST", url: "/api/backups", payload: { target: tempDir() } });
    expect(res.statusCode).toBe(400);
  });

  it("waits for a receipt being issued: the backup holds both its row and its file, or neither", async () => {
    fake.delayMs = 150;
    const issuing = issue();
    await new Promise((r) => setTimeout(r, 20)); // the issue holds the lock and is rendering
    const backup = createFullBackup(t.db, t.dataDir, tempDir(), { kind: "manual" });
    const [r, summary] = await Promise.all([issuing, backup]);
    const check = verifyFullBackup(summary.path);
    expect(check.ok, check.problems.join("; ")).toBe(true);
    expect(check.receipts?.count).toBe(1);
    expect(check.receipts?.highestNumber).toBe(r.number);
  });

  it("keeps the newest automatic backups and never removes manual ones", async () => {
    const dir = tempDir();
    const base = Date.parse("2026-10-01T10:00:00Z");
    for (let i = 0; i < 4; i++) {
      await createFullBackup(t.db, t.dataDir, dir, { kind: "auto", now: new Date(base + i * 86_400_000) });
    }
    await createFullBackup(t.db, t.dataDir, dir, { kind: "manual", now: new Date(base - 86_400_000) });
    const removed = pruneAutoBackups(dir, 2);
    expect(removed).toHaveLength(2);
    const left = listFullBackups(dir);
    expect(left.filter((b) => b.kind === "auto")).toHaveLength(2);
    expect(left.filter((b) => b.kind === "manual")).toHaveLength(1);
    expect(hasAutoBackupFor(dir, new Date(base + 3 * 86_400_000))).toBe(true);
    expect(hasAutoBackupFor(dir, new Date(base + 9 * 86_400_000))).toBe(false);
  });
});

describe("desktop app: choosing a folder", () => {
  it("writes to a chosen folder and verifies any backup folder", async () => {
    await t.cleanup();
    t = testApp({ pdf: new FakePdfRenderer(), desktop: { dataDir: "x", version: "1.0.0" } });
    await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
    const target = tempDir();
    const res = await t.app.inject({ method: "POST", url: "/api/backups", payload: { target } });
    expect(res.statusCode, res.payload).toBe(201);
    const summary = res.json() as BackupSummary;
    expect(path.dirname(summary.path)).toBe(target);
    const verify = (await t.app.inject({ method: "POST", url: "/api/backups/verify", payload: { path: summary.path } })).json() as BackupVerification;
    expect(verify.ok).toBe(true);
    const missing = await t.app.inject({ method: "POST", url: "/api/backups", payload: { target: path.join(target, "nope") } });
    expect(missing.statusCode).toBe(400);
  });
});

describe("restoring a full backup", () => {
  it("moves the current data aside, restores the backup exactly, and verifies it", async () => {
    const r = await issue();
    const summary = await createFullBackup(t.db, t.dataDir, tempDir(), { kind: "manual" });
    const rel = t.db.prepare("SELECT pdf_path FROM receipts WHERE id = ?").pluck().get(r.id) as string;
    const original = t.files.read(rel);

    const target = path.join(tempDir(), "data");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "marker.txt"), "the data before the restore");
    const { previous } = restoreFullBackup(summary.path, target);
    expect(previous).toBeTruthy();
    expect(fs.readFileSync(path.join(previous!, "marker.txt"), "utf8")).toBe("the data before the restore");
    expect(fs.existsSync(path.join(target, "marker.txt"))).toBe(false);
    expect(sha256(fs.readFileSync(path.join(target, rel)))).toBe(sha256(original));
    const restored = openDatabase(path.join(target, "app.db"));
    expect(restored.prepare("SELECT number FROM receipts").pluck().all()).toEqual([r.number]);
    restored.close();
  });

  it("refuses a damaged backup and leaves the current data untouched", async () => {
    await issue();
    const summary = await createFullBackup(t.db, t.dataDir, tempDir(), { kind: "manual" });
    fs.chmodSync(path.join(summary.path, "app.db"), 0o666);
    fs.appendFileSync(path.join(summary.path, "app.db"), "x");
    const target = path.join(tempDir(), "data");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "marker.txt"), "keep me");
    expect(() => restoreFullBackup(summary.path, target)).toThrow(/לא עבר בדיקה/);
    expect(fs.readFileSync(path.join(target, "marker.txt"), "utf8")).toBe("keep me");
  });

  it("restores an automatic backup kept inside the data directory itself", async () => {
    await issue();
    const autoDir = path.join(t.dataDir, "backups", AUTO_BACKUP_DIR);
    const summary = await createFullBackup(t.db, t.dataDir, autoDir, { kind: "auto" });
    // Restore into a copy of the data directory (the live one is still open by the test app).
    const copyRoot = tempDir();
    const dataCopy = path.join(copyRoot, "data");
    fs.cpSync(t.dataDir, dataCopy, { recursive: true });
    const backupInCopy = path.join(dataCopy, path.relative(t.dataDir, summary.path));
    const { previous } = restoreFullBackup(backupInCopy, dataCopy);
    expect(previous).toBeTruthy();
    expect(verifyFullBackup(path.join(previous!, path.relative(t.dataDir, summary.path))).ok).toBe(true);
    expect(fs.existsSync(path.join(dataCopy, "app.db"))).toBe(true);
  });
});
