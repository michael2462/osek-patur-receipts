import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { ReceiptDocument, ReceiptImage } from "../pdf/receipt-template.js";
import { todayInIsrael } from "../../shared/format.js";
import { getSettings, readAsset } from "./settings.js";

function image(db: DB, files: FileStore, sha: string | null): ReceiptImage | null {
  const asset = sha ? readAsset(db, files, sha) : null;
  return asset ? { mime: asset.mime as ReceiptImage["mime"], data: asset.data } : null;
}

/**
 * The template preview on the Settings page: a draft (000000, watermark) with the business details,
 * logo and signature from Settings, and an obviously made-up customer and payment. It consumes no
 * number and stores nothing. Missing business fields show a bracketed placeholder.
 */
export function templatePreviewDocument(db: DB, files: FileStore, today = todayInIsrael()): ReceiptDocument {
  const s = getSettings(db);
  const or = (value: string, placeholder: string) => value.trim() || `[${placeholder}]`;
  return {
    variant: "draft",
    number: null,
    issueDate: today,
    business: {
      name: or(s.businessName, "שם העסק"),
      idLabel: or(s.idLabel, "סוג עוסק"),
      businessId: or(s.businessId, "מספר עוסק"),
      phone: s.phone,
      email: or(s.email, "אימייל"),
    },
    customerLabel: s.customerLabel,
    customerName: "לקוח לדוגמה",
    payments: [
      {
        method: "bank_transfer",
        date: today,
        bankCode: "12",
        branch: "345",
        accountNumber: "678901",
        reference: "1234",
        amountAgorot: 120_000,
      },
    ],
    withholdingAgorot: 0,
    description: "תיאור לדוגמה: כך תיראה שורת ההערות בקבלה",
    logo: image(db, files, s.logoSha256),
    signature: image(db, files, s.signatureSha256),
  };
}
