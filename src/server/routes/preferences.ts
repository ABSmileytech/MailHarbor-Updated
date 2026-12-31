import { Router } from "express";
import { z } from "zod";
import { store } from "../db/store.ts";
import { requireAuth, requireUserScope } from "../middleware/auth.ts";
import { assertFeatureEntitled } from "../services/entitlement.ts";
import type {
  PublicNotificationPreferences,
  PublicUserPreferences,
} from "../../shared/types.ts";

export const preferencesRouter = Router();

preferencesRouter.use(requireAuth());
preferencesRouter.use(requireUserScope);

const updatePrefsSchema = z.object({
  theme: z.enum(["light", "dark", "system"]).optional(),
  preferredLanguage: z.string().trim().min(2).max(20).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  dateFormat: z.enum(["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "MMM D, YYYY"]).optional(),
  timeFormat: z.enum(["12h", "24h"]).optional(),
  defaultMailboxId: z.string().uuid().nullable().optional(),
  defaultSignatureId: z.string().uuid().nullable().optional(),
  replySignatureId: z.string().uuid().nullable().optional(),
  forwardSignatureId: z.string().uuid().nullable().optional(),
  autoInsertSignatureNew: z.boolean().optional(),
  autoInsertSignatureReply: z.boolean().optional(),
  autoInsertSignatureForward: z.boolean().optional(),
  readingPaneLayout: z.enum(["split", "bottom", "off"]).optional(),
  messagesPerPage: z.number().int().min(10).max(100).optional(),
  compactMode: z.boolean().optional(),
  showSnippets: z.boolean().optional(),
});

const updateNotifPrefsSchema = z.object({
  mailboxConnected: z.boolean().optional(),
  mailboxFailed: z.boolean().optional(),
  securityAlerts: z.boolean().optional(),
  profileUpdates: z.boolean().optional(),
  accountChanges: z.boolean().optional(),
  subscriptionChanges: z.boolean().optional(),
  adminAnnouncements: z.boolean().optional(),
  includeSensitivePreview: z.boolean().optional(),
});

function toPublicPrefs(
  p: Awaited<ReturnType<typeof store.getOrCreateUserPreferences>>
): PublicUserPreferences {
  return {
    theme: p.theme,
    preferredLanguage: p.preferredLanguage,
    timezone: p.timezone,
    dateFormat: p.dateFormat as PublicUserPreferences["dateFormat"],
    timeFormat: p.timeFormat as PublicUserPreferences["timeFormat"],
    defaultMailboxId: p.defaultMailboxId,
    defaultSignatureId: p.defaultSignatureId,
    replySignatureId: p.replySignatureId,
    forwardSignatureId: p.forwardSignatureId,
    autoInsertSignatureNew: p.autoInsertSignatureNew,
    autoInsertSignatureReply: p.autoInsertSignatureReply,
    autoInsertSignatureForward: p.autoInsertSignatureForward,
    readingPaneLayout: p.readingPaneLayout as PublicUserPreferences["readingPaneLayout"],
    messagesPerPage: p.messagesPerPage,
    compactMode: p.compactMode,
    showSnippets: p.showSnippets,
    updatedAt: p.updatedAt.toISOString(),
  };
}

function toPublicNotifPrefs(
  p: Awaited<ReturnType<typeof store.getOrCreateNotificationPreferences>>
): PublicNotificationPreferences {
  return {
    mailboxConnected: p.mailboxConnected,
    mailboxFailed: p.mailboxFailed,
    securityAlerts: p.securityAlerts,
    profileUpdates: p.profileUpdates,
    accountChanges: p.accountChanges,
    subscriptionChanges: p.subscriptionChanges,
    adminAnnouncements: p.adminAnnouncements,
    includeSensitivePreview: p.includeSensitivePreview,
    updatedAt: p.updatedAt.toISOString(),
  };
}

preferencesRouter.get("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const [prefs, notifPrefs] = await Promise.all([
      store.getOrCreateUserPreferences(tenant.id, user.id),
      store.getOrCreateNotificationPreferences(tenant.id, user.id),
    ]);
    res.json({
      preferences: toPublicPrefs(prefs),
      notificationPreferences: toPublicNotifPrefs(notifPrefs),
    });
  } catch (err) {
    next(err);
  }
});

preferencesRouter.patch("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "advanced_preferences");

    const input = updatePrefsSchema.parse(req.body);

    if (input.defaultMailboxId) {
      const account = await store.findEmailAccount(
        tenant.id,
        input.defaultMailboxId
      );
      if (!account) {
        res.status(404).json({
          error: "Default mailbox was not found in this workspace.",
          code: "MAILBOX_NOT_FOUND",
        });
        return;
      }
    }

    const updated = await store.updateUserPreferences(tenant.id, user.id, input);
    res.json({ preferences: toPublicPrefs(updated) });
  } catch (err) {
    next(err);
  }
});

preferencesRouter.get("/notifications", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const notifPrefs = await store.getOrCreateNotificationPreferences(
      tenant.id,
      user.id
    );
    res.json({ notificationPreferences: toPublicNotifPrefs(notifPrefs) });
  } catch (err) {
    next(err);
  }
});

preferencesRouter.patch("/notifications", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const input = updateNotifPrefsSchema.parse(req.body);
    const updated = await store.updateNotificationPreferences(
      tenant.id,
      user.id,
      input
    );
    res.json({ notificationPreferences: toPublicNotifPrefs(updated) });
  } catch (err) {
    next(err);
  }
});
