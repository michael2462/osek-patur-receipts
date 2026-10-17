import type {
  ApiError,
  Customer,
  CustomerInput,
  CustomerMatch,
  CustomerStatusFilter,
  Settings,
  SettingsInput,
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

export const api = {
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
};

export const assetUrl = (sha: string) => `/api/assets/${sha}`;
