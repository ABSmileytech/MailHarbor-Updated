import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.ts";

let poolInstance: Pool | null = null;
let dbInstance: NodePgDatabase<typeof schema> | null = null;

function buildPoolConfig(connectionString: string) {
  const isLocal =
    connectionString.includes("localhost") ||
    connectionString.includes("127.0.0.1");

  let normalizedUrl = connectionString;
  let ssl: false | { rejectUnauthorized: boolean } | undefined = isLocal
    ? false
    : { rejectUnauthorized: false };

  // pg-connection-string parses ?sslmode=require as ssl: {} which overrides Pool's
  // ssl: { rejectUnauthorized: false } inside pg.Client (causing SELF_SIGNED_CERT_IN_CHAIN
  // against Supabase pooler on Node 22+/26). Normalize require/prefer/no-verify so our
  // explicit SSL setting applies consistently while honoring verify-full/verify-ca/disable.
  try {
    const parsed = new URL(connectionString);
    const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
    if (sslMode === "disable") {
      ssl = false;
    } else if (sslMode === "verify-full" || sslMode === "verify-ca") {
      ssl = undefined;
    } else if (
      sslMode === "require" ||
      sslMode === "prefer" ||
      sslMode === "no-verify"
    ) {
      parsed.searchParams.delete("sslmode");
      normalizedUrl = parsed.toString();
      ssl = { rejectUnauthorized: false };
    }
  } catch {
    // Leave connectionString as-is if it cannot be parsed as a standard URL.
  }

  return {
    connectionString: normalizedUrl,
    max: process.env.VERCEL === "1" ? 3 : 10,
    idleTimeoutMillis: process.env.VERCEL === "1" ? 15_000 : 30_000,
    connectionTimeoutMillis: 10_000,
    ...(ssl !== undefined ? { ssl } : {}),
  };
}

/**
 * Lazily initializes the PostgreSQL connection pool for Supabase / external Postgres.
 * Never connects eagerly at module load time.
 */
export function getPostgresDb(): NodePgDatabase<typeof schema> | null {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    return null;
  }

  if (!poolInstance) {
    poolInstance = new Pool(buildPoolConfig(connectionString));

    poolInstance.on("error", (err) => {
      console.error("[postgres] Unexpected pool error:", err.message);
    });
  }

  if (!dbInstance) {
    dbInstance = drizzle(poolInstance, { schema });
  }

  return dbInstance;
}

export async function closePostgresPool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
    dbInstance = null;
  }
}

export async function pingPostgres(): Promise<boolean> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return false;
  getPostgresDb();
  if (!poolInstance) return false;
  try {
    await poolInstance.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

export async function checkDatabaseHealth(): Promise<{
  dbConnected: boolean;
  schemaReady: boolean;
  missingMigrations?: string[];
  errorCode?: string;
}> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    return { dbConnected: false, schemaReady: false };
  }
  getPostgresDb();
  if (!poolInstance) {
    return { dbConnected: false, schemaReady: false };
  }
  try {
    await poolInstance.query("SELECT 1");
  } catch (err) {
    const code =
      (err as { code?: string; cause?: { code?: string } })?.code ||
      (err as { cause?: { code?: string } })?.cause?.code;
    return {
      dbConnected: false,
      schemaReady: false,
      errorCode: code || "CONNECTION_FAILED",
    };
  }
  try {
    const result = await poolInstance.query<{
      table_name: string;
      column_name: string;
    }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (
           (table_name = 'users' AND column_name = 'email')
           OR (table_name = 'user_sessions' AND column_name = 'session_scope')
           OR (table_name = 'email_accounts' AND column_name = 'webmail_login_enabled')
           OR (table_name = 'user_profiles' AND column_name = 'user_id')
           OR (table_name = 'two_factor_auth' AND column_name = 'enabled')
           OR (table_name = 'workspace_invitations' AND column_name = 'token_hash')
           OR (table_name = 'mailbox_assignments' AND column_name = 'email_account_id')
           OR (table_name = 'subscription_entitlements' AND column_name = 'licence_key')
           OR (table_name = 'tenant_licences' AND column_name = 'licence_key')
         )`
    );
    const present = new Set(
      result.rows.map((r) => `${r.table_name}.${r.column_name}`)
    );
    const missingMigrations: string[] = [];
    if (!present.has("users.email")) {
      missingMigrations.push("0001_initial_schema.sql");
    }
    if (
      !present.has("user_sessions.session_scope") ||
      !present.has("email_accounts.webmail_login_enabled")
    ) {
      missingMigrations.push("0002_mailbox_login_and_avatars.sql");
    }
    if (
      !present.has("user_profiles.user_id") ||
      !present.has("two_factor_auth.enabled") ||
      !present.has("workspace_invitations.token_hash") ||
      !present.has("mailbox_assignments.email_account_id")
    ) {
      missingMigrations.push("0003_stage2_workspace_and_features.sql");
    }
    if (
      !present.has("subscription_entitlements.licence_key") ||
      !present.has("tenant_licences.licence_key")
    ) {
      missingMigrations.push("0004_licence_sync_and_activation.sql");
    }
    return {
      dbConnected: true,
      schemaReady: missingMigrations.length === 0,
      missingMigrations:
        missingMigrations.length > 0 ? missingMigrations : undefined,
    };
  } catch (err) {
    const code =
      (err as { code?: string; cause?: { code?: string } })?.code ||
      (err as { cause?: { code?: string } })?.cause?.code;
    return {
      dbConnected: true,
      schemaReady: false,
      errorCode: code || "SCHEMA_CHECK_FAILED",
    };
  }
}
