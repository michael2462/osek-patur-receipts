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

export interface Customer {
  id: number;
  name: string;
  /** ת.ז. / ח.פ. Stored for records; not printed on receipts. */
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  /** Private; never printed. */
  notes: string | null;
  /** Default for new work-hour entries. Entries keep their own copy of the rate. */
  hourlyRateAgorot: number | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  receiptCount: number;
  workEntryCount: number;
}

export interface CustomerInput {
  name: string;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  hourlyRateAgorot: number | null;
}

export type CustomerStatusFilter = "active" | "archived" | "all";

export interface CustomerMatch {
  id: number;
  name: string;
  archived: boolean;
  kind: "same" | "similar";
}

/** The customer fields copied onto a receipt at issue time (I11). */
export interface CustomerSnapshot {
  name: string;
  taxId: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
}
