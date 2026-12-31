import React, { useRef, useState } from "react";
import { CheckCircle2, ImagePlus, Search, X, XCircle } from "lucide-react";
import { apiRequest, ApiError } from "../lib/api";
import { PasswordInput } from "./PasswordInput";
import type {
  ConnectionTestResult,
  DiscoveryResult,
  EncryptionMethod,
  PublicEmailAccount,
  PublicEntitlement,
  PublicFolder,
  PublicUsage,
} from "../shared/types";

interface ConnectAccountModalProps {
  onClose: () => void;
  onConnected: (payload: {
    mailbox: PublicEmailAccount;
    folders: PublicFolder[];
    entitlement: PublicEntitlement;
    usage: PublicUsage;
  }) => void;
}

const ALLOWED_AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

export function ConnectAccountModal({
  onClose,
  onConnected,
}: ConnectAccountModalProps) {
  const [tab, setTab] = useState<"auto" | "manual">("auto");
  const [emailAddress, setEmailAddress] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [providerLabel, setProviderLabel] = useState("");
  const [password, setPassword] = useState("");

  // Manual IMAP
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState("993");
  const [imapEncryption, setImapEncryption] =
    useState<EncryptionMethod>("ssl_tls");
  const [imapUsername, setImapUsername] = useState("");
  const [imapPassword, setImapPassword] = useState("");

  // Manual SMTP
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState("465");
  const [smtpEncryption, setSmtpEncryption] =
    useState<EncryptionMethod>("ssl_tls");
  const [smtpUsername, setSmtpUsername] = useState("");
  const [smtpPassword, setSmtpPassword] = useState("");

  const [sendTestEmail, setSendTestEmail] = useState(false);

  // Direct mailbox dashboard login (separate from IMAP/SMTP password)
  const [webmailLoginEnabled, setWebmailLoginEnabled] = useState(false);
  const [webmailPassword, setWebmailPassword] = useState("");

  // Optional sender profile picture & signature
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [avatarPreviewUrl, setAvatarPreviewUrl] = useState<string | null>(null);
  const [includeAvatarSignature, setIncludeAvatarSignature] = useState(true);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  const [discovering, setDiscovering] = useState(false);
  const [discoveryResult, setDiscoveryResult] =
    useState<DiscoveryResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleAvatarSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!ALLOWED_AVATAR_TYPES.includes(file.type)) {
      setError("Profile picture must be a PNG, JPEG, or WebP image.");
      e.target.value = "";
      return;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setError("Profile picture must be 2 MB or smaller.");
      e.target.value = "";
      return;
    }
    setError(null);
    if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
    setAvatarFile(file);
    setAvatarPreviewUrl(URL.createObjectURL(file));
  };

  const clearAvatarSelection = () => {
    if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
    setAvatarFile(null);
    setAvatarPreviewUrl(null);
    if (avatarInputRef.current) avatarInputRef.current.value = "";
  };

  const handleDiscover = async () => {
    setError(null);
    setTestResult(null);
    if (!emailAddress.trim()) {
      setError("Enter your email address first.");
      return;
    }
    setDiscovering(true);
    try {
      const res = await apiRequest<DiscoveryResult>("/api/mailboxes/discover", {
        method: "POST",
        body: JSON.stringify({ emailAddress: emailAddress.trim() }),
      });
      setDiscoveryResult(res);
      if (res.found) {
        setProviderLabel(res.providerLabel || "");
        setImapHost(res.imapHost || "");
        setImapPort(String(res.imapPort || 993));
        setImapEncryption(res.imapEncryption || "ssl_tls");
        setImapUsername(res.username || emailAddress.trim());
        setSmtpHost(res.smtpHost || "");
        setSmtpPort(String(res.smtpPort || 465));
        setSmtpEncryption(res.smtpEncryption || "ssl_tls");
        setSmtpUsername(res.username || emailAddress.trim());
        if (password) {
          setImapPassword(password);
          setSmtpPassword(password);
        }
      } else {
        setTab("manual");
        setImapUsername(emailAddress.trim());
        setSmtpUsername(emailAddress.trim());
      }
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Automatic discovery failed. Switch to Manual configuration."
      );
      setTab("manual");
    } finally {
      setDiscovering(false);
    }
  };

  const buildPayload = () => {
    const effectiveImapPass =
      tab === "auto" ? imapPassword || password : imapPassword;
    const effectiveSmtpPass =
      tab === "auto" ? smtpPassword || password : smtpPassword;
    return {
      emailAddress: emailAddress.trim(),
      displayName: displayName.trim() || emailAddress.split("@")[0] || "",
      providerLabel: providerLabel.trim() || undefined,
      imapHost: imapHost.trim(),
      imapPort: Number.parseInt(imapPort, 10) || 993,
      imapEncryption,
      imapUsername: (imapUsername || emailAddress).trim(),
      imapPassword: effectiveImapPass,
      smtpHost: smtpHost.trim(),
      smtpPort: Number.parseInt(smtpPort, 10) || 465,
      smtpEncryption,
      smtpUsername: (smtpUsername || emailAddress).trim(),
      smtpPassword: effectiveSmtpPass,
      webmailLoginEnabled,
      webmailPassword:
        webmailLoginEnabled && webmailPassword ? webmailPassword : undefined,
      includeAvatarSignature,
      sendTestEmail,
      testRecipient: emailAddress.trim(),
    };
  };

  const handleTest = async () => {
    setError(null);
    setTestResult(null);
    const payload = buildPayload();
    if (!payload.imapHost || !payload.smtpHost) {
      setError(
        "Discover settings first or fill in IMAP and SMTP hostnames manually."
      );
      return;
    }
    if (!payload.imapPassword || !payload.smtpPassword) {
      setError("Enter your email account password to test authentication.");
      return;
    }
    setTesting(true);
    try {
      const res = await apiRequest<ConnectionTestResult>("/api/mailboxes/test", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setTestResult(res);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Connection test failed."
      );
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const payload = buildPayload();
    if (!payload.imapHost || !payload.smtpHost) {
      setError(
        "Discover settings first or switch to Manual configuration to enter your mail servers."
      );
      return;
    }
    if (!payload.imapPassword || !payload.smtpPassword) {
      setError("Enter your mailbox password before connecting.");
      return;
    }
    if (webmailLoginEnabled && webmailPassword.length < 8) {
      setError(
        "Enter a dashboard login password of at least 8 characters to enable direct sign-in."
      );
      return;
    }
    setSaving(true);
    try {
      const res = await apiRequest<{
        mailbox: PublicEmailAccount;
        folders: PublicFolder[];
        entitlement: PublicEntitlement;
        usage: PublicUsage;
      }>("/api/mailboxes", {
        method: "POST",
        body: JSON.stringify(payload),
      });

      let finalMailbox = res.mailbox;
      if (avatarFile) {
        try {
          const form = new FormData();
          form.append("avatar", avatarFile);
          const avatarRes = await apiRequest<{ mailbox: PublicEmailAccount }>(
            `/api/mailboxes/${encodeURIComponent(res.mailbox.id)}/avatar`,
            {
              method: "POST",
              body: form,
            }
          );
          if (avatarRes.mailbox) {
            finalMailbox = {
              ...avatarRes.mailbox,
              avatarUrl: avatarRes.mailbox.avatarUrl
                ? `${avatarRes.mailbox.avatarUrl}?v=${Date.now()}`
                : null,
            };
          }
        } catch {
          // Account was saved; avatar can be uploaded from Settings if needed
        }
      }

      if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
      onConnected({
        ...res,
        mailbox: finalMailbox,
      });
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not save connected account."
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4">
      <div className="w-full max-w-2xl max-h-[92vh] bg-white rounded-xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
          <div>
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Connect an existing email account
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Credentials are encrypted on the server and never stored in the browser.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Mode Switch */}
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              onClick={() => setTab("auto")}
              className={`py-2 text-xs font-medium rounded-md transition-colors ${
                tab === "auto"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Automatic configuration
            </button>
            <button
              type="button"
              onClick={() => setTab("manual")}
              className={`py-2 text-xs font-medium rounded-md transition-colors ${
                tab === "manual"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Manual IMAP / SMTP
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700"
            >
              {error}
            </div>
          )}

          {/* Shared Email & Display Name */}
          <div className="grid sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Email address
              </label>
              <input
                type="email"
                required
                value={emailAddress}
                onChange={(e) => setEmailAddress(e.target.value)}
                placeholder="info@company.com"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Display name
              </label>
              <input
                type="text"
                autoComplete="off"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Company Support"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
              {/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(displayName.trim()) && (
                <p className="text-[11px] text-amber-700 mt-1">
                  Use a person or team name here, not an email address. Using
                  another email as the sender name can trigger spam filters.
                </p>
              )}
            </div>
          </div>

          {tab === "auto" ? (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Email account password or app password
                </label>
                <PasswordInput
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setImapPassword(e.target.value);
                    setSmtpPassword(e.target.value);
                  }}
                  placeholder="Enter mailbox password"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                />
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={handleDiscover}
                  disabled={discovering}
                  className="px-4 py-2 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 disabled:opacity-60 flex items-center gap-1.5"
                >
                  <Search className="w-3.5 h-3.5" />
                  {discovering ? "Detecting servers..." : "Detect settings"}
                </button>
                <button
                  type="button"
                  onClick={() => setTab("manual")}
                  className="text-xs font-medium text-blue-700 hover:underline"
                >
                  Enter manually instead
                </button>
              </div>

              {discoveryResult && (
                <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-1.5">
                  <p className="font-semibold text-slate-900">
                    {discoveryResult.found
                      ? `Detected: ${discoveryResult.providerLabel}`
                      : "Automatic detection did not find server settings"}
                  </p>
                  {discoveryResult.found && (
                    <div className="font-mono text-slate-600 space-y-0.5 tabular-nums">
                      <p>
                        IMAP: {imapHost}:{imapPort} ({imapEncryption.toUpperCase()})
                      </p>
                      <p>
                        SMTP: {smtpHost}:{smtpPort} ({smtpEncryption.toUpperCase()})
                      </p>
                    </div>
                  )}
                  {discoveryResult.notes && (
                    <p className="text-slate-500 pt-1">{discoveryResult.notes}</p>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-5">
              {/* IMAP */}
              <div className="space-y-3 pt-1">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Incoming mail (IMAP)
                  </h3>
                  <button
                    type="button"
                    onClick={() => {
                      setImapPort("993");
                      setImapEncryption("ssl_tls");
                    }}
                    className="text-[11px] text-blue-700 hover:underline"
                  >
                    Preset: 993 SSL/TLS
                  </button>
                </div>
                <div className="grid sm:grid-cols-12 gap-3">
                  <div className="sm:col-span-6">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Hostname
                    </label>
                    <input
                      type="text"
                      required
                      value={imapHost}
                      onChange={(e) => setImapHost(e.target.value)}
                      placeholder="mail.yourdomain.com"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Port
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      required
                      value={imapPort}
                      onChange={(e) => setImapPort(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="sm:col-span-4">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Encryption
                    </label>
                    <select
                      value={imapEncryption}
                      onChange={(e) =>
                        setImapEncryption(e.target.value as EncryptionMethod)
                      }
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-blue-600"
                    >
                      <option value="ssl_tls">SSL/TLS</option>
                      <option value="starttls">STARTTLS</option>
                      <option value="none">None</option>
                    </select>
                  </div>
                  <div className="sm:col-span-6">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Username
                    </label>
                    <input
                      type="text"
                      required
                      value={imapUsername}
                      onChange={(e) => setImapUsername(e.target.value)}
                      placeholder="info@company.com"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="sm:col-span-6">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Password
                    </label>
                    <PasswordInput
                      required
                      autoComplete="new-password"
                      value={imapPassword}
                      onChange={(e) => setImapPassword(e.target.value)}
                      placeholder="IMAP password"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                </div>
              </div>

              {/* SMTP */}
              <div className="space-y-3 pt-4 border-t border-slate-200">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <h3 className="text-xs font-semibold text-slate-900">
                    Outgoing mail (SMTP)
                  </h3>
                  <div className="flex items-center gap-3 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        setSmtpPort("465");
                        setSmtpEncryption("ssl_tls");
                      }}
                      className="text-blue-700 hover:underline"
                    >
                      465 SSL/TLS
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSmtpPort("587");
                        setSmtpEncryption("starttls");
                      }}
                      className="text-blue-700 hover:underline"
                    >
                      587 STARTTLS
                    </button>
                  </div>
                </div>
                <div className="grid sm:grid-cols-12 gap-3">
                  <div className="sm:col-span-6">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Hostname
                    </label>
                    <input
                      type="text"
                      required
                      value={smtpHost}
                      onChange={(e) => setSmtpHost(e.target.value)}
                      placeholder="mail.yourdomain.com"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Port
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      required
                      value={smtpPort}
                      onChange={(e) => setSmtpPort(e.target.value)}
                      className="w-full px-3 py-2 text-sm font-mono tabular-nums border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="sm:col-span-4">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Encryption
                    </label>
                    <select
                      value={smtpEncryption}
                      onChange={(e) =>
                        setSmtpEncryption(e.target.value as EncryptionMethod)
                      }
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-blue-600"
                    >
                      <option value="ssl_tls">SSL/TLS</option>
                      <option value="starttls">STARTTLS</option>
                      <option value="none">None</option>
                    </select>
                  </div>
                  <div className="sm:col-span-6">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Username
                    </label>
                    <input
                      type="text"
                      required
                      value={smtpUsername}
                      onChange={(e) => setSmtpUsername(e.target.value)}
                      placeholder="info@company.com"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="sm:col-span-6">
                    <label className="block text-[11px] text-slate-500 mb-1">
                      Password
                    </label>
                    <PasswordInput
                      required
                      autoComplete="new-password"
                      value={smtpPassword}
                      onChange={(e) => setSmtpPassword(e.target.value)}
                      placeholder="SMTP password"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Profile Picture & Outgoing Signature */}
          <div className="pt-4 border-t border-slate-200 space-y-3">
            <h3 className="text-xs font-semibold text-slate-900">
              Profile picture &amp; sender signature
            </h3>
            <div className="flex items-center gap-4 flex-wrap">
              {avatarPreviewUrl ? (
                <img
                  src={avatarPreviewUrl}
                  alt="Selected profile picture preview"
                  className="w-12 h-12 rounded-full object-cover border border-slate-200 bg-slate-100 shrink-0"
                />
              ) : (
                <div className="w-12 h-12 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-400 shrink-0">
                  <ImagePlus className="w-5 h-5" />
                </div>
              )}
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  ref={avatarInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleAvatarSelected}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => avatarInputRef.current?.click()}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg"
                >
                  {avatarFile ? "Change photo" : "Upload photo"}
                </button>
                {avatarFile && (
                  <button
                    type="button"
                    onClick={clearAvatarSelection}
                    className="px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:text-red-600"
                  >
                    Remove
                  </button>
                )}
                <p className="w-full text-[11px] text-slate-500">
                  Optional PNG, JPEG, or WebP (max 2 MB).
                </p>
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
              <input
                type="checkbox"
                checked={includeAvatarSignature}
                onChange={(e) => setIncludeAvatarSignature(e.target.checked)}
                className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              Include photo and display name signature in outgoing emails
            </label>
          </div>

          {/* Direct Dashboard Login */}
          <div className="pt-4 border-t border-slate-200 space-y-3">
            <div>
              <h3 className="text-xs font-semibold text-slate-900">
                Direct dashboard login
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Let a team member sign in using this email address to access
                only this mailbox. Uses a separate password from IMAP/SMTP.
              </p>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={webmailLoginEnabled}
                onChange={(e) => setWebmailLoginEnabled(e.target.checked)}
                className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              Allow this email account to sign in directly to MailHarbor
            </label>
            {webmailLoginEnabled && (
              <div>
                <label className="block text-[11px] text-slate-600 mb-1">
                  Dashboard login password
                </label>
                <PasswordInput
                  required={webmailLoginEnabled}
                  minLength={8}
                  autoComplete="new-password"
                  value={webmailPassword}
                  onChange={(e) => setWebmailPassword(e.target.value)}
                  placeholder="Min 8 characters (separate from mail server password)"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                />
              </div>
            )}
          </div>

          {/* Optional Test Email Checkbox */}
          <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={sendTestEmail}
              onChange={(e) => setSendTestEmail(e.target.checked)}
              className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            Send a verification test email to this address when testing SMTP
          </label>

          {/* Test Results */}
          {testResult && (
            <div
              className={`p-4 rounded-lg border text-xs space-y-2 ${
                testResult.ok
                  ? "bg-emerald-50 border-emerald-200 text-emerald-900"
                  : "bg-red-50 border-red-200 text-red-900"
              }`}
            >
              <p className="font-semibold">{testResult.summary}</p>
              <div className="space-y-1.5">
                {testResult.steps.map((step, i) => (
                  <div key={i} className="flex items-start gap-2">
                    {step.status === "passed" ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 mt-0.5 shrink-0" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-red-600 mt-0.5 shrink-0" />
                    )}
                    <div>
                      <span className="font-medium">{step.name}</span>
                      {step.latencyMs !== undefined && (
                        <span className="text-[11px] font-mono tabular-nums opacity-70 ml-1.5">
                          {step.latencyMs}ms
                        </span>
                      )}
                      <p className="opacity-85">{step.message}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Footer Buttons */}
          <div className="pt-4 border-t border-slate-200 flex items-center justify-between gap-2 flex-wrap">
            <button
              type="button"
              onClick={handleTest}
              disabled={testing || saving}
              className="px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg disabled:opacity-50"
            >
              {testing ? "Testing connection..." : "Test connection"}
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || testing}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
              >
                {saving ? "Verifying & saving..." : "Save account"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
