import crypto from "node:crypto";
import { SignJWT } from "jose";
import { config } from "../config.ts";
import { computeBodySha256Hex } from "./platformSigning.ts";
import { normalizeFeaturesInput } from "./licenceSync.ts";
import type { PlanCatalogEntry } from "../../shared/types.ts";

type OutboundAlg = "EdDSA" | "RS256" | "ES256";

let cachedPrivatePem = "";
let cachedSigningEntry: { key: crypto.KeyObject; alg: OutboundAlg } | null = null;

function detectOutboundSigningAlg(key: crypto.KeyObject): OutboundAlg {
  const keyType = key.asymmetricKeyType;
  if (keyType === "ed25519") return "EdDSA";
  if (keyType === "rsa") return "RS256";
  if (keyType === "ec") {
    const curve = key.asymmetricKeyDetails?.namedCurve;
    if (curve === "prime256v1" || curve === "P-256") return "ES256";
    throw new Error(
      `Unsupported EC curve "${curve || "unknown"}" in MAILHARBOR_PRIVATE_KEY_PEM. Use Ed25519 (EdDSA), RSA (RS256), or EC P-256 (ES256).`
    );
  }
  throw new Error(
    `Unsupported private key type "${keyType || "unknown"}" in MAILHARBOR_PRIVATE_KEY_PEM. Use Ed25519 (EdDSA), RSA (RS256), or EC P-256 (ES256).`
  );
}

function getSigningKey(pem: string): { key: crypto.KeyObject; alg: OutboundAlg } {
  if (cachedSigningEntry && cachedPrivatePem === pem) return cachedSigningEntry;
  if (/BEGIN (?:[A-Z0-9 ]+ )?PUBLIC KEY/.test(pem)) {
    throw new Error(
      "MAILHARBOR_PRIVATE_KEY_PEM contains a public key. Paste the private key instead."
    );
  }
  const key = crypto.createPrivateKey(pem);
  const alg = detectOutboundSigningAlg(key);
  cachedPrivatePem = pem;
  cachedSigningEntry = { key, alg };
  return cachedSigningEntry;
}

export function getMailcorePullConfigStatus(): {
  configured: boolean;
  hasBaseUrl: boolean;
  hasPrivateKey: boolean;
} {
  const hasBaseUrl = Boolean(config.platform.mailcoreApiBaseUrl());
  const hasPrivateKey = Boolean(config.platform.outboundPrivateKeyPem());
  return {
    configured: hasBaseUrl && hasPrivateKey,
    hasBaseUrl,
    hasPrivateKey,
  };
}

export function isMailcorePullConfigured(): boolean {
  return getMailcorePullConfigStatus().configured;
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
  const { key, alg } = getSigningKey(config.platform.outboundPrivateKeyPem());
  const keyId = config.platform.outboundKeyId();
  const header: { alg: OutboundAlg; kid?: string } = { alg };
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
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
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
          : err instanceof Error && err.message
            ? `Could not contact Mailcore API: ${err.message}`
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
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const baseUrl = validateMailcoreBaseUrl(config.platform.mailcoreApiBaseUrl());
    const endpointPath = `/tenants/${encodeURIComponent(canonicalTenantId)}`;
    const url = new URL(`${baseUrl.pathname.replace(/\/+$/, "")}${endpointPath}`, baseUrl);
    const jwt = await signOutboundRequest("GET", url.pathname, "");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
    };
    const keyId = config.platform.outboundKeyId();
    if (keyId) headers["X-Platform-Key-Id"] = keyId;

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
          : err instanceof Error && err.message
            ? `Could not contact Mailcore API: ${err.message}`
            : "Could not reach Mailcore API during sync.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function asFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function formatPriceLabel(
  price: number | null,
  currencyRaw: unknown,
  intervalRaw: unknown,
  explicitLabel: unknown
): string {
  if (typeof explicitLabel === "string" && explicitLabel.trim()) {
    return explicitLabel.trim();
  }
  if (price === null) return "Custom";
  const currency =
    typeof currencyRaw === "string" && currencyRaw.trim()
      ? currencyRaw.trim().toUpperCase()
      : "NGN";
  const symbol =
    currency === "NGN" ? "₦" : currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : `${currency} `;
  if (price === 0) return `${symbol}0`;
  const interval =
    typeof intervalRaw === "string" && intervalRaw.trim()
      ? intervalRaw.trim().toLowerCase()
      : "mo";
  const suffix = interval.startsWith("year") || interval === "yr" || interval === "annual" ? "yr" : "mo";
  return `${symbol}${price.toLocaleString("en-US")} / ${suffix}`;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractRawPlanList(json: unknown): { items: unknown[]; foundContainer: boolean } {
  if (Array.isArray(json)) {
    return { items: json, foundContainer: true };
  }
  const root = asRecord(json);
  if (!root) return { items: [], foundContainer: false };

  const arrayCandidates = [
    root.plans,
    root.catalog,
    root.items,
    root.tiers,
    root.pricing,
    root.results,
    root.data,
  ];
  for (const candidate of arrayCandidates) {
    if (Array.isArray(candidate)) {
      return { items: candidate, foundContainer: true };
    }
  }

  const nestedData = asRecord(root.data);
  if (nestedData) {
    for (const candidate of [
      nestedData.plans,
      nestedData.catalog,
      nestedData.items,
      nestedData.tiers,
      nestedData.pricing,
      nestedData.results,
    ]) {
      if (Array.isArray(candidate)) {
        return { items: candidate, foundContainer: true };
      }
    }
  }

  // Handle keyed map shapes such as { plans: { free: {...}, starter: {...} } }
  for (const candidate of [root.plans, root.catalog, nestedData?.plans, nestedData?.catalog]) {
    const mapObj = asRecord(candidate);
    if (!mapObj) continue;
    const entries = Object.entries(mapObj)
      .filter(([, value]) => asRecord(value) !== null)
      .map(([key, value]) => ({
        planType: key,
        ...(value as Record<string, unknown>),
      }));
    if (entries.length > 0) {
      return { items: entries, foundContainer: true };
    }
  }

  // Handle a single plan object returned directly
  if (
    typeof (root.planType ?? root.plan_type ?? root.planCode ?? root.plan_code) === "string"
  ) {
    return { items: [root], foundContainer: true };
  }

  return { items: [], foundContainer: false };
}

function normalizeMailcorePlan(raw: unknown, index: number): PlanCatalogEntry | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (obj.isActive === false || obj.is_active === false || obj.active === false) {
    return null;
  }

  const rawCode =
    obj.planType ??
    obj.plan_type ??
    obj.planCode ??
    obj.plan_code ??
    obj.code ??
    obj.slug ??
    obj.plan_slug ??
    obj.tierCode ??
    obj.tier_code ??
    obj.key ??
    obj.id ??
    obj.plan;
  if (typeof rawCode !== "string" || !rawCode.trim()) return null;
  const planType = rawCode.trim().toLowerCase();
  const name =
    [obj.name, obj.displayName, obj.display_name, obj.title, obj.label].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    )?.trim() || planType.charAt(0).toUpperCase() + planType.slice(1);

  const minorUnits =
    asFiniteNumber(obj.priceKobo) ??
    asFiniteNumber(obj.price_kobo) ??
    asFiniteNumber(obj.priceCents) ??
    asFiniteNumber(obj.price_cents) ??
    asFiniteNumber(obj.amountCents) ??
    asFiniteNumber(obj.amount_cents);

  const price =
    asFiniteNumber(obj.priceMonthlyNgn) ??
    asFiniteNumber(obj.price_monthly_ngn) ??
    asFiniteNumber(obj.monthlyPriceNgn) ??
    asFiniteNumber(obj.monthly_price_ngn) ??
    asFiniteNumber(obj.priceMonthly) ??
    asFiniteNumber(obj.price_monthly) ??
    asFiniteNumber(obj.monthlyPrice) ??
    asFiniteNumber(obj.monthly_price) ??
    asFiniteNumber(obj.priceNgn) ??
    asFiniteNumber(obj.price_ngn) ??
    asFiniteNumber(obj.amountNgn) ??
    asFiniteNumber(obj.amount_ngn) ??
    asFiniteNumber(obj.price) ??
    asFiniteNumber(obj.amount) ??
    (minorUnits !== null ? minorUnits / 100 : null);

  const limits = asRecord(obj.limits);
  const rawMaxMailboxes =
    obj.maxMailboxes ??
    obj.max_mailboxes ??
    obj.maxTotalMailboxes ??
    obj.max_total_mailboxes ??
    limits?.maxMailboxes ??
    limits?.max_mailboxes ??
    limits?.maxTotalMailboxes ??
    limits?.max_total_mailboxes;
  const maxMailboxes =
    rawMaxMailboxes === null ? null : asFiniteNumber(rawMaxMailboxes);

  const rawMaxUsers =
    obj.maxUsers ?? obj.max_users ?? limits?.maxUsers ?? limits?.max_users;
  const maxUsers = rawMaxUsers === null ? null : asFiniteNumber(rawMaxUsers);

  const features = normalizeFeaturesInput(obj.features) ?? [];
  const rawHighlights = Array.isArray(obj.highlights)
    ? obj.highlights.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
    : [];

  const highlights =
    rawHighlights.length > 0
      ? rawHighlights
      : [
          maxMailboxes === null
            ? "Unlimited connected mailboxes"
            : `Up to ${maxMailboxes} connected mailbox${maxMailboxes === 1 ? "" : "es"}`,
          maxUsers === null
            ? "Unlimited workspace users"
            : `${maxUsers} workspace user${maxUsers === 1 ? "" : "s"}`,
          "Two-factor authentication (TOTP)",
        ];

  const sortOrder =
    asFiniteNumber(obj.sortOrder) ??
    asFiniteNumber(obj.sort_order) ??
    asFiniteNumber(obj.tier) ??
    asFiniteNumber(obj.rank) ??
    index;

  const description =
    [obj.description, obj.summary, obj.tagline].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0
    )?.trim() ?? null;

  return {
    planType,
    name,
    description,
    priceMonthlyNgn: price,
    priceLabel: formatPriceLabel(
      price,
      obj.currency ?? obj.currencyCode ?? obj.currency_code,
      obj.billingInterval ?? obj.billing_interval ?? obj.interval,
      obj.priceLabel ?? obj.price_label
    ),
    maxMailboxes,
    maxUsers,
    features,
    highlights,
    sortOrder,
    source: "mailcore",
  };
}

export function sortPlansByTier(plans: PlanCatalogEntry[]): PlanCatalogEntry[] {
  const knownRank: Record<string, number> = {
    free: 0,
    starter: 1,
    professional: 2,
    pro: 2,
    business_pro: 2,
    business: 3,
    enterprise: 4,
  };
  return [...plans].sort((a, b) => {
    const aOrder = a.sortOrder ?? knownRank[a.planType.toLowerCase()];
    const bOrder = b.sortOrder ?? knownRank[b.planType.toLowerCase()];
    if (aOrder !== undefined && bOrder !== undefined && aOrder !== bOrder) {
      return aOrder - bOrder;
    }
    const aPrice = a.priceMonthlyNgn === null ? Number.MAX_SAFE_INTEGER : a.priceMonthlyNgn;
    const bPrice = b.priceMonthlyNgn === null ? Number.MAX_SAFE_INTEGER : b.priceMonthlyNgn;
    if (aPrice !== bPrice) return aPrice - bPrice;
    const aMb = a.maxMailboxes === null ? Number.MAX_SAFE_INTEGER : a.maxMailboxes;
    const bMb = b.maxMailboxes === null ? Number.MAX_SAFE_INTEGER : b.maxMailboxes;
    return aMb - bMb;
  });
}

export async function fetchMailcorePlans(): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
  plans?: PlanCatalogEntry[];
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const baseUrl = validateMailcoreBaseUrl(config.platform.mailcoreApiBaseUrl());
    const endpointPath = "/plans";
    const url = new URL(`${baseUrl.pathname.replace(/\/+$/, "")}${endpointPath}`, baseUrl);
    const jwt = await signOutboundRequest("GET", url.pathname, "");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
    };
    const keyId = config.platform.outboundKeyId();
    if (keyId) headers["X-Platform-Key-Id"] = keyId;

    const res = await fetch(url.toString(), {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const contentType = res.headers.get("content-type") || "";
    const rawText = await res.text();
    let json: unknown = null;
    if (rawText.trim()) {
      try {
        json = JSON.parse(rawText);
      } catch {
        return {
          ok: false,
          status: res.ok ? 502 : res.status,
          code: "INVALID_MAILCORE_RESPONSE",
          error: `Mailcore /plans returned non-JSON (${contentType || "unknown content-type"}). Confirm MAILCORE_API_BASE_URL points to Mailcore's platform API base URL.`,
        };
      }
    }
    if (!res.ok) {
      const errObj = asRecord(json) ?? {};
      return {
        ok: false,
        status: res.status,
        code: (typeof errObj.code === "string" && errObj.code) || "MAILCORE_PLANS_FAILED",
        error:
          (typeof errObj.error === "string" && errObj.error) ||
          `Mailcore returned HTTP ${res.status} while fetching plans.`,
      };
    }
    const { items: rawList, foundContainer } = extractRawPlanList(json);
    const normalized = rawList
      .map((item, idx) => normalizeMailcorePlan(item, idx))
      .filter((p): p is PlanCatalogEntry => p !== null);
    if (normalized.length === 0) {
      const rootObj = asRecord(json);
      const topKeys = rootObj ? Object.keys(rootObj).slice(0, 8) : [];
      const firstItemObj = asRecord(rawList[0]);
      const itemKeys = firstItemObj ? Object.keys(firstItemObj).slice(0, 10) : [];
      let detail = "0 plans returned";
      if (!foundContainer && topKeys.length > 0) {
        detail = `unrecognized response keys: ${topKeys.join(", ")}`;
      } else if (rawList.length > 0 && itemKeys.length > 0) {
        detail = `${rawList.length} item(s) missing a plan code (keys: ${itemKeys.join(", ")})`;
      }
      return {
        ok: false,
        status: 502,
        code: "EMPTY_PLAN_CATALOG",
        error: `Mailcore returned an empty plans catalog (${detail}).`,
      };
    }
    return {
      ok: true,
      status: res.status,
      plans: sortPlansByTier(normalized),
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: "MAILCORE_UNREACHABLE",
      error:
        err instanceof Error && err.name === "AbortError"
          ? "Mailcore API timed out while syncing plans."
          : err instanceof Error && err.message
            ? `Could not sync plans from Mailcore: ${err.message}`
            : "Could not reach Mailcore API to sync plans.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function requestMailcorePlanChange(input: {
  canonicalTenantId: string;
  internalTenantId: string;
  currentPlanCode: string;
  targetPlanCode: string;
  action: "upgrade" | "downgrade";
}): Promise<{
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
  licence?: MailcoreAuthoritativeLicencePayload | null;
  checkoutUrl?: string | null;
  pending?: boolean;
  message?: string;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const baseUrl = validateMailcoreBaseUrl(config.platform.mailcoreApiBaseUrl());
    const endpointPath = `/tenants/${encodeURIComponent(input.canonicalTenantId)}/plan-change`;
    const url = new URL(`${baseUrl.pathname.replace(/\/+$/, "")}${endpointPath}`, baseUrl);
    const rawBody = JSON.stringify({
      tenantId: input.canonicalTenantId,
      internalTenantId: input.internalTenantId,
      currentPlanCode: input.currentPlanCode,
      targetPlanCode: input.targetPlanCode,
      action: input.action,
    });

    const jwt = await signOutboundRequest("POST", url.pathname, rawBody);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${jwt}`,
      "X-Idempotency-Key": crypto.randomUUID(),
    };
    const keyId = config.platform.outboundKeyId();
    if (keyId) headers["X-Platform-Key-Id"] = keyId;

    const res = await fetch(url.toString(), {
      method: "POST",
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      message?: string;
      pending?: boolean;
      checkoutUrl?: string;
      billingUrl?: string;
      licence?: MailcoreAuthoritativeLicencePayload | null;
      subscription?: MailcoreAuthoritativeLicencePayload | null;
    };
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: json.code || "MAILCORE_PLAN_CHANGE_REJECTED",
        error: json.error || `Mailcore returned HTTP ${res.status} for the plan change request.`,
      };
    }

    const rawUrl = json.checkoutUrl || json.billingUrl || null;
    let safeCheckoutUrl: string | null = null;
    if (typeof rawUrl === "string" && rawUrl.trim()) {
      try {
        const parsed = new URL(rawUrl.trim());
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          safeCheckoutUrl = parsed.toString();
        }
      } catch {
        safeCheckoutUrl = null;
      }
    }

    return {
      ok: true,
      status: res.status,
      licence: json.licence ?? json.subscription ?? null,
      checkoutUrl: safeCheckoutUrl,
      pending: Boolean(json.pending || safeCheckoutUrl),
      message: typeof json.message === "string" ? json.message : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: "MAILCORE_UNREACHABLE",
      error:
        err instanceof Error && err.name === "AbortError"
          ? "Mailcore API timed out while submitting the plan change."
          : err instanceof Error && err.message
            ? `Could not submit plan change to Mailcore: ${err.message}`
            : "Could not reach Mailcore API to request the plan change.",
    };
  } finally {
    clearTimeout(timeout);
  }
}
