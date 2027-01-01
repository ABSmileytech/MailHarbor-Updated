import { importSPKI, jwtVerify, type JWTPayload } from "jose";
import type { Request, Response, NextFunction } from "express";
import { config } from "../config.ts";
import { store } from "../db/store.ts";
import {
  computeBodySha256Hex,
  timingSafeHexEqual,
  timingSafeStringEqual,
} from "../services/platformSigning.ts";

export interface PlatformCaller {
  issuer: string;
  audience: string;
  keyId: string | null;
  jti: string;
  idempotencyKey: string;
  scopes: string[];
  issuedAt: Date;
}

declare global {
  namespace Express {
    interface Request {
      platformCaller?: PlatformCaller;
      rawBody?: Buffer;
    }
  }
}

let cachedKeyPem = "";
let cachedKeyAlg = "";
let cachedKeyObject: CryptoKey | Uint8Array | null = null;

async function getVerificationKey(pem: string, alg: string) {
  if (cachedKeyObject && cachedKeyPem === pem && cachedKeyAlg === alg) {
    return cachedKeyObject;
  }
  const key = await importSPKI(pem, alg);
  cachedKeyPem = pem;
  cachedKeyAlg = alg;
  cachedKeyObject = key;
  return key;
}

export function clearPlatformKeyCache(): void {
  cachedKeyPem = "";
  cachedKeyAlg = "";
  cachedKeyObject = null;
}

function parseJwtHeader(token: string): { alg: string; kid: string | null } {
  try {
    const [headerB64] = token.split(".");
    if (!headerB64) return { alg: "", kid: null };
    const decoded = JSON.parse(
      Buffer.from(headerB64, "base64url").toString("utf8")
    ) as { alg?: unknown; kid?: unknown };
    return {
      alg: typeof decoded.alg === "string" ? decoded.alg : "",
      kid: typeof decoded.kid === "string" && decoded.kid.trim() ? decoded.kid.trim() : null,
    };
  } catch {
    return { alg: "", kid: null };
  }
}

function normalizePathname(raw: string): string {
  const withoutQuery = raw.split("?")[0].split("#")[0].trim();
  if (!withoutQuery) return "/";
  const withLeadingSlash = withoutQuery.startsWith("/")
    ? withoutQuery
    : `/${withoutQuery}`;
  return withLeadingSlash.length > 1
    ? withLeadingSlash.replace(/\/+$/, "")
    : withLeadingSlash;
}

function resolveClaimPathname(rawClaim: string): string | null {
  const trimmed = rawClaim.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return normalizePathname(new URL(trimmed).pathname);
    } catch {
      return null;
    }
  }
  return normalizePathname(trimmed);
}

/**
 * Verifies asymmetric signed JWT requests from the separate Super Admin service
 * (supports both Mailcore Control and MailHarbor Super Admin JWT contracts).
 *
 * Enforces:
 * - EdDSA (Ed25519), RS256, or ES256 asymmetric signature verification
 * - Never accepts ordinary customer session cookies as platform authentication
 * - `X-Platform-Key-Id` / JWT `kid` validation when `PLATFORM_API_KEY_ID` is configured
 * - Issuer (`iss`) and Audience (`aud`) matching
 * - Explicit expiration (`exp`) and issued-at (`iat`) timestamp window check
 * - HTTP method claim (`method` / `httpMethod` / `htm`) check when present
 * - Exact request path claim (`path` / `requestPath` / `htu`) check when present
 * - SHA-256 body digest (`bodyHash` / `body_hash` / `bodySha256`) check when present
 * - Replay protection via unique `jti`
 * - Required `X-Idempotency-Key` or `Idempotency-Key` header for mutating endpoints
 * - Scoped permission check when `scope` / `scopes` claims are provided
 */
export function requirePlatformAuth(requiredScope?: string) {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const rejectAuth = (status: number, code: string, error: string): void => {
      const safePath = normalizePathname(req.originalUrl || req.url || "/");
      console.warn("[platform-api] auth rejected", {
        method: req.method,
        path: safePath,
        status,
        code,
      });
      res.status(status).json({ error, code });
    };

    const publicKeyPem = config.platform.publicKeyPem();
    if (!publicKeyPem) {
      rejectAuth(
        503,
        "PLATFORM_AUTH_NOT_CONFIGURED",
        "Platform administrative integration key is not configured."
      );
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      rejectAuth(
        401,
        "MISSING_PLATFORM_TOKEN",
        "Missing Bearer authorization token."
      );
      return;
    }

    const token = authHeader.slice(7).trim();
    const { alg, kid: jwtKeyId } = parseJwtHeader(token);
    if (alg !== "EdDSA" && alg !== "RS256" && alg !== "ES256") {
      rejectAuth(
        401,
        "UNSUPPORTED_ALGORITHM",
        "Unsupported signing algorithm. Use EdDSA, RS256, or ES256."
      );
      return;
    }

    // Key identifier verification (header X-Platform-Key-Id and/or JWT header kid)
    const configuredKeyId = config.platform.apiKeyId();
    const requestKeyId =
      (req.headers["x-platform-key-id"] as string | undefined)?.trim() || null;
    if (configuredKeyId) {
      if (!requestKeyId && !jwtKeyId) {
        rejectAuth(
          401,
          "MISSING_PLATFORM_KEY_ID",
          "Missing platform key identifier (X-Platform-Key-Id or JWT kid)."
        );
        return;
      }
      if (requestKeyId && !timingSafeStringEqual(requestKeyId, configuredKeyId)) {
        rejectAuth(
          401,
          "INVALID_PLATFORM_KEY_ID",
          "Invalid X-Platform-Key-Id header."
        );
        return;
      }
      if (jwtKeyId && !timingSafeStringEqual(jwtKeyId, configuredKeyId)) {
        rejectAuth(
          401,
          "INVALID_PLATFORM_KEY_ID",
          "Invalid JWT key identifier (kid)."
        );
        return;
      }
    }

    let payload: JWTPayload;
    try {
      const key = await getVerificationKey(publicKeyPem, alg);
      const verified = await jwtVerify(token, key, {
        issuer: config.platform.issuers(),
        audience: config.platform.audiences(),
        algorithms: [alg],
        clockTolerance: config.platform.clockSkewSeconds,
      });
      payload = verified.payload;
    } catch {
      rejectAuth(
        401,
        "INVALID_PLATFORM_SIGNATURE",
        "Invalid or expired platform signature."
      );
      return;
    }

    if (!payload.jti || typeof payload.jti !== "string" || !payload.jti.trim()) {
      rejectAuth(
        401,
        "MISSING_JTI",
        "Missing unique JWT ID (jti) for replay protection."
      );
      return;
    }

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      rejectAuth(401, "MISSING_EXP", "Missing expiration (exp) claim.");
      return;
    }

    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
      rejectAuth(401, "MISSING_IAT", "Missing issued-at (iat) timestamp.");
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - payload.iat) > config.platform.clockSkewSeconds) {
      rejectAuth(
        401,
        "TIMESTAMP_OUT_OF_WINDOW",
        "Request timestamp is outside the allowed clock skew window."
      );
      return;
    }

    // Verify HTTP method claim when included in JWT (method / httpMethod / htm)
    const rawMethodClaim =
      payload.method ?? payload.httpMethod ?? payload.htm;
    if (rawMethodClaim !== undefined) {
      if (
        typeof rawMethodClaim !== "string" ||
        !timingSafeStringEqual(
          rawMethodClaim.trim().toUpperCase(),
          req.method.toUpperCase()
        )
      ) {
        rejectAuth(
          401,
          "METHOD_MISMATCH",
          "Request HTTP method does not match JWT method claim."
        );
        return;
      }
    }

    // Verify exact request path claim when included in JWT (path / requestPath / htu)
    const rawPathClaim =
      payload.path ?? payload.requestPath ?? payload.htu;
    if (rawPathClaim !== undefined) {
      const actualPath = normalizePathname(req.originalUrl || req.url || "/");
      const claimedPath =
        typeof rawPathClaim === "string"
          ? resolveClaimPathname(rawPathClaim)
          : null;
      if (!claimedPath || !timingSafeStringEqual(claimedPath, actualPath)) {
        rejectAuth(
          401,
          "PATH_MISMATCH",
          "Request path does not match JWT path claim."
        );
        return;
      }
    }

    // Verify raw request body integrity when `bodyHash` claim is included (Mailcore Control contract)
    const rawBodyHashClaim =
      payload.bodyHash ?? payload.body_hash ?? payload.bodySha256;
    if (rawBodyHashClaim !== undefined) {
      const actualHash = computeBodySha256Hex(req.rawBody);
      if (
        typeof rawBodyHashClaim !== "string" ||
        !timingSafeHexEqual(rawBodyHashClaim, actualHash)
      ) {
        rejectAuth(
          401,
          "BODY_HASH_MISMATCH",
          "Request body SHA-256 digest does not match JWT bodyHash claim."
        );
        return;
      }
    }

    const isMutating = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
    const idempotencyHeader = (
      (req.headers["x-idempotency-key"] as string | undefined) ||
      (req.headers["idempotency-key"] as string | undefined) ||
      ""
    ).trim();
    const idempotencyKey = idempotencyHeader || payload.jti;

    if (isMutating && !idempotencyHeader) {
      rejectAuth(
        400,
        "MISSING_IDEMPOTENCY_KEY",
        "X-Idempotency-Key (or Idempotency-Key) header is required for mutating platform requests."
      );
      return;
    }

    // Scope verification (strict when scope/scopes are present; Mailcore Control JWTs may omit scope)
    const hasExplicitScopes =
      payload.scope !== undefined || payload.scopes !== undefined;
    const scopes =
      typeof payload.scope === "string"
        ? payload.scope.split(/\s+/).filter(Boolean)
        : Array.isArray(payload.scopes)
          ? payload.scopes.filter((s): s is string => typeof s === "string")
          : [];

    if (
      hasExplicitScopes &&
      requiredScope &&
      !scopes.includes(requiredScope) &&
      !scopes.includes("platform:*")
    ) {
      rejectAuth(
        403,
        "INSUFFICIENT_SCOPE",
        `Insufficient scope. Required: ${requiredScope}`
      );
      return;
    }

    // Replay check (unique jti)
    const existingJti = await store.findPlatformEventByJti(payload.jti);
    if (existingJti) {
      rejectAuth(
        409,
        "REPLAY_DETECTED",
        "Replay detected: this token jti has already been used."
      );
      return;
    }

    // Idempotency return for mutating calls
    if (isMutating) {
      const existingIdemp = await store.findPlatformEventByIdempotencyKey(
        idempotencyKey
      );
      if (existingIdemp && existingIdemp.responseBody) {
        res.setHeader("X-Idempotent-Replay", "true");
        res.status(existingIdemp.responseCode).json(existingIdemp.responseBody);
        return;
      }
    }

    req.platformCaller = {
      issuer: String(payload.iss || config.platform.issuer),
      audience: Array.isArray(payload.aud)
        ? payload.aud.join(",")
        : String(payload.aud || config.platform.audience),
      keyId: requestKeyId || jwtKeyId,
      jti: payload.jti,
      idempotencyKey,
      scopes: hasExplicitScopes ? scopes : ["platform:*"],
      issuedAt: new Date(payload.iat * 1000),
    };

    next();
  };
}
