import { useEffect, useState } from "react";
import { Bell, CheckCheck, Shield, Mail, CreditCard, User, Info } from "lucide-react";
import { apiRequest } from "../lib/api";
import { formatFullDate } from "../lib/sanitize";

export interface InAppNotification {
  id: string;
  category: string;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: string;
}

function getCategoryIcon(category: string) {
  switch (category) {
    case "mailbox":
      return Mail;
    case "security":
      return Shield;
    case "subscription":
      return CreditCard;
    case "profile":
    case "account":
      return User;
    default:
      return Info;
  }
}

export function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<InAppNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);

  const loadNotifications = async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{
        unreadCount: number;
        notifications: InAppNotification[];
      }>("/api/workspace/notifications");
      setItems(res.notifications);
      setUnreadCount(res.unreadCount);
    } catch {
      // Ignore transient failure
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadNotifications();
  }, []);

  const markRead = async (id: string) => {
    try {
      await apiRequest(`/api/workspace/notifications/${id}/read`, {
        method: "PATCH",
      });
      setItems((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: true } : n)));
      setUnreadCount((c) => Math.max(0, c - 1));
    } catch {
      // ignore
    }
  };

  const markAllRead = async () => {
    try {
      await apiRequest("/api/workspace/notifications/read-all", {
        method: "POST",
      });
      setItems((prev) => prev.map((n) => ({ ...n, isRead: true })));
      setUnreadCount(0);
    } catch {
      // ignore
    }
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void loadNotifications();
        }}
        aria-label="Notifications"
        title="Notifications"
        className="relative p-1.5 rounded-md text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100"
      >
        <Bell className="w-4 h-4" />
        {unreadCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-blue-600 text-white text-[10px] font-mono font-semibold flex items-center justify-center">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setOpen(false)}
            aria-hidden="true"
          />
          <div className="absolute right-0 bottom-full mb-2 lg:bottom-auto lg:top-full lg:mt-2 lg:left-0 lg:right-auto w-80 max-w-[90vw] z-50 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Notifications
              </p>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={markAllRead}
                  className="text-[11px] font-medium text-blue-700 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                >
                  <CheckCheck className="w-3.5 h-3.5" />
                  Mark all read
                </button>
              )}
            </div>

            <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {loading && items.length === 0 ? (
                <p className="p-4 text-xs text-slate-500 text-center">
                  Loading notifications...
                </p>
              ) : items.length === 0 ? (
                <p className="p-6 text-xs text-slate-500 text-center">
                  You&apos;re all caught up.
                </p>
              ) : (
                items.map((item) => {
                  const Icon = getCategoryIcon(item.category);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (!item.isRead) void markRead(item.id);
                      }}
                      className={`w-full text-left px-4 py-3 flex items-start gap-2.5 transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/70 ${
                        item.isRead
                          ? "opacity-75"
                          : "bg-blue-50/40 dark:bg-blue-950/20"
                      }`}
                    >
                      <Icon className="w-4 h-4 text-blue-600 dark:text-blue-400 mt-0.5 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {item.title}
                          </p>
                          {!item.isRead && (
                            <span className="w-1.5 h-1.5 rounded-full bg-blue-600 shrink-0" />
                          )}
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                          {item.message}
                        </p>
                        <p className="text-[11px] text-slate-400 mt-1 font-mono">
                          {formatFullDate(item.createdAt)}
                        </p>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
