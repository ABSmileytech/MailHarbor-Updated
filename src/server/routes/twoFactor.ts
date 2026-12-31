import { Router } from "express";
import { z } from "zod";
import { store } from "../db/store.ts";
import { requireAuth, requireUserScope } from "../middleware/auth.ts";
import {
  decryptSecret,
  encryptSecret,
  hashToken,
  verifyPassword,
} from "../security/crypto.ts";
import { assertFeatureEntitled } from "../services/entitlement.ts";
import {
  buildOtpAuthUri,
  generateQrCodeDataUrl,
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  verifyTotpCode,
} from "../services/totp.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";

export const twoFactorRouter = Router();

twoFactorRouter.use(requireAuth());
twoFactorRouter.use(requireUserScope);

const codeSchema = z.object({
  code: z.string().trim().min(6).max(32),
});

const stepUpSchema = z.object({
  password: z.string().min(1),
  code: z.string().trim().min(6).max(32),
});

twoFactorRouter.get("/status", async (req, res, next) => {
  try {
    const { user } = req.auth!;
    const record = await store.findTwoFactorAuth(user.id);
    const remainingRecoveryCodes = record?.enabled
      ? await store.countRemainingRecoveryCodes(user.id)
      : 0;
    res.json({
      status: {
        enabled: Boolean(record?.enabled),
        verifiedAt: record?.verifiedAt ? record.verifiedAt.toISOString() : null,
        lastUsedAt: record?.lastUsedAt ? record.lastUsedAt.toISOString() : null,
        remainingRecoveryCodes,
      },
    });
  } catch (err) {
    next(err);
  }
});

twoFactorRouter.post("/setup", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(
      tenant.id,
      "two_factor_authentication",
      "Two-factor authentication requires the Starter plan or higher."
    );

    const secret = generateTotpSecret();
    const encrypted = encryptSecret(secret);

    await store.upsertTwoFactorAuth({
      tenantId: tenant.id,
      userId: user.id,
      enabled: false,
      secretCiphertext: encrypted.ciphertext,
      secretIv: encrypted.iv,
      secretAuthTag: encrypted.authTag,
      keyVersion: encrypted.keyVersion,
      verifiedAt: null,
    });

    const otpAuthUri = buildOtpAuthUri({
      secret,
      accountEmail: user.email,
      issuer: "MailHarbor",
    });
    const qrCodeDataUrl = await generateQrCodeDataUrl(otpAuthUri);

    res.json({
      secret,
      otpAuthUri,
      qrCodeDataUrl,
    });
  } catch (err) {
    next(err);
  }
});

twoFactorRouter.post("/enable", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(
      tenant.id,
      "two_factor_authentication",
      "Two-factor authentication requires the Starter plan or higher."
    );

    const { code } = codeSchema.parse(req.body);
    const record = await store.findTwoFactorAuth(user.id);
    if (!record) {
      res.status(400).json({
        error: "Please start 2FA setup first.",
        code: "TOTP_NOT_INITIALIZED",
      });
      return;
    }

    const secret = decryptSecret({
      ciphertext: record.secretCiphertext,
      iv: record.secretIv,
      authTag: record.secretAuthTag,
      keyVersion: record.keyVersion,
    });
    if (!verifyTotpCode(secret, code)) {
      res.status(400).json({
        error: "Invalid verification code. Please check your authenticator app.",
        code: "INVALID_TOTP_CODE",
      });
      return;
    }

    const recoveryCodes = generateRecoveryCodes(10);
    const codeHashes = recoveryCodes.map((c) =>
      hashToken(normalizeRecoveryCode(c))
    );

    await store.upsertTwoFactorAuth({
      tenantId: tenant.id,
      userId: user.id,
      enabled: true,
      secretCiphertext: record.secretCiphertext,
      secretIv: record.secretIv,
      secretAuthTag: record.secretAuthTag,
      keyVersion: record.keyVersion,
      verifiedAt: new Date(),
    });
    await store.replaceRecoveryCodes(tenant.id, user.id, codeHashes);

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.2fa_enabled",
      resourceType: "user",
      resourceId: user.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    await notifyTenant({
      tenantId: tenant.id,
      userId: user.id,
      category: "security",
      title: "Two-factor authentication enabled",
      message: "TOTP authenticator protection is now active on your account.",
    });

    res.json({
      enabled: true,
      recoveryCodes,
      remainingRecoveryCodes: recoveryCodes.length,
    });
  } catch (err) {
    next(err);
  }
});

// Always allow disabling 2FA even if downgraded so users are never locked out.
twoFactorRouter.post("/disable", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const { password, code } = stepUpSchema.parse(req.body);

    const passwordValid = await verifyPassword(password, user.passwordHash);
    if (!passwordValid) {
      res.status(401).json({
        error: "Current password is incorrect.",
        code: "INVALID_PASSWORD",
      });
      return;
    }

    const record = await store.findTwoFactorAuth(user.id);
    if (!record?.enabled) {
      res.status(400).json({
        error: "Two-factor authentication is not enabled.",
        code: "TOTP_NOT_ENABLED",
      });
      return;
    }

    const secret = decryptSecret({
      ciphertext: record.secretCiphertext,
      iv: record.secretIv,
      authTag: record.secretAuthTag,
      keyVersion: record.keyVersion,
    });

    let verified = verifyTotpCode(secret, code);
    if (!verified) {
      verified = await store.consumeRecoveryCode(
        user.id,
        hashToken(normalizeRecoveryCode(code))
      );
    }

    if (!verified) {
      res.status(401).json({
        error: "Invalid verification or recovery code.",
        code: "INVALID_TOTP_CODE",
      });
      return;
    }

    await store.deleteTwoFactorAuth(user.id);

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.2fa_disabled",
      resourceType: "user",
      resourceId: user.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    await notifyTenant({
      tenantId: tenant.id,
      userId: user.id,
      category: "security",
      title: "Two-factor authentication disabled",
      message: "TOTP authenticator protection was disabled on your account.",
    });

    res.json({ enabled: false });
  } catch (err) {
    next(err);
  }
});

twoFactorRouter.post("/recovery-codes/regenerate", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const { password, code } = stepUpSchema.parse(req.body);

    const passwordValid = await verifyPassword(password, user.passwordHash);
    if (!passwordValid) {
      res.status(401).json({
        error: "Current password is incorrect.",
        code: "INVALID_PASSWORD",
      });
      return;
    }

    const record = await store.findTwoFactorAuth(user.id);
    if (!record?.enabled) {
      res.status(400).json({
        error: "Two-factor authentication is not enabled.",
        code: "TOTP_NOT_ENABLED",
      });
      return;
    }

    const secret = decryptSecret({
      ciphertext: record.secretCiphertext,
      iv: record.secretIv,
      authTag: record.secretAuthTag,
      keyVersion: record.keyVersion,
    });
    if (!verifyTotpCode(secret, code)) {
      res.status(401).json({
        error: "Invalid authenticator code.",
        code: "INVALID_TOTP_CODE",
      });
      return;
    }

    const recoveryCodes = generateRecoveryCodes(10);
    await store.replaceRecoveryCodes(
      tenant.id,
      user.id,
      recoveryCodes.map((c) => hashToken(normalizeRecoveryCode(c)))
    );

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "auth.2fa_recovery_codes_regenerated",
      resourceType: "user",
      resourceId: user.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.json({
      recoveryCodes,
      remainingRecoveryCodes: recoveryCodes.length,
    });
  } catch (err) {
    next(err);
  }
});
