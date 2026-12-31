import React, { useEffect, useState } from "react";
import { Save, Monitor, Moon, Sun, Bell } from "lucide-react";
import { apiRequest, ApiError } from "../lib/api";
import type {
  PublicEmailAccount,
  PublicEmailSignature,
  PublicNotificationPreferences,
  PublicUserPreferences,
  ThemePreference,
} from "../shared/types";

interface PreferencesViewProps {
  mailboxes: PublicEmailAccount[];
  signatures: PublicEmailSignature[];
  onPreferencesSaved: (prefs: PublicUserPreferences) => void;
  onNotify: (msg: string) => void;
}

const TIMEZONES = [
  "UTC",
  "Africa/Lagos",
  "Africa/Accra",
  "Africa/Nairobi",
  "Africa/Johannesburg",
  "Europe/London",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Asia/Dubai",
  "Asia/Singapore",
];

export function PreferencesView({
  mailboxes,
  signatures,
  onPreferencesSaved,
  onNotify,
}: PreferencesViewProps) {
  const [prefs, setPrefs] = useState<PublicUserPreferences | null>(null);
  const [notifPrefs, setNotifPrefs] =
    useState<PublicNotificationPreferences | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await apiRequest<{
          preferences: PublicUserPreferences;
          notificationPreferences: PublicNotificationPreferences;
        }>("/api/preferences");
        setPrefs(res.preferences);
        setNotifPrefs(res.notificationPreferences);
      } catch (err) {
        setError(
          err instanceof ApiError ? err.message : "Could not load preferences."
        );
      }
    })();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prefs || !notifPrefs) return;
    setSaving(true);
    setError(null);
    try {
      const [pRes, nRes] = await Promise.all([
        apiRequest<{ preferences: PublicUserPreferences }>("/api/preferences", {
          method: "PATCH",
          body: JSON.stringify({
            theme: prefs.theme,
            preferredLanguage: prefs.preferredLanguage,
            timezone: prefs.timezone,
            dateFormat: prefs.dateFormat,
            timeFormat: prefs.timeFormat,
            defaultMailboxId: prefs.defaultMailboxId || null,
            defaultSignatureId: prefs.defaultSignatureId || null,
            replySignatureId: prefs.replySignatureId || null,
            forwardSignatureId: prefs.forwardSignatureId || null,
            autoInsertSignatureNew: prefs.autoInsertSignatureNew,
            autoInsertSignatureReply: prefs.autoInsertSignatureReply,
            autoInsertSignatureForward: prefs.autoInsertSignatureForward,
            readingPaneLayout: prefs.readingPaneLayout,
            messagesPerPage: prefs.messagesPerPage,
            compactMode: prefs.compactMode,
            showSnippets: prefs.showSnippets,
          }),
        }),
        apiRequest<{ notificationPreferences: PublicNotificationPreferences }>(
          "/api/preferences/notifications",
          {
            method: "PATCH",
            body: JSON.stringify({
              mailboxConnected: notifPrefs.mailboxConnected,
              mailboxFailed: notifPrefs.mailboxFailed,
              securityAlerts: notifPrefs.securityAlerts,
              profileUpdates: notifPrefs.profileUpdates,
              accountChanges: notifPrefs.accountChanges,
              subscriptionChanges: notifPrefs.subscriptionChanges,
              adminAnnouncements: notifPrefs.adminAnnouncements,
              includeSensitivePreview: notifPrefs.includeSensitivePreview,
            }),
          }
        ),
      ]);
      setPrefs(pRes.preferences);
      setNotifPrefs(nRes.notificationPreferences);
      onPreferencesSaved(pRes.preferences);
      onNotify("Preferences saved across devices.");
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not save preferences."
      );
    } finally {
      setSaving(false);
    }
  };

  if (!prefs || !notifPrefs) {
    return (
      <div className="flex-1 p-8 text-sm text-slate-500">
        Loading preferences...
      </div>
    );
  }

  const themeOptions: { value: ThemePreference; label: string; icon: typeof Sun }[] = [
    { value: "light", label: "Light", icon: Sun },
    { value: "dark", label: "Dark", icon: Moon },
    { value: "system", label: "System", icon: Monitor },
  ];

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 dark:bg-slate-950 p-6 lg:p-8">
      <form onSubmit={handleSave} className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
            Preferences & Personalisation
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Settings are saved to your account and sync across every device you
            sign in from.
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {/* Theme */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Appearance
          </h2>
          <div className="grid grid-cols-3 gap-3">
            {themeOptions.map((opt) => {
              const Icon = opt.icon;
              const active = prefs.theme === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPrefs({ ...prefs, theme: opt.value })}
                  className={`p-3 rounded-xl border text-xs font-medium flex flex-col items-center gap-2 transition-colors ${
                    active
                      ? "border-blue-600 bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-200"
                      : "border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Locale & Defaults */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Regional & Compose Defaults
          </h2>
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Language
              </label>
              <select
                value={prefs.preferredLanguage}
                onChange={(e) =>
                  setPrefs({ ...prefs, preferredLanguage: e.target.value })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="en">English</option>
                <option value="fr">Français</option>
                <option value="es">Español</option>
                <option value="de">Deutsch</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Timezone
              </label>
              <select
                value={prefs.timezone}
                onChange={(e) => setPrefs({ ...prefs, timezone: e.target.value })}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                {TIMEZONES.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Date format
              </label>
              <select
                value={prefs.dateFormat}
                onChange={(e) =>
                  setPrefs({
                    ...prefs,
                    dateFormat: e.target.value as PublicUserPreferences["dateFormat"],
                  })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="MMM D, YYYY">MMM D, YYYY</option>
                <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                <option value="MM/DD/YYYY">MM/DD/YYYY</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Time format
              </label>
              <select
                value={prefs.timeFormat}
                onChange={(e) =>
                  setPrefs({
                    ...prefs,
                    timeFormat: e.target.value as PublicUserPreferences["timeFormat"],
                  })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="12h">12-hour (2:30 PM)</option>
                <option value="24h">24-hour (14:30)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Default mailbox
              </label>
              <select
                value={prefs.defaultMailboxId || ""}
                onChange={(e) =>
                  setPrefs({ ...prefs, defaultMailboxId: e.target.value || null })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="">First available mailbox</option>
                {mailboxes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName} ({m.emailAddress})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Default signature (new mail)
              </label>
              <select
                value={prefs.defaultSignatureId || ""}
                onChange={(e) =>
                  setPrefs({ ...prefs, defaultSignatureId: e.target.value || null })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="">Use signature default</option>
                {signatures.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex flex-wrap gap-5 pt-2 text-xs text-slate-700 dark:text-slate-300">
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.autoInsertSignatureNew}
                onChange={(e) =>
                  setPrefs({ ...prefs, autoInsertSignatureNew: e.target.checked })
                }
              />
              Auto-insert signature on new emails
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.autoInsertSignatureReply}
                onChange={(e) =>
                  setPrefs({ ...prefs, autoInsertSignatureReply: e.target.checked })
                }
              />
              Auto-insert on replies
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.autoInsertSignatureForward}
                onChange={(e) =>
                  setPrefs({
                    ...prefs,
                    autoInsertSignatureForward: e.target.checked,
                  })
                }
              />
              Auto-insert on forwards
            </label>
          </div>
        </div>

        {/* Display preferences */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Email Display Preferences
          </h2>
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Reading pane layout
              </label>
              <select
                value={prefs.readingPaneLayout}
                onChange={(e) =>
                  setPrefs({
                    ...prefs,
                    readingPaneLayout: e.target
                      .value as PublicUserPreferences["readingPaneLayout"],
                  })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value="split">Side-by-side split</option>
                <option value="bottom">Stacked</option>
                <option value="off">Full-width list</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                Messages per page
              </label>
              <select
                value={prefs.messagesPerPage}
                onChange={(e) =>
                  setPrefs({ ...prefs, messagesPerPage: Number(e.target.value) })
                }
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              >
                <option value={15}>15</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
              </select>
            </div>
          </div>
          <div className="flex flex-wrap gap-5 text-xs text-slate-700 dark:text-slate-300">
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.compactMode}
                onChange={(e) =>
                  setPrefs({ ...prefs, compactMode: e.target.checked })
                }
              />
              Compact message rows
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={prefs.showSnippets}
                onChange={(e) =>
                  setPrefs({ ...prefs, showSnippets: e.target.checked })
                }
              />
              Show message snippets in inbox list
            </label>
          </div>
        </div>

        {/* Notifications preferences */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Notification Preferences
            </h2>
          </div>
          <div className="grid sm:grid-cols-2 gap-3 text-xs text-slate-700 dark:text-slate-300">
            {(
              [
                ["mailboxConnected", "Successful mailbox connections"],
                ["mailboxFailed", "Failed mailbox connections"],
                ["securityAlerts", "Security alerts"],
                ["profileUpdates", "Profile updates"],
                ["accountChanges", "Account & role changes"],
                ["subscriptionChanges", "Subscription status changes"],
                ["adminAnnouncements", "Administrative announcements"],
                [
                  "includeSensitivePreview",
                  "Include sensitive email content in previews (off by default)",
                ],
              ] as [keyof PublicNotificationPreferences, string][]
            ).map(([key, label]) => (
              <label key={key} className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={Boolean(notifPrefs[key])}
                  onChange={(e) =>
                    setNotifPrefs({ ...notifPrefs, [key]: e.target.checked })
                  }
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? "Saving..." : "Save preferences"}
          </button>
        </div>
      </form>
    </div>
  );
}
