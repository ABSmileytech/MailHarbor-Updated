import { Router } from "express";
import { z } from "zod";
import { store } from "../db/store.ts";
import { requirePlatformAuth } from "../security/platformAuth.ts";
import {
  defaultGraceEndDate,
  getPlanFeatures,
  getTenantEntitlementAndUsage,
  toPublicTenantLicence,
} from "../services/entitlement.ts";
import {
  buildSignedLicence,
  buildSignedPlatformEntitlement,
  deriveLicenceKey,
  signPayloadHmac,
  verifyPayloadHmac,
} from "../services/platformSigning.ts";
import {
  LicenceSyncError,
  applyAuthoritativeLicenceToTenant,
  getPlanDefaults,
  normalizeFeaturesInput,
  normalizeLicenseStatus,
  parseDateInput,
} from "../services/licenceSync.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";
import type { TenantLicenceRecord, TenantRecord } from "../db/types.ts";
import type { PublicEntitlement } from "../../shared/types.ts";

export const platformRouter = Router();

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LICENCE_KEY_RE = /^MC-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/i;

const SUPPORTED_PLATFORM_EVENTS = [
  "licence.created",
  "licence.updated",
  "licence.assigned",
  "licence.status_updated",
  "licence.suspended",
  "licence.revoked",
  "licence.expired",
  "subscription.changed",
  "entitlement.updated",
] as const;

function canonicalTenantIdOf(tenant: TenantRecord): string {
  return tenant.externalTenantId || tenant.id;
}

async function resolveTenant(idOrExternalId: string): Promise<TenantRecord | null> {
  const trimmed = idOrExternalId.trim();
  if (!trimmed) return null;
  if (UUID_RE.test(trimmed)) {
    const byId = await store.findTenantById(trimmed);
    if (byId) return byId;
  }
  return store.findTenantByExternalId(trimmed);
}

function formatLicenceResponse(
  stored: TenantLicenceRecord | null,
  entitlement: PublicEntitlement,
  canonicalTenantId: string
) {
  if (stored) {
    const pub = toPublicTenantLicence(stored);
    const core = {
      licenceKey: pub.licenceKey,
      tenantId: canonicalTenantId,
      status: pub.status,
      expiresAt: pub.expiresAt,
    };
    return {
      ...pub,
      signature: stored.signature ?? signPayloadHmac(core),
    };
  }
  return buildSignedLicence(
    canonicalTenantId,
    entitlement.licenseStatus,
    entitlement.expiresAt
  );
}

const isoDateTimeOrNullSchema = z
  .string()
  .datetime({ offset: true })
  .or(z.literal(""))
  .nullable()
  .optional()
  .transform((val) => (val === "" ? null : val));

const subscriptionStatusSchema = z.enum([
  "active",
  "trialing",
  "trial",
  "unassigned",
  "grace_period",
  "past_due",
  "suspended",
  "paused",
  "expired",
  "cancelled",
  "canceled",
  "revoked",
]);

const positiveIntOrNullSchema = z
  .number()
  .int()
  .min(1)
  .max(100000)
  .nullable()
  .optional();

const createTenantSchema = z
  .object({
    tenantId: z.string().trim().min(1).max(120).optional(),
    organizationName: z.string().trim().min(2).max(120).optional(),
    primaryDomain: z.string().trim().max(160).optional(),
    contactEmail: z.string().trim().email().max(255).optional(),
    externalTenantId: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(2).max(120).optional(),
    slug: z.string().trim().min(2).max(80).optional(),
    accountType: z.enum(["individual", "business"]).default("business"),
    plan: z
      .object({
        planType: z.string().trim().min(1).max(40).default("free"),
        maxUsers: z.number().int().min(1).max(10000).default(1),
        maxMailboxes: z.number().int().min(1).max(10000).default(4),
        maxAttachmentSizeMb: z.number().int().min(1).max(100).default(15),
        features: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]).optional(),
        expiresAt: isoDateTimeOrNullSchema,
      })
      .optional(),
  })
  .refine((data) => Boolean(data.organizationName || data.name), {
    message: "organizationName (or name) is required.",
    path: ["organizationName"],
  });

const statusUpdateSchema = z.object({
  status: z.enum(["active", "suspended", "grace_period", "deactivated"]),
  reason: z.string().trim().max(300).nullable().optional(),
  sourceVersion: z.number().int().min(1).optional(),
  effectiveAt: isoDateTimeOrNullSchema,
  occurredAt: isoDateTimeOrNullSchema,
  updatedAt: isoDateTimeOrNullSchema,
});

const licenceFieldsShape = {
  licenceKey: z.string().trim().min(4).max(128).nullable().optional(),
  licenceId: z.string().trim().min(1).max(128).nullable().optional(),
  planCode: z.string().trim().min(1).max(40).optional(),
  planType: z.string().trim().min(1).max(40).optional(),
  status: subscriptionStatusSchema.optional(),
  licenseStatus: subscriptionStatusSchema.optional(),
  version: z.number().int().min(1).optional(),
  sourceVersion: z.number().int().min(1).optional(),
  maxPrimaryMailboxes: z.number().int().min(0).max(100000).nullable().optional(),
  maxConnectedAccounts: z.number().int().min(0).max(100000).nullable().optional(),
  maxTotalMailboxes: positiveIntOrNullSchema,
  maxUsers: positiveIntOrNullSchema,
  maxMailboxes: positiveIntOrNullSchema,
  maxAttachmentSizeMb: z.number().int().min(1).max(100).nullable().optional(),
  features: z.union([z.array(z.string()), z.record(z.string(), z.unknown())]).optional(),
  startsAt: isoDateTimeOrNullSchema,
  expiresAt: isoDateTimeOrNullSchema,
  renewedAt: isoDateTimeOrNullSchema,
  revokedAt: isoDateTimeOrNullSchema,
  revocationReason: z.string().trim().max(400).nullable().optional(),
  gracePeriodEndsAt: isoDateTimeOrNullSchema,
  signature: z.string().trim().max(256).nullable().optional(),
  entitlement: z.record(z.string(), z.unknown()).optional(),
  eventId: z.string().trim().min(1).max(160).optional(),
  eventType: z.string().trim().min(1).max(80).optional(),
  forceReconcile: z.boolean().optional(),
};

const subscriptionUpdateSchema = z
  .object(licenceFieldsShape)
  .refine(
    (data) =>
      Boolean(
        data.planCode ||
          data.planType ||
          data.licenceKey ||
          (typeof data.entitlement?.planCode === "string" &&
            data.entitlement.planCode.trim()) ||
          (typeof data.entitlement?.planType === "string" &&
            data.entitlement.planType.trim())
      ),
    {
      message: "planCode (or planType) is required.",
      path: ["planCode"],
    }
  );

const singleLicenceSyncSchema = z.object({
  ...licenceFieldsShape,
  licenceKey: z.string().trim().min(4).max(128),
});

const platformEventSchema = z.object({
  ...licenceFieldsShape,
  eventId: z.string().trim().min(1).max(160).optional(),
  eventType: z.enum(SUPPORTED_PLATFORM_EVENTS),
  tenantId: z.string().trim().min(1).max(120).nullable().optional(),
  externalTenantId: z.string().trim().min(1).max(120).nullable().optional(),
  occurredAt: isoDateTimeOrNullSchema,
  payload: z.record(z.string(), z.unknown()).optional(),
});

const reconcileSchema = z.object({
  tenant: z
    .object({
      status: z.enum(["active", "suspended", "grace_period", "deactivated"]).optional(),
      reason: z.string().trim().max(300).nullable().optional(),
    })
    .optional(),
  subscription: z.record(z.string(), z.unknown()).optional(),
  licence: z.record(z.string(), z.unknown()).optional(),
  entitlement: z.record(z.string(), z.unknown()).optional(),
  forceReconcile: z.boolean().default(true),
});

const usageSyncSchema = z.object({
  userCount: z.number().int().min(0).max(1_000_000).optional(),
  primaryMailboxCount: z.number().int().min(0).max(1_000_000).optional(),
  connectedMailboxCount: z.number().int().min(0).max(1_000_000).optional(),
  storageUsedMb: z.number().min(0).max(100_000_000).optional(),
});

const validateLicenceSchema = z.object({
  licenceKey: z.string().trim().min(4).max(128),
  tenantId: z.string().trim().min(1).max(120).optional(),
  status: z.string().trim().min(1).max(40).optional(),
  expiresAt: isoDateTimeOrNullSchema,
  signature: z.string().trim().max(256).optional(),
  entitlement: z.record(z.string(), z.unknown()).optional(),
});

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return `${base || "tenant"}-${Math.random().toString(36).slice(2, 7)}`;
}

// Public minimal API root & health endpoints (no secrets, env vars, DB credentials, or tenant data)
platformRouter.get("/", (_req, res) => {
  res.json({
    service: "mailharbor",
    apiVersion: "v1",
    status: "healthy",
    healthEndpoint: "/api/v1/platform/health",
    timestamp: new Date().toISOString(),
  });
});

platformRouter.get("/health", (_req, res) => {
  res.json({
    status: "healthy",
    service: "mailharbor",
    apiVersion: "v1",
    timestamp: new Date().toISOString(),
  });
});

// Provision a tenant (idempotent for Mailcore Control `tenantId` payloads)
platformRouter.post(
  "/tenants",
  requirePlatformAuth("platform:tenants:write"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const input = createTenantSchema.parse(req.body);
      const externalId = input.tenantId ?? input.externalTenantId ?? null;
      const orgName = (input.organizationName ?? input.name)!.trim();
      const isMailcoreContract = Boolean(input.tenantId || input.organizationName);

      if (externalId) {
        const existing = await store.findTenantByExternalId(externalId);
        if (existing) {
          if (isMailcoreContract) {
            const [{ entitlement, usage }, storedLicence] = await Promise.all([
              getTenantEntitlementAndUsage(existing.id),
              store.findLicenceByTenantId(existing.id),
            ]);
            const signedEntitlement = buildSignedPlatformEntitlement(
              entitlement,
              externalId
            );
            const licence = formatLicenceResponse(storedLicence, entitlement, externalId);
            const responseBody = {
              idempotent: true,
              tenant: {
                id: existing.id,
                internalTenantId: existing.id,
                tenantId: externalId,
                externalTenantId: externalId,
                name: existing.name,
                slug: existing.slug,
                accountType: existing.accountType,
                status: existing.status,
                createdAt: existing.createdAt.toISOString(),
              },
              licence,
              entitlement: signedEntitlement,
              usage,
            };
            await store.recordPlatformEvent({
              jti: caller.jti,
              idempotencyKey: caller.idempotencyKey,
              tenantId: existing.id,
              endpoint: "/api/v1/platform/tenants",
              method: "POST",
              issuer: caller.issuer,
              status: "processed",
              responseCode: 200,
              responseBody,
              requestTimestamp: caller.issuedAt,
            });
            res.status(200).json(responseBody);
            return;
          }

          res.status(409).json({
            error: "Tenant with this externalTenantId already exists.",
            code: "TENANT_EXISTS",
            tenantId: existing.externalTenantId || existing.id,
            internalTenantId: existing.id,
          });
          return;
        }
      }

      const tenant = await store.createTenant({
        externalTenantId: externalId,
        name: orgName,
        slug: input.slug || slugify(input.primaryDomain || orgName),
        accountType: input.accountType,
        status: "active",
      });

      const now = new Date();
      if (input.plan) {
        await store.upsertEntitlement(tenant.id, {
          planType: input.plan.planType,
          maxUsers: input.plan.maxUsers,
          maxMailboxes: input.plan.maxMailboxes,
          maxAttachmentSizeMb: input.plan.maxAttachmentSizeMb,
          features:
            normalizeFeaturesInput(
              input.plan.features,
              getPlanFeatures(input.plan.planType)
            ) ?? getPlanFeatures(input.plan.planType),
          licenseStatus: "active",
          sourceVersion: 1,
          verifiedAt: now,
          expiresAt: input.plan.expiresAt ? new Date(input.plan.expiresAt) : null,
          gracePeriodEndsAt: defaultGraceEndDate(now),
          externalTenantId: externalId,
          lastSyncStatus: "synced",
          lastSyncedAt: now,
          authoritativeSource: "mailcore",
        });
      } else {
        await store.getOrCreateEntitlement(tenant.id);
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
      const extKey = canonicalTenantIdOf(tenant);
      const signedEntitlement = buildSignedPlatformEntitlement(entitlement, extKey);
      const licence = buildSignedLicence(
        extKey,
        entitlement.licenseStatus,
        entitlement.expiresAt
      );

      const responseBody = {
        idempotent: false,
        tenant: {
          id: tenant.id,
          internalTenantId: tenant.id,
          tenantId: extKey,
          externalTenantId: tenant.externalTenantId,
          name: tenant.name,
          slug: tenant.slug,
          accountType: tenant.accountType,
          status: tenant.status,
          createdAt: tenant.createdAt.toISOString(),
        },
        licence,
        entitlement: signedEntitlement,
        usage,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant.id,
        endpoint: "/api/v1/platform/tenants",
        method: "POST",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 201,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorType: "platform_admin",
        action: "platform.tenant_provisioned",
        resourceType: "tenant",
        resourceId: tenant.id,
        outcome: "success",
        metadata: {
          issuer: caller.issuer,
          externalTenantId: tenant.externalTenantId,
          planType: entitlement.planType,
          primaryDomain: input.primaryDomain ?? null,
        },
      });

      res.status(201).json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

const listTenantsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100000).optional(),
  page: z.coerce.number().int().min(1).max(10000).optional(),
  status: z.enum(["active", "suspended", "grace_period", "deactivated"]).optional(),
  search: z.string().trim().max(120).optional(),
});

// List tenants for Mailcore auto-discovery (strictly authenticated, paginated, zero secrets/credentials)
platformRouter.get(
  "/tenants",
  requirePlatformAuth("platform:tenants:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const query = listTenantsQuerySchema.parse(req.query);
      const limit = query.limit ?? 50;
      const offset =
        query.offset !== undefined
          ? query.offset
          : query.page !== undefined
            ? (query.page - 1) * limit
            : 0;

      const { tenants: rows, total } = await store.listTenants({
        search: query.search,
        status: query.status,
        limit,
        offset,
      });

      const items = await Promise.all(
        rows.map(async (tenant) => {
          const [{ entitlement, usage }, storedLicence, memberships] = await Promise.all([
            getTenantEntitlementAndUsage(tenant.id),
            store.findLicenceByTenantId(tenant.id),
            store.listTenantMemberships(tenant.id),
          ]);
          const ownerMembership =
            memberships.find((m) => m.role === "owner") ?? memberships[0] ?? null;
          const ownerUser = ownerMembership
            ? await store.findUserById(ownerMembership.userId)
            : null;

          const extKey = canonicalTenantIdOf(tenant);
          const signedEntitlement = buildSignedPlatformEntitlement(entitlement, extKey);
          const licence = formatLicenceResponse(storedLicence, entitlement, extKey);

          return {
            id: tenant.id,
            internalTenantId: tenant.id,
            tenantId: extKey,
            externalTenantId: tenant.externalTenantId,
            name: tenant.name,
            organizationName: tenant.name,
            slug: tenant.slug,
            accountType: tenant.accountType,
            status: tenant.status,
            suspensionReason: tenant.suspensionReason,
            contactEmail: ownerUser?.email ?? null,
            ownerEmail: ownerUser?.email ?? null,
            createdAt: tenant.createdAt.toISOString(),
            updatedAt: tenant.updatedAt.toISOString(),
            subscription: {
              planCode: entitlement.planType,
              status: entitlement.licenseStatus,
              effectiveStatus: entitlement.effectiveStatus,
              maxUsers: entitlement.maxUsers,
              maxMailboxes: entitlement.maxMailboxes,
              version: entitlement.sourceVersion,
              expiresAt: entitlement.expiresAt,
              gracePeriodEndsAt: entitlement.gracePeriodEndsAt,
              lastSyncStatus: entitlement.lastSyncStatus,
              lastSyncedAt: entitlement.lastSyncedAt,
              authoritativeSource: entitlement.authoritativeSource,
            },
            licence,
            entitlement: signedEntitlement,
            usage,
          };
        })
      );

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: null,
        endpoint: "/api/v1/platform/tenants",
        method: "GET",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody: null,
        requestTimestamp: caller.issuedAt,
      });

      res.json({
        tenants: items,
        total,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + items.length < total,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// Fetch tenant summary, subscription, authoritative licence, and signed entitlement
platformRouter.get(
  "/tenants/:tenantId",
  requirePlatformAuth("platform:tenants:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({
          error: "Tenant not found.",
          code: "TENANT_NOT_FOUND",
        });
        return;
      }
      const [{ entitlement, usage }, storedLicence] = await Promise.all([
        getTenantEntitlementAndUsage(tenant.id),
        store.findLicenceByTenantId(tenant.id),
      ]);
      const extKey = canonicalTenantIdOf(tenant);
      const signedEntitlement = buildSignedPlatformEntitlement(entitlement, extKey);
      const licence = formatLicenceResponse(storedLicence, entitlement, extKey);

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}`,
        method: "GET",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody: null,
        requestTimestamp: caller.issuedAt,
      });

      res.json({
        tenant: {
          id: tenant.id,
          internalTenantId: tenant.id,
          tenantId: extKey,
          externalTenantId: tenant.externalTenantId,
          name: tenant.name,
          slug: tenant.slug,
          accountType: tenant.accountType,
          status: tenant.status,
          suspensionReason: tenant.suspensionReason,
          createdAt: tenant.createdAt.toISOString(),
          updatedAt: tenant.updatedAt.toISOString(),
        },
        subscription: {
          planCode: entitlement.planType,
          status: entitlement.licenseStatus,
          effectiveStatus: entitlement.effectiveStatus,
          maxUsers: entitlement.maxUsers,
          maxMailboxes: entitlement.maxMailboxes,
          version: entitlement.sourceVersion,
          expiresAt: entitlement.expiresAt,
          gracePeriodEndsAt: entitlement.gracePeriodEndsAt,
          lastSyncStatus: entitlement.lastSyncStatus,
          lastSyncedAt: entitlement.lastSyncedAt,
          authoritativeSource: entitlement.authoritativeSource,
        },
        licence,
        entitlement: signedEntitlement,
        usage,
      });
    } catch (err) {
      next(err);
    }
  }
);

// Suspend, reactivate, or place tenant in grace period (never deletes mailbox data)
platformRouter.patch(
  "/tenants/:tenantId/status",
  requirePlatformAuth("platform:tenants:write"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const existing = await resolveTenant(req.params.tenantId);
      if (!existing) {
        res.status(404).json({ error: "Tenant not found.", code: "TENANT_NOT_FOUND" });
        return;
      }

      const input = statusUpdateSchema.parse(req.body);

      // Protect against out-of-order status updates using timestamp or entitlement version
      const eventTimeRaw = input.effectiveAt ?? input.occurredAt ?? input.updatedAt;
      if (eventTimeRaw) {
        const eventMs = new Date(eventTimeRaw).getTime();
        if (Number.isFinite(eventMs) && eventMs < existing.updatedAt.getTime()) {
          const conflictBody = {
            error: "Out-of-order status update ignored.",
            code: "STALE_STATUS_UPDATE",
            currentStatus: existing.status,
            currentUpdatedAt: existing.updatedAt.toISOString(),
          };
          await store.recordPlatformEvent({
            jti: caller.jti,
            idempotencyKey: caller.idempotencyKey,
            tenantId: existing.id,
            endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/status`,
            method: "PATCH",
            issuer: caller.issuer,
            status: "rejected",
            responseCode: 409,
            responseBody: conflictBody,
            requestTimestamp: caller.issuedAt,
          });
          res.status(409).json(conflictBody);
          return;
        }
      }

      if (input.sourceVersion !== undefined) {
        const currentEntitlement = await store.getOrCreateEntitlement(existing.id);
        if (input.sourceVersion < currentEntitlement.sourceVersion) {
          const conflictBody = {
            error: "Stale status update version ignored.",
            code: "STALE_STATUS_UPDATE",
            currentVersion: currentEntitlement.sourceVersion,
            currentStatus: existing.status,
          };
          await store.recordPlatformEvent({
            jti: caller.jti,
            idempotencyKey: caller.idempotencyKey,
            tenantId: existing.id,
            endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/status`,
            method: "PATCH",
            issuer: caller.issuer,
            status: "rejected",
            responseCode: 409,
            responseBody: conflictBody,
            requestTimestamp: caller.issuedAt,
          });
          res.status(409).json(conflictBody);
          return;
        }
      }

      const updated = await store.updateTenantStatus(
        existing.id,
        input.status,
        input.reason ?? null
      );
      if (!updated) {
        res.status(404).json({ error: "Tenant not found.", code: "TENANT_NOT_FOUND" });
        return;
      }

      if (input.status === "suspended" || input.status === "deactivated") {
        await store.revokeAllTenantSessions(updated.id);
      }

      await notifyTenant({
        tenantId: updated.id,
        category: "subscription",
        title:
          input.status === "active"
            ? "Workspace Reactivated"
            : `Workspace Status: ${input.status.replace("_", " ")}`,
        message:
          input.reason ||
          `Your workspace status was updated to ${input.status.replace("_", " ")}.`,
      });

      const extKey = canonicalTenantIdOf(updated);
      const responseBody = {
        tenant: {
          id: updated.id,
          internalTenantId: updated.id,
          tenantId: extKey,
          externalTenantId: updated.externalTenantId,
          status: updated.status,
          suspensionReason: updated.suspensionReason,
          updatedAt: updated.updatedAt.toISOString(),
        },
        tenantId: extKey,
        internalTenantId: updated.id,
        status: updated.status,
        suspensionReason: updated.suspensionReason,
        updatedAt: updated.updatedAt.toISOString(),
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: updated.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/status`,
        method: "PATCH",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      await recordAudit({
        tenantId: updated.id,
        actorType: "platform_admin",
        action: `platform.tenant_${input.status}`,
        resourceType: "tenant",
        resourceId: updated.id,
        outcome: "success",
        metadata: { reason: input.reason ?? null, issuer: caller.issuer },
      });

      res.json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

// Synchronize signed subscription plan, licence & entitlements
platformRouter.put(
  "/tenants/:tenantId/subscription",
  requirePlatformAuth("platform:subscriptions:write"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        console.warn("[platform-api] subscription sync tenant not found", {
          tenantParam: req.params.tenantId,
          code: "TENANT_NOT_FOUND",
        });
        res.status(404).json({
          error:
            "Tenant not found for this tenantId. Provision the tenant first via POST /api/v1/platform/tenants or link its externalTenantId.",
          code: "TENANT_NOT_FOUND",
        });
        return;
      }

      const parsed = subscriptionUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        console.warn("[platform-api] subscription sync validation failed", {
          tenantId: tenant.id,
          issues: parsed.error.issues.map((i) => i.path.join(".")),
        });
        throw parsed.error;
      }
      const input = parsed.data;

      if (input.signature && input.entitlement) {
        const validSig = verifyPayloadHmac(input.entitlement, input.signature);
        if (!validSig) {
          console.warn("[platform-api] subscription sync invalid entitlement signature", {
            tenantId: tenant.id,
            code: "INVALID_ENTITLEMENT_SIGNATURE",
          });
          const sigError = {
            error: "Signed entitlement HMAC signature verification failed.",
            code: "INVALID_ENTITLEMENT_SIGNATURE",
          };
          await store.recordPlatformEvent({
            jti: caller.jti,
            idempotencyKey: caller.idempotencyKey,
            eventId: input.eventId ?? null,
            eventType: input.eventType ?? "subscription.changed",
            tenantId: tenant.id,
            endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/subscription`,
            method: "PUT",
            issuer: caller.issuer,
            status: "rejected",
            responseCode: 401,
            responseBody: sigError,
            requestTimestamp: caller.issuedAt,
          });
          res.status(401).json(sigError);
          return;
        }
      }

      let syncOutcome;
      try {
        syncOutcome = await applyAuthoritativeLicenceToTenant({
          tenant,
          input,
          eventType: input.eventType ?? "subscription.changed",
          eventId: input.eventId ?? null,
          forceReconcile: input.forceReconcile,
        });
      } catch (err) {
        if (err instanceof LicenceSyncError) {
          const conflictBody = {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          };
          console.warn("[platform-api] subscription sync rejected", {
            tenantId: tenant.id,
            code: err.code,
            status: err.statusCode,
          });
          await store.recordPlatformEvent({
            jti: caller.jti,
            idempotencyKey: caller.idempotencyKey,
            eventId: input.eventId ?? null,
            eventType: input.eventType ?? "subscription.changed",
            tenantId: tenant.id,
            endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/subscription`,
            method: "PUT",
            issuer: caller.issuer,
            status: "rejected",
            responseCode: err.statusCode,
            responseBody: conflictBody,
            requestTimestamp: caller.issuedAt,
          });
          res.status(err.statusCode).json(conflictBody);
          return;
        }
        throw err;
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
      const extKey = canonicalTenantIdOf(tenant);
      const signedEntitlement = buildSignedPlatformEntitlement(entitlement, extKey);
      const licenceResponse = formatLicenceResponse(syncOutcome.licence, entitlement, extKey);

      await notifyTenant({
        tenantId: tenant.id,
        category: "subscription",
        title:
          entitlement.licenseStatus === "revoked"
            ? "Workspace Licence Revoked"
            : "Subscription Updated",
        message:
          entitlement.licenseStatus === "revoked"
            ? entitlement.revocationReason || "Your workspace licence has been revoked."
            : `Your plan is now ${entitlement.planType} with up to ${entitlement.maxMailboxes} connected email accounts.`,
      });

      const responseBody = {
        tenantId: extKey,
        internalTenantId: tenant.id,
        externalTenantId: tenant.externalTenantId,
        subscription: {
          planCode: entitlement.planType,
          status: entitlement.licenseStatus,
          effectiveStatus: entitlement.effectiveStatus,
          maxUsers: entitlement.maxUsers,
          maxMailboxes: entitlement.maxMailboxes,
          version: entitlement.sourceVersion,
          expiresAt: entitlement.expiresAt,
          gracePeriodEndsAt: entitlement.gracePeriodEndsAt,
          lastSyncStatus: entitlement.lastSyncStatus,
          lastSyncedAt: entitlement.lastSyncedAt,
        },
        licence: licenceResponse,
        entitlement: signedEntitlement,
        usage,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        eventId: input.eventId ?? null,
        eventType: input.eventType ?? "subscription.changed",
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/subscription`,
        method: "PUT",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorType: "platform_admin",
        action: "platform.subscription_synced",
        resourceType: "subscription_entitlement",
        resourceId: tenant.id,
        outcome: "success",
        metadata: {
          planType: entitlement.planType,
          licenseStatus: entitlement.licenseStatus,
          licenceKey: entitlement.licenceKey ?? null,
          maxUsers: entitlement.maxUsers,
          maxMailboxes: entitlement.maxMailboxes,
          sourceVersion: entitlement.sourceVersion,
        },
      });

      res.json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

// Single-licence read for a tenant
platformRouter.get(
  "/tenants/:tenantId/licence",
  requirePlatformAuth("platform:tenants:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({ error: "Tenant not found.", code: "TENANT_NOT_FOUND" });
        return;
      }
      const [{ entitlement }, storedLicence] = await Promise.all([
        getTenantEntitlementAndUsage(tenant.id),
        store.findLicenceByTenantId(tenant.id),
      ]);
      const extKey = canonicalTenantIdOf(tenant);
      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/licence`,
        method: "GET",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody: null,
        requestTimestamp: caller.issuedAt,
      });
      res.json({
        tenantId: extKey,
        internalTenantId: tenant.id,
        licence: storedLicence ? toPublicTenantLicence(storedLicence) : null,
        entitlement: buildSignedPlatformEntitlement(entitlement, extKey),
      });
    } catch (err) {
      next(err);
    }
  }
);

// Direct single-licence synchronization endpoint for a tenant (no full tenant resync required)
platformRouter.put(
  "/tenants/:tenantId/licence",
  requirePlatformAuth("platform:subscriptions:write"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        console.warn("[platform-api] licence sync tenant not found", {
          tenantParam: req.params.tenantId,
          code: "TENANT_NOT_FOUND",
        });
        res.status(404).json({
          error:
            "Tenant not found for this tenantId. Provision the tenant first via POST /api/v1/platform/tenants or link its externalTenantId.",
          code: "TENANT_NOT_FOUND",
        });
        return;
      }

      const input = singleLicenceSyncSchema.parse(req.body);

      if (input.signature && input.entitlement) {
        const validSig = verifyPayloadHmac(input.entitlement, input.signature);
        if (!validSig) {
          const sigError = {
            error: "Signed licence HMAC signature verification failed.",
            code: "INVALID_ENTITLEMENT_SIGNATURE",
          };
          await store.recordPlatformEvent({
            jti: caller.jti,
            idempotencyKey: caller.idempotencyKey,
            eventId: input.eventId ?? null,
            eventType: input.eventType ?? "licence.updated",
            tenantId: tenant.id,
            endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/licence`,
            method: "PUT",
            issuer: caller.issuer,
            status: "rejected",
            responseCode: 401,
            responseBody: sigError,
            requestTimestamp: caller.issuedAt,
          });
          res.status(401).json(sigError);
          return;
        }
      }

      let syncOutcome;
      try {
        syncOutcome = await applyAuthoritativeLicenceToTenant({
          tenant,
          input,
          eventType: input.eventType ?? "licence.updated",
          eventId: input.eventId ?? null,
          forceReconcile: input.forceReconcile,
        });
      } catch (err) {
        if (err instanceof LicenceSyncError) {
          const conflictBody = {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          };
          await store.recordPlatformEvent({
            jti: caller.jti,
            idempotencyKey: caller.idempotencyKey,
            eventId: input.eventId ?? null,
            eventType: input.eventType ?? "licence.updated",
            tenantId: tenant.id,
            endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/licence`,
            method: "PUT",
            issuer: caller.issuer,
            status: "rejected",
            responseCode: err.statusCode,
            responseBody: conflictBody,
            requestTimestamp: caller.issuedAt,
          });
          res.status(err.statusCode).json(conflictBody);
          return;
        }
        throw err;
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
      const extKey = canonicalTenantIdOf(tenant);
      const responseBody = {
        ok: true,
        tenantId: extKey,
        internalTenantId: tenant.id,
        licence: syncOutcome.licence ? toPublicTenantLicence(syncOutcome.licence) : null,
        entitlement: buildSignedPlatformEntitlement(entitlement, extKey),
        usage,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        eventId: input.eventId ?? null,
        eventType: input.eventType ?? "licence.updated",
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/licence`,
        method: "PUT",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorType: "platform_admin",
        action: "platform.licence_synced",
        resourceType: "tenant_licence",
        resourceId: entitlement.licenceKey ?? tenant.id,
        outcome: "success",
        metadata: {
          licenceKey: entitlement.licenceKey ?? null,
          licenceId: entitlement.licenceId ?? null,
          status: entitlement.licenseStatus,
          planType: entitlement.planType,
          sourceVersion: entitlement.sourceVersion,
        },
      });

      res.json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

// Event-driven platform webhook/sync endpoint supporting all 9 Mailcore licence & subscription events
async function handlePlatformEvent(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction
) {
  try {
    const caller = req.platformCaller!;
    const parsed = platformEventSchema.parse(req.body);
    const mergedPayload = (parsed.payload ?? {}) as Record<string, unknown>;

    // Event-level idempotency (in addition to jti and X-Idempotency-Key)
    if (parsed.eventId) {
      const prevEvent = await store.findPlatformEventByEventId(parsed.eventId);
      if (prevEvent && prevEvent.responseBody) {
        res.setHeader("X-Idempotent-Replay", "true");
        res.status(prevEvent.responseCode).json({
          ...prevEvent.responseBody,
          idempotent: true,
        });
        return;
      }
    }

    const rawTenantId =
      parsed.tenantId ??
      parsed.externalTenantId ??
      (typeof mergedPayload.tenantId === "string" ? mergedPayload.tenantId : null) ??
      (typeof mergedPayload.externalTenantId === "string"
        ? mergedPayload.externalTenantId
        : null) ??
      null;

    const rawLicenceKey =
      parsed.licenceKey ??
      (typeof mergedPayload.licenceKey === "string" ? mergedPayload.licenceKey : null) ??
      null;
    const rawLicenceId =
      parsed.licenceId ??
      (typeof mergedPayload.licenceId === "string" ? mergedPayload.licenceId : null) ??
      null;

    const eventInput = {
      licenceKey: rawLicenceKey,
      licenceId: rawLicenceId,
      planCode:
        parsed.planCode ??
        (typeof mergedPayload.planCode === "string" ? mergedPayload.planCode : undefined),
      planType:
        parsed.planType ??
        (typeof mergedPayload.planType === "string" ? mergedPayload.planType : undefined),
      status:
        parsed.status ??
        (typeof mergedPayload.status === "string" ? mergedPayload.status : undefined),
      licenseStatus:
        parsed.licenseStatus ??
        (typeof mergedPayload.licenseStatus === "string"
          ? mergedPayload.licenseStatus
          : undefined),
      version:
        parsed.version ??
        (typeof mergedPayload.version === "number" ? mergedPayload.version : undefined),
      sourceVersion:
        parsed.sourceVersion ??
        (typeof mergedPayload.sourceVersion === "number"
          ? mergedPayload.sourceVersion
          : undefined),
      maxUsers:
        parsed.maxUsers !== undefined
          ? parsed.maxUsers
          : (mergedPayload.maxUsers as number | null | undefined),
      maxMailboxes:
        parsed.maxMailboxes !== undefined
          ? parsed.maxMailboxes
          : (mergedPayload.maxMailboxes as number | null | undefined),
      maxTotalMailboxes:
        parsed.maxTotalMailboxes !== undefined
          ? parsed.maxTotalMailboxes
          : (mergedPayload.maxTotalMailboxes as number | null | undefined),
      maxPrimaryMailboxes:
        parsed.maxPrimaryMailboxes !== undefined
          ? parsed.maxPrimaryMailboxes
          : (mergedPayload.maxPrimaryMailboxes as number | null | undefined),
      maxConnectedAccounts:
        parsed.maxConnectedAccounts !== undefined
          ? parsed.maxConnectedAccounts
          : (mergedPayload.maxConnectedAccounts as number | null | undefined),
      maxAttachmentSizeMb:
        parsed.maxAttachmentSizeMb !== undefined
          ? parsed.maxAttachmentSizeMb
          : (mergedPayload.maxAttachmentSizeMb as number | null | undefined),
      features:
        parsed.features ??
        (Array.isArray(mergedPayload.features) ||
        (mergedPayload.features !== null &&
          typeof mergedPayload.features === "object")
          ? (mergedPayload.features as string[] | Record<string, unknown>)
          : undefined),
      startsAt:
        parsed.startsAt !== undefined
          ? parsed.startsAt
          : (mergedPayload.startsAt as string | null | undefined),
      expiresAt:
        parsed.expiresAt !== undefined
          ? parsed.expiresAt
          : (mergedPayload.expiresAt as string | null | undefined),
      renewedAt:
        parsed.renewedAt !== undefined
          ? parsed.renewedAt
          : (mergedPayload.renewedAt as string | null | undefined),
      revokedAt:
        parsed.revokedAt !== undefined
          ? parsed.revokedAt
          : (mergedPayload.revokedAt as string | null | undefined),
      revocationReason:
        parsed.revocationReason !== undefined
          ? parsed.revocationReason
          : (mergedPayload.revocationReason as string | null | undefined),
      gracePeriodEndsAt:
        parsed.gracePeriodEndsAt !== undefined
          ? parsed.gracePeriodEndsAt
          : (mergedPayload.gracePeriodEndsAt as string | null | undefined),
      signature:
        parsed.signature ??
        (typeof mergedPayload.signature === "string" ? mergedPayload.signature : null),
      entitlement:
        parsed.entitlement ??
        (mergedPayload.entitlement && typeof mergedPayload.entitlement === "object"
          ? (mergedPayload.entitlement as Record<string, unknown>)
          : undefined),
      eventId: parsed.eventId ?? null,
      eventType: parsed.eventType,
      forceReconcile: parsed.forceReconcile,
    };

    if (eventInput.signature && eventInput.entitlement) {
      if (!verifyPayloadHmac(eventInput.entitlement, eventInput.signature)) {
        const sigErr = {
          error: "Signed entitlement HMAC signature verification failed.",
          code: "INVALID_ENTITLEMENT_SIGNATURE",
        };
        await store.recordPlatformEvent({
          jti: caller.jti,
          idempotencyKey: caller.idempotencyKey,
          eventId: parsed.eventId ?? null,
          eventType: parsed.eventType,
          endpoint: req.originalUrl || "/api/v1/platform/events",
          method: "POST",
          issuer: caller.issuer,
          status: "rejected",
          responseCode: 401,
          responseBody: sigErr,
          requestTimestamp: caller.issuedAt,
        });
        res.status(401).json(sigErr);
        return;
      }
    }

    // Unassigned licence.created event — save licence record so tenant can activate it via key!
    if (!rawTenantId && rawLicenceKey && parsed.eventType === "licence.created") {
      const defaults = getPlanDefaults(eventInput.planCode ?? eventInput.planType ?? "starter");
      const status = normalizeLicenseStatus(
        eventInput.status ?? eventInput.licenseStatus,
        parsed.eventType
      );
      const now = new Date();
      const maxUsers =
        eventInput.maxUsers === null
          ? 10000
          : (eventInput.maxUsers ?? defaults.maxUsers);
      const maxMailboxes =
        eventInput.maxMailboxes === null || eventInput.maxTotalMailboxes === null
          ? 10000
          : (eventInput.maxMailboxes ??
            eventInput.maxTotalMailboxes ??
            defaults.maxMailboxes);

      const saved = await store.upsertTenantLicence({
        licenceKey: rawLicenceKey,
        licenceId: rawLicenceId,
        tenantId: null,
        externalTenantId: null,
        status,
        planType: defaults.planType,
        maxUsers,
        maxMailboxes,
        maxPrimaryMailboxes: eventInput.maxPrimaryMailboxes ?? Math.min(1, maxMailboxes),
        maxConnectedAccounts:
          eventInput.maxConnectedAccounts ??
          Math.max(0, maxMailboxes - Math.min(1, maxMailboxes)),
        maxAttachmentSizeMb:
          eventInput.maxAttachmentSizeMb ?? defaults.maxAttachmentSizeMb,
        features:
          normalizeFeaturesInput(eventInput.features, defaults.features) ??
          defaults.features,
        startsAt: parseDateInput(eventInput.startsAt, null),
        expiresAt: parseDateInput(eventInput.expiresAt, null),
        renewedAt: parseDateInput(eventInput.renewedAt, null),
        revokedAt: null,
        revocationReason: null,
        sourceVersion: eventInput.sourceVersion ?? eventInput.version ?? 1,
        signature: eventInput.signature,
        lastEventId: parsed.eventId ?? null,
        lastEventType: parsed.eventType,
        lastSyncStatus: "synced",
        lastSyncError: null,
        lastSyncedAt: now,
      });

      const responseBody = {
        ok: true,
        idempotent: false,
        eventId: parsed.eventId ?? null,
        eventType: parsed.eventType,
        tenantId: null,
        licence: toPublicTenantLicence(saved),
      };
      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        eventId: parsed.eventId ?? null,
        eventType: parsed.eventType,
        tenantId: null,
        endpoint: req.originalUrl || "/api/v1/platform/events",
        method: "POST",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 201,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });
      res.status(201).json(responseBody);
      return;
    }

    if (!rawTenantId) {
      res.status(400).json({
        error: "tenantId is required for this event type.",
        code: "MISSING_TENANT_ID",
      });
      return;
    }

    const tenant = await resolveTenant(rawTenantId);
    if (!tenant) {
      console.warn("[platform-api] event tenant not found", {
        eventType: parsed.eventType,
        tenantParam: rawTenantId,
        code: "TENANT_NOT_FOUND",
      });
      const errBody = {
        error: "Tenant not found.",
        code: "TENANT_NOT_FOUND",
        tenantId: rawTenantId,
      };
      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        eventId: parsed.eventId ?? null,
        eventType: parsed.eventType,
        tenantId: null,
        endpoint: req.originalUrl || "/api/v1/platform/events",
        method: "POST",
        issuer: caller.issuer,
        status: "rejected",
        responseCode: 404,
        responseBody: errBody,
        requestTimestamp: caller.issuedAt,
      });
      res.status(404).json(errBody);
      return;
    }

    let syncOutcome;
    try {
      syncOutcome = await applyAuthoritativeLicenceToTenant({
        tenant,
        input: eventInput,
        eventType: parsed.eventType,
        eventId: parsed.eventId ?? null,
        forceReconcile: parsed.forceReconcile,
      });
    } catch (err) {
      if (err instanceof LicenceSyncError) {
        const conflictBody = {
          error: err.message,
          code: err.code,
          ...(err.details ?? {}),
        };
        await store.recordPlatformEvent({
          jti: caller.jti,
          idempotencyKey: caller.idempotencyKey,
          eventId: parsed.eventId ?? null,
          eventType: parsed.eventType,
          tenantId: tenant.id,
          endpoint: req.originalUrl || "/api/v1/platform/events",
          method: "POST",
          issuer: caller.issuer,
          status: "rejected",
          responseCode: err.statusCode,
          responseBody: conflictBody,
          requestTimestamp: caller.issuedAt,
        });
        res.status(err.statusCode).json(conflictBody);
        return;
      }
      throw err;
    }

    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    const extKey = canonicalTenantIdOf(tenant);
    const responseBody = {
      ok: true,
      idempotent: false,
      eventId: parsed.eventId ?? null,
      eventType: parsed.eventType,
      tenantId: extKey,
      internalTenantId: tenant.id,
      licence: syncOutcome.licence ? toPublicTenantLicence(syncOutcome.licence) : null,
      entitlement: buildSignedPlatformEntitlement(entitlement, extKey),
      usage,
    };

    await store.recordPlatformEvent({
      jti: caller.jti,
      idempotencyKey: caller.idempotencyKey,
      eventId: parsed.eventId ?? null,
      eventType: parsed.eventType,
      tenantId: tenant.id,
      endpoint: req.originalUrl || "/api/v1/platform/events",
      method: "POST",
      issuer: caller.issuer,
      status: "processed",
      responseCode: 200,
      responseBody,
      requestTimestamp: caller.issuedAt,
    });

    await recordAudit({
      tenantId: tenant.id,
      actorType: "platform_admin",
      action: `platform.event.${parsed.eventType}`,
      resourceType: "tenant_licence",
      resourceId: entitlement.licenceKey ?? tenant.id,
      outcome: "success",
      metadata: {
        eventId: parsed.eventId ?? null,
        status: entitlement.licenseStatus,
        planType: entitlement.planType,
        version: entitlement.sourceVersion,
      },
    });

    await notifyTenant({
      tenantId: tenant.id,
      category: "subscription",
      title:
        entitlement.licenseStatus === "revoked"
          ? "Workspace Licence Revoked"
          : entitlement.licenseStatus === "suspended"
            ? "Workspace Licence Suspended"
            : "Subscription & Licence Updated",
      message:
        entitlement.licenseStatus === "revoked"
          ? entitlement.revocationReason || "Your workspace licence has been revoked."
          : `Workspace licence synchronized (${entitlement.planType} · ${entitlement.licenseStatus}).`,
    });

    res.status(200).json(responseBody);
  } catch (err) {
    next(err);
  }
}

platformRouter.post(
  "/events",
  requirePlatformAuth("platform:subscriptions:write"),
  handlePlatformEvent
);

platformRouter.post(
  "/licences/events",
  requirePlatformAuth("platform:subscriptions:write"),
  handlePlatformEvent
);

// Authoritative reconciliation endpoint: updates tenant status & licence/entitlement independently
platformRouter.post(
  "/tenants/:tenantId/reconcile",
  requirePlatformAuth("platform:subscriptions:write"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({
          ok: false,
          code: "TENANT_NOT_FOUND",
          error: "Tenant not found.",
          tenantSync: {
            ok: false,
            status: "not_found",
            error: "Tenant not found for this tenantId.",
          },
          licenceSync: {
            ok: false,
            status: "skipped",
            error: "Skipped because tenant could not be resolved.",
          },
        });
        return;
      }

      const input = reconcileSchema.parse(req.body);
      const extKey = canonicalTenantIdOf(tenant);
      const nowIso = new Date().toISOString();

      let currentTenant = tenant;
      let tenantSync: Record<string, unknown> = {
        ok: true,
        status: tenant.status,
        tenantId: extKey,
        internalTenantId: tenant.id,
        syncedAt: nowIso,
        error: null,
      };

      if (input.tenant?.status) {
        const updatedTenant = await store.updateTenantStatus(
          tenant.id,
          input.tenant.status,
          input.tenant.reason ?? null
        );
        if (updatedTenant) {
          currentTenant = updatedTenant;
          if (
            input.tenant.status === "suspended" ||
            input.tenant.status === "deactivated"
          ) {
            await store.revokeAllTenantSessions(updatedTenant.id);
          }
          tenantSync = {
            ok: true,
            status: updatedTenant.status,
            tenantId: extKey,
            internalTenantId: updatedTenant.id,
            syncedAt: updatedTenant.updatedAt.toISOString(),
            error: null,
          };
        }
      }

      const mergedLicencePayload = {
        ...(input.subscription ?? {}),
        ...(input.entitlement ?? {}),
        ...(input.licence ?? {}),
      };

      let licenceSync: Record<string, unknown>;
      let syncedLicence: TenantLicenceRecord | null = null;
      if (Object.keys(mergedLicencePayload).length > 0) {
        try {
          const outcome = await applyAuthoritativeLicenceToTenant({
            tenant: currentTenant,
            input: mergedLicencePayload,
            eventType: "entitlement.updated",
            forceReconcile: input.forceReconcile,
          });
          syncedLicence = outcome.licence;
          licenceSync = {
            ok: true,
            status: outcome.entitlement.licenseStatus,
            licenceKey: outcome.entitlement.licenceKey,
            licenceId: outcome.entitlement.licenceId,
            planType: outcome.entitlement.planType,
            version: outcome.entitlement.sourceVersion,
            syncedAt: new Date().toISOString(),
            error: null,
          };
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "Licence reconciliation failed.";
          licenceSync = {
            ok: false,
            status: "failed",
            licenceKey: null,
            error: message,
            code: err instanceof LicenceSyncError ? err.code : "LICENCE_SYNC_FAILED",
          };
        }
      } else {
        licenceSync = {
          ok: false,
          status: "skipped",
          licenceKey: null,
          error: "No authoritative licence or subscription payload supplied.",
        };
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
      const responseBody = {
        ok: Boolean(tenantSync.ok && licenceSync.ok),
        tenantId: extKey,
        internalTenantId: tenant.id,
        tenantSync,
        licenceSync,
        licence: formatLicenceResponse(syncedLicence, entitlement, extKey),
        entitlement: buildSignedPlatformEntitlement(entitlement, extKey),
        usage,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        eventType: "entitlement.updated",
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/reconcile`,
        method: "POST",
        issuer: caller.issuer,
        status: responseBody.ok ? "processed" : "failed",
        responseCode: responseBody.ok ? 200 : 207,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      res.status(responseBody.ok ? 200 : 207).json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

// Report aggregate mailbox & user usage metrics (zero passwords, zero email content)
platformRouter.get(
  "/tenants/:tenantId/usage",
  requirePlatformAuth("platform:usage:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({ error: "Tenant not found.", code: "TENANT_NOT_FOUND" });
        return;
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
      const extKey = canonicalTenantIdOf(tenant);

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/usage`,
        method: "GET",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody: null,
        requestTimestamp: caller.issuedAt,
      });

      res.json({
        tenantId: extKey,
        internalTenantId: tenant.id,
        tenantStatus: tenant.status,
        planType: entitlement.planType,
        licenseEffectiveStatus: entitlement.effectiveStatus,
        usage,
        measuredAt: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  }
);

// Receive aggregate usage snapshots pushed by Mailcore Control (never email contents or passwords)
platformRouter.post(
  "/tenants/:tenantId/usage",
  requirePlatformAuth("platform:usage:write"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({ error: "Tenant not found.", code: "TENANT_NOT_FOUND" });
        return;
      }

      const metrics = usageSyncSchema.parse(req.body);
      const lastSyncedAt = new Date().toISOString();
      const extKey = canonicalTenantIdOf(tenant);
      const responseBody = {
        ok: true,
        tenantId: extKey,
        internalTenantId: tenant.id,
        lastSyncedAt,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant.id,
        endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/usage`,
        method: "POST",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorType: "platform_admin",
        action: "platform.usage_synced",
        resourceType: "tenant",
        resourceId: tenant.id,
        outcome: "success",
        metadata: metrics,
      });

      res.json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

// Verify licence key status against authoritative stored licences first, then HMAC/derived fallback
platformRouter.post(
  "/licences/validate",
  requirePlatformAuth("platform:tenants:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const input = validateLicenceSchema.parse(req.body);
      const normalizedKey = input.licenceKey.trim().toUpperCase();

      const [tenant, storedLicence] = await Promise.all([
        input.tenantId ? resolveTenant(input.tenantId) : Promise.resolve(null),
        store.findLicenceByKey(normalizedKey),
      ]);
      const extKey = tenant ? canonicalTenantIdOf(tenant) : (input.tenantId ?? null);

      let signatureVerified = false;
      if (input.signature && input.entitlement) {
        signatureVerified = verifyPayloadHmac(input.entitlement, input.signature);
      } else if (input.signature && extKey) {
        signatureVerified = verifyPayloadHmac(
          {
            licenceKey: normalizedKey,
            tenantId: extKey,
            status: input.status ?? "active",
            expiresAt: input.expiresAt ?? null,
          },
          input.signature
        );
      } else if (storedLicence) {
        signatureVerified = !input.signature;
      } else if (extKey) {
        signatureVerified = normalizedKey === deriveLicenceKey(extKey);
      }

      let status = "unknown";
      let valid = false;

      if (storedLicence) {
        const tenantMismatch = Boolean(
          storedLicence.tenantId &&
            ((tenant && storedLicence.tenantId !== tenant.id) ||
              (!tenant && input.tenantId))
        );
        if (tenantMismatch) {
          valid = false;
          status = "tenant_mismatch";
        } else if (
          storedLicence.expiresAt &&
          storedLicence.expiresAt.getTime() < Date.now()
        ) {
          valid = false;
          status = "expired";
        } else if (tenant) {
          const { entitlement } = await getTenantEntitlementAndUsage(tenant.id);
          status =
            storedLicence.status === "revoked"
              ? "revoked"
              : entitlement.effectiveStatus;
          valid =
            (status === "active" || status === "grace_period") &&
            (!input.signature || signatureVerified);
        } else {
          status = storedLicence.status;
          valid =
            (status === "active" || status === "grace_period") &&
            (!input.signature || signatureVerified);
        }
      } else if (tenant) {
        const { entitlement } = await getTenantEntitlementAndUsage(tenant.id);
        status = entitlement.effectiveStatus;
        valid =
          status === "active" || status === "grace_period"
            ? normalizedKey === deriveLicenceKey(extKey || tenant.id) &&
              (!input.signature || signatureVerified)
            : false;
      } else if (input.tenantId) {
        if (input.signature && signatureVerified) {
          valid = LICENCE_KEY_RE.test(normalizedKey);
          status = valid ? (input.status ?? "active") : "invalid";
        } else {
          valid = false;
          status = "not_found";
        }
      } else {
        const formatOk = LICENCE_KEY_RE.test(normalizedKey);
        valid = formatOk && (!input.signature || signatureVerified);
        status = valid ? "active" : "invalid";
      }

      const responseBody = {
        valid,
        status,
        signatureVerified,
        tenantId: extKey,
        licenceKey: normalizedKey,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant?.id ?? storedLicence?.tenantId ?? null,
        endpoint: "/api/v1/platform/licences/validate",
        method: "POST",
        issuer: caller.issuer,
        status: "processed",
        responseCode: 200,
        responseBody,
        requestTimestamp: caller.issuedAt,
      });

      res.json(responseBody);
    } catch (err) {
      next(err);
    }
  }
);

function methodNotAllowed(allowedMethods: string[]) {
  return (req: import("express").Request, res: import("express").Response) => {
    res.setHeader("Allow", allowedMethods.join(", "));
    res.status(405).json({
      error: `Method ${req.method} is not allowed on this endpoint. Use ${allowedMethods.join(" or ")}.`,
      code: "METHOD_NOT_ALLOWED",
      allowedMethods,
    });
  };
}

// Return 405 (instead of 404) when a known platform endpoint is called with the wrong HTTP method
platformRouter.all("/", methodNotAllowed(["GET"]));
platformRouter.all("/health", methodNotAllowed(["GET"]));
platformRouter.all("/tenants", methodNotAllowed(["GET", "POST"]));
platformRouter.all("/tenants/:tenantId", methodNotAllowed(["GET"]));
platformRouter.all("/tenants/:tenantId/status", methodNotAllowed(["PATCH"]));
platformRouter.all("/tenants/:tenantId/subscription", methodNotAllowed(["PUT"]));
platformRouter.all("/tenants/:tenantId/licence", methodNotAllowed(["GET", "PUT"]));
platformRouter.all("/tenants/:tenantId/reconcile", methodNotAllowed(["POST"]));
platformRouter.all("/tenants/:tenantId/usage", methodNotAllowed(["GET", "POST"]));
platformRouter.all("/events", methodNotAllowed(["POST"]));
platformRouter.all("/licences/events", methodNotAllowed(["POST"]));
platformRouter.all("/licences/validate", methodNotAllowed(["POST"]));

platformRouter.use((_req, res) => {
  res.status(404).json({ error: "API route not found.", code: "NOT_FOUND" });
});
