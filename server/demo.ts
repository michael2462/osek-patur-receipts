/**
 * Demo mode (APP_MODE=demo): fictional business and customers in a separate data directory, for
 * trying the app by hand. Seeded once, on the first start of an empty demo database.
 */
import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db/connection.js";
import type { FileStore } from "./storage/file-store.js";
import { getSettings, saveAsset, updateSettings } from "./domain/settings.js";
import { createCustomer } from "./domain/customers.js";

/** A plain mark reading DEMO, so the printed logo slot also shows it is not a real business. */
const DEMO_LOGO =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="4" y="4" width="112" height="112" rx="22" fill="#000"/>` +
  `<text x="60" y="72" text-anchor="middle" font-family="Arial, sans-serif" font-size="30" font-weight="700" fill="#fff">DEMO</text></svg>`;

/** Written into a demo data directory when demo mode first creates it; demo mode needs it to start. */
export const DEMO_MARKER = "DEMO-DATA.txt";

/** The same directory however it is spelled: case, 8.3 short names, junctions, trailing separators. */
function canonicalDir(dir: string): string {
  let resolved = path.resolve(dir);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // doesn't exist yet: then it can't be an existing directory under another name
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Why demo mode must not start on `dataDir`, or null if it may. It refuses the real data directory
 * under any spelling, and any directory that already holds a database it did not create (one without
 * the demo marker), so a copy of the real data can't be opened in demo mode either.
 */
export function demoDataDirProblem(dataDir: string, realDataDir: string): string | null {
  if (canonicalDir(dataDir) === canonicalDir(realDataDir)) {
    return "APP_MODE=demo requires a separate DATA_DIR. Refusing to start on the real data directory.";
  }
  if (fs.existsSync(path.join(dataDir, "app.db")) && !fs.existsSync(path.join(dataDir, DEMO_MARKER))) {
    return `APP_MODE=demo refuses ${dataDir}: it holds a database that demo mode did not create (no ${DEMO_MARKER}).`;
  }
  return null;
}

export function markDemoDataDir(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const marker = path.join(dataDir, DEMO_MARKER);
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, "Demo data (APP_MODE=demo): fictional business, customers and receipts. Not real records.\n");
  }
}

export function seedDemoData(db: DB, files: FileStore): boolean {
  const settings = getSettings(db);
  const customers = db.prepare("SELECT COUNT(*) FROM customers").pluck().get() as number;
  if (settings.businessName.trim() || customers > 0) return false;

  updateSettings(db, {
    businessName: "סטודיו הדגמה (DEMO)",
    idLabel: "עוסק פטור",
    businessId: "000000018",
    email: "demo@example.com",
    phone: "050-0000000",
    customerLabel: "עבור",
  });
  saveAsset(db, files, "logo", Buffer.from(DEMO_LOGO));
  createCustomer(db, { name: "לקוח הדגמה בע\"מ", hourlyRateAgorot: 15000 });
  createCustomer(db, { name: "ישראלה ישראלי (דמו)" });
  createCustomer(db, { name: "Demo Design Ltd." });
  return true;
}
