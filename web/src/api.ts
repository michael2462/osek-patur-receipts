import type { ApiError, Settings, SettingsInput } from "../../shared/api-types";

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
};

export const assetUrl = (sha: string) => `/api/assets/${sha}`;
