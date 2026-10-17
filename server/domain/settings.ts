import crypto from "node:crypto";
import { z } from "zod";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { Settings, SettingsField, SettingsInput } from "../../shared/api-types.js";
import { isValidEmail, isValidIsraeliId, isValidPhone } from "../../shared/validation.js";
import { DomainError } from "./errors.js";
import { audit } from "./audit.js";

interface SettingsRow {
  business_name: string;
  id_label: string;
  business_id: string;
  email: string;
  phone: string | null;
  customer_label: "עבור" | "לכבוד";
  logo_sha256: string | null;
  signature_sha256: string | null;
  updated_at: string;
}

export function getNextReceiptNumber(db: DB): number {
  return db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number;
}

export function getSettings(db: DB): Settings {
  const r = db.prepare("SELECT * FROM settings WHERE id = 1").get() as SettingsRow;
  const missing: SettingsField[] = [];
  if (!r.business_name.trim()) missing.push("businessName");
  if (!r.id_label.trim()) missing.push("idLabel");
  if (!r.business_id.trim()) missing.push("businessId");
  if (!r.email.trim()) missing.push("email");
  return {
    businessName: r.business_name,
    idLabel: r.id_label,
    businessId: r.business_id,
    email: r.email,
    phone: r.phone,
    customerLabel: r.customer_label,
    logoSha256: r.logo_sha256,
    signatureSha256: r.signature_sha256,
    updatedAt: r.updated_at,
    nextReceiptNumber: getNextReceiptNumber(db),
    missing,
  };
}

const trimmed = (max: number) => z.string().trim().max(max, `עד ${max} תווים`);

const settingsSchema = z.object({
  businessName: trimmed(100).min(1, "שדה חובה"),
  idLabel: trimmed(30).min(1, "שדה חובה"),
  businessId: trimmed(9).refine(isValidIsraeliId, "מספר עוסק לא תקין (9 ספרות עם ספרת ביקורת)"),
  email: trimmed(254).refine(isValidEmail, "כתובת אימייל לא תקינה"),
  phone: z
    .string()
    .trim()
    .nullable()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || isValidPhone(v), "מספר טלפון לא תקין"),
  customerLabel: z.enum(["עבור", "לכבוד"]),
});

export function parseSettingsInput(body: unknown): SettingsInput {
  const result = settingsSchema.safeParse(body);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? "form");
      fields[key] ??= issue.message;
    }
    throw new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
  }
  return result.data;
}

export function updateSettings(db: DB, body: unknown): Settings {
  const input = parseSettingsInput(body);
  const before = getSettings(db);
  db.transaction(() => {
    db.prepare(
      `UPDATE settings SET business_name = @businessName, id_label = @idLabel, business_id = @businessId,
         email = @email, phone = @phone, customer_label = @customerLabel, updated_at = @updatedAt WHERE id = 1`,
    ).run({ ...input, updatedAt: new Date().toISOString() });
    const changed = (Object.keys(input) as (keyof SettingsInput)[]).filter((k) => before[k] !== input[k]);
    if (changed.length) audit(db, "settings", 1, "settings_changed", { changed });
  })();
  return getSettings(db);
}

/** Moves the receipt counter forward only. The DB triggers enforce the same rule (I3). */
export function setNextReceiptNumber(db: DB, body: unknown): Settings {
  const parsed = z.object({ nextNumber: z.number().int().positive() }).safeParse(body);
  if (!parsed.success) throw new DomainError("validation", "מספר לא תקין.");
  const { nextNumber } = parsed.data;
  const current = getNextReceiptNumber(db);
  if (nextNumber < current) {
    throw new DomainError("counter_backwards", "אפשר רק להגדיל את מספר הקבלה הבא.", 409);
  }
  if (nextNumber > current) {
    db.transaction(() => {
      db.prepare("UPDATE receipt_counters SET next_number = ? WHERE series = 'main'").run(nextNumber);
      audit(db, "receipt_counter", null, "counter_changed", { from: current, to: nextNumber });
    })();
  }
  return getSettings(db);
}

// ---------------------------------------------------------------------------------------------
// Logo and signature images: content-addressed, immutable assets (I11)
// ---------------------------------------------------------------------------------------------

export type AssetKind = "logo" | "signature";
const MAX_ASSET_BYTES = 1024 * 1024;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/svg+xml": "svg" };

function sniffMime(data: Buffer): string | null {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  const head = data.subarray(0, 2048).toString("utf8").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}

function assertSafeSvg(data: Buffer): void {
  const text = data.toString("utf8");
  if (/<script|javascript:|\son[a-z]+\s*=|<foreignObject|<iframe|<embed|<object/i.test(text)) {
    throw new DomainError("unsafe_svg", "קובץ SVG מכיל תוכן פעיל ולכן נדחה. נסו PNG.");
  }
}

export function saveAsset(db: DB, files: FileStore, kind: AssetKind, data: Buffer): Settings {
  if (data.length === 0) throw new DomainError("empty_file", "הקובץ ריק.");
  if (data.length > MAX_ASSET_BYTES) throw new DomainError("too_large", "הקובץ גדול מ-1MB.");
  const mime = sniffMime(data);
  if (!mime) throw new DomainError("bad_image", "יש להעלות תמונה מסוג PNG, JPG או SVG.");
  if (mime === "image/svg+xml") assertSafeSvg(data);

  const sha = crypto.createHash("sha256").update(data).digest("hex");
  const relPath = `assets/${sha}.${EXT[mime]}`;
  const column = kind === "logo" ? "logo_sha256" : "signature_sha256";

  db.transaction(() => {
    const existing = db.prepare("SELECT sha256 FROM assets WHERE sha256 = ?").get(sha);
    if (!existing) {
      if (!files.exists(relPath)) files.writeNew(relPath, data);
      db.prepare("INSERT INTO assets (sha256, kind, mime, path, created_at) VALUES (?, ?, ?, ?, ?)").run(
        sha,
        kind,
        mime,
        relPath,
        new Date().toISOString(),
      );
    }
    db.prepare(`UPDATE settings SET ${column} = ?, updated_at = ? WHERE id = 1`).run(sha, new Date().toISOString());
    audit(db, "settings", 1, `${kind}_set`, { sha256: sha });
  })();
  return getSettings(db);
}

/** Unsets the logo/signature for FUTURE receipts. The asset itself is kept (old receipts may embed it). */
export function clearAsset(db: DB, kind: AssetKind): Settings {
  const column = kind === "logo" ? "logo_sha256" : "signature_sha256";
  db.transaction(() => {
    db.prepare(`UPDATE settings SET ${column} = NULL, updated_at = ? WHERE id = 1`).run(new Date().toISOString());
    audit(db, "settings", 1, `${kind}_cleared`);
  })();
  return getSettings(db);
}

export function readAsset(db: DB, files: FileStore, sha: string): { mime: string; data: Buffer } | null {
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  const row = db.prepare("SELECT mime, path FROM assets WHERE sha256 = ?").get(sha) as
    | { mime: string; path: string }
    | undefined;
  if (!row) return null;
  return { mime: row.mime, data: files.read(row.path) };
}
