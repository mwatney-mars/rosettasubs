import fs from 'fs';
import net from 'net';
import path from 'path';
import crypto from 'crypto';
import { Request } from 'express';
import { searchCache, subtitleContentCache } from './cache';
import { getWyzieQuotaSnapshot } from './providers/wyzie';
import { syncFeedback } from './providers/syncFeedback';
import { subtitleArchive } from './subtitleArchive';
import { shouldStartPaused } from './handoff';

export type RouteCategory =
  | 'manifest'
  | 'configure'
  | 'starClick'
  | 'installClick'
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
  configHash?: string;
  dual?: boolean;
  annotate?: boolean;
  aiMode?: 'fallback' | 'always' | 'off';
  hasByokAi?: boolean;
  hasOsKey?: boolean;
  hasSubdlKey?: boolean;
  proxySubtitles?: boolean;
  numLangs?: number;
  activeDays?: number[];
  lastDay?: number;
  lastDayRequests?: number;
  peakDayRequests?: number;
  searchCount?: number;
  subFetchCount?: number;
  translateFetchCount?: number;
  translateCacheHitCount?: number;
  dualFetchCount?: number;
}

export type AiErrorReason =
  | 'timeout'
  | 'rate_limit'
  | 'auth'
  | 'http_4xx'
  | 'http_5xx'
  | 'parse_empty'
  | 'network';

export function classifyAiErrorReason(errOrStatus: unknown): AiErrorReason {
  if (typeof errOrStatus === 'number') {
    if (errOrStatus === 429) return 'rate_limit';
    if (errOrStatus === 401 || errOrStatus === 402 || errOrStatus === 403) return 'auth';
    if (errOrStatus >= 500) return 'http_5xx';
    if (errOrStatus >= 400) return 'http_4xx';
    return 'network';
  }
  if (errOrStatus instanceof Error && errOrStatus.name === 'AbortError') {
    return 'timeout';
  }
  const msg = errOrStatus instanceof Error ? errOrStatus.message : String(errOrStatus || '');
  if (/abort|timed?\s*out/i.test(msg)) return 'timeout';
  if (/\(429\)|\b429\b|quota|cooldown|rate.?limit/i.test(msg)) return 'rate_limit';
  if (/\(40[123]\)|API_KEY_INVALID|unauthorized|forbidden|permission/i.test(msg)) return 'auth';
  if (/empty json|empty output|invalid.*json/i.test(msg)) return 'parse_empty';
  const statusMatch = msg.match(/\((\d{3})\)|HTTP\s+(\d{3})/i);
  if (statusMatch) {
    return classifyAiErrorReason(Number(statusMatch[1] || statusMatch[2]));
  }
  return 'network';
}

export type PlaybackEventKind = 'search' | 'subFetch' | 'translate' | 'dual' | 'transcribe';
export type JobOrigin = 'user' | 'prewarm';
export type AiUsageTask = 'translate' | 'annotate' | 'transcribe';

export interface ConfigFlagsSnapshot {
  configHash: string;
  dualSubtitles: boolean;
  dualSubtitlesAnnotate: boolean;
  aiMode: 'fallback' | 'always' | 'off';
  hasByokAi: boolean;
  hasOsKey: boolean;
  hasSubdlKey: boolean;
  proxySubtitles: boolean;
  numLanguages: number;
}

export interface LanguageCoverageStat {
  queries: number;
  providerEmpty: number;
  aiOffered: number;
}

export interface AiUsageBucket {
  calls: number;
  errors: number;
  totalMs: number;
  inputTokens: number;
  outputTokens: number;
  prewarmCalls: number;
  userCalls: number;
  errorReasons?: Partial<Record<AiErrorReason, number>>;
}

export interface PlaybackCounters {
  searches: number;
  subFetches: number;
  translateUserHits: number;
  translateCacheHits: number;
  dualUserHits: number;
  dualCacheHits: number;
  prewarmTranslateStarted: number;
  prewarmDualStarted: number;
  transcribeRequests: number;
}

export interface QuantileSummary {
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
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
  | 'dualCacheHit'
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

export type ProviderErrorReason =
  | 'timeout'
  | 'rate_limit'
  | 'auth'
  | 'http_4xx'
  | 'http_5xx'
  | 'network';

export interface UpstreamProviderMetrics {
  requests: number;
  errors: number;
  resultsReturned: number;
  totalMs: number;
  errorReasons?: Partial<Record<ProviderErrorReason, number>>;
}

export function classifyProviderErrorReason(errOrStatus: unknown): ProviderErrorReason {
  if (typeof errOrStatus === 'number') {
    if (errOrStatus === 429) return 'rate_limit';
    if (errOrStatus === 401 || errOrStatus === 402 || errOrStatus === 403) return 'auth';
    if (errOrStatus >= 500) return 'http_5xx';
    if (errOrStatus >= 400) return 'http_4xx';
    return 'network';
  }
  if (errOrStatus instanceof Error && errOrStatus.name === 'AbortError') {
    return 'timeout';
  }
  const msg = errOrStatus instanceof Error ? errOrStatus.message : String(errOrStatus || '');
  if (/abort|timed?\s*out/i.test(msg)) return 'timeout';
  return 'network';
}

export type StarClickSource = 'pre' | 'post' | 'returning' | 'topbar' | 'github';
export type InstallClickMethod = 'stremio' | 'web' | 'nuvio' | 'copy';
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
export const MAX_TRACKED_USERS = 250_000;
const MAX_STAR_CLICK_USERS = 10_000;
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

export interface QualityQaLangBucket {
  checked: number;
  passed: number;
  failed: number;
  issues: Record<string, number>;
}

export interface QualityQaBucket {
  checked: number;
  passed: number;
  failed: number;
  issues: Record<string, number>;
  byLang?: Record<string, QualityQaLangBucket>;
}

export type QualityQaKind = 'sub' | 'translate';

export interface QaRescueStats {
  total: number;
  byProvider: Record<string, number>;
  byIssue: Record<string, number>;
}

export interface DeadUrl502SkipStats {
  total: number;
  byProvider: Record<string, number>;
}

export interface SubtitleDownloadSourceStats {
  total: number;
  bySource: Record<string, number>;
}

const MAX_QA_BY_LANG = 40;

export interface AdCleanStats {
  checked: number;
  cleanedFiles: number;
  removedCues: number;
  removedLines: number;
  skippedByGuard: number;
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
  translationByOrigin?: Record<JobOrigin, TranslationEngineMetrics>;
  providerStats?: Record<UpstreamProviderMetricName, UpstreamProviderMetrics>;
  playback?: PlaybackCounters;
  aiUsage?: Record<AiUsageTask, AiUsageBucket>;
  starClicksBySource?: Record<StarClickSource, number>;
  starClickUsers?: string[];
  configureViews?: { fresh: number; returning: number };
  installClicksByMethod?: Record<InstallClickMethod, number>;
  users: Array<[string, UserRecord]>;
  topLanguages: Array<[string, number]>;
  playedLanguages?: Array<[string, number]>;
  languageCoverage?: Array<[string, LanguageCoverageStat]>;
  qualityQa?: Record<QualityQaKind, QualityQaBucket>;
  qaRescues?: QaRescueStats;
  deadUrl502Skips?: DeadUrl502SkipStats;
  subtitleDownloads?: SubtitleDownloadSourceStats;
  archiveHits?: { searchHits: number; serves: number };
  adClean?: AdCleanStats;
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
  'starClick',
  'installClick',
  'subtitles',
  'subProxy',
  'translate',
  'dual',
  'transcribe',
  'other'
];

const TRANSLATION_ENGINES: TranslationEngineName[] = [
  'cacheHit',
  'dualCacheHit',
  'freeBuiltIn',
  'geminiByok',
  'openaiByok',
  'quotaFallback'
];

const AI_USAGE_TASKS: AiUsageTask[] = ['translate', 'annotate', 'transcribe'];
const DAY_MS = 86_400_000;
const MAX_USER_ACTIVE_DAYS = 45;
const MAX_WEEKLY_COHORTS = 12;

function createEmptyPlaybackCounters(): PlaybackCounters {
  return {
    searches: 0,
    subFetches: 0,
    translateUserHits: 0,
    translateCacheHits: 0,
    dualUserHits: 0,
    dualCacheHits: 0,
    prewarmTranslateStarted: 0,
    prewarmDualStarted: 0,
    transcribeRequests: 0
  };
}

function createEmptyAiUsageMap(): Record<AiUsageTask, AiUsageBucket> {
  const res = {} as Record<AiUsageTask, AiUsageBucket>;
  for (const t of AI_USAGE_TASKS) {
    res[t] = {
      calls: 0,
      errors: 0,
      totalMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      prewarmCalls: 0,
      userCalls: 0
    };
  }
  return res;
}

function summarizeQuantiles(values: number[]): QuantileSummary {
  if (values.length === 0) return { p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return {
    p50: pick(0.5),
    p90: pick(0.9),
    p95: pick(0.95),
    p99: pick(0.99),
    max: sorted[sorted.length - 1]
  };
}

function isoWeekKey(ts: number): string {
  const d = new Date(ts);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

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
  const norm = (reqPath || '/').replace(/\/+$/, '') || '/';
  if (norm.endsWith('/manifest.json')) return 'manifest';
  if (norm === '/go/install') return 'installClick';
  if (norm.startsWith('/go/')) return 'starClick';
  if (norm === '/' || norm.endsWith('/configure')) {
    return 'configure';
  }
  if (norm.includes('/subtitles/')) return 'subtitles';
  if (norm.startsWith('/sub/')) return 'subProxy';
  if (norm.startsWith('/translate/')) return 'translate';
  if (norm.startsWith('/dual/')) return 'dual';
  if (norm.startsWith('/api/multimodal/')) return 'transcribe';
  return 'other';
}

export function compactRequestPathForLog(originalUrl: string): string {
  return originalUrl
    .replace(
      /^\/eyJ[^?#]+?(?=\/(?:manifest\.json|configure|subtitles|stream|catalog|meta|logo\.|icon\.|favicon\.)\b)/i,
      '/<cfg>'
    )
    .replace(/^\/eyJ[A-Za-z0-9+=_%-]+(?=\/[^/]+\.[a-z]{2,5}(?:[?#]|$)|$)/i, '/<cfg>')
    .replace(/^\/eyJ[^?#]+/, '/<cfg>')
    .replace(/(\/(?:sub|translate|dual)\/)[^/?#]+?(\.(?:srt|vtt))?(?=[/?#]|$)/gi, '$1<token>$2')
    .replace(/([?&](?:token|tok|key|api_key|apikey|osKey|aiApiKey|auth|jwt|secret|signature|sig|passkey|torrent_pass)=)[^&#]+/gi, '$1<redacted>')
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
}

export function sanitizeErrorMessageForLog(msg: string): string {
  return msg
    .replace(/https?:\/\/[^\s"'<>]+/gi, (u) => sanitizeUpstreamUrlForLog(u))
    .replace(/([?&](?:token|tok|key|api_key|apikey|osKey|aiApiKey|auth|jwt|secret|signature|sig|passkey|torrent_pass)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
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

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sanitizeCountryCode(raw?: string): string {
  const clean = (raw || '').trim().toUpperCase();
  if (!clean) return 'LAN';
  return /^[A-Z]{2,3}$/.test(clean) ? clean : 'XX';
}

export function shouldTrustForwardedRealHeaders(req: Request): boolean {
  const configuredSecret = process.env.RENDER_PROXY_SECRET?.trim();
  if (configuredSecret) {
    const provided = req.headers['x-render-proxy-secret'];
    return typeof provided === 'string' && timingSafeEqualString(provided.trim(), configuredSecret);
  }
  const hasCfHeaders = Boolean(req.headers['cf-connecting-ip'] || req.headers['cf-ray']);
  if (!hasCfHeaders) {
    return true;
  }
  // Until RENDER_PROXY_SECRET is configured on both Render and origin, allow
  // legacy Render proxy attribution only on ?via=render with a valid IP header
  // (country/HTML are strictly sanitized to prevent XSS).
  const candidateIp = (req.headers['x-real-client-ip'] as string)?.trim() || '';
  return req.query?.via === 'render' && net.isIP(candidateIp) !== 0;
}

export function extractClientHashAndCountry(req: Request): { clientHash: string; country: string } {
  const allowForwardedRealHeaders = shouldTrustForwardedRealHeaders(req);
  const realIp = allowForwardedRealHeaders
    ? (req.headers['x-real-client-ip'] as string)?.trim()
    : undefined;
  const realCountry = allowForwardedRealHeaders
    ? (req.headers['x-real-client-country'] as string)?.trim()
    : undefined;
  const cfIp = (req.headers['cf-connecting-ip'] as string)?.trim();
  const xff = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim();
  const rawIp = realIp || cfIp || xff || req.socket?.remoteAddress || req.ip || 'unknown';
  const country = sanitizeCountryCode(realCountry || (req.headers['cf-ipcountry'] as string));
  const clientHash = crypto.createHash('sha256').update(rawIp).digest('hex').slice(0, 12);
  return { clientHash, country };
}

export function isPrivateLanRequest(req: Request): boolean {
  const token = process.env.STATS_TOKEN?.trim();
  if (token) {
    const qToken = typeof req.query.token === 'string' ? req.query.token : '';
    const authHeader = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (
      (qToken && timingSafeEqualString(qToken, token)) ||
      (authHeader && timingSafeEqualString(authHeader, token))
    ) {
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
  private translationByOrigin: Record<JobOrigin, TranslationEngineMetrics> = {
    user: { count: 0, errors: 0, totalMs: 0 },
    prewarm: { count: 0, errors: 0, totalMs: 0 }
  };
  private providerStats: Record<UpstreamProviderMetricName, UpstreamProviderMetrics> =
    createEmptyProviderMap();
  private providerErrorLogAt = new Map<string, number>();
  private playback: PlaybackCounters = createEmptyPlaybackCounters();
  private aiUsage: Record<AiUsageTask, AiUsageBucket> = createEmptyAiUsageMap();
  private starClicksBySource: Record<StarClickSource, number> = {
    pre: 0,
    post: 0,
    returning: 0,
    topbar: 0,
    github: 0
  };
  private starClickUsers = new Set<string>();
  private configureViews = { fresh: 0, returning: 0 };
  private installClicksByMethod: Record<InstallClickMethod, number> = {
    stremio: 0,
    web: 0,
    nuvio: 0,
    copy: 0
  };
  private users = new Map<string, UserRecord>();
  private topLanguages = new Map<string, number>();
  private playedLanguages = new Map<string, number>();
  private languageCoverage = new Map<string, LanguageCoverageStat>();
  private qualityQa: Record<QualityQaKind, QualityQaBucket> = {
    sub: { checked: 0, passed: 0, failed: 0, issues: {} },
    translate: { checked: 0, passed: 0, failed: 0, issues: {} }
  };
  private qaRescues: QaRescueStats = { total: 0, byProvider: {}, byIssue: {} };
  private deadUrl502Skips: DeadUrl502SkipStats = { total: 0, byProvider: {} };
  private subtitleDownloads: SubtitleDownloadSourceStats = { total: 0, bySource: {} };
  private adClean: AdCleanStats = {
    checked: 0,
    cleanedFiles: 0,
    removedCues: 0,
    removedLines: 0,
    skippedByGuard: 0
  };
  private archiveHits = { searchHits: 0, serves: 0 };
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
  private persistPaused = shouldStartPaused();

  constructor(options?: {
    persistPath?: string;
    maxUsers?: number;
    maxMedia?: number;
    persistInTest?: boolean;
  }) {
    this.persistPath = options?.persistPath || process.env.METRICS_FILE || '/data/metrics.json';
    const envMaxUsers = Number(process.env.METRICS_MAX_USERS);
    this.maxUsers =
      options?.maxUsers ??
      (Number.isFinite(envMaxUsers) && envMaxUsers > 0
        ? Math.floor(envMaxUsers)
        : MAX_TRACKED_USERS);
    this.maxMedia = options?.maxMedia ?? MAX_TRACKED_MEDIA;
    this.persistInTest = options?.persistInTest ?? false;
    const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
    if (!isRenderEdge) {
      this.loadFromDisk();

      if (process.env.NODE_ENV !== 'test') {
        const timer = setInterval(() => this.flushToDisk(), 30_000);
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
      if (data.translationByOrigin) {
        for (const o of ['user', 'prewarm'] as const) {
          if (data.translationByOrigin[o]) {
            this.translationByOrigin[o] = {
              ...this.translationByOrigin[o],
              ...data.translationByOrigin[o]
            };
          }
        }
      }
      if (data.providerStats) {
        for (const p of UPSTREAM_PROVIDERS) {
          if (data.providerStats[p]) {
            const loaded = data.providerStats[p];
            this.providerStats[p] = {
              ...this.providerStats[p],
              ...loaded,
              ...(loaded.errorReasons && typeof loaded.errorReasons === 'object'
                ? { errorReasons: { ...loaded.errorReasons } }
                : {})
            };
          }
        }
      }
      if (data.playback) {
        this.playback = { ...this.playback, ...data.playback };
      }
      if (data.aiUsage) {
        for (const t of AI_USAGE_TASKS) {
          if (data.aiUsage[t]) {
            this.aiUsage[t] = { ...this.aiUsage[t], ...data.aiUsage[t] };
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
        this.starClickUsers = new Set(data.starClickUsers.slice(-MAX_STAR_CLICK_USERS));
      }
      if (data.configureViews) {
        this.configureViews = {
          fresh: Number(data.configureViews.fresh) || 0,
          returning: Number(data.configureViews.returning) || 0
        };
      }
      if (data.installClicksByMethod) {
        this.installClicksByMethod = {
          ...this.installClicksByMethod,
          ...data.installClicksByMethod
        };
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
      if (Array.isArray(data.playedLanguages)) {
        this.playedLanguages = new Map(data.playedLanguages);
      }
      if (Array.isArray(data.languageCoverage)) {
        this.languageCoverage = new Map(
          data.languageCoverage.filter(
            (entry): entry is [string, LanguageCoverageStat] =>
              Array.isArray(entry) &&
              typeof entry[0] === 'string' &&
              Boolean(entry[1]) &&
              typeof entry[1] === 'object'
          )
        );
      }
      if (data.qualityQa) {
        for (const kind of ['sub', 'translate'] as const) {
          const entry = data.qualityQa[kind];
          if (entry && typeof entry === 'object') {
            const byLang: Record<string, QualityQaLangBucket> = {};
            if (entry.byLang && typeof entry.byLang === 'object') {
              for (const [lang, lb] of Object.entries(entry.byLang).slice(0, MAX_QA_BY_LANG)) {
                if (!lb || typeof lb !== 'object') continue;
                byLang[lang] = {
                  checked: lb.checked || 0,
                  passed: lb.passed || 0,
                  failed: lb.failed || 0,
                  issues: lb.issues && typeof lb.issues === 'object' ? { ...lb.issues } : {}
                };
              }
            }
            this.qualityQa[kind] = {
              checked: entry.checked || 0,
              passed: entry.passed || 0,
              failed: entry.failed || 0,
              issues: entry.issues && typeof entry.issues === 'object' ? { ...entry.issues } : {},
              ...(Object.keys(byLang).length > 0 ? { byLang } : {})
            };
          }
        }
      }
      if (data.qaRescues && typeof data.qaRescues === 'object') {
        this.qaRescues = {
          total: data.qaRescues.total || 0,
          byProvider:
            data.qaRescues.byProvider && typeof data.qaRescues.byProvider === 'object'
              ? { ...data.qaRescues.byProvider }
              : {},
          byIssue:
            data.qaRescues.byIssue && typeof data.qaRescues.byIssue === 'object'
              ? { ...data.qaRescues.byIssue }
              : {}
        };
      }
      if (data.deadUrl502Skips && typeof data.deadUrl502Skips === 'object') {
        this.deadUrl502Skips = {
          total: data.deadUrl502Skips.total || 0,
          byProvider:
            data.deadUrl502Skips.byProvider && typeof data.deadUrl502Skips.byProvider === 'object'
              ? { ...data.deadUrl502Skips.byProvider }
              : {}
        };
      }
      if (data.subtitleDownloads && typeof data.subtitleDownloads === 'object') {
        this.subtitleDownloads = {
          total: data.subtitleDownloads.total || 0,
          bySource:
            data.subtitleDownloads.bySource && typeof data.subtitleDownloads.bySource === 'object'
              ? { ...data.subtitleDownloads.bySource }
              : {}
        };
      }
      if (data.archiveHits && typeof data.archiveHits === 'object') {
        const searchHits = Number(data.archiveHits.searchHits);
        const serves = Number(data.archiveHits.serves);
        this.archiveHits = {
          searchHits:
            Number.isFinite(searchHits) && searchHits >= 0
              ? Math.max(this.archiveHits.searchHits, searchHits)
              : this.archiveHits.searchHits,
          serves:
            Number.isFinite(serves) && serves >= 0
              ? Math.max(this.archiveHits.serves, serves)
              : this.archiveHits.serves
        };
      }
      if (data.adClean && typeof data.adClean === 'object') {
        this.adClean = {
          checked: data.adClean.checked || 0,
          cleanedFiles: data.adClean.cleanedFiles || 0,
          removedCues: data.adClean.removedCues || 0,
          removedLines: data.adClean.removedLines || 0,
          skippedByGuard: data.adClean.skippedByGuard || 0
        };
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

  public pausePersistence(): void {
    this.persistPaused = true;
  }

  public resumePersistence(reloadFromDisk: boolean = false): void {
    if (reloadFromDisk) {
      this.loadFromDisk();
      this.dirty = false;
    }
    this.persistPaused = false;
  }

  public flushToDisk(): void {
    if (this.persistPaused || !this.dirty || (process.env.NODE_ENV === 'test' && !this.persistInTest)) return;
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
        translationByOrigin: this.translationByOrigin,
        providerStats: this.providerStats,
        playback: this.playback,
        aiUsage: this.aiUsage,
        starClicksBySource: this.starClicksBySource,
        starClickUsers: Array.from(this.starClickUsers).slice(-MAX_STAR_CLICK_USERS),
        configureViews: this.configureViews,
        installClicksByMethod: this.installClicksByMethod,
        users: Array.from(this.users.entries()).slice(-this.maxUsers),
        topLanguages: Array.from(this.topLanguages.entries()),
        playedLanguages: Array.from(this.playedLanguages.entries()),
        languageCoverage: Array.from(this.languageCoverage.entries()),
        qualityQa: this.qualityQa,
        qaRescues: this.qaRescues,
        deadUrl502Skips: this.deadUrl502Skips,
        subtitleDownloads: this.subtitleDownloads,
        archiveHits: this.archiveHits,
        adClean: this.adClean,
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

  private ensureUserRecord(clientHash: string, country: string, now: number): UserRecord {
    const existing = this.users.get(clientHash);
    if (existing) {
      existing.lastSeen = now;
      if (country !== 'LAN') existing.country = country;
      this.users.delete(clientHash);
      this.users.set(clientHash, existing);
      return existing;
    }
    if (this.users.size >= this.maxUsers) {
      const oldestKey = this.users.keys().next().value;
      if (oldestKey) this.users.delete(oldestKey);
    }
    const created: UserRecord = {
      firstSeen: now,
      lastSeen: now,
      requests: 0,
      bytesSent: 0,
      country
    };
    this.users.set(clientHash, created);
    this.lifetimeUniqueUsers++;
    return created;
  }

  private trackUserActiveDay(user: UserRecord, now: number, incrementDailyReqs: boolean): void {
    const day = Math.floor(now / DAY_MS);
    if (!user.activeDays) {
      user.activeDays = [day];
    } else if (user.activeDays[user.activeDays.length - 1] !== day) {
      user.activeDays.push(day);
      if (user.activeDays.length > MAX_USER_ACTIVE_DAYS) {
        user.activeDays.splice(0, user.activeDays.length - MAX_USER_ACTIVE_DAYS);
      }
    }
    if (incrementDailyReqs) {
      if (user.lastDay === day) {
        user.lastDayRequests = (user.lastDayRequests || 0) + 1;
      } else {
        user.lastDay = day;
        user.lastDayRequests = 1;
      }
      user.peakDayRequests = Math.max(user.peakDayRequests || 0, user.lastDayRequests);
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
    if (req.method === 'HEAD') {
      return;
    }
    const normPath = (req.path || '/').replace(/\/+$/, '') || '/';
    if (
      normPath === '/health' ||
      normPath === '/metrics' ||
      normPath === '/logo.svg' ||
      normPath === '/logo.png' ||
      normPath === '/icon.png' ||
      normPath === '/apple-touch-icon.png' ||
      normPath === '/robots.txt' ||
      normPath === '/favicon.ico' ||
      normPath.endsWith('/logo.svg') ||
      normPath.endsWith('/logo.png') ||
      normPath.endsWith('/icon.png') ||
      normPath.endsWith('/favicon.ico') ||
      normPath.includes('/stream/') ||
      normPath.includes('/catalog/') ||
      normPath.includes('/meta/') ||
      normPath.startsWith('/stats') ||
      normPath.startsWith('/api/stats')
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

    const user = this.ensureUserRecord(clientHash, country, now);
    user.requests++;
    user.bytesSent += bytesSent;
    if (viaRender) user.viaRender = true;
    this.trackUserActiveDay(user, now, true);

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
    isError = false,
    origin: JobOrigin = 'user'
  ): void {
    const entry = this.translationStats[engine];
    if (!entry) return;
    const ms = Math.max(0, durationMs);
    entry.count++;
    entry.totalMs += ms;
    if (isError) entry.errors++;
    const originEntry = this.translationByOrigin[origin];
    if (originEntry && engine !== 'cacheHit' && engine !== 'dualCacheHit') {
      originEntry.count++;
      originEntry.totalMs += ms;
      if (isError) originEntry.errors++;
    }
    this.dirty = true;
  }

  public recordConfigFlags(req: Request, flags: ConfigFlagsSnapshot): void {
    const now = Date.now();
    const { clientHash, country } = extractClientHashAndCountry(req);
    const user = this.ensureUserRecord(clientHash, country, now);
    user.configHash = flags.configHash;
    user.dual = flags.dualSubtitles;
    user.annotate = flags.dualSubtitlesAnnotate;
    user.aiMode = flags.aiMode;
    user.hasByokAi = flags.hasByokAi;
    user.hasOsKey = flags.hasOsKey;
    user.hasSubdlKey = flags.hasSubdlKey;
    user.proxySubtitles = flags.proxySubtitles;
    user.numLangs = flags.numLanguages;
    this.trackUserActiveDay(user, now, false);
    this.dirty = true;
  }

  public recordPlaybackEvent(
    req: Request | null,
    kind: PlaybackEventKind,
    opts?: { cacheHit?: boolean; lang?: string; origin?: JobOrigin }
  ): void {
    const origin: JobOrigin = opts?.origin ?? 'user';
    if (origin === 'prewarm') {
      if (kind === 'translate') this.playback.prewarmTranslateStarted++;
      else if (kind === 'dual') this.playback.prewarmDualStarted++;
      this.dirty = true;
      return;
    }

    const now = Date.now();
    const user = req
      ? (() => {
          const { clientHash, country } = extractClientHashAndCountry(req);
          const u = this.ensureUserRecord(clientHash, country, now);
          this.trackUserActiveDay(u, now, false);
          return u;
        })()
      : undefined;

    if (kind === 'search') {
      this.playback.searches++;
      if (user) user.searchCount = (user.searchCount || 0) + 1;
    } else if (kind === 'subFetch') {
      this.playback.subFetches++;
      if (user) user.subFetchCount = (user.subFetchCount || 0) + 1;
    } else if (kind === 'translate') {
      this.playback.translateUserHits++;
      if (opts?.cacheHit) this.playback.translateCacheHits++;
      if (user) {
        user.translateFetchCount = (user.translateFetchCount || 0) + 1;
        if (opts?.cacheHit) {
          user.translateCacheHitCount = (user.translateCacheHitCount || 0) + 1;
        }
      }
    } else if (kind === 'dual') {
      this.playback.dualUserHits++;
      if (opts?.cacheHit) this.playback.dualCacheHits++;
      if (user) user.dualFetchCount = (user.dualFetchCount || 0) + 1;
    } else if (kind === 'transcribe') {
      this.playback.transcribeRequests++;
    }

    if (opts?.lang && kind !== 'search') {
      const cleanLang = opts.lang.trim().toLowerCase();
      if (cleanLang) {
        this.playedLanguages.set(cleanLang, (this.playedLanguages.get(cleanLang) || 0) + 1);
      }
    }
    this.dirty = true;
  }

  public recordLanguageCoverage(lang: string, providerCount: number, aiOffered: boolean): void {
    const clean = lang.trim().toLowerCase();
    if (!clean) return;
    const entry = this.languageCoverage.get(clean) || {
      queries: 0,
      providerEmpty: 0,
      aiOffered: 0
    };
    entry.queries++;
    if (providerCount === 0) entry.providerEmpty++;
    if (aiOffered) entry.aiOffered++;
    this.languageCoverage.set(clean, entry);
    this.dirty = true;
  }

  public recordQualityCheck(
    kind: QualityQaKind,
    ok: boolean,
    issues: string[],
    opts?: { lang?: string }
  ): void {
    const bucket = this.qualityQa[kind];
    if (!bucket) return;
    bucket.checked++;
    if (ok) bucket.passed++;
    else bucket.failed++;
    for (const issue of issues) {
      bucket.issues[issue] = (bucket.issues[issue] || 0) + 1;
    }
    const normLang = opts?.lang?.trim().toLowerCase();
    if (normLang) {
      if (!bucket.byLang) bucket.byLang = {};
      if (!bucket.byLang[normLang] && Object.keys(bucket.byLang).length < MAX_QA_BY_LANG) {
        bucket.byLang[normLang] = { checked: 0, passed: 0, failed: 0, issues: {} };
      }
      const lb = bucket.byLang[normLang];
      if (lb) {
        lb.checked++;
        if (ok) lb.passed++;
        else lb.failed++;
        for (const issue of issues) {
          lb.issues[issue] = (lb.issues[issue] || 0) + 1;
        }
      }
    }
    this.dirty = true;
  }

  public recordDeadUrl502Skip(provider: string): void {
    this.deadUrl502Skips.total++;
    const prov = provider || 'other';
    this.deadUrl502Skips.byProvider[prov] = (this.deadUrl502Skips.byProvider[prov] || 0) + 1;
    this.dirty = true;
  }

  public recordSubtitleDownload(source: string): void {
    this.subtitleDownloads.total++;
    const src = source || 'other';
    this.subtitleDownloads.bySource[src] = (this.subtitleDownloads.bySource[src] || 0) + 1;
    this.dirty = true;
  }

  public recordQaRescue(offendingProvider: string, issues: string[]): void {
    this.qaRescues.total++;
    const prov = offendingProvider || 'other';
    this.qaRescues.byProvider[prov] = (this.qaRescues.byProvider[prov] || 0) + 1;
    for (const issue of issues) {
      this.qaRescues.byIssue[issue] = (this.qaRescues.byIssue[issue] || 0) + 1;
    }
    this.dirty = true;
  }

  public recordLocalArchiveSearchHit(): void {
    this.archiveHits.searchHits++;
    this.dirty = true;
  }

  public recordLocalArchiveServe(): void {
    this.archiveHits.serves++;
    this.dirty = true;
  }

  public recordAdClean(stats: {
    removedCues: number;
    removedLines: number;
    skippedByGuard: boolean;
  }): void {
    this.adClean.checked++;
    if (stats.removedLines > 0 && !stats.skippedByGuard) {
      this.adClean.cleanedFiles++;
      this.adClean.removedCues += stats.removedCues;
      this.adClean.removedLines += stats.removedLines;
    }
    if (stats.skippedByGuard) {
      this.adClean.skippedByGuard++;
    }
    this.dirty = true;
  }

  public recordAiUsage(params: {
    task: AiUsageTask;
    durationMs: number;
    inputTokens?: number;
    outputTokens?: number;
    isError?: boolean;
    errorReason?: AiErrorReason;
    origin?: JobOrigin;
  }): void {
    const bucket = this.aiUsage[params.task];
    if (!bucket) return;
    bucket.calls++;
    bucket.totalMs += Math.max(0, params.durationMs);
    bucket.inputTokens += Math.max(0, params.inputTokens || 0);
    bucket.outputTokens += Math.max(0, params.outputTokens || 0);
    if (params.isError) {
      bucket.errors++;
      if (params.errorReason) {
        if (!bucket.errorReasons) bucket.errorReasons = {};
        bucket.errorReasons[params.errorReason] =
          (bucket.errorReasons[params.errorReason] || 0) + 1;
      }
    }
    if (params.origin === 'prewarm') bucket.prewarmCalls++;
    else bucket.userCalls++;
    this.dirty = true;
  }

  public recordProviderCall(
    provider: UpstreamProviderMetricName,
    durationMs: number,
    resultsReturned: number,
    isError = false,
    errorReason?: ProviderErrorReason,
    statusCode?: number
  ): void {
    const entry = this.providerStats[provider];
    if (!entry) return;
    entry.requests++;
    entry.totalMs += Math.max(0, durationMs);
    entry.resultsReturned += Math.max(0, resultsReturned);
    if (isError) {
      entry.errors++;
      if (errorReason) {
        if (!entry.errorReasons) entry.errorReasons = {};
        entry.errorReasons[errorReason] = (entry.errorReasons[errorReason] || 0) + 1;
        if (process.env.NODE_ENV !== 'test') {
          const logKey = `${provider}:${errorReason}`;
          const now = Date.now();
          const last = this.providerErrorLogAt.get(logKey) || 0;
          if (now - last >= 15_000) {
            this.providerErrorLogAt.set(logKey, now);
            const statusPart = statusCode !== undefined ? ` status=${statusCode}` : '';
            console.warn(
              `[PROVIDER-ERR] provider=${provider} reason=${errorReason}${statusPart} ms=${Math.max(0, Math.round(durationMs))}`
            );
          }
        }
      }
    }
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
      rawSource === 'post' ||
      rawSource === 'returning' ||
      rawSource === 'topbar' ||
      rawSource === 'github'
        ? rawSource
        : 'pre';
    this.starClicksBySource[src] = (this.starClicksBySource[src] || 0) + 1;
    const { clientHash } = extractClientHashAndCountry(req);
    if (!this.starClickUsers.has(clientHash) && this.starClickUsers.size >= MAX_STAR_CLICK_USERS) {
      const oldest = this.starClickUsers.values().next().value;
      if (oldest !== undefined) this.starClickUsers.delete(oldest);
    }
    this.starClickUsers.add(clientHash);
    this.dirty = true;
    return src;
  }

  public recordConfigureView(isReturning: boolean): void {
    if (isReturning) this.configureViews.returning++;
    else this.configureViews.fresh++;
    this.dirty = true;
  }

  public recordInstallClick(rawMethod?: string): InstallClickMethod {
    const method: InstallClickMethod =
      rawMethod === 'web' || rawMethod === 'nuvio' || rawMethod === 'copy'
        ? rawMethod
        : 'stremio';
    this.installClicksByMethod[method] = (this.installClicksByMethod[method] || 0) + 1;
    this.dirty = true;
    return method;
  }

  public recordSubtitleQuery(type: string, imdbId: string, languages: string[]): void {
    for (const lang of languages) {
      this.topLanguages.set(lang, (this.topLanguages.get(lang) || 0) + 1);
    }
    const cleanId = imdbId ? imdbId.split(':')[0] : '';
    const cleanType = /^[a-z0-9_-]{1,20}$/i.test(type || '') ? type.toLowerCase() : 'other';
    if (/^tt\d+$/.test(cleanId)) {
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
          type: cleanType,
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

  private computeUserProductStats(now: number) {
    let active5m = 0;
    let active1h = 0;
    let active24h = 0;
    let active7d = 0;
    let renderUsers24h = 0;
    let renderUsersTotal = 0;
    const countryCounts = new Map<string, number>();
    const countryCounts1h = new Map<string, number>();
    const countryCounts24h = new Map<string, number>();
    const todayDay = Math.floor(now / DAY_MS);
    const createFeatureCounts = () => ({
      dual: 0,
      annotate: 0,
      aiFallback: 0,
      aiAlways: 0,
      aiOff: 0,
      hasByokAi: 0,
      hasOsKey: 0,
      hasSubdlKey: 0,
      proxyOff: 0,
      usersWithSubFetch: 0,
      usersWithTranslate: 0,
      usersWithTranslateCacheHit: 0,
      usersWithTranslateMiss: 0,
      usersWithDual: 0,
      uniqueDownloaders: 0,
      usersSubOnly: 0,
      usersMultiDownload: 0,
      usersSearchOnly: 0
    });
    const features24h = createFeatureCounts();
    const features7d = createFeatureCounts();
    const featuresTotal = createFeatureCounts();
    const uniqueConfigs7d = new Set<string>();
    const uniqueConfigsTotal = new Set<string>();
    const dailyRequestsToday: number[] = [];
    const peakDailyRequestsAll: number[] = [];
    const lifetimeRequestsAll: number[] = [];
    const downloaderDailyRequestsToday: number[] = [];
    const downloaderPeakDailyRequestsAll: number[] = [];
    const downloaderLifetimeRequestsAll: number[] = [];
    let botSuspectUsers = 0;
    let d1Eligible = 0;
    let d1Retained = 0;
    let d7Eligible = 0;
    let d7Retained = 0;
    let d30Eligible = 0;
    let d30Retained = 0;
    const cohortMap = new Map<
      string,
      {
        week: string;
        users: number;
        d1Eligible: number;
        d1Retained: number;
        d7Eligible: number;
        d7Retained: number;
        d30Eligible: number;
        d30Retained: number;
      }
    >();

    const tallyFeatures = (target: ReturnType<typeof createFeatureCounts>, u: UserRecord) => {
      if (u.dual) target.dual++;
      if (u.annotate) target.annotate++;
      if (u.aiMode === 'always') target.aiAlways++;
      else if (u.aiMode === 'off') target.aiOff++;
      else if (u.aiMode === 'fallback') target.aiFallback++;
      if (u.hasByokAi) target.hasByokAi++;
      if (u.hasOsKey) target.hasOsKey++;
      if (u.hasSubdlKey) target.hasSubdlKey++;
      if (u.proxySubtitles === false) target.proxyOff++;
      if ((u.subFetchCount || 0) > 0) target.usersWithSubFetch++;
      if ((u.translateFetchCount || 0) > 0) {
        target.usersWithTranslate++;
        const trHits = u.translateFetchCount || 0;
        const trCacheHits = u.translateCacheHitCount || 0;
        if (trCacheHits > 0) target.usersWithTranslateCacheHit++;
        if (trHits > trCacheHits) target.usersWithTranslateMiss++;
      }
      if ((u.dualFetchCount || 0) > 0) target.usersWithDual++;
      const subC = u.subFetchCount || 0;
      const trC = u.translateFetchCount || 0;
      const dualC = u.dualFetchCount || 0;
      const totalDl = subC + trC + dualC;
      if (totalDl > 0) {
        target.uniqueDownloaders++;
        if (subC > 0 && trC === 0 && dualC === 0) target.usersSubOnly++;
        if (totalDl >= 2) target.usersMultiDownload++;
      } else if ((u.searchCount || 0) > 0) {
        target.usersSearchOnly++;
      }
    };

    for (const u of this.users.values()) {
      const age = now - u.lastSeen;
      const is24h = age <= DAY_MS;
      const is7d = age <= 7 * DAY_MS;
      if (age <= 5 * 60_000) active5m++;
      if (age <= 60 * 60_000) {
        active1h++;
        countryCounts1h.set(u.country, (countryCounts1h.get(u.country) || 0) + 1);
      }
      if (is24h) {
        active24h++;
        countryCounts24h.set(u.country, (countryCounts24h.get(u.country) || 0) + 1);
        if (u.viaRender) renderUsers24h++;
      }
      if (is7d) active7d++;
      if (u.viaRender) renderUsersTotal++;
      countryCounts.set(u.country, (countryCounts.get(u.country) || 0) + 1);

      tallyFeatures(featuresTotal, u);
      if (u.configHash) uniqueConfigsTotal.add(u.configHash);
      if (is24h) {
        tallyFeatures(features24h, u);
      }
      if (is7d) {
        tallyFeatures(features7d, u);
        if (u.configHash) uniqueConfigs7d.add(u.configHash);
      }

      const isDownloader =
        (u.subFetchCount || 0) + (u.translateFetchCount || 0) + (u.dualFetchCount || 0) > 0;
      if (u.lastDay === todayDay && (u.lastDayRequests || 0) > 0) {
        dailyRequestsToday.push(u.lastDayRequests || 0);
        if (isDownloader) downloaderDailyRequestsToday.push(u.lastDayRequests || 0);
        else if ((u.lastDayRequests || 0) > 500) botSuspectUsers++;
      }
      if ((u.peakDayRequests || 0) > 0) {
        peakDailyRequestsAll.push(u.peakDayRequests || 0);
        if (isDownloader) downloaderPeakDailyRequestsAll.push(u.peakDayRequests || 0);
      }
      lifetimeRequestsAll.push(u.requests);
      if (isDownloader) downloaderLifetimeRequestsAll.push(u.requests);

      const firstDay = Math.floor(u.firstSeen / DAY_MS);
      const maxActiveDay =
        u.activeDays && u.activeDays.length > 0
          ? u.activeDays[u.activeDays.length - 1]
          : Math.floor(u.lastSeen / DAY_MS);
      const ageDays = todayDay - firstDay;
      const spanDays = maxActiveDay - firstDay;
      const week = isoWeekKey(u.firstSeen);
      let cohort = cohortMap.get(week);
      if (!cohort) {
        cohort = {
          week,
          users: 0,
          d1Eligible: 0,
          d1Retained: 0,
          d7Eligible: 0,
          d7Retained: 0,
          d30Eligible: 0,
          d30Retained: 0
        };
        cohortMap.set(week, cohort);
      }
      cohort.users++;
      if (ageDays >= 1) {
        d1Eligible++;
        cohort.d1Eligible++;
        if (spanDays >= 1) {
          d1Retained++;
          cohort.d1Retained++;
        }
      }
      if (ageDays >= 7) {
        d7Eligible++;
        cohort.d7Eligible++;
        if (spanDays >= 7) {
          d7Retained++;
          cohort.d7Retained++;
        }
      }
      if (ageDays >= 30) {
        d30Eligible++;
        cohort.d30Eligible++;
        if (spanDays >= 30) {
          d30Retained++;
          cohort.d30Retained++;
        }
      }
    }

    const ratePct = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : 0;
    const summarizeDownloaders = (f: ReturnType<typeof createFeatureCounts>) => ({
      unique: f.uniqueDownloaders,
      subOnly: f.usersSubOnly,
      multiDownload: f.usersMultiDownload,
      searchOnly: f.usersSearchOnly,
      conversionPercent: ratePct(f.uniqueDownloaders, f.uniqueDownloaders + f.usersSearchOnly)
    });

    return {
      active5m,
      active1h,
      active24h,
      active7d,
      renderUsers24h,
      renderUsersTotal,
      countryCounts,
      countryCounts1h,
      countryCounts24h,
      downloaders: {
        active24h: summarizeDownloaders(features24h),
        active7d: summarizeDownloaders(features7d),
        total: summarizeDownloaders(featuresTotal)
      },
      features: {
        active7d: { ...features7d, uniqueConfigs: uniqueConfigs7d.size },
        total: { ...featuresTotal, uniqueConfigs: uniqueConfigsTotal.size }
      },
      retention: {
        retentionMode: 'rolling_on_or_after' as const,
        d1: { eligible: d1Eligible, retained: d1Retained, ratePercent: ratePct(d1Retained, d1Eligible) },
        d7: { eligible: d7Eligible, retained: d7Retained, ratePercent: ratePct(d7Retained, d7Eligible) },
        d30: { eligible: d30Eligible, retained: d30Retained, ratePercent: ratePct(d30Retained, d30Eligible) },
        weeklyCohorts: Array.from(cohortMap.values())
          .sort((a, b) => a.week.localeCompare(b.week))
          .slice(-MAX_WEEKLY_COHORTS)
      },
      usageQuantiles: {
        activeTodayUsers: dailyRequestsToday.length,
        dailyRequests: summarizeQuantiles(dailyRequestsToday),
        peakDailyRequests: summarizeQuantiles(peakDailyRequestsAll),
        lifetimeRequests: summarizeQuantiles(lifetimeRequestsAll),
        downloaderActiveTodayUsers: downloaderDailyRequestsToday.length,
        downloaderDailyRequests: summarizeQuantiles(downloaderDailyRequestsToday),
        downloaderPeakDailyRequests: summarizeQuantiles(downloaderPeakDailyRequestsAll),
        downloaderLifetimeRequests: summarizeQuantiles(downloaderLifetimeRequestsAll),
        botSuspectUsers
      },
      ratePct
    };
  }

  public prometheusLatencyMetrics(): string {
    const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const latency = this.getLatencyDistributions();
    const product = this.computeUserProductStats(Date.now());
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
      '# HELP rosettasubs_provider_errors_by_reason_total Upstream provider errors grouped by reason.',
      '# TYPE rosettasubs_provider_errors_by_reason_total counter'
    );
    for (const provider of UPSTREAM_PROVIDERS) {
      const reasons = this.providerStats[provider].errorReasons;
      if (!reasons) continue;
      for (const [reason, count] of Object.entries(reasons)) {
        if (typeof count === 'number' && count > 0) {
          lines.push(
            `rosettasubs_provider_errors_by_reason_total{provider="${provider}",reason="${esc(reason)}"} ${count}`
          );
        }
      }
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
    lines.push(
      '# HELP rosettasubs_playback_events_total Subtitle search, playback fetch, and prewarm events.',
      '# TYPE rosettasubs_playback_events_total counter',
      `rosettasubs_playback_events_total{kind="search"} ${this.playback.searches}`,
      `rosettasubs_playback_events_total{kind="sub_fetch"} ${this.playback.subFetches}`,
      `rosettasubs_playback_events_total{kind="translate_user"} ${this.playback.translateUserHits}`,
      `rosettasubs_playback_events_total{kind="translate_cache_hit"} ${this.playback.translateCacheHits}`,
      `rosettasubs_playback_events_total{kind="dual_user"} ${this.playback.dualUserHits}`,
      `rosettasubs_playback_events_total{kind="dual_cache_hit"} ${this.playback.dualCacheHits}`,
      `rosettasubs_playback_events_total{kind="prewarm_translate"} ${this.playback.prewarmTranslateStarted}`,
      `rosettasubs_playback_events_total{kind="prewarm_dual"} ${this.playback.prewarmDualStarted}`,
      `rosettasubs_playback_events_total{kind="transcribe"} ${this.playback.transcribeRequests}`,
      '# HELP rosettasubs_ai_calls_total AI task calls by task and origin.',
      '# TYPE rosettasubs_ai_calls_total counter',
      '# HELP rosettasubs_ai_errors_total AI task errors by task.',
      '# TYPE rosettasubs_ai_errors_total counter',
      '# HELP rosettasubs_ai_error_reasons_total AI task errors classified by failure reason.',
      '# TYPE rosettasubs_ai_error_reasons_total counter',
      '# HELP rosettasubs_ai_tokens_total AI tokens consumed by task and direction.',
      '# TYPE rosettasubs_ai_tokens_total counter'
    );
    for (const task of AI_USAGE_TASKS) {
      const bucket = this.aiUsage[task];
      lines.push(`rosettasubs_ai_calls_total{task="${task}",origin="user"} ${bucket.userCalls}`);
      lines.push(`rosettasubs_ai_calls_total{task="${task}",origin="prewarm"} ${bucket.prewarmCalls}`);
      lines.push(`rosettasubs_ai_errors_total{task="${task}"} ${bucket.errors}`);
      if (bucket.errorReasons) {
        for (const [reason, count] of Object.entries(bucket.errorReasons)) {
          if (count) {
            lines.push(`rosettasubs_ai_error_reasons_total{task="${task}",reason="${esc(reason)}"} ${count}`);
          }
        }
      }
      lines.push(`rosettasubs_ai_tokens_total{task="${task}",direction="input"} ${bucket.inputTokens}`);
      lines.push(`rosettasubs_ai_tokens_total{task="${task}",direction="output"} ${bucket.outputTokens}`);
    }
    lines.push(
      '# HELP rosettasubs_translation_engine_total Translations and cache hits by engine.',
      '# TYPE rosettasubs_translation_engine_total counter',
      '# HELP rosettasubs_translation_origin_total Non-cache translation jobs by origin.',
      '# TYPE rosettasubs_translation_origin_total counter'
    );
    for (const engine of TRANSLATION_ENGINES) {
      lines.push(`rosettasubs_translation_engine_total{engine="${engine}"} ${this.translationStats[engine].count}`);
    }
    for (const origin of ['user', 'prewarm'] as const) {
      lines.push(`rosettasubs_translation_origin_total{origin="${origin}"} ${this.translationByOrigin[origin].count}`);
    }
    lines.push(
      '# HELP rosettasubs_feature_users Active 7d and total unique users with each feature enabled.',
      '# TYPE rosettasubs_feature_users gauge'
    );
    const featureKeys: Array<[string, keyof typeof product.features.active7d]> = [
      ['dual', 'dual'],
      ['annotate', 'annotate'],
      ['ai_fallback', 'aiFallback'],
      ['ai_always', 'aiAlways'],
      ['ai_off', 'aiOff'],
      ['byok_ai', 'hasByokAi'],
      ['byok_os', 'hasOsKey'],
      ['byok_subdl', 'hasSubdlKey'],
      ['proxy_off', 'proxyOff'],
      ['unique_configs', 'uniqueConfigs'],
      ['users_with_sub_fetch', 'usersWithSubFetch'],
      ['users_with_translate', 'usersWithTranslate'],
      ['users_with_translate_cache_hit', 'usersWithTranslateCacheHit'],
      ['users_with_translate_miss', 'usersWithTranslateMiss'],
      ['users_with_dual', 'usersWithDual'],
      ['unique_downloaders', 'uniqueDownloaders'],
      ['users_sub_only', 'usersSubOnly'],
      ['users_multi_download', 'usersMultiDownload'],
      ['users_search_only', 'usersSearchOnly']
    ];
    for (const [label, key] of featureKeys) {
      lines.push(`rosettasubs_feature_users{window="7d",feature="${label}"} ${product.features.active7d[key]}`);
      lines.push(`rosettasubs_feature_users{window="total",feature="${label}"} ${product.features.total[key]}`);
    }
    lines.push(
      '# HELP rosettasubs_unique_downloaders Deduplicated unique users who downloaded at least one subtitle.',
      '# TYPE rosettasubs_unique_downloaders gauge',
      '# HELP rosettasubs_search_only_users Unique users who searched subtitles without downloading one.',
      '# TYPE rosettasubs_search_only_users gauge',
      '# HELP rosettasubs_downloader_conversion_percent Percent of searching users who downloaded at least one subtitle.',
      '# TYPE rosettasubs_downloader_conversion_percent gauge'
    );
    for (const [win, b] of [
      ['24h', product.downloaders.active24h],
      ['7d', product.downloaders.active7d],
      ['total', product.downloaders.total]
    ] as const) {
      lines.push(`rosettasubs_unique_downloaders{window="${win}"} ${b.unique}`);
      lines.push(`rosettasubs_search_only_users{window="${win}"} ${b.searchOnly}`);
      lines.push(`rosettasubs_downloader_conversion_percent{window="${win}"} ${b.conversionPercent}`);
    }
    lines.push(
      '# HELP rosettasubs_retention_rate_percent Rolling on-or-after user retention percentage.',
      '# TYPE rosettasubs_retention_rate_percent gauge',
      '# HELP rosettasubs_retention_users Eligible and retained users by rolling window.',
      '# TYPE rosettasubs_retention_users gauge'
    );
    for (const win of ['d1', 'd7', 'd30'] as const) {
      const bucket = product.retention[win];
      lines.push(`rosettasubs_retention_rate_percent{window="${win}"} ${bucket.ratePercent}`);
      lines.push(`rosettasubs_retention_users{window="${win}",status="eligible"} ${bucket.eligible}`);
      lines.push(`rosettasubs_retention_users{window="${win}",status="retained"} ${bucket.retained}`);
    }
    lines.push(
      '# HELP rosettasubs_active_today_users Unique users active in the current UTC day.',
      '# TYPE rosettasubs_active_today_users gauge',
      `rosettasubs_active_today_users ${product.usageQuantiles.activeTodayUsers}`,
      '# HELP rosettasubs_user_requests_quantile Per-user request quantiles across daily, peak daily, and lifetime scopes.',
      '# TYPE rosettasubs_user_requests_quantile gauge'
    );
    for (const [scope, q] of [
      ['daily', product.usageQuantiles.dailyRequests],
      ['peak_daily', product.usageQuantiles.peakDailyRequests],
      ['lifetime', product.usageQuantiles.lifetimeRequests]
    ] as const) {
      lines.push(`rosettasubs_user_requests_quantile{scope="${scope}",quantile="0.5"} ${q.p50}`);
      lines.push(`rosettasubs_user_requests_quantile{scope="${scope}",quantile="0.9"} ${q.p90}`);
      lines.push(`rosettasubs_user_requests_quantile{scope="${scope}",quantile="0.95"} ${q.p95}`);
      lines.push(`rosettasubs_user_requests_quantile{scope="${scope}",quantile="0.99"} ${q.p99}`);
      lines.push(`rosettasubs_user_requests_quantile{scope="${scope}",quantile="max"} ${q.max}`);
    }
    lines.push(
      '# HELP rosettasubs_bot_suspect_users Active non-downloading clients exceeding 500 requests today.',
      '# TYPE rosettasubs_bot_suspect_users gauge',
      `rosettasubs_bot_suspect_users ${product.usageQuantiles.botSuspectUsers}`,
      '# HELP rosettasubs_downloader_active_today_users Unique downloading users active in the current UTC day.',
      '# TYPE rosettasubs_downloader_active_today_users gauge',
      `rosettasubs_downloader_active_today_users ${product.usageQuantiles.downloaderActiveTodayUsers}`,
      '# HELP rosettasubs_downloader_requests_quantile Per-user request quantiles restricted to subtitle downloaders.',
      '# TYPE rosettasubs_downloader_requests_quantile gauge'
    );
    for (const [scope, q] of [
      ['daily', product.usageQuantiles.downloaderDailyRequests],
      ['peak_daily', product.usageQuantiles.downloaderPeakDailyRequests],
      ['lifetime', product.usageQuantiles.downloaderLifetimeRequests]
    ] as const) {
      lines.push(`rosettasubs_downloader_requests_quantile{scope="${scope}",quantile="0.5"} ${q.p50}`);
      lines.push(`rosettasubs_downloader_requests_quantile{scope="${scope}",quantile="0.9"} ${q.p90}`);
      lines.push(`rosettasubs_downloader_requests_quantile{scope="${scope}",quantile="0.95"} ${q.p95}`);
      lines.push(`rosettasubs_downloader_requests_quantile{scope="${scope}",quantile="0.99"} ${q.p99}`);
      lines.push(`rosettasubs_downloader_requests_quantile{scope="${scope}",quantile="max"} ${q.max}`);
    }
    lines.push(
      '# HELP rosettasubs_language_queries_total Subtitle queries per configured language.',
      '# TYPE rosettasubs_language_queries_total counter',
      '# HELP rosettasubs_language_provider_empty_total Queries with zero provider results per language.',
      '# TYPE rosettasubs_language_provider_empty_total counter',
      '# HELP rosettasubs_language_ai_offered_total Queries where an AI fallback track was offered per language.',
      '# TYPE rosettasubs_language_ai_offered_total counter'
    );
    for (const [lang, stat] of Array.from(this.languageCoverage.entries())
      .sort((a, b) => b[1].queries - a[1].queries)
      .slice(0, 20)) {
      const safeLang = esc(lang);
      lines.push(`rosettasubs_language_queries_total{lang="${safeLang}"} ${stat.queries}`);
      lines.push(`rosettasubs_language_provider_empty_total{lang="${safeLang}"} ${stat.providerEmpty}`);
      lines.push(`rosettasubs_language_ai_offered_total{lang="${safeLang}"} ${stat.aiOffered}`);
    }
    lines.push(
      '# HELP rosettasubs_played_languages_total Served subtitle requests per language or dual pair.',
      '# TYPE rosettasubs_played_languages_total counter'
    );
    for (const [lang, count] of Array.from(this.playedLanguages.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)) {
      lines.push(`rosettasubs_played_languages_total{lang="${esc(lang)}"} ${count}`);
    }
    const pushTopCountries = (windowLabel: '1h' | '24h', counts: Map<string, number>) => {
      const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
      const top = sorted.slice(0, 15);
      const otherCount = sorted.slice(15).reduce((sum, [, c]) => sum + c, 0);
      for (const [country, count] of top) {
        lines.push(
          `rosettasubs_users_by_country{window="${windowLabel}",country="${esc(country)}"} ${count}`
        );
      }
      if (otherCount > 0) {
        lines.push(`rosettasubs_users_by_country{window="${windowLabel}",country="OTHER"} ${otherCount}`);
      }
    };
    const sf = syncFeedback.snapshot();
    lines.push(
      '# HELP rosettasubs_sync_feedback_switches_total Detected subtitle switches (2s-15m window, same videoHash & language).',
      '# TYPE rosettasubs_sync_feedback_switches_total counter',
      `rosettasubs_sync_feedback_switches_total ${sf.switchesDetected}`,
      '# HELP rosettasubs_sync_feedback_contexts Tracked videoHash+language sync-feedback contexts.',
      '# TYPE rosettasubs_sync_feedback_contexts gauge',
      `rosettasubs_sync_feedback_contexts ${sf.trackedContexts}`,
      '# HELP rosettasubs_sync_feedback_active_adjustments Subtitle entries currently adjusted (>=2 distinct users).',
      '# TYPE rosettasubs_sync_feedback_active_adjustments gauge',
      `rosettasubs_sync_feedback_active_adjustments ${sf.activeAdjustments}`
    );
    lines.push(
      '# HELP rosettasubs_subtitle_qa_total Subtitle and translation QA checks by kind and result.',
      '# TYPE rosettasubs_subtitle_qa_total counter',
      '# HELP rosettasubs_subtitle_qa_issues_total Detected subtitle QA issues by kind and issue.',
      '# TYPE rosettasubs_subtitle_qa_issues_total counter'
    );
    for (const kind of ['sub', 'translate'] as const) {
      const qa = this.qualityQa[kind];
      lines.push(`rosettasubs_subtitle_qa_total{kind="${kind}",result="pass"} ${qa.passed}`);
      lines.push(`rosettasubs_subtitle_qa_total{kind="${kind}",result="fail"} ${qa.failed}`);
      for (const [issue, count] of Object.entries(qa.issues)) {
        lines.push(`rosettasubs_subtitle_qa_issues_total{kind="${kind}",issue="${esc(issue)}"} ${count}`);
      }
    }
    lines.push(
      '# HELP rosettasubs_subtitle_qa_rescues_total Subtitle QA hard failures rescued by a subsequent fallback mirror.',
      '# TYPE rosettasubs_subtitle_qa_rescues_total counter',
      `rosettasubs_subtitle_qa_rescues_total ${this.qaRescues.total}`,
      '# HELP rosettasubs_subtitle_qa_rescues_by_provider_total Rescued QA failures grouped by offending upstream provider.',
      '# TYPE rosettasubs_subtitle_qa_rescues_by_provider_total counter'
    );
    for (const [prov, count] of Object.entries(this.qaRescues.byProvider)) {
      lines.push(`rosettasubs_subtitle_qa_rescues_by_provider_total{provider="${esc(prov)}"} ${count}`);
    }
    lines.push(
      '# HELP rosettasubs_subtitle_qa_rescues_by_issue_total Rescued QA failures grouped by issue.',
      '# TYPE rosettasubs_subtitle_qa_rescues_by_issue_total counter'
    );
    for (const [issue, count] of Object.entries(this.qaRescues.byIssue)) {
      lines.push(`rosettasubs_subtitle_qa_rescues_by_issue_total{issue="${esc(issue)}"} ${count}`);
    }
    const translateByLang = this.qualityQa.translate.byLang || {};
    lines.push(
      '# HELP rosettasubs_translate_qa_by_lang_total Translation QA checks by target language and result.',
      '# TYPE rosettasubs_translate_qa_by_lang_total counter',
      '# HELP rosettasubs_translate_qa_issues_by_lang_total Translation QA issues by target language and issue.',
      '# TYPE rosettasubs_translate_qa_issues_by_lang_total counter'
    );
    for (const [lang, lb] of Object.entries(translateByLang)) {
      lines.push(`rosettasubs_translate_qa_by_lang_total{lang="${esc(lang)}",result="pass"} ${lb.passed}`);
      lines.push(`rosettasubs_translate_qa_by_lang_total{lang="${esc(lang)}",result="fail"} ${lb.failed}`);
      for (const [issue, count] of Object.entries(lb.issues)) {
        lines.push(
          `rosettasubs_translate_qa_issues_by_lang_total{lang="${esc(lang)}",issue="${esc(issue)}"} ${count}`
        );
      }
    }
    lines.push(
      '# HELP rosettasubs_subtitle_dead_url_502_skips_total Repeated upstream 502 URLs skipped straight to fallback.',
      '# TYPE rosettasubs_subtitle_dead_url_502_skips_total counter',
      `rosettasubs_subtitle_dead_url_502_skips_total ${this.deadUrl502Skips.total}`,
      '# HELP rosettasubs_subtitle_dead_url_502_skips_by_provider_total Skipped repeated-502 URLs by provider.',
      '# TYPE rosettasubs_subtitle_dead_url_502_skips_by_provider_total counter'
    );
    for (const [prov, count] of Object.entries(this.deadUrl502Skips.byProvider)) {
      lines.push(
        `rosettasubs_subtitle_dead_url_502_skips_by_provider_total{provider="${esc(prov)}"} ${count}`
      );
    }
    lines.push(
      '# HELP rosettasubs_subtitle_downloads_total Subtitle downloads served by source (provider, cache, or archive).',
      '# TYPE rosettasubs_subtitle_downloads_total counter'
    );
    for (const [src, count] of Object.entries(this.subtitleDownloads.bySource)) {
      lines.push(`rosettasubs_subtitle_downloads_total{source="${esc(src)}"} ${count}`);
    }
    lines.push(
      '# HELP rosettasubs_ad_clean_checked_total Subtitles processed by ad/credit cleaner.',
      '# TYPE rosettasubs_ad_clean_checked_total counter',
      `rosettasubs_ad_clean_checked_total ${this.adClean.checked}`,
      '# HELP rosettasubs_ad_clean_cleaned_files_total Subtitles where at least one ad/credit line was removed.',
      '# TYPE rosettasubs_ad_clean_cleaned_files_total counter',
      `rosettasubs_ad_clean_cleaned_files_total ${this.adClean.cleanedFiles}`,
      '# HELP rosettasubs_ad_clean_removed_cues_total Full cues removed by ad/credit cleaner.',
      '# TYPE rosettasubs_ad_clean_removed_cues_total counter',
      `rosettasubs_ad_clean_removed_cues_total ${this.adClean.removedCues}`,
      '# HELP rosettasubs_ad_clean_removed_lines_total Lines removed by ad/credit cleaner.',
      '# TYPE rosettasubs_ad_clean_removed_lines_total counter',
      `rosettasubs_ad_clean_removed_lines_total ${this.adClean.removedLines}`,
      '# HELP rosettasubs_ad_clean_skipped_guard_total Subtitles skipped by the >15% ad-clean safety guard.',
      '# TYPE rosettasubs_ad_clean_skipped_guard_total counter',
      `rosettasubs_ad_clean_skipped_guard_total ${this.adClean.skippedByGuard}`
    );
    const arch = subtitleArchive.stats();
    lines.push(
      '# HELP rosettasubs_subtitle_archive_blobs Unique deduplicated subtitle blobs in local SQLite archive.',
      '# TYPE rosettasubs_subtitle_archive_blobs gauge',
      `rosettasubs_subtitle_archive_blobs ${arch.blobs}`,
      '# HELP rosettasubs_subtitle_archive_entries Indexed subtitle metadata rows in local SQLite archive.',
      '# TYPE rosettasubs_subtitle_archive_entries gauge',
      `rosettasubs_subtitle_archive_entries ${arch.entries}`,
      '# HELP rosettasubs_subtitle_archive_blob_bytes Compressed bytes stored across unique subtitle blobs.',
      '# TYPE rosettasubs_subtitle_archive_blob_bytes gauge',
      `rosettasubs_subtitle_archive_blob_bytes ${arch.totalBlobBytes}`,
      '# HELP rosettasubs_subtitle_archive_disk_skipped_total Archive writes skipped by disk usage guardrail.',
      '# TYPE rosettasubs_subtitle_archive_disk_skipped_total counter',
      `rosettasubs_subtitle_archive_disk_skipped_total ${arch.skippedByDiskGuard}`,
      '# HELP rosettasubs_subtitle_archive_search_hits_total Searches satisfied directly from local SQLite archive without upstream calls.',
      '# TYPE rosettasubs_subtitle_archive_search_hits_total counter',
      `rosettasubs_subtitle_archive_search_hits_total ${this.archiveHits.searchHits}`,
      '# HELP rosettasubs_subtitle_archive_serves_total Subtitle downloads served directly from local sha256 archive blobs.',
      '# TYPE rosettasubs_subtitle_archive_serves_total counter',
      `rosettasubs_subtitle_archive_serves_total ${this.archiveHits.serves}`
    );
    const marketplaceStarClicks =
      (this.starClicksBySource.pre || 0) +
      (this.starClicksBySource.post || 0) +
      (this.starClicksBySource.returning || 0) +
      (this.starClicksBySource.topbar || 0);
    const totalStarClicks = marketplaceStarClicks + (this.starClicksBySource.github || 0);
    lines.push(
      '# HELP rosettasubs_star_clicks_total Total outbound star link clicks across all sources.',
      '# TYPE rosettasubs_star_clicks_total counter',
      `rosettasubs_star_clicks_total ${totalStarClicks}`,
      '# HELP rosettasubs_star_clicks_by_source_total Outbound star link clicks broken down by placement source.',
      '# TYPE rosettasubs_star_clicks_by_source_total counter',
      `rosettasubs_star_clicks_by_source_total{source="pre"} ${this.starClicksBySource.pre || 0}`,
      `rosettasubs_star_clicks_by_source_total{source="post"} ${this.starClicksBySource.post || 0}`,
      `rosettasubs_star_clicks_by_source_total{source="returning"} ${this.starClicksBySource.returning || 0}`,
      `rosettasubs_star_clicks_by_source_total{source="topbar"} ${this.starClicksBySource.topbar || 0}`,
      `rosettasubs_star_clicks_by_source_total{source="github"} ${this.starClicksBySource.github || 0}`,
      '# HELP rosettasubs_star_clicks_unique_users Approximate unique users who clicked any star link.',
      '# TYPE rosettasubs_star_clicks_unique_users gauge',
      `rosettasubs_star_clicks_unique_users ${this.starClickUsers.size}`,
      '# HELP rosettasubs_configure_views_total Configure page views split by fresh vs returning configured URLs.',
      '# TYPE rosettasubs_configure_views_total counter',
      `rosettasubs_configure_views_total{kind="fresh"} ${this.configureViews.fresh}`,
      `rosettasubs_configure_views_total{kind="returning"} ${this.configureViews.returning}`,
      '# HELP rosettasubs_install_clicks_total Install/copy action clicks recorded from /configure.',
      '# TYPE rosettasubs_install_clicks_total counter',
      `rosettasubs_install_clicks_total{method="stremio"} ${this.installClicksByMethod.stremio || 0}`,
      `rosettasubs_install_clicks_total{method="web"} ${this.installClicksByMethod.web || 0}`,
      `rosettasubs_install_clicks_total{method="nuvio"} ${this.installClicksByMethod.nuvio || 0}`,
      `rosettasubs_install_clicks_total{method="copy"} ${this.installClicksByMethod.copy || 0}`
    );
    lines.push(
      '# HELP rosettasubs_users_by_country Unique active users by country code (top 15 plus OTHER rollup).',
      '# TYPE rosettasubs_users_by_country gauge'
    );
    pushTopCountries('1h', product.countryCounts1h);
    pushTopCountries('24h', product.countryCounts24h);
    return `${lines.join('\n')}\n`;
  }

  public snapshot() {
    const now = Date.now();
    const {
      active5m,
      active1h,
      active24h,
      active7d,
      renderUsers24h,
      renderUsersTotal,
      countryCounts,
      countryCounts1h,
      countryCounts24h,
      downloaders,
      features,
      retention,
      usageQuantiles,
      ratePct
    } = this.computeUserProductStats(now);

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
      translationByOrigin: this.translationByOrigin,
      aiUsage: this.aiUsage,
      playback: this.playback,
      downloaders,
      features,
      retention,
      usageQuantiles,
      providers: this.providerStats,
      latencyDistributions: this.getLatencyDistributions(),
      wyzieQuota: getWyzieQuotaSnapshot(),
      syncFeedback: syncFeedback.snapshot(),
      qualityQa: this.qualityQa,
      qaRescues: this.qaRescues,
      deadUrl502Skips: this.deadUrl502Skips,
      subtitleDownloads: this.subtitleDownloads,
      adClean: this.adClean,
      archive: { ...subtitleArchive.stats(), ...this.archiveHits },
      starClicks: {
        total:
          (this.starClicksBySource.pre || 0) +
          (this.starClicksBySource.post || 0) +
          (this.starClicksBySource.returning || 0) +
          (this.starClicksBySource.topbar || 0) +
          (this.starClicksBySource.github || 0),
        marketplaceTotal:
          (this.starClicksBySource.pre || 0) +
          (this.starClicksBySource.post || 0) +
          (this.starClicksBySource.returning || 0) +
          (this.starClicksBySource.topbar || 0),
        uniqueUsers: this.starClickUsers.size,
        bySource: this.starClicksBySource
      },
      configureFunnel: {
        views: {
          fresh: this.configureViews.fresh,
          returning: this.configureViews.returning,
          total: this.configureViews.fresh + this.configureViews.returning
        },
        installClicks: {
          total:
            (this.installClicksByMethod.stremio || 0) +
            (this.installClicksByMethod.web || 0) +
            (this.installClicksByMethod.nuvio || 0) +
            (this.installClicksByMethod.copy || 0),
          byMethod: this.installClicksByMethod
        }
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
      playedLanguages: Array.from(this.playedLanguages.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([lang, count]) => ({ lang, count })),
      languageCoverage: Array.from(this.languageCoverage.entries())
        .sort((a, b) => b[1].queries - a[1].queries)
        .slice(0, 20)
        .map(([lang, stat]) => ({
          lang,
          queries: stat.queries,
          providerEmpty: stat.providerEmpty,
          aiOffered: stat.aiOffered,
          emptyRatePercent: ratePct(stat.providerEmpty, stat.queries)
        })),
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
