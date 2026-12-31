import crypto from "node:crypto";
import { config } from "../config.ts";
import type { PublicEntitlement } from "../../shared/types.ts";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function computeBodySha256Hex(rawBody: Buffer | string | undefined): string {
  const buf =
    rawBody === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(rawBody)
        ? rawBody
        : Buffer.from(rawBody, "utf8");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!normA || !normB || normA.length !== normB.length) return false;
  const bufA = Buffer.from(normA, "utf8");
  const bufB = Buffer.from(normB, "utf8");
  return crypto.timingSafeEqual(bufA, bufB);
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function signPayloadHmac(
  payload: unknown,
  secret = config.platform.entitlementSigningSecret()
): string | null {
  if (!secret) return null;
  return crypto
    .createHmac("sha256", secret)
    .update(canonicalJson(payload))
    .digest("hex");
}

export function verifyPayloadHmac(
  payload: unknown,
  providedSignature: string,
  secret = config.platform.entitlementSigningSecret()
): boolean {
  if (!secret || !providedSignature) return false;
  const expected = signPayloadHmac(payload, secret);
  if (!expected) return false;
  return timingSafeHexEqual(expected, providedSignature);
}

/**
 * Derives a deterministic, non-secret licence key identifier (`MC-XXXX-XXXX-XXXX-XXXX`)
 * for a tenant so repeated idempotent queries return the same licence reference.
 */
export function deriveLicenceKey(tenantId: string): string {
  const secret = config.platform.entitlementSigningSecret();
  const digest = secret
    ? crypto.createHmac("sha256", secret).update(`licence:${tenantId}`).digest("hex")
    : crypto.createHash("sha256").update(`licence:${tenantId}`).digest("hex");
  const upper = digest.slice(0, 16).toUpperCase();
  return `MC-${upper.slice(0, 4)}-${upper.slice(4, 8)}-${upper.slice(8, 12)}-${upper.slice(12, 16)}`;
}

export interface SignedEntitlementPayload extends PublicEntitlement {
  planCode: string;
  maxPrimaryMailboxes: number;
  maxConnectedAccounts: number;
  maxTotalMailboxes: number;
  version: number;
  signature: string | null;
}

export function buildSignedPlatformEntitlement(
  entitlement: PublicEntitlement,
  tenantExternalOrId: string
): SignedEntitlementPayload {
  const maxPrimaryMailboxes = Math.min(1, entitlement.maxMailboxes);
  const maxConnectedAccounts = Math.max(
    0,
    entitlement.maxMailboxes - maxPrimaryMailboxes
  );
  const core = {
    tenantId: tenantExternalOrId,
    planCode: entitlement.planType,
    maxUsers: entitlement.maxUsers,
    maxPrimaryMailboxes,
    maxConnectedAccounts,
    maxTotalMailboxes: entitlement.maxMailboxes,
    maxAttachmentSizeMb: entitlement.maxAttachmentSizeMb,
    version: entitlement.sourceVersion,
    licenseStatus: entitlement.licenseStatus,
    expiresAt: entitlement.expiresAt,
  };
  const signature = signPayloadHmac(core);
  return {
    ...entitlement,
    planCode: entitlement.planType,
    maxPrimaryMailboxes,
    maxConnectedAccounts,
    maxTotalMailboxes: entitlement.maxMailboxes,
    version: entitlement.sourceVersion,
    signature,
  };
}

export function buildSignedLicence(
  tenantExternalOrId: string,
  status: string,
  expiresAt: string | null
): {
  licenceKey: string;
  status: string;
  expiresAt: string | null;
  signature: string | null;
} {
  const licenceKey = deriveLicenceKey(tenantExternalOrId);
  const core = {
    licenceKey,
    tenantId: tenantExternalOrId,
    status,
    expiresAt,
  };
  return {
    ...core,
    signature: signPayloadHmac(core),
  };
}
