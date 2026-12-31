import { store } from "../db/store.ts";

export type NotificationCategory =
  | "mailbox"
  | "security"
  | "subscription"
  | "system"
  | "profile"
  | "account"
  | "announcement";

/**
 * Checks the target user's notification preferences before creating an in-app notification.
 * Security alerts remain enabled unless explicitly disabled.
 */
async function shouldNotifyUser(
  tenantId: string,
  userId: string | null | undefined,
  category: NotificationCategory,
  subCategory?: "connected" | "failed"
): Promise<boolean> {
  if (!userId) return true;
  try {
    const prefs = await store.getOrCreateNotificationPreferences(tenantId, userId);
    if (!prefs) return true;
    switch (category) {
      case "mailbox":
        if (subCategory === "failed") return prefs.mailboxFailed;
        return prefs.mailboxConnected;
      case "security":
        return prefs.securityAlerts;
      case "profile":
        return prefs.profileUpdates;
      case "account":
        return prefs.accountChanges;
      case "subscription":
        return prefs.subscriptionChanges;
      case "announcement":
        return prefs.adminAnnouncements;
      case "system":
        return true;
      default:
        return true;
    }
  } catch {
    return true;
  }
}

export async function notifyTenant(input: {
  tenantId: string;
  userId?: string | null;
  category: NotificationCategory;
  subCategory?: "connected" | "failed";
  title: string;
  message: string;
}): Promise<void> {
  try {
    const allowed = await shouldNotifyUser(
      input.tenantId,
      input.userId,
      input.category,
      input.subCategory
    );
    if (!allowed) return;
    await store.createNotification({
      tenantId: input.tenantId,
      userId: input.userId,
      category: input.category,
      title: input.title,
      message: input.message,
    });
  } catch (err) {
    console.error(
      "[notifications] Failed to create notification:",
      (err as Error).message
    );
  }
}
