import { store } from "../db/store.ts";
import { config } from "../config.ts";
import type {
  EffectiveLicenseStatus,
  EntitlementFeature,
  PlanCatalogEntry,
  PublicEntitlement,
  PublicTenantLicence,
  PublicUsage,
} from "../../shared/types.ts";
import type {
  SubscriptionEntitlementRecord,
  TenantLicenceRecord,
} from "../db/types.ts";

export class EntitlementError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, code: string, statusCode = 403) {
    super(message);
    this.name = "EntitlementError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const FREE_FEATURES: EntitlementFeature[] = [
  "imap_smtp",
  "folders",
  "compose",
  "reply_forward",
  "attachments",
  "search",
  "multi_mailbox",
  "profile_management",
  "custom_signatures",
  "contacts_management",
  "advanced_preferences",
  "two_factor_authentication",
];

const STARTER_FEATURES: EntitlementFeature[] = [
  ...FREE_FEATURES,
  "contact_import",
  "multiple_signatures",
];

const PROFESSIONAL_FEATURES: EntitlementFeature[] = [
  ...STARTER_FEATURES,
  "business_workspace",
  "multiple_users",
  "mailbox_assignment",
  "advanced_audit_logs",
];

const BUSINESS_FEATURES: EntitlementFeature[] = [
  ...PROFESSIONAL_FEATURES,
  "multiple_workspaces",
  "priority_support",
  "custom_branding",
];

const ENTERPRISE_FEATURES: EntitlementFeature[] = [
  ...BUSINESS_FEATURES,
  "dedicated_deployment",
];

export const PLAN_CATALOG: PlanCatalogEntry[] = [
  {
    planType: "free",
    name: "Free",
    priceMonthlyNgn: 0,
    priceLabel: "₦0",
    maxMailboxes: config.defaultFreePlan.maxMailboxes,
    maxUsers: config.defaultFreePlan.maxUsers,
    features: FREE_FEATURES,
    highlights: [
      `Up to ${config.defaultFreePlan.maxMailboxes} connected mailboxes`,
      "1 workspace user",
      "Two-factor authentication (TOTP)",
      "Profile, single signature, contacts & dark mode",
    ],
  },
  {
    planType: "starter",
    name: "Starter",
    priceMonthlyNgn: 2500,
    priceLabel: "₦2,500 / mo",
    maxMailboxes: 5,
    maxUsers: 1,
    features: STARTER_FEATURES,
    highlights: [
      "Up to 5 connected mailboxes",
      "Multiple email signatures",
      "CSV contact import",
      "Two-factor authentication (TOTP)",
    ],
  },
  {
    planType: "professional",
    name: "Professional",
    priceMonthlyNgn: 5000,
    priceLabel: "₦5,000 / mo",
    maxMailboxes: 10,
    maxUsers: 3,
    features: PROFESSIONAL_FEATURES,
    highlights: [
      "Up to 10 connected mailboxes",
      "Business workspace (up to 3 users)",
      "Mailbox assignment & permissions",
      "Advanced audit logs",
    ],
  },
  {
    planType: "business",
    name: "Business",
    priceMonthlyNgn: 15000,
    priceLabel: "₦15,000 / mo",
    maxMailboxes: 25,
    maxUsers: 10,
    features: BUSINESS_FEATURES,
    highlights: [
      "Up to 25 connected mailboxes",
      "Up to 10 team members",
      "Custom branding & priority support",
      "Multiple workspaces",
    ],
  },
  {
    planType: "enterprise",
    name: "Enterprise",
    priceMonthlyNgn: null,
    priceLabel: "Custom",
    maxMailboxes: null,
    maxUsers: null,
    features: ENTERPRISE_FEATURES,
    highlights: [
      "Unlimited / custom mailbox & user limits",
      "Dedicated deployment options",
      "Priority SLA support",
    ],
  },
];

export function getPlanFeatures(planType: string): string[] {
  const normalized = planType.trim().toLowerCase();
  const entry = PLAN_CATALOG.find((p) => p.planType === normalized);
  if (entry) return [...entry.features];
  return [...FREE_FEATURES];
}

export function getRequiredPlanForFeature(feature: string): string {
  for (const plan of PLAN_CATALOG) {
    if ((plan.features as string[]).includes(feature)) {
      return plan.name;
    }
  }
  return "Professional";
}

export function hasFeature(
  entitlement: Pick<PublicEntitlement, "features" | "effectiveStatus">,
  feature: string
): boolean {
  if (
    entitlement.effectiveStatus === "suspended" ||
    entitlement.effectiveStatus === "expired" ||
    entitlement.effectiveStatus === "revoked"
  ) {
    return false;
  }
  return entitlement.features.includes(feature);
}

export function computeEffectiveLicenseStatus(
  entitlement: SubscriptionEntitlementRecord,
  tenantStatus: string
): EffectiveLicenseStatus {
  if (entitlement.licenseStatus === "revoked") {
    return "revoked";
  }
  if (tenantStatus === "suspended" || tenantStatus === "deactivated") {
    return "suspended";
  }
  if (entitlement.licenseStatus === "suspended") {
    return "suspended";
  }
  if (entitlement.licenseStatus === "expired") {
    return "expired";
  }
  const now = Date.now();
  if (entitlement.expiresAt && entitlement.expiresAt.getTime() < now) {
    if (
      entitlement.gracePeriodEndsAt &&
      entitlement.gracePeriodEndsAt.getTime() >= now
    ) {
      return "grace_period";
    }
    return "expired";
  }
  if (entitlement.licenseStatus === "grace_period") {
    return "grace_period";
  }
  if (tenantStatus === "grace_period") {
    return "grace_period";
  }
  return "active";
}

export function toPublicEntitlement(
  record: SubscriptionEntitlementRecord,
  tenantStatus: string
): PublicEntitlement {
  return {
    planType: record.planType,
    maxUsers: record.maxUsers,
    maxMailboxes: record.maxMailboxes,
    maxAttachmentSizeMb: record.maxAttachmentSizeMb,
    features: record.features,
    licenseStatus: record.licenseStatus,
    effectiveStatus: computeEffectiveLicenseStatus(record, tenantStatus),
    sourceVersion: record.sourceVersion,
    verifiedAt: record.verifiedAt.toISOString(),
    expiresAt: record.expiresAt ? record.expiresAt.toISOString() : null,
    gracePeriodEndsAt: record.gracePeriodEndsAt
      ? record.gracePeriodEndsAt.toISOString()
      : null,
    externalTenantId: record.externalTenantId ?? null,
    licenceId: record.licenceId ?? null,
    licenceKey: record.licenceKey ?? null,
    startsAt: record.startsAt ? record.startsAt.toISOString() : null,
    renewedAt: record.renewedAt ? record.renewedAt.toISOString() : null,
    revokedAt: record.revokedAt ? record.revokedAt.toISOString() : null,
    revocationReason: record.revocationReason ?? null,
    lastSyncStatus: record.lastSyncStatus ?? "never",
    lastSyncError: record.lastSyncError ?? null,
    lastSyncedAt: record.lastSyncedAt ? record.lastSyncedAt.toISOString() : null,
    lastEventType: record.lastEventType ?? null,
    authoritativeSource: record.authoritativeSource ?? "local_default",
  };
}

export function toPublicTenantLicence(
  record: TenantLicenceRecord
): PublicTenantLicence {
  return {
    licenceKey: record.licenceKey,
    licenceId: record.licenceId,
    tenantId: record.tenantId,
    externalTenantId: record.externalTenantId,
    status: record.status,
    planType: record.planType,
    maxUsers: record.maxUsers,
    maxMailboxes: record.maxMailboxes,
    maxPrimaryMailboxes: record.maxPrimaryMailboxes,
    maxConnectedAccounts: record.maxConnectedAccounts,
    maxAttachmentSizeMb: record.maxAttachmentSizeMb,
    features: record.features,
    startsAt: record.startsAt ? record.startsAt.toISOString() : null,
    expiresAt: record.expiresAt ? record.expiresAt.toISOString() : null,
    renewedAt: record.renewedAt ? record.renewedAt.toISOString() : null,
    revokedAt: record.revokedAt ? record.revokedAt.toISOString() : null,
    revocationReason: record.revocationReason,
    sourceVersion: record.sourceVersion,
    lastEventType: record.lastEventType,
    lastSyncStatus: record.lastSyncStatus,
    lastSyncError: record.lastSyncError,
    lastSyncedAt: record.lastSyncedAt.toISOString(),
  };
}

export async function getTenantEntitlementAndUsage(tenantId: string): Promise<{
  entitlement: PublicEntitlement;
  usage: PublicUsage;
}> {
  const tenant = await store.findTenantById(tenantId);
  if (!tenant) {
    throw new EntitlementError("Workspace not found.", "TENANT_NOT_FOUND", 404);
  }
  const ent = await store.getOrCreateEntitlement(tenantId);
  const accounts = await store.listEmailAccounts(tenantId);
  const usersCount = await store.countTenantUsers(tenantId);
  const draftsCount = await store.countTenantDrafts(tenantId);
  const invitations = await store.listWorkspaceInvitations(tenantId);
  const now = Date.now();
  const pendingInvitationsCount = invitations.filter(
    (inv) => inv.status === "pending" && inv.expiresAt.getTime() > now
  ).length;

  const primaryMailboxesCount = accounts.filter((a) => a.isPrimary).length;
  const additionalMailboxesCount = accounts.length - primaryMailboxesCount;

  return {
    entitlement: toPublicEntitlement(ent, tenant.status),
    usage: {
      usersCount,
      pendingInvitationsCount,
      maxUsers: ent.maxUsers,
      mailboxesCount: accounts.length,
      primaryMailboxesCount,
      additionalMailboxesCount,
      maxMailboxes: ent.maxMailboxes,
      remainingMailboxes: Math.max(0, ent.maxMailboxes - accounts.length),
      draftsCount,
    },
  };
}

export async function assertFeatureEntitled(
  tenantId: string,
  feature: EntitlementFeature,
  customMessage?: string
): Promise<PublicEntitlement> {
  const { entitlement } = await getTenantEntitlementAndUsage(tenantId);

  if (entitlement.effectiveStatus === "revoked") {
    throw new EntitlementError(
      entitlement.revocationReason ||
        "Your workspace licence has been revoked. Please activate a valid licence key or contact your administrator.",
      "LICENSE_REVOKED",
      403
    );
  }

  if (entitlement.effectiveStatus === "suspended") {
    throw new EntitlementError(
      "This workspace is currently suspended.",
      "TENANT_SUSPENDED",
      403
    );
  }

  if (entitlement.effectiveStatus === "expired") {
    throw new EntitlementError(
      "Your subscription license has expired. Please renew your plan to use this feature.",
      "LICENSE_EXPIRED",
      403
    );
  }

  if (!entitlement.features.includes(feature)) {
    const requiredPlan = getRequiredPlanForFeature(feature);
    throw new EntitlementError(
      customMessage ||
        `This feature requires the ${requiredPlan} plan or higher (current plan: ${entitlement.planType}). Existing data is preserved.`,
      "FEATURE_NOT_ENTITLED",
      403
    );
  }

  return entitlement;
}

/**
 * Verifies the tenant can connect another mailbox under its current entitlement.
 * Grace period allows continued operation if the Super Admin service is unreachable.
 */
export async function assertCanConnectMailbox(tenantId: string): Promise<{
  entitlement: PublicEntitlement;
  isFirstMailbox: boolean;
}> {
  const { entitlement, usage } = await getTenantEntitlementAndUsage(tenantId);

  if (entitlement.effectiveStatus === "revoked") {
    throw new EntitlementError(
      entitlement.revocationReason ||
        "Your workspace licence has been revoked and cannot connect new email accounts.",
      "LICENSE_REVOKED",
      403
    );
  }

  if (entitlement.effectiveStatus === "suspended") {
    throw new EntitlementError(
      "This workspace is currently suspended and cannot connect new email accounts.",
      "TENANT_SUSPENDED",
      403
    );
  }

  if (entitlement.effectiveStatus === "expired") {
    throw new EntitlementError(
      "Your subscription license has expired. Please renew your plan to connect new mailboxes.",
      "LICENSE_EXPIRED",
      403
    );
  }

  if (usage.mailboxesCount >= entitlement.maxMailboxes) {
    throw new EntitlementError(
      `Mailbox limit reached (${usage.mailboxesCount}/${entitlement.maxMailboxes} on the ${entitlement.planType} plan). Disconnect an existing mailbox or upgrade your plan to add more.`,
      "MAILBOX_LIMIT_REACHED",
      403
    );
  }

  return {
    entitlement,
    isFirstMailbox: usage.mailboxesCount === 0,
  };
}

/**
 * Verifies the tenant can invite another workspace user under its current entitlement.
 */
export async function assertCanInviteUser(tenantId: string): Promise<{
  entitlement: PublicEntitlement;
  usage: PublicUsage;
}> {
  const { entitlement, usage } = await getTenantEntitlementAndUsage(tenantId);

  if (entitlement.effectiveStatus === "revoked") {
    throw new EntitlementError(
      entitlement.revocationReason ||
        "Your workspace licence has been revoked and cannot invite team members.",
      "LICENSE_REVOKED",
      403
    );
  }

  if (entitlement.effectiveStatus === "suspended") {
    throw new EntitlementError(
      "This workspace is currently suspended and cannot invite users.",
      "TENANT_SUSPENDED",
      403
    );
  }

  if (entitlement.effectiveStatus === "expired") {
    throw new EntitlementError(
      "Your subscription license has expired. Please renew your plan to invite team members.",
      "LICENSE_EXPIRED",
      403
    );
  }

  if (!entitlement.features.includes("business_workspace") || !entitlement.features.includes("multiple_users")) {
    throw new EntitlementError(
      `Team invitations require the Professional plan or higher (current plan: ${entitlement.planType}).`,
      "FEATURE_NOT_ENTITLED",
      403
    );
  }

  const seatsUsed = usage.usersCount + (usage.pendingInvitationsCount ?? 0);
  if (seatsUsed >= entitlement.maxUsers) {
    throw new EntitlementError(
      `User seat limit reached (${seatsUsed}/${entitlement.maxUsers} including pending invitations on the ${entitlement.planType} plan). Revoke a pending invitation or upgrade your plan.`,
      "USER_LIMIT_REACHED",
      403
    );
  }

  return { entitlement, usage };
}

export function defaultGraceEndDate(baseDate = new Date()): Date {
  return new Date(baseDate.getTime() + config.entitlementGracePeriodMs);
}
