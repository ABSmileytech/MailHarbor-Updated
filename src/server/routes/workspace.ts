import { Router } from "express";
import { z } from "zod";
import { config } from "../config.ts";
import { store } from "../db/store.ts";
import {
  requireAuth,
  requireRole,
  requireUserScope,
  requireWorkspaceAdmin,
} from "../middleware/auth.ts";
import { generateOpaqueToken, hashToken } from "../security/crypto.ts";
import {
  assertCanInviteUser,
  assertFeatureEntitled,
  getTenantEntitlementAndUsage,
  PLAN_CATALOG,
} from "../services/entitlement.ts";
import { getPlatformMailerStatus } from "../services/platformMailer.ts";
import { recordAudit } from "../services/audit.ts";
import { notifyTenant } from "../services/notifications.ts";
import type {
  PublicMailboxAssignment,
  PublicWorkspaceInvitation,
  PublicWorkspaceMember,
} from "../../shared/types.ts";

export const workspaceRouter = Router();

workspaceRouter.use(requireAuth({ allowSuspended: true }));
workspaceRouter.use(requireUserScope);

const createInvitationSchema = z.object({
  email: z.string().trim().email().max(255),
  role: z.enum(["admin", "member"]).default("member"),
  assignedMailboxes: z
    .array(
      z.object({
        emailAccountId: z.string().uuid(),
        canView: z.boolean().default(true),
        canRead: z.boolean().default(true),
        canSend: z.boolean().default(false),
        canManageFolders: z.boolean().default(false),
      })
    )
    .max(50)
    .optional()
    .default([]),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(["admin", "member"]),
});

const upsertAssignmentSchema = z.object({
  emailAccountId: z.string().uuid(),
  userId: z.string().uuid(),
  canView: z.boolean().default(true),
  canRead: z.boolean().default(true),
  canSend: z.boolean().default(false),
  canManageFolders: z.boolean().default(false),
});

workspaceRouter.get("/plans", (_req, res) => {
  res.json({ plans: PLAN_CATALOG });
});

// Accessible to all user-scoped roles (owner, admin, member) for in-app notifications bell
workspaceRouter.get("/notifications", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const notifications = await store.listNotifications(tenant.id, user.id);
    const unreadCount = notifications.filter((n) => !n.isRead).length;
    res.json({
      unreadCount,
      notifications: notifications.map((n) => ({
        id: n.id,
        category: n.category,
        title: n.title,
        message: n.message,
        isRead: n.isRead,
        createdAt: n.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.patch("/notifications/:id/read", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const ok = await store.markNotificationRead(
      tenant.id,
      user.id,
      req.params.id
    );
    if (!ok) {
      res.status(404).json({ error: "Notification not found.", code: "NOT_FOUND" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.post("/notifications/read-all", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await store.markAllNotificationsRead(tenant.id, user.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.get("/overview", async (req, res, next) => {
  try {
    const { tenant, user, role } = req.auth!;
    const isAdmin = role === "owner" || role === "admin";
    const [{ entitlement, usage }, notifications, auditLogs] =
      await Promise.all([
        getTenantEntitlementAndUsage(tenant.id),
        store.listNotifications(tenant.id, user.id),
        isAdmin ? store.listTenantAuditLogs(tenant.id, 40) : Promise.resolve([]),
      ]);

    res.json({
      role,
      entitlement,
      usage,
      planCatalog: PLAN_CATALOG,
      mailerStatus: getPlatformMailerStatus(),
      unreadNotificationsCount: notifications.filter((n) => !n.isRead).length,
      notifications: notifications.map((n) => ({
        id: n.id,
        category: n.category,
        title: n.title,
        message: n.message,
        isRead: n.isRead,
        createdAt: n.createdAt.toISOString(),
      })),
      auditLogs: auditLogs.map((a) => ({
        id: a.id,
        actorType: a.actorType,
        action: a.action,
        resourceType: a.resourceType,
        resourceId: a.resourceId,
        outcome: a.outcome,
        ipAddress: a.ipAddress,
        metadata: a.metadata,
        createdAt: a.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// ---------------- TEAM MEMBERS (owner/admin only) ----------------
workspaceRouter.get("/members", requireWorkspaceAdmin, async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const [memberships, assignments, accounts] = await Promise.all([
      store.listTenantMemberships(tenant.id),
      store.listMailboxAssignments(tenant.id),
      store.listEmailAccounts(tenant.id),
    ]);
    const accountMap = new Map(accounts.map((a) => [a.id, a.emailAddress]));

    const members: PublicWorkspaceMember[] = [];
    for (const m of memberships) {
      const memberUser = await store.findUserById(m.userId);
      if (!memberUser) continue;
      const profile = await store.findUserProfile(tenant.id, memberUser.id);
      const userAssignments = assignments
        .filter((a) => a.userId === memberUser.id)
        .map((a) => ({
          id: a.id,
          emailAccountId: a.emailAccountId,
          emailAddress: accountMap.get(a.emailAccountId) ?? "",
          userId: a.userId,
          userEmail: memberUser.email,
          userFullName: memberUser.fullName,
          canView: a.canView,
          canRead: a.canRead,
          canSend: a.canSend,
          canManageFolders: a.canManageFolders,
          updatedAt: a.updatedAt.toISOString(),
        }));

      members.push({
        userId: memberUser.id,
        email: memberUser.email,
        fullName: profile?.displayName || memberUser.fullName,
        role: m.role,
        status: memberUser.status,
        profileAvatarUrl: profile?.profileImageId
          ? `/api/profile/avatar/${encodeURIComponent(memberUser.id)}?v=${encodeURIComponent(profile.profileImageId)}`
          : null,
        joinedAt: m.createdAt.toISOString(),
        assignedMailboxes: userAssignments,
      });
    }

    res.json({ members });
  } catch (err) {
    next(err);
  }
});

workspaceRouter.patch(
  "/members/:userId/role",
  requireRole("owner"),
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      await assertFeatureEntitled(tenant.id, "business_workspace");

      const targetUserId = req.params.userId;
      if (targetUserId === user.id) {
        res.status(400).json({
          error: "Workspace owners cannot change their own role.",
          code: "CANNOT_MODIFY_SELF",
        });
        return;
      }

      const targetMembership = await store.findMembership(tenant.id, targetUserId);
      if (!targetMembership) {
        res.status(404).json({ error: "Member not found.", code: "NOT_FOUND" });
        return;
      }
      if (targetMembership.role === "owner") {
        res.status(403).json({
          error: "Cannot modify another workspace owner.",
          code: "OWNER_PROTECTED",
        });
        return;
      }

      const { role } = updateMemberRoleSchema.parse(req.body);
      const updated = await store.updateMembershipRole(
        tenant.id,
        targetUserId,
        role
      );

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.member_role_updated",
        resourceType: "user",
        resourceId: targetUserId,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { previousRole: targetMembership.role, newRole: role },
      });

      await notifyTenant({
        tenantId: tenant.id,
        userId: targetUserId,
        category: "account",
        title: "Workspace role updated",
        message: `Your role in ${tenant.name} is now ${role === "admin" ? "Workspace Administrator" : "Standard Member"}.`,
      });

      res.json({ role: updated?.role ?? role });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.delete(
  "/members/:userId",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user, role: actorRole } = req.auth!;
      const targetUserId = req.params.userId;

      if (targetUserId === user.id) {
        res.status(400).json({
          error: "You cannot remove yourself from the workspace.",
          code: "CANNOT_REMOVE_SELF",
        });
        return;
      }

      const targetMembership = await store.findMembership(tenant.id, targetUserId);
      if (!targetMembership) {
        res.status(404).json({ error: "Member not found.", code: "NOT_FOUND" });
        return;
      }

      if (targetMembership.role === "owner") {
        res.status(403).json({
          error: "Workspace owners cannot be removed.",
          code: "OWNER_PROTECTED",
        });
        return;
      }

      // Admins cannot remove other admins; only owners can
      if (actorRole === "admin" && targetMembership.role === "admin") {
        res.status(403).json({
          error: "Only the workspace owner can remove administrators.",
          code: "OWNER_REQUIRED",
        });
        return;
      }

      // Revoke all mailbox assignments and active sessions for the removed user
      const assignments = await store.listMailboxAssignments(tenant.id, {
        userId: targetUserId,
      });
      for (const a of assignments) {
        await store.deleteMailboxAssignment(
          tenant.id,
          a.emailAccountId,
          targetUserId
        );
      }
      await store.revokeAllUserSessions(targetUserId);
      await store.deleteMembership(tenant.id, targetUserId);

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.member_removed",
        resourceType: "user",
        resourceId: targetUserId,
        outcome: "success",
        ipAddress: req.ip || null,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------- INVITATIONS (owner/admin only) ----------------
workspaceRouter.get(
  "/invitations",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant } = req.auth!;
      const rows = await store.listWorkspaceInvitations(tenant.id);
      const invitations: PublicWorkspaceInvitation[] = rows.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        status: i.status,
        assignedMailboxes: i.assignedMailboxes,
        expiresAt: i.expiresAt.toISOString(),
        acceptedAt: i.acceptedAt ? i.acceptedAt.toISOString() : null,
        createdAt: i.createdAt.toISOString(),
      }));
      res.json({ invitations });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.post(
  "/invitations",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user, role: actorRole } = req.auth!;
      await assertCanInviteUser(tenant.id);

      const input = createInvitationSchema.parse(req.body);
      if (actorRole === "admin" && input.role === "admin") {
        res.status(403).json({
          error: "Only workspace owners can invite new administrators.",
          code: "OWNER_REQUIRED",
        });
        return;
      }

      const normalizedEmail = input.email.toLowerCase();
      const existingUser = await store.findUserByEmail(normalizedEmail);
      if (existingUser) {
        const existingMember = await store.findMembership(
          tenant.id,
          existingUser.id
        );
        if (existingMember) {
          res.status(409).json({
            error: "This user is already a member of your workspace.",
            code: "ALREADY_MEMBER",
          });
          return;
        }
      }

      // Validate that all referenced mailboxes belong to this tenant
      for (const spec of input.assignedMailboxes) {
        const account = await store.findEmailAccount(
          tenant.id,
          spec.emailAccountId
        );
        if (!account) {
          res.status(404).json({
            error: "One of the assigned mailboxes was not found in this workspace.",
            code: "MAILBOX_NOT_FOUND",
          });
          return;
        }
      }

      const rawToken = generateOpaqueToken(32);
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(Date.now() + config.invitationTtlMs);

      const invitation = await store.createWorkspaceInvitation({
        tenantId: tenant.id,
        invitedByUserId: user.id,
        email: normalizedEmail,
        role: input.role,
        tokenHash,
        assignedMailboxes: input.assignedMailboxes,
        expiresAt,
      });

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.invitation_created",
        resourceType: "workspace_invitation",
        resourceId: invitation.id,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { email: normalizedEmail, role: input.role },
      });

      await notifyTenant({
        tenantId: tenant.id,
        userId: user.id,
        category: "account",
        title: "Invitation created",
        message: `Invited ${normalizedEmail} as ${input.role === "admin" ? "Administrator" : "Standard Member"}.`,
      });

      res.status(201).json({
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          status: invitation.status,
          assignedMailboxes: invitation.assignedMailboxes,
          expiresAt: invitation.expiresAt.toISOString(),
          acceptedAt: null,
          createdAt: invitation.createdAt.toISOString(),
        },
        inviteToken: rawToken,
        inviteLink: `/?invite=${encodeURIComponent(rawToken)}`,
      });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.delete(
  "/invitations/:id",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const updated = await store.updateInvitationStatus(
        tenant.id,
        req.params.id,
        "revoked"
      );
      if (!updated) {
        res.status(404).json({ error: "Invitation not found.", code: "NOT_FOUND" });
        return;
      }

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.invitation_revoked",
        resourceType: "workspace_invitation",
        resourceId: req.params.id,
        outcome: "success",
        ipAddress: req.ip || null,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------- MAILBOX ASSIGNMENTS (owner/admin only) ----------------
workspaceRouter.get(
  "/assignments",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant } = req.auth!;
      const [rows, accounts, memberships] = await Promise.all([
        store.listMailboxAssignments(tenant.id),
        store.listEmailAccounts(tenant.id),
        store.listTenantMemberships(tenant.id),
      ]);
      const accountMap = new Map(accounts.map((a) => [a.id, a.emailAddress]));
      const userMap = new Map<string, { email: string; fullName: string }>();
      for (const m of memberships) {
        const u = await store.findUserById(m.userId);
        if (u) userMap.set(u.id, { email: u.email, fullName: u.fullName });
      }

      const assignments: PublicMailboxAssignment[] = rows.map((r) => ({
        id: r.id,
        emailAccountId: r.emailAccountId,
        emailAddress: accountMap.get(r.emailAccountId) ?? "",
        userId: r.userId,
        userEmail: userMap.get(r.userId)?.email ?? "",
        userFullName: userMap.get(r.userId)?.fullName ?? "",
        canView: r.canView,
        canRead: r.canRead,
        canSend: r.canSend,
        canManageFolders: r.canManageFolders,
        updatedAt: r.updatedAt.toISOString(),
      }));

      res.json({ assignments });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.put(
  "/assignments",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      await assertFeatureEntitled(
        tenant.id,
        "mailbox_assignment",
        "Mailbox assignment requires the Professional plan or higher."
      );

      const input = upsertAssignmentSchema.parse(req.body);
      const [account, targetMembership] = await Promise.all([
        store.findEmailAccount(tenant.id, input.emailAccountId),
        store.findMembership(tenant.id, input.userId),
      ]);

      if (!account) {
        res.status(404).json({ error: "Mailbox not found.", code: "MAILBOX_NOT_FOUND" });
        return;
      }
      if (!targetMembership) {
        res.status(404).json({
          error: "Target user is not a member of this workspace.",
          code: "MEMBER_NOT_FOUND",
        });
        return;
      }

      // Normalize implied permission dependencies
      const canManageFolders = input.canManageFolders;
      const canSend = input.canSend;
      const canRead = input.canRead || canManageFolders;
      const canView = input.canView || canRead || canSend || canManageFolders;

      const record = await store.upsertMailboxAssignment({
        tenantId: tenant.id,
        emailAccountId: input.emailAccountId,
        userId: input.userId,
        assignedByUserId: user.id,
        canView,
        canRead,
        canSend,
        canManageFolders,
      });

      const targetUser = await store.findUserById(input.userId);
      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.mailbox_assigned",
        resourceType: "mailbox_assignment",
        resourceId: record.id,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: {
          emailAccountId: input.emailAccountId,
          userId: input.userId,
          canView,
          canRead,
          canSend,
          canManageFolders,
        },
      });

      await notifyTenant({
        tenantId: tenant.id,
        userId: input.userId,
        category: "mailbox",
        subCategory: "connected",
        title: "Mailbox access updated",
        message: `Access permissions for ${account.emailAddress} were updated by an administrator.`,
      });

      res.json({
        assignment: {
          id: record.id,
          emailAccountId: record.emailAccountId,
          emailAddress: account.emailAddress,
          userId: record.userId,
          userEmail: targetUser?.email ?? "",
          userFullName: targetUser?.fullName ?? "",
          canView: record.canView,
          canRead: record.canRead,
          canSend: record.canSend,
          canManageFolders: record.canManageFolders,
          updatedAt: record.updatedAt.toISOString(),
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

workspaceRouter.delete(
  "/assignments/:emailAccountId/:userId",
  requireWorkspaceAdmin,
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const ok = await store.deleteMailboxAssignment(
        tenant.id,
        req.params.emailAccountId,
        req.params.userId
      );
      if (!ok) {
        res.status(404).json({ error: "Assignment not found.", code: "NOT_FOUND" });
        return;
      }

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "workspace.mailbox_unassigned",
        resourceType: "mailbox_assignment",
        resourceId: req.params.emailAccountId,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: { userId: req.params.userId },
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);
