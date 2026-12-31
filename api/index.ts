import "dotenv/config";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createApiApp } from "../src/server/app.ts";

// Disable Vercel's automatic body parser so Express's verify hook always captures
// the exact raw request bytes for SHA-256 `bodyHash` JWT verification and multer uploads.
export const config = {
  api: {
    bodyParser: false,
  },
};

function sanitizeApiSubpath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed) return null;
  if (/[\r\n\\]/.test(trimmed) || trimmed.includes("://")) return null;
  const segments = trimmed.split("/");
  if (segments.some((seg) => seg === "..")) return null;
  return segments.join("/");
}

/**
 * Restores the original `/api/...` URL when Vercel rewrites `/api/(.*)` to
 * `/api/index?__mh_path=$1` (or strips `req.url` to `/api/index` while passing
 * the original path in `x-vercel-original-url` / `x-invoke-path` / `x-forwarded-uri`).
 */
export function restoreRewrittenUrl(req: IncomingMessage): void {
  const currentUrl = req.url || "/";
  const parsed = new URL(currentUrl, "http://localhost");
  const isIndexEntry =
    parsed.pathname === "/api/index" ||
    parsed.pathname === "/api/index.ts" ||
    parsed.pathname === "/api/index.js";

  const mhPath = parsed.searchParams.get("__mh_path");
  if (mhPath !== null) {
    parsed.searchParams.delete("__mh_path");
  }

  if (!isIndexEntry) {
    // Keep original path intact; just strip internal rewrite parameter if present.
    if (mhPath !== null) {
      const qs = parsed.searchParams.toString();
      req.url = qs ? `${parsed.pathname}?${qs}` : parsed.pathname;
    }
    return;
  }

  let restoredPath: string | null = null;
  if (mhPath) {
    const clean = sanitizeApiSubpath(mhPath);
    if (clean) {
      restoredPath = `/api/${clean}`;
    }
  }

  if (!restoredPath) {
    const headerCandidates = [
      req.headers["x-vercel-original-url"],
      req.headers["x-invoke-path"],
      req.headers["x-forwarded-uri"],
    ];
    for (const candidate of headerCandidates) {
      const value = Array.isArray(candidate) ? candidate[0] : candidate;
      if (typeof value !== "string" || !value.trim()) continue;
      try {
        const candidateUrl = new URL(value.trim(), "http://localhost");
        if (
          candidateUrl.pathname.startsWith("/api/") &&
          candidateUrl.pathname !== "/api/index"
        ) {
          const clean = sanitizeApiSubpath(candidateUrl.pathname.slice(5));
          if (clean) {
            restoredPath = `/api/${clean}`;
            for (const [k, v] of candidateUrl.searchParams.entries()) {
              if (k !== "__mh_path" && !parsed.searchParams.has(k)) {
                parsed.searchParams.append(k, v);
              }
            }
            break;
          }
        }
      } catch {
        // Ignore malformed header candidates
      }
    }
  }

  if (restoredPath) {
    const qs = parsed.searchParams.toString();
    req.url = qs ? `${restoredPath}?${qs}` : restoredPath;
  } else if (mhPath !== null) {
    const qs = parsed.searchParams.toString();
    req.url = qs ? `${parsed.pathname}?${qs}` : parsed.pathname;
  }
}

// Lazily reuse the Express app across warm Vercel serverless invocations.
const app = createApiApp();

export default function handler(req: IncomingMessage, res: ServerResponse) {
  restoreRewrittenUrl(req);
  return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}
