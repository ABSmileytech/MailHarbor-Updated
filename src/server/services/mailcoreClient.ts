import crypto from "node:crypto";
import { importPKCS8, SignJWT } from "jose";
import { config } from "../config.ts";
import { computeBodySha256Hex } from "./platformSigning.ts";

let cachedPrivatePem = "";
let cachedPrivateKey: CryptoKey | Uint8Array | null = null;

async function getSigningKey(pem: string) {
  if (cachedPrivateKey && cachedPrivatePem === pem) return cachedPrivateKey;
  const key = await importPKCS8(pem, "EdDSA");
  cachedPrivatePem = pem;
  cachedPrivateKey = key;
  return key;
}

export function isMailcorePullConfigured(): boolean {
  return Boolean(
    config.platform.mailcoreApiBaseUrl() &&
      config.platform.outboundPrivateKeyPem()
  );
}

function validateMailcoreBaseUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("MAILCORE_API_BASE_URL must use https:// or http://");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal"
  ) {
    throw new Error("MAILCORE_API_BASE_URL points to a disallowed metadata host.");
  }
  return parsed;
}

async function signOutboundRequest(
  method: string,
  path: string,
  rawBody: string
): Promise<string> {
  const key = await getSigningKey(config.platform.outboundPrivateKeyPem());
  const keyId = config.platform.outboundKeyId();
  const header: { alg: string; kid?: string } = { alg: "EdDSA" };
  if (keyId) header.kid = keyId;

  return new SignJWT({
    method: method.toUpperCase(),
    path,
    bodyHash: computeBodySha256Hex(rawBody),
  })
    .setProtectedHeader(header)
    .setIssuer(config.platform.outboundIssuer())
    .setAudience(config.platform.outboundAudience())
    .setIssuedAt()
    .setExpirationTime("2m")
    .setJti(crypto.randomUUID())
    .sign(key);
}

export interface MailcoreAuthoritativeLicencePayload {
  licenceId?: string | null;
  licenceKey: string;
  externalTenantId?: string | null;
  tenantId?: string | null;
  status: string;
  planCode?: string;
  planType?: string;
  maxUsers?: number | null;
  maxMailboxes?: number | null;
  maxTotalMailboxes?: number | null;
  maxPrimaryMailboxes?: number | null;
  maxConnectedAccounts?: number | null;
  maxAttachmentSizeMb?: number | null;
  features?: string[] | Record<string, unknown>;
  startsAt?: string | null;
  expiresAt?: string | null;
  renewedAt?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
  version?: number;
  sourceVersion?: number;
  signature?: string | null;
}

export async function requestMailcoreLicenceActivation(input: {
  licenceKey: string;
  canonicalTenantId: string;
  internalTenantId: string;
  organizationName: string;
}): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
  licence?: MailcoreAuthoritativeLicencePayload;
}> {
  const baseUrl = validateMailcoreBaseUrl(config.platform.mailcoreApiBaseUrl());
  const endpointPath = "/licences/activate";
  const url = new URL(`${baseUrl.pathname.replace(/\/+$/, "")}${endpointPath}`, baseUrl);
  const rawBody = JSON.stringify({
    licenceKey: input.licenceKey,
    tenantId: input.canonicalTenantId,
    internalTenantId: input.internalTenantId,
    organizationName: input.organizationName,
  });

  const jwt = await signOutboundRequest("POST", url.pathname, rawBody);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${jwt}`,
    "X-Idempotency-Key": crypto.randomUUID(),
  };
  const keyId = config.platform.outboundKeyId();
  if (keyId) headers["X-Platform-Key-Id"] = keyId;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url.toString(), {
      method: "POST",
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      licence?: MailcoreAuthoritativeLicencePayload;
    };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: json.code || "MAILCORE_REJECTED",
        error: json.error || `Mailcore returned HTTP ${res.status}.`,
      };
    }
    if (!json.licence || !json.licence.licenceKey) {
      return {
        ok: false,
        status: 502,
        code: "INVALID_MAILCORE_RESPONSE",
        error: "Mailcore did not return authoritative licence details.",
      };
    }
    return { ok: true, status: res.status, licence: json.licence };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: "MAILCORE_UNREACHABLE",
      error:
        err instanceof Error && err.name === "AbortError"
          ? "Mailcore API timed out while validating the licence key."
          : "Could not reach Mailcore API to validate the licence key.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchMailcoreTenantSnapshot(canonicalTenantId: string): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
  tenantStatus?: string;
  licence?: MailcoreAuthoritativeLicencePayload | null;
}> {
  const baseUrl = validateMailcoreBaseUrl(config.platform.mailcoreApiBaseUrl());
  const endpointPath = `/tenants/${encodeURIComponent(canonicalTenantId)}`;
  const url = new URL(`${baseUrl.pathname.replace(/\/+$/, "")}${endpointPath}`, baseUrl);
  const jwt = await signOutboundRequest("GET", url.pathname, "");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${jwt}`,
  };
  const keyId = config.platform.outboundKeyId();
  if (keyId) headers["X-Platform-Key-Id"] = keyId;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url.toString(), {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      tenant?: { status?: string };
      licence?: MailcoreAuthoritativeLicencePayload | null;
    };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: json.code || "MAILCORE_SYNC_FAILED",
        error: json.error || `Mailcore returned HTTP ${res.status}.`,
      };
    }
    return {
      ok: true,
      status: res.status,
      tenantStatus: json.tenant?.status,
      licence: json.licence ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: "MAILCORE_UNREACHABLE",
      error:
        err instanceof Error && err.name === "AbortError"
          ? "Mailcore API timed out during sync."
          : "Could not reach Mailcore API during sync.",
    };
  } finally {
    clearTimeout(timeout);
  }
}
