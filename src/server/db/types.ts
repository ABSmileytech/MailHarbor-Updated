import type {
  AccountType,
  EncryptionMethod,
  FolderRole,
  MailboxStatus,
  TenantRole,
  TenantStatus,
  UserStatus,
} from "../../shared/types.ts";

export interface TenantRecord {
  id: string;
  externalTenantId: string | null;
  name: string;
  slug: string;
  accountType: AccountType;
  status: TenantStatus;
  suspensionReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserRecord {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string;
  status: UserStatus;
  emailVerifiedAt: Date | null;
  failedLoginAttempts: number;
  lockedUntil: Date | null;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TenantMembershipRecord {
  id: string;
  tenantId: string;
  userId: string;
  role: TenantRole;
  isPrimary: boolean;
  createdAt: Date;
}

export interface UserSessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  tokenHash: string;
  sessionScope: "user" | "mailbox";
  scopedEmailAccountId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  lastActiveAt: Date;
  createdAt: Date;
}

export interface AuthTokenRecord {
  id: string;
  userId: string;
  purpose: "email_verification" | "password_reset" | "two_factor_challenge";
  tokenHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
}

export interface EmailAccountRecord {
  id: string;
  tenantId: string;
  ownerUserId: string;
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
  webmailPasswordHash: string | null;
  avatarDataUrl: string | null;
  avatarMimeType: string | null;
  includeAvatarSignature: boolean;
  lastError: string | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MailboxCredentialRecord {
  id: string;
  tenantId: string;
  emailAccountId: string;
  imapCiphertext: string;
  imapIv: string;
  imapAuthTag: string;
  smtpCiphertext: string;
  smtpIv: string;
  smtpAuthTag: string;
  keyVersion: number;
  updatedAt: Date;
}

export interface EmailFolderRecord {
  id: string;
  tenantId: string;
  emailAccountId: string;
  path: string;
  name: string;
  role: FolderRole;
  delimiter: string;
  totalCount: number;
  unseenCount: number;
  lastSyncedAt: Date;
}

export interface DraftRecord {
  id: string;
  tenantId: string;
  userId: string;
  emailAccountId: string;
  toAddresses: string[];
  ccAddresses: string[];
  bccAddresses: string[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  inReplyTo: string | null;
  referencesHeader: string | null;
  remoteDraftUid: string | null;
  attachmentNames: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface SubscriptionEntitlementRecord {
  id: string;
  tenantId: string;
  planType: string;
  maxUsers: number;
  maxMailboxes: number;
  maxAttachmentSizeMb: number;
  features: string[];
  licenseStatus: string;
  sourceVersion: number;
  verifiedAt: Date;
  expiresAt: Date | null;
  gracePeriodEndsAt: Date | null;
  externalTenantId: string | null;
  licenceId: string | null;
  licenceKey: string | null;
  startsAt: Date | null;
  renewedAt: Date | null;
  revokedAt: Date | null;
  revocationReason: string | null;
  lastSyncStatus: string;
  lastSyncError: string | null;
  lastSyncedAt: Date | null;
  lastEventId: string | null;
  lastEventType: string | null;
  authoritativeSource: string;
  updatedAt: Date;
}

export interface TenantLicenceRecord {
  id: string;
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
  startsAt: Date | null;
  expiresAt: Date | null;
  renewedAt: Date | null;
  revokedAt: Date | null;
  revocationReason: string | null;
  sourceVersion: number;
  signature: string | null;
  lastEventId: string | null;
  lastEventType: string | null;
  lastSyncStatus: string;
  lastSyncError: string | null;
  lastSyncedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface NotificationRecord {
  id: string;
  tenantId: string;
  userId: string | null;
  category: string;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: Date;
}

export interface AuditLogRecord {
  id: string;
  tenantId: string | null;
  actorUserId: string | null;
  actorType: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  outcome: string;
  ipAddress: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

export interface PlatformEventRecord {
  id: string;
  jti: string;
  idempotencyKey: string;
  eventId: string | null;
  eventType: string | null;
  tenantId: string | null;
  endpoint: string;
  method: string;
  issuer: string;
  status: "processed" | "rejected" | "failed";
  responseCode: number;
  responseBody: Record<string, unknown> | null;
  requestTimestamp: Date;
  createdAt: Date;
}

// ---------------- STAGE 2 RECORD TYPES ----------------

export interface ProfileImageRecord {
  id: string;
  tenantId: string;
  userId: string;
  storageProvider: "database" | "cloudinary";
  storageKey: string;
  imageUrl: string | null;
  imageDataUrl: string | null;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserProfileRecord {
  id: string;
  tenantId: string;
  userId: string;
  firstName: string;
  lastName: string;
  displayName: string;
  contactEmail: string;
  phoneNumber: string;
  timezone: string;
  preferredLanguage: string;
  profileImageId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EmailSignatureRecord {
  id: string;
  tenantId: string;
  userId: string;
  emailAccountId: string | null;
  name: string;
  isDefault: boolean;
  isDefaultReply: boolean;
  isDefaultForward: boolean;
  htmlContent: string;
  textContent: string;
  fullName: string;
  jobTitle: string;
  company: string;
  phoneNumber: string;
  website: string;
  socialLinks: Array<{ platform: string; url: string }>;
  logoUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserPreferencesRecord {
  id: string;
  tenantId: string;
  userId: string;
  theme: "light" | "dark" | "system";
  preferredLanguage: string;
  timezone: string;
  dateFormat: string;
  timeFormat: string;
  defaultMailboxId: string | null;
  defaultSignatureId: string | null;
  replySignatureId: string | null;
  forwardSignatureId: string | null;
  autoInsertSignatureNew: boolean;
  autoInsertSignatureReply: boolean;
  autoInsertSignatureForward: boolean;
  readingPaneLayout: string;
  messagesPerPage: number;
  compactMode: boolean;
  showSnippets: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface NotificationPreferencesRecord {
  id: string;
  tenantId: string;
  userId: string;
  mailboxConnected: boolean;
  mailboxFailed: boolean;
  securityAlerts: boolean;
  profileUpdates: boolean;
  accountChanges: boolean;
  subscriptionChanges: boolean;
  adminAnnouncements: boolean;
  includeSensitivePreview: boolean;
  updatedAt: Date;
}

export interface ContactGroupRecord {
  id: string;
  tenantId: string;
  userId: string;
  name: string;
  description: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContactRecord {
  id: string;
  tenantId: string;
  userId: string;
  groupId: string | null;
  firstName: string;
  lastName: string;
  emailAddress: string;
  phoneNumber: string;
  company: string;
  jobTitle: string;
  notes: string;
  isFavorite: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TwoFactorAuthRecord {
  id: string;
  tenantId: string;
  userId: string;
  enabled: boolean;
  secretCiphertext: string;
  secretIv: string;
  secretAuthTag: string;
  keyVersion: number;
  verifiedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecoveryCodeRecord {
  id: string;
  tenantId: string;
  userId: string;
  codeHash: string;
  usedAt: Date | null;
  createdAt: Date;
}

export interface WorkspaceInvitationAssignmentSpec {
  emailAccountId: string;
  canView: boolean;
  canRead: boolean;
  canSend: boolean;
  canManageFolders: boolean;
}

export interface WorkspaceInvitationRecord {
  id: string;
  tenantId: string;
  invitedByUserId: string;
  email: string;
  role: "admin" | "member";
  tokenHash: string;
  assignedMailboxes: WorkspaceInvitationAssignmentSpec[];
  status: "pending" | "accepted" | "revoked" | "expired";
  expiresAt: Date;
  acceptedAt: Date | null;
  createdAt: Date;
}

export interface MailboxAssignmentRecord {
  id: string;
  tenantId: string;
  emailAccountId: string;
  userId: string;
  assignedByUserId: string | null;
  canView: boolean;
  canRead: boolean;
  canSend: boolean;
  canManageFolders: boolean;
  createdAt: Date;
  updatedAt: Date;
}
