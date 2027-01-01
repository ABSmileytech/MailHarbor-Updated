import React, { useEffect, useState } from "react";
import { ShieldCheck, KeyRound, Copy, RefreshCw, ShieldOff } from "lucide-react";
import { apiRequest, ApiError } from "../lib/api";
import type { PublicTwoFactorStatus } from "../shared/types";

interface SecurityViewProps {
  onNotify: (msg: string) => void;
}

interface SessionItem {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  lastActiveAt: string;
  isCurrent: boolean;
}

export function SecurityView({ onNotify }: SecurityViewProps) {
  const [status, setStatus] = useState<PublicTwoFactorStatus | null>(null);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [setupData, setSetupData] = useState<{
    secret: string;
    otpAuthUri?: string;
    qrCodeDataUrl: string;
  } | null>(null);
  const [setupMethod, setSetupMethod] = useState<"qr" | "key">("qr");
  const [verifyCode, setVerifyCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [stepUpPassword, setStepUpPassword] = useState("");
  const [stepUpCode, setStepUpCode] = useState("");
  const [showDisable, setShowDisable] = useState(false);
  const [showRegen, setShowRegen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const [tfRes, sessRes] = await Promise.all([
        apiRequest<{ status: PublicTwoFactorStatus }>("/api/2fa/status"),
        apiRequest<{ sessions: SessionItem[] }>("/api/auth/sessions"),
      ]);
      setStatus(tfRes.status);
      setSessions(sessRes.sessions);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not load security settings."
      );
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const startSetup = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        secret: string;
        otpAuthUri?: string;
        qrCodeDataUrl: string;
      }>("/api/2fa/setup", { method: "POST" });
      setSetupData(res);
      setSetupMethod("qr");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start 2FA setup.");
    } finally {
      setBusy(false);
    }
  };

  const confirmEnable = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        enabled: boolean;
        recoveryCodes: string[];
        remainingRecoveryCodes: number;
      }>("/api/2fa/enable", {
        method: "POST",
        body: JSON.stringify({ code: verifyCode }),
      });
      setSetupData(null);
      setVerifyCode("");
      setRecoveryCodes(res.recoveryCodes);
      onNotify("Two-factor authentication enabled.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Verification failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiRequest("/api/2fa/disable", {
        method: "POST",
        body: JSON.stringify({ password: stepUpPassword, code: stepUpCode }),
      });
      setShowDisable(false);
      setStepUpPassword("");
      setStepUpCode("");
      setRecoveryCodes(null);
      onNotify("Two-factor authentication disabled.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not disable 2FA.");
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        recoveryCodes: string[];
        remainingRecoveryCodes: number;
      }>("/api/2fa/recovery-codes/regenerate", {
        method: "POST",
        body: JSON.stringify({ password: stepUpPassword, code: stepUpCode }),
      });
      setRecoveryCodes(res.recoveryCodes);
      setShowRegen(false);
      setStepUpPassword("");
      setStepUpCode("");
      onNotify("New backup recovery codes generated.");
      await load();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not regenerate codes."
      );
    } finally {
      setBusy(false);
    }
  };

  const revokeSession = async (id: string) => {
    try {
      await apiRequest(`/api/auth/sessions/${id}`, { method: "DELETE" });
      setSessions((prev) => prev.filter((s) => s.id !== id));
      onNotify("Session revoked.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not revoke session.");
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 dark:bg-slate-950 p-6 lg:p-8">
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
            Security & Two-Factor Authentication
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
          Available on every plan from Free to Enterprise. Protect your account
          with a TOTP authenticator app and single-use backup recovery codes.
        </p>
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {/* 2FA Card */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div
                className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                  status?.enabled
                    ? "bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300"
                    : "bg-slate-100 dark:bg-slate-800 text-slate-500"
                }`}
              >
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Authenticator App (TOTP)
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {status?.enabled
                    ? `Enabled · ${status.remainingRecoveryCodes} backup recovery code(s) remaining`
                    : "Not enabled"}
                </p>
              </div>
            </div>

            {!status?.enabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={startSetup}
                className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium inline-flex items-center gap-1.5"
              >
                <KeyRound className="w-3.5 h-3.5" />
                {setupData ? "Generate new key" : "Enable 2FA"}
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowRegen((v) => !v);
                    setShowDisable(false);
                  }}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Regenerate codes
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowDisable((v) => !v);
                    setShowRegen(false);
                  }}
                  className="px-3 py-1.5 rounded-lg border border-red-200 dark:border-red-900/60 text-xs font-medium text-red-600 dark:text-red-400 inline-flex items-center gap-1"
                >
                  <ShieldOff className="w-3.5 h-3.5" />
                  Disable
                </button>
              </div>
            )}
          </div>

          {setupData && (
            <form
              onSubmit={confirmEnable}
              className="border-t border-slate-200 dark:border-slate-800 pt-5 space-y-4"
            >
              <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-0.5 bg-slate-50 dark:bg-slate-950 text-xs">
                <button
                  type="button"
                  onClick={() => setSetupMethod("qr")}
                  className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                    setupMethod === "qr"
                      ? "bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs"
                      : "text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  }`}
                >
                  Scan QR code
                </button>
                <button
                  type="button"
                  onClick={() => setSetupMethod("key")}
                  className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                    setupMethod === "key"
                      ? "bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs"
                      : "text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  }`}
                >
                  Authentication key
                </button>
              </div>

              <div className="flex flex-col sm:flex-row gap-5 items-start">
                {setupMethod === "qr" && (
                  <img
                    src={setupData.qrCodeDataUrl}
                    alt="2FA QR Code"
                    className="w-40 h-40 rounded-lg border border-slate-200 bg-white p-1 shrink-0"
                  />
                )}
                <div className="space-y-3 flex-1 min-w-0">
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {setupMethod === "qr"
                      ? "Scan this QR code with Google Authenticator, Authy, 1Password, or Microsoft Authenticator. You can also copy the authentication key below."
                      : "Enter this authentication key manually into your authenticator app (Time-based / TOTP, 6 digits, 30 seconds)."}
                  </p>
                  <div className="flex items-stretch gap-2">
                    <code className="flex-1 px-3 py-2 rounded-lg bg-slate-100 dark:bg-slate-950 font-mono text-xs break-all select-all text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-800">
                      {setupData.secret}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(setupData.secret);
                        onNotify("Authentication key copied.");
                      }}
                      className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 shrink-0"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      Copy key
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <input
                      type="text"
                      required
                      inputMode="numeric"
                      maxLength={6}
                      value={verifyCode}
                      onChange={(e) =>
                        setVerifyCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                      }
                      placeholder="6-digit code"
                      className="w-36 px-3 py-2 text-sm font-mono tracking-widest rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-medium"
                    >
                      Verify & activate
                    </button>
                  </div>
                </div>
              </div>
            </form>
          )}

          {recoveryCodes && (
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                  Save these backup recovery codes somewhere safe (shown once)
                </p>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(recoveryCodes.join("\n"));
                    onNotify("Recovery codes copied.");
                  }}
                  className="px-2.5 py-1 rounded bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-800 text-[11px] font-medium inline-flex items-center gap-1"
                >
                  <Copy className="w-3 h-3" />
                  Copy all
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {recoveryCodes.map((code) => (
                  <code
                    key={code}
                    className="px-2.5 py-1.5 rounded bg-white dark:bg-slate-950 border border-emerald-200 dark:border-emerald-900 text-xs font-mono text-center text-slate-900 dark:text-slate-100"
                  >
                    {code}
                  </code>
                ))}
              </div>
            </div>
          )}

          {(showDisable || showRegen) && (
            <form
              onSubmit={showDisable ? handleDisable : handleRegenerate}
              className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-3"
            >
              <p className="text-xs font-medium text-slate-700 dark:text-slate-200">
                {showDisable
                  ? "Verify your password and authenticator (or recovery) code to disable 2FA:"
                  : "Verify your password and current authenticator code to regenerate recovery codes:"}
              </p>
              <div className="grid sm:grid-cols-2 gap-3">
                <input
                  type="password"
                  required
                  placeholder="Current password"
                  value={stepUpPassword}
                  onChange={(e) => setStepUpPassword(e.target.value)}
                  className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
                <input
                  type="text"
                  required
                  placeholder={showDisable ? "6-digit code or XXXX-XXXX" : "6-digit authenticator code"}
                  value={stepUpCode}
                  onChange={(e) => setStepUpCode(e.target.value)}
                  className="px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  className={`px-4 py-2 rounded-lg text-white text-xs font-medium ${
                    showDisable
                      ? "bg-red-600 hover:bg-red-700"
                      : "bg-blue-700 hover:bg-blue-800"
                  }`}
                >
                  {showDisable ? "Confirm disable 2FA" : "Generate new codes"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowDisable(false);
                    setShowRegen(false);
                  }}
                  className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>

        {/* Active sessions */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Active Sessions
          </h2>
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {sessions.map((s) => (
              <div
                key={s.id}
                className="py-3 flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-900 dark:text-slate-100 truncate">
                    {s.userAgent || "Browser session"}
                    {s.isCurrent ? " (Current)" : ""}
                  </p>
                  <p className="text-slate-500 font-mono mt-0.5">
                    {s.ipAddress || "Unknown IP"}
                  </p>
                </div>
                {!s.isCurrent && (
                  <button
                    type="button"
                    onClick={() => revokeSession(s.id)}
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-red-600"
                  >
                    Revoke
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
