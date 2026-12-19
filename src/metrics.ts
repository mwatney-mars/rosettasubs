import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Request } from 'express';
import { searchCache, subtitleContentCache } from './cache';
import { getWyzieQuotaSnapshot } from './providers/wyzie';

export type RouteCategory =
  | 'manifest'
  | 'configure'
  | 'subtitles'
  | 'subProxy'
  | 'translate'
  | 'dual'
  | 'transcribe'
  | 'other';

export interface RouteMetrics {
  count: number;
  bytesSent: number;
  errors: number;
  totalMs: number;
}

export interface UserRecord {
  firstSeen: number;
  lastSeen: number;
  requests: number;
  bytesSent: number;
  country: string;
  viaRender?: boolean;
}

export interface MinuteBucket {
  minute: number; // Math.floor(Date.now() / 60000)
  requests: number;
  renderRequests: number;
  errors: number;
  bytesSent: number;
  users: Set<string>;
}

export interface RecentRequestEvent {
  ts: string;
  method: string;
  path: string;
  route: RouteCategory;
  status: number;
  durationMs: number;
  bytesSent: number;
  clientHash: string;
  country: string;
  viaRender: boolean;
  searchExperiment?: SearchLatencyExperimentArm;
}

export type TranslationEngineName =
  | 'cacheHit'
  | 'freeBuiltIn'
  | 'geminiByok'
  | 'openaiByok'
  | 'quotaFallback';

export interface TranslationEngineMetrics {
  count: number;
  errors: number;
  totalMs: number;
}

export type UpstreamProviderMetricName = 'wyzie' | 'osv3' | 'opensubtitles' | 'subdl';

export interface UpstreamProviderMetrics {
  requests: number;
  errors: number;
  resultsReturned: number;
  totalMs: number;
}

export type StarClickSource = 'pre' | 'post' | 'topbar' | 'github';
export type SearchLatencyExperimentArm = 'control' | 'budget';

export interface LatencyDistribution {
  sampleCount: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface SearchExperimentOutcome {
  requests: number;
  emptyResponses: number;
  subtitlesReturned: number;
}

const MAX_LATENCY_SAMPLES = 1000;
const MAX_TRACKED_USERS = 50_000;
const MAX_TRACKED_MEDIA = 2_000;

function addLatencySample(samples: number[], durationMs: number): void {
  samples.push(Math.max(0, durationMs));
  if (samples.length > MAX_LATENCY_SAMPLES) samples.shift();
}

function summarizeLatencies(samples: number[]): LatencyDistribution {
  if (samples.length === 0) return { sampleCount: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    sampleCount: sorted.length,
    p50Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5))],
    p95Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    maxMs: sorted[sorted.length - 1]
  };
}

export function getSearchLatencyExperimentArm(
  req: Request,
  now = Date.now()
): SearchLatencyExperimentArm | undefined {
  const until = Date.parse(process.env.SUBTITLE_SEARCH_AB_TEST_UNTIL || '');
  if (!Number.isFinite(until) || now >= until) return undefined;

  const salt = process.env.SUBTITLE_SEARCH_AB_TEST_SALT || 'rosettasubs-search-budget-v1';
  const { clientHash } = extractClientHashAndCountry(req);
  const bucket = crypto
    .createHash('sha256')
    .update(`${salt}:${clientHash}`)
    .digest()
    .readUInt32BE(0) % 100;
  const budgetShare = Number(process.env.SUBTITLE_SEARCH_AB_TEST_BUDGET_PERCENT);
  const treatmentPercent = Number.isFinite(budgetShare)
    ? Math.max(0, Math.min(100, Math.round(budgetShare)))
    : 50;
  return bucket < treatmentPercent ? 'budget' : 'control';
}

interface PersistedMetrics {
  startedAt: number;
  totalRequests: number;
  totalBytesSent: number;
  totalBytesReceived: number;
  renderRedirectRequests?: number;
  renderOffloadedBytes?: number;
  lifetimeUniqueUsers?: number;
  byRoute: Record<RouteCategory, RouteMetrics>;
  byStatus: Record<'2xx' | '3xx' | '4xx' | '5xx', number>;
  translationStats?: Record<TranslationEngineName, TranslationEngineMetrics>;
  providerStats?: Record<UpstreamProviderMetricName, UpstreamProviderMetrics>;
  starClicksBySource?: Record<StarClickSource, number>;
  starClickUsers?: string[];
  users: Array<[string, UserRecord]>;
  topLanguages: Array<[string, number]>;
  topMedia: Array<[string, { imdbId: string; type: string; count: number; lastSeen: number }]>;
  recentEvents?: RecentRequestEvent[];
  recentErrors?: RecentRequestEvent[];
  minuteBuckets?: Array<
    [
      number,
      {
        minute: number;
        requests: number;
        renderRequests: number;
        errors?: number;
        bytesSent: number;
        users: string[];
      }
    ]
  >;
}

const ROUTE_CATEGORIES: RouteCategory[] = [
  'manifest',
  'configure',
  'subtitles',
  'subProxy',
  'translate',
  'dual',
  'transcribe',
  'other'
];

const TRANSLATION_ENGINES: TranslationEngineName[] = [
  'cacheHit',
  'freeBuiltIn',
  'geminiByok',
  'openaiByok',
  'quotaFallback'
];

const UPSTREAM_PROVIDERS: UpstreamProviderMetricName[] = [
  'wyzie',
  'osv3',
  'opensubtitles',
  'subdl'
];

function createEmptyRouteMap(): Record<RouteCategory, RouteMetrics> {
  const res = {} as Record<RouteCategory, RouteMetrics>;
  for (const r of ROUTE_CATEGORIES) {
    res[r] = { count: 0, bytesSent: 0, errors: 0, totalMs: 0 };
  }
  return res;
}

function createEmptyTranslationMap(): Record<TranslationEngineName, TranslationEngineMetrics> {
  const res = {} as Record<TranslationEngineName, TranslationEngineMetrics>;
  for (const k of TRANSLATION_ENGINES) {
    res[k] = { count: 0, errors: 0, totalMs: 0 };
  }
  return res;
}

function createEmptyProviderMap(): Record<UpstreamProviderMetricName, UpstreamProviderMetrics> {
  const res = {} as Record<UpstreamProviderMetricName, UpstreamProviderMetrics>;
  for (const p of UPSTREAM_PROVIDERS) {
    res[p] = { requests: 0, errors: 0, resultsReturned: 0, totalMs: 0 };
  }
  return res;
}

export function classifyRoute(reqPath: string): RouteCategory {
  if (reqPath.endsWith('/manifest.json')) return 'manifest';
  if (reqPath === '/' || reqPath.endsWith('/configure') || reqPath.startsWith('/go/')) {
    return 'configure';
  }
  if (reqPath.includes('/subtitles/')) return 'subtitles';
  if (reqPath.startsWith('/sub/')) return 'subProxy';
  if (reqPath.startsWith('/translate/')) return 'translate';
  if (reqPath.startsWith('/dual/')) return 'dual';
  if (reqPath.startsWith('/api/multimodal/')) return 'transcribe';
  return 'other';
}

export function compactRequestPathForLog(originalUrl: string): string {
  return originalUrl
    .replace(
      /^\/eyJ[A-Za-z0-9+/=_-]{20,}?(?=\/(?:manifest\.json|configure|subtitles|stream|catalog|meta|logo\.|icon\.|favicon\.)\b)/i,
      '/<cfg>'
    )
    .replace(/^\/eyJ[A-Za-z0-9+=_-]{20,}(?=\/)/, '/<cfg>')
    .replace(/(\/(?:sub|translate|dual)\/)[A-Za-z0-9+/=_-]{16,}(?=\.(?:srt|vtt)\b|[/?#]|$)/gi, '$1<token>')
    .replace(/([?&](?:token|tok|key|api_key|apikey|osKey|aiApiKey|auth|jwt|secret|signature|sig)=)[^&#]+/gi, '$1<redacted>');
}

export function sanitizeErrorMessageForLog(msg: string): string {
  return msg
    .replace(/https?:\/\/[^\s"'<>]+/gi, (u) => sanitizeUpstreamUrlForLog(u))
    .replace(/([?&](?:token|tok|key|api_key|apikey|osKey|aiApiKey|auth|jwt|secret|signature|sig)=)[^&\s"']+/gi, '$1<redacted>');
}

export function sanitizeUpstreamUrlForLog(rawUrl?: string): string {
  if (!rawUrl) return '-';
  if (rawUrl.startsWith('os://')) {
    return `os://${rawUrl.slice(5).split(':')[0]}`;
  }
  try {
    const parsed = new URL(rawUrl);
    const safePath = parsed.pathname
      .split('/')
      .map((seg) => (/^[A-Za-z0-9_-]{48,}$/.test(seg) ? '<redacted>' : seg))
      .join('/');
    return `${parsed.origin}${safePath}`;
  } catch {
    return rawUrl.split(/[?#]/)[0].slice(0, 120);
  }
}

export function extractClientHashAndCountry(req: Request): { clientHash: string; country: string } {
  const realIp = (req.headers['x-real-client-ip'] as string)?.trim();
  const realCountry = (req.headers['x-real-client-country'] as string)?.trim();
  const cfIp = (req.headers['cf-connecting-ip'] as string)?.trim();
  const xff = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim();
  const rawIp = realIp || cfIp || xff || req.socket?.remoteAddress || req.ip || 'unknown';
  const country = (realCountry || (req.headers['cf-ipcountry'] as string) || 'LAN')
    .trim()
    .toUpperCase();
  const clientHash = crypto.createHash('sha256').update(rawIp).digest('hex').slice(0, 12);
  return { clientHash, country };
}

export function isPrivateLanRequest(req: Request): boolean {
  const token = process.env.STATS_TOKEN?.trim();
  if (token) {
    const qToken = typeof req.query.token === 'string' ? req.query.token : '';
    const authHeader = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (qToken === token || authHeader === token) {
      return true;
    }
  }
  // If request came through Cloudflare public proxy, block unless token matched above
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray']) {
    return false;
  }
  const remote = (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (
    !remote ||
    remote === '127.0.0.1' ||
    remote === '::1' ||
    remote.startsWith('192.168.') ||
    remote.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(remote)
  ) {
    return true;
  }
  return false;
}

export class MetricsCollector {
  private processStartedAt = Date.now();
  private startedAt = Date.now();
  private totalRequests = 0;
  private totalBytesSent = 0;
  private totalBytesReceived = 0;
  private renderRedirectRequests = 0;
  private renderOffloadedBytes = 0;
  private lifetimeUniqueUsers = 0;
  private byRoute: Record<RouteCategory, RouteMetrics> = createEmptyRouteMap();
  private byStatus: Record<'2xx' | '3xx' | '4xx' | '5xx', number> = {
    '2xx': 0,
    '3xx': 0,
    '4xx': 0,
    '5xx': 0
  };
  private translationStats: Record<TranslationEngineName, TranslationEngineMetrics> =
    createEmptyTranslationMap();
  private providerStats: Record<UpstreamProviderMetricName, UpstreamProviderMetrics> =
    createEmptyProviderMap();
  private starClicksBySource: Record<StarClickSource, number> = {
    pre: 0,
    post: 0,
    topbar: 0,
    github: 0
  };
  private starClickUsers = new Set<string>();
  private users = new Map<string, UserRecord>();
  private topLanguages = new Map<string, number>();
  private topMedia = new Map<
    string,
    { imdbId: string; type: string; count: number; lastSeen: number }
  >();
  private minuteBuckets = new Map<number, MinuteBucket>();
  private recentLatencies: number[] = [];
  private routeLatencies = new Map<RouteCategory, number[]>();
  private providerLatencies = new Map<UpstreamProviderMetricName, number[]>();
  private searchExperimentLatencies = new Map<SearchLatencyExperimentArm, number[]>();
  private searchExperimentOutcomes: Record<SearchLatencyExperimentArm, SearchExperimentOutcome> = {
    control: { requests: 0, emptyResponses: 0, subtitlesReturned: 0 },
    budget: { requests: 0, emptyResponses: 0, subtitlesReturned: 0 }
  };
  private recentEvents: RecentRequestEvent[] = [];
  private recentErrors: RecentRequestEvent[] = [];
  private persistPath: string;
  private readonly maxUsers: number;
  private readonly maxMedia: number;
  private readonly persistInTest: boolean;
  private dirty = false;

  constructor(options?: {
    persistPath?: string;
    maxUsers?: number;
    maxMedia?: number;
    persistInTest?: boolean;
  }) {
    this.persistPath = options?.persistPath || process.env.METRICS_FILE || '/data/metrics.json';
    this.maxUsers = options?.maxUsers ?? MAX_TRACKED_USERS;
    this.maxMedia = options?.maxMedia ?? MAX_TRACKED_MEDIA;
    this.persistInTest = options?.persistInTest ?? false;
    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    if (!isRenderEdge) {
      this.loadFromDisk();

      if (process.env.NODE_ENV !== 'test') {
        const timer = setInterval(() => this.flushToDisk(), 10_000);
        timer.unref();
      }
    }
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const data = JSON.parse(raw) as Partial<PersistedMetrics>;
      if (typeof data.startedAt === 'number') this.startedAt = data.startedAt;
      if (typeof data.totalRequests === 'number') this.totalRequests = data.totalRequests;
      if (typeof data.totalBytesSent === 'number') this.totalBytesSent = data.totalBytesSent;
      if (typeof data.totalBytesReceived === 'number') {
        this.totalBytesReceived = data.totalBytesReceived;
      }
      if (typeof data.renderRedirectRequests === 'number') {
        this.renderRedirectRequests = data.renderRedirectRequests;
      }
      if (typeof data.renderOffloadedBytes === 'number') {
        this.renderOffloadedBytes = data.renderOffloadedBytes;
      }
      if (data.byRoute) {
        for (const r of ROUTE_CATEGORIES) {
          if (data.byRoute[r]) {
            this.byRoute[r] = { ...this.byRoute[r], ...data.byRoute[r] };
          }
        }
      }
      if (data.byStatus) {
        this.byStatus = { ...this.byStatus, ...data.byStatus };
      }
      if (data.translationStats) {
        for (const k of TRANSLATION_ENGINES) {
          if (data.translationStats[k]) {
            this.translationStats[k] = { ...this.translationStats[k], ...data.translationStats[k] };
          }
        }
      }
      if (data.providerStats) {
        for (const p of UPSTREAM_PROVIDERS) {
          if (data.providerStats[p]) {
            this.providerStats[p] = { ...this.providerStats[p], ...data.providerStats[p] };
          }
        }
      }
      if (data.starClicksBySource) {
        this.starClicksBySource = {
          ...this.starClicksBySource,
          ...data.starClicksBySource
        };
      }
      if (Array.isArray(data.starClickUsers)) {
        this.starClickUsers = new Set(data.starClickUsers);
      }
      if (Array.isArray(data.users)) {
        const validUsers = data.users.filter(
          (entry): entry is [string, UserRecord] =>
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            Boolean(entry[1]) &&
            typeof entry[1] === 'object'
        );
        validUsers.sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));
        this.users = new Map(validUsers.slice(-this.maxUsers));
      }
      this.lifetimeUniqueUsers =
        typeof data.lifetimeUniqueUsers === 'number' && Number.isFinite(data.lifetimeUniqueUsers)
          ? Math.max(data.lifetimeUniqueUsers, this.users.size)
          : this.users.size;
      if (Array.isArray(data.topLanguages)) {
        this.topLanguages = new Map(data.topLanguages);
      }
      if (Array.isArray(data.topMedia)) {
        const validMedia = data.topMedia.filter(
          (
            entry
          ): entry is [string, { imdbId: string; type: string; count: number; lastSeen: number }] =>
            Array.isArray(entry) &&
            typeof entry[0] === 'string' &&
            Boolean(entry[1]) &&
            typeof entry[1] === 'object'
        );
        validMedia.sort(
          (a, b) => (b[1].count || 0) - (a[1].count || 0) || (b[1].lastSeen || 0) - (a[1].lastSeen || 0)
        );
        this.topMedia = new Map(validMedia.slice(0, this.maxMedia));
      }
      if (Array.isArray(data.recentEvents)) {
        this.recentEvents = data.recentEvents.slice(0, 120);
      }
      if (Array.isArray(data.recentErrors)) {
        this.recentErrors = data.recentErrors.slice(0, 200);
      } else if (Array.isArray(data.recentEvents)) {
        this.recentErrors = data.recentEvents.filter((e) => e.status >= 400).slice(0, 200);
      }
      if (Array.isArray(data.minuteBuckets)) {
        const hasPersistedErrors = data.minuteBuckets.some(([, v]) => typeof v.errors === 'number');
        this.minuteBuckets = new Map(
          data.minuteBuckets.map(([k, v]) => [
            k,
            {
              minute: v.minute,
              requests: v.requests || 0,
              renderRequests: v.renderRequests || 0,
              errors: v.errors || 0,
              bytesSent: v.bytesSent || 0,
              users: new Set(Array.isArray(v.users) ? v.users : [])
            }
          ])
        );
        if (!hasPersistedErrors && this.recentErrors.length > 0) {
          for (const errEv of this.recentErrors) {
            const tsMs = Date.parse(errEv.ts);
            if (Number.isNaN(tsMs)) continue;
            const m = Math.floor(tsMs / 60000);
            const b = this.minuteBuckets.get(m);
            if (b) {
              b.errors = Math.min(b.requests, b.errors + 1);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt or missing file
    }
  }

  public flushToDisk(): void {
    if (!this.dirty || (process.env.NODE_ENV === 'test' && !this.persistInTest)) return;
    const tmpPath = `${this.persistPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const sortedMedia = Array.from(this.topMedia.entries())
        .sort(
          (a, b) => (b[1].count || 0) - (a[1].count || 0) || (b[1].lastSeen || 0) - (a[1].lastSeen || 0)
        )
        .slice(0, this.maxMedia);
      const payload: PersistedMetrics = {
        startedAt: this.startedAt,
        totalRequests: this.totalRequests,
        totalBytesSent: this.totalBytesSent,
        totalBytesReceived: this.totalBytesReceived,
        renderRedirectRequests: this.renderRedirectRequests,
        renderOffloadedBytes: this.renderOffloadedBytes,
        lifetimeUniqueUsers: this.lifetimeUniqueUsers,
        byRoute: this.byRoute,
        byStatus: this.byStatus,
        translationStats: this.translationStats,
        providerStats: this.providerStats,
        starClicksBySource: this.starClicksBySource,
        starClickUsers: Array.from(this.starClickUsers),
        users: Array.from(this.users.entries()).slice(-this.maxUsers),
        topLanguages: Array.from(this.topLanguages.entries()),
        topMedia: sortedMedia,
        recentEvents: this.recentEvents.slice(0, 120),
        recentErrors: this.recentErrors.slice(0, 200),
        minuteBuckets: Array.from(this.minuteBuckets.entries()).map(([k, b]) => [
          k,
          {
            minute: b.minute,
            requests: b.requests,
            renderRequests: b.renderRequests,
            errors: b.errors,
            bytesSent: b.bytesSent,
            users: Array.from(b.users)
          }
        ])
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
      this.dirty = false;
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  public recordRequest(params: {
    req: Request;
    status: number;
    durationMs: number;
    bytesSent: number;
    bytesReceived: number;
    searchExperiment?: SearchLatencyExperimentArm;
  }): void {
    const { req, status, durationMs, bytesSent, bytesReceived, searchExperiment } = params;
    if (
      req.path === '/health' ||
      req.path === '/logo.svg' ||
      req.path === '/logo.png' ||
      req.path === '/icon.png' ||
      req.path === '/apple-touch-icon.png' ||
      req.path === '/robots.txt' ||
      req.path === '/favicon.ico' ||
      req.path.endsWith('/logo.svg') ||
      req.path.endsWith('/logo.png') ||
      req.path.endsWith('/icon.png') ||
      req.path.endsWith('/favicon.ico') ||
      req.path.includes('/stream/') ||
      req.path.includes('/catalog/') ||
      req.path.includes('/meta/') ||
      req.path.startsWith('/stats') ||
      req.path.startsWith('/api/stats')
    ) {
      return;
    }

    const now = Date.now();
    const route = classifyRoute(req.path);
    const { clientHash, country } = extractClientHashAndCountry(req);
    const referer = String(req.headers.referer || '');
    const viaRender = req.query.via === 'render' || referer.includes('onrender.com');

    this.totalRequests++;
    this.totalBytesSent += bytesSent;
    this.totalBytesReceived += bytesReceived;
    if (viaRender) {
      this.renderRedirectRequests++;
      this.renderOffloadedBytes += bytesSent;
    }

    const rm = this.byRoute[route];
    rm.count++;
    rm.bytesSent += bytesSent;
    rm.totalMs += durationMs;
    if (status >= 400) rm.errors++;

    if (status >= 500) this.byStatus['5xx']++;
    else if (status >= 400) this.byStatus['4xx']++;
    else if (status >= 300) this.byStatus['3xx']++;
    else this.byStatus['2xx']++;

    const existingUser = this.users.get(clientHash);
    if (existingUser) {
      existingUser.lastSeen = now;
      existingUser.requests++;
      existingUser.bytesSent += bytesSent;
      if (country !== 'LAN') existingUser.country = country;
      if (viaRender) existingUser.viaRender = true;
      this.users.delete(clientHash);
      this.users.set(clientHash, existingUser);
    } else {
      if (this.users.size >= this.maxUsers) {
        const oldestKey = this.users.keys().next().value;
        if (oldestKey) this.users.delete(oldestKey);
      }
      this.users.set(clientHash, {
        firstSeen: now,
        lastSeen: now,
        requests: 1,
        bytesSent,
        country,
        viaRender
      });
      this.lifetimeUniqueUsers++;
    }

    const curMin = Math.floor(now / 60000);
    let bucket = this.minuteBuckets.get(curMin);
    if (!bucket) {
      bucket = {
        minute: curMin,
        requests: 0,
        renderRequests: 0,
        errors: 0,
        bytesSent: 0,
        users: new Set()
      };
      this.minuteBuckets.set(curMin, bucket);
      if (this.minuteBuckets.size > 120) {
        const oldestMin = this.minuteBuckets.keys().next().value;
        if (oldestMin !== undefined) this.minuteBuckets.delete(oldestMin);
      }
    }
    bucket.requests++;
    if (viaRender) bucket.renderRequests++;
    if (status >= 400) bucket.errors++;
    bucket.bytesSent += bytesSent;
    bucket.users.add(clientHash);

    this.recentLatencies.push(durationMs);
    if (this.recentLatencies.length > 500) {
      this.recentLatencies.shift();
    }
    const routeSamples = this.routeLatencies.get(route) || [];
    addLatencySample(routeSamples, durationMs);
    this.routeLatencies.set(route, routeSamples);
    if (route === 'subtitles' && searchExperiment) {
      const experimentSamples = this.searchExperimentLatencies.get(searchExperiment) || [];
      addLatencySample(experimentSamples, durationMs);
      this.searchExperimentLatencies.set(searchExperiment, experimentSamples);
    }

    const compactUrl = compactRequestPathForLog(req.originalUrl);
    const shortPath =
      compactUrl.length > 180 ? `${compactUrl.slice(0, 180)}...` : compactUrl;
    const ev: RecentRequestEvent = {
      ts: new Date(now).toISOString(),
      method: req.method,
      path: shortPath,
      route,
      status,
      durationMs,
      bytesSent,
      clientHash,
      country,
      viaRender,
      ...(route === 'subtitles' && searchExperiment ? { searchExperiment } : {})
    };
    this.recentEvents.unshift(ev);
    if (this.recentEvents.length > 120) {
      this.recentEvents.pop();
    }
    if (status >= 400) {
      this.recentErrors.unshift(ev);
      if (this.recentErrors.length > 200) {
        this.recentErrors.pop();
      }
    }

    this.dirty = true;
  }

  public recordTranslation(
    engine: TranslationEngineName,
    durationMs: number,
    isError = false
  ): void {
    const entry = this.translationStats[engine];
    if (!entry) return;
    entry.count++;
    entry.totalMs += Math.max(0, durationMs);
    if (isError) entry.errors++;
    this.dirty = true;
  }

  public recordProviderCall(
    provider: UpstreamProviderMetricName,
    durationMs: number,
    resultsReturned: number,
    isError = false
  ): void {
    const entry = this.providerStats[provider];
    if (!entry) return;
    entry.requests++;
    entry.totalMs += Math.max(0, durationMs);
    entry.resultsReturned += Math.max(0, resultsReturned);
    if (isError) entry.errors++;
    const samples = this.providerLatencies.get(provider) || [];
    addLatencySample(samples, durationMs);
    this.providerLatencies.set(provider, samples);
    this.dirty = true;
  }

  public recordSearchExperimentOutcome(
    arm: SearchLatencyExperimentArm,
    subtitlesReturned: number
  ): void {
    const outcome = this.searchExperimentOutcomes[arm];
    outcome.requests++;
    if (subtitlesReturned === 0) outcome.emptyResponses++;
    outcome.subtitlesReturned += Math.max(0, subtitlesReturned);
  }

  public recordStarClick(req: Request, rawSource?: string): StarClickSource {
    const src: StarClickSource =
      rawSource === 'post' || rawSource === 'topbar' || rawSource === 'github'
        ? rawSource
        : 'pre';
    this.starClicksBySource[src] = (this.starClicksBySource[src] || 0) + 1;
    const { clientHash } = extractClientHashAndCountry(req);
    this.starClickUsers.add(clientHash);
    this.dirty = true;
    return src;
  }

  public recordSubtitleQuery(type: string, imdbId: string, languages: string[]): void {
    for (const lang of languages) {
      this.topLanguages.set(lang, (this.topLanguages.get(lang) || 0) + 1);
    }
    if (imdbId && imdbId.startsWith('tt')) {
      const cleanId = imdbId.split(':')[0];
      const existing = this.topMedia.get(cleanId);
      if (existing) {
        existing.count++;
        existing.lastSeen = Date.now();
      } else {
        if (this.topMedia.size >= this.maxMedia) {
          let evictKey: string | undefined;
          let evictCount = Infinity;
          let evictLastSeen = Infinity;
          for (const [k, v] of this.topMedia.entries()) {
            if (v.count < evictCount || (v.count === evictCount && v.lastSeen < evictLastSeen)) {
              evictKey = k;
              evictCount = v.count;
              evictLastSeen = v.lastSeen;
            }
          }
          if (evictKey !== undefined) this.topMedia.delete(evictKey);
        }
        this.topMedia.set(cleanId, {
          imdbId: cleanId,
          type,
          count: 1,
          lastSeen: Date.now()
        });
      }
    }
    this.dirty = true;
  }

  private getLatencyDistributions() {
    return {
      routes: Object.fromEntries(
        ROUTE_CATEGORIES.map((route) => [
          route,
          summarizeLatencies(this.routeLatencies.get(route) || [])
        ])
      ),
      providers: Object.fromEntries(
        UPSTREAM_PROVIDERS.map((provider) => [
          provider,
          summarizeLatencies(this.providerLatencies.get(provider) || [])
        ])
      ),
      searchExperiment: {
        control: summarizeLatencies(this.searchExperimentLatencies.get('control') || []),
        budget: summarizeLatencies(this.searchExperimentLatencies.get('budget') || [])
      },
      searchExperimentOutcomes: this.searchExperimentOutcomes
    };
  }

  public prometheusLatencyMetrics(): string {
    const latency = this.getLatencyDistributions();
    const lines = [
      '# HELP rosettasubs_route_latency_p50_ms Route response P50 over the latest in-process samples.',
      '# TYPE rosettasubs_route_latency_p50_ms gauge',
      '# HELP rosettasubs_route_latency_p95_ms Route response P95 over the latest in-process samples.',
      '# TYPE rosettasubs_route_latency_p95_ms gauge',
      '# HELP rosettasubs_route_latency_samples Number of retained route latency samples.',
      '# TYPE rosettasubs_route_latency_samples gauge'
    ];
    for (const [route, value] of Object.entries(latency.routes)) {
      lines.push(`rosettasubs_route_latency_p50_ms{route="${route}"} ${value.p50Ms}`);
      lines.push(`rosettasubs_route_latency_p95_ms{route="${route}"} ${value.p95Ms}`);
      lines.push(`rosettasubs_route_latency_samples{route="${route}"} ${value.sampleCount}`);
    }
    lines.push(
      '# HELP rosettasubs_provider_latency_p50_ms Upstream provider call P50 over the latest in-process samples.',
      '# TYPE rosettasubs_provider_latency_p50_ms gauge',
      '# HELP rosettasubs_provider_latency_p95_ms Upstream provider call P95 over the latest in-process samples.',
      '# TYPE rosettasubs_provider_latency_p95_ms gauge',
      '# HELP rosettasubs_provider_latency_samples Number of retained provider latency samples.',
      '# TYPE rosettasubs_provider_latency_samples gauge'
    );
    for (const [provider, value] of Object.entries(latency.providers)) {
      lines.push(`rosettasubs_provider_latency_p50_ms{provider="${provider}"} ${value.p50Ms}`);
      lines.push(`rosettasubs_provider_latency_p95_ms{provider="${provider}"} ${value.p95Ms}`);
      lines.push(`rosettasubs_provider_latency_samples{provider="${provider}"} ${value.sampleCount}`);
    }
    lines.push(
      '# HELP rosettasubs_search_experiment_latency_p50_ms Subtitle search response P50 by A/B arm.',
      '# TYPE rosettasubs_search_experiment_latency_p50_ms gauge',
      '# HELP rosettasubs_search_experiment_latency_p95_ms Subtitle search response P95 by A/B arm.',
      '# TYPE rosettasubs_search_experiment_latency_p95_ms gauge',
      '# HELP rosettasubs_search_experiment_samples Number of retained subtitle search samples by A/B arm.',
      '# TYPE rosettasubs_search_experiment_samples gauge',
      '# HELP rosettasubs_search_experiment_requests_total Subtitle search requests by A/B arm.',
      '# TYPE rosettasubs_search_experiment_requests_total counter',
      '# HELP rosettasubs_search_experiment_empty_responses_total Subtitle searches returning zero results by A/B arm.',
      '# TYPE rosettasubs_search_experiment_empty_responses_total counter',
      '# HELP rosettasubs_search_experiment_subtitles_returned_total Subtitle entries returned by A/B arm.',
      '# TYPE rosettasubs_search_experiment_subtitles_returned_total counter'
    );
    for (const arm of ['control', 'budget'] as const) {
      const value = latency.searchExperiment[arm];
      lines.push(`rosettasubs_search_experiment_latency_p50_ms{arm="${arm}"} ${value.p50Ms}`);
      lines.push(`rosettasubs_search_experiment_latency_p95_ms{arm="${arm}"} ${value.p95Ms}`);
      lines.push(`rosettasubs_search_experiment_samples{arm="${arm}"} ${value.sampleCount}`);
      const outcome = this.searchExperimentOutcomes[arm];
      lines.push(`rosettasubs_search_experiment_requests_total{arm="${arm}"} ${outcome.requests}`);
      lines.push(`rosettasubs_search_experiment_empty_responses_total{arm="${arm}"} ${outcome.emptyResponses}`);
      lines.push(`rosettasubs_search_experiment_subtitles_returned_total{arm="${arm}"} ${outcome.subtitlesReturned}`);
    }
    return `${lines.join('\n')}\n`;
  }

  public snapshot() {
    const now = Date.now();
    let active5m = 0;
    let active1h = 0;
    let active24h = 0;
    let active7d = 0;
    let renderUsers24h = 0;
    let renderUsersTotal = 0;
    const countryCounts = new Map<string, number>();

    for (const u of this.users.values()) {
      const age = now - u.lastSeen;
      if (age <= 5 * 60_000) active5m++;
      if (age <= 60 * 60_000) active1h++;
      if (age <= 24 * 3600_000) {
        active24h++;
        if (u.viaRender) renderUsers24h++;
      }
      if (age <= 7 * 24 * 3600_000) active7d++;
      if (u.viaRender) renderUsersTotal++;
      countryCounts.set(u.country, (countryCounts.get(u.country) || 0) + 1);
    }

    const curMin = Math.floor(now / 60000);
    const timeline60m: Array<{
      minuteOffset: number;
      ts: number;
      label: string;
      requests: number;
      renderRequests: number;
      errors: number;
      bytesSent: number;
      uniqueUsers: number;
    }> = [];

    for (let i = 59; i >= 0; i--) {
      const m = curMin - i;
      const b = this.minuteBuckets.get(m);
      const ts = m * 60000;
      const d = new Date(ts);
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      timeline60m.push({
        minuteOffset: -i,
        ts,
        label: `${hh}:${mm}`,
        requests: b ? b.requests : 0,
        renderRequests: b ? b.renderRequests : 0,
        errors: b ? b.errors : 0,
        bytesSent: b ? b.bytesSent : 0,
        uniqueUsers: b ? b.users.size : 0
      });
    }

    const sortedLat = [...this.recentLatencies].sort((a, b) => a - b);
    const avgMs =
      sortedLat.length > 0
        ? Math.round(sortedLat.reduce((acc, v) => acc + v, 0) / sortedLat.length)
        : 0;
    const p95Ms =
      sortedLat.length > 0
        ? sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))]
        : 0;

    const searchStats = searchCache.stats();
    const subStats = subtitleContentCache.stats();
    const totalCacheLookups =
      searchStats.hits + searchStats.misses + subStats.hits + subStats.misses;
    const cacheHitRate =
      totalCacheLookups > 0
        ? Math.round(((searchStats.hits + subStats.hits) / totalCacheLookups) * 1000) / 10
        : 0;

    const mem = process.memoryUsage();

    const byRouteWithWindow = {} as Record<
      RouteCategory,
      RouteMetrics & { errors1h: number; errors24h: number }
    >;
    for (const r of ROUTE_CATEGORIES) {
      byRouteWithWindow[r] = {
        ...this.byRoute[r],
        errors1h: 0,
        errors24h: 0
      };
    }
    for (const errEv of this.recentErrors) {
      const tsMs = Date.parse(errEv.ts);
      if (Number.isNaN(tsMs)) continue;
      const age = now - tsMs;
      const routeEntry = byRouteWithWindow[errEv.route];
      if (!routeEntry) continue;
      if (age <= 3600_000) routeEntry.errors1h++;
      if (age <= 24 * 3600_000) routeEntry.errors24h++;
    }

    return {
      now: new Date(now).toISOString(),
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSeconds: Math.floor((now - this.processStartedAt) / 1000),
      users: {
        active5m,
        active1h,
        active24h,
        active7d,
        totalUnique: this.users.size,
        lifetimeUnique: Math.max(this.lifetimeUniqueUsers, this.users.size),
        topCountries: Array.from(countryCounts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([country, count]) => ({ country, count }))
      },
      traffic: {
        totalRequests: this.totalRequests,
        requestsLastMinute: timeline60m[timeline60m.length - 1]?.requests || 0,
        requestsLast60m: timeline60m.reduce((s, x) => s + x.requests, 0),
        totalBytesSent: this.totalBytesSent,
        totalBytesReceived: this.totalBytesReceived,
        avgLatencyMs: avgMs,
        p95LatencyMs: p95Ms,
        byStatus: this.byStatus,
        byRoute: byRouteWithWindow
      },
      translations: this.translationStats,
      providers: this.providerStats,
      latencyDistributions: this.getLatencyDistributions(),
      wyzieQuota: getWyzieQuotaSnapshot(),
      starClicks: {
        total:
          this.starClicksBySource.pre +
          this.starClicksBySource.post +
          this.starClicksBySource.topbar +
          this.starClicksBySource.github,
        uniqueUsers: this.starClickUsers.size,
        bySource: this.starClicksBySource
      },
      render: {
        redirectRequests: this.renderRedirectRequests,
        redirectRequests60m: timeline60m.reduce((s, x) => s + x.renderRequests, 0),
        legacyUsers24h: renderUsers24h,
        legacyUsersTotal: renderUsersTotal,
        estimatedRenderHeaderBytes: this.renderRedirectRequests * 220,
        offloadedBytes: this.renderOffloadedBytes
      },
      cache: {
        hitRatePercent: cacheHitRate,
        search: searchStats,
        subtitles: subStats
      },
      system: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed
      },
      topLanguages: Array.from(this.topLanguages.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([lang, count]) => ({ lang, count })),
      topMedia: Array.from(this.topMedia.values())
        .sort((a, b) => b.count - a.count)
        .slice(0, 15),
      timeline60m,
      recentEvents: this.recentEvents.slice(0, 60),
      recentErrors: this.recentErrors.slice(0, 60)
    };
  }
}

export const metrics = new MetricsCollector();
