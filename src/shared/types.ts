export type AccountType = "individual" | "business";
export type UserStatus =
  | "pending_verification"
  | "active"
  | "suspended"
  | "deactivated";
export type TenantStatus =
  | "active"
  | "suspended"
  | "grace_period"
  | "deactivated";
export type TenantRole = "owner" | "admin" | "member";
export type EncryptionMethod = "ssl_tls" | "starttls" | "none";
export type FolderRole =
  | "inbox"
  | "sent"
  | "drafts"
  | "trash"
  | "spam"
  | "archive"
  | "custom";
export type MailboxStatus = "connected" | "error" | "disconnected";
export type SessionScope = "user" | "mailbox";
export type ThemePreference = "light" | "dark" | "system";
export type DateFormatPreference =
  | "YYYY-MM-DD"
  | "DD/MM/YYYY"
  | "MM/DD/YYYY"
  | "MMM D, YYYY";
export type TimeFormatPreference = "12h" | "24h";
export type ReadingPaneLayout = "split" | "bottom" | "off";
export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export type EntitlementFeature =
  | "imap_smtp"
  | "folders"
  | "compose"
  | "reply_forward"
  | "attachments"
  | "search"
  | "multi_mailbox"
  | "profile_management"
  | "custom_signatures"
  | "multiple_signatures"
  | "contacts_management"
  | "contact_import"
  | "advanced_preferences"
  | "two_factor_authentication"
  | "business_workspace"
  | "multiple_users"
  | "mailbox_assignment"
  | "advanced_audit_logs"
  | "multiple_workspaces"
  | "priority_support"
  | "custom_branding"
  | "dedicated_deployment";

export interface MailboxPermissions {
  canView: boolean;
  canRead: boolean;
  canSend: boolean;
  canManageFolders: boolean;
}

export interface PublicUser {
  id: string;
  email: string;
  fullName: string;
  role?: TenantRole;
  status: UserStatus;
  emailVerifiedAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  twoFactorEnabled?: boolean;
  profileAvatarUrl?: string | null;
}

export interface PublicTenant {
  id: string;
  externalTenantId: string | null;
  name: string;
  slug: string;
  accountType: AccountType;
  status: TenantStatus;
  suspensionReason: string | null;
  createdAt: string;
}

export type EffectiveLicenseStatus =
  | "active"
  | "grace_period"
  | "expired"
  | "suspended"
  | "revoked";

export interface PublicEntitlement {
  planType: string;
  maxUsers: number;
  maxMailboxes: number;
  maxAttachmentSizeMb: number;
  features: string[];
  licenseStatus: string;
  effectiveStatus: EffectiveLicenseStatus;
  sourceVersion: number;
  verifiedAt: string;
  expiresAt: string | null;
  gracePeriodEndsAt: string | null;
  externalTenantId?: string | null;
  licenceId?: string | null;
  licenceKey?: string | null;
  startsAt?: string | null;
  renewedAt?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
  lastSyncStatus?: string;
  lastSyncError?: string | null;
  lastSyncedAt?: string | null;
  lastEventType?: string | null;
  authoritativeSource?: string;
}

export interface PublicTenantLicence {
  licenceKey: string;
  licenceId: string | null;
  tenantId: string | null;
  externalTenantId: string | null;
  status: string;
  planType: string;
  maxUsers: number;
  maxMailboxes: number;
  maxPrimaryMailboxes: number | null;
  maxConnectedAccounts: number | null;
  maxAttachmentSizeMb: number;
  features: string[];
  startsAt: string | null;
  expiresAt: string | null;
  renewedAt: string | null;
  revokedAt: string | null;
  revocationReason: string | null;
  sourceVersion: number;
  lastEventType: string | null;
  lastSyncStatus: string;
  lastSyncError: string | null;
  lastSyncedAt: string;
}

export interface IndependentSyncResult {
  tenantSync: {
    ok: boolean;
    status: string;
    internalTenantId: string;
    externalTenantId: string | null;
    canonicalTenantId: string;
    syncedAt: string | null;
    error: string | null;
  };
  licenceSync: {
    ok: boolean;
    status: string;
    licenceKey: string | null;
    licenceId: string | null;
    planType: string;
    version: number;
    authoritativeSource: string;
    syncedAt: string | null;
    error: string | null;
  };
  mailcorePullConfigured?: boolean;
}

export interface PublicUsage {
  usersCount: number;
  pendingInvitationsCount?: number;
  maxUsers: number;
  mailboxesCount: number;
  primaryMailboxesCount: number;
  additionalMailboxesCount: number;
  maxMailboxes: number;
  remainingMailboxes: number;
  draftsCount: number;
}

export interface PublicSession {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  lastActiveAt: string;
  expiresAt: string;
  createdAt: string;
  isCurrent: boolean;
}

export interface PublicEmailAccount {
  id: string;
  emailAddress: string;
  displayName: string;
  isPrimary: boolean;
  providerLabel: string | null;
  imapHost: string;
  imapPort: number;
  imapEncryption: EncryptionMethod;
  imapUsername: string;
  smtpHost: string;
  smtpPort: number;
  smtpEncryption: EncryptionMethod;
  smtpUsername: string;
  status: MailboxStatus;
  webmailLoginEnabled: boolean;
  hasWebmailPassword: boolean;
  avatarUrl: string | null;
  includeAvatarSignature: boolean;
  lastError: string | null;
  lastSyncedAt: string | null;
  createdAt: string;
  permissions?: MailboxPermissions;
}

export interface PublicFolder {
  id?: string;
  path: string;
  name: string;
  role: FolderRole;
  delimiter: string;
  totalCount: number;
  unseenCount: number;
}

export interface EmailAddress {
  name?: string;
  address: string;
}

export interface MessageSummary {
  uid: number;
  messageId: string | null;
  folderPath: string;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  preview: string;
  date: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
  size: number;
}

export interface MessageAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  contentId?: string | null;
}

export interface MessageDetail {
  uid: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  folderPath: string;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress[];
  subject: string;
  date: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  html: string | null;
  text: string;
  attachments: MessageAttachment[];
  headers: Record<string, string>;
}

export interface PublicDraft {
  id: string;
  emailAccountId: string;
  toAddresses: string[];
  ccAddresses: string[];
  bccAddresses: string[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  inReplyTo: string | null;
  referencesHeader: string | null;
  attachmentNames: string[];
  updatedAt: string;
  createdAt: string;
}

export interface PublicNotification {
  id: string;
  category: string;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: string;
}

export interface PublicAuditLog {
  id: string;
  actorType: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  outcome: string;
  ipAddress: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface DiscoveryResult {
  found: boolean;
  source: "preset" | "ispdb" | "srv" | "mx" | "heuristic" | "none";
  providerLabel: string | null;
  imapHost?: string;
  imapPort?: number;
  imapEncryption?: EncryptionMethod;
  smtpHost?: string;
  smtpPort?: number;
  smtpEncryption?: EncryptionMethod;
  username?: string;
  notes?: string;
}

export interface ConnectionTestStep {
  name: string;
  status: "passed" | "failed" | "skipped";
  message: string;
  latencyMs?: number;
}

export interface ConnectionTestResult {
  ok: boolean;
  imapOk: boolean;
  smtpOk: boolean;
  testEmailSent: boolean;
  steps: ConnectionTestStep[];
  summary: string;
}

// ---------------- STAGE 2 TYPES ----------------

export interface PublicUserProfile {
  userId: string;
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
  contactEmail: string;
  phoneNumber: string;
  timezone: string;
  preferredLanguage: string;
  hasAvatar: boolean;
  avatarUrl: string | null;
  updatedAt: string;
}

export interface PublicUserPreferences {
  theme: ThemePreference;
  preferredLanguage: string;
  timezone: string;
  dateFormat: DateFormatPreference;
  timeFormat: TimeFormatPreference;
  defaultMailboxId: string | null;
  defaultSignatureId: string | null;
  replySignatureId: string | null;
  forwardSignatureId: string | null;
  autoInsertSignatureNew: boolean;
  autoInsertSignatureReply: boolean;
  autoInsertSignatureForward: boolean;
  readingPaneLayout: ReadingPaneLayout;
  messagesPerPage: number;
  compactMode: boolean;
  showSnippets: boolean;
  updatedAt: string;
}

export interface PublicNotificationPreferences {
  mailboxConnected: boolean;
  mailboxFailed: boolean;
  securityAlerts: boolean;
  profileUpdates: boolean;
  accountChanges: boolean;
  subscriptionChanges: boolean;
  adminAnnouncements: boolean;
  includeSensitivePreview: boolean;
  updatedAt: string;
}

export interface SocialLinkItem {
  label: string;
  url: string;
}

export interface PublicEmailSignature {
  id: string;
  name: string;
  emailAccountId: string | null;
  isDefault: boolean;
  isDefaultReply: boolean;
  isDefaultForward: boolean;
  htmlContent: string;
  fullName: string;
  jobTitle: string;
  company: string;
  phone: string;
  website: string;
  socialLinks: SocialLinkItem[];
  logoUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicContactGroup {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface PublicContact {
  id: string;
  groupId: string | null;
  groupName: string | null;
  firstName: string;
  lastName: string;
  emailAddress: string;
  phoneNumber: string;
  company: string;
  jobTitle: string;
  notes: string;
  isFavorite: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ContactImportPreviewRow {
  rowNumber: number;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  jobTitle: string;
  notes: string;
  groupName: string;
  isFavorite: boolean;
  valid: boolean;
  duplicateReason: "existing" | "in_file" | null;
  errors: string[];
}

export interface PublicTwoFactorStatus {
  enabled: boolean;
  verifiedAt: string | null;
  lastUsedAt: string | null;
  remainingRecoveryCodes: number;
}

export interface PublicWorkspaceMember {
  userId: string;
  email: string;
  fullName: string;
  role: TenantRole;
  status: UserStatus;
  profileAvatarUrl: string | null;
  joinedAt: string;
  assignedMailboxes: PublicMailboxAssignment[];
}

export interface PublicWorkspaceInvitation {
  id: string;
  email: string;
  role: Exclude<TenantRole, "owner">;
  status: InvitationStatus;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
  assignedMailboxes: Array<{
    emailAccountId: string;
    canView: boolean;
    canRead: boolean;
    canSend: boolean;
    canManageFolders: boolean;
  }>;
}

export interface PublicMailboxAssignment {
  id: string;
  emailAccountId: string;
  emailAddress?: string;
  userId: string;
  userEmail?: string;
  userFullName?: string;
  canView: boolean;
  canRead: boolean;
  canSend: boolean;
  canManageFolders: boolean;
  updatedAt: string;
}

export interface PlanCatalogEntry {
  planType: string;
  name: string;
  description?: string | null;
  priceMonthlyNgn: number | null;
  priceLabel: string;
  maxMailboxes: number | null;
  maxUsers: number | null;
  features: string[];
  highlights: string[];
  sortOrder?: number;
  source?: "mailcore" | "catalog";
}
