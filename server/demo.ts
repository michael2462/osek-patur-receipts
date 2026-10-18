/**
 * Demo mode (APP_MODE=demo): fictional business and customers in a separate data directory, for
 * trying the app by hand. Seeded once, on the first start of an empty demo database.
 */
import type { DB } from "./db/connection.js";
import type { FileStore } from "./storage/file-store.js";
import { getSettings, saveAsset, updateSettings } from "./domain/settings.js";
import { createCustomer } from "./domain/customers.js";

/** A plain mark reading DEMO, so the printed logo slot also shows it is not a real business. */
const DEMO_LOGO =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="4" y="4" width="112" height="112" rx="22" fill="#000"/>` +
  `<text x="60" y="72" text-anchor="middle" font-family="Arial, sans-serif" font-size="30" font-weight="700" fill="#fff">DEMO</text></svg>`;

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
