import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { store } from "../db/store.ts";
import {
  getMailboxPermissions,
  requireAuth,
  requireMailboxPermission,
  requireWorkspaceAdmin,
} from "../middleware/auth.ts";
import { encryptSecret, hashPassword } from "../security/crypto.ts";
import { createRateLimiter } from "../security/rateLimit.ts";
import { validateMailServerHost } from "../security/ssrf.ts";
import { discoverEmailSettings } from "../services/discovery.ts";
import {
  evictAccountImapConnection,
  syncAccountFolders,
  testImapConnection,
} from "../services/imapService.ts";
import { testSmtpConnection } from "../services/smtpService.ts";
import {
  assertCanConnectMailbox,
  getTenantEntitlementAndUsage,
} from "../services/entitlement.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";
import type { MailboxPermissions, PublicEmailAccount } from "../../shared/types.ts";

export const mailboxesRouter = Router();

mailboxesRouter.use(requireAuth());

const testLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: "mail-test",
  keyExtractor: (req) => req.auth?.tenant.id || req.ip || "anon",
});

const encryptionSchema = z.enum(["ssl_tls", "starttls", "none"]);

const discoverSchema = z.object({
  emailAddress: z.string().trim().email("Enter a valid email address."),
});

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
});

function detectValidImageMime(buffer: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
  if (buffer.length < 12) return null;
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

const connectionConfigSchema = z.object({
  emailAddress: z.string().trim().email("Enter a valid email address."),
  displayName: z.string().trim().max(120).optional(),
  providerLabel: z.string().trim().max(120).optional(),
  imapHost: z.string().trim().min(1, "IMAP hostname is required.").max(253),
  imapPort: z.coerce.number().int().min(1).max(65535).default(993),
  imapEncryption: encryptionSchema.default("ssl_tls"),
  imapUsername: z.string().trim().min(1, "IMAP username is required.").max(200),
  imapPassword: z.string().min(1, "IMAP password is required.").max(512),
  smtpHost: z.string().trim().min(1, "SMTP hostname is required.").max(253),
  smtpPort: z.coerce.number().int().min(1).max(65535).default(465),
  smtpEncryption: encryptionSchema.default("ssl_tls"),
  smtpUsername: z.string().trim().min(1, "SMTP username is required.").max(200),
  smtpPassword: z.string().min(1, "SMTP password is required.").max(512),
  webmailLoginEnabled: z.boolean().optional().default(false),
  webmailPassword: z.string().min(8, "Login password must be at least 8 characters.").max(128).optional(),
  includeAvatarSignature: z.boolean().optional().default(true),
  sendTestEmail: z.boolean().optional(),
  testRecipient: z.string().trim().email().optional(),
  skipLiveTest: z.boolean().optional(),
});

const updateMailboxSchema = z.object({
  displayName: z.string().trim().min(1).max(120).optional(),
  isPrimary: z.boolean().optional(),
  webmailLoginEnabled: z.boolean().optional(),
  webmailPassword: z
    .string()
    .min(8, "Login password must be at least 8 characters.")
    .max(128)
    .optional(),
  includeAvatarSignature: z.boolean().optional(),
  imapHost: z.string().trim().min(1).max(253).optional(),
  imapPort: z.coerce.number().int().min(1).max(65535).optional(),
  imapEncryption: encryptionSchema.optional(),
  imapUsername: z.string().trim().min(1).max(200).optional(),
  imapPassword: z.string().min(1).max(512).optional(),
  smtpHost: z.string().trim().min(1).max(253).optional(),
  smtpPort: z.coerce.number().int().min(1).max(65535).optional(),
  smtpEncryption: encryptionSchema.optional(),
  smtpUsername: z.string().trim().min(1).max(200).optional(),
  smtpPassword: z.string().min(1).max(512).optional(),
});

/**
 * Strips all encrypted credential metadata before sending mailbox info to the browser.
 */
function toPublicAccount(
  a: {
    id: string;
    emailAddress: string;
    displayName: string;
    isPrimary: boolean;
    providerLabel: string | null;
    imapHost: string;
    imapPort: number;
    imapEncryption: PublicEmailAccount["imapEncryption"];
    imapUsername: string;
    smtpHost: string;
    smtpPort: number;
    smtpEncryption: PublicEmailAccount["smtpEncryption"];
    smtpUsername: string;
    status: PublicEmailAccount["status"];
    webmailLoginEnabled?: boolean;
    webmailPasswordHash?: string | null;
    avatarDataUrl?: string | null;
    includeAvatarSignature?: boolean;
    lastError: string | null;
    lastSyncedAt: Date | null;
    createdAt: Date;
  },
  opts?: { maskCredentials?: boolean; permissions?: MailboxPermissions }
): PublicEmailAccount {
  const mask = Boolean(opts?.maskCredentials);
  return {
    id: a.id,
    emailAddress: a.emailAddress,
    displayName: a.displayName,
    isPrimary: a.isPrimary,
    providerLabel: a.providerLabel,
    imapHost: mask ? "" : a.imapHost,
    imapPort: a.imapPort,
    imapEncryption: a.imapEncryption,
    imapUsername: mask ? "" : a.imapUsername,
    smtpHost: mask ? "" : a.smtpHost,
    smtpPort: a.smtpPort,
    smtpEncryption: a.smtpEncryption,
    smtpUsername: mask ? "" : a.smtpUsername,
    status: a.status,
    webmailLoginEnabled: Boolean(a.webmailLoginEnabled),
    hasWebmailPassword: Boolean(a.webmailPasswordHash),
    avatarUrl: a.avatarDataUrl ? `/api/public/avatars/${a.id}` : null,
    includeAvatarSignature: a.includeAvatarSignature ?? true,
    permissions: opts?.permissions,
    lastError: a.lastError,
    lastSyncedAt: a.lastSyncedAt ? a.lastSyncedAt.toISOString() : null,
    createdAt: a.createdAt.toISOString(),
  };
}

mailboxesRouter.get("/", async (req, res, next) => {
  try {
    const { tenant, user, role, sessionScope, scopedEmailAccountId } = req.auth!;
    const allAccounts = await store.listEmailAccounts(tenant.id);
    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);

    if (sessionScope === "mailbox") {
      const visible = allAccounts.filter((a) => a.id === scopedEmailAccountId);
      res.json({
        mailboxes: visible.map((a) =>
          toPublicAccount(a, {
            permissions: { canView: true, canRead: true, canSend: true, canManageFolders: true },
          })
        ),
        entitlement,
        usage,
      });
      return;
    }

    if (role === "member") {
      const assignments = await store.listMailboxAssignments(tenant.id, {
        userId: user.id,
      });
      const assignmentMap = new Map(
        assignments.filter((a) => a.canView).map((a) => [a.emailAccountId, a])
      );
      const visible = allAccounts.filter((a) => assignmentMap.has(a.id));
      res.json({
        mailboxes: visible.map((a) => {
          const perm = assignmentMap.get(a.id)!;
          return toPublicAccount(a, {
            maskCredentials: true,
            permissions: {
              canView: perm.canView,
              canRead: perm.canRead,
              canSend: perm.canSend,
              canManageFolders: perm.canManageFolders,
            },
          });
        }),
        entitlement,
        usage,
      });
      return;
    }

    res.json({
      mailboxes: allAccounts.map((a) =>
        toPublicAccount(a, {
          permissions: { canView: true, canRead: true, canSend: true, canManageFolders: true },
        })
      ),
      entitlement,
      usage,
    });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.post("/discover", requireWorkspaceAdmin, testLimiter, async (req, res, next) => {
  try {
    const { emailAddress } = discoverSchema.parse(req.body);
    const result = await discoverEmailSettings(emailAddress);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.post("/test", requireWorkspaceAdmin, testLimiter, async (req, res, next) => {
  try {
    const input = connectionConfigSchema.parse(req.body);
    const steps = [];

    // Pre-validate both hostnames for SSRF before opening sockets
    await validateMailServerHost(input.imapHost, input.imapPort);
    await validateMailServerHost(input.smtpHost, input.smtpPort);

    const [imapResult, smtpResult] = await Promise.all([
      testImapConnection({
        host: input.imapHost,
        port: input.imapPort,
        encryption: input.imapEncryption,
        username: input.imapUsername,
        password: input.imapPassword,
      }),
      testSmtpConnection(
        {
          host: input.smtpHost,
          port: input.smtpPort,
          encryption: input.smtpEncryption,
          username: input.smtpUsername,
          password: input.smtpPassword,
        },
        input.sendTestEmail
          ? {
              fromEmail: input.emailAddress,
              sendTestEmailTo: input.testRecipient || input.emailAddress,
            }
          : undefined
      ),
    ]);

    steps.push(imapResult.step, smtpResult.step);
    if (smtpResult.testEmailStep) {
      steps.push(smtpResult.testEmailStep);
    }

    const ok = imapResult.ok && smtpResult.ok;
    await recordAudit({
      tenantId: req.auth!.tenant.id,
      actorUserId: req.auth!.user.id,
      actorType: "user",
      action: "mailbox.test_connection",
      resourceType: "email_account",
      outcome: ok ? "success" : "failure",
      ipAddress: req.ip || null,
      metadata: {
        emailAddress: input.emailAddress,
        imapHost: input.imapHost,
        imapPort: input.imapPort,
        smtpHost: input.smtpHost,
        smtpPort: input.smtpPort,
        imapOk: imapResult.ok,
        smtpOk: smtpResult.ok,
      },
    });

    res.json({
      ok,
      imapOk: imapResult.ok,
      smtpOk: smtpResult.ok,
      testEmailSent: smtpResult.testEmailSent,
      steps,
      summary: ok
        ? "Both IMAP and SMTP connections verified successfully."
        : "One or more mail server checks failed. Review the step details below.",
    });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.post("/", requireWorkspaceAdmin, testLimiter, async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const input = connectionConfigSchema.parse(req.body);

    // Enforce configurable subscription mailbox limit on the backend
    const { isFirstMailbox } = await assertCanConnectMailbox(tenant.id);

    // Validate hostnames against SSRF rules
    await validateMailServerHost(input.imapHost, input.imapPort);
    await validateMailServerHost(input.smtpHost, input.smtpPort);

    // Verify IMAP & SMTP connectivity unless explicitly skipped in automated unit runs
    if (!input.skipLiveTest) {
      const [imapCheck, smtpCheck] = await Promise.all([
        testImapConnection({
          host: input.imapHost,
          port: input.imapPort,
          encryption: input.imapEncryption,
          username: input.imapUsername,
          password: input.imapPassword,
        }),
        testSmtpConnection({
          host: input.smtpHost,
          port: input.smtpPort,
          encryption: input.smtpEncryption,
          username: input.smtpUsername,
          password: input.smtpPassword,
        }),
      ]);

      if (!imapCheck.ok || !smtpCheck.ok) {
        res.status(400).json({
          error: !imapCheck.ok
            ? `IMAP verification failed: ${imapCheck.step.message}`
            : `SMTP verification failed: ${smtpCheck.step.message}`,
          code: "CONNECTION_VERIFICATION_FAILED",
          steps: [imapCheck.step, smtpCheck.step],
        });
        return;
      }
    }

    if (input.webmailLoginEnabled && !input.webmailPassword) {
      res.status(400).json({
        error: "Set a dashboard login password when enabling direct mailbox sign-in.",
        code: "MISSING_WEBMAIL_PASSWORD",
      });
      return;
    }

    const encryptedImap = encryptSecret(input.imapPassword);
    const encryptedSmtp = encryptSecret(input.smtpPassword);
    const webmailPasswordHash = input.webmailPassword
      ? await hashPassword(input.webmailPassword)
      : null;

    const account = await store.createEmailAccountWithCredentials(
      {
        tenantId: tenant.id,
        ownerUserId: user.id,
        emailAddress: input.emailAddress.toLowerCase(),
        displayName:
          input.displayName?.trim() || input.emailAddress.split("@")[0],
        isPrimary: isFirstMailbox,
        providerLabel: input.providerLabel?.trim() || null,
        imapHost: input.imapHost.toLowerCase(),
        imapPort: input.imapPort,
        imapEncryption: input.imapEncryption,
        imapUsername: input.imapUsername,
        smtpHost: input.smtpHost.toLowerCase(),
        smtpPort: input.smtpPort,
        smtpEncryption: input.smtpEncryption,
        smtpUsername: input.smtpUsername,
        status: "connected",
        webmailLoginEnabled: Boolean(input.webmailLoginEnabled),
        webmailPasswordHash,
        avatarDataUrl: null,
        avatarMimeType: null,
        includeAvatarSignature: input.includeAvatarSignature ?? true,
        lastError: null,
        lastSyncedAt: null,
      },
      {
        imapCiphertext: encryptedImap.ciphertext,
        imapIv: encryptedImap.iv,
        imapAuthTag: encryptedImap.authTag,
        smtpCiphertext: encryptedSmtp.ciphertext,
        smtpIv: encryptedSmtp.iv,
        smtpAuthTag: encryptedSmtp.authTag,
        keyVersion: encryptedImap.keyVersion,
      }
    );

    // Sync folders right away if live test succeeded
    let folders: unknown[] = [];
    if (!input.skipLiveTest) {
      try {
        folders = await syncAccountFolders(tenant.id, account.id);
      } catch {
        // Non-fatal on initial save
      }
    }

    await notifyTenant({
      tenantId: tenant.id,
      userId: user.id,
      category: "mailbox",
      title: "Email Account Connected",
      message: `${account.emailAddress} is now connected and ready to use.`,
    });

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "mailbox.connected",
      resourceType: "email_account",
      resourceId: account.id,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: {
        emailAddress: account.emailAddress,
        imapHost: account.imapHost,
        smtpHost: account.smtpHost,
      },
    });

    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    res.status(201).json({
      mailbox: toPublicAccount(account),
      folders,
      entitlement,
      usage,
    });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.patch("/:accountId", async (req, res, next) => {
  try {
    const { tenant, user, role, sessionScope } = req.auth!;
    const accountId = req.params.accountId;

    const perms = await getMailboxPermissions(req, accountId);
    if (!perms || (sessionScope === "user" && role === "member")) {
      res.status(403).json({
        error: "You do not have permission to modify mailbox server settings.",
        code: "MAILBOX_ACCESS_DENIED",
      });
      return;
    }

    const input = updateMailboxSchema.parse(req.body);

    const existing = await store.findEmailAccount(tenant.id, accountId);
    if (!existing) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    // Mailbox-scoped sessions can only update their own display name and signature preference
    if (sessionScope === "mailbox") {
      const updated = await store.updateEmailAccount(tenant.id, accountId, {
        displayName: input.displayName,
        includeAvatarSignature: input.includeAvatarSignature,
      });
      res.json({ mailbox: updated ? toPublicAccount(updated) : null });
      return;
    }

    if (input.imapHost || input.imapPort) {
      await validateMailServerHost(
        input.imapHost ?? existing.imapHost,
        input.imapPort ?? existing.imapPort
      );
    }
    if (input.smtpHost || input.smtpPort) {
      await validateMailServerHost(
        input.smtpHost ?? existing.smtpHost,
        input.smtpPort ?? existing.smtpPort
      );
    }

    if (input.isPrimary) {
      const all = await store.listEmailAccounts(tenant.id);
      for (const acc of all) {
        if (acc.isPrimary && acc.id !== accountId) {
          await store.updateEmailAccount(tenant.id, acc.id, { isPrimary: false });
        }
      }
    }

    let nextPasswordHash = existing.webmailPasswordHash;
    if (input.webmailPassword) {
      nextPasswordHash = await hashPassword(input.webmailPassword);
    }
    if (input.webmailLoginEnabled === true && !nextPasswordHash) {
      res.status(400).json({
        error: "Set a dashboard login password before enabling direct sign-in.",
        code: "MISSING_WEBMAIL_PASSWORD",
      });
      return;
    }

    const credPatch: Record<string, unknown> = {};
    if (input.imapPassword) {
      const enc = encryptSecret(input.imapPassword);
      credPatch.imapCiphertext = enc.ciphertext;
      credPatch.imapIv = enc.iv;
      credPatch.imapAuthTag = enc.authTag;
      credPatch.keyVersion = enc.keyVersion;
    }
    if (input.smtpPassword) {
      const enc = encryptSecret(input.smtpPassword);
      credPatch.smtpCiphertext = enc.ciphertext;
      credPatch.smtpIv = enc.iv;
      credPatch.smtpAuthTag = enc.authTag;
      credPatch.keyVersion = enc.keyVersion;
    }

    const updated = await store.updateEmailAccount(
      tenant.id,
      accountId,
      {
        displayName: input.displayName,
        isPrimary: input.isPrimary,
        webmailLoginEnabled: input.webmailLoginEnabled,
        webmailPasswordHash: input.webmailPassword ? nextPasswordHash : undefined,
        includeAvatarSignature: input.includeAvatarSignature,
        imapHost: input.imapHost?.toLowerCase(),
        imapPort: input.imapPort,
        imapEncryption: input.imapEncryption,
        imapUsername: input.imapUsername,
        smtpHost: input.smtpHost?.toLowerCase(),
        smtpPort: input.smtpPort,
        smtpEncryption: input.smtpEncryption,
        smtpUsername: input.smtpUsername,
      },
      Object.keys(credPatch).length > 0 ? credPatch : undefined
    );

    if (input.webmailLoginEnabled === false || input.webmailPassword) {
      await store.revokeMailboxSessions(tenant.id, accountId);
    }

    if (Object.keys(credPatch).length > 0 || input.imapHost || input.imapPort) {
      evictAccountImapConnection(tenant.id, accountId);
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "mailbox.updated",
      resourceType: "email_account",
      resourceId: accountId,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: {
        webmailLoginEnabled: input.webmailLoginEnabled,
        webmailPasswordChanged: Boolean(input.webmailPassword),
      },
    });

    res.json({ mailbox: updated ? toPublicAccount(updated) : null });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.post(
  "/:accountId/avatar",
  avatarUpload.single("avatar"),
  async (req, res, next) => {
    try {
      const { tenant, user, role } = req.auth!;
      const accountId = req.params.accountId;
      const perms = await getMailboxPermissions(req, accountId);
      if (!perms || role === "member") {
        res.status(403).json({
          error: "You do not have access to update this avatar.",
          code: "MAILBOX_SCOPE_DENIED",
        });
        return;
      }

      const existing = await store.findEmailAccount(tenant.id, accountId);
      if (!existing) {
        res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: "Select an image file to upload.", code: "MISSING_FILE" });
        return;
      }

      const verifiedMime = detectValidImageMime(file.buffer);
      if (!verifiedMime) {
        res.status(400).json({
          error: "Only PNG, JPEG, or WebP images are supported (max 2 MB).",
          code: "INVALID_IMAGE_FORMAT",
        });
        return;
      }

      const dataUrl = `data:${verifiedMime};base64,${file.buffer.toString("base64")}`;
      const updated = await store.updateEmailAccount(tenant.id, accountId, {
        avatarDataUrl: dataUrl,
        avatarMimeType: verifiedMime,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "mailbox.avatar_updated",
        resourceType: "email_account",
        resourceId: accountId,
        outcome: "success",
        ipAddress: req.ip || null,
      });

      res.json({ mailbox: updated ? toPublicAccount(updated) : null });
    } catch (err) {
      next(err);
    }
  }
);

mailboxesRouter.delete("/:accountId/avatar", async (req, res, next) => {
  try {
    const { tenant, role } = req.auth!;
    const accountId = req.params.accountId;
    const perms = await getMailboxPermissions(req, accountId);
    if (!perms || role === "member") {
      res.status(403).json({
        error: "You do not have access to remove this avatar.",
        code: "MAILBOX_SCOPE_DENIED",
      });
      return;
    }

    const updated = await store.updateEmailAccount(tenant.id, accountId, {
      avatarDataUrl: null,
      avatarMimeType: null,
    });
    if (!updated) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }
    res.json({ mailbox: toPublicAccount(updated) });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.delete("/:accountId", requireWorkspaceAdmin, async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const accountId = req.params.accountId;
    const existing = await store.findEmailAccount(tenant.id, accountId);
    if (!existing) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    await store.revokeMailboxSessions(tenant.id, accountId);
    evictAccountImapConnection(tenant.id, accountId);
    await store.deleteEmailAccount(tenant.id, accountId);

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "mailbox.disconnected",
      resourceType: "email_account",
      resourceId: accountId,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: { emailAddress: existing.emailAddress },
    });

    const { entitlement, usage } = await getTenantEntitlementAndUsage(tenant.id);
    res.json({ ok: true, entitlement, usage });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.get("/:accountId/folders", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const accountId = req.params.accountId;
    if (!(await requireMailboxPermission(req, res, accountId, "canView"))) {
      return;
    }
    const account = await store.findEmailAccount(tenant.id, accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }
    const cached = await store.listFolders(tenant.id, accountId);
    res.json({
      folders: cached.map((f) => ({
        id: f.id,
        path: f.path,
        name: f.name,
        role: f.role,
        delimiter: f.delimiter,
        totalCount: f.totalCount,
        unseenCount: f.unseenCount,
      })),
    });
  } catch (err) {
    next(err);
  }
});

mailboxesRouter.post("/:accountId/sync", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const accountId = req.params.accountId;
    if (!(await requireMailboxPermission(req, res, accountId, "canView"))) {
      return;
    }
    const account = await store.findEmailAccount(tenant.id, accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }
    const folders = await syncAccountFolders(tenant.id, accountId);
    res.json({ folders });
  } catch (err) {
    next(err);
  }
});
