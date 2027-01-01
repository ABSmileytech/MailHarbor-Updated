import crypto from "node:crypto";

// Ephemeral fallback keys for development/preview when env vars are not yet configured.
// In production, always supply CREDENTIAL_ENCRYPTION_KEY and SESSION_SECRET via environment variables.
const ephemeralEncryptionKey = crypto.randomBytes(32);
const ephemeralSessionSecret = crypto.randomBytes(32).toString("hex");

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getCredentialEncryptionKey(): { key: Buffer; version: number } {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (raw) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) {
      return { key: decoded, version: 1 };
    }
    // Derive a 32-byte key deterministically if a passphrase-style string was supplied
    return {
      key: crypto.createHash("sha256").update(raw).digest(),
      version: 1,
    };
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY is required in production; ephemeral encryption is unsafe for persisted mailbox credentials.');
  }
  return { key: ephemeralEncryptionKey, version: 0 };
}

export function getSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET is required in production.');
  return ephemeralSessionSecret;
}

export const config = {
  port: parsePositiveInt(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV || "development",
  isProduction: process.env.NODE_ENV === "production",
  apiOnly: process.env.API_ONLY === "true",
  appUrl: process.env.APP_URL || "",
  allowedOrigins: (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean),
  sessionCookieName: "mh_session",
  sessionTtlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  verificationTokenTtlMs: 24 * 60 * 60 * 1000, // 24 hours
  verificationCodeTtlMs: 15 * 60 * 1000, // 15 minutes
  resetTokenTtlMs: 60 * 60 * 1000, // 1 hour
  invitationTtlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  twoFactorChallengeTtlMs: 5 * 60 * 1000, // 5 minutes
  platformMailer: {
    resendApiKey: () => process.env.RESEND_API_KEY?.trim() || "",
    smtpHost: () => process.env.SMTP_HOST?.trim() || "",
    smtpPort: () => parsePositiveInt(process.env.SMTP_PORT, 587),
    smtpSecure: () => process.env.SMTP_SECURE === "true",
    smtpEncryption: () => (process.env.SMTP_ENCRYPTION?.trim().toLowerCase() || ""),
    smtpUser: () => process.env.SMTP_USER?.trim() || "",
    smtpPass: () => (process.env.SMTP_PASS || "").replace(/^[\r\n]+|[\r\n]+$/g, ""),
    from: () =>
      process.env.EMAIL_FROM?.trim() ||
      process.env.SMTP_FROM?.trim() ||
      process.env.SMTP_USER?.trim() ||
      "",
  },
  cloudinary: {
    cloudName: () => process.env.CLOUDINARY_CLOUD_NAME?.trim() || "",
    apiKey: () => process.env.CLOUDINARY_API_KEY?.trim() || "",
    apiSecret: () => process.env.CLOUDINARY_API_SECRET?.trim() || "",
  },
  maxLoginAttempts: 5,
  loginLockoutMs: 15 * 60 * 1000, // 15 minutes
  maxAttachmentSizeMb: parsePositiveInt(
    process.env.MAX_ATTACHMENT_SIZE_MB,
    process.env.VERCEL === "1" ? 4 : 15
  ),
  maxTotalAttachmentsMb: parsePositiveInt(
    process.env.MAX_TOTAL_ATTACHMENTS_MB,
    process.env.VERCEL === "1" ? 4 : 25
  ),
  defaultFreePlan: {
    planType: "free",
    maxUsers: parsePositiveInt(process.env.DEFAULT_FREE_MAX_USERS, 1),
    maxMailboxes: parsePositiveInt(process.env.DEFAULT_FREE_MAX_MAILBOXES, 4),
    maxAttachmentSizeMb: parsePositiveInt(
      process.env.MAX_ATTACHMENT_SIZE_MB,
      process.env.VERCEL === "1" ? 4 : 15
    ),
    features: [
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
    ],
  },
  entitlementGracePeriodMs: 7 * 24 * 60 * 60 * 1000, // 7 days grace period during admin API outage
  platform: {
    issuer: process.env.PLATFORM_ADMIN_ISSUER || "mailharbor-super-admin",
    audience: process.env.PLATFORM_ADMIN_AUDIENCE || "mailharbor-client-api",
    issuers: () => {
      const raw = process.env.PLATFORM_ADMIN_ISSUER?.trim();
      if (raw) {
        return raw.split(",").map((v) => v.trim()).filter(Boolean);
      }
      return ["mailharbor-super-admin", "mailcore-super-admin"];
    },
    audiences: () => {
      const raw = process.env.PLATFORM_ADMIN_AUDIENCE?.trim();
      if (raw) {
        return raw.split(",").map((v) => v.trim()).filter(Boolean);
      }
      return ["mailharbor-client-api", "mailharbor-platform-api"];
    },
    clockSkewSeconds: parsePositiveInt(process.env.PLATFORM_CLOCK_SKEW_SECONDS, 300),
    publicKeyPem: () =>
      (process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM?.trim() || "").replace(
        /\\n/g,
        "\n"
      ),
    apiKeyId: () => process.env.PLATFORM_API_KEY_ID?.trim() || "",
    apiSigningSecret: () => process.env.PLATFORM_API_SIGNING_SECRET?.trim() || "",
    entitlementSigningSecret: () =>
      process.env.ENTITLEMENT_SIGNING_SECRET?.trim() || "",
    clientApiBaseUrl: () =>
      (process.env.CLIENT_API_BASE_URL?.trim() || "").replace(/\/+$/, ""),
    clientApiKeyId: () => process.env.CLIENT_API_KEY_ID?.trim() || "",
    clientApiSigningSecret: () =>
      process.env.CLIENT_API_SIGNING_SECRET?.trim() || "",
    mailcoreApiBaseUrl: () =>
      (process.env.MAILCORE_API_BASE_URL?.trim() || "")
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim()
        .replace(/\/+$/, ""),
    outboundPrivateKeyPem: () =>
      (process.env.MAILHARBOR_PRIVATE_KEY_PEM?.trim() || "")
        .replace(/^(["'])(.*)\1$/s, "$2")
        .replace(/\\r\\n/g, "\n")
        .replace(/\\n/g, "\n")
        .replace(/\r\n/g, "\n")
        .trim(),
    outboundKeyId: () => process.env.MAILHARBOR_API_KEY_ID?.trim() || "",
    outboundIssuer: () =>
      process.env.MAILHARBOR_JWT_ISSUER?.trim() || "mailharbor-client-app",
    outboundAudience: () =>
      process.env.MAILHARBOR_JWT_AUDIENCE?.trim() || "mailcore-platform-api",
  },
  allowPrivateMailHosts: () => process.env.ALLOW_PRIVATE_MAIL_HOSTS === "true",
};
