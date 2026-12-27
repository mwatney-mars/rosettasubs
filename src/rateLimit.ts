import { Request, Response, NextFunction } from 'express';
import { AccessLogContext } from './accessLog';
import { shouldTrustForwardedRealHeaders } from './metrics';

export interface RateLimitRule {
  max: number;
  windowMs: number;
}

export type RateLimitScope = 'subtitles' | 'manifest' | 'sub';

export interface RateLimitOptions {
  enabled?: boolean;
  subtitlesMax?: number;
  manifestMax?: number;
  subMax?: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
}

interface WindowBucket {
  count: number;
  resetAt: number;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_SUBTITLES_MAX = 60;
const DEFAULT_MANIFEST_MAX = 30;
const DEFAULT_SUB_MAX = 30;
const DEFAULT_MAX_KEYS = 50_000;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
  return fallback;
}

export function extractRateLimitClientIp(req: Request): string {
  const trustReal = shouldTrustForwardedRealHeaders(req);
  const realIp = trustReal ? (req.headers['x-real-client-ip'] as string)?.trim() : '';
  const cfIp = (req.headers['cf-connecting-ip'] as string)?.trim();
  const xff = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim();
  return realIp || cfIp || xff || req.socket?.remoteAddress || req.ip || 'unknown';
}

export class RateLimiter {
  private readonly enabled: boolean;
  private readonly subtitlesMax: number;
  private readonly manifestMax: number;
  private readonly subMax: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, WindowBucket>();
  private lastPruneAt = 0;

  constructor(options?: RateLimitOptions) {
    this.enabled =
      options?.enabled ??
      (process.env.NODE_ENV !== 'test' && parseBoolEnv(process.env.RATE_LIMIT_ENABLED, true));
    this.subtitlesMax =
      options?.subtitlesMax ??
      parsePositiveInt(process.env.RATE_LIMIT_SUBTITLES_PER_MIN, DEFAULT_SUBTITLES_MAX);
    this.manifestMax =
      options?.manifestMax ??
      parsePositiveInt(process.env.RATE_LIMIT_MANIFEST_PER_MIN, DEFAULT_MANIFEST_MAX);
    this.subMax =
      options?.subMax ??
      parsePositiveInt(process.env.RATE_LIMIT_SUB_PER_MIN, DEFAULT_SUB_MAX);
    this.windowMs = options?.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxKeys = options?.maxKeys ?? DEFAULT_MAX_KEYS;
    this.now = options?.now ?? (() => Date.now());
  }

  private pruneExpired(ts: number): void {
    if (ts - this.lastPruneAt < this.windowMs && this.buckets.size < this.maxKeys) return;
    this.lastPruneAt = ts;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAt <= ts) {
        this.buckets.delete(key);
      }
    }
    if (this.buckets.size >= this.maxKeys) {
      const dropCount = this.buckets.size - Math.floor(this.maxKeys * 0.8);
      let dropped = 0;
      for (const key of this.buckets.keys()) {
        this.buckets.delete(key);
        dropped++;
        if (dropped >= dropCount) break;
      }
    }
  }

  private getLimit(scope: RateLimitScope): number {
    if (scope === 'subtitles') return this.subtitlesMax;
    if (scope === 'manifest') return this.manifestMax;
    return this.subMax;
  }

  public check(scope: RateLimitScope, clientIp: string): {
    allowed: boolean;
    limit: number;
    remaining: number;
    retryAfterSec: number;
  } {
    const limit = this.getLimit(scope);
    if (!this.enabled || limit <= 0) {
      return { allowed: true, limit: 0, remaining: 0, retryAfterSec: 0 };
    }

    const ts = this.now();
    this.pruneExpired(ts);
    const key = `${scope}:${clientIp}`;
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= ts) {
      bucket = { count: 1, resetAt: ts + this.windowMs };
      this.buckets.set(key, bucket);
      return { allowed: true, limit, remaining: Math.max(0, limit - 1), retryAfterSec: 0 };
    }

    if (bucket.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - ts) / 1000));
      return { allowed: false, limit, remaining: 0, retryAfterSec };
    }

    bucket.count++;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - bucket.count),
      retryAfterSec: 0
    };
  }

  public middleware(scope: RateLimitScope) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const result = this.check(scope, extractRateLimitClientIp(req));
      if (result.limit > 0) {
        res.setHeader('X-RateLimit-Limit', String(result.limit));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      }
      if (result.allowed) {
        next();
        return;
      }
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.setHeader('Cache-Control', 'no-store');
      const ctx = (res.locals.accessLog || (res.locals.accessLog = {})) as AccessLogContext;
      ctx.error = {
        code: 'rate_limited',
        message: `Rate limit exceeded on ${scope} (${result.limit}/min)`
      };
      res.status(429).json({
        error: 'Too many requests',
        scope,
        retryAfter: result.retryAfterSec
      });
    };
  }
}
