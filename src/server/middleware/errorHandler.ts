import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { EntitlementError } from "../services/entitlement.ts";
import { SsrfProtectionError } from "../security/ssrf.ts";

function getErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string" && direct) return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string" && nested) return nested;
  }
  return undefined;
}

function redactMessage(raw: string): string {
  return raw.replace(
    /postgres(?:ql)?:\/\/[^\s'"]+/gi,
    "postgresql://[REDACTED]"
  );
}

const SCHEMA_MISMATCH_CODES = new Set(["42703", "42P01"]);
const SSL_ERROR_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const CONNECTION_ERROR_CODES = new Set([
  "28P01",
  "28000",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "08001",
  "08003",
  "08006",
  "57P01",
]);

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof ZodError) {
    const firstIssue = err.issues[0];
    const firstPath = firstIssue?.path.join(".");
    const firstMessage = firstIssue?.message || "Invalid request payload.";
    res.status(400).json({
      error: firstPath ? `${firstPath}: ${firstMessage}` : firstMessage,
      code: "VALIDATION_ERROR",
      issues: err.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
    return;
  }

  if (err instanceof EntitlementError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
    });
    return;
  }

  if (err instanceof SsrfProtectionError) {
    res.status(400).json({
      error: err.message,
      code: "HOST_NOT_ALLOWED",
    });
    return;
  }

  const status =
    (err as { status?: number; statusCode?: number })?.status ||
    (err as { statusCode?: number })?.statusCode ||
    500;
  const errCode = getErrorCode(err);

  if (status >= 500) {
    const rawMsg =
      (err as { cause?: { message?: string } })?.cause?.message ||
      (err as Error)?.message ||
      String(err);
    console.error(
      "[api] Internal error:",
      errCode ? `[${errCode}]` : "",
      redactMessage(rawMsg)
    );

    if (errCode && SCHEMA_MISMATCH_CODES.has(errCode)) {
      res.status(503).json({
        error:
          "Database schema is out of date. Run migrations 0001 through 0004 in Supabase and try again.",
        code: "DATABASE_SCHEMA_OUTDATED",
      });
      return;
    }

    if (errCode && SSL_ERROR_CODES.has(errCode)) {
      res.status(503).json({
        error:
          "Secure database connection failed. Check your DATABASE_URL SSL settings and try again.",
        code: "DATABASE_SSL_ERROR",
      });
      return;
    }

    if (errCode && CONNECTION_ERROR_CODES.has(errCode)) {
      res.status(503).json({
        error:
          "Unable to connect to the database. Verify DATABASE_URL and try again.",
        code: "DATABASE_UNAVAILABLE",
      });
      return;
    }
  }

  res.status(status >= 400 && status < 600 ? status : 500).json({
    error:
      status >= 500
        ? "An unexpected server error occurred. Please try again."
        : (err as Error)?.message || "Request failed.",
    code: status >= 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR",
  });
}
