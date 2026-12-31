import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { EntitlementError } from "../services/entitlement.ts";
import { SsrfProtectionError } from "../security/ssrf.ts";

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: err.issues[0]?.message || "Invalid request payload.",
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

  if (status >= 500) {
    const errCode = (err as { code?: string })?.code;
    console.error(
      "[api] Internal error:",
      errCode ? `[${errCode}]` : "",
      (err as Error)?.message || err
    );
  }

  res.status(status >= 400 && status < 600 ? status : 500).json({
    error:
      status >= 500
        ? "An unexpected server error occurred. Please try again."
        : (err as Error)?.message || "Request failed.",
    code: status >= 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR",
  });
}
