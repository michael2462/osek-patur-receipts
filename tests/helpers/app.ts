import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../../server/app.js";
import { LocalFileStore } from "../../server/storage/file-store.js";
import type { PdfRenderer } from "../../server/pdf/renderer.js";
import { freshDb } from "./db.js";

/** A full app instance over an in-memory DB and a throwaway data directory. */
export function testApp(options: { pdf?: PdfRenderer; accessToken?: string; desktop?: { dataDir: string; version: string } } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-test-"));
  const db = freshDb();
  const files = new LocalFileStore(dataDir);
  const app = buildApp({
    db,
    files,
    pdf: options.pdf,
    backupsDir: path.join(dataDir, "backups"),
    dataDir,
    accessToken: options.accessToken,
    desktop: options.desktop,
  });
  const cleanup = async () => {
    await app.close();
    db.close();
    removeDir(dataDir);
  };
  return { app, db, files, dataDir, cleanup };
}

/**
 * Deletes a test directory. Stored files are read-only by design; make them writable, then delete them
 * one by one with unlinkSync: Node 24's fs.rmSync silently skips non-ASCII (Hebrew) names on Windows.
 */
export function removeDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const file = path.join(f.parentPath, f.name);
    fs.chmodSync(file, 0o666);
    fs.unlinkSync(file);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** A valid Israeli ID checksum that isn't anyone's real number. */
export const TEST_BUSINESS_ID = "000000018";

export const VALID_SETTINGS = {
  businessName: "עסק לדוגמה",
  idLabel: "עוסק פטור",
  businessId: TEST_BUSINESS_ID,
  email: "owner@example.com",
  phone: "050-1234567",
  customerLabel: "עבור",
};

/** Smallest well-formed PNG (1×1, transparent). */
export const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c50000000049454e44ae426082",
  "hex",
);
