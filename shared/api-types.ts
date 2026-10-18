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

export type BillingStatusFilter = "unbilled" | "billed" | "all";

export interface WorkEntry {
  id: number;
  /** 'YYYY-MM-DD'. One entry is one work session; several per customer per day are allowed. */
  workDate: string;
  customerId: number;
  customerName: string;
  customerArchived: boolean;
  /** Integer minutes (1–1440). */
  minutes: number;
  description: string | null;
  /** The rate used for this entry (a copy, not a reference to the customer's default). */
  hourlyRateAgorot: number | null;
  /** round(minutes × rate / 60); null when the entry has no rate. */
  amountAgorot: number | null;
  /** Set while the entry is on an issued (non-cancelled) receipt; the entry is then locked. */
  billedReceiptId: number | null;
  billedReceiptNumber: number | null;
  /** True if the entry was ever on a receipt (even a cancelled one); such entries are kept, not deleted. */
  everBilled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkEntryInput {
  workDate: string;
  customerId: number;
  minutes: number;
  description: string | null;
  /** Omit on create to use the customer's default rate; null means "no rate". */
  hourlyRateAgorot?: number | null;
}

export interface HoursTotals {
  entryCount: number;
  minutes: number;
  /** Sum of the per-entry amounts of entries that have a rate. */
  amountAgorot: number;
  /** Minutes on entries without a rate (not included in amountAgorot). */
  unratedMinutes: number;
}

export interface CustomerHoursTotals extends HoursTotals {
  customerId: number;
  customerName: string;
  archived: boolean;
}

export interface WorkEntriesResponse {
  entries: WorkEntry[];
  /** Totals of `entries` (all filters applied). */
  totals: HoursTotals;
  /** Per-customer totals for the month and billing filter, ignoring the customer filter. */
  byCustomer: CustomerHoursTotals[];
}

export interface SameDayInfo {
  entryCount: number;
  minutes: number;
}
