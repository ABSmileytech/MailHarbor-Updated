import React, { useEffect, useState } from "react";
import { ArrowRight, CheckCircle2, Mail, ShieldCheck } from "lucide-react";
import { apiRequest, ApiError, setSessionToken } from "../lib/api";
import { PasswordInput } from "./PasswordInput";
import { PWAInstallButton } from "./PWAInstallButton";
import type {
  PublicEntitlement,
  PublicTenant,
  PublicUsage,
  PublicUser,
  SessionScope,
} from "../shared/types";

type AuthMode =
  | "login"
  | "2fa"
  | "register"
  | "verify"
  | "forgot"
  | "reset"
  | "invite";

interface AuthResult {
  sessionToken?: string;
  requiresTwoFactor?: boolean;
  challengeToken?: string;
  sessionScope?: SessionScope;
  scopedMailboxId?: string | null;
  user?: PublicUser;
  tenant?: PublicTenant;
  entitlement?: PublicEntitlement;
  usage?: PublicUsage;
  verificationEmailSent?: boolean;
  verificationEmailWarning?: string;
  verificationCodePreview?: string;
}

interface AuthScreenProps {
  onAuthenticated: (result: {
    sessionToken?: string;
    sessionScope?: SessionScope;
    scopedMailboxId?: string | null;
    user: PublicUser;
    tenant: PublicTenant;
    entitlement: PublicEntitlement;
    usage: PublicUsage;
    verificationEmailSent?: boolean;
    verificationEmailWarning?: string;
    verificationCodePreview?: string;
  }) => void;
}

export function AuthScreen({ onAuthenticated }: AuthScreenProps) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [loginAs, setLoginAs] = useState<SessionScope>("user");
  const [workspaceSlug, setWorkspaceSlug] = useState("");
  const [accountType, setAccountType] = useState<"individual" | "business">(
    "business"
  );
  const [fullName, setFullName] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmationCode, setConfirmationCode] = useState("");
  const [challengeToken, setChallengeToken] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [inviteToken, setInviteToken] = useState("");
  const [inviteInfo, setInviteInfo] = useState<{
    email: string;
    role: string;
    workspaceName: string;
    assignedMailboxCount: number;
  } | null>(null);
  const [pendingAuth, setPendingAuth] = useState<AuthResult | null>(null);
  const [resendingCode, setResendingCode] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("invite")?.trim();
    if (!token) return;
    setInviteToken(token);
    setMode("invite");
    apiRequest<{
      invitation: {
        email: string;
        role: string;
        workspaceName: string;
        assignedMailboxCount: number;
      };
    }>("/api/auth/invitations/inspect", {
      method: "POST",
      body: JSON.stringify({ token }),
    })
      .then((res) => {
        setInviteInfo(res.invitation);
        setEmail(res.invitation.email);
      })
      .catch((err) => {
        setError(
          err instanceof ApiError
            ? err.message
            : "This invitation link is invalid or expired."
        );
      });
  }, []);

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
    setNotice(null);
  };

  const handleResendCode = async () => {
    setError(null);
    setNotice(null);
    setResendingCode(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        verificationEmailSent?: boolean;
        verificationEmailWarning?: string;
        verificationCodePreview?: string;
      }>("/api/auth/resend-verification", { method: "POST" });

      if (res.verificationCodePreview) {
        setConfirmationCode(res.verificationCodePreview);
        setNotice(
          res.verificationEmailSent
            ? "A new 6-digit confirmation code was emailed to you."
            : "No outbound mail server is configured in preview — your 6-digit code has been filled in below."
        );
      } else if (res.verificationEmailSent) {
        setNotice("A new 6-digit confirmation code was sent to your email.");
      } else {
        setNotice(
          res.verificationEmailWarning ||
            "A new code was generated, but outbound email is not configured on the server."
        );
      }
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not resend confirmation code."
      );
    } finally {
      setResendingCode(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);

    try {
      if (mode === "login") {
        const res = await apiRequest<AuthResult>("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({
            email,
            password,
            loginAs,
            workspaceSlug:
              loginAs === "mailbox" && workspaceSlug.trim()
                ? workspaceSlug.trim()
                : undefined,
          }),
        });
        if (res.requiresTwoFactor && res.challengeToken) {
          setChallengeToken(res.challengeToken);
          setTwoFactorCode("");
          setMode("2fa");
          setNotice("Enter the 6-digit code from your authenticator app or a backup recovery code.");
        } else if (res.sessionToken && res.user && res.tenant && res.entitlement && res.usage) {
          setSessionToken(res.sessionToken);
          onAuthenticated({
            ...res,
            user: res.user,
            tenant: res.tenant,
            entitlement: res.entitlement,
            usage: res.usage,
          });
        }
      } else if (mode === "2fa") {
        const res = await apiRequest<AuthResult>("/api/auth/login/2fa", {
          method: "POST",
          body: JSON.stringify({
            challengeToken,
            code: twoFactorCode.trim(),
          }),
        });
        if (res.sessionToken && res.user && res.tenant && res.entitlement && res.usage) {
          setSessionToken(res.sessionToken);
          onAuthenticated({
            ...res,
            user: res.user,
            tenant: res.tenant,
            entitlement: res.entitlement,
            usage: res.usage,
          });
        }
      } else if (mode === "invite") {
        const res = await apiRequest<AuthResult>("/api/auth/invitations/accept", {
          method: "POST",
          body: JSON.stringify({
            token: inviteToken,
            fullName,
            password,
          }),
        });
        if (res.sessionToken && res.user && res.tenant && res.entitlement && res.usage) {
          window.history.replaceState({}, "", "/");
          setSessionToken(res.sessionToken);
          onAuthenticated({
            ...res,
            user: res.user,
            tenant: res.tenant,
            entitlement: res.entitlement,
            usage: res.usage,
          });
        }
      } else if (mode === "register") {
        const res = await apiRequest<AuthResult>("/api/auth/register", {
          method: "POST",
          body: JSON.stringify({
            fullName,
            email,
            password,
            accountType,
            workspaceName: accountType === "business" ? workspaceName : undefined,
          }),
        });
        if (res.sessionToken) setSessionToken(res.sessionToken);
        setPendingAuth(res);
        setConfirmationCode(res.verificationCodePreview || "");
        setMode("verify");
        if (res.verificationEmailSent) {
          setNotice(
            `We sent a 6-digit confirmation code to ${res.user?.email}. Enter it below to verify your account.`
          );
        } else if (res.verificationCodePreview) {
          setNotice(
            "Preview mode: outbound email isn't configured yet, so your 6-digit confirmation code is filled in below."
          );
        } else {
          setNotice(
            res.verificationEmailWarning ||
              "Your account was created, but outbound email isn't configured on the server yet. You can verify later from Settings."
          );
        }
      } else if (mode === "verify") {
        const res = await apiRequest<{ ok: boolean; user: PublicUser }>(
          "/api/auth/verify-email",
          {
            method: "POST",
            body: JSON.stringify({
              email: pendingAuth?.user?.email || email,
              code: confirmationCode.replace(/\D/g, ""),
            }),
          }
        );
        if (pendingAuth && pendingAuth.tenant && pendingAuth.entitlement && pendingAuth.usage) {
          onAuthenticated({
            ...pendingAuth,
            user: res.user,
            tenant: pendingAuth.tenant,
            entitlement: pendingAuth.entitlement,
            usage: pendingAuth.usage,
          });
        } else {
          setNotice("Email verified. Please sign in.");
          setMode("login");
        }
      } else if (mode === "forgot") {
        const res = await apiRequest<{
          ok: boolean;
          message: string;
          resetTokenPreview?: string;
        }>("/api/auth/forgot-password", {
          method: "POST",
          body: JSON.stringify({ email }),
        });
        if (res.resetTokenPreview) {
          setResetToken(res.resetTokenPreview);
          setNotice(
            "Reset token generated. Use the form below to choose a new password."
          );
          setMode("reset");
        } else {
          setNotice(res.message);
        }
      } else if (mode === "reset") {
        const res = await apiRequest<{ ok: boolean; message: string }>(
          "/api/auth/reset-password",
          {
            method: "POST",
            body: JSON.stringify({ token: resetToken, password: newPassword }),
          }
        );
        setNotice(res.message);
        setMode("login");
        setPassword("");
      }
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Unable to complete request. Please try again."
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 grid lg:grid-cols-12">
      {/* Left Brand & Architecture Panel */}
      <div className="hidden lg:flex lg:col-span-5 bg-slate-900 text-slate-100 p-12 flex-col justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-blue-600 flex items-center justify-center">
              <Mail className="w-5 h-5 text-white" />
            </div>
            <span className="font-display text-xl font-semibold tracking-tight text-white">
              MailHarbor
            </span>
          </div>

          <h1 className="font-display text-3xl font-semibold tracking-tight text-white mt-14 leading-tight max-w-md [text-wrap:balance]">
            One clean workspace for every existing business mailbox.
          </h1>
          <p className="text-slate-300 mt-4 text-sm leading-relaxed max-w-md">
            Connect your cPanel, custom domain, Google Workspace, Microsoft 365,
            or standard IMAP and SMTP accounts without moving your mail host.
          </p>

          <div className="mt-10 space-y-5 border-t border-slate-800 pt-8 max-w-md">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="w-4 h-4 text-blue-400 mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-medium text-white">
                  Multiple accounts, strict sending isolation
                </p>
                <p className="text-xs text-slate-400 mt-0.5">
                  Switch seamlessly between info@, support@, and accounts@ while
                  each reply routes through its own SMTP configuration.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <ShieldCheck className="w-4 h-4 text-blue-400 mt-0.5 shrink-0" />
              <div>
                <p className="text-sm font-medium text-white">
                  Server-side encrypted credentials
                </p>
                <p className="text-xs text-slate-400 mt-0.5">
                  Mail passwords are encrypted at rest on the backend and are
                  never exposed to browser storage.
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-3">
          <PWAInstallButton variant="banner" />
          <p className="text-xs text-slate-500">
            Free starter workspace includes 1 primary user and up to 4 connected
            email accounts.
          </p>
        </div>
      </div>

      {/* Right Auth Form Panel */}
      <div className="lg:col-span-7 flex items-center justify-center p-6 sm:p-10">
        <div className="w-full max-w-md">
          <div className="lg:hidden flex items-center justify-between gap-2.5 mb-8">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-blue-700 flex items-center justify-center">
                <Mail className="w-4 h-4 text-white" />
              </div>
              <span className="font-display text-lg font-semibold text-slate-900">
                MailHarbor
              </span>
            </div>
            <PWAInstallButton variant="compact" />
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-8">
            <div className="mb-6">
              <h2 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
                {mode === "login" &&
                  (loginAs === "mailbox"
                    ? "Sign in to your mailbox"
                    : "Sign in to your workspace")}
                {mode === "2fa" && "Two-factor verification"}
                {mode === "invite" && "Accept workspace invitation"}
                {mode === "register" && "Create your workspace"}
                {mode === "verify" && "Confirm your email"}
                {mode === "forgot" && "Reset your password"}
                {mode === "reset" && "Set a new password"}
              </h2>
              <p className="text-sm text-slate-500 mt-1">
                {mode === "login" &&
                  (loginAs === "mailbox"
                    ? "Use the email address and dashboard password set by your workspace admin."
                    : "Access your connected business mailboxes.")}
                {mode === "2fa" &&
                  "Enter your 6-digit authenticator code or a single-use backup recovery code."}
                {mode === "invite" &&
                  (inviteInfo
                    ? `You've been invited to join ${inviteInfo.workspaceName} as ${inviteInfo.role}.`
                    : "Set up your account to join your team workspace.")}
                {mode === "register" &&
                  "Start on the free plan with up to 4 connected email accounts."}
                {mode === "verify" &&
                  `Enter the 6-digit code for ${pendingAuth?.user?.email || email}.`}
                {mode === "forgot" &&
                  "Enter your registered email to issue a reset token."}
                {mode === "reset" &&
                  "Paste your reset token and choose a strong password."}
              </p>
            </div>

            {mode === "login" && (
              <div
                className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg mb-5"
                role="tablist"
                aria-label="Sign-in account type"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={loginAs === "user"}
                  onClick={() => {
                    setLoginAs("user");
                    setError(null);
                  }}
                  className={`py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    loginAs === "user"
                      ? "bg-white text-slate-900 shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Workspace Admin
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={loginAs === "mailbox"}
                  onClick={() => {
                    setLoginAs("mailbox");
                    setError(null);
                  }}
                  className={`py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    loginAs === "mailbox"
                      ? "bg-white text-slate-900 shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Email Account
                </button>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="mb-5 px-3.5 py-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700"
              >
                {error}
              </div>
            )}
            {notice && (
              <div
                role="status"
                className="mb-5 px-3.5 py-2.5 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-800"
              >
                {notice}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === "register" && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1.5">
                      Account type
                    </label>
                    <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
                      <button
                        type="button"
                        onClick={() => setAccountType("business")}
                        className={`py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                          accountType === "business"
                            ? "bg-white text-slate-900 shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        Business workspace
                      </button>
                      <button
                        type="button"
                        onClick={() => setAccountType("individual")}
                        className={`py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                          accountType === "individual"
                            ? "bg-white text-slate-900 shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        Individual user
                      </button>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="auth-full-name"
                      className="block text-xs font-medium text-slate-700 mb-1.5"
                    >
                      Full name
                    </label>
                    <input
                      id="auth-full-name"
                      type="text"
                      required
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Ada Lovelace"
                      className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                    />
                  </div>

                  {accountType === "business" && (
                    <div>
                      <label
                        htmlFor="auth-workspace"
                        className="block text-xs font-medium text-slate-700 mb-1.5"
                      >
                        Business or organization name
                      </label>
                      <input
                        id="auth-workspace"
                        type="text"
                        required
                        value={workspaceName}
                        onChange={(e) => setWorkspaceName(e.target.value)}
                        placeholder="Northwind Logistics Ltd"
                        className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                      />
                    </div>
                  )}
                </>
              )}

              {(mode === "login" || mode === "register" || mode === "forgot") && (
                <div>
                  <label
                    htmlFor="auth-email"
                    className="block text-xs font-medium text-slate-700 mb-1.5"
                  >
                    Email address
                  </label>
                  <input
                    id="auth-email"
                    type="email"
                    required
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={
                      mode === "login" && loginAs === "mailbox"
                        ? "support@company.com"
                        : "you@company.com"
                    }
                    className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                </div>
              )}

              {(mode === "login" || mode === "register") && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="auth-password"
                      className="block text-xs font-medium text-slate-700"
                    >
                      {mode === "login" && loginAs === "mailbox"
                        ? "Mailbox dashboard password"
                        : "Password"}
                    </label>
                    {mode === "login" && loginAs === "user" && (
                      <button
                        type="button"
                        onClick={() => switchMode("forgot")}
                        className="text-xs font-medium text-blue-700 hover:underline"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <PasswordInput
                    id="auth-password"
                    required
                    autoComplete={
                      mode === "login" ? "current-password" : "new-password"
                    }
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={
                      mode === "register"
                        ? "Min 10 chars, upper, lower & number"
                        : "Enter your password"
                    }
                    className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                </div>
              )}

              {mode === "login" && loginAs === "mailbox" && (
                <div>
                  <label
                    htmlFor="auth-workspace-slug"
                    className="block text-xs font-medium text-slate-700 mb-1.5"
                  >
                    Workspace ID{" "}
                    <span className="text-slate-400 font-normal">
                      (optional)
                    </span>
                  </label>
                  <input
                    id="auth-workspace-slug"
                    type="text"
                    value={workspaceSlug}
                    onChange={(e) => setWorkspaceSlug(e.target.value)}
                    placeholder="northwind-logistics-abc123"
                    className="w-full px-3.5 py-2.5 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Only needed if more than one organization uses this email
                    address. Ask your workspace admin if you don&apos;t have it.
                  </p>
                </div>
              )}

              {mode === "verify" && (
                <div>
                  <label
                    htmlFor="verify-code"
                    className="block text-xs font-medium text-slate-700 mb-1.5"
                  >
                    6-digit confirmation code
                  </label>
                  <input
                    id="verify-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    required
                    value={confirmationCode}
                    onChange={(e) =>
                      setConfirmationCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                    }
                    placeholder="123456"
                    className="w-full px-3.5 py-3 text-center text-xl font-mono tracking-[0.45em] tabular-nums bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                  <div className="flex items-center justify-between mt-2.5 text-xs">
                    <button
                      type="button"
                      disabled={resendingCode}
                      onClick={handleResendCode}
                      className="font-medium text-blue-700 hover:underline disabled:opacity-50"
                    >
                      {resendingCode ? "Sending..." : "Resend code"}
                    </button>
                    <span className="text-slate-400">Expires in 15 minutes</span>
                  </div>
                </div>
              )}

              {mode === "reset" && (
                <>
                  <div>
                    <label
                      htmlFor="reset-token"
                      className="block text-xs font-medium text-slate-700 mb-1.5"
                    >
                      Reset token
                    </label>
                    <input
                      id="reset-token"
                      type="text"
                      required
                      value={resetToken}
                      onChange={(e) => setResetToken(e.target.value)}
                      className="w-full px-3.5 py-2.5 text-xs font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="reset-new-password"
                      className="block text-xs font-medium text-slate-700 mb-1.5"
                    >
                      New password
                    </label>
                    <PasswordInput
                      id="reset-new-password"
                      required
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Min 10 chars, upper, lower & number"
                      className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                    />
                  </div>
                </>
              )}

              {mode === "2fa" && (
                <div>
                  <label
                    htmlFor="login-2fa-code"
                    className="block text-xs font-medium text-slate-700 mb-1.5"
                  >
                    Verification or recovery code
                  </label>
                  <input
                    id="login-2fa-code"
                    type="text"
                    required
                    autoComplete="one-time-code"
                    value={twoFactorCode}
                    onChange={(e) => setTwoFactorCode(e.target.value)}
                    placeholder="123456 or XXXX-XXXX"
                    className="w-full px-3.5 py-2.5 text-center text-lg font-mono tracking-widest bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                </div>
              )}

              {mode === "invite" && (
                <>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1.5">
                      Invited email
                    </label>
                    <input
                      type="email"
                      disabled
                      value={email}
                      className="w-full px-3.5 py-2.5 text-sm bg-slate-100 border border-slate-300 rounded-lg text-slate-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1.5">
                      Your full name
                    </label>
                    <input
                      type="text"
                      required
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Ada Okafor"
                      className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1.5">
                      Create password
                    </label>
                    <PasswordInput
                      required
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Min 10 chars, upper, lower & number"
                      className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full mt-2 py-2.5 px-4 bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white text-sm font-medium rounded-lg transition-colors flex items-center justify-center gap-2"
              >
                {loading
                  ? "Please wait..."
                  : mode === "login"
                    ? "Sign in"
                    : mode === "2fa"
                      ? "Verify & sign in"
                      : mode === "invite"
                        ? "Join workspace"
                        : mode === "register"
                          ? "Create workspace"
                          : mode === "verify"
                            ? "Verify & continue"
                            : mode === "forgot"
                              ? "Issue reset token"
                              : "Update password"}
                {!loading && <ArrowRight className="w-4 h-4" />}
              </button>
            </form>

            <div className="mt-6 pt-5 border-t border-slate-200 text-center text-xs text-slate-600">
              {mode === "verify" &&
              pendingAuth?.user &&
              pendingAuth.tenant &&
              pendingAuth.entitlement &&
              pendingAuth.usage ? (
                <button
                  type="button"
                  onClick={() =>
                    onAuthenticated({
                      ...pendingAuth,
                      user: pendingAuth.user!,
                      tenant: pendingAuth.tenant!,
                      entitlement: pendingAuth.entitlement!,
                      usage: pendingAuth.usage!,
                    })
                  }
                  className="font-medium text-slate-600 hover:text-slate-900 hover:underline"
                >
                  Continue to workspace and verify later
                </button>
              ) : mode === "login" ? (
                loginAs === "mailbox" ? (
                  <span className="text-slate-500">
                    Need your password reset? Contact your organization admin.
                  </span>
                ) : (
                  <>
                    New to MailHarbor?{" "}
                    <button
                      type="button"
                      onClick={() => switchMode("register")}
                      className="font-semibold text-blue-700 hover:underline"
                    >
                      Create a free workspace
                    </button>
                  </>
                )
              ) : (
                <>
                  Already have an account?{" "}
                  <button
                    type="button"
                    onClick={() => switchMode("login")}
                    className="font-semibold text-blue-700 hover:underline"
                  >
                    Sign in
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
