import React, { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Shield,
  Trash2,
  UserPlus,
  Users,
  Mail,
} from "lucide-react";
import { apiRequest, ApiError } from "../lib/api";
import type {
  PlanCatalogEntry,
  PublicEmailAccount,
  PublicEntitlement,
  PublicMailboxAssignment,
  PublicUsage,
  PublicWorkspaceInvitation,
  PublicWorkspaceMember,
  TenantRole,
} from "../shared/types";
import { UpgradeBanner } from "./UpgradeBanner";

interface WorkspaceViewProps {
  currentUserId: string;
  currentRole: TenantRole;
  mailboxes: PublicEmailAccount[];
  entitlement: PublicEntitlement | null;
  usage: PublicUsage | null;
  onNotify: (msg: string) => void;
}

export function WorkspaceView({
  currentUserId,
  currentRole,
  mailboxes,
  entitlement,
  usage,
  onNotify,
}: WorkspaceViewProps) {
  const isAdmin = currentRole === "owner" || currentRole === "admin";
  const isOwner = currentRole === "owner";

  const [plans, setPlans] = useState<PlanCatalogEntry[]>([]);
  const [members, setMembers] = useState<PublicWorkspaceMember[]>([]);
  const [invitations, setInvitations] = useState<PublicWorkspaceInvitation[]>([]);
  const [assignments, setAssignments] = useState<PublicMailboxAssignment[]>([]);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"admin" | "member">("member");
  const [inviteMailboxes, setInviteMailboxes] = useState<string[]>([]);
  const [lastInviteLink, setLastInviteLink] = useState<string | null>(null);
  const [assignDraft, setAssignDraft] = useState({
    userId: "",
    emailAccountId: "",
    canView: true,
    canRead: true,
    canSend: true,
    canManageFolders: false,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canBusinessWorkspace = Boolean(
    entitlement?.features.includes("business_workspace")
  );
  const canAssignMailboxes = Boolean(
    entitlement?.features.includes("mailbox_assignment")
  );

  const load = async () => {
    try {
      const plansRes = await apiRequest<{ plans: PlanCatalogEntry[] }>(
        "/api/workspace/plans"
      );
      setPlans(plansRes.plans);

      if (isAdmin) {
        const [mRes, iRes, aRes] = await Promise.all([
          apiRequest<{ members: PublicWorkspaceMember[] }>(
            "/api/workspace/members"
          ),
          apiRequest<{ invitations: PublicWorkspaceInvitation[] }>(
            "/api/workspace/invitations"
          ),
          apiRequest<{ assignments: PublicMailboxAssignment[] }>(
            "/api/workspace/assignments"
          ),
        ]);
        setMembers(mRes.members);
        setInvitations(iRes.invitations);
        setAssignments(aRes.assignments);
      }
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not load workspace data."
      );
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest<{
        inviteLink: string;
        invitation: PublicWorkspaceInvitation;
      }>("/api/workspace/invitations", {
        method: "POST",
        body: JSON.stringify({
          email: inviteEmail,
          role: inviteRole,
          assignedMailboxes: inviteMailboxes.map((id) => ({
            emailAccountId: id,
            canView: true,
            canRead: true,
            canSend: true,
            canManageFolders: false,
          })),
        }),
      });
      setInviteEmail("");
      setInviteMailboxes([]);
      setLastInviteLink(`${window.location.origin}${res.inviteLink}`);
      onNotify("Invitation created.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not send invite.");
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (id: string) => {
    try {
      await apiRequest(`/api/workspace/invitations/${id}`, { method: "DELETE" });
      onNotify("Invitation revoked.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not revoke invite.");
    }
  };

  const handleRoleChange = async (userId: string, role: "admin" | "member") => {
    try {
      await apiRequest(`/api/workspace/members/${userId}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role }),
      });
      onNotify("Member role updated.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update role.");
    }
  };

  const handleRemoveMember = async (userId: string) => {
    try {
      await apiRequest(`/api/workspace/members/${userId}`, { method: "DELETE" });
      onNotify("Member removed from workspace.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not remove member.");
    }
  };

  const handleSaveAssignment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignDraft.userId || !assignDraft.emailAccountId) return;
    setError(null);
    try {
      await apiRequest("/api/workspace/assignments", {
        method: "PUT",
        body: JSON.stringify(assignDraft),
      });
      onNotify("Mailbox permissions saved.");
      await load();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Could not assign mailbox."
      );
    }
  };

  const handleDeleteAssignment = async (emailAccountId: string, userId: string) => {
    try {
      await apiRequest(
        `/api/workspace/assignments/${emailAccountId}/${userId}`,
        { method: "DELETE" }
      );
      onNotify("Mailbox access revoked.");
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not remove access.");
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-slate-50 dark:bg-slate-950 p-6 lg:p-8">
      <div className="max-w-5xl mx-auto space-y-6">
        <div>
          <h1 className="font-display text-xl font-semibold text-slate-900 dark:text-slate-100">
            Workspace Team & Plans
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            Manage workspace members, invitations, mailbox access permissions,
            and subscription entitlements.
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {/* Current Plan Summary */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Current Plan
            </p>
            <p className="font-display text-lg font-semibold text-slate-900 dark:text-slate-100 capitalize">
              {entitlement?.planType || "Free"}
            </p>
          </div>
          <div className="flex gap-6 text-xs">
            <div>
              <p className="text-slate-400">Mailboxes</p>
              <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {usage?.mailboxesCount ?? 0} / {usage?.maxMailboxes ?? 4}
              </p>
            </div>
            <div>
              <p className="text-slate-400">Team Users</p>
              <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {usage?.usersCount ?? 1} / {usage?.maxUsers ?? 1}
              </p>
            </div>
            <div>
              <p className="text-slate-400">Your Role</p>
              <p className="font-semibold capitalize text-blue-700 dark:text-blue-400">
                {currentRole}
              </p>
            </div>
          </div>
        </div>

        {/* Team Management (Admin/Owner) */}
        {isAdmin ? (
          <>
            {!canBusinessWorkspace && (
              <UpgradeBanner
                title="Multi-user business workspaces"
                description="Invite additional team members with Owner, Administrator, and Standard Member roles, and assign mailboxes securely without sharing server passwords."
                requiredPlan="Professional"
                currentPlan={entitlement?.planType}
              />
            )}

            {/* Invite form */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Invite Team Member
                </h2>
              </div>
              <form onSubmit={handleInvite} className="space-y-3">
                <div className="grid sm:grid-cols-3 gap-3">
                  <input
                    type="email"
                    required
                    disabled={!canBusinessWorkspace}
                    placeholder="colleague@company.com"
                    value={inviteEmail}
                    onChange={(e) => setInviteEmail(e.target.value)}
                    className="sm:col-span-2 px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 disabled:opacity-50"
                  />
                  <select
                    disabled={!canBusinessWorkspace}
                    value={inviteRole}
                    onChange={(e) =>
                      setInviteRole(e.target.value as "admin" | "member")
                    }
                    className="px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 disabled:opacity-50"
                  >
                    <option value="member">Standard Member</option>
                    {isOwner && (
                      <option value="admin">Workspace Administrator</option>
                    )}
                  </select>
                </div>

                {mailboxes.length > 0 && canAssignMailboxes && (
                  <div className="space-y-1.5">
                    <p className="text-xs text-slate-500">
                      Pre-assign mailboxes (no server credentials shared):
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {mailboxes.map((mb) => {
                        const checked = inviteMailboxes.includes(mb.id);
                        return (
                          <label
                            key={mb.id}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300 cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setInviteMailboxes((prev) =>
                                  e.target.checked
                                    ? [...prev, mb.id]
                                    : prev.filter((id) => id !== mb.id)
                                )
                              }
                            />
                            {mb.emailAddress}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={busy || !canBusinessWorkspace}
                  className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-medium"
                >
                  Create invitation
                </button>
              </form>

              {lastInviteLink && (
                <div className="rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50 dark:bg-blue-950/30 p-3 flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono truncate text-blue-900 dark:text-blue-200">
                    {lastInviteLink}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(lastInviteLink);
                      onNotify("Invite link copied.");
                    }}
                    className="px-2.5 py-1 rounded bg-white dark:bg-slate-900 border border-blue-300 dark:border-blue-800 text-[11px] font-medium shrink-0 inline-flex items-center gap-1"
                  >
                    <Copy className="w-3 h-3" />
                    Copy
                  </button>
                </div>
              )}

              {invitations.length > 0 && (
                <div className="border-t border-slate-100 dark:border-slate-800 pt-3 divide-y divide-slate-100 dark:divide-slate-800">
                  {invitations.map((inv) => (
                    <div
                      key={inv.id}
                      className="py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-slate-800 dark:text-slate-200 truncate">
                          {inv.email}
                        </p>
                        <p className="text-slate-500 capitalize">
                          {inv.role} · {inv.status}
                        </p>
                      </div>
                      {inv.status === "pending" && (
                        <button
                          type="button"
                          onClick={() => handleRevokeInvite(inv.id)}
                          className="text-xs text-red-600 hover:underline"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Members */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Members ({members.length})
                </h2>
              </div>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {members.map((m) => (
                  <div
                    key={m.userId}
                    className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <div>
                      <p className="font-semibold text-slate-900 dark:text-slate-100">
                        {m.fullName}
                        {m.userId === currentUserId ? " (You)" : ""}
                      </p>
                      <p className="text-slate-500 font-mono">{m.email}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      {isOwner && m.role !== "owner" ? (
                        <select
                          value={m.role}
                          onChange={(e) =>
                            handleRoleChange(
                              m.userId,
                              e.target.value as "admin" | "member"
                            )
                          }
                          className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                        >
                          <option value="member">Standard Member</option>
                          <option value="admin">Administrator</option>
                        </select>
                      ) : (
                        <span className="capitalize px-2 py-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium">
                          {m.role}
                        </span>
                      )}
                      {m.role !== "owner" &&
                        m.userId !== currentUserId &&
                        (isOwner || m.role === "member") && (
                          <button
                            type="button"
                            onClick={() => handleRemoveMember(m.userId)}
                            className="p-1.5 text-slate-400 hover:text-red-600"
                            aria-label={`Remove ${m.email}`}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Mailbox Assignment Matrix */}
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Mailbox Assignment & Permissions
                </h2>
              </div>
              <form
                onSubmit={handleSaveAssignment}
                className="grid sm:grid-cols-2 gap-3 text-xs"
              >
                <select
                  required
                  disabled={!canAssignMailboxes}
                  value={assignDraft.userId}
                  onChange={(e) =>
                    setAssignDraft({ ...assignDraft, userId: e.target.value })
                  }
                  className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                >
                  <option value="">Select member...</option>
                  {members
                    .filter((m) => m.role === "member")
                    .map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.fullName} ({m.email})
                      </option>
                    ))}
                </select>
                <select
                  required
                  disabled={!canAssignMailboxes}
                  value={assignDraft.emailAccountId}
                  onChange={(e) =>
                    setAssignDraft({
                      ...assignDraft,
                      emailAccountId: e.target.value,
                    })
                  }
                  className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                >
                  <option value="">Select mailbox...</option>
                  {mailboxes.map((mb) => (
                    <option key={mb.id} value={mb.id}>
                      {mb.emailAddress}
                    </option>
                  ))}
                </select>
                <div className="sm:col-span-2 flex flex-wrap gap-4 py-1 text-slate-700 dark:text-slate-300">
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={assignDraft.canView}
                      onChange={(e) =>
                        setAssignDraft({ ...assignDraft, canView: e.target.checked })
                      }
                    />
                    View mailbox
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={assignDraft.canRead}
                      onChange={(e) =>
                        setAssignDraft({ ...assignDraft, canRead: e.target.checked })
                      }
                    />
                    Read messages
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={assignDraft.canSend}
                      onChange={(e) =>
                        setAssignDraft({ ...assignDraft, canSend: e.target.checked })
                      }
                    />
                    Send emails
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={assignDraft.canManageFolders}
                      onChange={(e) =>
                        setAssignDraft({
                          ...assignDraft,
                          canManageFolders: e.target.checked,
                        })
                      }
                    />
                    Manage folders & delete
                  </label>
                </div>
                <div className="sm:col-span-2">
                  <button
                    type="submit"
                    disabled={!canAssignMailboxes}
                    className="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white text-xs font-medium"
                  >
                    Save permissions
                  </button>
                </div>
              </form>

              {assignments.length > 0 && (
                <div className="border-t border-slate-100 dark:border-slate-800 pt-3 divide-y divide-slate-100 dark:divide-slate-800">
                  {assignments.map((a) => (
                    <div
                      key={a.id}
                      className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div>
                        <p className="font-medium text-slate-900 dark:text-slate-100">
                          {a.emailAddress} → {a.userFullName} ({a.userEmail})
                        </p>
                        <p className="text-slate-500">
                          {[
                            a.canView && "View",
                            a.canRead && "Read",
                            a.canSend && "Send",
                            a.canManageFolders && "Manage folders",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          handleDeleteAssignment(a.emailAccountId, a.userId)
                        }
                        className="text-red-600 hover:underline"
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 text-xs text-slate-600 dark:text-slate-300 flex items-center gap-3">
            <Shield className="w-5 h-5 text-blue-600 shrink-0" />
            <p>
              You are signed in as a Standard Member. You can view and use only
              the mailboxes assigned to you by your workspace administrator.
            </p>
          </div>
        )}

        {/* Pricing / Plan Matrix */}
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Subscription Plans
          </h2>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {plans.map((p) => {
              const isCurrent = entitlement?.planType === p.planType;
              return (
                <div
                  key={p.planType}
                  className={`rounded-xl border p-5 bg-white dark:bg-slate-900 ${
                    isCurrent
                      ? "border-blue-600 ring-1 ring-blue-600/20"
                      : "border-slate-200 dark:border-slate-800"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {p.name}
                    </h3>
                    {isCurrent && (
                      <span className="text-[11px] font-semibold text-blue-700 dark:text-blue-400">
                        Current
                      </span>
                    )}
                  </div>
                  <p className="text-lg font-bold font-mono text-slate-900 dark:text-slate-100 mt-1">
                    {p.priceLabel}
                  </p>
                  <ul className="mt-3 space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                    {p.highlights.map((h) => (
                      <li key={h} className="flex items-start gap-1.5">
                        <Check className="w-3.5 h-3.5 text-emerald-600 mt-0.5 shrink-0" />
                        <span>{h}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
