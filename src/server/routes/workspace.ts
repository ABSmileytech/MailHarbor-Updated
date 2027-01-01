import { Router } from "express";
import { z } from "zod";
import { config } from "../config.ts";
import { store } from "../db/store.ts";
import {
  requireAuth,
  requireRole,
  requireUserScope,
  requireWorkspaceAdmin,
} from "../middleware/auth.ts";
import { generateOpaqueToken, hashToken } from "../security/crypto.ts";
import {
  assertCanInviteUser,
  assertFeatureEntitled,
  getTenantEntitlementAndUsage,
  PLAN_CATALOG,
  toPublicTenantLicence,
} from "../services/entitlement.ts";
import {
  LicenceSyncError,
  applyAuthoritativeLicenceToTenant,
} from "../services/licenceSync.ts";
import {
  fetchMailcorePlans,
  fetchMailcoreTenantSnapshot,
  getMailcorePullConfigStatus,
  isMailcorePullConfigured,
  requestMailcoreLicenceActivation,
  requestMailcorePlanChange,
  sortPlansByTier,
} from "../services/mailcoreClient.ts";
import { getPlatformMailerStatus } from "../services/platformMailer.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";
import type {
  IndependentSyncResult,
  PlanCatalogEntry,
  PublicMailboxAssignment,
  PublicWorkspaceInvitation,
  PublicWorkspaceMember,
} from "../../shared/types.ts";

export const workspaceRouter = Router();

workspaceRouter.use(requireAuth({ allowSuspended: true }));
workspaceRouter.use(requireUserScope);

const createInvitationSchema = z.object({
  email: z.string().trim().email().max(255),
  role: z.enum(["admin", "member"]).default("member"),
  assignedMailboxes: z
    .array(
      z.object({
        emailAccountId: z.string().uuid(),
        canView: z.boolean().default(true),
        canRead: z.boolean().default(true),
        canSend: z.boolean().default(false),
        canManageFolders: z.boolean().default(false),
      })
    )
    .max(50)
    .optional()
    .default([]),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(["admin", "member"]),
});

const upsertAssignmentSchema = z.object({
  emailAccountId: z.string().uuid(),
  userId: z.string().uuid(),
  canView: z.boolean().default(true),
  canRead: z.boolean().default(true),
  canSend: z.boolean().default(false),
  canManageFolders: z.boolean().default(false),
});

const activateLicenceSchema = z.object({
  licenceKey: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(
      (v) => /^MC-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/.test(v),
      { message: "Enter a valid licence key (format: MC-XXXX-XXXX-XXXX-XXXX)." }
    ),
});

const PLAN_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedMailcorePlans: {
  plans: PlanCatalogEntry[];
  syncedAt: string;
} | null = null;

function getDefaultPlansCatalog(): PlanCatalogEntry[] {
  return sortPlansByTier(
    PLAN_CATALOG.map((p, idx) => ({
      ...p,
      sortOrder: p.sortOrder ?? idx,
      source: "catalog" as const,
    }))
  );
}

async function resolvePlansCatalog(forceSync = false): Promise<{
  plans: PlanCatalogEntry[];
  source: "mailcore" | "catalog";
  lastSyncedAt: string | null;
  mailcorePullConfigured: boolean;
  mailcoreConfigStatus: { hasBaseUrl: boolean; hasPrivateKey: boolean };
  syncError: string | null;
}> {
  const cfg = getMailcorePullConfigStatus();
  const pullConfigured = cfg.configured;
  const mailcoreConfigStatus = {
    hasBaseUrl: cfg.hasBaseUrl,
    hasPrivateKey: cfg.hasPrivateKey,
  };
  const isFresh =
    cachedMailcorePlans !== null &&
    Date.now() - Date.parse(cachedMailcorePlans.syncedAt) < PLAN_CACHE_TTL_MS;

  if (pullConfigured && (forceSync || !isFresh)) {
    const fetched = await fetchMailcorePlans();
    if (fetched.ok && fetched.plans && fetched.plans.length > 0) {
      cachedMailcorePlans = {
        plans: fetched.plans,
        syncedAt: new Date().toISOString(),
      };
      return {
        plans: cachedMailcorePlans.plans,
        source: "mailcore",
        lastSyncedAt: cachedMailcorePlans.syncedAt,
        mailcorePullConfigured: true,
        mailcoreConfigStatus,
        syncError: null,
      };
    }
    return {
      plans: cachedMailcorePlans?.plans ?? getDefaultPlansCatalog(),
      source: cachedMailcorePlans ? "mailcore" : "catalog",
      lastSyncedAt: cachedMailcorePlans?.syncedAt ?? null,
      mailcorePullConfigured: true,
      mailcoreConfigStatus,
      syncError: fetched.error || "Could not sync plans from Mailcore.",
    };
  }

  return {
    plans: cachedMailcorePlans?.plans ?? getDefaultPlansCatalog(),
    source: cachedMailcorePlans ? "mailcore" : "catalog",
    lastSyncedAt: cachedMailcorePlans?.syncedAt ?? null,
    mailcorePullConfigured: pullConfigured,
    mailcoreConfigStatus,
    syncError: null,
  };
}

const changePlanSchema = z.object({
  targetPlan: z.string().trim().min(1).max(60),
});

workspaceRouter.get("/plans", async (req, res, next) => {
  try {
    const result = await resolvePlansCatalog(false);
    const isAdmin = req.auth?.role === "owner" || req.auth?.role === "admin";
    res.json({
      plans: result.plans,
      source: result.source,
      lastSyncedAt: result.lastSyncedAt,
      mailcorePullConfigured: result.mailcorePullConfigured,
      syncError: result.syncError,
      ...(isAdmin ? { mailcoreConfigStatus: result.mailcoreConfigStatus } : {}),
    });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.post(
  "/plans/sync",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const result = await resolvePlansCatalog(true);

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.plans_synced",
        resourceType: "plan_catalog",
        resourceId: tenant.id,
        outcome: result.syncError ? "failure" : "success",
        ipAddress: req.ip || null,
        metadata: {
          source: result.source,
          planCount: result.plans.length,
        },
      });

      res.json({
        ok: !result.syncError,
        ...result,
      });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.post(
  "/plans/change",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const { targetPlan } = changePlanSchema.parse(req.body);
      const normalizedTarget = targetPlan.toLowerCase();

      const [{ entitlement: currentEnt }, catalogState] = await Promise.all([
        getTenantEntitlementAndUsage(tenant.id),
        resolvePlansCatalog(false),
      ]);

      const sortedPlans = sortPlansByTier(catalogState.plans);
      const targetEntry = sortedPlans.find(
        (p) => p.planType.toLowerCase() === normalizedTarget
      );
      if (!targetEntry) {
        res.status(404).json({
          error: "Selected plan was not found in the available plan catalog.",
          code: "PLAN_NOT_FOUND",
        });
        return;
      }

      const currentCode = currentEnt.planType.toLowerCase();
      if (currentCode === targetEntry.planType.toLowerCase()) {
        res.status(400).json({
          error: "Your workspace is already on this plan.",
          code: "SAME_PLAN",
        });
        return;
      }

      const currentIdx = sortedPlans.findIndex(
        (p) => p.planType.toLowerCase() === currentCode
      );
      const targetIdx = sortedPlans.findIndex(
        (p) => p.planType.toLowerCase() === targetEntry.planType.toLowerCase()
      );
      const action: "upgrade" | "downgrade" =
        targetIdx > currentIdx ? "upgrade" : "downgrade";

      const mailcoreCfg = getMailcorePullConfigStatus();
      if (!mailcoreCfg.configured) {
        const missing = [
          !mailcoreCfg.hasBaseUrl ? "MAILCORE_API_BASE_URL" : null,
          !mailcoreCfg.hasPrivateKey ? "MAILHARBOR_PRIVATE_KEY_PEM" : null,
        ].filter(Boolean);
        res.status(409).json({
          error: `Direct plan changes require Mailcore API sync (missing: ${missing.join(", ")}). Confirm the variables are set for this environment and redeploy/restart the backend, or activate a licence key from Mailcore.`,
          code: "MAILCORE_NOT_CONFIGURED",
          action,
        });
        return;
      }

      const canonicalTenantId = tenant.externalTenantId || tenant.id;
      const mcRes = await requestMailcorePlanChange({
        canonicalTenantId,
        internalTenantId: tenant.id,
        currentPlanCode: currentEnt.planType,
        targetPlanCode: targetEntry.planType,
        action,
      });

      if (!mcRes.ok) {
        await recordAudit({
          tenantId: tenant.id,
          actorUserId: user.id,
          actorType: "user",
          action: `workspace.plan_${action}_failed`,
          resourceType: "subscription_entitlement",
          resourceId: tenant.id,
          outcome: "failure",
          ipAddress: req.ip || null,
          metadata: {
            fromPlan: currentEnt.planType,
            targetPlan: targetEntry.planType,
            code: mcRes.code,
          },
        });
        res.status(mcRes.status >= 400 && mcRes.status < 600 ? mcRes.status : 502).json({
          error: mcRes.error || `Could not submit ${action} request to Mailcore.`,
          code: mcRes.code || "MAILCORE_PLAN_CHANGE_REJECTED",
        });
        return;
      }

      if (mcRes.licence) {
        const applied = await applyAuthoritativeLicenceToTenant({
          tenant,
          input: {
            licenceKey: mcRes.licence.licenceKey,
            licenceId: mcRes.licence.licenceId ?? undefined,
            planCode: mcRes.licence.planCode ?? targetEntry.planType,
            planType: mcRes.licence.planType ?? targetEntry.planType,
            status: mcRes.licence.status,
            maxUsers: mcRes.licence.maxUsers,
            maxMailboxes: mcRes.licence.maxMailboxes,
            maxTotalMailboxes: mcRes.licence.maxTotalMailboxes,
            maxPrimaryMailboxes: mcRes.licence.maxPrimaryMailboxes,
            maxConnectedAccounts: mcRes.licence.maxConnectedAccounts,
            maxAttachmentSizeMb: mcRes.licence.maxAttachmentSizeMb,
            features: mcRes.licence.features,
            startsAt: mcRes.licence.startsAt,
            expiresAt: mcRes.licence.expiresAt,
            renewedAt: mcRes.licence.renewedAt,
            revokedAt: mcRes.licence.revokedAt,
            revocationReason: mcRes.licence.revocationReason,
            version: mcRes.licence.version,
            sourceVersion: mcRes.licence.sourceVersion,
            signature: mcRes.licence.signature,
          },
          eventType: "subscription.changed",
          forceReconcile: true,
        });

        const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
        await recordAudit({
          tenantId: tenant.id,
          actorUserId: user.id,
          actorType: "user",
          action: `workspace.plan_${action}d`,
          resourceType: "subscription_entitlement",
          resourceId: tenant.id,
          outcome: "success",
          ipAddress: req.ip || null,
          metadata: {
            fromPlan: currentEnt.planType,
            targetPlan: entitlement.planType,
          },
        });
        await notifyTenant({
          tenantId: tenant.id,
          category: "subscription",
          title: `Plan ${action === "upgrade" ? "upgraded" : "downgraded"}`,
          message: `Your workspace is now on the ${targetEntry.name} plan.`,
        });

        res.json({
          ok: true,
          applied: true,
          pending: false,
          action,
          checkoutUrl: null,
          message: `Workspace ${action === "upgrade" ? "upgraded" : "downgraded"} to ${targetEntry.name}.`,
          licence: applied.licence ? toPublicTenantLicence(applied.licence) : null,
          entitlement,
          usage,
        });
        return;
      }

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: `workspace.plan_${action}_requested`,
        resourceType: "subscription_entitlement",
        resourceId: tenant.id,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: {
          fromPlan: currentEnt.planType,
          targetPlan: targetEntry.planType,
        },
      });

      res.json({
        ok: true,
        applied: false,
        pending: true,
        action,
        checkoutUrl: mcRes.checkoutUrl ?? null,
        message:
          mcRes.message ||
          `Your ${action} request to ${targetEntry.name} has been sent to Mailcore.`,
      });
    } catch (err) {
      next(err);
    }
  }
);

// Tenant dashboard: read current canonical tenant identity, active licence & sync metadata
workspaceRouter.get("/licence", requireWorkspaceAdmin, async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const [{ entitlement, usage }, licence] = await Promise.all([
      getTenantEntitlementAndUsage(tenant.id),
      store.findLicenceByTenantId(tenant.id),
    ]);
    res.json({
      internalTenantId: tenant.id,
      externalTenantId: tenant.externalTenantId,
      canonicalTenantId: tenant.externalTenantId || tenant.id,
      tenantStatus: tenant.status,
      licence: licence ? toPublicTenantLicence(licence) : null,
      entitlement,
      usage,
      mailcorePullConfigured: isMailcorePullConfigured(),
    });
  } catch (err) {
    next(err);
  }
});

// Tenant dashboard: validate and activate a Mailcore-generated licence key (1 licence activates 1 tenant)
workspaceRouter.post(
  "/licence/activate",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const { licenceKey } = activateLicenceSchema.parse(req.body);
      const canonicalTenantId = tenant.externalTenantId || tenant.id;

      // First enforce 1-licence-to-1-tenant locally before any external call
      const localExisting = await store.findLicenceByKey(licenceKey);
      if (localExisting?.tenantId && localExisting.tenantId !== tenant.id) {
        res.status(409).json({
          error:
            "This licence key is already activated on another workspace. One licence activates one tenant.",
          code: "LICENCE_ALREADY_ASSIGNED",
        });
        return;
      }

      let activeTenant = tenant;

      // When Mailcore pull API is configured, validate & claim authoritatively with Mailcore first
      if (isMailcorePullConfigured()) {
        const mcResult = await requestMailcoreLicenceActivation({
          licenceKey,
          canonicalTenantId,
          internalTenantId: tenant.id,
          organizationName: tenant.name,
        });
        if (!mcResult.ok || !mcResult.licence) {
          await recordAudit({
            tenantId: tenant.id,
            actorUserId: user.id,
            actorType: "user",
            action: "workspace.licence_activation_failed",
            resourceType: "tenant_licence",
            resourceId: licenceKey,
            outcome: "denied",
            ipAddress: req.ip || null,
            metadata: { code: mcResult.code ?? "MAILCORE_REJECTED" },
          });
          res.status(mcResult.status >= 400 && mcResult.status < 600 ? mcResult.status : 400).json({
            error: mcResult.error || "Could not validate this licence key with Mailcore.",
            code: mcResult.code || "LICENCE_ACTIVATION_FAILED",
          });
          return;
        }

        const remoteExtId =
          mcResult.licence.externalTenantId || mcResult.licence.tenantId || null;
        if (remoteExtId && !activeTenant.externalTenantId) {
          activeTenant = await store.linkTenantExternalId(activeTenant.id, remoteExtId);
        }

        const outcome = await applyAuthoritativeLicenceToTenant({
          tenant: activeTenant,
          input: {
            licenceKey: mcResult.licence.licenceKey,
            licenceId: mcResult.licence.licenceId ?? undefined,
            planCode: mcResult.licence.planCode,
            planType: mcResult.licence.planType,
            status: mcResult.licence.status,
            maxUsers: mcResult.licence.maxUsers,
            maxMailboxes: mcResult.licence.maxMailboxes,
            maxTotalMailboxes: mcResult.licence.maxTotalMailboxes,
            maxPrimaryMailboxes: mcResult.licence.maxPrimaryMailboxes,
            maxConnectedAccounts: mcResult.licence.maxConnectedAccounts,
            maxAttachmentSizeMb: mcResult.licence.maxAttachmentSizeMb,
            features: mcResult.licence.features,
            startsAt: mcResult.licence.startsAt,
            expiresAt: mcResult.licence.expiresAt,
            renewedAt: mcResult.licence.renewedAt,
            revokedAt: mcResult.licence.revokedAt,
            revocationReason: mcResult.licence.revocationReason,
            version: mcResult.licence.version,
            sourceVersion: mcResult.licence.sourceVersion,
            signature: mcResult.licence.signature,
          },
          eventType: "licence.assigned",
          forceReconcile: true,
        });

        const { entitlement, usage } = await getTenantEntitlementAndUsage(activeTenant.id);
        await recordAudit({
          tenantId: activeTenant.id,
          actorUserId: user.id,
          actorType: "user",
          action: "workspace.licence_activated",
          resourceType: "tenant_licence",
          resourceId: licenceKey,
          outcome: "success",
          ipAddress: req.ip || null,
          metadata: { source: "mailcore_api", planType: entitlement.planType },
        });
        await notifyTenant({
          tenantId: activeTenant.id,
          category: "subscription",
          title: "Licence Activated",
          message: `Licence ${licenceKey} activated (${entitlement.planType} plan).`,
        });
        res.json({
          ok: true,
          source: "mailcore_api",
          externalTenantId: activeTenant.externalTenantId,
          canonicalTenantId: activeTenant.externalTenantId || activeTenant.id,
          licence: outcome.licence ? toPublicTenantLicence(outcome.licence) : null,
          entitlement,
          usage,
        });
        return;
      }

      // Otherwise validate & atomically claim from Mailcore-synced local licence inventory
      let claimed;
      try {
        claimed = await store.claimLicenceForTenant(
          licenceKey,
          activeTenant.id,
          activeTenant.externalTenantId
        );
      } catch (err) {
        const e = err as Error & { code?: string; statusCode?: number };
        if (e.code && e.statusCode) {
          await recordAudit({
            tenantId: activeTenant.id,
            actorUserId: user.id,
            actorType: "user",
            action: "workspace.licence_activation_failed",
            resourceType: "tenant_licence",
            resourceId: licenceKey,
            outcome: "denied",
            ipAddress: req.ip || null,
            metadata: { code: e.code },
          });
          res.status(e.statusCode).json({ error: e.message, code: e.code });
          return;
        }
        throw err;
      }

      if (claimed.externalTenantId && !activeTenant.externalTenantId) {
        try {
          activeTenant = await store.linkTenantExternalId(
            activeTenant.id,
            claimed.externalTenantId
          );
        } catch {
          // Leave existing externalTenantId intact if already bound elsewhere
        }
      }

      const outcome = await applyAuthoritativeLicenceToTenant({
        tenant: activeTenant,
        input: {
          licenceKey: claimed.licenceKey,
          licenceId: claimed.licenceId,
          planType: claimed.planType,
          status: claimed.status,
          maxUsers: claimed.maxUsers,
          maxMailboxes: claimed.maxMailboxes,
          maxPrimaryMailboxes: claimed.maxPrimaryMailboxes,
          maxConnectedAccounts: claimed.maxConnectedAccounts,
          maxAttachmentSizeMb: claimed.maxAttachmentSizeMb,
          features: claimed.features,
          startsAt: claimed.startsAt ? claimed.startsAt.toISOString() : null,
          expiresAt: claimed.expiresAt ? claimed.expiresAt.toISOString() : null,
          renewedAt: claimed.renewedAt ? claimed.renewedAt.toISOString() : null,
          revokedAt: claimed.revokedAt ? claimed.revokedAt.toISOString() : null,
          revocationReason: claimed.revocationReason,
          sourceVersion: claimed.sourceVersion,
          signature: claimed.signature,
        },
        eventType: "licence.assigned",
        forceReconcile: true,
      });

      const { entitlement, usage } = await getTenantEntitlementAndUsage(activeTenant.id);
      await recordAudit({
        tenantId: activeTenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.licence_activated",
        resourceType: "tenant_licence",
        resourceId: claimed.licenceKey,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { source: "synced_inventory", planType: entitlement.planType },
      });
      await notifyTenant({
        tenantId: activeTenant.id,
        category: "subscription",
        title: "Licence Activated",
        message: `Licence ${claimed.licenceKey} activated (${entitlement.planType} plan).`,
      });

      res.json({
        ok: true,
        source: "synced_inventory",
        externalTenantId: activeTenant.externalTenantId,
        canonicalTenantId: activeTenant.externalTenantId || activeTenant.id,
        licence: outcome.licence ? toPublicTenantLicence(outcome.licence) : null,
        entitlement,
        usage,
      });
    } catch (err) {
      if (err instanceof LicenceSyncError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      next(err);
    }
  }
);

// Manual tenant + licence sync with strictly independent status reporting
workspaceRouter.post(
  "/licence/sync",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant } = req.auth!;
      const canonicalTenantId = tenant.externalTenantId || tenant.id;
      const pullConfigured = isMailcorePullConfigured();

      let tenantSync: IndependentSyncResult["tenantSync"];
      let licenceSync: IndependentSyncResult["licenceSync"];

      if (pullConfigured) {
        const snapshot = await fetchMailcoreTenantSnapshot(canonicalTenantId);
        if (!snapshot.ok) {
          tenantSync = {
            ok: false,
            status: "failed",
            internalTenantId: tenant.id,
            externalTenantId: tenant.externalTenantId,
            canonicalTenantId,
            syncedAt: null,
            error: snapshot.error || "Could not fetch tenant status from Mailcore.",
          };
          licenceSync = {
            ok: false,
            status: "skipped",
            licenceKey: null,
            licenceId: null,
            planType: "unknown",
            version: 0,
            authoritativeSource: "mailcore",
            syncedAt: null,
            error: "Licence sync skipped because tenant lookup in Mailcore failed.",
          };
        } else {
          let currentTenant = tenant;
          if (
            snapshot.tenantStatus &&
            ["active", "suspended", "grace_period", "deactivated"].includes(
              snapshot.tenantStatus
            )
          ) {
            const updated = await store.updateTenantStatus(
              tenant.id,
              snapshot.tenantStatus as "active" | "suspended" | "grace_period" | "deactivated"
            );
            if (updated) currentTenant = updated;
          }
          tenantSync = {
            ok: true,
            status: currentTenant.status,
            internalTenantId: currentTenant.id,
            externalTenantId: currentTenant.externalTenantId,
            canonicalTenantId: currentTenant.externalTenantId || currentTenant.id,
            syncedAt: new Date().toISOString(),
            error: null,
          };

          if (snapshot.licence && snapshot.licence.licenceKey) {
            try {
              const applied = await applyAuthoritativeLicenceToTenant({
                tenant: currentTenant,
                input: {
                  licenceKey: snapshot.licence.licenceKey,
                  licenceId: snapshot.licence.licenceId ?? undefined,
                  planCode: snapshot.licence.planCode,
                  planType: snapshot.licence.planType,
                  status: snapshot.licence.status,
                  maxUsers: snapshot.licence.maxUsers,
                  maxMailboxes: snapshot.licence.maxMailboxes,
                  maxTotalMailboxes: snapshot.licence.maxTotalMailboxes,
                  maxPrimaryMailboxes: snapshot.licence.maxPrimaryMailboxes,
                  maxConnectedAccounts: snapshot.licence.maxConnectedAccounts,
                  maxAttachmentSizeMb: snapshot.licence.maxAttachmentSizeMb,
                  features: snapshot.licence.features,
                  startsAt: snapshot.licence.startsAt,
                  expiresAt: snapshot.licence.expiresAt,
                  renewedAt: snapshot.licence.renewedAt,
                  revokedAt: snapshot.licence.revokedAt,
                  revocationReason: snapshot.licence.revocationReason,
                  version: snapshot.licence.version,
                  sourceVersion: snapshot.licence.sourceVersion,
                  signature: snapshot.licence.signature,
                },
                eventType: "entitlement.updated",
                forceReconcile: true,
              });
              licenceSync = {
                ok: true,
                status: applied.entitlement.licenseStatus,
                licenceKey: applied.entitlement.licenceKey,
                licenceId: applied.entitlement.licenceId,
                planType: applied.entitlement.planType,
                version: applied.entitlement.sourceVersion,
                authoritativeSource: "mailcore",
                syncedAt: new Date().toISOString(),
                error: null,
              };
            } catch (err) {
              licenceSync = {
                ok: false,
                status: "failed",
                licenceKey: snapshot.licence.licenceKey,
                licenceId: snapshot.licence.licenceId ?? null,
                planType: "unknown",
                version: 0,
                authoritativeSource: "mailcore",
                syncedAt: null,
                error:
                  err instanceof Error
                    ? err.message
                    : "Failed to apply authoritative licence from Mailcore.",
              };
            }
          } else {
            licenceSync = {
              ok: false,
              status: "not_assigned",
              licenceKey: null,
              licenceId: null,
              planType: "free",
              version: 0,
              authoritativeSource: "mailcore",
              syncedAt: null,
              error: "No licence is currently assigned to this tenant in Mailcore.",
            };
          }
        }
      } else {
        const currentEnt = await store.getOrCreateEntitlement(tenant.id);
        const currentLic = await store.findLicenceByTenantId(tenant.id);
        tenantSync = {
          ok: true,
          status: tenant.status,
          internalTenantId: tenant.id,
          externalTenantId: tenant.externalTenantId,
          canonicalTenantId,
          syncedAt: tenant.updatedAt.toISOString(),
          error: tenant.externalTenantId
            ? null
            : "Workspace is not linked to a Mailcore externalTenantId yet.",
        };
        licenceSync = {
          ok: Boolean(currentLic && currentEnt.lastSyncStatus === "synced"),
          status: currentLic ? currentLic.status : currentEnt.lastSyncStatus,
          licenceKey: currentLic?.licenceKey ?? currentEnt.licenceKey ?? null,
          licenceId: currentLic?.licenceId ?? currentEnt.licenceId ?? null,
          planType: currentEnt.planType,
          version: currentEnt.sourceVersion,
          authoritativeSource: currentEnt.authoritativeSource,
          syncedAt: currentEnt.lastSyncedAt
            ? currentEnt.lastSyncedAt.toISOString()
            : null,
          error:
            currentLic?.lastSyncError ??
            currentEnt.lastSyncError ??
            (!currentLic
              ? "No Mailcore licence synced to this workspace yet. Assign a licence in Mailcore or activate a licence key above."
              : null),
        };
      }

      const [{ entitlement, usage }, latestLicence] = await Promise.all([
        getTenantEntitlementAndUsage(tenant.id),
        store.findLicenceByTenantId(tenant.id),
      ]);

      res.json({
        tenantSync,
        licenceSync,
        mailcorePullConfigured: pullConfigured,
        licence: latestLicence ? toPublicTenantLicence(latestLicence) : null,
        entitlement,
        usage,
      });
    } catch (err) {
      next(err);
    }
  }
);

// Accessible to all user-scoped roles (owner, admin, member) for in-app notifications bell
workspaceRouter.get("/notifications", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const notifications = await store.listNotifications(tenant.id, user.id);
    const unreadCount = notifications.filter((n) => !n.isRead).length;
    res.json({
      unreadCount,
      notifications: notifications.map((n) => ({
        id: n.id,
        category: n.category,
        title: n.title,
        message: n.message,
        isRead: n.isRead,
        createdAt: n.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.patch("/notifications/:id/read", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const ok = await store.markNotificationRead(
      tenant.id,
      user.id,
      req.params.id
    );
    if (!ok) {
      res.status(404).json({ error: "Notification not found.", code: "NOT_FOUND" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.post("/notifications/read-all", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await store.markAllNotificationsRead(tenant.id, user.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.get("/overview", async (req, res, next) => {
  try {
    const { tenant, user, role } = req.auth!;
    const isAdmin = role === "owner" || role === "admin";
    const [{ entitlement, usage }, notifications, auditLogs] =
      await Promise.all([
        getTenantEntitlementAndUsage(tenant.id),
        store.listNotifications(tenant.id, user.id),
        isAdmin ? store.listTenantAuditLogs(tenant.id, 40) : Promise.resolve([]),
      ]);

    res.json({
      role,
      entitlement,
      usage,
      planCatalog: PLAN_CATALOG,
      mailerStatus: getPlatformMailerStatus(),
      unreadNotificationsCount: notifications.filter((n) => !n.isRead).length,
      notifications: notifications.map((n) => ({
        id: n.id,
        category: n.category,
        title: n.title,
        message: n.message,
        isRead: n.isRead,
        createdAt: n.createdAt.toISOString(),
      })),
      auditLogs: auditLogs.map((a) => ({
        id: a.id,
        actorType: a.actorType,
        action: a.action,
        resourceType: a.resourceType,
        resourceId: a.resourceId,
        outcome: a.outcome,
        ipAddress: a.ipAddress,
        metadata: a.metadata,
        createdAt: a.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------- TEAM MEMBERS (owner/admin only) ----------------
workspaceRouter.get("/members", requireWorkspaceAdmin, async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const [memberships, assignments, accounts] = await Promise.all([
      store.listTenantMemberships(tenant.id),
      store.listMailboxAssignments(tenant.id),
      store.listEmailAccounts(tenant.id),
    ]);
    const accountMap = new Map(accounts.map((a) => [a.id, a.emailAddress]));

    const members: PublicWorkspaceMember[] = [];
    for (const m of memberships) {
      const memberUser = await store.findUserById(m.userId);
      if (!memberUser) continue;
      const profile = await store.findUserProfile(tenant.id, memberUser.id);
      const userAssignments = assignments
        .filter((a) => a.userId === memberUser.id)
        .map((a) => ({
          id: a.id,
          emailAccountId: a.emailAccountId,
          emailAddress: accountMap.get(a.emailAccountId) ?? "",
          userId: a.userId,
          userEmail: memberUser.email,
          userFullName: memberUser.fullName,
          canView: a.canView,
          canRead: a.canRead,
          canSend: a.canSend,
          canManageFolders: a.canManageFolders,
          updatedAt: a.updatedAt.toISOString(),
        }));

      members.push({
        userId: memberUser.id,
        email: memberUser.email,
        fullName: profile?.displayName || memberUser.fullName,
        role: m.role,
        status: memberUser.status,
        profileAvatarUrl: profile?.profileImageId
          ? `/api/profile/avatar/${encodeURIComponent(memberUser.id)}?v=${encodeURIComponent(profile.profileImageId)}`
          : null,
        joinedAt: m.createdAt.toISOString(),
        assignedMailboxes: userAssignments,
      });
    }

    res.json({ members });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.patch(
  "/members/:userId/role",
  requireRole("owner"),
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      await assertFeatureEntitled(tenant.id, "business_workspace");

      const targetUserId = req.params.userId;
      if (targetUserId === user.id) {
        res.status(400).json({
          error: "Workspace owners cannot change their own role.",
          code: "CANNOT_MODIFY_SELF",
        });
        return;
      }

      const targetMembership = await store.findMembership(tenant.id, targetUserId);
      if (!targetMembership) {
        res.status(404).json({ error: "Member not found.", code: "NOT_FOUND" });
        return;
      }
      if (targetMembership.role === "owner") {
        res.status(403).json({
          error: "Cannot modify another workspace owner.",
          code: "OWNER_PROTECTED",
        });
        return;
      }

      const { role } = updateMemberRoleSchema.parse(req.body);
      const updated = await store.updateMembershipRole(
        tenant.id,
        targetUserId,
        role
      );

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.member_role_updated",
        resourceType: "user",
        resourceId: targetUserId,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { previousRole: targetMembership.role, newRole: role },
      });

      await notifyTenant({
        tenantId: tenant.id,
        userId: targetUserId,
        category: "account",
        title: "Workspace role updated",
        message: `Your role in ${tenant.name} is now ${role === "admin" ? "Workspace Administrator" : "Standard Member"}.`,
      });

      res.json({ role: updated?.role ?? role });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.delete(
  "/members/:userId",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user, role: actorRole } = req.auth!;
      const targetUserId = req.params.userId;

      if (targetUserId === user.id) {
        res.status(400).json({
          error: "You cannot remove yourself from the workspace.",
          code: "CANNOT_REMOVE_SELF",
        });
        return;
      }

      const targetMembership = await store.findMembership(tenant.id, targetUserId);
      if (!targetMembership) {
        res.status(404).json({ error: "Member not found.", code: "NOT_FOUND" });
        return;
      }

      if (targetMembership.role === "owner") {
        res.status(403).json({
          error: "Workspace owners cannot be removed.",
          code: "OWNER_PROTECTED",
        });
        return;
      }

      // Admins cannot remove other admins; only owners can
      if (actorRole === "admin" && targetMembership.role === "admin") {
        res.status(403).json({
          error: "Only the workspace owner can remove administrators.",
          code: "OWNER_REQUIRED",
        });
        return;
      }

      // Revoke all mailbox assignments and active sessions for the removed user
      const assignments = await store.listMailboxAssignments(tenant.id, {
        userId: targetUserId,
      });
      for (const a of assignments) {
        await store.deleteMailboxAssignment(
          tenant.id,
          a.emailAccountId,
          targetUserId
        );
      }
      await store.revokeAllUserSessions(targetUserId);
      await store.deleteMembership(tenant.id, targetUserId);

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.member_removed",
        resourceType: "user",
        resourceId: targetUserId,
        outcome: "success",
        ipAddress: req.ip || null,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------- INVITATIONS (owner/admin only) ----------------
workspaceRouter.get(
  "/invitations",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant } = req.auth!;
      const rows = await store.listWorkspaceInvitations(tenant.id);
      const invitations: PublicWorkspaceInvitation[] = rows.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        status: i.status,
        assignedMailboxes: i.assignedMailboxes,
        expiresAt: i.expiresAt.toISOString(),
        acceptedAt: i.acceptedAt ? i.acceptedAt.toISOString() : null,
        createdAt: i.createdAt.toISOString(),
      }));
      res.json({ invitations });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.post(
  "/invitations",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user, role: actorRole } = req.auth!;
      await assertCanInviteUser(tenant.id);

      const input = createInvitationSchema.parse(req.body);
      if (actorRole === "admin" && input.role === "admin") {
        res.status(403).json({
          error: "Only workspace owners can invite new administrators.",
          code: "OWNER_REQUIRED",
        });
        return;
      }

      const normalizedEmail = input.email.toLowerCase();
      const existingUser = await store.findUserByEmail(normalizedEmail);
      if (existingUser) {
        const existingMember = await store.findMembership(
          tenant.id,
          existingUser.id
        );
        if (existingMember) {
          res.status(409).json({
            error: "This user is already a member of your workspace.",
            code: "ALREADY_MEMBER",
          });
          return;
        }
      }

      // Validate that all referenced mailboxes belong to this tenant
      for (const spec of input.assignedMailboxes) {
        const account = await store.findEmailAccount(
          tenant.id,
          spec.emailAccountId
        );
        if (!account) {
          res.status(404).json({
            error: "One of the assigned mailboxes was not found in this workspace.",
            code: "MAILBOX_NOT_FOUND",
          });
          return;
        }
      }

      const rawToken = generateOpaqueToken(32);
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(Date.now() + config.invitationTtlMs);

      const invitation = await store.createWorkspaceInvitation({
        tenantId: tenant.id,
        invitedByUserId: user.id,
        email: normalizedEmail,
        role: input.role,
        tokenHash,
        assignedMailboxes: input.assignedMailboxes,
        expiresAt,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.invitation_created",
        resourceType: "workspace_invitation",
        resourceId: invitation.id,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { email: normalizedEmail, role: input.role },
      });

      await notifyTenant({
        tenantId: tenant.id,
        userId: user.id,
        category: "account",
        title: "Invitation created",
        message: `Invited ${normalizedEmail} as ${input.role === "admin" ? "Administrator" : "Standard Member"}.`,
      });

      res.status(201).json({
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          status: invitation.status,
          assignedMailboxes: invitation.assignedMailboxes,
          expiresAt: invitation.expiresAt.toISOString(),
          acceptedAt: null,
          createdAt: invitation.createdAt.toISOString(),
        },
        inviteToken: rawToken,
        inviteLink: `/?invite=${encodeURIComponent(rawToken)}`,
      });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.delete(
  "/invitations/:id",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const updated = await store.updateInvitationStatus(
        tenant.id,
        req.params.id,
        "revoked"
      );
      if (!updated) {
        res.status(404).json({ error: "Invitation not found.", code: "NOT_FOUND" });
        return;
      }

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.invitation_revoked",
        resourceType: "workspace_invitation",
        resourceId: req.params.id,
        outcome: "success",
        ipAddress: req.ip || null,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------- MAILBOX ASSIGNMENTS (owner/admin only) ----------------
workspaceRouter.get(
  "/assignments",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant } = req.auth!;
      const [rows, accounts, memberships] = await Promise.all([
        store.listMailboxAssignments(tenant.id),
        store.listEmailAccounts(tenant.id),
        store.listTenantMemberships(tenant.id),
      ]);
      const accountMap = new Map(accounts.map((a) => [a.id, a.emailAddress]));
      const userMap = new Map<string, { email: string; fullName: string }>();
      for (const m of memberships) {
        const u = await store.findUserById(m.userId);
        if (u) userMap.set(u.id, { email: u.email, fullName: u.fullName });
      }

      const assignments: PublicMailboxAssignment[] = rows.map((r) => ({
        id: r.id,
        emailAccountId: r.emailAccountId,
        emailAddress: accountMap.get(r.emailAccountId) ?? "",
        userId: r.userId,
        userEmail: userMap.get(r.userId)?.email ?? "",
        userFullName: userMap.get(r.userId)?.fullName ?? "",
        canView: r.canView,
        canRead: r.canRead,
        canSend: r.canSend,
        canManageFolders: r.canManageFolders,
        updatedAt: r.updatedAt.toISOString(),
      }));

      res.json({ assignments });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.put(
  "/assignments",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      await assertFeatureEntitled(
        tenant.id,
        "mailbox_assignment",
        "Mailbox assignment requires the Professional plan or higher."
      );

      const input = upsertAssignmentSchema.parse(req.body);
      const [account, targetMembership] = await Promise.all([
        store.findEmailAccount(tenant.id, input.emailAccountId),
        store.findMembership(tenant.id, input.userId),
      ]);

      if (!account) {
        res.status(404).json({ error: "Mailbox not found.", code: "MAILBOX_NOT_FOUND" });
        return;
      }
      if (!targetMembership) {
        res.status(404).json({
          error: "Target user is not a member of this workspace.",
          code: "MEMBER_NOT_FOUND",
        });
        return;
      }

      // Normalize implied permission dependencies
      const canManageFolders = input.canManageFolders;
      const canSend = input.canSend;
      const canRead = input.canRead || canManageFolders;
      const canView = input.canView || canRead || canSend || canManageFolders;

      const record = await store.upsertMailboxAssignment({
        tenantId: tenant.id,
        emailAccountId: input.emailAccountId,
        userId: input.userId,
        assignedByUserId: user.id,
        canView,
        canRead,
        canSend,
        canManageFolders,
      });

      const targetUser = await store.findUserById(input.userId);
      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.mailbox_assigned",
        resourceType: "mailbox_assignment",
        resourceId: record.id,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: {
          emailAccountId: input.emailAccountId,
          userId: input.userId,
          canView,
          canRead,
          canSend,
          canManageFolders,
        },
      });

      await notifyTenant({
        tenantId: tenant.id,
        userId: input.userId,
        category: "mailbox",
        subCategory: "connected",
        title: "Mailbox access updated",
        message: `Access permissions for ${account.emailAddress} were updated by an administrator.`,
      });

      res.json({
        assignment: {
          id: record.id,
          emailAccountId: record.emailAccountId,
          emailAddress: account.emailAddress,
          userId: record.userId,
          userEmail: targetUser?.email ?? "",
          userFullName: targetUser?.fullName ?? "",
          canView: record.canView,
          canRead: record.canRead,
          canSend: record.canSend,
          canManageFolders: record.canManageFolders,
          updatedAt: record.updatedAt.toISOString(),
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.delete(
  "/assignments/:emailAccountId/:userId",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const ok = await store.deleteMailboxAssignment(
        tenant.id,
        req.params.emailAccountId,
        req.params.userId
      );
      if (!ok) {
        res.status(404).json({ error: "Assignment not found.", code: "NOT_FOUND" });
        return;
      }

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.mailbox_unassigned",
        resourceType: "mailbox_assignment",
        resourceId: req.params.emailAccountId,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { userId: req.params.userId },
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);
