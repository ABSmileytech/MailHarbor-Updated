import React, { useEffect, useRef, useState } from "react";
import {
  Bell,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import { apiRequest, ApiError } from "../lib/api";
import type {
  PublicAuditLog,
  PublicEmailAccount,
  PublicEntitlement,
  PublicNotification,
  PublicSession,
  PublicTenant,
  PublicUsage,
  PublicUser,
  SessionScope,
} from "../shared/types";
import { formatFullDate } from "../lib/sanitize";
import { Avatar } from "./Avatar";
import { PasswordInput } from "./PasswordInput";

interface SettingsViewProps {
  tenant: PublicTenant;
  user: PublicUser;
  sessionScope: SessionScope;
  mailboxes: PublicEmailAccount[];
  entitlement: PublicEntitlement | null;
  usage: PublicUsage | null;
  verificationTokenPreview?: string;
  onEmailVerified: (user: PublicUser) => void;
  onOpenConnect: () => void;
  onMailboxUpdated: (mailbox: PublicEmailAccount) => void;
  onDisconnectMailbox: (accountId: string) => Promise<void>;
  onSyncMailbox: (accountId: string) => Promise<void>;
  onSetPrimaryMailbox: (accountId: string) => Promise<void>;
  onNotify?: (message: string) => void;
}

const ALLOWED_AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

function withCacheBust(mailbox: PublicEmailAccount): PublicEmailAccount {
  if (!mailbox.avatarUrl) return mailbox;
  const base = mailbox.avatarUrl.split("?")[0];
  return { ...mailbox, avatarUrl: `${base}?v=${Date.now()}` };
}

interface MailboxProfileControlsProps {
  mailbox: PublicEmailAccount;
  isAdmin: boolean;
  onUpdated: (mailbox: PublicEmailAccount) => void;
  onError: (msg: string | null) => void;
  onNotify?: (msg: string) => void;
}

function MailboxProfileControls({
  mailbox,
  isAdmin,
  onUpdated,
  onError,
  onNotify,
}: MailboxProfileControlsProps) {
  const [displayName, setDisplayName] = useState(mailbox.displayName);
  const [includeSignature, setIncludeSignature] = useState(
    mailbox.includeAvatarSignature
  );
  const [loginEnabled, setLoginEnabled] = useState(mailbox.webmailLoginEnabled);
  const [newPassword, setNewPassword] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingLogin, setSavingLogin] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDisplayName(mailbox.displayName);
    setIncludeSignature(mailbox.includeAvatarSignature);
    setLoginEnabled(mailbox.webmailLoginEnabled);
  }, [
    mailbox.id,
    mailbox.displayName,
    mailbox.includeAvatarSignature,
    mailbox.webmailLoginEnabled,
  ]);

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!ALLOWED_AVATAR_TYPES.includes(file.type)) {
      onError("Profile picture must be a PNG, JPEG, or WebP image.");
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      onError("Profile picture must be 2 MB or smaller.");
      return;
    }
    onError(null);
    setUploadingAvatar(true);
    try {
      const form = new FormData();
      form.append("avatar", file);
      const res = await apiRequest<{ mailbox: PublicEmailAccount }>(
        `/api/mailboxes/${encodeURIComponent(mailbox.id)}/avatar`,
        {
          method: "POST",
          body: form,
        }
      );
      if (res.mailbox) {
        onUpdated(withCacheBust(res.mailbox));
        onNotify?.("Profile picture updated.");
      }
    } catch (err) {
      onError(
        err instanceof ApiError ? err.message : "Could not upload picture."
      );
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleRemoveAvatar = async () => {
    onError(null);
    setUploadingAvatar(true);
    try {
      const res = await apiRequest<{ mailbox: PublicEmailAccount }>(
        `/api/mailboxes/${encodeURIComponent(mailbox.id)}/avatar`,
        { method: "DELETE" }
      );
      if (res.mailbox) {
        onUpdated(res.mailbox);
        onNotify?.("Profile picture removed.");
      }
    } catch (err) {
      onError(
        err instanceof ApiError ? err.message : "Could not remove picture."
      );
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleSaveProfile = async () => {
    const trimmed = displayName.trim();
    if (!trimmed) {
      onError("Display name cannot be empty.");
      return;
    }
    onError(null);
    setSavingProfile(true);
    try {
      const res = await apiRequest<{ mailbox: PublicEmailAccount }>(
        `/api/mailboxes/${encodeURIComponent(mailbox.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            displayName: trimmed,
            includeAvatarSignature: includeSignature,
          }),
        }
      );
      if (res.mailbox) {
        onUpdated(
          res.mailbox.avatarUrl && mailbox.avatarUrl?.includes("?v=")
            ? { ...res.mailbox, avatarUrl: mailbox.avatarUrl }
            : res.mailbox
        );
        onNotify?.("Sender profile saved.");
      }
    } catch (err) {
      onError(
        err instanceof ApiError ? err.message : "Could not save profile."
      );
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSaveLogin = async () => {
    if (loginEnabled && !mailbox.hasWebmailPassword && newPassword.length < 8) {
      onError(
        "Set a dashboard login password of at least 8 characters before enabling direct sign-in."
      );
      return;
    }
    if (newPassword && newPassword.length < 8) {
      onError("Dashboard login password must be at least 8 characters.");
      return;
    }
    onError(null);
    setSavingLogin(true);
    try {
      const res = await apiRequest<{ mailbox: PublicEmailAccount }>(
        `/api/mailboxes/${encodeURIComponent(mailbox.id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            webmailLoginEnabled: loginEnabled,
            webmailPassword: newPassword || undefined,
          }),
        }
      );
      if (res.mailbox) {
        onUpdated(
          res.mailbox.avatarUrl && mailbox.avatarUrl?.includes("?v=")
            ? { ...res.mailbox, avatarUrl: mailbox.avatarUrl }
            : res.mailbox
        );
        setNewPassword("");
        onNotify?.(
          loginEnabled
            ? "Direct mailbox login settings saved."
            : "Direct mailbox login disabled and active sessions signed out."
        );
      }
    } catch (err) {
      onError(
        err instanceof ApiError
          ? err.message
          : "Could not update login settings."
      );
    } finally {
      setSavingLogin(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Avatar & Sender Profile */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-4">
        <Avatar
          name={mailbox.displayName}
          email={mailbox.emailAddress}
          avatarUrl={mailbox.avatarUrl}
          size="lg"
        />
        <div className="flex items-center gap-2 flex-wrap">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={handleAvatarUpload}
            className="hidden"
          />
          <button
            type="button"
            disabled={uploadingAvatar}
            onClick={() => fileRef.current?.click()}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            <Upload className="w-3.5 h-3.5" />
            {uploadingAvatar
              ? "Uploading..."
              : mailbox.avatarUrl
                ? "Replace photo"
                : "Upload photo"}
          </button>
          {mailbox.avatarUrl && (
            <button
              type="button"
              disabled={uploadingAvatar}
              onClick={handleRemoveAvatar}
              className="px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 rounded-lg disabled:opacity-50"
            >
              Remove
            </button>
          )}
          <span className="text-[11px] text-slate-500">
            PNG, JPEG, or WebP (max 2 MB)
          </span>
        </div>
      </div>

      <div className="grid sm:grid-cols-12 gap-3 items-end">
        <div className="sm:col-span-6">
          <label className="block text-[11px] font-medium text-slate-600 mb-1">
            Sender display name
          </label>
          <input
            type="text"
            autoComplete="off"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            maxLength={120}
            placeholder="Company Support"
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
          />
          {/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(displayName.trim()) && (
            <p className="text-[11px] text-amber-700 mt-1">
              Avoid using an email address as your display name — it causes
              duplicate sender labels and spam flags. Use a name like{" "}
              <span className="font-medium">Notice Team</span> or your business
              name.
            </p>
          )}
        </div>
        <div className="sm:col-span-6 flex items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
            <input
              type="checkbox"
              checked={includeSignature}
              onChange={(e) => setIncludeSignature(e.target.checked)}
              className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            Include photo &amp; name signature in sent emails
          </label>
          <button
            type="button"
            disabled={savingProfile}
            onClick={handleSaveProfile}
            className="px-3.5 py-2 text-xs font-medium bg-slate-900 text-white hover:bg-slate-800 rounded-lg disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {savingProfile ? "Saving..." : "Save profile"}
          </button>
        </div>
      </div>

      <p className="text-[11px] text-slate-500 leading-relaxed">
        Recipients see your display name and photo inside outgoing messages via
        the embedded signature. External inbox avatar circles (such as Gmail,
        Outlook, or Apple Mail) also rely on Gravatar, Google Workspace, or
        domain BIMI records.
      </p>

      {/* Direct Dashboard Login Credentials (Admin Only) */}
      {isAdmin && (
        <div className="pt-4 border-t border-slate-100 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
              <KeyRound className="w-3.5 h-3.5 text-slate-500" />
              Direct dashboard login
            </div>
            <span className="text-[11px] text-slate-500">
              {mailbox.webmailLoginEnabled && mailbox.hasWebmailPassword
                ? "Sign-in enabled"
                : "Sign-in disabled"}
            </span>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={loginEnabled}
              onChange={(e) => setLoginEnabled(e.target.checked)}
              className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            Allow signing in directly with {mailbox.emailAddress} (accesses only
            this mailbox)
          </label>
          <div className="grid sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-8">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                {mailbox.hasWebmailPassword
                  ? "New dashboard password (leave blank to keep current)"
                  : "Set dashboard password"}
              </label>
              <PasswordInput
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Min 8 characters (separate from IMAP/SMTP password)"
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>
            <div className="sm:col-span-4 flex justify-end">
              <button
                type="button"
                disabled={savingLogin}
                onClick={handleSaveLogin}
                className="w-full sm:w-auto px-3.5 py-2 text-xs font-medium bg-blue-700 text-white hover:bg-blue-800 rounded-lg disabled:opacity-50 whitespace-nowrap"
              >
                {savingLogin ? "Saving..." : "Save login access"}
              </button>
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            Disabling login or setting a new password immediately signs out any
            active session for this email account.
          </p>
        </div>
      )}
    </div>
  );
}

export function SettingsView({
  tenant,
  user,
  sessionScope,
  mailboxes,
  entitlement,
  usage,
  verificationTokenPreview,
  onEmailVerified,
  onOpenConnect,
  onMailboxUpdated,
  onDisconnectMailbox,
  onSyncMailbox,
  onSetPrimaryMailbox,
  onNotify,
}: SettingsViewProps) {
  const isMailboxSession = sessionScope === "mailbox";
  const [sessions, setSessions] = useState<PublicSession[]>([]);
  const [notifications, setNotifications] = useState<PublicNotification[]>([]);
  const [auditLogs, setAuditLogs] = useState<PublicAuditLog[]>([]);
  const [mailerStatus, setMailerStatus] = useState<{
    configured: boolean;
    provider: "resend" | "smtp" | "none";
    fromDomain: string | null;
  } | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [verifyToken, setVerifyToken] = useState(
    verificationTokenPreview || ""
  );
  const [verifyMsg, setVerifyMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadWorkspaceData = async () => {
    if (isMailboxSession) return;
    try {
      const [overview, sess] = await Promise.all([
        apiRequest<{
          notifications: PublicNotification[];
          auditLogs: PublicAuditLog[];
          mailerStatus?: {
            configured: boolean;
            provider: "resend" | "smtp" | "none";
            fromDomain: string | null;
          };
        }>("/api/workspace/overview"),
        apiRequest<{ sessions: PublicSession[] }>("/api/auth/sessions"),
      ]);
      setNotifications(overview.notifications);
      setAuditLogs(overview.auditLogs);
      if (overview.mailerStatus) setMailerStatus(overview.mailerStatus);
      setSessions(sess.sessions);
    } catch {
      // Keep UI clean if request fails
    }
  };

  useEffect(() => {
    void loadWorkspaceData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mailboxes.length, isMailboxSession]);

  const handleCopySlug = async () => {
    try {
      await navigator.clipboard.writeText(tenant.slug);
      onNotify?.("Workspace ID copied.");
    } catch {
      onErrorFallback("Could not copy automatically. Select the ID manually.");
    }
  };

  const onErrorFallback = (msg: string) => {
    setError(msg);
  };

  const handleVerifyEmail = async () => {
    setError(null);
    setVerifyMsg(null);
    try {
      const cleaned = verifyToken.replace(/\D/g, "");
      const res = await apiRequest<{ ok: boolean; user: PublicUser }>(
        "/api/auth/verify-email",
        {
          method: "POST",
          body: JSON.stringify(
            cleaned.length === 6
              ? { email: user.email, code: cleaned }
              : { token: verifyToken.trim() }
          ),
        }
      );
      onEmailVerified(res.user);
      setVerifyMsg("Your email address has been verified.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Verification failed.");
    }
  };

  const handleResendVerification = async () => {
    setError(null);
    setVerifyMsg(null);
    try {
      const res = await apiRequest<{
        verificationEmailSent?: boolean;
        verificationEmailWarning?: string;
        verificationCodePreview?: string;
      }>("/api/auth/resend-verification", { method: "POST" });
      if (res.verificationCodePreview) {
        setVerifyToken(res.verificationCodePreview);
      }
      if (res.verificationEmailSent) {
        setVerifyMsg(`A 6-digit confirmation code was sent to ${user.email}.`);
      } else if (res.verificationCodePreview) {
        setVerifyMsg("Preview mode: confirmation code filled in below.");
      } else {
        setVerifyMsg(
          res.verificationEmailWarning ||
            "Confirmation code generated. Configure outbound email env vars on the backend to deliver it."
        );
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not resend.");
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setBusyId(sessionId);
    try {
      await apiRequest(`/api/auth/sessions/${sessionId}`, { method: "DELETE" });
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
    } finally {
      setBusyId(null);
    }
  };

  const handleMarkRead = async (id: string) => {
    await apiRequest(`/api/workspace/notifications/${id}/read`, {
      method: "PATCH",
    });
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, isRead: true } : n))
    );
  };

  // Focused view for direct mailbox-scoped sessions
  if (isMailboxSession) {
    const activeMailbox = mailboxes[0];
    return (
      <div className="flex-1 overflow-y-auto bg-slate-50 p-6 lg:p-8">
        <div className="max-w-3xl mx-auto space-y-6">
          <div>
            <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
              Profile &amp; signature
            </h1>
            <p className="text-sm text-slate-500 mt-1">
              {activeMailbox?.emailAddress || user.email} · {tenant.name}
            </p>
          </div>

          {error && (
            <div className="px-4 py-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}

          {activeMailbox ? (
            <section className="bg-white border border-slate-200 rounded-xl p-6">
              <MailboxProfileControls
                mailbox={activeMailbox}
                isAdmin={false}
                onUpdated={onMailboxUpdated}
                onError={setError}
                onNotify={onNotify}
              />
            </section>
          ) : (
            <section className="bg-white border border-slate-200 rounded-xl p-8 text-center">
              <p className="text-sm text-slate-600">
                Mailbox details are unavailable.
              </p>
            </section>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 p-6 lg:p-8">
      <div className="max-w-4xl mx-auto space-y-8">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div>
            <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
              Settings &amp; connected accounts
            </h1>
            <p className="text-sm text-slate-500 mt-1">
              {tenant.name} ·{" "}
              {tenant.accountType === "business"
                ? "Business workspace"
                : "Individual workspace"}
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-600 bg-white border border-slate-200 rounded-lg px-3 py-1.5">
            <span className="text-slate-400">Workspace ID:</span>
            <span className="font-mono text-slate-800">{tenant.slug}</span>
            <button
              type="button"
              onClick={handleCopySlug}
              title="Copy workspace ID"
              aria-label="Copy workspace ID"
              className="p-1 text-slate-400 hover:text-slate-700 rounded"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {error && (
          <div className="px-4 py-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
            {error}
          </div>
        )}
        {verifyMsg && (
          <div className="px-4 py-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-800">
            {verifyMsg}
          </div>
        )}

        {/* Email verification notice */}
        {!user.emailVerifiedAt && (
          <section className="bg-white border border-amber-200 rounded-xl p-5 space-y-3">
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Verify your primary email address
                </h2>
                <p className="text-xs text-slate-600 mt-0.5">
                  Account status: pending verification for {user.email}.
                </p>
              </div>
                <button
                type="button"
                onClick={handleResendVerification}
                className="text-xs font-medium text-blue-700 hover:underline"
              >
                Resend code
              </button>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={verifyToken}
                onChange={(e) =>
                  setVerifyToken(e.target.value.replace(/\D/g, "").slice(0, 6))
                }
                placeholder="Enter 6-digit confirmation code"
                className="flex-1 px-3 py-2 text-sm font-mono tracking-[0.25em] tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
              <button
                type="button"
                onClick={handleVerifyEmail}
                className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 whitespace-nowrap"
              >
                Verify email
              </button>
            </div>
          </section>
        )}

        {/* Connected Email Accounts */}
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Connected email accounts
              </h2>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                {usage
                  ? `${usage.mailboxesCount} of ${usage.maxMailboxes} mailbox slots used (1 primary + up to ${Math.max(0, usage.maxMailboxes - 1)} additional business accounts).`
                  : "Manage your connected IMAP and SMTP accounts."}
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenConnect}
              disabled={Boolean(usage && usage.remainingMailboxes === 0)}
              className="px-3.5 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500 text-white rounded-lg flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              Connect account
            </button>
          </div>

          {mailboxes.length === 0 ? (
            <div className="p-8 text-center">
              <p className="text-sm font-medium text-slate-700">
                No email accounts connected yet
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Connect your existing cPanel, Google Workspace, Microsoft 365,
                or standard IMAP/SMTP mailbox.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {mailboxes.map((mb) => {
                const isExpanded = expandedId === mb.id;
                return (
                  <div key={mb.id} className="px-6 py-4 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="flex items-center gap-3 min-w-0">
                        <Avatar
                          name={mb.displayName}
                          email={mb.emailAddress}
                          avatarUrl={mb.avatarUrl}
                          size="md"
                        />
                        <div className="min-w-0">
                          <div className="flex items-baseline gap-2 flex-wrap">
                            <p className="text-sm font-semibold text-slate-900 truncate">
                              {mb.displayName}
                            </p>
                            <span className="text-xs text-slate-500">
                              {mb.emailAddress}
                            </span>
                            {mb.isPrimary && (
                              <span className="text-xs text-blue-700 font-medium">
                                Primary
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-mono tabular-nums text-slate-500 mt-0.5 truncate">
                            IMAP {mb.imapHost}:{mb.imapPort} (
                            {mb.imapEncryption.toUpperCase()}) · SMTP{" "}
                            {mb.smtpHost}:{mb.smtpPort} (
                            {mb.smtpEncryption.toUpperCase()})
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            Direct login:{" "}
                            {mb.webmailLoginEnabled && mb.hasWebmailPassword
                              ? "Enabled"
                              : "Disabled"}
                          </p>
                          {mb.lastError && (
                            <p className="text-xs text-red-600 mt-1">
                              {mb.lastError}
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 flex-wrap">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedId(isExpanded ? null : mb.id)
                          }
                          className="px-2.5 py-1.5 text-xs font-medium text-blue-700 border border-blue-200 bg-blue-50/60 hover:bg-blue-50 rounded-md whitespace-nowrap"
                        >
                          {isExpanded ? "Close" : "Profile & login"}
                        </button>
                        {!mb.isPrimary && (
                          <button
                            type="button"
                            onClick={() => onSetPrimaryMailbox(mb.id)}
                            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-md"
                          >
                            Set primary
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onSyncMailbox(mb.id)}
                          title="Sync folders"
                          className="p-1.5 rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onDisconnectMailbox(mb.id)}
                          title="Disconnect mailbox"
                          className="p-1.5 rounded-md border border-slate-200 text-slate-500 hover:text-red-600 hover:bg-red-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="pt-4 border-t border-slate-100 bg-slate-50/60 -mx-6 px-6 pb-2">
                        <MailboxProfileControls
                          mailbox={mb}
                          isAdmin={true}
                          onUpdated={onMailboxUpdated}
                          onError={setError}
                          onNotify={onNotify}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Subscription & Entitlements */}
        {entitlement && usage && (
          <section className="bg-white border border-slate-200 rounded-xl p-6">
            <h2 className="font-display text-base font-semibold text-slate-900">
              Subscription plan &amp; limits
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Plan limits are configured dynamically via the platform license
              cache.
            </p>
            <div className="grid sm:grid-cols-4 gap-6 mt-5 pt-5 border-t border-slate-100">
              <div>
                <p className="text-xs text-slate-500">Current plan</p>
                <p className="font-display text-lg font-semibold text-slate-900 capitalize mt-0.5">
                  {entitlement.planType}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500">License status</p>
                <p className="font-display text-lg font-semibold text-slate-900 capitalize mt-0.5">
                  {entitlement.effectiveStatus.replace("_", " ")}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Workspace users</p>
                <p className="font-mono tabular-nums text-lg font-semibold text-slate-900 mt-0.5">
                  {usage.usersCount} / {entitlement.maxUsers}
                </p>
              </div>
              <div>
                <p className="text-xs text-slate-500">Connected mailboxes</p>
                <p className="font-mono tabular-nums text-lg font-semibold text-slate-900 mt-0.5">
                  {usage.mailboxesCount} / {entitlement.maxMailboxes}
                </p>
              </div>
            </div>
          </section>
        )}

        {/* Signup Confirmation Email Delivery */}
        {mailerStatus && (
          <section className="bg-white border border-slate-200 rounded-xl p-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Signup confirmation email delivery
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Controls how 6-digit verification codes are emailed to new
                  registrants. Credentials are stored securely in server
                  environment variables.
                </p>
              </div>
              <span
                className={`text-xs font-medium whitespace-nowrap ${
                  mailerStatus.configured ? "text-emerald-700" : "text-amber-700"
                }`}
              >
                {mailerStatus.configured
                  ? `Active (${mailerStatus.provider.toUpperCase()}${mailerStatus.fromDomain ? ` · ${mailerStatus.fromDomain}` : ""})`
                  : "Not configured"}
              </span>
            </div>
            {!mailerStatus.configured && (
              <p className="text-xs text-slate-600 mt-3 pt-3 border-t border-slate-100 leading-relaxed">
                Set <span className="font-mono text-slate-800">SMTP_HOST</span>,{" "}
                <span className="font-mono text-slate-800">SMTP_PORT</span>,{" "}
                <span className="font-mono text-slate-800">SMTP_SECURE</span>,{" "}
                <span className="font-mono text-slate-800">SMTP_USER</span>,{" "}
                <span className="font-mono text-slate-800">SMTP_PASS</span>, and{" "}
                <span className="font-mono text-slate-800">EMAIL_FROM</span> in
                your Vercel project environment variables (or{" "}
                <span className="font-mono text-slate-800">RESEND_API_KEY</span>{" "}
                + <span className="font-mono text-slate-800">EMAIL_FROM</span>),
                then redeploy.
              </p>
            )}
          </section>
        )}

        {/* Active Sessions */}
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-slate-600" />
            <h2 className="font-display text-base font-semibold text-slate-900">
              Active sessions
            </h2>
          </div>
          <div className="divide-y divide-slate-100">
            {sessions.map((s) => (
              <div
                key={s.id}
                className="px-6 py-3.5 flex items-center justify-between gap-4 text-xs"
              >
                <div className="min-w-0">
                  <p className="text-slate-900 font-medium truncate">
                    {s.userAgent || "Web session"}
                    {s.isCurrent && (
                      <span className="ml-2 text-blue-700 font-semibold">
                        Current
                      </span>
                    )}
                  </p>
                  <p className="text-slate-500 font-mono tabular-nums mt-0.5">
                    {s.ipAddress || "Unknown IP"} · Last active{" "}
                    {formatFullDate(s.lastActiveAt)}
                  </p>
                </div>
                {!s.isCurrent && (
                  <button
                    type="button"
                    disabled={busyId === s.id}
                    onClick={() => handleRevokeSession(s.id)}
                    className="px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 rounded-md shrink-0"
                  >
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>

        {/* Notifications */}
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center gap-2">
            <Bell className="w-4 h-4 text-slate-600" />
            <h2 className="font-display text-base font-semibold text-slate-900">
              Notifications
            </h2>
          </div>
          {notifications.length === 0 ? (
            <p className="p-6 text-xs text-slate-500">No notifications yet.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {notifications.map((n) => (
                <div
                  key={n.id}
                  className="px-6 py-3.5 flex items-start justify-between gap-4 text-xs"
                >
                  <div>
                    <p
                      className={`text-slate-900 ${
                        n.isRead ? "font-medium" : "font-semibold"
                      }`}
                    >
                      {n.title}
                    </p>
                    <p className="text-slate-600 mt-0.5">{n.message}</p>
                    <p className="text-slate-400 font-mono tabular-nums mt-1">
                      {formatFullDate(n.createdAt)}
                    </p>
                  </div>
                  {!n.isRead && (
                    <button
                      type="button"
                      onClick={() => handleMarkRead(n.id)}
                      className="text-blue-700 hover:underline whitespace-nowrap shrink-0"
                    >
                      Mark read
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Security Audit Log */}
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200">
            <h2 className="font-display text-base font-semibold text-slate-900">
              Recent activity log
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Sensitive credentials and message contents are never recorded.
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="px-6 py-2.5 font-medium">Action</th>
                  <th className="px-4 py-2.5 font-medium">Outcome</th>
                  <th className="px-4 py-2.5 font-medium">IP</th>
                  <th className="px-6 py-2.5 font-medium text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td className="px-6 py-2.5 font-mono text-slate-800">
                      {log.action}
                    </td>
                    <td className="px-4 py-2.5 capitalize text-slate-600">
                      {log.outcome}
                    </td>
                    <td className="px-4 py-2.5 font-mono tabular-nums text-slate-500">
                      {log.ipAddress || "—"}
                    </td>
                    <td className="px-6 py-2.5 font-mono tabular-nums text-slate-500 text-right whitespace-nowrap">
                      {formatFullDate(log.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
