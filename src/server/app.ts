import express from "express";
import cookieParser from "cookie-parser";
import { config } from "./config.ts";
import { authRouter } from "./routes/auth.ts";
import { mailboxesRouter } from "./routes/mailboxes.ts";
import { messagesRouter } from "./routes/messages.ts";
import { draftsRouter } from "./routes/drafts.ts";
import { workspaceRouter } from "./routes/workspace.ts";
import { profileRouter } from "./routes/profile.ts";
import { signaturesRouter } from "./routes/signatures.ts";
import { contactsRouter } from "./routes/contacts.ts";
import { preferencesRouter } from "./routes/preferences.ts";
import { twoFactorRouter } from "./routes/twoFactor.ts";
import { platformRouter } from "./routes/platform.ts";
import { publicAvatarsRouter } from "./routes/publicAvatars.ts";
import { errorHandler } from "./middleware/errorHandler.ts";
import { checkDatabaseHealth } from "../db/index.ts";
import { getPlatformMailerStatus } from "./services/platformMailer.ts";

export function createApiApp(): express.Express {
  const app = express();
  app.set("trust proxy", 1);

  // Strict allowlist CORS for split Vercel (frontend) + Cloud Run (backend) deployments.
  // Never emits Access-Control-Allow-Origin: * on authenticated routes.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.length > 0) {
      const normalized = origin.replace(/\/$/, "");
      if (config.allowedOrigins.includes(normalized)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader(
          "Access-Control-Allow-Methods",
          "GET,POST,PUT,PATCH,DELETE,OPTIONS"
        );
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type,Authorization,X-Requested-With,Idempotency-Key,X-Idempotency-Key,X-Platform-Key-Id"
        );
        res.setHeader(
          "Access-Control-Expose-Headers",
          "X-Idempotent-Replay,Retry-After"
        );
      }
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Baseline security headers (avoid X-Frame-Options so AI Studio HTTPS iframe preview works)
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-XSS-Protection", "0");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()"
    );
    next();
  });

  app.use(cookieParser());
  app.use(
    express.json({
      limit: "2mb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: false, limit: "2mb" }));

  // Mount versioned Super Admin integration API
  app.use("/api/v1/platform", platformRouter);

  // Public read-only sender avatars (zero credentials or email data exposed)
  app.use("/api/public/avatars", publicAvatarsRouter);

  // Simple health check for Cloud Run / Vercel & browser verification
  app.get("/api/health", async (_req, res) => {
    const hasDbUrl = Boolean(process.env.DATABASE_URL?.trim());
    const dbHealth = hasDbUrl
      ? await checkDatabaseHealth()
      : { dbConnected: false, schemaReady: false };
    const mailer = getPlatformMailerStatus();
    res.json({
      ok: true,
      service: "mailharbor-api",
      runtime: process.env.VERCEL === "1" ? "vercel-serverless" : "node",
      databaseMode: hasDbUrl ? "postgresql" : "local_ephemeral",
      dbConnected: hasDbUrl ? dbHealth.dbConnected : undefined,
      schemaReady: hasDbUrl ? dbHealth.schemaReady : undefined,
      missingMigrations:
        hasDbUrl && dbHealth.missingMigrations?.length
          ? dbHealth.missingMigrations
          : undefined,
      dbErrorCode: dbHealth.errorCode,
      mailer,
      timestamp: new Date().toISOString(),
    });
  });

  // Mount customer webmail APIs
  app.use("/api/auth", authRouter);
  app.use("/api/mailboxes", mailboxesRouter);
  app.use("/api/messages", messagesRouter);
  app.use("/api/drafts", draftsRouter);
  app.use("/api/workspace", workspaceRouter);
  app.use("/api/profile", profileRouter);
  app.use("/api/signatures", signaturesRouter);
  app.use("/api/contacts", contactsRouter);
  app.use("/api/preferences", preferencesRouter);
  app.use("/api/2fa", twoFactorRouter);

  app.use("/api/*", (_req, res) => {
    res.status(404).json({ error: "API route not found.", code: "NOT_FOUND" });
  });

  app.use(errorHandler);
  return app;
}
