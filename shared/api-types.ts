/** JSON shapes exchanged between the server and the UI. */

export type CustomerLabel = "עבור" | "לכבוד";

export interface Settings {
  businessName: string;
  idLabel: string;
  businessId: string;
  email: string;
  phone: string | null;
  customerLabel: CustomerLabel;
  logoSha256: string | null;
  signatureSha256: string | null;
  updatedAt: string;
  nextReceiptNumber: number;
  /** Required business fields that are still empty; receipts can't be issued until this is []. */
  missing: SettingsField[];
}

export type SettingsField = "businessName" | "idLabel" | "businessId" | "email";

export interface SettingsInput {
  businessName: string;
  idLabel: string;
  businessId: string;
  email: string;
  phone: string | null;
  customerLabel: CustomerLabel;
}

export interface ApiError {
  error: string;
  message: string;
  /** Field-level messages for forms, keyed by input name. */
  fields?: Record<string, string>;
}
