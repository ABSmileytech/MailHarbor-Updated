import { Router } from "express";
import { z } from "zod";
import { store } from "../db/store.ts";
import { config } from "../config.ts";
import { requirePlatformAuth } from "../security/platformAuth.ts";
import {
  PLAN_CATALOG,
  defaultGraceEndDate,
  getPlanFeatures,
  getTenantEntitlementAndUsage,
} from "../services/entitlement.ts";
import {
  buildSignedLicence,
  buildSignedPlatformEntitlement,
  deriveLicenceKey,
  verifyPayloadHmac,
} from "../services/platformSigning.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";

export const platformRouter = Router();

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveTenant(idOrExternalId: string) {
  if (UUID_RE.test(idOrExternalId)) {
    const byId = await store.findTenantById(idOrExternalId);
    if (byId) return byId;
  }
  return store.findTenantByExternalId(idOrExternalId);
}

function normalizePlanCode(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "pro" || lower === "business_pro") return "professional";
  return lower || "free";
}

function normalizeLicenseStatus(
  raw: string | undefined
): "active" | "grace_period" | "suspended" | "expired" {
  const lower = (raw ?? "active").trim().toLowerCase();
  if (lower === "active" || lower === "trialing" || lower === "trial") {
    return "active";
  }
  if (lower === "grace_period" || lower === "past_due") {
    return "grace_period";
  }
  if (lower === "suspended" || lower === "paused") {
    return "suspended";
  }
  if (lower === "expired" || lower === "cancelled" || lower === "canceled" || lower === "revoked") {
    return "expired";
  }
  return "active";
}

function getPlanDefaults(planCode: string) {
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

const createTenantSchema = z
  .object({
    // Mailcore Control contract fields
    tenantId: z.string().trim().min(1).max(120).optional(),
    organizationName: z.string().trim().min(2).max(120).optional(),
    primaryDomain: z.string().trim().max(160).optional(),
    contactEmail: z.string().trim().email().max(255).optional(),
    // Legacy MailHarbor contract fields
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
        features: z.array(z.string()).optional(),
        expiresAt: z.string().datetime().nullable().optional(),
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
  effectiveAt: z.string().datetime().optional(),
  occurredAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
});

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

const subscriptionUpdateSchema = z
  .object({
    // Mailcore Control contract fields
    planCode: z.string().trim().min(1).max(40).optional(),
    status: subscriptionStatusSchema.optional(),
    version: z.number().int().min(1).optional(),
    maxPrimaryMailboxes: z.number().int().min(0).max(100000).nullable().optional(),
    maxConnectedAccounts: z.number().int().min(0).max(100000).nullable().optional(),
    maxTotalMailboxes: positiveIntOrNullSchema,
    // Legacy MailHarbor contract fields
    planType: z.string().trim().min(1).max(40).optional(),
    maxUsers: positiveIntOrNullSchema,
    maxMailboxes: positiveIntOrNullSchema,
    maxAttachmentSizeMb: z.number().int().min(1).max(100).nullable().optional(),
    features: z.array(z.string()).optional(),
    licenseStatus: subscriptionStatusSchema.optional(),
    sourceVersion: z.number().int().min(1).optional(),
    expiresAt: isoDateTimeOrNullSchema,
    gracePeriodEndsAt: isoDateTimeOrNullSchema,
    signature: z.string().trim().max(256).optional(),
    entitlement: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (data) =>
      Boolean(
        data.planCode ||
          data.planType ||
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
  expiresAt: z.string().datetime().nullable().optional(),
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
            const { entitlement, usage } = await getTenantEntitlementAndUsage(
              existing.id
            );
            const signedEntitlement = buildSignedPlatformEntitlement(
              entitlement,
              externalId
            );
            const licence = buildSignedLicence(
              externalId,
              entitlement.licenseStatus,
              entitlement.expiresAt
            );
            const responseBody = {
              idempotent: true,
              tenant: {
                id: existing.id,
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
            tenantId: existing.id,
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
          features: input.plan.features || getPlanFeatures(input.plan.planType),
          licenseStatus: "active",
          sourceVersion: 1,
          verifiedAt: now,
          expiresAt: input.plan.expiresAt ? new Date(input.plan.expiresAt) : null,
          gracePeriodEndsAt: defaultGraceEndDate(now),
        });
      } else {
        await store.getOrCreateEntitlement(tenant.id);
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(
        tenant.id
      );
      const extKey = tenant.externalTenantId || tenant.id;
      const signedEntitlement = buildSignedPlatformEntitlement(
        entitlement,
        extKey
      );
      const licence = buildSignedLicence(
        extKey,
        entitlement.licenseStatus,
        entitlement.expiresAt
      );

      const responseBody = {
        idempotent: false,
        tenant: {
          id: tenant.id,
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

// Fetch tenant summary, subscription, licence, and signed entitlement
platformRouter.get(
  "/tenants/:tenantId",
  requirePlatformAuth("platform:tenants:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({ error: "Tenant not found.", code: "NOT_FOUND" });
        return;
      }
      const { entitlement, usage } = await getTenantEntitlementAndUsage(
        tenant.id
      );
      const extKey = tenant.externalTenantId || tenant.id;
      const signedEntitlement = buildSignedPlatformEntitlement(
        entitlement,
        extKey
      );
      const licence = buildSignedLicence(
        extKey,
        entitlement.licenseStatus,
        entitlement.expiresAt
      );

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
        res.status(404).json({ error: "Tenant not found.", code: "NOT_FOUND" });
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
        res.status(404).json({ error: "Tenant not found.", code: "NOT_FOUND" });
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

      const extKey = updated.externalTenantId || updated.id;
      const responseBody = {
        tenant: {
          id: updated.id,
          tenantId: extKey,
          status: updated.status,
          suspensionReason: updated.suspensionReason,
          updatedAt: updated.updatedAt.toISOString(),
        },
        tenantId: updated.id,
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

// Synchronize signed subscription plan & entitlements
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
      const entObj = input.entitlement ?? {};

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

      const existing = await store.getOrCreateEntitlement(tenant.id);
      const suppliedVersion =
        input.sourceVersion ??
        input.version ??
        (typeof entObj.sourceVersion === "number"
          ? entObj.sourceVersion
          : typeof entObj.version === "number"
            ? entObj.version
            : undefined);
      const nextVersion = suppliedVersion ?? existing.sourceVersion + 1;
      if (suppliedVersion !== undefined && suppliedVersion < existing.sourceVersion) {
        console.warn("[platform-api] subscription sync stale version", {
          tenantId: tenant.id,
          suppliedVersion,
          currentVersion: existing.sourceVersion,
        });
        const conflictBody = {
          error: "Stale entitlement version ignored.",
          code: "STALE_VERSION",
          currentVersion: existing.sourceVersion,
        };
        await store.recordPlatformEvent({
          jti: caller.jti,
          idempotencyKey: caller.idempotencyKey,
          tenantId: tenant.id,
          endpoint: `/api/v1/platform/tenants/${req.params.tenantId}/subscription`,
          method: "PUT",
          issuer: caller.issuer,
          status: "rejected",
          responseCode: 409,
          responseBody: conflictBody,
          requestTimestamp: caller.issuedAt,
        });
        res.status(409).json(conflictBody);
        return;
      }

      const targetPlan = String(
        input.planCode ??
          input.planType ??
          entObj.planCode ??
          entObj.planType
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
      const nextStatus = normalizeLicenseStatus(rawStatus);

      const asPositiveInt = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;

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
        input.features ??
        (Array.isArray(entObj.features) &&
        entObj.features.every((f) => typeof f === "string")
          ? (entObj.features as string[])
          : defaults.features);

      const now = new Date();
      const rawExpiresAt =
        input.expiresAt !== undefined
          ? input.expiresAt
          : typeof entObj.expiresAt === "string" || entObj.expiresAt === null
            ? (entObj.expiresAt as string | null)
            : undefined;
      const parsedExpiresAt =
        rawExpiresAt !== undefined
          ? rawExpiresAt
            ? new Date(rawExpiresAt)
            : null
          : existing.expiresAt;
      const expiresAt =
        parsedExpiresAt && !Number.isNaN(parsedExpiresAt.getTime())
          ? parsedExpiresAt
          : rawExpiresAt === null
            ? null
            : existing.expiresAt;

      const gracePeriodEndsAt = input.gracePeriodEndsAt
        ? new Date(input.gracePeriodEndsAt)
        : defaultGraceEndDate(expiresAt ?? now);

      await store.upsertEntitlement(tenant.id, {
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
      });

      const { entitlement, usage } = await getTenantEntitlementAndUsage(
        tenant.id
      );
      const extKey = tenant.externalTenantId || tenant.id;
      const signedEntitlement = buildSignedPlatformEntitlement(
        entitlement,
        extKey
      );

      await notifyTenant({
        tenantId: tenant.id,
        category: "subscription",
        title: "Subscription Updated",
        message: `Your plan is now ${entitlement.planType} with up to ${entitlement.maxMailboxes} connected email accounts.`,
      });

      const responseBody = {
        tenantId: tenant.id,
        subscription: {
          planCode: entitlement.planType,
          status: entitlement.licenseStatus,
          effectiveStatus: entitlement.effectiveStatus,
          maxUsers: entitlement.maxUsers,
          maxMailboxes: entitlement.maxMailboxes,
          version: entitlement.sourceVersion,
          expiresAt: entitlement.expiresAt,
          gracePeriodEndsAt: entitlement.gracePeriodEndsAt,
        },
        entitlement: signedEntitlement,
        usage,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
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

// Report aggregate mailbox & user usage metrics (zero passwords, zero email content)
platformRouter.get(
  "/tenants/:tenantId/usage",
  requirePlatformAuth("platform:usage:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const tenant = await resolveTenant(req.params.tenantId);
      if (!tenant) {
        res.status(404).json({ error: "Tenant not found.", code: "NOT_FOUND" });
        return;
      }

      const { entitlement, usage } = await getTenantEntitlementAndUsage(
        tenant.id
      );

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
        tenantId: tenant.id,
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
        res.status(404).json({ error: "Tenant not found.", code: "NOT_FOUND" });
        return;
      }

      const metrics = usageSyncSchema.parse(req.body);
      const lastSyncedAt = new Date().toISOString();
      const responseBody = {
        ok: true,
        tenantId: tenant.externalTenantId || tenant.id,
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

// Verify licence key status and HMAC-SHA256 entitlement signature integrity
platformRouter.post(
  "/licences/validate",
  requirePlatformAuth("platform:tenants:read"),
  async (req, res, next) => {
    try {
      const caller = req.platformCaller!;
      const input = validateLicenceSchema.parse(req.body);

      const tenant = input.tenantId ? await resolveTenant(input.tenantId) : null;
      const extKey = tenant ? tenant.externalTenantId || tenant.id : input.tenantId ?? null;

      let signatureVerified = false;
      if (input.signature && input.entitlement) {
        signatureVerified = verifyPayloadHmac(input.entitlement, input.signature);
      } else if (input.signature && extKey) {
        signatureVerified = verifyPayloadHmac(
          {
            licenceKey: input.licenceKey,
            tenantId: extKey,
            status: input.status ?? "active",
            expiresAt: input.expiresAt ?? null,
          },
          input.signature
        );
      } else if (extKey) {
        // Confirm deterministic licence key matches the tenant when signature is omitted
        signatureVerified = input.licenceKey === deriveLicenceKey(extKey);
      }

      let status = "unknown";
      let valid = false;
      if (tenant) {
        const { entitlement } = await getTenantEntitlementAndUsage(tenant.id);
        status = entitlement.effectiveStatus;
        valid =
          status === "active" || status === "grace_period"
            ? input.licenceKey === deriveLicenceKey(extKey || tenant.id) &&
              (!input.signature || signatureVerified)
            : false;
      } else if (input.tenantId) {
        if (input.signature && signatureVerified) {
          valid = /^MC-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/i.test(
            input.licenceKey
          );
          status = valid ? input.status ?? "active" : "invalid";
        } else {
          valid = false;
          status = "not_found";
        }
      } else {
        const formatOk = /^MC-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/i.test(
          input.licenceKey
        );
        valid = formatOk && (!input.signature || signatureVerified);
        status = valid ? "active" : "invalid";
      }

      const responseBody = {
        valid,
        status,
        signatureVerified,
        tenantId: extKey,
      };

      await store.recordPlatformEvent({
        jti: caller.jti,
        idempotencyKey: caller.idempotencyKey,
        tenantId: tenant?.id ?? null,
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
platformRouter.all("/tenants", methodNotAllowed(["POST"]));
platformRouter.all("/tenants/:tenantId", methodNotAllowed(["GET"]));
platformRouter.all("/tenants/:tenantId/status", methodNotAllowed(["PATCH"]));
platformRouter.all("/tenants/:tenantId/subscription", methodNotAllowed(["PUT"]));
platformRouter.all("/tenants/:tenantId/usage", methodNotAllowed(["GET", "POST"]));
platformRouter.all("/licences/validate", methodNotAllowed(["POST"]));

platformRouter.use((_req, res) => {
  res.status(404).json({ error: "API route not found.", code: "NOT_FOUND" });
});
