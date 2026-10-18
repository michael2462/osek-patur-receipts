/**
 * Payment methods and the fields each one uses.
 * Single source of truth for the form, server validation and the PDF.
 * The database enforces the same rules (001_init.sql, receipts CHECKs).
 */

export const PAYMENT_METHODS = ["bank_transfer", "cheque", "cash", "bit", "paybox", "credit_card", "other"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export type PaymentField = "bank_code" | "branch" | "account_number" | "payment_reference";

export interface PaymentMethodDef {
  label: string;
  /** Fields shown for this method, in form order, with their label. All are optional. */
  fields: { field: PaymentField; label: string; multiline?: boolean }[];
}

export const DEFAULT_PAYMENT_METHOD: PaymentMethod = "bank_transfer";

export const PAYMENT_METHOD_DEFS: Record<PaymentMethod, PaymentMethodDef> = {
  bank_transfer: {
    label: "העברה בנקאית",
    fields: [
      { field: "bank_code", label: "בנק" },
      { field: "branch", label: "סניף" },
      { field: "account_number", label: "חשבון" },
      { field: "payment_reference", label: "אסמכתא" },
    ],
  },
  cheque: {
    label: "צ'ק",
    fields: [
      { field: "bank_code", label: "בנק" },
      { field: "branch", label: "סניף" },
      { field: "account_number", label: "חשבון" },
      { field: "payment_reference", label: "מספר צ'ק" },
    ],
  },
  cash: { label: "מזומן", fields: [] },
  bit: { label: "ביט", fields: [{ field: "payment_reference", label: "אסמכתא" }] },
  paybox: { label: "פייבוקס", fields: [{ field: "payment_reference", label: "אסמכתא" }] },
  credit_card: { label: "כרטיס אשראי", fields: [{ field: "payment_reference", label: "אסמכתא" }] },
  other: { label: "אחר", fields: [{ field: "payment_reference", label: "פרטים", multiline: true }] },
};

export function allowedFields(method: PaymentMethod): Set<PaymentField> {
  return new Set(PAYMENT_METHOD_DEFS[method].fields.map((f) => f.field));
}

export type PaymentValues = Partial<Record<PaymentField, string | null>>;

/**
 * The printed "פרטים" cell as label/value segments, joined with " / " when shown:
 * bank transfer → בנק 12 / סניף 0345 / חשבון 0067890123 / אסמכתא 4455.
 * Empty fields are dropped (never a bare label), fields the method doesn't use are ignored, and
 * "other" prints its free text without a label. Cash has no details.
 */
export function paymentDetailSegments(method: PaymentMethod, values: PaymentValues): { label: string | null; value: string }[] {
  const segments: { label: string | null; value: string }[] = [];
  for (const { field, label } of PAYMENT_METHOD_DEFS[method].fields) {
    const value = values[field]?.trim();
    if (value) segments.push({ label: method === "other" ? null : label, value });
  }
  return segments;
}
