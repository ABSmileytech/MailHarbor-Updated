import { store } from "../db/store.ts";

const REDACTED_KEYS = new Set([
  "password",
  "imappassword",
  "smtppassword",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "authorization",
  "cookie",
  "body",
  "bodyhtml",
  "bodytext",
  "ciphertext",
  "authtag",
]);

function sanitizeMetadata(
  raw?: Record<string, unknown>
): Record<string, unknown> {
  if (!raw) return {};
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      safe[key] = "[REDACTED]";
    } else if (typeof value === "string" && value.length > 240) {
      safe[key] = `${value.slice(0, 240)}...`;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      safe[key] = sanitizeMetadata(value as Record<string, unknown>);
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

export async function recordAudit(input: {
  tenantId?: string | null;
  actorUserId?: string | null;
  actorType: "user" | "platform_admin" | "system";
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome: "success" | "denied" | "failure";
  ipAddress?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    await store.appendAuditLog({
      ...input,
      metadata: sanitizeMetadata(input.metadata),
    });
  } catch (err) {
    // Audit logging must not leak credentials or break primary error handling
    console.error("[audit] Failed to write audit event:", (err as Error).message);
  }
}
