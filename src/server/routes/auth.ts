import { Router } from "express";
import { z } from "zod";
import { config } from "../config.ts";
import { store } from "../db/store.ts";
import {
  decryptSecret,
  generateConfirmationCode,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from "../security/crypto.ts";
import { createRateLimiter } from "../security/rateLimit.ts";
import {
  clearSessionCookie,
  requireAuth,
  requireUserScope,
  setSessionCookie,
} from "../middleware/auth.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";
import { getTenantEntitlementAndUsage } from "../services/entitlement.ts";
import { sendVerificationCodeEmail } from "../services/platformMailer.ts";
import { normalizeRecoveryCode, verifyTotpCode } from "../services/totp.ts";
import type { PublicTenant, PublicUser, TenantRole } from "../../shared/types.ts";

export const authRouter = Router();

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 25,
  keyPrefix: "auth",
});

const registerSchema = z.object({
  fullName: z.string().trim().min(2, "Full name is required.").max(120),
  email: z.string().trim().email("Enter a valid email address.").max(200),
  password: z
    .string()
    .min(10, "Password must be at least 10 characters.")
    .max(128)
    .regex(/[A-Z]/, "Password must include at least one uppercase letter.")
    .regex(/[a-z]/, "Password must include at least one lowercase letter.")
    .regex(/[0-9]/, "Password must include at least one number."),
  accountType: z.enum(["individual", "business"]).default("individual"),
  workspaceName: z.string().trim().max(120).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email("Enter a valid email address."),
  password: z.string().min(1, "Password is required."),
  loginAs: z.enum(["auto", "user", "mailbox"]).optional().default("auto"),
  workspaceSlug: z.string().trim().max(80).optional(),
});

const verifyCodeLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  keyPrefix: "verify-code",
});

function hashVerificationCode(userId: string, code: string): string {
  return hashToken(`verify:${userId}:${code}`);
}

const verifyEmailSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Enter the 6-digit confirmation code.")
      .optional(),
    email: z.string().trim().email("Enter a valid email address.").optional(),
    token: z.string().trim().min(16, "Invalid token.").optional(),
  })
  .refine((v) => Boolean(v.code || v.token), {
    message: "Enter the 6-digit confirmation code.",
  });

const forgotSchema = z.object({
  email: z.string().trim().email("Enter a valid email address."),
});

const resetSchema = z.object({
  token: z.string().trim().min(16, "Invalid reset token."),
  password: z
    .string()
    .min(10, "Password must be at least 10 characters.")
    .max(128)
    .regex(/[A-Z]/, "Password must include at least one uppercase letter.")
    .regex(/[a-z]/, "Password must include at least one lowercase letter.")
    .regex(/[0-9]/, "Password must include at least one number."),
});

function toPublicUser(
  u: {
    id: string;
    email: string;
    fullName: string;
    status: PublicUser["status"];
    emailVerifiedAt: Date | null;
    lastLoginAt: Date | null;
    createdAt: Date;
  },
  extra?: {
    role?: TenantRole;
    twoFactorEnabled?: boolean;
    profileAvatarUrl?: string | null;
  }
): PublicUser {
  return {
    id: u.id,
    email: u.email,
    fullName: u.fullName,
    status: u.status,
    role: extra?.role,
    twoFactorEnabled: extra?.twoFactorEnabled,
    profileAvatarUrl: extra?.profileAvatarUrl ?? null,
    emailVerifiedAt: u.emailVerifiedAt ? u.emailVerifiedAt.toISOString() : null,
    lastLoginAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
    createdAt: u.createdAt.toISOString(),
  };
}

async function buildEnrichedPublicUser(
  user: Parameters<typeof toPublicUser>[0],
  tenantId: string,
  role: TenantRole
): Promise<PublicUser> {
  const [twoFactor, profile] = await Promise.all([
    store.findTwoFactorAuth(user.id),
    store.findUserProfile(tenantId, user.id),
  ]);
  return toPublicUser(user, {
    role,
    twoFactorEnabled: Boolean(twoFactor?.enabled),
    profileAvatarUrl: profile?.profileImageId
      ? `/api/profile/avatar?v=${encodeURIComponent(profile.profileImageId)}`
      : null,
  });
}

function toPublicTenant(t: {
  id: string;
  externalTenantId: string | null;
  name: string;
  slug: string;
  accountType: PublicTenant["accountType"];
  status: PublicTenant["status"];
  suspensionReason: string | null;
  createdAt: Date;
}): PublicTenant {
  return {
    id: t.id,
    externalTenantId: t.externalTenantId,
    name: t.name,
    slug: t.slug,
    accountType: t.accountType,
    status: t.status,
    suspensionReason: t.suspensionReason,
    createdAt: t.createdAt.toISOString(),
  };
}

function makeSlug(base: string): string {
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${clean || "workspace"}-${suffix}`;
}

authRouter.post("/register", authLimiter, async (req, res, next) => {
  try {
    const input = registerSchema.parse(req.body);
    const email = input.email.toLowerCase();

    const existing = await store.findUserByEmail(email);
    if (existing) {
      res.status(409).json({
        error: "An account with this email address already exists.",
        code: "EMAIL_EXISTS",
      });
      return;
    }

    const passwordHash = await hashPassword(input.password);
    const workspaceName =
      input.accountType === "business" && input.workspaceName?.trim()
        ? input.workspaceName.trim()
        : `${input.fullName}'s Workspace`;

    const tenant = await store.createTenant({
      name: workspaceName,
      slug: makeSlug(workspaceName),
      accountType: input.accountType,
      status: "active",
    });

    const user = await store.createUser({
      email,
      fullName: input.fullName,
      passwordHash,
      status: "pending_verification",
      emailVerifiedAt: null,
    });

    await store.createMembership({
      tenantId: tenant.id,
      userId: user.id,
      role: "owner",
      isPrimary: true,
    });

    // Provision default free-tier entitlement cache
    await store.getOrCreateEntitlement(tenant.id);

    // Create 6-digit email confirmation code (stored hashed and salted per user)
    const confirmationCode = generateConfirmationCode();
    await store.createAuthToken({
      userId: user.id,
      purpose: "email_verification",
      tokenHash: hashVerificationCode(user.id, confirmationCode),
      expiresAt: new Date(Date.now() + config.verificationCodeTtlMs),
    });

    const mailResult = await sendVerificationCodeEmail({
      to: email,
      fullName: input.fullName,
      code: confirmationCode,
    });

    await notifyTenant({
      tenantId: tenant.id,
      userId: user.id,
      category: "system",
      title: "Welcome to MailHarbor",
      message:
        "Verify your email address with your confirmation code and connect your first existing IMAP/SMTP mailbox to get started.",
    });

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.register",
      resourceType: "tenant",
      resourceId: tenant.id,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: {
        accountType: input.accountType,
        verificationEmailSent: mailResult.sent,
        verificationEmailProvider: mailResult.provider,
      },
    });

    // Create initial session so the user lands smoothly in their workspace
    const rawSessionToken = generateOpaqueToken(32);
    await store.createSession({
      tenantId: tenant.id,
      userId: user.id,
      tokenHash: hashToken(rawSessionToken),
      ipAddress: req.ip || null,
      userAgent: (req.headers["user-agent"] || "").slice(0, 200) || null,
      expiresAt: new Date(Date.now() + config.sessionTtlMs),
    });

    setSessionCookie(req, res, rawSessionToken);
    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);

    res.status(201).json({
      sessionToken: rawSessionToken,
      sessionScope: "user",
      scopedMailboxId: null,
      user: toPublicUser(user, { role: "owner", twoFactorEnabled: false, profileAvatarUrl: null }),
      tenant: toPublicTenant(tenant),
      entitlement,
      usage,
      verificationEmailSent: mailResult.sent,
      verificationEmailWarning:
        !mailResult.sent && mailResult.provider !== "none"
          ? mailResult.error
          : undefined,
      // Returned only in non-production environments so preview/tests work without outbound mail credentials
      verificationCodePreview: config.isProduction
        ? undefined
        : confirmationCode,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/verify-email", verifyCodeLimiter, async (req, res, next) => {
  try {
    const input = verifyEmailSchema.parse(req.body);
    let targetHash: string | null = null;

    if (input.code) {
      let targetUserId: string | null = null;
      if (input.email) {
        const userByEmail = await store.findUserByEmail(input.email.toLowerCase());
        targetUserId = userByEmail?.id ?? null;
      } else {
        // Optional session lookup when user verifies from inside their signed-in session
        const authHeader = req.headers.authorization;
        const bearerToken =
          authHeader && authHeader.toLowerCase().startsWith("bearer ")
            ? authHeader.slice(7).trim()
            : null;
        const cookieToken =
          (req.cookies?.[config.sessionCookieName] as string | undefined) || null;
        const rawSession = bearerToken || cookieToken;
        if (rawSession) {
          const activeSession = await store.findActiveSessionByTokenHash(
            hashToken(rawSession)
          );
          if (activeSession && activeSession.sessionScope !== "mailbox") {
            targetUserId = activeSession.userId;
          }
        }
      }

      if (!targetUserId) {
        res.status(400).json({
          error: "Confirmation code is invalid or has expired.",
          code: "INVALID_CODE",
        });
        return;
      }

      targetHash = hashVerificationCode(targetUserId, input.code);
    } else if (input.token) {
      targetHash = hashToken(input.token);
    }

    if (!targetHash) {
      res.status(400).json({
        error: "Confirmation code is invalid or has expired.",
        code: "INVALID_CODE",
      });
      return;
    }

    const consumed = await store.consumeAuthToken(
      targetHash,
      "email_verification"
    );
    if (!consumed) {
      res.status(400).json({
        error: "Confirmation code is invalid or has expired.",
        code: "INVALID_CODE",
      });
      return;
    }

    const updated = await store.updateUser(consumed.userId, {
      status: "active",
      emailVerifiedAt: new Date(),
    });
    if (!updated) {
      res.status(404).json({ error: "User not found.", code: "NOT_FOUND" });
      return;
    }

    const membership = await store.findPrimaryMembershipByUser(updated.id);
    await recordAudit({
      tenantId: membership?.tenantId || null,
      actorUserId: updated.id,
      actorType: "user",
      action: "auth.email_verified",
      resourceType: "user",
      resourceId: updated.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.json({
      ok: true,
      user: toPublicUser(updated),
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post(
  "/resend-verification",
  verifyCodeLimiter,
  requireAuth({ allowSuspended: true }),
  requireUserScope,
  async (req, res, next) => {
    try {
      const user = req.auth!.user;
      if (user.emailVerifiedAt) {
        res.json({ ok: true, alreadyVerified: true });
        return;
      }
      const confirmationCode = generateConfirmationCode();
      await store.createAuthToken({
        userId: user.id,
        purpose: "email_verification",
        tokenHash: hashVerificationCode(user.id, confirmationCode),
        expiresAt: new Date(Date.now() + config.verificationCodeTtlMs),
      });
      const mailResult = await sendVerificationCodeEmail({
        to: user.email,
        fullName: user.fullName,
        code: confirmationCode,
      });
      res.json({
        ok: true,
        verificationEmailSent: mailResult.sent,
        verificationEmailWarning:
          !mailResult.sent && mailResult.provider !== "none"
            ? mailResult.error
            : undefined,
        verificationCodePreview: config.isProduction
          ? undefined
          : confirmationCode,
      });
    } catch (err) {
      next(err);
    }
  }
);

authRouter.post("/login", authLimiter, async (req, res, next) => {
  try {
    const input = loginSchema.parse(req.body);
    const email = input.email.toLowerCase();

    const tryMailboxLogin = async (): Promise<boolean> => {
      let tenantFilterId: string | undefined;
      if (input.workspaceSlug?.trim()) {
        const targetTenant = await store.findTenantBySlug(input.workspaceSlug.trim());
        if (!targetTenant) {
          res.status(401).json({
            error: "Invalid workspace slug, email address, or password.",
            code: "INVALID_CREDENTIALS",
          });
          return true;
        }
        tenantFilterId = targetTenant.id;
      }

      const candidates = await store.findLoginEnabledMailboxesByEmail(
        email,
        tenantFilterId
      );

      if (candidates.length === 0) {
        return false;
      }

      if (candidates.length > 1 && !tenantFilterId) {
        res.status(409).json({
          error:
            "Multiple workspaces use this email address. Enter your workspace ID (slug) to sign in.",
          code: "WORKSPACE_SLUG_REQUIRED",
        });
        return true;
      }

      const mailbox = candidates[0];
      if (!mailbox.webmailPasswordHash) {
        return false;
      }

      const validMailboxPw = await verifyPassword(
        input.password,
        mailbox.webmailPasswordHash
      );
      if (!validMailboxPw) {
        await recordAudit({
          tenantId: mailbox.tenantId,
          actorType: "user",
          action: "auth.mailbox_login",
          resourceType: "email_account",
          resourceId: mailbox.id,
          outcome: "failure",
          ipAddress: req.ip || null,
        });
        res.status(401).json({
          error: "Invalid email address or password.",
          code: "INVALID_CREDENTIALS",
        });
        return true;
      }

      const tenant = await store.findTenantById(mailbox.tenantId);
      const owner = await store.findUserById(mailbox.ownerUserId);
      if (!tenant || !owner) {
        res.status(404).json({
          error: "Workspace or owner account not found.",
          code: "TENANT_NOT_FOUND",
        });
        return true;
      }

      if (tenant.status === "suspended" || tenant.status === "deactivated") {
        res.status(403).json({
          error: tenant.suspensionReason
            ? `This workspace is suspended: ${tenant.suspensionReason}`
            : "This workspace is currently suspended.",
          code: "TENANT_SUSPENDED",
        });
        return true;
      }

      const rawSessionToken = generateOpaqueToken(32);
      await store.createSession({
        tenantId: tenant.id,
        userId: owner.id,
        tokenHash: hashToken(rawSessionToken),
        sessionScope: "mailbox",
        scopedEmailAccountId: mailbox.id,
        ipAddress: req.ip || null,
        userAgent: (req.headers["user-agent"] || "").slice(0, 200) || null,
        expiresAt: new Date(Date.now() + config.sessionTtlMs),
      });

      setSessionCookie(req, res, rawSessionToken);

      await recordAudit({
        tenantId: tenant.id,
        actorType: "user",
        action: "auth.mailbox_login",
        resourceType: "email_account",
        resourceId: mailbox.id,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { emailAddress: mailbox.emailAddress },
      });

      const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
      res.json({
        sessionToken: rawSessionToken,
        sessionScope: "mailbox",
        scopedMailboxId: mailbox.id,
        user: {
          ...toPublicUser(owner),
          fullName: mailbox.displayName || mailbox.emailAddress,
          email: mailbox.emailAddress,
        },
        tenant: toPublicTenant(tenant),
        entitlement,
        usage,
      });
      return true;
    };

    if (input.loginAs === "mailbox") {
      const handled = await tryMailboxLogin();
      if (handled) return;
      res.status(401).json({
        error: "Invalid mailbox email address or password, or direct login is disabled for this account.",
        code: "INVALID_CREDENTIALS",
      });
      return;
    }

    const user = await store.findUserByEmail(email);

    if (!user) {
      if (input.loginAs === "auto") {
        const handled = await tryMailboxLogin();
        if (handled) return;
      }
      await recordAudit({
        actorType: "user",
        action: "auth.login",
        resourceType: "user",
        outcome: "failure",
        ipAddress: req.ip || null,
        metadata: { reason: "unknown_email" },
      });
      res.status(401).json({
        error: "Invalid email address or password.",
        code: "INVALID_CREDENTIALS",
      });
      return;
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      const mins = Math.ceil(
        (user.lockedUntil.getTime() - Date.now()) / 60_000
      );
      res.status(423).json({
        error: `Account temporarily locked due to repeated failed attempts. Try again in ${mins} minute(s).`,
        code: "ACCOUNT_LOCKED",
      });
      return;
    }

    if (user.status === "deactivated" || user.status === "suspended") {
      res.status(403).json({
        error: "This account has been deactivated or suspended.",
        code: "ACCOUNT_INACTIVE",
      });
      return;
    }

    const valid = await verifyPassword(input.password, user.passwordHash);
    if (!valid) {
      const attempts = user.failedLoginAttempts + 1;
      const shouldLock = attempts >= config.maxLoginAttempts;
      await store.updateUser(user.id, {
        failedLoginAttempts: shouldLock ? 0 : attempts,
        lockedUntil: shouldLock
          ? new Date(Date.now() + config.loginLockoutMs)
          : null,
      });

      const membership = await store.findPrimaryMembershipByUser(user.id);
      await recordAudit({
        tenantId: membership?.tenantId || null,
        actorUserId: user.id,
        actorType: "user",
        action: "auth.login",
        resourceType: "user",
        resourceId: user.id,
        outcome: "failure",
        ipAddress: req.ip || null,
        metadata: { attempts, locked: shouldLock },
      });

      res.status(shouldLock ? 423 : 401).json({
        error: shouldLock
          ? "Too many failed login attempts. Your account has been locked for 15 minutes."
          : "Invalid email address or password.",
        code: shouldLock ? "ACCOUNT_LOCKED" : "INVALID_CREDENTIALS",
      });
      return;
    }

    const membership = await store.findPrimaryMembershipByUser(user.id);
    if (!membership) {
      res.status(403).json({
        error: "No workspace is associated with this account.",
        code: "NO_WORKSPACE",
      });
      return;
    }

    const tenant = await store.findTenantById(membership.tenantId);
    if (!tenant) {
      res.status(404).json({
        error: "Workspace not found.",
        code: "TENANT_NOT_FOUND",
      });
      return;
    }

    if (tenant.status === "suspended" || tenant.status === "deactivated") {
      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "auth.login",
        resourceType: "tenant",
        resourceId: tenant.id,
        outcome: "denied",
        ipAddress: req.ip || null,
        metadata: { reason: "tenant_suspended" },
      });
      res.status(403).json({
        error: tenant.suspensionReason
          ? `This workspace is suspended: ${tenant.suspensionReason}`
          : "This workspace is currently suspended.",
        code: "TENANT_SUSPENDED",
      });
      return;
    }

    // If 2FA is enabled for this user, require a second-factor verification before creating a session
    const twoFactor = await store.findTwoFactorAuth(user.id);
    if (twoFactor?.enabled) {
      const challengeToken = generateOpaqueToken(32);
      await store.createAuthToken({
        userId: user.id,
        purpose: "two_factor_challenge",
        tokenHash: hashToken(challengeToken),
        expiresAt: new Date(Date.now() + config.twoFactorChallengeTtlMs),
      });

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "auth.login_2fa_required",
        resourceType: "user",
        resourceId: user.id,
        outcome: "success",
        ipAddress: req.ip || null,
      });

      res.json({
        requiresTwoFactor: true,
        challengeToken,
      });
      return;
    }

    const updatedUser = await store.updateUser(user.id, {
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date(),
    });

    const rawSessionToken = generateOpaqueToken(32);
    await store.createSession({
      tenantId: tenant.id,
      userId: user.id,
      tokenHash: hashToken(rawSessionToken),
      ipAddress: req.ip || null,
      userAgent: (req.headers["user-agent"] || "").slice(0, 200) || null,
      expiresAt: new Date(Date.now() + config.sessionTtlMs),
    });

    setSessionCookie(req, res, rawSessionToken);

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.login",
      resourceType: "session",
      outcome: "success",
      ipAddress: req.ip || null,
    });

    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    const publicUser = await buildEnrichedPublicUser(
      updatedUser ?? user,
      tenant.id,
      membership.role
    );

    res.json({
      sessionToken: rawSessionToken,
      sessionScope: "user",
      scopedMailboxId: null,
      user: publicUser,
      tenant: toPublicTenant(tenant),
      entitlement,
      usage,
    });
  } catch (err) {
    next(err);
  }
});

const loginTwoFactorSchema = z.object({
  challengeToken: z.string().trim().min(16),
  code: z.string().trim().min(6).max(32),
});

authRouter.post("/login/2fa", authLimiter, async (req, res, next) => {
  try {
    const input = loginTwoFactorSchema.parse(req.body);
    const consumed = await store.consumeAuthToken(
      hashToken(input.challengeToken),
      "two_factor_challenge"
    );
    if (!consumed) {
      res.status(401).json({
        error: "Two-factor challenge expired or invalid. Please sign in again.",
        code: "INVALID_CHALLENGE",
      });
      return;
    }

    const user = await store.findUserById(consumed.userId);
    const membership = user ? await store.findPrimaryMembershipByUser(user.id) : null;
    const tenant = membership ? await store.findTenantById(membership.tenantId) : null;
    if (!user || !membership || !tenant) {
      res.status(401).json({
        error: "Account not available.",
        code: "INVALID_SESSION",
      });
      return;
    }

    const twoFactor = await store.findTwoFactorAuth(user.id);
    if (!twoFactor?.enabled) {
      res.status(400).json({
        error: "Two-factor authentication is not active on this account.",
        code: "TOTP_NOT_ENABLED",
      });
      return;
    }

    const secret = decryptSecret({
      ciphertext: twoFactor.secretCiphertext,
      iv: twoFactor.secretIv,
      authTag: twoFactor.secretAuthTag,
      keyVersion: twoFactor.keyVersion,
    });

    let verified = verifyTotpCode(secret, input.code);
    let usedRecoveryCode = false;
    if (!verified) {
      verified = await store.consumeRecoveryCode(
        user.id,
        hashToken(normalizeRecoveryCode(input.code))
      );
      usedRecoveryCode = verified;
    }

    if (!verified) {
      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "auth.login_2fa",
        resourceType: "user",
        resourceId: user.id,
        outcome: "failure",
        ipAddress: req.ip || null,
      });
      res.status(401).json({
        error: "Invalid verification or recovery code.",
        code: "INVALID_TOTP_CODE",
      });
      return;
    }

    await store.updateTwoFactorLastUsed(user.id);
    const updatedUser = await store.updateUser(user.id, {
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date(),
    });

    const rawSessionToken = generateOpaqueToken(32);
    await store.createSession({
      tenantId: tenant.id,
      userId: user.id,
      tokenHash: hashToken(rawSessionToken),
      ipAddress: req.ip || null,
      userAgent: (req.headers["user-agent"] || "").slice(0, 200) || null,
      expiresAt: new Date(Date.now() + config.sessionTtlMs),
    });

    setSessionCookie(req, res, rawSessionToken);

    if (usedRecoveryCode) {
      await notifyTenant({
        tenantId: tenant.id,
        userId: user.id,
        category: "security",
        title: "Recovery code used to sign in",
        message: "A single-use backup recovery code was used to access your account.",
      });
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.login_2fa",
      resourceType: "session",
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: { usedRecoveryCode },
    });

    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    const publicUser = await buildEnrichedPublicUser(
      updatedUser ?? user,
      tenant.id,
      membership.role
    );

    res.json({
      sessionToken: rawSessionToken,
      sessionScope: "user",
      scopedMailboxId: null,
      user: publicUser,
      tenant: toPublicTenant(tenant),
      entitlement,
      usage,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------- WORKSPACE INVITATION ACCEPTANCE ----------------
const inspectInviteSchema = z.object({
  token: z.string().trim().min(16),
});

const acceptInviteSchema = z.object({
  token: z.string().trim().min(16),
  fullName: z.string().trim().min(2, "Full name is required.").max(120),
  password: z
    .string()
    .min(10, "Password must be at least 10 characters.")
    .max(128)
    .regex(/[A-Z]/, "Password must include at least one uppercase letter.")
    .regex(/[a-z]/, "Password must include at least one lowercase letter.")
    .regex(/[0-9]/, "Password must include at least one number."),
});

authRouter.post("/invitations/inspect", authLimiter, async (req, res, next) => {
  try {
    const { token } = inspectInviteSchema.parse(req.body);
    const inv = await store.findInvitationByTokenHash(hashToken(token));
    if (!inv || inv.status !== "pending") {
      res.status(404).json({
        error: "This invitation link is invalid or has already been used.",
        code: "INVALID_INVITATION",
      });
      return;
    }
    if (inv.expiresAt.getTime() <= Date.now()) {
      await store.updateInvitationStatus(inv.tenantId, inv.id, "expired");
      res.status(410).json({
        error: "This invitation has expired. Ask your workspace administrator for a new invite.",
        code: "INVITATION_EXPIRED",
      });
      return;
    }
    const tenant = await store.findTenantById(inv.tenantId);
    res.json({
      invitation: {
        email: inv.email,
        role: inv.role,
        workspaceName: tenant?.name ?? "Workspace",
        expiresAt: inv.expiresAt.toISOString(),
        assignedMailboxCount: inv.assignedMailboxes.length,
      },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/invitations/accept", authLimiter, async (req, res, next) => {
  try {
    const input = acceptInviteSchema.parse(req.body);
    const inv = await store.findInvitationByTokenHash(hashToken(input.token));
    if (!inv || inv.status !== "pending") {
      res.status(404).json({
        error: "This invitation link is invalid or has already been used.",
        code: "INVALID_INVITATION",
      });
      return;
    }
    if (inv.expiresAt.getTime() <= Date.now()) {
      await store.updateInvitationStatus(inv.tenantId, inv.id, "expired");
      res.status(410).json({
        error: "This invitation has expired. Ask your workspace administrator for a new invite.",
        code: "INVITATION_EXPIRED",
      });
      return;
    }

    const tenant = await store.findTenantById(inv.tenantId);
    if (!tenant || tenant.status === "suspended" || tenant.status === "deactivated") {
      res.status(403).json({
        error: "This workspace is not currently accepting new members.",
        code: "TENANT_UNAVAILABLE",
      });
      return;
    }

    const existingUser = await store.findUserByEmail(inv.email);
    if (existingUser) {
      res.status(409).json({
        error: "An account with this invited email address already exists.",
        code: "EMAIL_EXISTS",
      });
      return;
    }

    const passwordHash = await hashPassword(input.password);
    const user = await store.createUser({
      email: inv.email,
      fullName: input.fullName,
      passwordHash,
      status: "active",
      emailVerifiedAt: new Date(),
    });

    await store.createMembership({
      tenantId: tenant.id,
      userId: user.id,
      role: inv.role,
      isPrimary: true,
    });

    for (const spec of inv.assignedMailboxes) {
      const account = await store.findEmailAccount(tenant.id, spec.emailAccountId);
      if (account) {
        await store.upsertMailboxAssignment({
          tenantId: tenant.id,
          emailAccountId: spec.emailAccountId,
          userId: user.id,
          assignedByUserId: inv.invitedByUserId,
          canView: spec.canView,
          canRead: spec.canRead,
          canSend: spec.canSend,
          canManageFolders: spec.canManageFolders,
        });
      }
    }

    await store.updateInvitationStatus(tenant.id, inv.id, "accepted", new Date());

    const rawSessionToken = generateOpaqueToken(32);
    await store.createSession({
      tenantId: tenant.id,
      userId: user.id,
      tokenHash: hashToken(rawSessionToken),
      ipAddress: req.ip || null,
      userAgent: (req.headers["user-agent"] || "").slice(0, 200) || null,
      expiresAt: new Date(Date.now() + config.sessionTtlMs),
    });

    setSessionCookie(req, res, rawSessionToken);

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "workspace.invitation_accepted",
      resourceType: "workspace_invitation",
      resourceId: inv.id,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: { role: inv.role, assignedCount: inv.assignedMailboxes.length },
    });

    await notifyTenant({
      tenantId: tenant.id,
      userId: inv.invitedByUserId,
      category: "account",
      title: "Team member joined",
      message: `${input.fullName} (${inv.email}) accepted their invitation to join ${tenant.name}.`,
    });

    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    res.status(201).json({
      sessionToken: rawSessionToken,
      sessionScope: "user",
      scopedMailboxId: null,
      user: toPublicUser(user, { role: inv.role, twoFactorEnabled: false, profileAvatarUrl: null }),
      tenant: toPublicTenant(tenant),
      entitlement,
      usage,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/logout", requireAuth({ allowSuspended: true }), async (req, res, next) => {
  try {
    const { tenant, user, session } = req.auth!;
    await store.revokeSession(tenant.id, user.id, session.id);
    clearSessionCookie(req, res);
    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.logout",
      resourceType: "session",
      resourceId: session.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/forgot-password", authLimiter, async (req, res, next) => {
  try {
    const { email } = forgotSchema.parse(req.body);
    const user = await store.findUserByEmail(email.toLowerCase());
    let resetTokenPreview: string | undefined;

    if (user && user.status !== "deactivated") {
      const rawToken = generateOpaqueToken(32);
      await store.createAuthToken({
        userId: user.id,
        purpose: "password_reset",
        tokenHash: hashToken(rawToken),
        expiresAt: new Date(Date.now() + config.resetTokenTtlMs),
      });
      if (!config.isProduction) {
        resetTokenPreview = rawToken;
      }
      const membership = await store.findPrimaryMembershipByUser(user.id);
      await recordAudit({
        tenantId: membership?.tenantId || null,
        actorUserId: user.id,
        actorType: "user",
        action: "auth.password_reset_requested",
        resourceType: "user",
        resourceId: user.id,
        outcome: "success",
        ipAddress: req.ip || null,
      });
    }

    // Always respond identically to prevent account enumeration
    res.json({
      ok: true,
      message:
        "If an account exists for that email address, password reset instructions have been issued.",
      resetTokenPreview,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/reset-password", authLimiter, async (req, res, next) => {
  try {
    const input = resetSchema.parse(req.body);
    const consumed = await store.consumeAuthToken(
      hashToken(input.token),
      "password_reset"
    );
    if (!consumed) {
      res.status(400).json({
        error: "Password reset token is invalid or has expired.",
        code: "INVALID_RESET_TOKEN",
      });
      return;
    }

    const passwordHash = await hashPassword(input.password);
    await store.updateUser(consumed.userId, {
      passwordHash,
      failedLoginAttempts: 0,
      lockedUntil: null,
    });

    // Invalidate all existing sessions after password reset
    await store.revokeAllUserSessions(consumed.userId);

    const membership = await store.findPrimaryMembershipByUser(consumed.userId);
    await recordAudit({
      tenantId: membership?.tenantId || null,
      actorUserId: consumed.userId,
      actorType: "user",
      action: "auth.password_reset_completed",
      resourceType: "user",
      resourceId: consumed.userId,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.json({
      ok: true,
      message: "Password updated successfully. Please sign in with your new password.",
    });
  } catch (err) {
    next(err);
  }
});

authRouter.get("/me", requireAuth({ allowSuspended: true }), async (req, res, next) => {
  try {
    const { user, tenant, role, sessionScope, scopedEmailAccountId } = req.auth!;
    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    if (sessionScope === "mailbox" && scopedEmailAccountId) {
      const mailbox = await store.findEmailAccount(tenant.id, scopedEmailAccountId);
      res.json({
        sessionScope: "mailbox",
        scopedMailboxId: scopedEmailAccountId,
        user: {
          ...toPublicUser(user, { role: "member" }),
          fullName: mailbox?.displayName || mailbox?.emailAddress || user.fullName,
          email: mailbox?.emailAddress || user.email,
        },
        tenant: toPublicTenant(tenant),
        entitlement,
        usage,
      });
      return;
    }
    const publicUser = await buildEnrichedPublicUser(user, tenant.id, role);
    res.json({
      sessionScope: "user",
      scopedMailboxId: null,
      user: publicUser,
      tenant: toPublicTenant(tenant),
      entitlement,
      usage,
    });
  } catch (err) {
    next(err);
  }
});

authRouter.get("/sessions", requireAuth(), requireUserScope, async (req, res, next) => {
  try {
    const { tenant, user, session } = req.auth!;
    const rows = await store.listUserSessions(tenant.id, user.id);
    res.json({
      sessions: rows.map((s) => ({
        id: s.id,
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
        lastActiveAt: s.lastActiveAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        createdAt: s.createdAt.toISOString(),
        isCurrent: s.id === session.id,
      })),
    });
  } catch (err) {
    next(err);
  }
});

authRouter.delete("/sessions/:sessionId", requireAuth(), requireUserScope, async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const revoked = await store.revokeSession(
      tenant.id,
      user.id,
      req.params.sessionId
    );
    if (!revoked) {
      res.status(404).json({ error: "Session not found.", code: "NOT_FOUND" });
      return;
    }
    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.session_revoked",
      resourceType: "session",
      resourceId: req.params.sessionId,
      outcome: "success",
      ipAddress: req.ip || null,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

authRouter.post("/account/deactivate", requireAuth(), requireUserScope, async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const twoFactor = await store.findTwoFactorAuth(user.id);
    if (twoFactor?.enabled) {
      const body = z
        .object({
          password: z.string().min(1),
          code: z.string().trim().min(6).max(32),
        })
        .safeParse(req.body);
      if (!body.success) {
        res.status(400).json({
          error: "Password and 2FA verification code are required to deactivate your account.",
          code: "STEP_UP_REQUIRED",
        });
        return;
      }
      const pwOk = await verifyPassword(body.data.password, user.passwordHash);
      if (!pwOk) {
        res.status(401).json({ error: "Current password is incorrect.", code: "INVALID_PASSWORD" });
        return;
      }
      const secret = decryptSecret({
        ciphertext: twoFactor.secretCiphertext,
        iv: twoFactor.secretIv,
        authTag: twoFactor.secretAuthTag,
        keyVersion: twoFactor.keyVersion,
      });
      let codeOk = verifyTotpCode(secret, body.data.code);
      if (!codeOk) {
        codeOk = await store.consumeRecoveryCode(
          user.id,
          hashToken(normalizeRecoveryCode(body.data.code))
        );
      }
      if (!codeOk) {
        res.status(401).json({ error: "Invalid 2FA verification code.", code: "INVALID_TOTP_CODE" });
        return;
      }
    }

    await store.updateUser(user.id, { status: "deactivated" });
    await store.revokeAllUserSessions(user.id);
    clearSessionCookie(req, res);
    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "account.deactivated",
      resourceType: "user",
      resourceId: user.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
