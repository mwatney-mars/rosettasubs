import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { AccessLogContext } from './accessLog';
import { shouldTrustForwardedRealHeaders } from './metrics';

export interface RateLimitRule {
  max: number;
  windowMs: number;
}

export type RateLimitScope = 'subtitles' | 'manifest' | 'sub' | 'translate' | 'dual';
export type MissRateLimitScope = 'sub' | 'translate' | 'dual';

export interface RateLimitOptions {
  enabled?: boolean;
  subtitlesMax?: number;
  manifestMax?: number;
  subMax?: number;
  translateMax?: number;
  dualMax?: number;
  subMissMax?: number;
  translateMissMax?: number;
  dualMissMax?: number;
  sameTokenMax?: number;
  sameTokenWindowMs?: number;
  windowMs?: number;
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitBlock {
  code: 'rate_limited' | 'repeat_rate_limited';
  message: string;
  scope: RateLimitScope;
  retryAfterSec: number;
  limit: number;
}

interface WindowBucket {
  count: number;
  resetAt: number;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_SUBTITLES_MAX = 60;
const DEFAULT_MANIFEST_MAX = 30;
const DEFAULT_SUB_MAX = 120;
const DEFAULT_TRANSLATE_MAX = 60;
const DEFAULT_DUAL_MAX = 60;
const DEFAULT_SUB_MISS_MAX = 30;
const DEFAULT_TRANSLATE_MISS_MAX = 15;
const DEFAULT_DUAL_MISS_MAX = 15;
const DEFAULT_SAME_TOKEN_MAX = 5;
const DEFAULT_SAME_TOKEN_WINDOW_MS = 5 * 60_000;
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
  private readonly translateMax: number;
  private readonly dualMax: number;
  private readonly subMissMax: number;
  private readonly translateMissMax: number;
  private readonly dualMissMax: number;
  private readonly sameTokenMax: number;
  private readonly sameTokenWindowMs: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, WindowBucket>();
  private readonly missBuckets = new Map<string, WindowBucket>();
  private readonly tokenBuckets = new Map<string, WindowBucket>();
  private lastPruneAt = 0;
  private lastMissPruneAt = 0;
  private lastTokenPruneAt = 0;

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
    this.translateMax =
      options?.translateMax ??
      parsePositiveInt(process.env.RATE_LIMIT_TRANSLATE_PER_MIN, DEFAULT_TRANSLATE_MAX);
    this.dualMax =
      options?.dualMax ??
      parsePositiveInt(process.env.RATE_LIMIT_DUAL_PER_MIN, DEFAULT_DUAL_MAX);
    this.subMissMax =
      options?.subMissMax ??
      parsePositiveInt(process.env.RATE_LIMIT_SUB_MISS_PER_MIN, DEFAULT_SUB_MISS_MAX);
    this.translateMissMax =
      options?.translateMissMax ??
      parsePositiveInt(process.env.RATE_LIMIT_TRANSLATE_MISS_PER_MIN, DEFAULT_TRANSLATE_MISS_MAX);
    this.dualMissMax =
      options?.dualMissMax ??
      parsePositiveInt(process.env.RATE_LIMIT_DUAL_MISS_PER_MIN, DEFAULT_DUAL_MISS_MAX);
    this.sameTokenMax =
      options?.sameTokenMax ??
      parsePositiveInt(process.env.RATE_LIMIT_SAME_TOKEN_MAX, DEFAULT_SAME_TOKEN_MAX);
    this.sameTokenWindowMs =
      options?.sameTokenWindowMs ??
      parsePositiveInt(process.env.RATE_LIMIT_SAME_TOKEN_WINDOW_MS, DEFAULT_SAME_TOKEN_WINDOW_MS);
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
    if (scope === 'translate') return this.translateMax;
    if (scope === 'dual') return this.dualMax;
    return this.subMax;
  }

  private getMissLimit(scope: MissRateLimitScope): number {
    if (scope === 'translate') return this.translateMissMax;
    if (scope === 'dual') return this.dualMissMax;
    return this.subMissMax;
  }

  private pruneMap(
    map: Map<string, WindowBucket>,
    ts: number,
    windowMs: number,
    pruneKind: 'outer' | 'miss' | 'token'
  ): void {
    const last =
      pruneKind === 'token'
        ? this.lastTokenPruneAt
        : pruneKind === 'miss'
          ? this.lastMissPruneAt
          : this.lastPruneAt;
    if (ts - last < windowMs && map.size < this.maxKeys) return;
    if (pruneKind === 'token') this.lastTokenPruneAt = ts;
    else if (pruneKind === 'miss') this.lastMissPruneAt = ts;
    else this.lastPruneAt = ts;
    for (const [key, bucket] of map.entries()) {
      if (bucket.resetAt <= ts) {
        map.delete(key);
      }
    }
    if (map.size >= this.maxKeys) {
      const dropCount = map.size - Math.floor(this.maxKeys * 0.8);
      let dropped = 0;
      for (const key of map.keys()) {
        map.delete(key);
        dropped++;
        if (dropped >= dropCount) break;
      }
    }
  }

  private getTokenKey(scope: RateLimitScope, clientIp: string, rawToken: string): string {
    const cleanToken = rawToken.replace(/\.(srt|vtt)$/i, '');
    const tokenHash = crypto.createHash('sha256').update(cleanToken).digest('hex').slice(0, 16);
    return `${scope}:${clientIp}:${tokenHash}`;
  }

  private peekBucket(
    map: Map<string, WindowBucket>,
    key: string,
    limit: number,
    windowMs: number,
    ts: number
  ): { allowed: boolean; retryAfterSec: number; existing?: WindowBucket } {
    const bucket = map.get(key);
    if (!bucket || bucket.resetAt <= ts) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (bucket.count >= limit) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - ts) / 1000)),
        existing: bucket
      };
    }
    return { allowed: true, retryAfterSec: 0, existing: bucket };
  }

  private incrementBucket(
    map: Map<string, WindowBucket>,
    key: string,
    windowMs: number,
    ts: number
  ): WindowBucket {
    let bucket = map.get(key);
    if (!bucket || bucket.resetAt <= ts) {
      bucket = { count: 1, resetAt: ts + windowMs };
      map.set(key, bucket);
      return bucket;
    }
    bucket.count++;
    return bucket;
  }

  public checkTokenRepeat(
    scope: RateLimitScope,
    clientIp: string,
    rawToken: string
  ): {
    allowed: boolean;
    limit: number;
    retryAfterSec: number;
  } {
    if (!this.enabled || this.sameTokenMax <= 0 || !rawToken) {
      return { allowed: true, limit: 0, retryAfterSec: 0 };
    }
    const ts = this.now();
    this.pruneMap(this.tokenBuckets, ts, this.sameTokenWindowMs, 'token');
    const key = this.getTokenKey(scope, clientIp, rawToken);
    const peek = this.peekBucket(this.tokenBuckets, key, this.sameTokenMax, this.sameTokenWindowMs, ts);
    if (!peek.allowed) {
      return { allowed: false, limit: this.sameTokenMax, retryAfterSec: peek.retryAfterSec };
    }
    this.incrementBucket(this.tokenBuckets, key, this.sameTokenWindowMs, ts);
    return { allowed: true, limit: this.sameTokenMax, retryAfterSec: 0 };
  }

  public checkMiss(
    scope: MissRateLimitScope,
    clientIp: string,
    rawToken: string
  ): RateLimitBlock | null {
    if (!this.enabled) return null;

    const ts = this.now();
    const useToken = this.sameTokenMax > 0 && Boolean(rawToken);
    const tokenKey = useToken ? this.getTokenKey(scope, clientIp, rawToken) : '';
    const missLimit = this.getMissLimit(scope);
    const useMiss = missLimit > 0;
    const missKey = `${scope}:${clientIp}`;

    if (useToken) {
      this.pruneMap(this.tokenBuckets, ts, this.sameTokenWindowMs, 'token');
      const tokenPeek = this.peekBucket(
        this.tokenBuckets,
        tokenKey,
        this.sameTokenMax,
        this.sameTokenWindowMs,
        ts
      );
      if (!tokenPeek.allowed) {
        return {
          code: 'repeat_rate_limited',
          message: `Repeated token limit exceeded on ${scope} (${this.sameTokenMax}/${Math.round(this.sameTokenWindowMs / 60_000)}m)`,
          scope,
          retryAfterSec: tokenPeek.retryAfterSec,
          limit: this.sameTokenMax
        };
      }
    }

    if (useMiss) {
      this.pruneMap(this.missBuckets, ts, this.windowMs, 'miss');
      const missPeek = this.peekBucket(this.missBuckets, missKey, missLimit, this.windowMs, ts);
      if (!missPeek.allowed) {
        return {
          code: 'rate_limited',
          message: `Cache-miss rate limit exceeded on ${scope} (${missLimit}/min)`,
          scope,
          retryAfterSec: missPeek.retryAfterSec,
          limit: missLimit
        };
      }
    }

    // Mutate buckets only after BOTH checks pass so neither block poisons the other bucket.
    if (useToken) {
      this.incrementBucket(this.tokenBuckets, tokenKey, this.sameTokenWindowMs, ts);
    }
    if (useMiss) {
      this.incrementBucket(this.missBuckets, missKey, this.windowMs, ts);
    }
    return null;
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

  public middleware(scope: RateLimitScope, options?: { keyByToken?: boolean }) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const clientIp = extractRateLimitClientIp(req);
      if (options?.keyByToken && req.params.token) {
        const repeat = this.checkTokenRepeat(scope, clientIp, req.params.token);
        if (!repeat.allowed) {
          sendRateLimited(res, {
            code: 'repeat_rate_limited',
            message: `Repeated token limit exceeded on ${scope} (${repeat.limit}/${Math.round(this.sameTokenWindowMs / 60_000)}m)`,
            scope,
            retryAfterSec: repeat.retryAfterSec,
            limit: repeat.limit
          });
          return;
        }
      }

      const result = this.check(scope, clientIp);
      if (result.limit > 0) {
        res.setHeader('X-RateLimit-Limit', String(result.limit));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      }
      if (!result.allowed) {
        sendRateLimited(res, {
          code: 'rate_limited',
          message: `Rate limit exceeded on ${scope} (${result.limit}/min)`,
          scope,
          retryAfterSec: result.retryAfterSec,
          limit: result.limit
        });
        return;
      }

      next();
    };
  }
}

export function sendRateLimited(
  res: Response,
  block: {
    code: 'rate_limited' | 'repeat_rate_limited';
    message: string;
    scope: string;
    retryAfterSec: number;
    limit?: number;
  }
): void {
  res.setHeader('Retry-After', String(block.retryAfterSec));
  res.setHeader('Cache-Control', 'no-store');
  const ctx = (res.locals.accessLog || (res.locals.accessLog = {})) as AccessLogContext;
  ctx.error = {
    code: block.code,
    message: block.message
  };
  res.status(429).json({
    error: block.code === 'repeat_rate_limited' ? 'Too many repeated requests' : 'Too many requests',
    scope: block.scope,
    retryAfter: block.retryAfterSec
  });
}
