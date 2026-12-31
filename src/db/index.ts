import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.ts";

let poolInstance: Pool | null = null;
let dbInstance: NodePgDatabase<typeof schema> | null = null;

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
    const isLocal =
      connectionString.includes("localhost") ||
      connectionString.includes("127.0.0.1");

    poolInstance = new Pool({
      connectionString,
      max: process.env.VERCEL === "1" ? 3 : 10,
      idleTimeoutMillis: process.env.VERCEL === "1" ? 15_000 : 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: isLocal ? false : { rejectUnauthorized: false },
    });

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
    const code = (err as { code?: string })?.code;
    return {
      dbConnected: false,
      schemaReady: false,
      errorCode: code || "CONNECTION_FAILED",
    };
  }
  try {
    const result = await poolInstance.query(
      `SELECT count(*)::int AS found
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (
           (table_name = 'user_sessions' AND column_name = 'session_scope')
           OR (table_name = 'email_accounts' AND column_name = 'webmail_login_enabled')
           OR (table_name = 'user_profiles' AND column_name = 'user_id')
           OR (table_name = 'mailbox_assignments' AND column_name = 'email_account_id')
         )`
    );
    const found = Number(result.rows[0]?.found ?? 0);
    return { dbConnected: true, schemaReady: found >= 4 };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    return {
      dbConnected: true,
      schemaReady: false,
      errorCode: code || "SCHEMA_CHECK_FAILED",
    };
  }
}
