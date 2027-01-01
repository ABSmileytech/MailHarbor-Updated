// Session token kept strictly in JS memory (never persisted to localStorage/sessionStorage).
let memorySessionToken: string | null = null;

// Optional Cloud Run backend origin when frontend is deployed separately on Vercel.
// Leave empty for same-origin deployments or when using Vercel /api rewrites.
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || "")
  .trim()
  .replace(/\/+$/, "")
  .replace(/\/api$/i, "");

export function setSessionToken(token: string | null): void {
  memorySessionToken = token;
}

export function getSessionToken(): string | null {
  return memorySessionToken;
}

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE_URL}${path}`;
}

export class ApiError extends Error {
  status: number;
  code: string;
  data?: unknown;
  constructor(message: string, status: number, code: string, data?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set("X-Requested-With", "XMLHttpRequest");

  if (memorySessionToken) {
    headers.set("Authorization", `Bearer ${memorySessionToken}`);
  }

  const isFormData = options.body instanceof FormData;
  if (!isFormData && options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(resolveApiUrl(path), {
    ...options,
    headers,
    credentials: "include",
  });

  const contentType = response.headers.get("content-type") || "";
  const isJson = contentType.includes("application/json");
  const payload = isJson ? await response.json() : await response.text();

  if (!response.ok) {
    const errObj = (isJson ? payload : {}) as { error?: string; code?: string };
    const missingBackendHint =
      response.status === 404 && !API_BASE_URL && !isJson
        ? "Cannot reach the backend API (404). Make sure the backend service URL is set in VITE_API_BASE_URL and the frontend is redeployed."
        : null;
    throw new ApiError(
      errObj.error ||
        missingBackendHint ||
        `Request failed with status ${response.status}`,
      response.status,
      errObj.code || "REQUEST_FAILED",
      payload
    );
  }

  return payload as T;
}

export function buildAttachmentUrl(
  accountId: string,
  uid: number,
  attachmentId: string,
  folder: string
): string {
  const params = new URLSearchParams({ folder });
  return resolveApiUrl(
    `/api/messages/${encodeURIComponent(accountId)}/${uid}/attachments/${encodeURIComponent(attachmentId)}?${params.toString()}`
  );
}

export async function apiDownload(
  path: string,
  fallbackFilename: string
): Promise<{ filename: string; headers: Headers }> {
  const headers = new Headers();
  headers.set("X-Requested-With", "XMLHttpRequest");
  if (memorySessionToken) {
    headers.set("Authorization", `Bearer ${memorySessionToken}`);
  }

  const response = await fetch(resolveApiUrl(path), {
    method: "GET",
    headers,
    credentials: "include",
  });

  if (!response.ok) {
    const contentType = response.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const errObj = (isJson ? await response.json().catch(() => ({})) : {}) as {
      error?: string;
      code?: string;
    };
    throw new ApiError(
      errObj.error || `Export failed with status ${response.status}`,
      response.status,
      errObj.code || "EXPORT_FAILED"
    );
  }

  const disposition = response.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="([^"]+)"/i);
  const filename = match?.[1] || fallbackFilename;

  const blob = await response.blob();
  const blobUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }

  return { filename, headers: response.headers };
}
