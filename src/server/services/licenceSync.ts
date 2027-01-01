import { config } from "../config.ts";
import { store } from "../db/store.ts";
import type {
  SubscriptionEntitlementRecord,
  TenantLicenceRecord,
  TenantRecord,
} from "../db/types.ts";
import {
  PLAN_CATALOG,
  defaultGraceEndDate,
  getPlanFeatures,
} from "./entitlement.ts";

export type CanonicalLicenseStatus =
  | "active"
  | "grace_period"
  | "suspended"
  | "expired"
  | "revoked";

export function normalizePlanCode(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "pro" || lower === "business_pro") return "professional";
  return lower || "free";
}

export function normalizeLicenseStatus(
  raw: string | undefined,
  eventType?: string
): CanonicalLicenseStatus {
  const evt = (eventType ?? "").trim().toLowerCase();
  if (evt === "licence.revoked" || evt === "license.revoked") return "revoked";
  if (evt === "licence.suspended" || evt === "license.suspended") return "suspended";
  if (evt === "licence.expired" || evt === "license.expired") return "expired";

  const lower = (raw ?? "active").trim().toLowerCase();
  if (lower === "active" || lower === "trialing" || lower === "trial" || lower === "unassigned") {
    return "active";
  }
  if (lower === "grace_period" || lower === "past_due") {
    return "grace_period";
  }
  if (lower === "suspended" || lower === "paused") {
    return "suspended";
  }
  if (lower === "revoked") {
    return "revoked";
  }
  if (lower === "expired" || lower === "cancelled" || lower === "canceled") {
    return "expired";
  }
  return "active";
}

export function getPlanDefaults(planCode: string) {
  const normalized = normalizePlanCode(planCode);
  const entry = PLAN_CATALOG.find((p) => p.planType === normalized);
  return {
    planType: normalized,
    maxUsers:
      entry === undefined
        ? config.defaultFreePlan.maxUsers
        : (entry.maxUsers ?? 10000),
    maxMailboxes:
      entry === undefined
        ? config.defaultFreePlan.maxMailboxes
        : (entry.maxMailboxes ?? 10000),
    maxAttachmentSizeMb: config.defaultFreePlan.maxAttachmentSizeMb,
    features: getPlanFeatures(normalized),
  };
}

export function parseDateInput(
  raw: string | null | undefined,
  fallback: Date | null
): Date | null {
  if (raw === undefined) return fallback;
  if (raw === null || raw === "") return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

/**
 * Accepts either a list of enabled feature names (`string[]`) or a feature-flag
 * object map (e.g. `{ custom_branding: true, sso: false }`).
 * For object maps, explicit truthy entries are added to `baseFeatures` and
 * explicit falsy entries are removed so partial maps don't disable core mail access.
 */
export function normalizeFeaturesInput(
  raw: unknown,
  baseFeatures?: string[]
): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  if (raw && typeof raw === "object") {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 0) return undefined;
    const set = new Set<string>(baseFeatures ?? []);
    for (const [rawKey, value] of entries) {
      const key = rawKey.trim();
      if (!key) continue;
      if (value === true || value === 1 || value === "enabled") {
        set.add(key);
      } else if (value === false || value === 0 || value === "disabled") {
        set.delete(key);
      }
    }
    return [...set];
  }
  return undefined;
}

export interface LicenceSyncInput {
  licenceKey?: string | null;
  licenceId?: string | null;
  planCode?: string;
  planType?: string;
  status?: string;
  licenseStatus?: string;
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
  gracePeriodEndsAt?: string | null;
  sourceVersion?: number;
  version?: number;
  signature?: string | null;
  entitlement?: Record<string, unknown>;
  eventId?: string | null;
  eventType?: string | null;
  forceReconcile?: boolean;
}

export class LicenceSyncError extends Error {
  statusCode: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(
    message: string,
    code: string,
    statusCode: number,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "LicenceSyncError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function asPositiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

function asOptionalStr(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v === "string") return v.trim() || null;
  return undefined;
}

export async function applyAuthoritativeLicenceToTenant(params: {
  tenant: TenantRecord;
  input: LicenceSyncInput;
  eventType?: string;
  eventId?: string | null;
  forceReconcile?: boolean;
}): Promise<{
  entitlement: SubscriptionEntitlementRecord;
  licence: TenantLicenceRecord | null;
  version: number;
}> {
  const { tenant, input } = params;
  const entObj = input.entitlement ?? {};
  const existingEnt = await store.getOrCreateEntitlement(tenant.id);
  const existingLicByTenant = await store.findLicenceByTenantId(tenant.id);
  const suppliedKey =
    (input.licenceKey ?? asOptionalStr(entObj.licenceKey) ?? undefined)?.toUpperCase() ||
    null;

  // Enforce 1 licence <-> 1 tenant strictly before mutating anything
  if (suppliedKey) {
    const existingByKey = await store.findLicenceByKey(suppliedKey);
    if (
      existingByKey &&
      existingByKey.tenantId &&
      existingByKey.tenantId !== tenant.id
    ) {
      throw new LicenceSyncError(
        "This licence key is already assigned to a different tenant.",
        "LICENCE_TENANT_MISMATCH",
        409
      );
    }
  }

  const suppliedVersion =
    input.sourceVersion ??
    input.version ??
    (typeof entObj.sourceVersion === "number"
      ? entObj.sourceVersion
      : typeof entObj.version === "number"
        ? entObj.version
        : undefined);

  const force = Boolean(params.forceReconcile || input.forceReconcile);
  if (
    !force &&
    suppliedVersion !== undefined &&
    suppliedVersion < existingEnt.sourceVersion
  ) {
    throw new LicenceSyncError(
      "Stale entitlement version ignored.",
      "STALE_VERSION",
      409,
      { currentVersion: existingEnt.sourceVersion }
    );
  }

  const nextVersion = suppliedVersion ?? existingEnt.sourceVersion + 1;
  const effectiveEventType = params.eventType ?? input.eventType ?? "subscription.changed";
  const effectiveEventId = params.eventId ?? input.eventId ?? null;

  const targetPlan = String(
    input.planCode ??
      input.planType ??
      entObj.planCode ??
      entObj.planType ??
      existingEnt.planType ??
      "free"
  );
  const defaults = getPlanDefaults(targetPlan);
  const rawStatus =
    input.status ??
    input.licenseStatus ??
    (typeof entObj.licenseStatus === "string"
      ? entObj.licenseStatus
      : typeof entObj.status === "string"
        ? entObj.status
        : undefined);
  const nextStatus = normalizeLicenseStatus(rawStatus, effectiveEventType);

  const resolvedMaxUsers =
    input.maxUsers === null
      ? 10000
      : (input.maxUsers ?? asPositiveInt(entObj.maxUsers) ?? defaults.maxUsers);

  const combinedMailboxes =
    typeof input.maxPrimaryMailboxes === "number" ||
    typeof input.maxConnectedAccounts === "number"
      ? (input.maxPrimaryMailboxes ?? 1) + (input.maxConnectedAccounts ?? 0)
      : undefined;

  const resolvedMaxMailboxes =
    input.maxMailboxes === null ||
    input.maxTotalMailboxes === null ||
    (input.maxMailboxes === undefined &&
      input.maxTotalMailboxes === undefined &&
      (input.maxPrimaryMailboxes === null ||
        input.maxConnectedAccounts === null))
      ? 10000
      : (input.maxMailboxes ??
        input.maxTotalMailboxes ??
        (combinedMailboxes && combinedMailboxes > 0
          ? combinedMailboxes
          : undefined) ??
        asPositiveInt(entObj.maxTotalMailboxes) ??
        asPositiveInt(entObj.maxMailboxes) ??
        defaults.maxMailboxes);

  const resolvedMaxAttachmentSizeMb =
    input.maxAttachmentSizeMb === null
      ? defaults.maxAttachmentSizeMb
      : (input.maxAttachmentSizeMb ??
        asPositiveInt(entObj.maxAttachmentSizeMb) ??
        defaults.maxAttachmentSizeMb);

  const resolvedFeatures =
    normalizeFeaturesInput(input.features, defaults.features) ??
    normalizeFeaturesInput(entObj.features, defaults.features) ??
    defaults.features;

  const now = new Date();
  const startsAt = parseDateInput(
    input.startsAt !== undefined ? input.startsAt : asOptionalStr(entObj.startsAt),
    existingEnt.startsAt
  );
  const expiresAt = parseDateInput(
    input.expiresAt !== undefined ? input.expiresAt : asOptionalStr(entObj.expiresAt),
    existingEnt.expiresAt
  );
  const renewedAt = parseDateInput(
    input.renewedAt !== undefined ? input.renewedAt : asOptionalStr(entObj.renewedAt),
    existingEnt.renewedAt
  );
  const revokedAt =
    nextStatus === "revoked"
      ? parseDateInput(
          input.revokedAt !== undefined
            ? input.revokedAt
            : asOptionalStr(entObj.revokedAt),
          existingEnt.revokedAt ?? now
        )
      : null;
  const revocationReason =
    nextStatus === "revoked"
      ? (input.revocationReason ??
        asOptionalStr(entObj.revocationReason) ??
        existingEnt.revocationReason ??
        "Revoked by platform administration.")
      : null;

  const gracePeriodEndsAt =
    nextStatus === "revoked" || nextStatus === "suspended"
      ? null
      : input.gracePeriodEndsAt
        ? new Date(input.gracePeriodEndsAt)
        : defaultGraceEndDate(expiresAt ?? now);

  const resolvedLicenceKey =
    suppliedKey ?? existingLicByTenant?.licenceKey ?? existingEnt.licenceKey ?? null;
  const resolvedLicenceId =
    input.licenceId ??
    asOptionalStr(entObj.licenceId) ??
    existingLicByTenant?.licenceId ??
    existingEnt.licenceId ??
    null;

  const canonicalExtId = tenant.externalTenantId || existingEnt.externalTenantId || null;

  let savedLicence: TenantLicenceRecord | null = null;
  if (resolvedLicenceKey) {
    savedLicence = await store.upsertTenantLicence({
      licenceKey: resolvedLicenceKey,
      licenceId: resolvedLicenceId,
      tenantId: tenant.id,
      externalTenantId: canonicalExtId,
      status: nextStatus,
      planType: defaults.planType,
      maxUsers: resolvedMaxUsers,
      maxMailboxes: resolvedMaxMailboxes,
      maxPrimaryMailboxes:
        input.maxPrimaryMailboxes !== undefined
          ? input.maxPrimaryMailboxes
          : Math.min(1, resolvedMaxMailboxes),
      maxConnectedAccounts:
        input.maxConnectedAccounts !== undefined
          ? input.maxConnectedAccounts
          : Math.max(0, resolvedMaxMailboxes - Math.min(1, resolvedMaxMailboxes)),
      maxAttachmentSizeMb: resolvedMaxAttachmentSizeMb,
      features: resolvedFeatures,
      startsAt,
      expiresAt,
      renewedAt,
      revokedAt,
      revocationReason,
      sourceVersion: nextVersion,
      signature: input.signature ?? null,
      lastEventId: effectiveEventId,
      lastEventType: effectiveEventType,
      lastSyncStatus: "synced",
      lastSyncError: null,
      lastSyncedAt: now,
    });
  }

  const entitlement = await store.upsertEntitlement(tenant.id, {
    planType: defaults.planType,
    maxUsers: resolvedMaxUsers,
    maxMailboxes: resolvedMaxMailboxes,
    maxAttachmentSizeMb: resolvedMaxAttachmentSizeMb,
    features: resolvedFeatures,
    licenseStatus: nextStatus,
    sourceVersion: nextVersion,
    verifiedAt: now,
    expiresAt,
    gracePeriodEndsAt,
    externalTenantId: canonicalExtId,
    licenceId: resolvedLicenceId,
    licenceKey: resolvedLicenceKey,
    startsAt,
    renewedAt,
    revokedAt,
    revocationReason,
    lastSyncStatus: "synced",
    lastSyncError: null,
    lastSyncedAt: now,
    lastEventId: effectiveEventId,
    lastEventType: effectiveEventType,
    authoritativeSource: "mailcore",
  });

  return {
    entitlement,
    licence: savedLicence,
    version: nextVersion,
  };
}
