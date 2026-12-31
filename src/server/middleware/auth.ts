import type { Request, Response, NextFunction } from "express";
import { config } from "../config.ts";
import { store } from "../db/store.ts";
import { hashToken } from "../security/crypto.ts";
import type { TenantRecord, UserRecord, UserSessionRecord } from "../db/types.ts";

import type { MailboxPermissions, TenantRole } from "../../shared/types.ts";

export interface AuthContext {
  user: UserRecord;
  tenant: TenantRecord;
  session: UserSessionRecord;
  role: TenantRole;
  sessionScope: "user" | "mailbox";
  scopedEmailAccountId: string | null;
  tokenSource: "bearer" | "cookie";
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function extractSessionToken(
  req: Request
): { token: string; source: "bearer" | "cookie" } | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, source: "bearer" };
  }
  const cookieToken = req.cookies?.[config.sessionCookieName];
  if (typeof cookieToken === "string" && cookieToken.trim()) {
    return { token: cookieToken.trim(), source: "cookie" };
  }
  return null;
}

export function isRequestHttps(req: Request): boolean {
  const proto = req.headers["x-forwarded-proto"];
  if (typeof proto === "string") {
    return proto.split(",")[0].trim() === "https";
  }
  return req.secure || config.isProduction;
}

export function setSessionCookie(req: Request, res: Response, rawToken: string): void {
  const https = isRequestHttps(req);
  const parts = [
    `${config.sessionCookieName}=${encodeURIComponent(rawToken)}`,
    "HttpOnly",
    `Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`,
    "Path=/",
  ];
  if (https) {
    // AI Studio preview & cross-site HTTPS iframes require SameSite=None; Secure; Partitioned
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Strict");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const https = isRequestHttps(req);
  const parts = [
    `${config.sessionCookieName}=`,
    "HttpOnly",
    "Max-Age=0",
    "Path=/",
  ];
  if (https) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Strict");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function verifyCsrfForCookieMutation(req: Request): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return true;
  if (req.headers["x-requested-with"] === "XMLHttpRequest") return true;

  const origin = req.headers.origin;
  const host = (req.headers["x-forwarded-host"] as string) || req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      return originHost === host;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Verifies the user's server-side session and attaches strict tenant context.
 * Rejects suspended/deactivated tenants unless `allowSuspended` is set.
 */
export function requireAuth(options?: { allowSuspended?: boolean }) {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const extracted = extractSessionToken(req);
    if (!extracted) {
      res.status(401).json({
        error: "Authentication required.",
        code: "UNAUTHORIZED",
      });
      return;
    }

    // Enforce CSRF check whenever authentication arrives via cookie on state-changing routes
    if (
      extracted.source === "cookie" &&
      !verifyCsrfForCookieMutation(req)
    ) {
      res.status(403).json({
        error: "Cross-site request validation failed.",
        code: "CSRF_FAILED",
      });
      return;
    }

    const tokenHash = hashToken(extracted.token);
    const session = await store.findActiveSessionByTokenHash(tokenHash);
    if (!session) {
      res.status(401).json({
        error: "Your session has expired. Please sign in again.",
        code: "SESSION_EXPIRED",
      });
      return;
    }

    const user = await store.findUserById(session.userId);
    const tenant = await store.findTenantById(session.tenantId);
    if (!user || !tenant) {
      res.status(401).json({
        error: "Account or workspace no longer exists.",
        code: "INVALID_SESSION",
      });
      return;
    }

    if (user.status === "deactivated" || user.status === "suspended") {
      res.status(403).json({
        error: "Your user account is not active.",
        code: "USER_INACTIVE",
      });
      return;
    }

    if (
      !options?.allowSuspended &&
      (tenant.status === "suspended" || tenant.status === "deactivated")
    ) {
      res.status(403).json({
        error: tenant.suspensionReason
          ? `Workspace suspended: ${tenant.suspensionReason}`
          : "This workspace is currently suspended.",
        code: "TENANT_SUSPENDED",
      });
      return;
    }

    const membership = await store.findPrimaryMembershipByUser(user.id);
    if (!membership || membership.tenantId !== tenant.id) {
      res.status(403).json({
        error: "Tenant membership mismatch.",
        code: "TENANT_ACCESS_DENIED",
      });
      return;
    }

    // Verify scoped mailbox still exists and still allows login when session is mailbox-scoped
    if (session.sessionScope === "mailbox") {
      if (!session.scopedEmailAccountId) {
        res.status(401).json({
          error: "Invalid mailbox session.",
          code: "INVALID_SESSION",
        });
        return;
      }
      const scopedAccount = await store.findEmailAccount(
        tenant.id,
        session.scopedEmailAccountId
      );
      if (!scopedAccount || !scopedAccount.webmailLoginEnabled) {
        res.status(401).json({
          error: "Access to this mailbox has been revoked by the administrator.",
          code: "MAILBOX_ACCESS_REVOKED",
        });
        return;
      }
    }

    // Best-effort session activity timestamp update
    if (Date.now() - session.lastActiveAt.getTime() > 60_000) {
      void store.touchSession(session.id);
    }

    req.auth = {
      user,
      tenant,
      session,
      role: membership.role,
      sessionScope: session.sessionScope === "mailbox" ? "mailbox" : "user",
      scopedEmailAccountId: session.scopedEmailAccountId ?? null,
      tokenSource: extracted.source,
    };
    next();
  };
}

/**
 * Restricts administrative endpoints (workspace settings, connecting/deleting mailboxes,
 * audit logs, sessions) exclusively to primary organization admin sessions.
 */
export function requireUserScope(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!req.auth || req.auth.sessionScope !== "user") {
    res.status(403).json({
      error: "This action is restricted to the workspace administrator.",
      code: "ADMIN_REQUIRED",
    });
    return;
  }
  next();
}

export function requireRole(...allowedRoles: TenantRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth || req.auth.sessionScope !== "user") {
      res.status(403).json({
        error: "This action requires a workspace user session.",
        code: "ADMIN_REQUIRED",
      });
      return;
    }
    if (!allowedRoles.includes(req.auth.role)) {
      res.status(403).json({
        error: "You do not have permission to perform this action.",
        code: "FORBIDDEN",
      });
      return;
    }
    next();
  };
}

export function requireWorkspaceAdmin(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (
    !req.auth ||
    req.auth.sessionScope !== "user" ||
    (req.auth.role !== "owner" && req.auth.role !== "admin")
  ) {
    res.status(403).json({
      error: "This action is restricted to workspace owners and administrators.",
      code: "ADMIN_REQUIRED",
    });
    return;
  }
  next();
}

const FULL_MAILBOX_PERMISSIONS: MailboxPermissions = {
  canView: true,
  canRead: true,
  canSend: true,
  canManageFolders: true,
};

/**
 * Returns granular mailbox permissions for the current authenticated session.
 * Owners and administrators get full access; members only get assigned permissions.
 */
export async function getMailboxPermissions(
  req: Request,
  accountId: string
): Promise<MailboxPermissions | null> {
  if (!req.auth) return null;

  if (req.auth.sessionScope === "mailbox") {
    if (req.auth.scopedEmailAccountId === accountId) {
      return { ...FULL_MAILBOX_PERMISSIONS };
    }
    return null;
  }

  if (req.auth.role === "owner" || req.auth.role === "admin") {
    return { ...FULL_MAILBOX_PERMISSIONS };
  }

  const assignment = await store.findMailboxAssignment(
    req.auth.tenant.id,
    accountId,
    req.auth.user.id
  );
  if (!assignment || !assignment.canView) return null;

  return {
    canView: assignment.canView,
    canRead: assignment.canRead,
    canSend: assignment.canSend,
    canManageFolders: assignment.canManageFolders,
  };
}

/**
 * Checks whether the current session holds a specific permission on the mailbox.
 * Sends a 403 response and returns false when denied.
 */
export async function requireMailboxPermission(
  req: Request,
  res: Response,
  accountId: string,
  permission: keyof MailboxPermissions
): Promise<boolean> {
  const perms = await getMailboxPermissions(req, accountId);
  if (!perms || !perms[permission]) {
    const labelMap: Record<keyof MailboxPermissions, string> = {
      canView: "view this mailbox",
      canRead: "read messages in this mailbox",
      canSend: "send messages from this mailbox",
      canManageFolders: "manage messages or folders in this mailbox",
    };
    res.status(403).json({
      error: `You do not have permission to ${labelMap[permission]}.`,
      code: "MAILBOX_ACCESS_DENIED",
    });
    return false;
  }
  return true;
}

/**
 * Returns true if the current session is permitted to access the given mailbox ID.
 */
export function hasMailboxAccess(req: Request, accountId: string): boolean {
  if (!req.auth) return false;
  if (req.auth.sessionScope === "user") return true;
  return req.auth.scopedEmailAccountId === accountId;
}
