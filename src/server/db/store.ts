import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, ilike, isNull, or, sql, type SQL } from "drizzle-orm";
import { getPostgresDb } from "../../db/index.ts";
import {
  auditLogs,
  authTokens,
  contactGroups,
  contacts,
  drafts,
  emailAccounts,
  emailFolders,
  emailSignatures,
  mailboxAssignments,
  mailboxCredentials,
  notificationPreferences,
  notifications,
  platformIntegrationEvents,
  profileImages,
  recoveryCodes,
  subscriptionEntitlements,
  tenantLicences,
  tenantMemberships,
  tenants,
  twoFactorAuth,
  userPreferences,
  userProfiles,
  userSessions,
  users,
  workspaceInvitations,
} from "../../db/schema.ts";
import { config } from "../config.ts";
import { generateUuid } from "../security/crypto.ts";
import type {
  AuditLogRecord,
  AuthTokenRecord,
  ContactGroupRecord,
  ContactRecord,
  DraftRecord,
  EmailAccountRecord,
  EmailFolderRecord,
  EmailSignatureRecord,
  MailboxAssignmentRecord,
  MailboxCredentialRecord,
  NotificationPreferencesRecord,
  NotificationRecord,
  PlatformEventRecord,
  ProfileImageRecord,
  RecoveryCodeRecord,
  SubscriptionEntitlementRecord,
  TenantLicenceRecord,
  TenantMembershipRecord,
  TenantRecord,
  TwoFactorAuthRecord,
  UserPreferencesRecord,
  UserProfileRecord,
  UserRecord,
  UserSessionRecord,
  WorkspaceInvitationAssignmentSpec,
  WorkspaceInvitationRecord,
} from "./types.ts";

interface LocalDbSnapshot {
  tenants: TenantRecord[];
  users: UserRecord[];
  tenantMemberships: TenantMembershipRecord[];
  userSessions: UserSessionRecord[];
  authTokens: AuthTokenRecord[];
  emailAccounts: EmailAccountRecord[];
  mailboxCredentials: MailboxCredentialRecord[];
  emailFolders: EmailFolderRecord[];
  drafts: DraftRecord[];
  subscriptionEntitlements: SubscriptionEntitlementRecord[];
  tenantLicences: TenantLicenceRecord[];
  notifications: NotificationRecord[];
  auditLogs: AuditLogRecord[];
  platformIntegrationEvents: PlatformEventRecord[];
  profileImages: ProfileImageRecord[];
  userProfiles: UserProfileRecord[];
  emailSignatures: EmailSignatureRecord[];
  userPreferences: UserPreferencesRecord[];
  notificationPreferences: NotificationPreferencesRecord[];
  contactGroups: ContactGroupRecord[];
  contacts: ContactRecord[];
  twoFactorAuth: TwoFactorAuthRecord[];
  recoveryCodes: RecoveryCodeRecord[];
  workspaceInvitations: WorkspaceInvitationRecord[];
  mailboxAssignments: MailboxAssignmentRecord[];
}

const DATA_DIR =
  process.env.VERCEL === "1"
    ? path.join(os.tmpdir(), "mailharbor-data")
    : path.resolve(process.cwd(), ".data");
const DATA_FILE = path.join(DATA_DIR, "mailharbor.json");

function createEmptySnapshot(): LocalDbSnapshot {
  return {
    tenants: [],
    users: [],
    tenantMemberships: [],
    userSessions: [],
    authTokens: [],
    emailAccounts: [],
    mailboxCredentials: [],
    emailFolders: [],
    drafts: [],
    subscriptionEntitlements: [],
    tenantLicences: [],
    notifications: [],
    auditLogs: [],
    platformIntegrationEvents: [],
    profileImages: [],
    userProfiles: [],
    emailSignatures: [],
    userPreferences: [],
    notificationPreferences: [],
    contactGroups: [],
    contacts: [],
    twoFactorAuth: [],
    recoveryCodes: [],
    workspaceInvitations: [],
    mailboxAssignments: [],
  };
}

function reviveDates<T>(obj: T): T {
  const isoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  if (typeof obj === "string" && isoRegex.test(obj)) {
    return new Date(obj) as unknown as T;
  }
  if (Array.isArray(obj)) {
    return obj.map(reviveDates) as unknown as T;
  }
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = reviveDates(v);
    }
    return out as T;
  }
  return obj;
}

class LocalStore {
  private data: LocalDbSnapshot = createEmptySnapshot();
  private loaded = false;
  private persistDisabled = process.env.MAILHARBOR_EPHEMERAL_TEST_STORE === "true";

  private ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (this.persistDisabled) return;
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, "utf8");
        const parsed = JSON.parse(raw) as Partial<LocalDbSnapshot>;
        this.data = {
          ...createEmptySnapshot(),
          ...reviveDates(parsed),
        };
      }
    } catch {
      this.data = createEmptySnapshot();
    }
  }

  private persist() {
    if (this.persistDisabled) return;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmpPath = `${DATA_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), {
        mode: 0o600,
      });
      fs.renameSync(tmpPath, DATA_FILE);
    } catch (err) {
      console.error("[local-store] Failed to persist data:", err);
    }
  }

  resetForTests() {
    this.persistDisabled = true;
    this.data = createEmptySnapshot();
    this.loaded = true;
  }

  get state(): LocalDbSnapshot {
    this.ensureLoaded();
    return this.data;
  }

  save() {
    this.persist();
  }
}

const localStore = new LocalStore();

export function resetStoreForTests(): void {
  localStore.resetForTests();
}

export function isPostgresActive(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/**
 * Dual-mode Repository enforcing strict tenant ownership on every tenant-scoped query.
 * Uses PostgreSQL (Supabase via Drizzle) when DATABASE_URL is configured; otherwise uses
 * the local transactional file-backed repository so preview runs smoothly without setup blockers.
 */
export const store = {
  // ---------------- TENANTS ----------------
  async createTenant(input: {
    externalTenantId?: string | null;
    name: string;
    slug: string;
    accountType: "individual" | "business";
    status?: "active" | "suspended" | "grace_period" | "deactivated";
  }): Promise<TenantRecord> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .insert(tenants)
        .values({
          externalTenantId: input.externalTenantId ?? null,
          name: input.name,
          slug: input.slug,
          accountType: input.accountType,
          status: input.status ?? "active",
        })
        .returning();
      return row;
    }

    const s = localStore.state;
    if (s.tenants.some((t) => t.slug === input.slug)) {
      throw new Error("A workspace with this slug already exists.");
    }
    if (
      input.externalTenantId &&
      s.tenants.some((t) => t.externalTenantId === input.externalTenantId)
    ) {
      throw new Error("A tenant with this external ID already exists.");
    }
    const now = new Date();
    const record: TenantRecord = {
      id: generateUuid(),
      externalTenantId: input.externalTenantId ?? null,
      name: input.name,
      slug: input.slug,
      accountType: input.accountType,
      status: input.status ?? "active",
      suspensionReason: null,
      createdAt: now,
      updatedAt: now,
    };
    s.tenants.push(record);
    localStore.save();
    return record;
  },

  async findTenantById(tenantId: string): Promise<TenantRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      return row ?? null;
    }
    return localStore.state.tenants.find((t) => t.id === tenantId) ?? null;
  },

  async findTenantByExternalId(
    externalTenantId: string
  ): Promise<TenantRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.externalTenantId, externalTenantId))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.tenants.find(
        (t) => t.externalTenantId === externalTenantId
      ) ?? null
    );
  },

  async findTenantBySlug(slug: string): Promise<TenantRecord | null> {
    const normalized = slug.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.slug, normalized))
        .limit(1);
      return row ?? null;
    }
    return localStore.state.tenants.find((t) => t.slug === normalized) ?? null;
  },

  async listTenants(options?: {
    search?: string;
    status?: "active" | "suspended" | "grace_period" | "deactivated";
    limit?: number;
    offset?: number;
  }): Promise<{ tenants: TenantRecord[]; total: number }> {
    const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 50), 1), 100);
    const offset = Math.max(Math.trunc(options?.offset ?? 0), 0);
    const search = options?.search?.trim() || "";
    const status = options?.status;
    const isUuidSearch =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search);

    const db = getPostgresDb();
    if (db) {
      const conditions: SQL[] = [];
      if (status) {
        conditions.push(eq(tenants.status, status));
      }
      if (search) {
        const escaped = search.replace(/[\\%_]/g, "\\$&");
        const pattern = `%${escaped}%`;
        const searchConds: SQL[] = [
          ilike(tenants.name, pattern),
          ilike(tenants.slug, pattern),
          ilike(tenants.externalTenantId, pattern),
        ];
        if (isUuidSearch) {
          searchConds.push(eq(tenants.id, search));
        }
        const combined = or(...searchConds);
        if (combined) conditions.push(combined);
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
      const [{ total }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(tenants)
        .where(whereClause);

      const rows = await db
        .select()
        .from(tenants)
        .where(whereClause)
        .orderBy(desc(tenants.createdAt))
        .limit(limit)
        .offset(offset);

      return { tenants: rows, total: Number(total ?? 0) };
    }

    const q = search.toLowerCase();
    const filtered = localStore.state.tenants
      .filter((t) => {
        if (status && t.status !== status) return false;
        if (!q) return true;
        return (
          t.name.toLowerCase().includes(q) ||
          t.slug.toLowerCase().includes(q) ||
          (t.externalTenantId?.toLowerCase().includes(q) ?? false) ||
          t.id.toLowerCase() === q
        );
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      tenants: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  },

  async updateTenantStatus(
    tenantId: string,
    status: "active" | "suspended" | "grace_period" | "deactivated",
    reason?: string | null
  ): Promise<TenantRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .update(tenants)
        .set({
          status,
          suspensionReason: reason ?? null,
          updatedAt: new Date(),
        })
        .where(eq(tenants.id, tenantId))
        .returning();
      return row ?? null;
    }
    const tenant = localStore.state.tenants.find((t) => t.id === tenantId);
    if (!tenant) return null;
    tenant.status = status;
    tenant.suspensionReason = reason ?? null;
    tenant.updatedAt = new Date();
    localStore.save();
    return tenant;
  },

  async linkTenantExternalId(
    tenantId: string,
    externalTenantId: string
  ): Promise<TenantRecord> {
    const normalized = externalTenantId.trim();
    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        const [tenant] = await tx
          .select()
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);
        if (!tenant) {
          throw Object.assign(new Error("Tenant not found."), { code: "TENANT_NOT_FOUND", statusCode: 404 });
        }
        if (tenant.externalTenantId && tenant.externalTenantId !== normalized) {
          throw Object.assign(
            new Error("This workspace is already linked to a different external tenant ID."),
            { code: "TENANT_ID_ALREADY_LINKED", statusCode: 409 }
          );
        }
        const [other] = await tx
          .select()
          .from(tenants)
          .where(eq(tenants.externalTenantId, normalized))
          .limit(1);
        if (other && other.id !== tenantId) {
          throw Object.assign(
            new Error("This external tenant ID is already linked to another workspace."),
            { code: "EXTERNAL_TENANT_ID_IN_USE", statusCode: 409 }
          );
        }
        if (tenant.externalTenantId === normalized) return tenant;
        const [updated] = await tx
          .update(tenants)
          .set({ externalTenantId: normalized, updatedAt: new Date() })
          .where(eq(tenants.id, tenantId))
          .returning();
        return updated;
      });
    }

    const s = localStore.state;
    const tenant = s.tenants.find((t) => t.id === tenantId);
    if (!tenant) {
      throw Object.assign(new Error("Tenant not found."), { code: "TENANT_NOT_FOUND", statusCode: 404 });
    }
    if (tenant.externalTenantId && tenant.externalTenantId !== normalized) {
      throw Object.assign(
        new Error("This workspace is already linked to a different external tenant ID."),
        { code: "TENANT_ID_ALREADY_LINKED", statusCode: 409 }
      );
    }
    const other = s.tenants.find((t) => t.externalTenantId === normalized);
    if (other && other.id !== tenantId) {
      throw Object.assign(
        new Error("This external tenant ID is already linked to another workspace."),
        { code: "EXTERNAL_TENANT_ID_IN_USE", statusCode: 409 }
      );
    }
    if (tenant.externalTenantId !== normalized) {
      tenant.externalTenantId = normalized;
      tenant.updatedAt = new Date();
      localStore.save();
    }
    return tenant;
  },

  // ---------------- USERS ----------------
  async createUser(input: {
    email: string;
    fullName: string;
    passwordHash: string;
    status?: "pending_verification" | "active" | "suspended" | "deactivated";
    emailVerifiedAt?: Date | null;
  }): Promise<UserRecord> {
    const email = input.email.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .insert(users)
        .values({
          email,
          fullName: input.fullName.trim(),
          passwordHash: input.passwordHash,
          status: input.status ?? "pending_verification",
          emailVerifiedAt: input.emailVerifiedAt ?? null,
        })
        .returning();
      return row;
    }

    const s = localStore.state;
    if (s.users.some((u) => u.email === email)) {
      throw new Error("An account with this email address already exists.");
    }
    const now = new Date();
    const record: UserRecord = {
      id: generateUuid(),
      email,
      fullName: input.fullName.trim(),
      passwordHash: input.passwordHash,
      status: input.status ?? "pending_verification",
      emailVerifiedAt: input.emailVerifiedAt ?? null,
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
    };
    s.users.push(record);
    localStore.save();
    return record;
  },

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const normalized = email.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(users)
        .where(eq(users.email, normalized))
        .limit(1);
      return row ?? null;
    }
    return localStore.state.users.find((u) => u.email === normalized) ?? null;
  },

  async findUserById(userId: string): Promise<UserRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row ?? null;
    }
    return localStore.state.users.find((u) => u.id === userId) ?? null;
  },

  async updateUser(
    userId: string,
    patch: Partial<
      Pick<
        UserRecord,
        | "fullName"
        | "passwordHash"
        | "status"
        | "emailVerifiedAt"
        | "failedLoginAttempts"
        | "lockedUntil"
        | "lastLoginAt"
      >
    >
  ): Promise<UserRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .update(users)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning();
      return row ?? null;
    }
    const user = localStore.state.users.find((u) => u.id === userId);
    if (!user) return null;
    Object.assign(user, patch, { updatedAt: new Date() });
    localStore.save();
    return user;
  },

  // ---------------- MEMBERSHIPS ----------------
  async createMembership(input: {
    tenantId: string;
    userId: string;
    role: "owner" | "admin" | "member";
    isPrimary: boolean;
  }): Promise<TenantMembershipRecord> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db.insert(tenantMemberships).values(input).returning();
      return row;
    }
    const record: TenantMembershipRecord = {
      id: generateUuid(),
      ...input,
      createdAt: new Date(),
    };
    localStore.state.tenantMemberships.push(record);
    localStore.save();
    return record;
  },

  async findPrimaryMembershipByUser(
    userId: string
  ): Promise<TenantMembershipRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenantMemberships)
        .where(eq(tenantMemberships.userId, userId))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.tenantMemberships.find((m) => m.userId === userId) ?? null
    );
  },

  async findMembership(
    tenantId: string,
    userId: string
  ): Promise<TenantMembershipRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenantMemberships)
        .where(
          and(
            eq(tenantMemberships.tenantId, tenantId),
            eq(tenantMemberships.userId, userId)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.tenantMemberships.find(
        (m) => m.tenantId === tenantId && m.userId === userId
      ) ?? null
    );
  },

  async listTenantMemberships(
    tenantId: string
  ): Promise<TenantMembershipRecord[]> {
    const db = getPostgresDb();
    if (db) {
      return db
        .select()
        .from(tenantMemberships)
        .where(eq(tenantMemberships.tenantId, tenantId));
    }
    return localStore.state.tenantMemberships.filter(
      (m) => m.tenantId === tenantId
    );
  },

  async updateMembershipRole(
    tenantId: string,
    userId: string,
    role: "owner" | "admin" | "member"
  ): Promise<TenantMembershipRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .update(tenantMemberships)
        .set({ role })
        .where(
          and(
            eq(tenantMemberships.tenantId, tenantId),
            eq(tenantMemberships.userId, userId)
          )
        )
        .returning();
      return row ?? null;
    }
    const found = localStore.state.tenantMemberships.find(
      (m) => m.tenantId === tenantId && m.userId === userId
    );
    if (!found) return null;
    found.role = role;
    localStore.save();
    return found;
  },

  async deleteMembership(tenantId: string, userId: string): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(tenantMemberships)
        .where(
          and(
            eq(tenantMemberships.tenantId, tenantId),
            eq(tenantMemberships.userId, userId)
          )
        )
        .returning({ id: tenantMemberships.id });
      return rows.length > 0;
    }
    const s = localStore.state;
    const idx = s.tenantMemberships.findIndex(
      (m) => m.tenantId === tenantId && m.userId === userId
    );
    if (idx === -1) return false;
    s.tenantMemberships.splice(idx, 1);
    s.mailboxAssignments = s.mailboxAssignments.filter(
      (a) => !(a.tenantId === tenantId && a.userId === userId)
    );
    s.userSessions = s.userSessions.filter(
      (sess) => !(sess.tenantId === tenantId && sess.userId === userId)
    );
    localStore.save();
    return true;
  },

  async countTenantUsers(tenantId: string): Promise<number> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(tenantMemberships)
        .where(eq(tenantMemberships.tenantId, tenantId));
      return row?.count ?? 0;
    }
    return localStore.state.tenantMemberships.filter(
      (m) => m.tenantId === tenantId
    ).length;
  },

  // ---------------- SESSIONS ----------------
  async createSession(input: {
    tenantId: string;
    userId: string;
    tokenHash: string;
    sessionScope?: "user" | "mailbox";
    scopedEmailAccountId?: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    expiresAt: Date;
  }): Promise<UserSessionRecord> {
    const payload = {
      tenantId: input.tenantId,
      userId: input.userId,
      tokenHash: input.tokenHash,
      sessionScope: input.sessionScope ?? "user",
      scopedEmailAccountId: input.scopedEmailAccountId ?? null,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      expiresAt: input.expiresAt,
    };
    const db = getPostgresDb();
    if (db) {
      const [row] = await db.insert(userSessions).values(payload).returning();
      return {
        ...row,
        sessionScope: (row.sessionScope === "mailbox" ? "mailbox" : "user") as
          | "user"
          | "mailbox",
        scopedEmailAccountId: row.scopedEmailAccountId ?? null,
      };
    }
    const now = new Date();
    const record: UserSessionRecord = {
      id: generateUuid(),
      ...payload,
      revokedAt: null,
      lastActiveAt: now,
      createdAt: now,
    };
    localStore.state.userSessions.push(record);
    localStore.save();
    return record;
  },

  async findActiveSessionByTokenHash(
    tokenHash: string
  ): Promise<UserSessionRecord | null> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(userSessions)
        .where(
          and(
            eq(userSessions.tokenHash, tokenHash),
            isNull(userSessions.revokedAt)
          )
        )
        .limit(1);
      if (!row || row.expiresAt.getTime() <= now.getTime()) return null;
      return {
        ...row,
        sessionScope: (row.sessionScope === "mailbox" ? "mailbox" : "user") as
          | "user"
          | "mailbox",
        scopedEmailAccountId: row.scopedEmailAccountId ?? null,
      };
    }
    const found = localStore.state.userSessions.find(
      (s) =>
        s.tokenHash === tokenHash &&
        !s.revokedAt &&
        s.expiresAt.getTime() > now.getTime()
    );
    if (!found) return null;
    return {
      ...found,
      sessionScope: found.sessionScope === "mailbox" ? "mailbox" : "user",
      scopedEmailAccountId: found.scopedEmailAccountId ?? null,
    };
  },

  async touchSession(sessionId: string): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db
        .update(userSessions)
        .set({ lastActiveAt: new Date() })
        .where(eq(userSessions.id, sessionId));
      return;
    }
    const s = localStore.state.userSessions.find((x) => x.id === sessionId);
    if (s) {
      s.lastActiveAt = new Date();
      localStore.save();
    }
  },

  async listUserSessions(
    tenantId: string,
    userId: string
  ): Promise<UserSessionRecord[]> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .select()
        .from(userSessions)
        .where(
          and(
            eq(userSessions.tenantId, tenantId),
            eq(userSessions.userId, userId),
            isNull(userSessions.revokedAt)
          )
        )
        .orderBy(desc(userSessions.lastActiveAt));
      return rows
        .filter((r) => r.expiresAt.getTime() > now.getTime())
        .map((r) => ({
          ...r,
          sessionScope: (r.sessionScope === "mailbox" ? "mailbox" : "user") as
            | "user"
            | "mailbox",
          scopedEmailAccountId: r.scopedEmailAccountId ?? null,
        }));
    }
    return localStore.state.userSessions
      .filter(
        (s) =>
          s.tenantId === tenantId &&
          s.userId === userId &&
          !s.revokedAt &&
          s.expiresAt.getTime() > now.getTime()
      )
      .sort((a, b) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime());
  },

  async revokeSession(
    tenantId: string,
    userId: string,
    sessionId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .update(userSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(userSessions.id, sessionId),
            eq(userSessions.tenantId, tenantId),
            eq(userSessions.userId, userId),
            isNull(userSessions.revokedAt)
          )
        )
        .returning({ id: userSessions.id });
      return rows.length > 0;
    }
    const s = localStore.state.userSessions.find(
      (x) =>
        x.id === sessionId &&
        x.tenantId === tenantId &&
        x.userId === userId &&
        !x.revokedAt
    );
    if (!s) return false;
    s.revokedAt = new Date();
    localStore.save();
    return true;
  },

  async revokeAllUserSessions(userId: string): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db
        .update(userSessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
      return;
    }
    let changed = false;
    for (const s of localStore.state.userSessions) {
      if (s.userId === userId && !s.revokedAt) {
        s.revokedAt = new Date();
        changed = true;
      }
    }
    if (changed) localStore.save();
  },

  async revokeAllTenantSessions(tenantId: string): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db
        .update(userSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(eq(userSessions.tenantId, tenantId), isNull(userSessions.revokedAt))
        );
      return;
    }
    let changed = false;
    for (const s of localStore.state.userSessions) {
      if (s.tenantId === tenantId && !s.revokedAt) {
        s.revokedAt = new Date();
        changed = true;
      }
    }
    if (changed) localStore.save();
  },

  async revokeMailboxSessions(
    tenantId: string,
    emailAccountId: string
  ): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db
        .update(userSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(userSessions.tenantId, tenantId),
            eq(userSessions.scopedEmailAccountId, emailAccountId),
            isNull(userSessions.revokedAt)
          )
        );
      return;
    }
    let changed = false;
    for (const s of localStore.state.userSessions) {
      if (
        s.tenantId === tenantId &&
        s.scopedEmailAccountId === emailAccountId &&
        !s.revokedAt
      ) {
        s.revokedAt = new Date();
        changed = true;
      }
    }
    if (changed) localStore.save();
  },

  // ---------------- AUTH TOKENS ----------------
  async createAuthToken(input: {
    userId: string;
    purpose: "email_verification" | "password_reset" | "two_factor_challenge";
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthTokenRecord> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db.insert(authTokens).values(input).returning();
      return {
        ...row,
        purpose: row.purpose as AuthTokenRecord["purpose"],
      };
    }
    const record: AuthTokenRecord = {
      id: generateUuid(),
      ...input,
      consumedAt: null,
      createdAt: new Date(),
    };
    localStore.state.authTokens.push(record);
    localStore.save();
    return record;
  },

  async consumeAuthToken(
    tokenHash: string,
    purpose: "email_verification" | "password_reset" | "two_factor_challenge"
  ): Promise<AuthTokenRecord | null> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(authTokens)
        .where(
          and(
            eq(authTokens.tokenHash, tokenHash),
            eq(authTokens.purpose, purpose),
            isNull(authTokens.consumedAt)
          )
        )
        .limit(1);
      if (!row || row.expiresAt.getTime() <= now.getTime()) return null;
      await db
        .update(authTokens)
        .set({ consumedAt: now })
        .where(eq(authTokens.id, row.id));
      return {
        ...row,
        consumedAt: now,
        purpose: row.purpose as AuthTokenRecord["purpose"],
      };
    }
    const found = localStore.state.authTokens.find(
      (t) =>
        t.tokenHash === tokenHash &&
        t.purpose === purpose &&
        !t.consumedAt &&
        t.expiresAt.getTime() > now.getTime()
    );
    if (!found) return null;
    found.consumedAt = now;
    localStore.save();
    return found;
  },

  // ---------------- EMAIL ACCOUNTS (STRICT TENANT SCOPED) ----------------
  async listEmailAccounts(tenantId: string): Promise<EmailAccountRecord[]> {
    const db = getPostgresDb();
    if (db) {
      return db
        .select()
        .from(emailAccounts)
        .where(eq(emailAccounts.tenantId, tenantId))
        .orderBy(desc(emailAccounts.isPrimary), emailAccounts.createdAt);
    }
    return localStore.state.emailAccounts
      .filter((a) => a.tenantId === tenantId)
      .sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });
  },

  async findEmailAccount(
    tenantId: string,
    accountId: string
  ): Promise<EmailAccountRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(emailAccounts)
        .where(
          and(
            eq(emailAccounts.tenantId, tenantId),
            eq(emailAccounts.id, accountId)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.emailAccounts.find(
        (a) => a.tenantId === tenantId && a.id === accountId
      ) ?? null
    );
  },

  async findLoginEnabledMailboxesByEmail(
    emailAddress: string,
    tenantId?: string
  ): Promise<EmailAccountRecord[]> {
    const normalized = emailAddress.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const clause = tenantId
        ? and(
            eq(emailAccounts.emailAddress, normalized),
            eq(emailAccounts.webmailLoginEnabled, true),
            eq(emailAccounts.tenantId, tenantId)
          )
        : and(
            eq(emailAccounts.emailAddress, normalized),
            eq(emailAccounts.webmailLoginEnabled, true)
          );
      return db.select().from(emailAccounts).where(clause);
    }
    return localStore.state.emailAccounts.filter(
      (a) =>
        a.emailAddress === normalized &&
        Boolean(a.webmailLoginEnabled) &&
        (!tenantId || a.tenantId === tenantId)
    );
  },

  async findPublicAvatarByAccountId(accountId: string): Promise<{
    avatarDataUrl: string | null;
    avatarMimeType: string | null;
    displayName: string;
  } | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select({
          avatarDataUrl: emailAccounts.avatarDataUrl,
          avatarMimeType: emailAccounts.avatarMimeType,
          displayName: emailAccounts.displayName,
        })
        .from(emailAccounts)
        .where(eq(emailAccounts.id, accountId))
        .limit(1);
      return row ?? null;
    }
    const found = localStore.state.emailAccounts.find((a) => a.id === accountId);
    if (!found) return null;
    return {
      avatarDataUrl: found.avatarDataUrl ?? null,
      avatarMimeType: found.avatarMimeType ?? null,
      displayName: found.displayName,
    };
  },

  async countTenantMailboxes(tenantId: string): Promise<number> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(emailAccounts)
        .where(eq(emailAccounts.tenantId, tenantId));
      return row?.count ?? 0;
    }
    return localStore.state.emailAccounts.filter(
      (a) => a.tenantId === tenantId
    ).length;
  },

  async createEmailAccountWithCredentials(
    accountInput: Omit<EmailAccountRecord, "id" | "createdAt" | "updatedAt">,
    credInput: Omit<
      MailboxCredentialRecord,
      "id" | "tenantId" | "emailAccountId" | "updatedAt"
    >
  ): Promise<EmailAccountRecord> {
    const normalizedEmail = accountInput.emailAddress.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        const [acc] = await tx
          .insert(emailAccounts)
          .values({
            ...accountInput,
            emailAddress: normalizedEmail,
          })
          .returning();
        await tx.insert(mailboxCredentials).values({
          tenantId: accountInput.tenantId,
          emailAccountId: acc.id,
          ...credInput,
        });
        return acc;
      });
    }

    const s = localStore.state;
    if (
      s.emailAccounts.some(
        (a) =>
          a.tenantId === accountInput.tenantId &&
          a.emailAddress === normalizedEmail
      )
    ) {
      throw new Error("This email account is already connected to your workspace.");
    }
    const now = new Date();
    const account: EmailAccountRecord = {
      id: generateUuid(),
      ...accountInput,
      emailAddress: normalizedEmail,
      createdAt: now,
      updatedAt: now,
    };
    const cred: MailboxCredentialRecord = {
      id: generateUuid(),
      tenantId: accountInput.tenantId,
      emailAccountId: account.id,
      ...credInput,
      updatedAt: now,
    };
    s.emailAccounts.push(account);
    s.mailboxCredentials.push(cred);
    localStore.save();
    return account;
  },

  async updateEmailAccount(
    tenantId: string,
    accountId: string,
    patch: Partial<
      Pick<
        EmailAccountRecord,
        | "displayName"
        | "isPrimary"
        | "providerLabel"
        | "imapHost"
        | "imapPort"
        | "imapEncryption"
        | "imapUsername"
        | "smtpHost"
        | "smtpPort"
        | "smtpEncryption"
        | "smtpUsername"
        | "status"
        | "webmailLoginEnabled"
        | "webmailPasswordHash"
        | "avatarDataUrl"
        | "avatarMimeType"
        | "includeAvatarSignature"
        | "lastError"
        | "lastSyncedAt"
      >
    >,
    credPatch?: Partial<
      Omit<
        MailboxCredentialRecord,
        "id" | "tenantId" | "emailAccountId" | "updatedAt"
      >
    >
  ): Promise<EmailAccountRecord | null> {
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined)
    ) as typeof patch;

    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        const [updated] = await tx
          .update(emailAccounts)
          .set({ ...cleanPatch, updatedAt: new Date() })
          .where(
            and(
              eq(emailAccounts.tenantId, tenantId),
              eq(emailAccounts.id, accountId)
            )
          )
          .returning();
        if (!updated) return null;
        if (credPatch) {
          const cleanCredPatch = Object.fromEntries(
            Object.entries(credPatch).filter(([, value]) => value !== undefined)
          ) as typeof credPatch;
          if (Object.keys(cleanCredPatch).length > 0) {
            await tx
              .update(mailboxCredentials)
              .set({ ...cleanCredPatch, updatedAt: new Date() })
              .where(
                and(
                  eq(mailboxCredentials.tenantId, tenantId),
                  eq(mailboxCredentials.emailAccountId, accountId)
                )
              );
          }
        }
        return updated;
      });
    }

    const s = localStore.state;
    const acc = s.emailAccounts.find(
      (a) => a.tenantId === tenantId && a.id === accountId
    );
    if (!acc) return null;
    Object.assign(acc, cleanPatch, { updatedAt: new Date() });
    if (credPatch) {
      const cleanCredPatch = Object.fromEntries(
        Object.entries(credPatch).filter(([, value]) => value !== undefined)
      ) as typeof credPatch;
      const cred = s.mailboxCredentials.find(
        (c) => c.tenantId === tenantId && c.emailAccountId === accountId
      );
      if (cred && Object.keys(cleanCredPatch).length > 0) {
        Object.assign(cred, cleanCredPatch, { updatedAt: new Date() });
      }
    }
    localStore.save();
    return acc;
  },

  async findMailboxCredentials(
    tenantId: string,
    emailAccountId: string
  ): Promise<MailboxCredentialRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(mailboxCredentials)
        .where(
          and(
            eq(mailboxCredentials.tenantId, tenantId),
            eq(mailboxCredentials.emailAccountId, emailAccountId)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.mailboxCredentials.find(
        (c) => c.tenantId === tenantId && c.emailAccountId === emailAccountId
      ) ?? null
    );
  },

  async deleteEmailAccount(
    tenantId: string,
    accountId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(emailAccounts)
        .where(
          and(
            eq(emailAccounts.tenantId, tenantId),
            eq(emailAccounts.id, accountId)
          )
        )
        .returning({ id: emailAccounts.id });
      return rows.length > 0;
    }

    const s = localStore.state;
    const idx = s.emailAccounts.findIndex(
      (a) => a.tenantId === tenantId && a.id === accountId
    );
    if (idx === -1) return false;
    s.emailAccounts.splice(idx, 1);
    s.mailboxCredentials = s.mailboxCredentials.filter(
      (c) => !(c.tenantId === tenantId && c.emailAccountId === accountId)
    );
    s.emailFolders = s.emailFolders.filter(
      (f) => !(f.tenantId === tenantId && f.emailAccountId === accountId)
    );
    s.drafts = s.drafts.filter(
      (d) => !(d.tenantId === tenantId && d.emailAccountId === accountId)
    );
    localStore.save();
    return true;
  },

  // ---------------- FOLDERS METADATA ----------------
  async replaceFolders(
    tenantId: string,
    emailAccountId: string,
    folders: Array<{
      path: string;
      name: string;
      role: EmailFolderRecord["role"];
      delimiter: string;
      totalCount: number;
      unseenCount: number;
    }>
  ): Promise<EmailFolderRecord[]> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        await tx
          .delete(emailFolders)
          .where(
            and(
              eq(emailFolders.tenantId, tenantId),
              eq(emailFolders.emailAccountId, emailAccountId)
            )
          );
        if (folders.length === 0) return [];
        const inserted = await tx
          .insert(emailFolders)
          .values(
            folders.map((f) => ({
              tenantId,
              emailAccountId,
              path: f.path,
              name: f.name,
              role: f.role,
              delimiter: f.delimiter,
              totalCount: f.totalCount,
              unseenCount: f.unseenCount,
              lastSyncedAt: now,
            }))
          )
          .returning();
        return inserted.map((r) => ({ ...r, delimiter: r.delimiter ?? "/" }));
      });
    }

    const s = localStore.state;
    s.emailFolders = s.emailFolders.filter(
      (f) => !(f.tenantId === tenantId && f.emailAccountId === emailAccountId)
    );
    const created: EmailFolderRecord[] = folders.map((f) => ({
      id: generateUuid(),
      tenantId,
      emailAccountId,
      path: f.path,
      name: f.name,
      role: f.role,
      delimiter: f.delimiter || "/",
      totalCount: f.totalCount,
      unseenCount: f.unseenCount,
      lastSyncedAt: now,
    }));
    s.emailFolders.push(...created);
    localStore.save();
    return created;
  },

  async listFolders(
    tenantId: string,
    emailAccountId: string
  ): Promise<EmailFolderRecord[]> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .select()
        .from(emailFolders)
        .where(
          and(
            eq(emailFolders.tenantId, tenantId),
            eq(emailFolders.emailAccountId, emailAccountId)
          )
        );
      return rows.map((r) => ({ ...r, delimiter: r.delimiter ?? "/" }));
    }
    return localStore.state.emailFolders.filter(
      (f) => f.tenantId === tenantId && f.emailAccountId === emailAccountId
    );
  },

  // ---------------- DRAFTS ----------------
  async listDrafts(
    tenantId: string,
    emailAccountId?: string
  ): Promise<DraftRecord[]> {
    const db = getPostgresDb();
    if (db) {
      const whereClause = emailAccountId
        ? and(
            eq(drafts.tenantId, tenantId),
            eq(drafts.emailAccountId, emailAccountId)
          )
        : eq(drafts.tenantId, tenantId);
      return db
        .select()
        .from(drafts)
        .where(whereClause)
        .orderBy(desc(drafts.updatedAt));
    }
    return localStore.state.drafts
      .filter(
        (d) =>
          d.tenantId === tenantId &&
          (!emailAccountId || d.emailAccountId === emailAccountId)
      )
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  },

  async countTenantDrafts(tenantId: string): Promise<number> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(drafts)
        .where(eq(drafts.tenantId, tenantId));
      return row?.count ?? 0;
    }
    return localStore.state.drafts.filter((d) => d.tenantId === tenantId).length;
  },

  async findDraft(tenantId: string, draftId: string): Promise<DraftRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(drafts)
        .where(and(eq(drafts.tenantId, tenantId), eq(drafts.id, draftId)))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.drafts.find(
        (d) => d.tenantId === tenantId && d.id === draftId
      ) ?? null
    );
  },

  async upsertDraft(
    input: Omit<DraftRecord, "id" | "createdAt" | "updatedAt"> & { id?: string }
  ): Promise<DraftRecord> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      if (input.id) {
        const [updated] = await db
          .update(drafts)
          .set({
            emailAccountId: input.emailAccountId,
            toAddresses: input.toAddresses,
            ccAddresses: input.ccAddresses,
            bccAddresses: input.bccAddresses,
            subject: input.subject,
            bodyHtml: input.bodyHtml,
            bodyText: input.bodyText,
            inReplyTo: input.inReplyTo,
            referencesHeader: input.referencesHeader,
            remoteDraftUid: input.remoteDraftUid,
            attachmentNames: input.attachmentNames,
            updatedAt: now,
          })
          .where(
            and(eq(drafts.id, input.id), eq(drafts.tenantId, input.tenantId))
          )
          .returning();
        if (updated) return updated;
      }
      const [created] = await db
        .insert(drafts)
        .values({
          tenantId: input.tenantId,
          userId: input.userId,
          emailAccountId: input.emailAccountId,
          toAddresses: input.toAddresses,
          ccAddresses: input.ccAddresses,
          bccAddresses: input.bccAddresses,
          subject: input.subject,
          bodyHtml: input.bodyHtml,
          bodyText: input.bodyText,
          inReplyTo: input.inReplyTo,
          referencesHeader: input.referencesHeader,
          remoteDraftUid: input.remoteDraftUid,
          attachmentNames: input.attachmentNames,
        })
        .returning();
      return created;
    }

    const s = localStore.state;
    if (input.id) {
      const existing = s.drafts.find(
        (d) => d.id === input.id && d.tenantId === input.tenantId
      );
      if (existing) {
        Object.assign(existing, input, { id: existing.id, updatedAt: now });
        localStore.save();
        return existing;
      }
    }
    const created: DraftRecord = {
      id: generateUuid(),
      tenantId: input.tenantId,
      userId: input.userId,
      emailAccountId: input.emailAccountId,
      toAddresses: input.toAddresses,
      ccAddresses: input.ccAddresses,
      bccAddresses: input.bccAddresses,
      subject: input.subject,
      bodyHtml: input.bodyHtml,
      bodyText: input.bodyText,
      inReplyTo: input.inReplyTo,
      referencesHeader: input.referencesHeader,
      remoteDraftUid: input.remoteDraftUid,
      attachmentNames: input.attachmentNames,
      createdAt: now,
      updatedAt: now,
    };
    s.drafts.push(created);
    localStore.save();
    return created;
  },

  async deleteDraft(tenantId: string, draftId: string): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(drafts)
        .where(and(eq(drafts.tenantId, tenantId), eq(drafts.id, draftId)))
        .returning({ id: drafts.id });
      return rows.length > 0;
    }
    const s = localStore.state;
    const idx = s.drafts.findIndex(
      (d) => d.tenantId === tenantId && d.id === draftId
    );
    if (idx === -1) return false;
    s.drafts.splice(idx, 1);
    localStore.save();
    return true;
  },

  // ---------------- SUBSCRIPTION ENTITLEMENTS ----------------
  async getOrCreateEntitlement(
    tenantId: string
  ): Promise<SubscriptionEntitlementRecord> {
    const db = getPostgresDb();
    if (db) {
      try {
        const [existing] = await db
          .select()
          .from(subscriptionEntitlements)
          .where(eq(subscriptionEntitlements.tenantId, tenantId))
          .limit(1);
        if (existing) return existing;

        const now = new Date();
        const [created] = await db
          .insert(subscriptionEntitlements)
          .values({
            tenantId,
            planType: config.defaultFreePlan.planType,
            maxUsers: config.defaultFreePlan.maxUsers,
            maxMailboxes: config.defaultFreePlan.maxMailboxes,
            maxAttachmentSizeMb: config.defaultFreePlan.maxAttachmentSizeMb,
            features: config.defaultFreePlan.features,
            licenseStatus: "active",
            sourceVersion: 1,
            verifiedAt: now,
            expiresAt: null,
            gracePeriodEndsAt: new Date(
              now.getTime() + config.entitlementGracePeriodMs
            ),
            lastSyncStatus: "never",
            authoritativeSource: "local_default",
          })
          .returning();
        return created;
      } catch (err) {
        const errCode =
          (err as { code?: string; cause?: { code?: string } })?.code ||
          (err as { cause?: { code?: string } })?.cause?.code;
        if (errCode !== "42703") {
          throw err;
        }
        // Fallback when migration 0004_licence_sync_and_activation.sql has not been applied yet.
        // Preserves the exact tenant plan, quotas, features, and license status stored in Postgres.
        console.warn(
          "[db] subscription_entitlements is missing migration 0004 columns; falling back to base entitlement columns. Run drizzle/0004_licence_sync_and_activation.sql in Supabase."
        );
        const baseColumns = {
          id: subscriptionEntitlements.id,
          tenantId: subscriptionEntitlements.tenantId,
          planType: subscriptionEntitlements.planType,
          maxUsers: subscriptionEntitlements.maxUsers,
          maxMailboxes: subscriptionEntitlements.maxMailboxes,
          maxAttachmentSizeMb: subscriptionEntitlements.maxAttachmentSizeMb,
          features: subscriptionEntitlements.features,
          licenseStatus: subscriptionEntitlements.licenseStatus,
          sourceVersion: subscriptionEntitlements.sourceVersion,
          verifiedAt: subscriptionEntitlements.verifiedAt,
          expiresAt: subscriptionEntitlements.expiresAt,
          gracePeriodEndsAt: subscriptionEntitlements.gracePeriodEndsAt,
          updatedAt: subscriptionEntitlements.updatedAt,
        };
        const [existingBase] = await db
          .select(baseColumns)
          .from(subscriptionEntitlements)
          .where(eq(subscriptionEntitlements.tenantId, tenantId))
          .limit(1);
        const row =
          existingBase ??
          (
            await db
              .insert(subscriptionEntitlements)
              .values({
                tenantId,
                planType: config.defaultFreePlan.planType,
                maxUsers: config.defaultFreePlan.maxUsers,
                maxMailboxes: config.defaultFreePlan.maxMailboxes,
                maxAttachmentSizeMb: config.defaultFreePlan.maxAttachmentSizeMb,
                features: config.defaultFreePlan.features,
                licenseStatus: "active",
                sourceVersion: 1,
                verifiedAt: new Date(),
                expiresAt: null,
                gracePeriodEndsAt: new Date(
                  Date.now() + config.entitlementGracePeriodMs
                ),
              })
              .returning(baseColumns)
          )[0];
        return {
          ...row,
          externalTenantId: null,
          licenceId: null,
          licenceKey: null,
          startsAt: null,
          renewedAt: null,
          revokedAt: null,
          revocationReason: null,
          lastSyncStatus: "never",
          lastSyncError: null,
          lastSyncedAt: null,
          lastEventId: null,
          lastEventType: null,
          authoritativeSource: "local_default",
        };
      }
    }

    const s = localStore.state;
    const existing = s.subscriptionEntitlements.find(
      (e) => e.tenantId === tenantId
    );
    if (existing) {
      const defaults: Partial<SubscriptionEntitlementRecord> = {
        externalTenantId: null,
        licenceId: null,
        licenceKey: null,
        startsAt: null,
        renewedAt: null,
        revokedAt: null,
        revocationReason: null,
        lastSyncStatus: "never",
        lastSyncError: null,
        lastSyncedAt: null,
        lastEventId: null,
        lastEventType: null,
        authoritativeSource: "local_default",
      };
      return {
        ...defaults,
        ...existing,
      } as SubscriptionEntitlementRecord;
    }
    const now = new Date();
    const created: SubscriptionEntitlementRecord = {
      id: generateUuid(),
      tenantId,
      planType: config.defaultFreePlan.planType,
      maxUsers: config.defaultFreePlan.maxUsers,
      maxMailboxes: config.defaultFreePlan.maxMailboxes,
      maxAttachmentSizeMb: config.defaultFreePlan.maxAttachmentSizeMb,
      features: [...config.defaultFreePlan.features],
      licenseStatus: "active",
      sourceVersion: 1,
      verifiedAt: now,
      expiresAt: null,
      gracePeriodEndsAt: new Date(
        now.getTime() + config.entitlementGracePeriodMs
      ),
      externalTenantId: null,
      licenceId: null,
      licenceKey: null,
      startsAt: null,
      renewedAt: null,
      revokedAt: null,
      revocationReason: null,
      lastSyncStatus: "never",
      lastSyncError: null,
      lastSyncedAt: null,
      lastEventId: null,
      lastEventType: null,
      authoritativeSource: "local_default",
      updatedAt: now,
    };
    s.subscriptionEntitlements.push(created);
    localStore.save();
    return created;
  },

  async upsertEntitlement(
    tenantId: string,
    input: {
      planType: string;
      maxUsers: number;
      maxMailboxes: number;
      maxAttachmentSizeMb: number;
      features: string[];
      licenseStatus: string;
      sourceVersion: number;
      verifiedAt: Date;
      expiresAt: Date | null;
      gracePeriodEndsAt: Date | null;
      externalTenantId?: string | null;
      licenceId?: string | null;
      licenceKey?: string | null;
      startsAt?: Date | null;
      renewedAt?: Date | null;
      revokedAt?: Date | null;
      revocationReason?: string | null;
      lastSyncStatus?: string;
      lastSyncError?: string | null;
      lastSyncedAt?: Date | null;
      lastEventId?: string | null;
      lastEventType?: string | null;
      authoritativeSource?: string;
    }
  ): Promise<SubscriptionEntitlementRecord> {
    const db = getPostgresDb();
    if (db) {
      const [existing] = await db
        .select()
        .from(subscriptionEntitlements)
        .where(eq(subscriptionEntitlements.tenantId, tenantId))
        .limit(1);
      if (existing) {
        const cleanPatch = Object.fromEntries(
          Object.entries(input).filter(([, v]) => v !== undefined)
        );
        const [updated] = await db
          .update(subscriptionEntitlements)
          .set({ ...cleanPatch, updatedAt: new Date() })
          .where(eq(subscriptionEntitlements.tenantId, tenantId))
          .returning();
        return updated;
      }
      const [created] = await db
        .insert(subscriptionEntitlements)
        .values({
          tenantId,
          ...input,
          externalTenantId: input.externalTenantId ?? null,
          licenceId: input.licenceId ?? null,
          licenceKey: input.licenceKey ?? null,
          startsAt: input.startsAt ?? null,
          renewedAt: input.renewedAt ?? null,
          revokedAt: input.revokedAt ?? null,
          revocationReason: input.revocationReason ?? null,
          lastSyncStatus: input.lastSyncStatus ?? "synced",
          lastSyncError: input.lastSyncError ?? null,
          lastSyncedAt: input.lastSyncedAt ?? input.verifiedAt,
          lastEventId: input.lastEventId ?? null,
          lastEventType: input.lastEventType ?? null,
          authoritativeSource: input.authoritativeSource ?? "mailcore",
        })
        .returning();
      return created;
    }

    const s = localStore.state;
    const existing = s.subscriptionEntitlements.find(
      (e) => e.tenantId === tenantId
    );
    const now = new Date();
    if (existing) {
      const cleanPatch = Object.fromEntries(
        Object.entries(input).filter(([, v]) => v !== undefined)
      );
      Object.assign(existing, cleanPatch, { updatedAt: now });
      localStore.save();
      return existing;
    }
    const created: SubscriptionEntitlementRecord = {
      id: generateUuid(),
      tenantId,
      ...input,
      externalTenantId: input.externalTenantId ?? null,
      licenceId: input.licenceId ?? null,
      licenceKey: input.licenceKey ?? null,
      startsAt: input.startsAt ?? null,
      renewedAt: input.renewedAt ?? null,
      revokedAt: input.revokedAt ?? null,
      revocationReason: input.revocationReason ?? null,
      lastSyncStatus: input.lastSyncStatus ?? "synced",
      lastSyncError: input.lastSyncError ?? null,
      lastSyncedAt: input.lastSyncedAt ?? input.verifiedAt,
      lastEventId: input.lastEventId ?? null,
      lastEventType: input.lastEventType ?? null,
      authoritativeSource: input.authoritativeSource ?? "mailcore",
      updatedAt: now,
    };
    s.subscriptionEntitlements.push(created);
    localStore.save();
    return created;
  },

  // ---------------- AUTHORITATIVE TENANT LICENCES ----------------
  async findLicenceByKey(licenceKey: string): Promise<TenantLicenceRecord | null> {
    const normalized = licenceKey.trim().toUpperCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenantLicences)
        .where(eq(tenantLicences.licenceKey, normalized))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.tenantLicences.find(
        (l) => l.licenceKey.toUpperCase() === normalized
      ) ?? null
    );
  },

  async findLicenceById(licenceId: string): Promise<TenantLicenceRecord | null> {
    const normalized = licenceId.trim();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenantLicences)
        .where(eq(tenantLicences.licenceId, normalized))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.tenantLicences.find((l) => l.licenceId === normalized) ??
      null
    );
  },

  async findLicenceByTenantId(tenantId: string): Promise<TenantLicenceRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(tenantLicences)
        .where(eq(tenantLicences.tenantId, tenantId))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.tenantLicences.find((l) => l.tenantId === tenantId) ??
      null
    );
  },

  async upsertTenantLicence(input: {
    licenceKey: string;
    licenceId?: string | null;
    tenantId?: string | null;
    externalTenantId?: string | null;
    status: string;
    planType: string;
    maxUsers: number;
    maxMailboxes: number;
    maxPrimaryMailboxes?: number | null;
    maxConnectedAccounts?: number | null;
    maxAttachmentSizeMb: number;
    features: string[];
    startsAt?: Date | null;
    expiresAt?: Date | null;
    renewedAt?: Date | null;
    revokedAt?: Date | null;
    revocationReason?: string | null;
    sourceVersion: number;
    signature?: string | null;
    lastEventId?: string | null;
    lastEventType?: string | null;
    lastSyncStatus?: string;
    lastSyncError?: string | null;
    lastSyncedAt?: Date;
  }): Promise<TenantLicenceRecord> {
    const normalizedKey = input.licenceKey.trim().toUpperCase();
    const now = new Date();
    const syncTime = input.lastSyncedAt ?? now;
    const db = getPostgresDb();

    if (db) {
      return db.transaction(async (tx) => {
        const [byKey] = await tx
          .select()
          .from(tenantLicences)
          .where(eq(tenantLicences.licenceKey, normalizedKey))
          .limit(1);
        const byId =
          !byKey && input.licenceId
            ? (
                await tx
                  .select()
                  .from(tenantLicences)
                  .where(eq(tenantLicences.licenceId, input.licenceId))
                  .limit(1)
              )[0]
            : undefined;
        const existing = byKey ?? byId ?? null;

        if (
          existing &&
          existing.tenantId &&
          input.tenantId &&
          existing.tenantId !== input.tenantId
        ) {
          throw Object.assign(
            new Error("This licence key is already assigned to a different tenant."),
            { code: "LICENCE_TENANT_MISMATCH", statusCode: 409 }
          );
        }

        if (input.tenantId) {
          const [otherForTenant] = await tx
            .select()
            .from(tenantLicences)
            .where(eq(tenantLicences.tenantId, input.tenantId))
            .limit(1);
          if (otherForTenant && otherForTenant.licenceKey !== normalizedKey) {
            // Release old licence slot on this tenant so replacement licence becomes active atomically
            await tx
              .update(tenantLicences)
              .set({ tenantId: null, updatedAt: now })
              .where(eq(tenantLicences.id, otherForTenant.id));
          }
        }

        if (existing) {
          const [updated] = await tx
            .update(tenantLicences)
            .set({
              licenceKey: normalizedKey,
              licenceId: input.licenceId !== undefined ? input.licenceId : existing.licenceId,
              tenantId: input.tenantId !== undefined ? input.tenantId : existing.tenantId,
              externalTenantId:
                input.externalTenantId !== undefined
                  ? input.externalTenantId
                  : existing.externalTenantId,
              status: input.status,
              planType: input.planType,
              maxUsers: input.maxUsers,
              maxMailboxes: input.maxMailboxes,
              maxPrimaryMailboxes:
                input.maxPrimaryMailboxes !== undefined
                  ? input.maxPrimaryMailboxes
                  : existing.maxPrimaryMailboxes,
              maxConnectedAccounts:
                input.maxConnectedAccounts !== undefined
                  ? input.maxConnectedAccounts
                  : existing.maxConnectedAccounts,
              maxAttachmentSizeMb: input.maxAttachmentSizeMb,
              features: input.features,
              startsAt: input.startsAt !== undefined ? input.startsAt : existing.startsAt,
              expiresAt: input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
              renewedAt: input.renewedAt !== undefined ? input.renewedAt : existing.renewedAt,
              revokedAt: input.revokedAt !== undefined ? input.revokedAt : existing.revokedAt,
              revocationReason:
                input.revocationReason !== undefined
                  ? input.revocationReason
                  : existing.revocationReason,
              sourceVersion: input.sourceVersion,
              signature: input.signature !== undefined ? input.signature : existing.signature,
              lastEventId:
                input.lastEventId !== undefined ? input.lastEventId : existing.lastEventId,
              lastEventType:
                input.lastEventType !== undefined ? input.lastEventType : existing.lastEventType,
              lastSyncStatus: input.lastSyncStatus ?? "synced",
              lastSyncError: input.lastSyncError ?? null,
              lastSyncedAt: syncTime,
              updatedAt: now,
            })
            .where(eq(tenantLicences.id, existing.id))
            .returning();
          return updated;
        }

        const [created] = await tx
          .insert(tenantLicences)
          .values({
            licenceKey: normalizedKey,
            licenceId: input.licenceId ?? null,
            tenantId: input.tenantId ?? null,
            externalTenantId: input.externalTenantId ?? null,
            status: input.status,
            planType: input.planType,
            maxUsers: input.maxUsers,
            maxMailboxes: input.maxMailboxes,
            maxPrimaryMailboxes: input.maxPrimaryMailboxes ?? null,
            maxConnectedAccounts: input.maxConnectedAccounts ?? null,
            maxAttachmentSizeMb: input.maxAttachmentSizeMb,
            features: input.features,
            startsAt: input.startsAt ?? null,
            expiresAt: input.expiresAt ?? null,
            renewedAt: input.renewedAt ?? null,
            revokedAt: input.revokedAt ?? null,
            revocationReason: input.revocationReason ?? null,
            sourceVersion: input.sourceVersion,
            signature: input.signature ?? null,
            lastEventId: input.lastEventId ?? null,
            lastEventType: input.lastEventType ?? null,
            lastSyncStatus: input.lastSyncStatus ?? "synced",
            lastSyncError: input.lastSyncError ?? null,
            lastSyncedAt: syncTime,
          })
          .returning();
        return created;
      });
    }

    const s = localStore.state;
    const existing =
      s.tenantLicences.find((l) => l.licenceKey.toUpperCase() === normalizedKey) ??
      (input.licenceId
        ? s.tenantLicences.find((l) => l.licenceId === input.licenceId)
        : undefined) ??
      null;

    if (
      existing &&
      existing.tenantId &&
      input.tenantId &&
      existing.tenantId !== input.tenantId
    ) {
      throw Object.assign(
        new Error("This licence key is already assigned to a different tenant."),
        { code: "LICENCE_TENANT_MISMATCH", statusCode: 409 }
      );
    }

    if (input.tenantId) {
      for (const item of s.tenantLicences) {
        if (item.tenantId === input.tenantId && item.licenceKey.toUpperCase() !== normalizedKey) {
          item.tenantId = null;
          item.updatedAt = now;
        }
      }
    }

    if (existing) {
      Object.assign(existing, {
        licenceKey: normalizedKey,
        licenceId: input.licenceId !== undefined ? input.licenceId : existing.licenceId,
        tenantId: input.tenantId !== undefined ? input.tenantId : existing.tenantId,
        externalTenantId:
          input.externalTenantId !== undefined
            ? input.externalTenantId
            : existing.externalTenantId,
        status: input.status,
        planType: input.planType,
        maxUsers: input.maxUsers,
        maxMailboxes: input.maxMailboxes,
        maxPrimaryMailboxes:
          input.maxPrimaryMailboxes !== undefined
            ? input.maxPrimaryMailboxes
            : existing.maxPrimaryMailboxes,
        maxConnectedAccounts:
          input.maxConnectedAccounts !== undefined
            ? input.maxConnectedAccounts
            : existing.maxConnectedAccounts,
        maxAttachmentSizeMb: input.maxAttachmentSizeMb,
        features: input.features,
        startsAt: input.startsAt !== undefined ? input.startsAt : existing.startsAt,
        expiresAt: input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
        renewedAt: input.renewedAt !== undefined ? input.renewedAt : existing.renewedAt,
        revokedAt: input.revokedAt !== undefined ? input.revokedAt : existing.revokedAt,
        revocationReason:
          input.revocationReason !== undefined
            ? input.revocationReason
            : existing.revocationReason,
        sourceVersion: input.sourceVersion,
        signature: input.signature !== undefined ? input.signature : existing.signature,
        lastEventId: input.lastEventId !== undefined ? input.lastEventId : existing.lastEventId,
        lastEventType:
          input.lastEventType !== undefined ? input.lastEventType : existing.lastEventType,
        lastSyncStatus: input.lastSyncStatus ?? "synced",
        lastSyncError: input.lastSyncError ?? null,
        lastSyncedAt: syncTime,
        updatedAt: now,
      });
      localStore.save();
      return existing;
    }

    const created: TenantLicenceRecord = {
      id: generateUuid(),
      licenceKey: normalizedKey,
      licenceId: input.licenceId ?? null,
      tenantId: input.tenantId ?? null,
      externalTenantId: input.externalTenantId ?? null,
      status: input.status,
      planType: input.planType,
      maxUsers: input.maxUsers,
      maxMailboxes: input.maxMailboxes,
      maxPrimaryMailboxes: input.maxPrimaryMailboxes ?? null,
      maxConnectedAccounts: input.maxConnectedAccounts ?? null,
      maxAttachmentSizeMb: input.maxAttachmentSizeMb,
      features: input.features,
      startsAt: input.startsAt ?? null,
      expiresAt: input.expiresAt ?? null,
      renewedAt: input.renewedAt ?? null,
      revokedAt: input.revokedAt ?? null,
      revocationReason: input.revocationReason ?? null,
      sourceVersion: input.sourceVersion,
      signature: input.signature ?? null,
      lastEventId: input.lastEventId ?? null,
      lastEventType: input.lastEventType ?? null,
      lastSyncStatus: input.lastSyncStatus ?? "synced",
      lastSyncError: input.lastSyncError ?? null,
      lastSyncedAt: syncTime,
      createdAt: now,
      updatedAt: now,
    };
    s.tenantLicences.push(created);
    localStore.save();
    return created;
  },

  async claimLicenceForTenant(
    licenceKey: string,
    tenantId: string,
    externalTenantId?: string | null
  ): Promise<TenantLicenceRecord> {
    const normalizedKey = licenceKey.trim().toUpperCase();
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        const [lic] = await tx
          .select()
          .from(tenantLicences)
          .where(eq(tenantLicences.licenceKey, normalizedKey))
          .limit(1);
        if (!lic) {
          throw Object.assign(
            new Error("Licence key not found. Ensure it was created in Mailcore and synced to MailHarbor."),
            { code: "LICENCE_NOT_FOUND", statusCode: 404 }
          );
        }
        if (lic.tenantId && lic.tenantId !== tenantId) {
          throw Object.assign(
            new Error("This licence key is already activated on another workspace. One licence activates one tenant."),
            { code: "LICENCE_ALREADY_ASSIGNED", statusCode: 409 }
          );
        }
        if (lic.status === "revoked") {
          throw Object.assign(
            new Error(lic.revocationReason || "This licence key has been revoked."),
            { code: "LICENCE_REVOKED", statusCode: 403 }
          );
        }
        if (lic.status === "suspended") {
          throw Object.assign(
            new Error("This licence key is currently suspended."),
            { code: "LICENCE_SUSPENDED", statusCode: 403 }
          );
        }
        if (lic.status === "expired" || (lic.expiresAt && lic.expiresAt.getTime() < now.getTime())) {
          throw Object.assign(
            new Error("This licence key has expired."),
            { code: "LICENCE_EXPIRED", statusCode: 403 }
          );
        }

        const [otherForTenant] = await tx
          .select()
          .from(tenantLicences)
          .where(eq(tenantLicences.tenantId, tenantId))
          .limit(1);
        if (otherForTenant && otherForTenant.id !== lic.id) {
          await tx
            .update(tenantLicences)
            .set({ tenantId: null, updatedAt: now })
            .where(eq(tenantLicences.id, otherForTenant.id));
        }

        const [updated] = await tx
          .update(tenantLicences)
          .set({
            tenantId,
            externalTenantId: externalTenantId ?? lic.externalTenantId,
            lastEventType: "licence.assigned",
            lastSyncStatus: "synced",
            lastSyncError: null,
            lastSyncedAt: now,
            updatedAt: now,
          })
          .where(eq(tenantLicences.id, lic.id))
          .returning();
        return updated;
      });
    }

    const s = localStore.state;
    const lic = s.tenantLicences.find(
      (l) => l.licenceKey.toUpperCase() === normalizedKey
    );
    if (!lic) {
      throw Object.assign(
        new Error("Licence key not found. Ensure it was created in Mailcore and synced to MailHarbor."),
        { code: "LICENCE_NOT_FOUND", statusCode: 404 }
      );
    }
    if (lic.tenantId && lic.tenantId !== tenantId) {
      throw Object.assign(
        new Error("This licence key is already activated on another workspace. One licence activates one tenant."),
        { code: "LICENCE_ALREADY_ASSIGNED", statusCode: 409 }
      );
    }
    if (lic.status === "revoked") {
      throw Object.assign(
        new Error(lic.revocationReason || "This licence key has been revoked."),
        { code: "LICENCE_REVOKED", statusCode: 403 }
      );
    }
    if (lic.status === "suspended") {
      throw Object.assign(
        new Error("This licence key is currently suspended."),
        { code: "LICENCE_SUSPENDED", statusCode: 403 }
      );
    }
    if (lic.status === "expired" || (lic.expiresAt && lic.expiresAt.getTime() < now.getTime())) {
      throw Object.assign(
        new Error("This licence key has expired."),
        { code: "LICENCE_EXPIRED", statusCode: 403 }
      );
    }

    for (const item of s.tenantLicences) {
      if (item.tenantId === tenantId && item.id !== lic.id) {
        item.tenantId = null;
        item.updatedAt = now;
      }
    }

    lic.tenantId = tenantId;
    lic.externalTenantId = externalTenantId ?? lic.externalTenantId;
    lic.lastEventType = "licence.assigned";
    lic.lastSyncStatus = "synced";
    lic.lastSyncError = null;
    lic.lastSyncedAt = now;
    lic.updatedAt = now;
    localStore.save();
    return lic;
  },

  // ---------------- NOTIFICATIONS ----------------
  async createNotification(input: {
    tenantId: string;
    userId?: string | null;
    category: string;
    title: string;
    message: string;
  }): Promise<NotificationRecord> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .insert(notifications)
        .values({
          tenantId: input.tenantId,
          userId: input.userId ?? null,
          category: input.category,
          title: input.title,
          message: input.message,
        })
        .returning();
      return row;
    }
    const record: NotificationRecord = {
      id: generateUuid(),
      tenantId: input.tenantId,
      userId: input.userId ?? null,
      category: input.category,
      title: input.title,
      message: input.message,
      isRead: false,
      createdAt: new Date(),
    };
    localStore.state.notifications.push(record);
    localStore.save();
    return record;
  },

  async listNotifications(
    tenantId: string,
    userId: string
  ): Promise<NotificationRecord[]> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .select()
        .from(notifications)
        .where(eq(notifications.tenantId, tenantId))
        .orderBy(desc(notifications.createdAt))
        .limit(50);
      return rows.filter((r) => !r.userId || r.userId === userId);
    }
    return localStore.state.notifications
      .filter(
        (n) => n.tenantId === tenantId && (!n.userId || n.userId === userId)
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 50);
  },

  async markNotificationRead(
    tenantId: string,
    userId: string,
    notificationId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .update(notifications)
        .set({ isRead: true })
        .where(
          and(
            eq(notifications.id, notificationId),
            eq(notifications.tenantId, tenantId)
          )
        )
        .returning({ id: notifications.id, userId: notifications.userId });
      return rows.some((r) => !r.userId || r.userId === userId);
    }
    const n = localStore.state.notifications.find(
      (x) =>
        x.id === notificationId &&
        x.tenantId === tenantId &&
        (!x.userId || x.userId === userId)
    );
    if (!n) return false;
    n.isRead = true;
    localStore.save();
    return true;
  },

  // ---------------- AUDIT LOGS ----------------
  async appendAuditLog(input: {
    tenantId?: string | null;
    actorUserId?: string | null;
    actorType: "user" | "platform_admin" | "system";
    action: string;
    resourceType: string;
    resourceId?: string | null;
    outcome: "success" | "denied" | "failure";
    ipAddress?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db.insert(auditLogs).values({
        tenantId: input.tenantId ?? null,
        actorUserId: input.actorUserId ?? null,
        actorType: input.actorType,
        action: input.action,
        resourceType: input.resourceType,
        resourceId: input.resourceId ?? null,
        outcome: input.outcome,
        ipAddress: input.ipAddress ?? null,
        metadata: input.metadata ?? {},
      });
      return;
    }
    localStore.state.auditLogs.push({
      id: generateUuid(),
      tenantId: input.tenantId ?? null,
      actorUserId: input.actorUserId ?? null,
      actorType: input.actorType,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      outcome: input.outcome,
      ipAddress: input.ipAddress ?? null,
      metadata: input.metadata ?? {},
      createdAt: new Date(),
    });
    if (localStore.state.auditLogs.length > 2000) {
      localStore.state.auditLogs.splice(0, localStore.state.auditLogs.length - 2000);
    }
    localStore.save();
  },

  async listTenantAuditLogs(
    tenantId: string,
    limit = 40
  ): Promise<AuditLogRecord[]> {
    const db = getPostgresDb();
    if (db) {
      return db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.tenantId, tenantId))
        .orderBy(desc(auditLogs.createdAt))
        .limit(limit);
    }
    return localStore.state.auditLogs
      .filter((a) => a.tenantId === tenantId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
  },

  // ---------------- PLATFORM INTEGRATION EVENTS ----------------
  async findPlatformEventByJti(jti: string): Promise<PlatformEventRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(platformIntegrationEvents)
        .where(eq(platformIntegrationEvents.jti, jti))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.platformIntegrationEvents.find((e) => e.jti === jti) ??
      null
    );
  },

  async findPlatformEventByIdempotencyKey(
    key: string
  ): Promise<PlatformEventRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(platformIntegrationEvents)
        .where(eq(platformIntegrationEvents.idempotencyKey, key))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.platformIntegrationEvents.find(
        (e) => e.idempotencyKey === key
      ) ?? null
    );
  },

  async findPlatformEventByEventId(
    eventId: string
  ): Promise<PlatformEventRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(platformIntegrationEvents)
        .where(eq(platformIntegrationEvents.eventId, eventId))
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.platformIntegrationEvents.find(
        (e) => e.eventId === eventId
      ) ?? null
    );
  },

  async recordPlatformEvent(input: {
    jti: string;
    idempotencyKey: string;
    eventId?: string | null;
    eventType?: string | null;
    tenantId?: string | null;
    endpoint: string;
    method: string;
    issuer: string;
    status: "processed" | "rejected" | "failed";
    responseCode: number;
    responseBody: Record<string, unknown> | null;
    requestTimestamp: Date;
  }): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db.insert(platformIntegrationEvents).values({
        jti: input.jti,
        idempotencyKey: input.idempotencyKey,
        eventId: input.eventId ?? null,
        eventType: input.eventType ?? null,
        tenantId: input.tenantId ?? null,
        endpoint: input.endpoint,
        method: input.method,
        issuer: input.issuer,
        status: input.status,
        responseCode: input.responseCode,
        responseBody: input.responseBody,
        requestTimestamp: input.requestTimestamp,
      });
      return;
    }
    localStore.state.platformIntegrationEvents.push({
      id: generateUuid(),
      jti: input.jti,
      idempotencyKey: input.idempotencyKey,
      eventId: input.eventId ?? null,
      eventType: input.eventType ?? null,
      tenantId: input.tenantId ?? null,
      endpoint: input.endpoint,
      method: input.method,
      issuer: input.issuer,
      status: input.status,
      responseCode: input.responseCode,
      responseBody: input.responseBody,
      requestTimestamp: input.requestTimestamp,
      createdAt: new Date(),
    });
    localStore.save();
  },

  // ---------------- STAGE 2: PROFILE IMAGES ----------------
  async createProfileImage(
    input: Omit<ProfileImageRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<ProfileImageRecord> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db.insert(profileImages).values(input).returning();
      return {
        ...row,
        storageProvider:
          row.storageProvider === "cloudinary" ? "cloudinary" : "database",
      };
    }
    const now = new Date();
    const record: ProfileImageRecord = {
      id: generateUuid(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    localStore.state.profileImages.push(record);
    localStore.save();
    return record;
  },

  async findProfileImage(
    tenantId: string,
    imageId: string
  ): Promise<ProfileImageRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(profileImages)
        .where(
          and(eq(profileImages.tenantId, tenantId), eq(profileImages.id, imageId))
        )
        .limit(1);
      if (!row) return null;
      return {
        ...row,
        storageProvider:
          row.storageProvider === "cloudinary" ? "cloudinary" : "database",
      };
    }
    return (
      localStore.state.profileImages.find(
        (img) => img.tenantId === tenantId && img.id === imageId
      ) ?? null
    );
  },

  async deleteProfileImage(tenantId: string, imageId: string): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db
        .delete(profileImages)
        .where(
          and(eq(profileImages.tenantId, tenantId), eq(profileImages.id, imageId))
        );
      return;
    }
    const s = localStore.state;
    s.profileImages = s.profileImages.filter(
      (img) => !(img.tenantId === tenantId && img.id === imageId)
    );
    localStore.save();
  },

  // ---------------- STAGE 2: USER PROFILES ----------------
  async getOrCreateUserProfile(
    tenantId: string,
    userId: string,
    defaults?: { fullName?: string; email?: string }
  ): Promise<UserProfileRecord> {
    const db = getPostgresDb();
    if (db) {
      const [existing] = await db
        .select()
        .from(userProfiles)
        .where(
          and(eq(userProfiles.tenantId, tenantId), eq(userProfiles.userId, userId))
        )
        .limit(1);
      if (existing) return existing;

      const nameParts = (defaults?.fullName || "").trim().split(/\s+/).filter(Boolean);
      const [created] = await db
        .insert(userProfiles)
        .values({
          tenantId,
          userId,
          firstName: nameParts[0] || "",
          lastName: nameParts.slice(1).join(" "),
          displayName: defaults?.fullName || "",
          contactEmail: defaults?.email || "",
          phoneNumber: "",
          timezone: "UTC",
          preferredLanguage: "en",
        })
        .returning();
      return created;
    }

    const s = localStore.state;
    const existing = s.userProfiles.find(
      (p) => p.tenantId === tenantId && p.userId === userId
    );
    if (existing) return existing;
    const nameParts = (defaults?.fullName || "").trim().split(/\s+/).filter(Boolean);
    const now = new Date();
    const record: UserProfileRecord = {
      id: generateUuid(),
      tenantId,
      userId,
      firstName: nameParts[0] || "",
      lastName: nameParts.slice(1).join(" "),
      displayName: defaults?.fullName || "",
      contactEmail: defaults?.email || "",
      phoneNumber: "",
      timezone: "UTC",
      preferredLanguage: "en",
      profileImageId: null,
      createdAt: now,
      updatedAt: now,
    };
    s.userProfiles.push(record);
    localStore.save();
    return record;
  },

  async findUserProfile(
    tenantId: string,
    userId: string
  ): Promise<UserProfileRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(userProfiles)
        .where(
          and(eq(userProfiles.tenantId, tenantId), eq(userProfiles.userId, userId))
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.userProfiles.find(
        (p) => p.tenantId === tenantId && p.userId === userId
      ) ?? null
    );
  },

  async updateUserProfile(
    tenantId: string,
    userId: string,
    patch: Partial<
      Pick<
        UserProfileRecord,
        | "firstName"
        | "lastName"
        | "displayName"
        | "contactEmail"
        | "phoneNumber"
        | "timezone"
        | "preferredLanguage"
        | "profileImageId"
      >
    >
  ): Promise<UserProfileRecord> {
    const existing = await this.getOrCreateUserProfile(tenantId, userId);
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [updated] = await db
        .update(userProfiles)
        .set({ ...cleanPatch, updatedAt: now })
        .where(
          and(eq(userProfiles.tenantId, tenantId), eq(userProfiles.userId, userId))
        )
        .returning();
      return updated ?? existing;
    }
    Object.assign(existing, cleanPatch, { updatedAt: now });
    localStore.save();
    return existing;
  },

  // ---------------- STAGE 2: USER PREFERENCES ----------------
  async getOrCreateUserPreferences(
    tenantId: string,
    userId: string
  ): Promise<UserPreferencesRecord> {
    const db = getPostgresDb();
    if (db) {
      const [existing] = await db
        .select()
        .from(userPreferences)
        .where(
          and(
            eq(userPreferences.tenantId, tenantId),
            eq(userPreferences.userId, userId)
          )
        )
        .limit(1);
      if (existing) return existing;
      const [created] = await db
        .insert(userPreferences)
        .values({ tenantId, userId })
        .returning();
      return created;
    }
    const s = localStore.state;
    const existing = s.userPreferences.find(
      (p) => p.tenantId === tenantId && p.userId === userId
    );
    if (existing) return existing;
    const now = new Date();
    const created: UserPreferencesRecord = {
      id: generateUuid(),
      tenantId,
      userId,
      theme: "system",
      preferredLanguage: "en",
      timezone: "UTC",
      dateFormat: "MMM D, YYYY",
      timeFormat: "12h",
      defaultMailboxId: null,
      defaultSignatureId: null,
      replySignatureId: null,
      forwardSignatureId: null,
      autoInsertSignatureNew: true,
      autoInsertSignatureReply: true,
      autoInsertSignatureForward: false,
      readingPaneLayout: "split",
      messagesPerPage: 25,
      compactMode: false,
      showSnippets: true,
      createdAt: now,
      updatedAt: now,
    };
    s.userPreferences.push(created);
    localStore.save();
    return created;
  },

  async updateUserPreferences(
    tenantId: string,
    userId: string,
    patch: Partial<
      Omit<UserPreferencesRecord, "id" | "tenantId" | "userId" | "createdAt" | "updatedAt">
    >
  ): Promise<UserPreferencesRecord> {
    const existing = await this.getOrCreateUserPreferences(tenantId, userId);
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [updated] = await db
        .update(userPreferences)
        .set({ ...cleanPatch, updatedAt: now })
        .where(
          and(
            eq(userPreferences.tenantId, tenantId),
            eq(userPreferences.userId, userId)
          )
        )
        .returning();
      return updated ?? existing;
    }
    Object.assign(existing, cleanPatch, { updatedAt: now });
    localStore.save();
    return existing;
  },

  // ---------------- STAGE 2: NOTIFICATION PREFERENCES ----------------
  async getOrCreateNotificationPreferences(
    tenantId: string,
    userId: string
  ): Promise<NotificationPreferencesRecord> {
    const db = getPostgresDb();
    if (db) {
      const [existing] = await db
        .select()
        .from(notificationPreferences)
        .where(
          and(
            eq(notificationPreferences.tenantId, tenantId),
            eq(notificationPreferences.userId, userId)
          )
        )
        .limit(1);
      if (existing) return existing;
      const [created] = await db
        .insert(notificationPreferences)
        .values({ tenantId, userId })
        .returning();
      return created;
    }
    const s = localStore.state;
    const existing = s.notificationPreferences.find(
      (p) => p.tenantId === tenantId && p.userId === userId
    );
    if (existing) return existing;
    const created: NotificationPreferencesRecord = {
      id: generateUuid(),
      tenantId,
      userId,
      mailboxConnected: true,
      mailboxFailed: true,
      securityAlerts: true,
      profileUpdates: true,
      accountChanges: true,
      subscriptionChanges: true,
      adminAnnouncements: true,
      includeSensitivePreview: false,
      updatedAt: new Date(),
    };
    s.notificationPreferences.push(created);
    localStore.save();
    return created;
  },

  async updateNotificationPreferences(
    tenantId: string,
    userId: string,
    patch: Partial<
      Omit<NotificationPreferencesRecord, "id" | "tenantId" | "userId" | "updatedAt">
    >
  ): Promise<NotificationPreferencesRecord> {
    const existing = await this.getOrCreateNotificationPreferences(
      tenantId,
      userId
    );
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [updated] = await db
        .update(notificationPreferences)
        .set({ ...cleanPatch, updatedAt: now })
        .where(
          and(
            eq(notificationPreferences.tenantId, tenantId),
            eq(notificationPreferences.userId, userId)
          )
        )
        .returning();
      return updated ?? existing;
    }
    Object.assign(existing, cleanPatch, { updatedAt: now });
    localStore.save();
    return existing;
  },

  async markAllNotificationsRead(
    tenantId: string,
    userId: string
  ): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db
        .update(notifications)
        .set({ isRead: true })
        .where(eq(notifications.tenantId, tenantId));
      return;
    }
    let changed = false;
    for (const n of localStore.state.notifications) {
      if (
        n.tenantId === tenantId &&
        (!n.userId || n.userId === userId) &&
        !n.isRead
      ) {
        n.isRead = true;
        changed = true;
      }
    }
    if (changed) localStore.save();
  },

  // ---------------- STAGE 2: EMAIL SIGNATURES ----------------
  async listSignatures(
    tenantId: string,
    userId: string
  ): Promise<EmailSignatureRecord[]> {
    const db = getPostgresDb();
    if (db) {
      return db
        .select()
        .from(emailSignatures)
        .where(
          and(
            eq(emailSignatures.tenantId, tenantId),
            eq(emailSignatures.userId, userId)
          )
        )
        .orderBy(desc(emailSignatures.isDefault), emailSignatures.createdAt);
    }
    return localStore.state.emailSignatures
      .filter((s) => s.tenantId === tenantId && s.userId === userId)
      .sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });
  },

  async countUserSignatures(tenantId: string, userId: string): Promise<number> {
    const rows = await this.listSignatures(tenantId, userId);
    return rows.length;
  },

  async findSignature(
    tenantId: string,
    userId: string,
    signatureId: string
  ): Promise<EmailSignatureRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(emailSignatures)
        .where(
          and(
            eq(emailSignatures.tenantId, tenantId),
            eq(emailSignatures.userId, userId),
            eq(emailSignatures.id, signatureId)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.emailSignatures.find(
        (s) =>
          s.tenantId === tenantId && s.userId === userId && s.id === signatureId
      ) ?? null
    );
  },

  async createSignature(
    input: Omit<EmailSignatureRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<EmailSignatureRecord> {
    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        if (input.isDefault) {
          await tx
            .update(emailSignatures)
            .set({ isDefault: false })
            .where(
              and(
                eq(emailSignatures.tenantId, input.tenantId),
                eq(emailSignatures.userId, input.userId)
              )
            );
        }
        if (input.isDefaultReply) {
          await tx
            .update(emailSignatures)
            .set({ isDefaultReply: false })
            .where(
              and(
                eq(emailSignatures.tenantId, input.tenantId),
                eq(emailSignatures.userId, input.userId)
              )
            );
        }
        if (input.isDefaultForward) {
          await tx
            .update(emailSignatures)
            .set({ isDefaultForward: false })
            .where(
              and(
                eq(emailSignatures.tenantId, input.tenantId),
                eq(emailSignatures.userId, input.userId)
              )
            );
        }
        const [created] = await tx
          .insert(emailSignatures)
          .values(input)
          .returning();
        return created;
      });
    }
    const s = localStore.state;
    for (const existing of s.emailSignatures) {
      if (existing.tenantId === input.tenantId && existing.userId === input.userId) {
        if (input.isDefault) existing.isDefault = false;
        if (input.isDefaultReply) existing.isDefaultReply = false;
        if (input.isDefaultForward) existing.isDefaultForward = false;
      }
    }
    const now = new Date();
    const record: EmailSignatureRecord = {
      id: generateUuid(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    s.emailSignatures.push(record);
    localStore.save();
    return record;
  },

  async updateSignature(
    tenantId: string,
    userId: string,
    signatureId: string,
    patch: Partial<
      Omit<EmailSignatureRecord, "id" | "tenantId" | "userId" | "createdAt" | "updatedAt">
    >
  ): Promise<EmailSignatureRecord | null> {
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      return db.transaction(async (tx) => {
        if (cleanPatch.isDefault) {
          await tx
            .update(emailSignatures)
            .set({ isDefault: false })
            .where(
              and(
                eq(emailSignatures.tenantId, tenantId),
                eq(emailSignatures.userId, userId)
              )
            );
        }
        if (cleanPatch.isDefaultReply) {
          await tx
            .update(emailSignatures)
            .set({ isDefaultReply: false })
            .where(
              and(
                eq(emailSignatures.tenantId, tenantId),
                eq(emailSignatures.userId, userId)
              )
            );
        }
        if (cleanPatch.isDefaultForward) {
          await tx
            .update(emailSignatures)
            .set({ isDefaultForward: false })
            .where(
              and(
                eq(emailSignatures.tenantId, tenantId),
                eq(emailSignatures.userId, userId)
              )
            );
        }
        const [updated] = await tx
          .update(emailSignatures)
          .set({ ...cleanPatch, updatedAt: now })
          .where(
            and(
              eq(emailSignatures.tenantId, tenantId),
              eq(emailSignatures.userId, userId),
              eq(emailSignatures.id, signatureId)
            )
          )
          .returning();
        return updated ?? null;
      });
    }
    const s = localStore.state;
    const target = s.emailSignatures.find(
      (sig) =>
        sig.tenantId === tenantId &&
        sig.userId === userId &&
        sig.id === signatureId
    );
    if (!target) return null;
    for (const existing of s.emailSignatures) {
      if (existing.tenantId === tenantId && existing.userId === userId && existing.id !== signatureId) {
        if (cleanPatch.isDefault) existing.isDefault = false;
        if (cleanPatch.isDefaultReply) existing.isDefaultReply = false;
        if (cleanPatch.isDefaultForward) existing.isDefaultForward = false;
      }
    }
    Object.assign(target, cleanPatch, { updatedAt: now });
    localStore.save();
    return target;
  },

  async deleteSignature(
    tenantId: string,
    userId: string,
    signatureId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(emailSignatures)
        .where(
          and(
            eq(emailSignatures.tenantId, tenantId),
            eq(emailSignatures.userId, userId),
            eq(emailSignatures.id, signatureId)
          )
        )
        .returning({ id: emailSignatures.id });
      return rows.length > 0;
    }
    const s = localStore.state;
    const idx = s.emailSignatures.findIndex(
      (sig) =>
        sig.tenantId === tenantId &&
        sig.userId === userId &&
        sig.id === signatureId
    );
    if (idx === -1) return false;
    s.emailSignatures.splice(idx, 1);
    localStore.save();
    return true;
  },

  // ---------------- STAGE 2: CONTACT GROUPS & CONTACTS ----------------
  async listContactGroups(
    tenantId: string,
    userId: string
  ): Promise<ContactGroupRecord[]> {
    const db = getPostgresDb();
    if (db) {
      return db
        .select()
        .from(contactGroups)
        .where(
          and(
            eq(contactGroups.tenantId, tenantId),
            eq(contactGroups.userId, userId)
          )
        )
        .orderBy(contactGroups.name);
    }
    return localStore.state.contactGroups
      .filter((g) => g.tenantId === tenantId && g.userId === userId)
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  async createContactGroup(input: {
    tenantId: string;
    userId: string;
    name: string;
    description?: string;
  }): Promise<ContactGroupRecord> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .insert(contactGroups)
        .values({
          tenantId: input.tenantId,
          userId: input.userId,
          name: input.name.trim(),
          description: input.description?.trim() ?? "",
        })
        .returning();
      return row;
    }
    const s = localStore.state;
    const normalized = input.name.trim().toLowerCase();
    const existing = s.contactGroups.find(
      (g) =>
        g.tenantId === input.tenantId &&
        g.userId === input.userId &&
        g.name.toLowerCase() === normalized
    );
    if (existing) {
      throw new Error("A contact group with this name already exists.");
    }
    const now = new Date();
    const record: ContactGroupRecord = {
      id: generateUuid(),
      tenantId: input.tenantId,
      userId: input.userId,
      name: input.name.trim(),
      description: input.description?.trim() ?? "",
      createdAt: now,
      updatedAt: now,
    };
    s.contactGroups.push(record);
    localStore.save();
    return record;
  },

  async deleteContactGroup(
    tenantId: string,
    userId: string,
    groupId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(contactGroups)
        .where(
          and(
            eq(contactGroups.tenantId, tenantId),
            eq(contactGroups.userId, userId),
            eq(contactGroups.id, groupId)
          )
        )
        .returning({ id: contactGroups.id });
      return rows.length > 0;
    }
    const s = localStore.state;
    const idx = s.contactGroups.findIndex(
      (g) => g.tenantId === tenantId && g.userId === userId && g.id === groupId
    );
    if (idx === -1) return false;
    s.contactGroups.splice(idx, 1);
    for (const c of s.contacts) {
      if (c.tenantId === tenantId && c.userId === userId && c.groupId === groupId) {
        c.groupId = null;
      }
    }
    localStore.save();
    return true;
  },

  async listContacts(
    tenantId: string,
    userId: string,
    opts?: { search?: string; groupId?: string; favoriteOnly?: boolean }
  ): Promise<ContactRecord[]> {
    const db = getPostgresDb();
    let rows: ContactRecord[];
    if (db) {
      rows = await db
        .select()
        .from(contacts)
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.userId, userId)))
        .orderBy(desc(contacts.isFavorite), contacts.firstName, contacts.emailAddress);
    } else {
      rows = localStore.state.contacts
        .filter((c) => c.tenantId === tenantId && c.userId === userId)
        .sort((a, b) => {
          if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1;
          const nameA = `${a.firstName} ${a.lastName}`.trim() || a.emailAddress;
          const nameB = `${b.firstName} ${b.lastName}`.trim() || b.emailAddress;
          return nameA.localeCompare(nameB);
        });
    }
    if (opts?.favoriteOnly) {
      rows = rows.filter((c) => c.isFavorite);
    }
    if (opts?.groupId) {
      rows = rows.filter((c) => c.groupId === opts.groupId);
    }
    if (opts?.search?.trim()) {
      const q = opts.search.trim().toLowerCase();
      rows = rows.filter(
        (c) =>
          c.firstName.toLowerCase().includes(q) ||
          c.lastName.toLowerCase().includes(q) ||
          c.emailAddress.toLowerCase().includes(q) ||
          c.company.toLowerCase().includes(q) ||
          c.phoneNumber.toLowerCase().includes(q)
      );
    }
    return rows;
  },

  async findContactByEmail(
    tenantId: string,
    userId: string,
    emailAddress: string
  ): Promise<ContactRecord | null> {
    const normalized = emailAddress.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.tenantId, tenantId),
            eq(contacts.userId, userId),
            eq(contacts.emailAddress, normalized)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.contacts.find(
        (c) =>
          c.tenantId === tenantId &&
          c.userId === userId &&
          c.emailAddress === normalized
      ) ?? null
    );
  },

  async findContactById(
    tenantId: string,
    userId: string,
    contactId: string
  ): Promise<ContactRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.tenantId, tenantId),
            eq(contacts.userId, userId),
            eq(contacts.id, contactId)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.contacts.find(
        (c) => c.tenantId === tenantId && c.userId === userId && c.id === contactId
      ) ?? null
    );
  },

  async createContact(
    input: Omit<ContactRecord, "id" | "createdAt" | "updatedAt">
  ): Promise<ContactRecord> {
    const emailAddress = input.emailAddress.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .insert(contacts)
        .values({ ...input, emailAddress })
        .returning();
      return row;
    }
    const s = localStore.state;
    if (
      s.contacts.some(
        (c) =>
          c.tenantId === input.tenantId &&
          c.userId === input.userId &&
          c.emailAddress === emailAddress
      )
    ) {
      throw new Error("A contact with this email address already exists.");
    }
    const now = new Date();
    const record: ContactRecord = {
      id: generateUuid(),
      ...input,
      emailAddress,
      createdAt: now,
      updatedAt: now,
    };
    s.contacts.push(record);
    localStore.save();
    return record;
  },

  async updateContact(
    tenantId: string,
    userId: string,
    contactId: string,
    patch: Partial<
      Omit<ContactRecord, "id" | "tenantId" | "userId" | "createdAt" | "updatedAt">
    >
  ): Promise<ContactRecord | null> {
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined)
    ) as typeof patch;
    if (cleanPatch.emailAddress) {
      cleanPatch.emailAddress = cleanPatch.emailAddress.trim().toLowerCase();
    }
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .update(contacts)
        .set({ ...cleanPatch, updatedAt: now })
        .where(
          and(
            eq(contacts.tenantId, tenantId),
            eq(contacts.userId, userId),
            eq(contacts.id, contactId)
          )
        )
        .returning();
      return row ?? null;
    }
    const target = localStore.state.contacts.find(
      (c) => c.tenantId === tenantId && c.userId === userId && c.id === contactId
    );
    if (!target) return null;
    Object.assign(target, cleanPatch, { updatedAt: now });
    localStore.save();
    return target;
  },

  async deleteContact(
    tenantId: string,
    userId: string,
    contactId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(contacts)
        .where(
          and(
            eq(contacts.tenantId, tenantId),
            eq(contacts.userId, userId),
            eq(contacts.id, contactId)
          )
        )
        .returning({ id: contacts.id });
      return rows.length > 0;
    }
    const s = localStore.state;
    const idx = s.contacts.findIndex(
      (c) => c.tenantId === tenantId && c.userId === userId && c.id === contactId
    );
    if (idx === -1) return false;
    s.contacts.splice(idx, 1);
    localStore.save();
    return true;
  },

  // ---------------- STAGE 2: TWO-FACTOR AUTH & RECOVERY CODES ----------------
  async findTwoFactorAuth(
    userId: string
  ): Promise<TwoFactorAuthRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(twoFactorAuth)
        .where(eq(twoFactorAuth.userId, userId))
        .limit(1);
      return row ?? null;
    }
    return localStore.state.twoFactorAuth.find((t) => t.userId === userId) ?? null;
  },

  async upsertTwoFactorAuth(input: {
    tenantId: string;
    userId: string;
    enabled: boolean;
    secretCiphertext: string;
    secretIv: string;
    secretAuthTag: string;
    keyVersion: number;
    verifiedAt?: Date | null;
    lastUsedAt?: Date | null;
  }): Promise<TwoFactorAuthRecord> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [existing] = await db
        .select()
        .from(twoFactorAuth)
        .where(eq(twoFactorAuth.userId, input.userId))
        .limit(1);
      if (existing) {
        const [updated] = await db
          .update(twoFactorAuth)
          .set({ ...input, updatedAt: now })
          .where(eq(twoFactorAuth.userId, input.userId))
          .returning();
        return updated;
      }
      const [created] = await db
        .insert(twoFactorAuth)
        .values({
          ...input,
          verifiedAt: input.verifiedAt ?? null,
          lastUsedAt: input.lastUsedAt ?? null,
        })
        .returning();
      return created;
    }
    const s = localStore.state;
    const existing = s.twoFactorAuth.find((t) => t.userId === input.userId);
    if (existing) {
      Object.assign(existing, input, { updatedAt: now });
      localStore.save();
      return existing;
    }
    const created: TwoFactorAuthRecord = {
      id: generateUuid(),
      ...input,
      verifiedAt: input.verifiedAt ?? null,
      lastUsedAt: input.lastUsedAt ?? null,
      createdAt: now,
      updatedAt: now,
    };
    s.twoFactorAuth.push(created);
    localStore.save();
    return created;
  },

  async updateTwoFactorLastUsed(userId: string): Promise<void> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      await db
        .update(twoFactorAuth)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(eq(twoFactorAuth.userId, userId));
      return;
    }
    const existing = localStore.state.twoFactorAuth.find(
      (t) => t.userId === userId
    );
    if (existing) {
      existing.lastUsedAt = now;
      existing.updatedAt = now;
      localStore.save();
    }
  },

  async deleteTwoFactorAuth(userId: string): Promise<void> {
    const db = getPostgresDb();
    if (db) {
      await db.delete(twoFactorAuth).where(eq(twoFactorAuth.userId, userId));
      await db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
      return;
    }
    const s = localStore.state;
    s.twoFactorAuth = s.twoFactorAuth.filter((t) => t.userId !== userId);
    s.recoveryCodes = s.recoveryCodes.filter((c) => c.userId !== userId);
    localStore.save();
  },

  async replaceRecoveryCodes(
    tenantId: string,
    userId: string,
    codeHashes: string[]
  ): Promise<void> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      await db.transaction(async (tx) => {
        await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
        if (codeHashes.length > 0) {
          await tx.insert(recoveryCodes).values(
            codeHashes.map((codeHash) => ({ tenantId, userId, codeHash }))
          );
        }
      });
      return;
    }
    const s = localStore.state;
    s.recoveryCodes = s.recoveryCodes.filter((c) => c.userId !== userId);
    for (const codeHash of codeHashes) {
      s.recoveryCodes.push({
        id: generateUuid(),
        tenantId,
        userId,
        codeHash,
        usedAt: null,
        createdAt: now,
      });
    }
    localStore.save();
  },

  async countRemainingRecoveryCodes(userId: string): Promise<number> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(recoveryCodes)
        .where(
          and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt))
        );
      return row?.count ?? 0;
    }
    return localStore.state.recoveryCodes.filter(
      (c) => c.userId === userId && !c.usedAt
    ).length;
  },

  async consumeRecoveryCode(
    userId: string,
    codeHash: string
  ): Promise<boolean> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .update(recoveryCodes)
        .set({ usedAt: now })
        .where(
          and(
            eq(recoveryCodes.userId, userId),
            eq(recoveryCodes.codeHash, codeHash),
            isNull(recoveryCodes.usedAt)
          )
        )
        .returning({ id: recoveryCodes.id });
      return rows.length > 0;
    }
    const target = localStore.state.recoveryCodes.find(
      (c) => c.userId === userId && c.codeHash === codeHash && !c.usedAt
    );
    if (!target) return false;
    target.usedAt = now;
    localStore.save();
    return true;
  },

  // ---------------- STAGE 2: WORKSPACE INVITATIONS ----------------
  async createWorkspaceInvitation(input: {
    tenantId: string;
    invitedByUserId: string;
    email: string;
    role: "admin" | "member";
    tokenHash: string;
    assignedMailboxes: WorkspaceInvitationAssignmentSpec[];
    expiresAt: Date;
  }): Promise<WorkspaceInvitationRecord> {
    const email = input.email.trim().toLowerCase();
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .insert(workspaceInvitations)
        .values({
          tenantId: input.tenantId,
          invitedByUserId: input.invitedByUserId,
          email,
          role: input.role,
          tokenHash: input.tokenHash,
          assignedMailboxes: input.assignedMailboxes,
          status: "pending",
          expiresAt: input.expiresAt,
        })
        .returning();
      return {
        ...row,
        role: row.role === "admin" ? "admin" : "member",
      };
    }
    const record: WorkspaceInvitationRecord = {
      id: generateUuid(),
      tenantId: input.tenantId,
      invitedByUserId: input.invitedByUserId,
      email,
      role: input.role,
      tokenHash: input.tokenHash,
      assignedMailboxes: input.assignedMailboxes,
      status: "pending",
      expiresAt: input.expiresAt,
      acceptedAt: null,
      createdAt: new Date(),
    };
    localStore.state.workspaceInvitations.push(record);
    localStore.save();
    return record;
  },

  async listWorkspaceInvitations(
    tenantId: string
  ): Promise<WorkspaceInvitationRecord[]> {
    const now = Date.now();
    const db = getPostgresDb();
    let rows: WorkspaceInvitationRecord[];
    if (db) {
      const dbRows = await db
        .select()
        .from(workspaceInvitations)
        .where(eq(workspaceInvitations.tenantId, tenantId))
        .orderBy(desc(workspaceInvitations.createdAt));
      rows = dbRows.map((r) => ({
        ...r,
        role: r.role === "admin" ? "admin" : "member",
      }));
    } else {
      rows = localStore.state.workspaceInvitations
        .filter((i) => i.tenantId === tenantId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    return rows.map((r) =>
      r.status === "pending" && r.expiresAt.getTime() <= now
        ? { ...r, status: "expired" as const }
        : r
    );
  },

  async countPendingInvitations(tenantId: string): Promise<number> {
    const all = await this.listWorkspaceInvitations(tenantId);
    return all.filter((i) => i.status === "pending").length;
  },

  async findInvitationByTokenHash(
    tokenHash: string
  ): Promise<WorkspaceInvitationRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(workspaceInvitations)
        .where(eq(workspaceInvitations.tokenHash, tokenHash))
        .limit(1);
      if (!row) return null;
      return {
        ...row,
        role: row.role === "admin" ? "admin" : "member",
      };
    }
    return (
      localStore.state.workspaceInvitations.find(
        (i) => i.tokenHash === tokenHash
      ) ?? null
    );
  },

  async updateInvitationStatus(
    tenantId: string,
    invitationId: string,
    status: "pending" | "accepted" | "revoked" | "expired",
    acceptedAt?: Date | null
  ): Promise<WorkspaceInvitationRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .update(workspaceInvitations)
        .set({
          status,
          acceptedAt: acceptedAt !== undefined ? acceptedAt : undefined,
        })
        .where(
          and(
            eq(workspaceInvitations.tenantId, tenantId),
            eq(workspaceInvitations.id, invitationId)
          )
        )
        .returning();
      if (!row) return null;
      return {
        ...row,
        role: row.role === "admin" ? "admin" : "member",
      };
    }
    const found = localStore.state.workspaceInvitations.find(
      (i) => i.tenantId === tenantId && i.id === invitationId
    );
    if (!found) return null;
    found.status = status;
    if (acceptedAt !== undefined) found.acceptedAt = acceptedAt;
    localStore.save();
    return found;
  },

  // ---------------- STAGE 2: MAILBOX ASSIGNMENTS ----------------
  async listMailboxAssignments(
    tenantId: string,
    filter?: { userId?: string; emailAccountId?: string }
  ): Promise<MailboxAssignmentRecord[]> {
    const db = getPostgresDb();
    let rows: MailboxAssignmentRecord[];
    if (db) {
      rows = await db
        .select()
        .from(mailboxAssignments)
        .where(eq(mailboxAssignments.tenantId, tenantId));
    } else {
      rows = localStore.state.mailboxAssignments.filter(
        (a) => a.tenantId === tenantId
      );
    }
    if (filter?.userId) {
      rows = rows.filter((a) => a.userId === filter.userId);
    }
    if (filter?.emailAccountId) {
      rows = rows.filter((a) => a.emailAccountId === filter.emailAccountId);
    }
    return rows;
  },

  async findMailboxAssignment(
    tenantId: string,
    emailAccountId: string,
    userId: string
  ): Promise<MailboxAssignmentRecord | null> {
    const db = getPostgresDb();
    if (db) {
      const [row] = await db
        .select()
        .from(mailboxAssignments)
        .where(
          and(
            eq(mailboxAssignments.tenantId, tenantId),
            eq(mailboxAssignments.emailAccountId, emailAccountId),
            eq(mailboxAssignments.userId, userId)
          )
        )
        .limit(1);
      return row ?? null;
    }
    return (
      localStore.state.mailboxAssignments.find(
        (a) =>
          a.tenantId === tenantId &&
          a.emailAccountId === emailAccountId &&
          a.userId === userId
      ) ?? null
    );
  },

  async upsertMailboxAssignment(input: {
    tenantId: string;
    emailAccountId: string;
    userId: string;
    assignedByUserId: string | null;
    canView: boolean;
    canRead: boolean;
    canSend: boolean;
    canManageFolders: boolean;
  }): Promise<MailboxAssignmentRecord> {
    const now = new Date();
    const db = getPostgresDb();
    if (db) {
      const [existing] = await db
        .select()
        .from(mailboxAssignments)
        .where(
          and(
            eq(mailboxAssignments.tenantId, input.tenantId),
            eq(mailboxAssignments.emailAccountId, input.emailAccountId),
            eq(mailboxAssignments.userId, input.userId)
          )
        )
        .limit(1);
      if (existing) {
        const [updated] = await db
          .update(mailboxAssignments)
          .set({
            assignedByUserId: input.assignedByUserId,
            canView: input.canView,
            canRead: input.canRead,
            canSend: input.canSend,
            canManageFolders: input.canManageFolders,
            updatedAt: now,
          })
          .where(eq(mailboxAssignments.id, existing.id))
          .returning();
        return updated;
      }
      const [created] = await db
        .insert(mailboxAssignments)
        .values(input)
        .returning();
      return created;
    }
    const s = localStore.state;
    const existing = s.mailboxAssignments.find(
      (a) =>
        a.tenantId === input.tenantId &&
        a.emailAccountId === input.emailAccountId &&
        a.userId === input.userId
    );
    if (existing) {
      Object.assign(existing, input, { updatedAt: now });
      localStore.save();
      return existing;
    }
    const created: MailboxAssignmentRecord = {
      id: generateUuid(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    s.mailboxAssignments.push(created);
    localStore.save();
    return created;
  },

  async deleteMailboxAssignment(
    tenantId: string,
    emailAccountId: string,
    userId: string
  ): Promise<boolean> {
    const db = getPostgresDb();
    if (db) {
      const rows = await db
        .delete(mailboxAssignments)
        .where(
          and(
            eq(mailboxAssignments.tenantId, tenantId),
            eq(mailboxAssignments.emailAccountId, emailAccountId),
            eq(mailboxAssignments.userId, userId)
          )
        )
        .returning({ id: mailboxAssignments.id });
      return rows.length > 0;
    }
    const s = localStore.state;
    const idx = s.mailboxAssignments.findIndex(
      (a) =>
        a.tenantId === tenantId &&
        a.emailAccountId === emailAccountId &&
        a.userId === userId
    );
    if (idx === -1) return false;
    s.mailboxAssignments.splice(idx, 1);
    localStore.save();
    return true;
  },
};
