/** The documents rendered by both PDF renderers in tests/desktop/electron-pdf.test.ts. Synthetic only. */
import type { ReceiptDocument } from "../../server/pdf/receipt-template.js";
import { draftReceipt, longReceipt, minimalReceipt, overflowReceipt, typicalReceipt } from "../fixtures/receipts.js";

/** The overflow receipt with a longer description: three pages. */
const threePage = (variant: ReceiptDocument["variant"]): ReceiptDocument => ({
  ...overflowReceipt,
  variant,
  number: variant === "draft" ? null : overflowReceipt.number,
  description: Array.from({ length: 130 }, (_, i) => `שורה ${i + 1}: פירוט עבודה לדוגמה לבדיקת עמודי המשך.`).join("\n"),
});

export const RENDER_FIXTURES: Record<string, ReceiptDocument> = {
  typical: typicalReceipt,
  draft: draftReceipt,
  minimal: minimalReceipt,
  long: longReceipt,
  overflow: overflowReceipt,
  threePageOriginal: threePage("original"),
  threePageDraft: threePage("draft"),
  cancelled: { ...typicalReceipt, variant: "cancelled", cancellation: { date: "2026-10-19", reason: "טעות בסכום (בדיקה)" } },
};
