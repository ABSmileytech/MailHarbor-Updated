import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  pgEnum,
} from "drizzle-orm/pg-core";

// ============================================================================
// ENUMS
// ============================================================================

export const accountTypeEnum = pgEnum("account_type", ["individual", "business"]);
export const userStatusEnum = pgEnum("user_status", [
  "pending_verification",
  "active",
  "suspended",
  "deactivated",
]);
export const tenantStatusEnum = pgEnum("tenant_status", [
  "active",
  "suspended",
  "grace_period",
  "deactivated",
]);
export const tenantRoleEnum = pgEnum("tenant_role", ["owner", "admin", "member"]);
export const themePreferenceEnum = pgEnum("theme_preference", [
  "light",
  "dark",
  "system",
]);
export const invitationStatusEnum = pgEnum("invitation_status", [
  "pending",
  "accepted",
  "revoked",
  "expired",
]);
export const encryptionMethodEnum = pgEnum("encryption_method", [
  "ssl_tls",
  "starttls",
  "none",
]);
export const folderRoleEnum = pgEnum("folder_role", [
  "inbox",
  "sent",
  "drafts",
  "trash",
  "spam",
  "archive",
  "custom",
]);
export const mailboxStatusEnum = pgEnum("mailbox_status", [
  "connected",
  "error",
  "disconnected",
]);
export const integrationStatusEnum = pgEnum("integration_status", [
  "processed",
  "rejected",
  "failed",
]);

// ============================================================================
// TENANTS
// ============================================================================

export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    externalTenantId: text("external_tenant_id"),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    accountType: accountTypeEnum("account_type").notNull().default("individual"),
    status: tenantStatusEnum("status").notNull().default("active"),
    suspensionReason: text("suspension_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("tenants_slug_uidx").on(table.slug),
    uniqueIndex("tenants_external_id_uidx").on(table.externalTenantId),
    index("tenants_status_idx").on(table.status),
  ]
);

// ============================================================================
// USERS
// ============================================================================

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    fullName: text("full_name").notNull(),
    passwordHash: text("password_hash").notNull(),
    status: userStatusEnum("status").notNull().default("pending_verification"),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    failedLoginAttempts: integer("failed_login_attempts").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("users_email_uidx").on(table.email),
    index("users_status_idx").on(table.status),
  ]
);

// ============================================================================
// TENANT MEMBERSHIPS
// ============================================================================

export const tenantMemberships = pgTable(
  "tenant_memberships",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: tenantRoleEnum("role").notNull().default("owner"),
    isPrimary: boolean("is_primary").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("tenant_memberships_tenant_user_uidx").on(table.tenantId, table.userId),
    index("tenant_memberships_user_idx").on(table.userId),
    index("tenant_memberships_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// USER SESSIONS
// ============================================================================

export const userSessions = pgTable(
  "user_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    sessionScope: text("session_scope").notNull().default("user"), // "user" | "mailbox"
    scopedEmailAccountId: uuid("scoped_email_account_id"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("user_sessions_token_hash_uidx").on(table.tokenHash),
    index("user_sessions_user_idx").on(table.userId),
    index("user_sessions_tenant_idx").on(table.tenantId),
    index("user_sessions_expires_idx").on(table.expiresAt),
  ]
);

// ============================================================================
// AUTH TOKENS (Email Verification & Password Reset)
// ============================================================================

export const authTokens = pgTable(
  "auth_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    purpose: text("purpose").notNull(), // "email_verification" | "password_reset"
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("auth_tokens_hash_uidx").on(table.tokenHash),
    index("auth_tokens_user_purpose_idx").on(table.userId, table.purpose),
  ]
);

// ============================================================================
// EMAIL ACCOUNTS (Connected Mailboxes)
// ============================================================================

export const emailAccounts = pgTable(
  "email_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emailAddress: text("email_address").notNull(),
    displayName: text("display_name").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    providerLabel: text("provider_label"),
    imapHost: text("imap_host").notNull(),
    imapPort: integer("imap_port").notNull().default(993),
    imapEncryption: encryptionMethodEnum("imap_encryption").notNull().default("ssl_tls"),
    imapUsername: text("imap_username").notNull(),
    smtpHost: text("smtp_host").notNull(),
    smtpPort: integer("smtp_port").notNull().default(465),
    smtpEncryption: encryptionMethodEnum("smtp_encryption").notNull().default("ssl_tls"),
    smtpUsername: text("smtp_username").notNull(),
    status: mailboxStatusEnum("status").notNull().default("connected"),
    webmailLoginEnabled: boolean("webmail_login_enabled").notNull().default(false),
    webmailPasswordHash: text("webmail_password_hash"),
    avatarDataUrl: text("avatar_data_url"),
    avatarMimeType: text("avatar_mime_type"),
    includeAvatarSignature: boolean("include_avatar_signature").notNull().default(true),
    lastError: text("last_error"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("email_accounts_tenant_email_uidx").on(table.tenantId, table.emailAddress),
    index("email_accounts_tenant_idx").on(table.tenantId),
    index("email_accounts_owner_idx").on(table.ownerUserId),
  ]
);

// ============================================================================
// ENCRYPTED MAILBOX CREDENTIALS (Isolated Table)
// ============================================================================

export const mailboxCredentials = pgTable(
  "mailbox_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    emailAccountId: uuid("email_account_id")
      .notNull()
      .references(() => emailAccounts.id, { onDelete: "cascade" }),
    imapCiphertext: text("imap_ciphertext").notNull(),
    imapIv: text("imap_iv").notNull(),
    imapAuthTag: text("imap_auth_tag").notNull(),
    smtpCiphertext: text("smtp_ciphertext").notNull(),
    smtpIv: text("smtp_iv").notNull(),
    smtpAuthTag: text("smtp_auth_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("mailbox_credentials_account_uidx").on(table.emailAccountId),
    index("mailbox_credentials_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// EMAIL FOLDER METADATA (No full email bodies stored in Postgres)
// ============================================================================

export const emailFolders = pgTable(
  "email_folders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    emailAccountId: uuid("email_account_id")
      .notNull()
      .references(() => emailAccounts.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    name: text("name").notNull(),
    role: folderRoleEnum("role").notNull().default("custom"),
    delimiter: text("delimiter").default("/"),
    totalCount: integer("total_count").notNull().default(0),
    unseenCount: integer("unseen_count").notNull().default(0),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("email_folders_account_path_uidx").on(table.emailAccountId, table.path),
    index("email_folders_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// DRAFT METADATA
// ============================================================================

export const drafts = pgTable(
  "drafts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emailAccountId: uuid("email_account_id")
      .notNull()
      .references(() => emailAccounts.id, { onDelete: "cascade" }),
    toAddresses: jsonb("to_addresses").$type<string[]>().notNull().default([]),
    ccAddresses: jsonb("cc_addresses").$type<string[]>().notNull().default([]),
    bccAddresses: jsonb("bcc_addresses").$type<string[]>().notNull().default([]),
    subject: text("subject").notNull().default(""),
    bodyHtml: text("body_html").notNull().default(""),
    bodyText: text("body_text").notNull().default(""),
    inReplyTo: text("in_reply_to"),
    referencesHeader: text("references_header"),
    remoteDraftUid: text("remote_draft_uid"),
    attachmentNames: jsonb("attachment_names").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("drafts_tenant_idx").on(table.tenantId),
    index("drafts_account_idx").on(table.emailAccountId),
    index("drafts_user_idx").on(table.userId),
  ]
);

// ============================================================================
// SUBSCRIPTION ENTITLEMENT CACHE
// ============================================================================

export const subscriptionEntitlements = pgTable(
  "subscription_entitlements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    planType: text("plan_type").notNull().default("free"),
    maxUsers: integer("max_users").notNull().default(1),
    maxMailboxes: integer("max_mailboxes").notNull().default(4),
    maxAttachmentSizeMb: integer("max_attachment_size_mb").notNull().default(15),
    features: jsonb("features").$type<string[]>().notNull().default([
      "imap_smtp",
      "folders",
      "compose",
      "reply_forward",
      "attachments",
      "search",
      "multi_mailbox",
    ]),
    licenseStatus: text("license_status").notNull().default("active"),
    sourceVersion: integer("source_version").notNull().default(1),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    gracePeriodEndsAt: timestamp("grace_period_ends_at", { withTimezone: true }),
    externalTenantId: text("external_tenant_id"),
    licenceId: text("licence_id"),
    licenceKey: text("licence_key"),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    renewedAt: timestamp("renewed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revocationReason: text("revocation_reason"),
    lastSyncStatus: text("last_sync_status").notNull().default("never"),
    lastSyncError: text("last_sync_error"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastEventId: text("last_event_id"),
    lastEventType: text("last_event_type"),
    authoritativeSource: text("authoritative_source").notNull().default("local_default"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("subscription_entitlements_tenant_uidx").on(table.tenantId),
    uniqueIndex("subscription_entitlements_licence_key_uidx").on(table.licenceKey),
    index("subscription_entitlements_plan_idx").on(table.planType),
    index("subscription_entitlements_external_tenant_idx").on(table.externalTenantId),
  ]
);

// ============================================================================
// AUTHORITATIVE TENANT LICENCES (1 licence activates at most 1 tenant)
// ============================================================================

export const tenantLicences = pgTable(
  "tenant_licences",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    licenceKey: text("licence_key").notNull(),
    licenceId: text("licence_id"),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    externalTenantId: text("external_tenant_id"),
    status: text("status").notNull().default("active"),
    planType: text("plan_type").notNull().default("free"),
    maxUsers: integer("max_users").notNull().default(1),
    maxMailboxes: integer("max_mailboxes").notNull().default(4),
    maxPrimaryMailboxes: integer("max_primary_mailboxes"),
    maxConnectedAccounts: integer("max_connected_accounts"),
    maxAttachmentSizeMb: integer("max_attachment_size_mb").notNull().default(15),
    features: jsonb("features").$type<string[]>().notNull().default([]),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    renewedAt: timestamp("renewed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revocationReason: text("revocation_reason"),
    sourceVersion: integer("source_version").notNull().default(1),
    signature: text("signature"),
    lastEventId: text("last_event_id"),
    lastEventType: text("last_event_type"),
    lastSyncStatus: text("last_sync_status").notNull().default("synced"),
    lastSyncError: text("last_sync_error"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("tenant_licences_licence_key_uidx").on(table.licenceKey),
    uniqueIndex("tenant_licences_licence_id_uidx").on(table.licenceId),
    uniqueIndex("tenant_licences_tenant_uidx").on(table.tenantId),
    index("tenant_licences_external_tenant_idx").on(table.externalTenantId),
    index("tenant_licences_status_idx").on(table.status),
  ]
);

// ============================================================================
// NOTIFICATIONS
// ============================================================================

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    category: text("category").notNull().default("system"), // "mailbox" | "security" | "subscription" | "system"
    title: text("title").notNull(),
    message: text("message").notNull(),
    isRead: boolean("is_read").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("notifications_tenant_idx").on(table.tenantId),
    index("notifications_user_read_idx").on(table.userId, table.isRead),
  ]
);

// ============================================================================
// AUDIT LOGS (Redacted metadata only — never passwords/tokens/email bodies)
// ============================================================================

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorType: text("actor_type").notNull().default("user"), // "user" | "platform_admin" | "system"
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    outcome: text("outcome").notNull().default("success"), // "success" | "denied" | "failure"
    ipAddress: text("ip_address"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("audit_logs_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("audit_logs_action_idx").on(table.action),
  ]
);

// ============================================================================
// ADMINISTRATIVE INTEGRATION EVENTS (Replay & Idempotency Tracking)
// ============================================================================

export const platformIntegrationEvents = pgTable(
  "platform_integration_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    jti: text("jti").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    eventId: text("event_id"),
    eventType: text("event_type"),
    tenantId: uuid("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
    endpoint: text("endpoint").notNull(),
    method: text("method").notNull(),
    issuer: text("issuer").notNull(),
    status: integrationStatusEnum("status").notNull().default("processed"),
    responseCode: integer("response_code").notNull(),
    responseBody: jsonb("response_body").$type<Record<string, unknown>>(),
    requestTimestamp: timestamp("request_timestamp", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("platform_events_jti_uidx").on(table.jti),
    uniqueIndex("platform_events_idempotency_uidx").on(table.idempotencyKey),
    uniqueIndex("platform_events_event_id_uidx").on(table.eventId),
    index("platform_events_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// STAGE 2: PROFILE IMAGES (Internal app profile pictures only — never emailed)
// ============================================================================

export const profileImages = pgTable(
  "profile_images",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    storageProvider: text("storage_provider").notNull().default("database"),
    storageKey: text("storage_key").notNull(),
    imageUrl: text("image_url"),
    imageDataUrl: text("image_data_url"),
    mimeType: text("mime_type").notNull().default("image/webp"),
    width: integer("width").notNull().default(256),
    height: integer("height").notNull().default(256),
    sizeBytes: integer("size_bytes").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("profile_images_tenant_idx").on(table.tenantId),
    index("profile_images_user_idx").on(table.userId),
  ]
);

// ============================================================================
// STAGE 2: USER PROFILES
// ============================================================================

export const userProfiles = pgTable(
  "user_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    firstName: text("first_name").notNull().default(""),
    lastName: text("last_name").notNull().default(""),
    displayName: text("display_name").notNull().default(""),
    contactEmail: text("contact_email").notNull().default(""),
    phoneNumber: text("phone_number").notNull().default(""),
    timezone: text("timezone").notNull().default("UTC"),
    preferredLanguage: text("preferred_language").notNull().default("en"),
    profileImageId: uuid("profile_image_id").references(() => profileImages.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("user_profiles_user_uidx").on(table.userId),
    index("user_profiles_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// STAGE 2: EMAIL SIGNATURES
// ============================================================================

export const emailSignatures = pgTable(
  "email_signatures",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emailAccountId: uuid("email_account_id").references(() => emailAccounts.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    isDefaultReply: boolean("is_default_reply").notNull().default(false),
    isDefaultForward: boolean("is_default_forward").notNull().default(false),
    htmlContent: text("html_content").notNull().default(""),
    textContent: text("text_content").notNull().default(""),
    fullName: text("full_name").notNull().default(""),
    jobTitle: text("job_title").notNull().default(""),
    company: text("company").notNull().default(""),
    phoneNumber: text("phone_number").notNull().default(""),
    website: text("website").notNull().default(""),
    socialLinks: jsonb("social_links")
      .$type<Array<{ platform: string; url: string }>>()
      .notNull()
      .default([]),
    logoUrl: text("logo_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("email_signatures_tenant_user_idx").on(table.tenantId, table.userId),
    index("email_signatures_account_idx").on(table.emailAccountId),
  ]
);

// ============================================================================
// STAGE 2: USER PREFERENCES
// ============================================================================

export const userPreferences = pgTable(
  "user_preferences",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    theme: themePreferenceEnum("theme").notNull().default("system"),
    preferredLanguage: text("preferred_language").notNull().default("en"),
    timezone: text("timezone").notNull().default("UTC"),
    dateFormat: text("date_format").notNull().default("MMM D, YYYY"),
    timeFormat: text("time_format").notNull().default("12h"),
    defaultMailboxId: uuid("default_mailbox_id").references(() => emailAccounts.id, {
      onDelete: "set null",
    }),
    defaultSignatureId: uuid("default_signature_id").references(
      () => emailSignatures.id,
      { onDelete: "set null" }
    ),
    replySignatureId: uuid("reply_signature_id").references(
      () => emailSignatures.id,
      { onDelete: "set null" }
    ),
    forwardSignatureId: uuid("forward_signature_id").references(
      () => emailSignatures.id,
      { onDelete: "set null" }
    ),
    autoInsertSignatureNew: boolean("auto_insert_signature_new").notNull().default(true),
    autoInsertSignatureReply: boolean("auto_insert_signature_reply").notNull().default(true),
    autoInsertSignatureForward: boolean("auto_insert_signature_forward")
      .notNull()
      .default(false),
    readingPaneLayout: text("reading_pane_layout").notNull().default("split"),
    messagesPerPage: integer("messages_per_page").notNull().default(25),
    compactMode: boolean("compact_mode").notNull().default(false),
    showSnippets: boolean("show_snippets").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("user_preferences_user_uidx").on(table.userId),
    index("user_preferences_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// STAGE 2: NOTIFICATION PREFERENCES
// ============================================================================

export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    mailboxConnected: boolean("mailbox_connected").notNull().default(true),
    mailboxFailed: boolean("mailbox_failed").notNull().default(true),
    securityAlerts: boolean("security_alerts").notNull().default(true),
    profileUpdates: boolean("profile_updates").notNull().default(true),
    accountChanges: boolean("account_changes").notNull().default(true),
    subscriptionChanges: boolean("subscription_changes").notNull().default(true),
    adminAnnouncements: boolean("admin_announcements").notNull().default(true),
    includeSensitivePreview: boolean("include_sensitive_preview").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("notification_preferences_user_uidx").on(table.userId),
    index("notification_preferences_tenant_idx").on(table.tenantId),
  ]
);

// ============================================================================
// STAGE 2: CONTACT GROUPS & CONTACTS
// ============================================================================

export const contactGroups = pgTable(
  "contact_groups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("contact_groups_tenant_user_name_uidx").on(
      table.tenantId,
      table.userId,
      table.name
    ),
    index("contact_groups_tenant_user_idx").on(table.tenantId, table.userId),
  ]
);

export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    groupId: uuid("group_id").references(() => contactGroups.id, {
      onDelete: "set null",
    }),
    firstName: text("first_name").notNull().default(""),
    lastName: text("last_name").notNull().default(""),
    emailAddress: text("email_address").notNull(),
    phoneNumber: text("phone_number").notNull().default(""),
    company: text("company").notNull().default(""),
    jobTitle: text("job_title").notNull().default(""),
    notes: text("notes").notNull().default(""),
    isFavorite: boolean("is_favorite").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("contacts_tenant_user_email_uidx").on(
      table.tenantId,
      table.userId,
      table.emailAddress
    ),
    index("contacts_tenant_user_idx").on(table.tenantId, table.userId),
    index("contacts_favorite_idx").on(table.tenantId, table.userId, table.isFavorite),
    index("contacts_group_idx").on(table.groupId),
  ]
);

// ============================================================================
// STAGE 2: TWO-FACTOR AUTHENTICATION (AES-256-GCM encrypted TOTP secrets)
// ============================================================================

export const twoFactorAuth = pgTable(
  "two_factor_auth",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    secretCiphertext: text("secret_ciphertext").notNull(),
    secretIv: text("secret_iv").notNull(),
    secretAuthTag: text("secret_auth_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("two_factor_auth_user_uidx").on(table.userId),
    index("two_factor_auth_tenant_idx").on(table.tenantId),
  ]
);

export const recoveryCodes = pgTable(
  "recovery_codes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("recovery_codes_user_hash_uidx").on(table.userId, table.codeHash),
    index("recovery_codes_tenant_user_idx").on(table.tenantId, table.userId),
  ]
);

// ============================================================================
// STAGE 2: WORKSPACE INVITATIONS
// ============================================================================

export const workspaceInvitations = pgTable(
  "workspace_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    invitedByUserId: uuid("invited_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: tenantRoleEnum("role").notNull().default("member"),
    tokenHash: text("token_hash").notNull(),
    assignedMailboxes: jsonb("assigned_mailboxes")
      .$type<
        Array<{
          emailAccountId: string;
          canView: boolean;
          canRead: boolean;
          canSend: boolean;
          canManageFolders: boolean;
        }>
      >()
      .notNull()
      .default([]),
    status: invitationStatusEnum("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("workspace_invitations_token_uidx").on(table.tokenHash),
    index("workspace_invitations_tenant_status_idx").on(table.tenantId, table.status),
    index("workspace_invitations_tenant_email_idx").on(table.tenantId, table.email),
  ]
);

// ============================================================================
// STAGE 2: MAILBOX ASSIGNMENTS
// ============================================================================

export const mailboxAssignments = pgTable(
  "mailbox_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    emailAccountId: uuid("email_account_id")
      .notNull()
      .references(() => emailAccounts.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    assignedByUserId: uuid("assigned_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    canView: boolean("can_view").notNull().default(true),
    canRead: boolean("can_read").notNull().default(true),
    canSend: boolean("can_send").notNull().default(false),
    canManageFolders: boolean("can_manage_folders").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("mailbox_assignments_tenant_acc_user_uidx").on(
      table.tenantId,
      table.emailAccountId,
      table.userId
    ),
    index("mailbox_assignments_tenant_user_idx").on(table.tenantId, table.userId),
    index("mailbox_assignments_account_idx").on(table.emailAccountId),
  ]
);
