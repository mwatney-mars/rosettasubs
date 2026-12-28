import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import {
  RouteCategory,
  SearchLatencyExperimentArm,
  classifyRoute,
  compactRequestPathForLog,
  sanitizeErrorMessageForLog,
  shouldTrustForwardedRealHeaders
} from './metrics';
import { AIProviderName, AddonConfig } from './types';
import { getServerAiConfig } from './config';

export interface AccessLogClient {
  anonId: string;
  country: string;
  continent: string | null;
  region: string | null;
  timezone: string | null;
  cfColo: string | null;
  viaRender: boolean;
  userAgent: string | null;
  acceptLanguage: string | null;
  refererOrigin: string | null;
}

export interface AccessLogRequest {
  method: string;
  route: RouteCategory;
  path: string;
  protocol: string;
  httpVersion: string;
  queryKeys: string[];
  bytesReceived: number;
}

export interface AccessLogResponse {
  status: number;
  durationMs: number;
  bytesSent: number;
  cacheControl: string | null;
}

export interface AccessLogConfig {
  isConfigured: boolean;
  configHash: string;
  languages: string[];
  providers: string[];
  aiMode: AddonConfig['aiMode'];
  aiProvider: AIProviderName;
  dualSubtitles: boolean;
  dualNativeLang: string;
  dualAnnotate: boolean;
  includeHearingImpaired: boolean;
  proxySubtitles: boolean;
  hasByokAi: boolean;
  hasOsKey: boolean;
  hasSubdlKey: boolean;
}

export interface AccessLogMedia {
  type: string;
  imdbId: string;
  season: number | null;
  episode: number | null;
  hasVideoHash: boolean;
  videoSize: number | null;
  hasFilename: boolean;
}

export interface AccessLogSubtitles {
  count: number;
  providerCount: number;
  aiCount: number;
  dualCount: number;
  empty: boolean;
  descriptiveLang: boolean;
  searchExperimentArm: SearchLatencyExperimentArm | null;
  langsReturned: string[];
}

export interface AccessLogSubFetch {
  lang: string | null;
  format: string | null;
  hasFallback: boolean;
  fallbackCount: number;
  imdbId: string | null;
  season: number | null;
  episode: number | null;
  upstreamHost: string | null;
  validToken: boolean;
}

export interface AccessLogTranslation {
  fromLang: string | null;
  toLang: string | null;
  aiProvider: string | null;
  aiModel: string | null;
  hasByokAi: boolean;
  cacheHit: boolean;
  upstreamHost: string | null;
  validToken: boolean;
}

export interface AccessLogDual {
  primaryLang: string | null;
  secondaryLang: string | null;
  hasPrimary: boolean;
  hasSecondary: boolean;
  annotate: boolean;
  aiProvider: string | null;
  hasByokAi: boolean;
  cacheHit: boolean;
  upstreamHost: string | null;
  validToken: boolean;
}

export interface AccessLogTranscribe {
  targetLang: string;
  mimeType: string;
  model: string | null;
  hasByokAi: boolean;
  mediaBytes: number | null;
}

export interface AccessLogQa {
  kind: 'sub' | 'translate';
  ok: boolean;
  issues: string[];
  lang: string | null;
  fromLang?: string | null;
  unchangedRatio?: number | null;
}

export interface AccessLogError {
  code?: string;
  message: string;
}

export interface AccessLogContext {
  config?: AccessLogConfig;
  media?: AccessLogMedia;
  subtitles?: AccessLogSubtitles;
  subFetch?: AccessLogSubFetch;
  translation?: AccessLogTranslation;
  dual?: AccessLogDual;
  transcribe?: AccessLogTranscribe;
  qa?: AccessLogQa;
  starSource?: string;
  error?: AccessLogError;
}

export interface AccessLogRecord extends AccessLogContext {
  ts: string;
  event: 'http.access';
  reqId: string;
  client: AccessLogClient;
  request: AccessLogRequest;
  response: AccessLogResponse;
}

export interface AccessLoggerOptions {
  logDir?: string;
  enabled?: boolean;
  stdout?: boolean;
  retentionDays?: number;
  maxTotalBytes?: number;
  salt?: string;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  maxPendingLines?: number;
  now?: () => number;
}

export interface AccessLoggerStats {
  enabled: boolean;
  writtenRecords: number;
  droppedRecords: number;
  writeErrors: number;
  bufferedRecords: number;
}

const LOG_FILE_RE = /^access-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const PRUNE_BYTES_INTERVAL = 5 * 1024 * 1024;
const DEFAULT_FLUSH_INTERVAL_MS = 1000;
const DEFAULT_MAX_BUFFER_SIZE = 100;
const MAX_UA_LENGTH = 200;
const MAX_ACCEPT_LANG_LENGTH = 100;
const MAX_ERROR_LENGTH = 300;
const ERROR_LOG_THROTTLE_MS = 60_000;

function cleanHeader(value: string | string[] | undefined, maxLen = 128): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function extractRefererOrigin(referer: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

export function extractCfColo(cfRay: string | null): string | null {
  if (!cfRay) return null;
  const dash = cfRay.lastIndexOf('-');
  if (dash < 0 || dash >= cfRay.length - 1) return null;
  const colo = cfRay.slice(dash + 1).trim().toUpperCase();
  return /^[A-Z0-9]{3,5}$/.test(colo) ? colo : null;
}

export function extractUpstreamHost(rawUrl?: string): string | null {
  if (!rawUrl) return null;
  if (rawUrl.startsWith('os://')) return 'os://';
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

export function buildAccessLogConfig(
  config: AddonConfig,
  isConfigured: boolean,
  configHash: string
): AccessLogConfig {
  return {
    isConfigured,
    configHash,
    languages: [...config.languages],
    providers: [...config.providers],
    aiMode: config.aiMode,
    aiProvider: getServerAiConfig().aiProvider,
    dualSubtitles: config.dualSubtitles,
    dualNativeLang: config.dualSubtitlesNativeLang,
    dualAnnotate: false,
    includeHearingImpaired: config.includeHearingImpaired,
    proxySubtitles: config.proxySubtitles,
    hasByokAi: false,
    hasOsKey: Boolean(config.openSubtitlesApiKey),
    hasSubdlKey: Boolean(config.subdlApiKey)
  };
}

export function computeConfigHash(config: AddonConfig, isConfigured: boolean): string {
  if (!isConfigured) return 'default';
  return crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 10);
}

function utcDateKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  const lower = value.trim().toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') return false;
  if (lower === 'true' || lower === '1' || lower === 'yes' || lower === 'on') return true;
  return fallback;
}

function isRenderEdgeEnv(): boolean {
  return Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
}

function extractRawIp(req: Request): string {
  const trustForwarded = shouldTrustForwardedRealHeaders(req);
  const realIp = trustForwarded ? cleanHeader(req.headers['x-real-client-ip'], 100) : null;
  const cfIp = cleanHeader(req.headers['cf-connecting-ip'], 100);
  const xff = cleanHeader(req.headers['x-forwarded-for'], 256)?.split(',')[0]?.trim();
  return realIp || cfIp || xff || req.socket?.remoteAddress || req.ip || 'unknown';
}

export function buildAccessLogRecord(params: {
  req: Request;
  res: Response;
  durationMs: number;
  bytesSent: number;
  bytesReceived: number;
  salt: string;
  now?: number;
  context?: AccessLogContext;
}): AccessLogRecord {
  const { req, res, durationMs, bytesSent, bytesReceived, salt, context } = params;
  const ts = params.now ?? Date.now();
  const rawIp = extractRawIp(req);
  const anonId = crypto.createHmac('sha256', salt).update(rawIp).digest('hex').slice(0, 16);
  const trustForwarded = shouldTrustForwardedRealHeaders(req);

  const country = (
    (trustForwarded ? cleanHeader(req.headers['x-real-client-country'], 16) : null) ||
    cleanHeader(req.headers['cf-ipcountry'], 16) ||
    'LAN'
  ).toUpperCase();
  const continent = (
    (trustForwarded ? cleanHeader(req.headers['x-real-client-continent'], 8) : null) ||
    cleanHeader(req.headers['cf-ipcontinent'], 8)
  )?.toUpperCase() ?? null;
  const region =
    (trustForwarded ? cleanHeader(req.headers['x-real-client-region'], 32) : null) ||
    cleanHeader(req.headers['cf-region-code'], 32) ||
    null;
  const timezone =
    (trustForwarded ? cleanHeader(req.headers['x-real-client-timezone'], 64) : null) ||
    cleanHeader(req.headers['cf-timezone'], 64) ||
    null;
  const cfColo =
    (trustForwarded ? cleanHeader(req.headers['x-real-client-cf-colo'], 8)?.toUpperCase() : null) ||
    extractCfColo(cleanHeader(req.headers['cf-ray'], 64));

  const referer = cleanHeader(req.headers.referer, 512);
  const viaRender = req.query.via === 'render' || Boolean(referer?.includes('onrender.com'));
  const userAgent = cleanHeader(req.headers['user-agent'], MAX_UA_LENGTH);
  const acceptLanguage = cleanHeader(req.headers['accept-language'], MAX_ACCEPT_LANG_LENGTH);
  const cacheControlHeader = res.getHeader('cache-control');
  const cacheControl =
    typeof cacheControlHeader === 'string'
      ? cacheControlHeader
      : Array.isArray(cacheControlHeader)
        ? cacheControlHeader.join(', ')
        : null;

  const queryKeys = Object.keys(req.query || {}).slice(0, 20);
  const route = classifyRoute(req.path);
  const compactPath = compactRequestPathForLog(req.originalUrl || req.path);
  const safePath = compactPath.length > 240 ? `${compactPath.slice(0, 240)}...` : compactPath;

  const sanitizedError = context?.error
    ? {
        ...(context.error.code ? { code: context.error.code } : {}),
        message: sanitizeErrorMessageForLog(context.error.message).slice(0, MAX_ERROR_LENGTH)
      }
    : undefined;

  const record: AccessLogRecord = {
    ts: new Date(ts).toISOString(),
    event: 'http.access',
    reqId: crypto.randomBytes(6).toString('hex'),
    client: {
      anonId,
      country,
      continent,
      region,
      timezone,
      cfColo,
      viaRender,
      userAgent,
      acceptLanguage,
      refererOrigin: extractRefererOrigin(referer)
    },
    request: {
      method: req.method,
      route,
      path: safePath,
      protocol: req.protocol || 'http',
      httpVersion: req.httpVersion || '1.1',
      queryKeys,
      bytesReceived: Math.max(0, bytesReceived)
    },
    response: {
      status: res.statusCode,
      durationMs: Math.max(0, Math.round(durationMs)),
      bytesSent: Math.max(0, bytesSent),
      cacheControl
    }
  };

  if (context?.config) record.config = context.config;
  if (context?.media) record.media = context.media;
  if (context?.subtitles) record.subtitles = context.subtitles;
  if (context?.subFetch) record.subFetch = context.subFetch;
  if (context?.translation) record.translation = context.translation;
  if (context?.dual) record.dual = context.dual;
  if (context?.transcribe) record.transcribe = context.transcribe;
  if (context?.qa) record.qa = context.qa;
  if (context?.starSource) record.starSource = context.starSource;
  if (sanitizedError) record.error = sanitizedError;

  return record;
}

export class AccessLogger {
  private readonly logDir: string;
  private readonly enabled: boolean;
  private readonly stdout: boolean;
  private readonly retentionDays: number;
  private readonly maxTotalBytes: number;
  private readonly maxBufferSize: number;
  private readonly maxPendingLines: number;
  private readonly now: () => number;
  private readonly explicitSalt?: string;
  private ephemeralSalt: { dateKey: string; value: string } | null = null;
  private buffer: Array<{ dateKey: string; line: string; bytes: number }> = [];
  private flushPromise: Promise<void> = Promise.resolve();
  private flushTimer: NodeJS.Timeout | null = null;
  private lastPrunedDateKey: string | null = null;
  private bytesWrittenSincePrune = 0;
  private dirEnsured = false;
  private writtenRecords = 0;
  private droppedRecords = 0;
  private writeErrors = 0;
  private lastErrorLogAt = 0;

  constructor(options?: AccessLoggerOptions) {
    this.logDir = options?.logDir || process.env.ACCESS_LOG_DIR || '/data/logs';
    const defaultEnabled =
      !isRenderEdgeEnv() &&
      process.env.NODE_ENV !== 'test' &&
      parseBooleanEnv(process.env.ACCESS_LOG_ENABLED, true);
    this.enabled = options?.enabled ?? defaultEnabled;
    this.stdout = options?.stdout ?? parseBooleanEnv(process.env.ACCESS_LOG_STDOUT, false);

    const envRetention = Number(process.env.ACCESS_LOG_RETENTION_DAYS);
    const resolvedRetention =
      options?.retentionDays ??
      (Number.isFinite(envRetention) && envRetention >= 0
        ? Math.floor(envRetention)
        : DEFAULT_RETENTION_DAYS);
    this.retentionDays = Math.max(0, resolvedRetention);

    const envMaxBytes = Number(process.env.ACCESS_LOG_MAX_BYTES);
    const resolvedMaxBytes =
      options?.maxTotalBytes ??
      (Number.isFinite(envMaxBytes) && envMaxBytes >= 0
        ? Math.floor(envMaxBytes)
        : DEFAULT_MAX_TOTAL_BYTES);
    this.maxTotalBytes = Math.max(0, resolvedMaxBytes);

    this.maxBufferSize = options?.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE;
    this.maxPendingLines = options?.maxPendingLines ?? Math.max(this.maxBufferSize * 20, 5000);
    this.now = options?.now ?? (() => Date.now());
    this.explicitSalt = options?.salt ?? (process.env.ACCESS_LOG_SALT?.trim() || undefined);

    if (this.enabled) {
      const intervalMs = options?.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
      if (intervalMs > 0) {
        this.flushTimer = setInterval(() => {
          void this.flush();
        }, intervalMs);
        this.flushTimer.unref();
      }
    }
  }

  private resolveSalt(dateKey: string): string {
    if (this.explicitSalt) {
      return this.explicitSalt;
    }
    if (!this.ephemeralSalt || this.ephemeralSalt.dateKey !== dateKey) {
      this.ephemeralSalt = {
        dateKey,
        value: crypto.randomBytes(32).toString('hex')
      };
    }
    return this.ephemeralSalt.value;
  }

  private reportWriteError(err: unknown): void {
    this.writeErrors++;
    if (process.env.NODE_ENV === 'test') return;
    const now = this.now();
    if (now - this.lastErrorLogAt < ERROR_LOG_THROTTLE_MS) return;
    this.lastErrorLogAt = now;
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[ACCESS-LOG-ERR] ${sanitizeErrorMessageForLog(msg)}`);
  }

  private ensureDir(): void {
    if (this.dirEnsured) return;
    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }
    this.dirEnsured = true;
  }

  private async ensureDirAsync(): Promise<void> {
    if (this.dirEnsured) return;
    await fs.promises.mkdir(this.logDir, { recursive: true });
    this.dirEnsured = true;
  }

  private filePathForDate(dateKey: string): string {
    return path.join(this.logDir, `access-${dateKey}.jsonl`);
  }

  private groupByDate(
    entries: Array<{ dateKey: string; line: string; bytes: number }>
  ): Map<string, { payload: string; count: number; bytes: number }> {
    const grouped = new Map<string, { payload: string; count: number; bytes: number }>();
    for (const entry of entries) {
      const existing = grouped.get(entry.dateKey);
      if (existing) {
        existing.payload += entry.line;
        existing.count++;
        existing.bytes += entry.bytes;
      } else {
        grouped.set(entry.dateKey, {
          payload: entry.line,
          count: 1,
          bytes: entry.bytes
        });
      }
    }
    return grouped;
  }

  private listLogFilesSync(): Array<{ file: string; fullPath: string; dateMs: number; size: number }> {
    try {
      const files = fs.readdirSync(this.logDir);
      const entries: Array<{ file: string; fullPath: string; dateMs: number; size: number }> = [];
      for (const file of files) {
        const match = LOG_FILE_RE.exec(file);
        if (!match) continue;
        const dateMs = Date.parse(`${match[1]}T00:00:00.000Z`);
        if (!Number.isFinite(dateMs)) continue;
        const fullPath = path.join(this.logDir, file);
        const size = fs.statSync(fullPath).size;
        entries.push({ file, fullPath, dateMs, size });
      }
      entries.sort((a, b) => a.dateMs - b.dateMs);
      return entries;
    } catch {
      return [];
    }
  }

  private async listLogFilesAsync(): Promise<
    Array<{ file: string; fullPath: string; dateMs: number; size: number }> | null
  > {
    try {
      const files = await fs.promises.readdir(this.logDir);
      const entries: Array<{ file: string; fullPath: string; dateMs: number; size: number }> = [];
      for (const file of files) {
        const match = LOG_FILE_RE.exec(file);
        if (!match) continue;
        const dateMs = Date.parse(`${match[1]}T00:00:00.000Z`);
        if (!Number.isFinite(dateMs)) continue;
        const fullPath = path.join(this.logDir, file);
        try {
          const st = await fs.promises.stat(fullPath);
          entries.push({ file, fullPath, dateMs, size: st.size });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            this.reportWriteError(err);
            return null;
          }
        }
      }
      entries.sort((a, b) => a.dateMs - b.dateMs);
      return entries;
    } catch (err) {
      this.reportWriteError(err);
      return null;
    }
  }

  private shouldCheckLimits(todayKey: string, incomingBytes: number): {
    shouldCheckRetention: boolean;
    shouldCheckBytes: boolean;
  } {
    const shouldCheckRetention = this.retentionDays > 0 && this.lastPrunedDateKey !== todayKey;
    const shouldCheckBytes =
      this.maxTotalBytes > 0 &&
      (this.lastPrunedDateKey !== todayKey ||
        this.bytesWrittenSincePrune + incomingBytes >= PRUNE_BYTES_INTERVAL ||
        incomingBytes >= this.maxTotalBytes);
    return { shouldCheckRetention, shouldCheckBytes };
  }

  private async enforceLimitsAsync(todayKey: string, incomingBytes: number): Promise<boolean> {
    const { shouldCheckRetention, shouldCheckBytes } = this.shouldCheckLimits(
      todayKey,
      incomingBytes
    );
    if (!shouldCheckRetention && !shouldCheckBytes) {
      return true;
    }

    const listed = await this.listLogFilesAsync();
    if (listed === null) {
      return false;
    }
    let entries = listed;
    if (shouldCheckRetention) {
      const cutoffMs = Date.parse(`${todayKey}T00:00:00.000Z`) - this.retentionDays * DAY_MS;
      const kept: typeof entries = [];
      let allExpiredDeleted = true;
      for (const entry of entries) {
        if (entry.dateMs < cutoffMs) {
          try {
            await fs.promises.unlink(entry.fullPath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              allExpiredDeleted = false;
              this.reportWriteError(err);
              kept.push(entry);
            }
          }
        } else {
          kept.push(entry);
        }
      }
      if (allExpiredDeleted) {
        this.lastPrunedDateKey = todayKey;
      }
      entries = kept;
    }

    if (this.maxTotalBytes > 0) {
      let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      const todayMs = Date.parse(`${todayKey}T00:00:00.000Z`);
      for (const entry of entries) {
        if (totalBytes + incomingBytes <= this.maxTotalBytes) break;
        if (entry.dateMs >= todayMs) continue;
        try {
          await fs.promises.unlink(entry.fullPath);
          totalBytes -= entry.size;
        } catch (err) {
          this.reportWriteError(err);
        }
      }
      this.bytesWrittenSincePrune = 0;
      if (totalBytes + incomingBytes > this.maxTotalBytes) {
        return false;
      }
    }

    return true;
  }

  private enforceLimitsSync(todayKey: string, incomingBytes: number): boolean {
    const { shouldCheckRetention, shouldCheckBytes } = this.shouldCheckLimits(
      todayKey,
      incomingBytes
    );
    if (!shouldCheckRetention && !shouldCheckBytes) {
      return true;
    }

    let entries = this.listLogFilesSync();
    if (shouldCheckRetention) {
      this.lastPrunedDateKey = todayKey;
      const cutoffMs = Date.parse(`${todayKey}T00:00:00.000Z`) - this.retentionDays * DAY_MS;
      const kept: typeof entries = [];
      for (const entry of entries) {
        if (entry.dateMs < cutoffMs) {
          try {
            fs.unlinkSync(entry.fullPath);
          } catch (err) {
            this.reportWriteError(err);
            kept.push(entry);
          }
        } else {
          kept.push(entry);
        }
      }
      entries = kept;
    }

    if (this.maxTotalBytes > 0) {
      let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      const todayMs = Date.parse(`${todayKey}T00:00:00.000Z`);
      for (const entry of entries) {
        if (totalBytes + incomingBytes <= this.maxTotalBytes) break;
        if (entry.dateMs >= todayMs) continue;
        try {
          fs.unlinkSync(entry.fullPath);
          totalBytes -= entry.size;
        } catch (err) {
          this.reportWriteError(err);
        }
      }
      this.bytesWrittenSincePrune = 0;
      if (totalBytes + incomingBytes > this.maxTotalBytes) {
        return false;
      }
    }

    return true;
  }

  public record(params: {
    req: Request;
    res: Response;
    durationMs: number;
    bytesSent: number;
    bytesReceived: number;
    context?: AccessLogContext;
  }): AccessLogRecord | null {
    if (!this.enabled && !this.stdout) return null;
    const ts = this.now();
    const dateKey = utcDateKey(ts);
    const record = buildAccessLogRecord({
      ...params,
      salt: this.resolveSalt(dateKey),
      now: ts
    });
    const line = `${JSON.stringify(record)}\n`;
    if (this.stdout) {
      process.stdout.write(line);
    }
    if (this.enabled) {
      if (this.buffer.length >= this.maxPendingLines) {
        this.droppedRecords++;
        return record;
      }
      this.buffer.push({ dateKey, line, bytes: Buffer.byteLength(line, 'utf8') });
      if (this.buffer.length >= this.maxBufferSize) {
        void this.flush();
      }
    }
    return record;
  }

  public flush(): Promise<void> {
    if (!this.enabled || this.buffer.length === 0) {
      return this.flushPromise;
    }
    const batch = this.buffer.splice(0, this.buffer.length);
    const grouped = this.groupByDate(batch);
    const todayKey = utcDateKey(this.now());

    this.flushPromise = this.flushPromise
      .then(async () => {
        try {
          await this.ensureDirAsync();
          for (const [dateKey, group] of grouped.entries()) {
            if (!(await this.enforceLimitsAsync(todayKey, group.bytes))) {
              this.droppedRecords += group.count;
              continue;
            }
            await fs.promises.appendFile(this.filePathForDate(dateKey), group.payload, 'utf8');
            this.writtenRecords += group.count;
            this.bytesWrittenSincePrune += group.bytes;
          }
        } catch (err) {
          this.droppedRecords += batch.length;
          this.reportWriteError(err);
        }
      })
      .catch(() => {});

    return this.flushPromise;
  }

  public flushSync(): void {
    if (!this.enabled || this.buffer.length === 0) return;
    const batch = this.buffer.splice(0, this.buffer.length);
    const grouped = this.groupByDate(batch);
    const todayKey = utcDateKey(this.now());
    try {
      this.ensureDir();
      for (const [dateKey, group] of grouped.entries()) {
        if (!this.enforceLimitsSync(todayKey, group.bytes)) {
          this.droppedRecords += group.count;
          continue;
        }
        fs.appendFileSync(this.filePathForDate(dateKey), group.payload, 'utf8');
        this.writtenRecords += group.count;
        this.bytesWrittenSincePrune += group.bytes;
      }
    } catch (err) {
      this.droppedRecords += batch.length;
      this.reportWriteError(err);
    }
  }

  public stats(): AccessLoggerStats {
    return {
      enabled: this.enabled,
      writtenRecords: this.writtenRecords,
      droppedRecords: this.droppedRecords,
      writeErrors: this.writeErrors,
      bufferedRecords: this.buffer.length
    };
  }

  public prometheusMetrics(): string {
    const s = this.stats();
    return [
      '# HELP rosettasubs_access_log_written_total Structured JSONL access log records persisted to disk.',
      '# TYPE rosettasubs_access_log_written_total counter',
      `rosettasubs_access_log_written_total ${s.writtenRecords}`,
      '# HELP rosettasubs_access_log_dropped_total Structured JSONL access log records dropped due to backpressure, disk cap, or write error.',
      '# TYPE rosettasubs_access_log_dropped_total counter',
      `rosettasubs_access_log_dropped_total ${s.droppedRecords}`,
      '# HELP rosettasubs_access_log_write_errors_total Structured JSONL access log write or retention errors.',
      '# TYPE rosettasubs_access_log_write_errors_total counter',
      `rosettasubs_access_log_write_errors_total ${s.writeErrors}`,
      ''
    ].join('\n');
  }

  public dispose(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }
}

export const accessLogger = new AccessLogger();
