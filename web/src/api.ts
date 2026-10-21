import type {
  AcknowledgeInput,
  ApiError,
  BackupsOverview,
  BackupSummary,
  BackupVerification,
  DuplicateReview,
  DuplicateReviewInput,
  ImportReceiptInput,
  ArchiveQuery,
  ReceiptArchive,
  BillingStatusFilter,
  CancelInput,
  CancelResult,
  Customer,
  CustomerInput,
  CustomerMatch,
  CustomerStatusFilter,
  Dashboard,
  HoursDraft,
  IntegrityReport,
  IssueResult,
  LastPayment,
  Receipt,
  ReceiptCheck,
  ReceiptInput,
  ReceiptSummary,
  Settings,
  SettingsInput,
  SameDayInfo,
  WorkEntriesResponse,
  WorkEntry,
  WorkEntryInput,
} from "../../shared/api-types";

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiError,
  ) {
    super(body.message);
  }
}

async function request<T>(method: string, url: string, body?: unknown, contentType?: string): Promise<T> {
  const init: RequestInit = { method, headers: {} };
  if (body instanceof Blob) {
    init.body = body;
    (init.headers as Record<string, string>)["Content-Type"] = contentType ?? body.type;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)["Content-Type"] = "application/json";
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiFailure(0, { error: "network", message: "אין חיבור לשרת המקומי. האם האפליקציה פועלת?" });
  }
  const data = await res.json().catch(() => null);
  if (res.status === 204) return undefined as T;
  if (!res.ok) {
    throw new ApiFailure(res.status, data ?? { error: "http", message: `שגיאה (${res.status})` });
  }
  return data as T;
}

/** POST that answers with a file (the draft PDF); errors still come back as JSON. */
async function requestBlob(url: string, body: unknown): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new ApiFailure(0, { error: "network", message: "אין חיבור לשרת המקומי. האם האפליקציה פועלת?" });
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiFailure(res.status, data ?? { error: "http", message: `שגיאה (${res.status})` });
  }
  return res.blob();
}

export interface Health {
  ok: boolean;
  demo: boolean;
  nextReceiptNumber: number;
  integrity: IntegrityReport;
  /** Set when the server runs inside the desktop app. */
  desktop: { dataDir: string; version: string } | null;
}

export const api = {
  health: () => request<Health>("GET", "/api/health"),
  integrity: () => request<IntegrityReport>("GET", "/api/integrity"),
  acknowledgeIntegrity: (input: AcknowledgeInput) => request<IntegrityReport>("POST", "/api/integrity/acknowledge", input),

  getSettings: () => request<Settings>("GET", "/api/settings"),
  saveSettings: (input: SettingsInput) => request<Settings>("PUT", "/api/settings", input),
  setNextReceiptNumber: (nextNumber: number) =>
    request<Settings>("PUT", "/api/settings/receipt-counter", { nextNumber }),
  uploadAsset: (kind: "logo" | "signature", file: File) => request<Settings>("PUT", `/api/settings/${kind}`, file),
  clearAsset: (kind: "logo" | "signature") => request<Settings>("DELETE", `/api/settings/${kind}`),

  listCustomers: (status: CustomerStatusFilter = "active") =>
    request<Customer[]>("GET", `/api/customers?status=${status}`),
  getCustomer: (id: number) => request<Customer>("GET", `/api/customers/${id}`),
  createCustomer: (input: CustomerInput) => request<Customer>("POST", "/api/customers", input),
  updateCustomer: (id: number, input: CustomerInput) => request<Customer>("PUT", `/api/customers/${id}`, input),
  archiveCustomer: (id: number) => request<Customer>("POST", `/api/customers/${id}/archive`),
  restoreCustomer: (id: number) => request<Customer>("POST", `/api/customers/${id}/restore`),
  deleteCustomer: (id: number) => request<void>("DELETE", `/api/customers/${id}`),
  similarCustomers: (name: string, excludeId?: number) =>
    request<CustomerMatch[]>(
      "GET",
      `/api/customers/similar?name=${encodeURIComponent(name)}${excludeId ? `&excludeId=${excludeId}` : ""}`,
    ),

  listWorkEntries: (f: { month?: string; customerId?: number; status?: BillingStatusFilter }) => {
    const q = new URLSearchParams();
    if (f.month) q.set("month", f.month);
    if (f.customerId) q.set("customerId", String(f.customerId));
    if (f.status) q.set("status", f.status);
    return request<WorkEntriesResponse>("GET", `/api/work-entries?${q}`);
  },
  createWorkEntry: (input: WorkEntryInput) => request<WorkEntry>("POST", "/api/work-entries", input),
  updateWorkEntry: (id: number, input: WorkEntryInput) => request<WorkEntry>("PUT", `/api/work-entries/${id}`, input),
  deleteWorkEntry: (id: number) => request<void>("DELETE", `/api/work-entries/${id}`),
  sameDay: (customerId: number, date: string, excludeId?: number) =>
    request<SameDayInfo>(
      "GET",
      `/api/work-entries/same-day?customerId=${customerId}&date=${date}${excludeId ? `&excludeId=${excludeId}` : ""}`,
    ),

  listReceipts: () => request<ReceiptSummary[]>("GET", "/api/receipts"),
  /** Values may also be the raw text of the page URL; the server validates them (400 with a message). */
  receiptArchive: (query: ArchiveQuery | Partial<Record<keyof ArchiveQuery, string | null>>) =>
    request<ReceiptArchive>("GET", `/api/receipts/archive?${archiveSearch(query)}`),
  dashboard: (year?: string | null) =>
    request<Dashboard>("GET", `/api/dashboard${year ? `?year=${encodeURIComponent(year)}` : ""}`),
  getReceipt: (id: number) => request<Receipt>("GET", `/api/receipts/${id}`),
  /** Cancels an issued receipt (Step 8): an append-only record and a separate document; the original is untouched. */
  cancelReceipt: (id: number, input: CancelInput) => request<CancelResult>("POST", `/api/receipts/${id}/cancel`, input),
  checkReceipt: (input: ReceiptInput) => request<ReceiptCheck>("POST", "/api/receipts/check", input),
  previewReceipt: (input: ReceiptInput) => requestBlob("/api/receipts/preview", input),
  issueReceipt: (input: ReceiptInput) => request<IssueResult>("POST", "/api/receipts", input),
  lastPayment: (customerId: number) =>
    request<LastPayment | null>("GET", `/api/receipts/last-payment?customerId=${customerId}`),
  /** The prefill for a receipt built from hours: billable lines, problems, totals, suggested description. */
  hoursDraft: (customerId: number, ids: number[]) =>
    request<HoursDraft>("GET", `/api/receipts/hours-draft?customerId=${customerId}&ids=${ids.join(",")}`),
  /** Records a receipt issued earlier in another system, with its original PDF (Step 10). */
  importReceipt: (input: ImportReceiptInput) => request<IssueResult>("POST", "/api/receipts/import", input),
  reviewDuplicate: (id: number, input: DuplicateReviewInput) =>
    request<DuplicateReview[]>("POST", `/api/receipts/${id}/duplicate-review`, input),

  backups: () => request<BackupsOverview>("GET", "/api/backups"),
  /** A full backup (database, archive, logo and signature), verified after writing. */
  createBackup: (target?: string | null) => request<BackupSummary>("POST", "/api/backups", { target: target ?? null }),
  verifyBackup: (path: string) => request<BackupVerification>("POST", "/api/backups/verify", { path }),
};

/** The archive query as a query string; unset values are left out so the server applies its defaults. */
export function archiveSearch(query: ArchiveQuery | Partial<Record<keyof ArchiveQuery, string | null>>): URLSearchParams {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== "") q.set(key, String(value));
  }
  return q;
}

export const receiptPdfUrl = (id: number, download = false) => `/api/receipts/${id}/pdf${download ? "?download=1" : ""}`;
export const cancellationPdfUrl = (id: number, download = false) => `/api/receipts/${id}/cancellation.pdf${download ? "?download=1" : ""}`;

export const assetUrl = (sha: string) => `/api/assets/${sha}`;
