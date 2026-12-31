import type { Request, Response, NextFunction } from "express";

interface Bucket {
  timestamps: number[];
}

const buckets = new Map<string, Bucket>();

// Periodically prune stale entries so memory stays bounded
const cleanupTimer = setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [key, bucket] of buckets.entries()) {
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
    if (bucket.timestamps.length === 0) {
      buckets.delete(key);
    }
  }
}, 5 * 60 * 1000);
cleanupTimer.unref?.();

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyExtractor?: (req: Request) => string;
}

export function createRateLimiter(options: RateLimitOptions) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rawKey = options.keyExtractor
      ? options.keyExtractor(req)
      : req.ip || req.socket.remoteAddress || "unknown";
    const key = `${options.keyPrefix}:${rawKey}`;
    const now = Date.now();
    const windowStart = now - options.windowMs;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      buckets.set(key, bucket);
    }

    bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

    if (bucket.timestamps.length >= options.maxRequests) {
      const oldest = bucket.timestamps[0];
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + options.windowMs - now) / 1000)
      );
      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        error: "Too many requests. Please wait before trying again.",
        code: "RATE_LIMITED",
        retryAfterSeconds,
      });
      return;
    }

    bucket.timestamps.push(now);
    next();
  };
}

export function resetRateLimitsForTests(): void {
  buckets.clear();
}
