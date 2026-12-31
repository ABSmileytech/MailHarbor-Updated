import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { store } from "../db/store.ts";
import { requireAuth, requireUserScope } from "../middleware/auth.ts";
import { assertFeatureEntitled } from "../services/entitlement.ts";
import {
  ImageValidationError,
  MAX_PROFILE_IMAGE_BYTES,
  processAndStoreProfileImage,
} from "../services/imageStorage.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";
import type { PublicUserProfile } from "../../shared/types.ts";

export const profileRouter = Router();

profileRouter.use(requireAuth());
profileRouter.use(requireUserScope);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PROFILE_IMAGE_BYTES, files: 1 },
});

const updateProfileSchema = z.object({
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  displayName: z.string().trim().max(160).optional(),
  contactEmail: z
    .string()
    .trim()
    .max(255)
    .refine((v) => v === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), {
      message: "Please provide a valid contact email address.",
    })
    .optional(),
  phoneNumber: z.string().trim().max(50).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  preferredLanguage: z.string().trim().min(2).max(20).optional(),
});

function toPublicProfile(
  profile: Awaited<ReturnType<typeof store.getOrCreateUserProfile>>,
  email: string
): PublicUserProfile {
  return {
    userId: profile.userId,
    email,
    firstName: profile.firstName,
    lastName: profile.lastName,
    displayName: profile.displayName,
    contactEmail: profile.contactEmail,
    phoneNumber: profile.phoneNumber,
    timezone: profile.timezone,
    preferredLanguage: profile.preferredLanguage,
    hasAvatar: Boolean(profile.profileImageId),
    avatarUrl: profile.profileImageId
      ? `/api/profile/avatar?v=${encodeURIComponent(profile.profileImageId)}`
      : null,
    updatedAt: profile.updatedAt.toISOString(),
  };
}

function sendDataUrlImage(
  res: import("express").Response,
  dataUrl: string,
  fallbackMime: string
): void {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    res.redirect(302, dataUrl);
    return;
  }
  const mime = match[1] || fallbackMime;
  const bytes = Buffer.from(match[2], "base64");
  res.setHeader("Content-Type", mime);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(bytes);
}

profileRouter.get("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const profile = await store.getOrCreateUserProfile(tenant.id, user.id, {
      fullName: user.fullName,
      email: user.email,
    });
    res.json({ profile: toPublicProfile(profile, user.email) });
  } catch (err) {
    next(err);
  }
});

profileRouter.patch("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "profile_management");

    const parsed = updateProfileSchema.parse(req.body);
    const updated = await store.updateUserProfile(tenant.id, user.id, parsed);

    // Keep user.fullName aligned when displayName or first/last changes
    const computedFullName =
      parsed.displayName?.trim() ||
      `${updated.firstName} ${updated.lastName}`.trim();
    if (computedFullName && computedFullName !== user.fullName) {
      await store.updateUser(user.id, { fullName: computedFullName });
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "profile.updated",
      resourceType: "user_profile",
      resourceId: user.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    await notifyTenant({
      tenantId: tenant.id,
      userId: user.id,
      category: "profile",
      title: "Profile updated",
      message: "Your personal profile details were updated.",
    });

    res.json({ profile: toPublicProfile(updated, user.email) });
  } catch (err) {
    next(err);
  }
});

profileRouter.post("/avatar", upload.single("avatar"), async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "profile_management");

    if (!req.file) {
      res.status(400).json({
        error: "Please upload an image file (PNG, JPEG, or WebP, max 2 MB).",
        code: "IMAGE_REQUIRED",
      });
      return;
    }

    const processed = await processAndStoreProfileImage(req.file.buffer, tenant.id);
    const current = await store.getOrCreateUserProfile(tenant.id, user.id, {
      fullName: user.fullName,
      email: user.email,
    });
    const previousImageId = current.profileImageId;

    const imageRecord = await store.createProfileImage({
      tenantId: tenant.id,
      userId: user.id,
      storageProvider: processed.storageProvider,
      storageKey: processed.storageKey || `db:${tenant.id}:${user.id}:${Date.now()}`,
      imageUrl: processed.storageProvider === "cloudinary" ? processed.dataUrl : null,
      imageDataUrl: processed.storageProvider === "database" ? processed.dataUrl : null,
      mimeType: processed.mimeType,
      sizeBytes: processed.byteSize,
      width: processed.width,
      height: processed.height,
    });

    const updated = await store.updateUserProfile(tenant.id, user.id, {
      profileImageId: imageRecord.id,
    });

    if (previousImageId && previousImageId !== imageRecord.id) {
      await store.deleteProfileImage(tenant.id, previousImageId);
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "profile.avatar_uploaded",
      resourceType: "profile_image",
      resourceId: imageRecord.id,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: {
        provider: processed.storageProvider,
        byteSize: processed.byteSize,
      },
    });

    await notifyTenant({
      tenantId: tenant.id,
      userId: user.id,
      category: "profile",
      title: "Profile picture updated",
      message:
        "Your internal profile picture was updated. It is not attached to outgoing emails.",
    });

    res.json({ profile: toPublicProfile(updated, user.email) });
  } catch (err) {
    if (err instanceof ImageValidationError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    next(err);
  }
});

profileRouter.delete("/avatar", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "profile_management");

    const current = await store.getOrCreateUserProfile(tenant.id, user.id, {
      fullName: user.fullName,
      email: user.email,
    });
    const oldImageId = current.profileImageId;
    const updated = await store.updateUserProfile(tenant.id, user.id, {
      profileImageId: null,
    });
    if (oldImageId) {
      await store.deleteProfileImage(tenant.id, oldImageId);
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "profile.avatar_removed",
      resourceType: "user_profile",
      resourceId: user.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.json({ profile: toPublicProfile(updated, user.email) });
  } catch (err) {
    next(err);
  }
});

// Internal authenticated avatar endpoint (current user only)
profileRouter.get("/avatar", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const profile = await store.findUserProfile(tenant.id, user.id);
    if (!profile?.profileImageId) {
      res.status(404).json({ error: "No profile picture set.", code: "NOT_FOUND" });
      return;
    }
    const image = await store.findProfileImage(tenant.id, profile.profileImageId);
    if (!image) {
      res.status(404).json({ error: "Profile picture not found.", code: "NOT_FOUND" });
      return;
    }
    const payload = image.imageDataUrl || image.imageUrl;
    if (!payload) {
      res.status(404).json({ error: "Profile picture not found.", code: "NOT_FOUND" });
      return;
    }
    sendDataUrlImage(res, payload, image.mimeType);
  } catch (err) {
    next(err);
  }
});

// Internal authenticated avatar endpoint scoped strictly to the same tenant
profileRouter.get("/avatar/:userId", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const profile = await store.findUserProfile(tenant.id, req.params.userId);
    if (!profile?.profileImageId) {
      res.status(404).json({ error: "No profile picture set.", code: "NOT_FOUND" });
      return;
    }
    const image = await store.findProfileImage(tenant.id, profile.profileImageId);
    if (!image) {
      res.status(404).json({ error: "Profile picture not found.", code: "NOT_FOUND" });
      return;
    }
    const payload = image.imageDataUrl || image.imageUrl;
    if (!payload) {
      res.status(404).json({ error: "Profile picture not found.", code: "NOT_FOUND" });
      return;
    }
    sendDataUrlImage(res, payload, image.mimeType);
  } catch (err) {
    next(err);
  }
});
