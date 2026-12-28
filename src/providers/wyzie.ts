import { RawSubtitleResult, SubtitleQuery } from '../types';
import { parseSubtitleLanguage, toIso639_1, toIso639_2 } from '../languages';
import { SEARCH_COLD_TTL_MS, searchCache } from '../cache';
import { classifyProviderErrorReason, metrics } from '../metrics';
import { scoreReleaseMatch } from './releaseScorer';

interface WyzieSubItem {
  id?: string;
  url?: string;
  format?: string;
  encoding?: string;
  isHearingImpaired?: boolean;
  language?: string;
  media?: string;
  release?: string;
  releases?: string[];
  fileName?: string;
  origin?: string;
  source?: string;
  downloadCount?: number;
  ai?: boolean;
  machine?: boolean;
  quality?: { score?: number };
}

interface StremioOsV3Item {
  id?: string;
  url?: string;
  SubEncoding?: string;
  lang?: string;
  m?: string;
  movieReleaseName?: string;
  subtitleFileName?: string;
  releaseFormat?: string;
}

interface WyzieUsageResponse {
  key_type?: string;
  balance?: number | null;
  daily_limit?: number | null;
  daily_used?: number | null;
  held?: boolean;
  days?: Array<{ date?: string; requests?: number }>;
}

interface WyzieKeyState {
  key: string;
  slot: number;
  maskedKey: string;
  balance: number | null;
  dailyUsed: number;
  dailyUsedDateUtc: string;
  plan: string | null;
  billedRequestsSession: number;
  downloadsSession: number;
  held: boolean;
  depleted: boolean;
  cooldownUntil: number;
  lastError?: string;
  lastUpdatedAt?: string;
  clientPrefix?: string;
}

export interface WyzieQuotaKeySnapshot {
  slot: number;
  maskedKey: string;
  active: boolean;
  balance: number | null;
  dailyUsed: number;
  plan: string | null;
  billedRequestsSession: number;
  downloadsSession: number;
  held: boolean;
  depleted: boolean;
  cooldownSecondsRemaining: number;
  lastError?: string;
  lastUpdatedAt?: string;
}

export type WyzieQuotaStatus =
  | 'unconfigured'
  | 'ok'
  | 'low'
  | 'critical'
  | 'depleted'
  | 'held'
  | 'cooldown';

export interface WyzieQuotaSnapshot {
  configured: boolean;
  status: WyzieQuotaStatus;
  activeSlot: number | null;
  totalBalance: number | null;
  totalDailyUsed: number;
  billedRequestsSession: number;
  downloadsSession: number;
  anyHeld: boolean;
  allDepleted: boolean;
  lastUsageSyncAt: string | null;
  keys: WyzieQuotaKeySnapshot[];
}

const WYZIE_BASE_URL = (process.env.WYZIE_API_URL || 'https://sub.wyzie.io').replace(/\/+$/, '');
const STREMIO_OSV3_BASE =
  process.env.STREMIO_OSV3_URL || 'https://opensubtitles-v3.strem.io';
const WYZIE_EMPTY_CACHE_TTL_MS = 30 * 60 * 1000;
const WYZIE_DEPLETED_RECHECK_MS = 5 * 60 * 1000;
const WYZIE_USAGE_SYNC_DEBOUNCE_MS = 60 * 1000;
const WYZIE_SEARCH_TIMEOUT_MS = 2500;
const OSV3_SEARCH_TIMEOUT_MS = 1200;
const OSV3_HASH_DELTA_TIMEOUT_MS = 600;
const OSV3_RATE_LIMIT_DEFAULT_MS = 60 * 1000;
const OSV3_RATE_LIMIT_MAX_MS = 10 * 60 * 1000;
const WYZIE_SOFT_RACE_GRACE_MS = 200;
const MAX_WYZIE_ITEMS_PER_LANG = 15;
const MAX_OSV3_ITEMS_PER_LANG = 20;

const inFlightOsv3 = new Map<string, Promise<StremioOsV3Item[]>>();
const inFlightWyzie = new Map<string, Promise<WyzieSubItem[]>>();

let osv3RateLimitedUntil = 0;

export function isOsv3RateLimited(): boolean {
  return Date.now() < osv3RateLimitedUntil;
}

export function resetOsv3RateLimitForTests(): void {
  osv3RateLimitedUntil = 0;
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return OSV3_RATE_LIMIT_DEFAULT_MS;
  const secs = Number(headerVal.trim());
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(secs * 1000, OSV3_RATE_LIMIT_MAX_MS);
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) {
    return Math.min(dateMs - Date.now(), OSV3_RATE_LIMIT_MAX_MS);
  }
  return OSV3_RATE_LIMIT_DEFAULT_MS;
}

let keyStates: WyzieKeyState[] = [];
let configuredKeysSignature = '';
let lastUsageSyncAt: string | null = null;
let lastUsageSyncAttemptMs = 0;
let inFlightUsageSync: Promise<WyzieQuotaSnapshot> | null = null;

function maskWyzieKey(key: string): string {
  if (key.length > 14) {
    return `${key.slice(0, 10)}…${key.slice(-4)}`;
  }
  return '<redacted>';
}

function parseConfiguredWyzieKeys(): string[] {
  const raw = process.env.WYZIE_API_KEYS || process.env.WYZIE_API_KEY || '';
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      keys.push(trimmed);
    }
  }
  return keys;
}

function ensureKeyStates(): WyzieKeyState[] {
  const keys = parseConfiguredWyzieKeys();
  const sig = keys.join(',');
  if (sig === configuredKeysSignature) {
    return keyStates;
  }

  const existingByKey = new Map(keyStates.map((s) => [s.key, s]));
  keyStates = keys.map((key, idx) => {
    const prev = existingByKey.get(key);
    if (prev) {
      prev.slot = idx + 1;
      return prev;
    }
    return {
      key,
      slot: idx + 1,
      maskedKey: maskWyzieKey(key),
      balance: null,
      dailyUsed: 0,
      dailyUsedDateUtc: new Date().toISOString().slice(0, 10),
      plan: null,
      billedRequestsSession: 0,
      downloadsSession: 0,
      held: false,
      depleted: false,
      cooldownUntil: 0
    };
  });
  configuredKeysSignature = sig;
  return keyStates;
}

function selectActiveWyzieKey(excludedKeys?: Set<string>): WyzieKeyState | undefined {
  const states = ensureKeyStates();
  const now = Date.now();
  return states.find(
    (s) =>
      !s.held &&
      !s.depleted &&
      now >= s.cooldownUntil &&
      (!excludedKeys || !excludedKeys.has(s.key))
  );
}

function extractWyzieClientPrefix(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  return rawUrl.match(/\/c\/([a-z0-9_-]+)\/id\//i)?.[1];
}

function findKeyStateForUrl(rawUrl: string): WyzieKeyState | undefined {
  const states = ensureKeyStates();
  const prefix = extractWyzieClientPrefix(rawUrl);
  if (prefix) {
    const matched = states.find((s) => s.clientPrefix === prefix);
    if (matched) return matched;
  }
  return selectActiveWyzieKey() || states[0];
}

export function resetWyzieStateForTests(): void {
  keyStates = [];
  configuredKeysSignature = '';
  lastUsageSyncAt = null;
  lastUsageSyncAttemptMs = 0;
  inFlightUsageSync = null;
  inFlightWyzie.clear();
  inFlightOsv3.clear();
}

export function hasActiveWyzieKey(): boolean {
  return Boolean(selectActiveWyzieKey());
}

export function isWyzieHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'wyzie.io' || h.endsWith('.wyzie.io') || h === 'wyzie.ru' || h.endsWith('.wyzie.ru');
}

export function isWyzieUrlDepleted(rawUrl: string): boolean {
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!isWyzieHostname(host)) {
    return false;
  }
  const states = ensureKeyStates();
  if (states.length === 0) return false;
  const prefix = extractWyzieClientPrefix(rawUrl);
  if (prefix) {
    const matched = states.find((s) => s.clientPrefix === prefix);
    if (matched) {
      return matched.depleted || matched.held;
    }
  }
  return states.every((s) => s.depleted || s.held);
}

function ensureUtcDayCurrent(state: WyzieKeyState, todayUtc = new Date().toISOString().slice(0, 10)): string {
  if (state.dailyUsedDateUtc !== todayUtc) {
    state.dailyUsed = 0;
    state.dailyUsedDateUtc = todayUtc;
  }
  return todayUtc;
}

export function recordWyzieResponseHeaders(
  headers?: Headers | null,
  keyUsed?: string,
  isDownload = false,
  defaultCost = 0
): void {
  const states = ensureKeyStates();
  if (states.length === 0) return;

  const target =
    (keyUsed ? states.find((s) => s.key === keyUsed) : undefined) ||
    selectActiveWyzieKey() ||
    states[0];
  if (!target) return;

  ensureUtcDayCurrent(target);

  const rawBalance = headers?.get?.('x-wyzie-balance');
  const rawCost = headers?.get?.('x-wyzie-cost');
  const rawPlan = headers?.get?.('x-wyzie-plan');

  let cost = defaultCost;
  if (rawCost !== null && rawCost !== undefined && rawCost.trim() !== '') {
    const parsedCost = Number(rawCost);
    if (Number.isFinite(parsedCost) && parsedCost >= 0) {
      cost = parsedCost;
    }
  }
  if (cost > 0) {
    target.billedRequestsSession += cost;
    target.dailyUsed += cost;
    if (isDownload) {
      target.downloadsSession += 1;
    }
  }

  if (rawPlan && rawPlan.trim()) {
    target.plan = rawPlan.trim();
  }

  if (rawBalance !== null && rawBalance !== undefined && rawBalance.trim() !== '') {
    const parsedBalance = Number(rawBalance);
    if (Number.isFinite(parsedBalance)) {
      target.balance = Math.max(0, parsedBalance);
      if (target.balance <= 0) {
        target.depleted = true;
        target.cooldownUntil = Date.now() + WYZIE_DEPLETED_RECHECK_MS;
        target.lastError = 'Balance reached 0';
      } else {
        target.depleted = false;
      }
    }
  }

  target.lastUpdatedAt = new Date().toISOString();
}

function markWyzieKeyHttpError(key: string, status: number, retryAfterHeader?: string | null): void {
  const states = ensureKeyStates();
  const target = states.find((s) => s.key === key);
  if (!target) return;

  const now = Date.now();
  if (status === 402) {
    target.balance = 0;
    target.depleted = true;
    target.cooldownUntil = now + WYZIE_DEPLETED_RECHECK_MS;
    target.lastError = 'HTTP 402 (balance depleted)';
  } else if (status === 403) {
    target.held = true;
    target.cooldownUntil = now + 10 * 60 * 1000;
    target.lastError = 'HTTP 403 (key on hold)';
  } else if (status === 401) {
    target.held = true;
    target.cooldownUntil = now + 6 * 3600 * 1000;
    target.lastError = 'HTTP 401 (unauthorized)';
  } else if (status === 429) {
    const retrySec = Number(retryAfterHeader || 0);
    const delayMs =
      Number.isFinite(retrySec) && retrySec > 0
        ? Math.min(retrySec * 1000, 15 * 60 * 1000)
        : 30 * 1000;
    target.cooldownUntil = now + delayMs;
    target.lastError = 'HTTP 429 (rate limited)';
  }
  target.lastUpdatedAt = new Date(now).toISOString();
}

function triggerDebouncedUsageSync(): void {
  if (process.env.NODE_ENV === 'test') return;
  const now = Date.now();
  if (now - lastUsageSyncAttemptMs < WYZIE_USAGE_SYNC_DEBOUNCE_MS) return;
  void syncAllWyzieKeysUsage();
}

export function markWyzieDownloadHttpError(
  rawUrl: string,
  status: number,
  headers?: Headers | null
): void {
  const target = findKeyStateForUrl(rawUrl);
  if (headers) {
    recordWyzieResponseHeaders(headers, target?.key, false, 0);
  }
  if (target && (status === 401 || status === 402 || status === 403 || status === 429)) {
    markWyzieKeyHttpError(target.key, status, headers?.get?.('retry-after'));
    triggerDebouncedUsageSync();
  }
}

export function getWyzieQuotaSnapshot(): WyzieQuotaSnapshot {
  const states = ensureKeyStates();
  if (states.length === 0) {
    return {
      configured: false,
      status: 'unconfigured',
      activeSlot: null,
      totalBalance: null,
      totalDailyUsed: 0,
      billedRequestsSession: 0,
      downloadsSession: 0,
      anyHeld: false,
      allDepleted: false,
      lastUsageSyncAt,
      keys: []
    };
  }

  const now = Date.now();
  const active = selectActiveWyzieKey();
  const anyHeld = states.some((s) => s.held);
  const allDepleted = states.every((s) => s.depleted);

  let knownBalanceCount = 0;
  let totalBalanceSum = 0;
  let totalDailyUsed = 0;
  let billedRequestsSession = 0;
  let downloadsSession = 0;

  const todayUtc = new Date().toISOString().slice(0, 10);
  const keys: WyzieQuotaKeySnapshot[] = states.map((s) => {
    ensureUtcDayCurrent(s, todayUtc);
    if (typeof s.balance === 'number') {
      knownBalanceCount++;
      totalBalanceSum += s.balance;
    }
    totalDailyUsed += s.dailyUsed;
    billedRequestsSession += s.billedRequestsSession;
    downloadsSession += s.downloadsSession;
    const cooldownSecondsRemaining =
      s.cooldownUntil > now ? Math.ceil((s.cooldownUntil - now) / 1000) : 0;
    return {
      slot: s.slot,
      maskedKey: s.maskedKey,
      active: Boolean(active && active.slot === s.slot),
      balance: s.balance,
      dailyUsed: s.dailyUsed,
      plan: s.plan,
      billedRequestsSession: s.billedRequestsSession,
      downloadsSession: s.downloadsSession,
      held: s.held,
      depleted: s.depleted,
      cooldownSecondsRemaining,
      lastError: s.lastError,
      lastUpdatedAt: s.lastUpdatedAt
    };
  });

  const totalBalance = knownBalanceCount > 0 ? totalBalanceSum : null;
  let status: WyzieQuotaStatus = 'ok';
  if (anyHeld && !active) {
    status = 'held';
  } else if (allDepleted) {
    status = 'depleted';
  } else if (!active) {
    status = 'cooldown';
  } else if (totalBalance !== null && totalBalance < 50_000) {
    status = 'critical';
  } else if (totalBalance !== null && totalBalance < 250_000) {
    status = 'low';
  }

  return {
    configured: true,
    status,
    activeSlot: active ? active.slot : null,
    totalBalance,
    totalDailyUsed,
    billedRequestsSession,
    downloadsSession,
    anyHeld,
    allDepleted,
    lastUsageSyncAt,
    keys
  };
}

export async function syncAllWyzieKeysUsage(timeoutMs = 5000): Promise<WyzieQuotaSnapshot> {
  const states = ensureKeyStates();
  if (states.length === 0) {
    return getWyzieQuotaSnapshot();
  }
  if (inFlightUsageSync) {
    return inFlightUsageSync;
  }

  lastUsageSyncAttemptMs = Date.now();
  inFlightUsageSync = (async (): Promise<WyzieQuotaSnapshot> => {
    await Promise.allSettled(
      states.map(async (state) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(
            `${WYZIE_BASE_URL}/usage?key=${encodeURIComponent(state.key)}&days=7`,
            {
              headers: {
                Accept: 'application/json',
                'User-Agent': 'RosettaSubs/1.0'
              },
              signal: controller.signal
            }
          );
          if (res.ok) {
            const data = (await res.json()) as WyzieUsageResponse;
            if (typeof data.key_type === 'string' && data.key_type.trim()) {
              state.plan = data.key_type === 'paid' ? 'pro' : data.key_type.trim();
            }
            if (typeof data.balance === 'number' && Number.isFinite(data.balance)) {
              state.balance = Math.max(0, data.balance);
            }
            const todayUtc = ensureUtcDayCurrent(state);
            const todayBucket = Array.isArray(data.days)
              ? data.days.find((d) => d.date === todayUtc)
              : undefined;
            const settledDaily =
              typeof data.daily_used === 'number' && Number.isFinite(data.daily_used)
                ? Math.max(0, data.daily_used)
                : 0;
            const bucketDaily =
              typeof todayBucket?.requests === 'number' && Number.isFinite(todayBucket.requests)
                ? Math.max(0, todayBucket.requests)
                : 0;
            state.dailyUsed = Math.max(state.dailyUsed, settledDaily, bucketDaily);
            state.held = Boolean(data.held);
            if (state.balance !== null && state.balance > 0 && !state.held) {
              state.depleted = false;
              state.cooldownUntil = 0;
              state.lastError = undefined;
            } else if (state.balance === 0) {
              state.depleted = true;
            }
            state.lastUpdatedAt = new Date().toISOString();
          } else if (res.status === 401 || res.status === 403) {
            markWyzieKeyHttpError(state.key, res.status, res.headers?.get?.('retry-after'));
          }
        } catch {
          // Non-fatal; keep existing state
        } finally {
          clearTimeout(timer);
        }
      })
    );
    lastUsageSyncAt = new Date().toISOString();
    return getWyzieQuotaSnapshot();
  })().finally(() => {
    inFlightUsageSync = null;
  });

  return inFlightUsageSync;
}

function compactOsv3Items(list: StremioOsV3Item[]): StremioOsV3Item[] {
  const valid = list
    .filter((item) => Boolean(item?.url && item?.lang))
    .sort((a, b) => Number(b.m === 'h') - Number(a.m === 'h'));
  const perLang = new Map<string, number>();
  const compacted: StremioOsV3Item[] = [];
  for (const item of valid) {
    const lang = toIso639_2(item.lang!);
    const count = perLang.get(lang) || 0;
    if (count >= MAX_OSV3_ITEMS_PER_LANG) continue;
    perLang.set(lang, count + 1);
    compacted.push({
      id: item.id,
      url: item.url,
      lang: item.lang,
      m: item.m,
      movieReleaseName: item.movieReleaseName,
      subtitleFileName: item.subtitleFileName,
      releaseFormat: item.releaseFormat
    });
  }
  return compacted;
}

function mergeOsv3Items(
  hashItems: StremioOsV3Item[],
  imdbItems: StremioOsV3Item[]
): StremioOsV3Item[] {
  if (hashItems.length === 0) return imdbItems;
  if (imdbItems.length === 0) return hashItems;
  const seenUrls = new Set<string>();
  const combined: StremioOsV3Item[] = [];
  for (const item of [...hashItems, ...imdbItems]) {
    if (item.url && !seenUrls.has(item.url)) {
      seenUrls.add(item.url);
      combined.push(item);
    }
  }
  return combined;
}

function storeSplitOsv3Cache(
  baseCacheKey: string,
  hashCacheKey: string | undefined,
  rawList: StremioOsV3Item[],
  cachedBase: StremioOsV3Item[] | undefined
): StremioOsV3Item[] {
  const list = compactOsv3Items(rawList);
  const hashItems = list.filter((item) => item.m === 'h');
  const imdbItems = list.filter((item) => item.m !== 'h');
  const emptyTtlMs = 15 * 60 * 1000;

  if (imdbItems.length > 0) {
    searchCache.set(baseCacheKey, imdbItems, undefined, SEARCH_COLD_TTL_MS);
  } else if (cachedBase === undefined && rawList.length === 0) {
    searchCache.set(baseCacheKey, [], emptyTtlMs);
  }

  if (hashCacheKey) {
    searchCache.set(
      hashCacheKey,
      hashItems,
      rawList.length > 0 ? undefined : emptyTtlMs,
      rawList.length > 0 ? SEARCH_COLD_TTL_MS : undefined
    );
  }

  const effectiveBase = imdbItems.length > 0 ? imdbItems : cachedBase || [];
  return hashCacheKey ? mergeOsv3Items(hashItems, effectiveBase) : effectiveBase;
}

async function searchStremioOsV3(
  query: SubtitleQuery,
  timeoutMs = OSV3_SEARCH_TIMEOUT_MS
): Promise<RawSubtitleResult[]> {
  if (!query.imdbId || !/^tt\d+$/i.test(query.imdbId.trim())) {
    return [];
  }
  const cleanImdb = query.imdbId.trim().toLowerCase();
  const idPart =
    query.type === 'series' && query.season !== undefined && query.episode !== undefined
      ? `${cleanImdb}:${query.season}:${query.episode}`
      : cleanImdb;

  const baseCacheKey = `osv3-raw:${query.type}:${idPart}:`;
  const hashCacheKey = query.videoHash
    ? `osv3-hash:${query.type}:${idPart}:${query.videoHash}`
    : undefined;
  const cachedBase = searchCache.get(baseCacheKey) as StremioOsV3Item[] | undefined;
  const cachedHash = hashCacheKey
    ? (searchCache.get(hashCacheKey) as StremioOsV3Item[] | undefined)
    : undefined;

  let rawSubs: StremioOsV3Item[] | undefined;
  if (!hashCacheKey && cachedBase !== undefined) {
    rawSubs = cachedBase;
  } else if (hashCacheKey && cachedHash !== undefined && cachedBase !== undefined) {
    rawSubs = mergeOsv3Items(cachedHash, cachedBase);
  }

  if (rawSubs === undefined && isOsv3RateLimited()) {
    rawSubs = cachedBase ?? [];
  }

  if (rawSubs === undefined) {
    const inflightKey = `${baseCacheKey}${query.videoHash ?? ''}`;
    let inflight = inFlightOsv3.get(inflightKey);
    if (!inflight) {
      inflight = (async (): Promise<StremioOsV3Item[]> => {
        const extraParts: string[] = [];
        if (query.videoHash) extraParts.push(`videoHash=${encodeURIComponent(query.videoHash)}`);
        if (query.videoSize) {
          extraParts.push(`videoSize=${encodeURIComponent(String(query.videoSize))}`);
        }
        if (query.filename) extraParts.push(`filename=${encodeURIComponent(query.filename)}`);

        const reqPath =
          extraParts.length > 0
            ? `/subtitles/${query.type}/${encodeURIComponent(idPart)}/${extraParts.join('&')}.json`
            : `/subtitles/${query.type}/${encodeURIComponent(idPart)}.json`;

        const hasBaseFallback = Boolean(hashCacheKey && cachedBase && cachedBase.length > 0);
        const capMs = hasBaseFallback ? OSV3_HASH_DELTA_TIMEOUT_MS : OSV3_SEARCH_TIMEOUT_MS;
        const effectiveTimeout = Math.min(timeoutMs, capMs);
        const t0 = Date.now();
        for (let attempt = 0; attempt < 2; attempt++) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), effectiveTimeout);
          const attemptStart = Date.now();
          try {
            const res = await fetch(`${STREMIO_OSV3_BASE}${reqPath}`, {
              headers: {
                Accept: 'application/json',
                'User-Agent': 'RosettaSubs/1.0'
              },
              signal: controller.signal
            });
            if (res.ok) {
              osv3RateLimitedUntil = 0;
              const json = (await res.json()) as { subtitles?: StremioOsV3Item[] };
              const rawList = Array.isArray(json.subtitles) ? json.subtitles : [];
              metrics.recordProviderCall('osv3', Date.now() - t0, rawList.length, false);
              return storeSplitOsv3Cache(baseCacheKey, hashCacheKey, rawList, cachedBase);
            }
            if (res.status === 429) {
              osv3RateLimitedUntil = Date.now() + parseRetryAfterMs(res.headers.get('retry-after'));
            }
            if (res.status === 404) {
              metrics.recordProviderCall('osv3', Date.now() - t0, 0, false);
              return storeSplitOsv3Cache(baseCacheKey, hashCacheKey, [], cachedBase);
            }
            if (res.status >= 500 && attempt === 0 && !controller.signal.aborted && Date.now() - attemptStart < 500) {
              await new Promise((r) => setTimeout(r, 150));
              if (!controller.signal.aborted) continue;
            }
            metrics.recordProviderCall(
              'osv3',
              Date.now() - t0,
              0,
              true,
              classifyProviderErrorReason(res.status),
              res.status
            );
            return hasBaseFallback ? cachedBase! : [];
          } catch (err) {
            if (attempt === 0 && !controller.signal.aborted && Date.now() - attemptStart < 500) {
              await new Promise((r) => setTimeout(r, 150));
              if (!controller.signal.aborted) continue;
            }
            metrics.recordProviderCall(
              'osv3',
              Date.now() - t0,
              0,
              true,
              controller.signal.aborted ? 'timeout' : classifyProviderErrorReason(err)
            );
            return hasBaseFallback ? cachedBase! : [];
          } finally {
            clearTimeout(timer);
          }
        }
        return hasBaseFallback ? cachedBase! : [];
      })();
      inFlightOsv3.set(inflightKey, inflight);
      void inflight.finally(() => {
        inFlightOsv3.delete(inflightKey);
      });
    }
    rawSubs = await inflight;
  }

  if (!rawSubs || rawSubs.length === 0) return [];

  const results: RawSubtitleResult[] = [];
  const langCounts = new Map<string, number>();
  for (let i = 0; i < rawSubs.length; i++) {
    const item = rawSubs[i];
    if (!item.url || !item.lang) continue;

    const lang = toIso639_2(item.lang);
    const iso1 = toIso639_1(lang);
    const langIdx = langCounts.get(lang) || 0;
    langCounts.set(lang, langIdx + 1);

    const hashMatch = item.m === 'h';
    const releaseName = item.movieReleaseName || item.subtitleFileName;
    let score = 85 - Math.min(langIdx, 30);
    if (hashMatch) score += 50;
    score += scoreReleaseMatch(query.filename, releaseName, item.releaseFormat);

    results.push({
      id: `osv3-${item.id || i}-${lang}`,
      provider: 'wyzie',
      downloadUrl: item.url,
      lang,
      iso639_1: iso1,
      format: 'srt',
      encoding: 'UTF-8',
      releaseName,
      hearingImpaired: false,
      hashMatch,
      score
    });
  }
  return results;
}

function compactWyzieItems(list: WyzieSubItem[]): WyzieSubItem[] {
  const candidates: Array<{ item: WyzieSubItem; lang: string }> = [];
  for (const item of list) {
    if (!item?.url || !item?.language || item.ai === true || item.source === 'ai') continue;
    const lang = parseSubtitleLanguage(item.language);
    if (!lang) continue;
    candidates.push({ item, lang });
  }
  candidates.sort((a, b) => {
    const humanDiff = Number(Boolean(a.item.machine)) - Number(Boolean(b.item.machine));
    if (humanDiff !== 0) return humanDiff;
    return (b.item.quality?.score ?? 0) - (a.item.quality?.score ?? 0);
  });

  const perLang = new Map<string, number>();
  const compacted: WyzieSubItem[] = [];
  for (const { item, lang } of candidates) {
    const count = perLang.get(lang) || 0;
    if (count >= MAX_WYZIE_ITEMS_PER_LANG) continue;
    perLang.set(lang, count + 1);
    compacted.push({
      id: item.id,
      url: item.url,
      format: item.format,
      encoding: item.encoding,
      isHearingImpaired: item.isHearingImpaired,
      language: item.language,
      release: item.release,
      releases: Array.isArray(item.releases) ? item.releases.slice(0, 6) : undefined,
      fileName: item.fileName,
      origin: item.origin,
      machine: item.machine,
      quality:
        typeof item.quality?.score === 'number' ? { score: item.quality.score } : undefined
    });
  }
  return compacted;
}

function buildWyzieLanguageParam(languages: string[]): string {
  const codes = new Set<string>(['en']);
  for (const rawLang of languages) {
    const lang = rawLang.trim().toLowerCase();
    if (!lang) continue;
    if (lang === 'pob' || lang === 'por') {
      codes.add('pt');
      codes.add('pt-br');
      codes.add('pt-pt');
    } else if (lang === 'zho' || lang === 'chi') {
      codes.add('zh');
      codes.add('zh-cn');
      codes.add('zh-tw');
    } else if (lang === 'spa') {
      codes.add('es');
    } else {
      const iso1 = toIso639_1(lang).toLowerCase();
      if (iso1) codes.add(iso1);
    }
  }
  return Array.from(codes).filter(Boolean).sort().join(',');
}

async function fetchWyzieItems(
  query: SubtitleQuery,
  timeoutMs: number,
  extraLangParam?: string
): Promise<WyzieSubItem[]> {
  const cleanImdb = query.imdbId.trim().toLowerCase();
  const upstreamCacheKey = `wyzie-raw:${query.type}:${cleanImdb}:${query.season ?? ''}:${query.episode ?? ''}:${extraLangParam ?? 'all'}`;
  const cached = searchCache.get(upstreamCacheKey) as WyzieSubItem[] | undefined;
  if (cached !== undefined) {
    return cached;
  }

  let inflight = inFlightWyzie.get(upstreamCacheKey);
  if (!inflight) {
    inflight = (async (): Promise<WyzieSubItem[]> => {
      const states = ensureKeyStates();
      const allowKeylessTest = states.length === 0 && process.env.NODE_ENV === 'test';
      if (states.length === 0 && !allowKeylessTest) {
        return [];
      }

      const maxAttempts = allowKeylessTest ? 1 : states.length;
      const triedKeys = new Set<string>();

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const active = allowKeylessTest ? undefined : selectActiveWyzieKey(triedKeys);
        if (!allowKeylessTest && !active) {
          break;
        }
        if (active) {
          triedKeys.add(active.key);
        }

        const params = new URLSearchParams({
          id: cleanImdb
        });
        if (active) {
          params.set('key', active.key);
        }
        if (query.type === 'series' && query.season !== undefined && query.episode !== undefined) {
          params.set('season', String(query.season));
          params.set('episode', String(query.episode));
        }
        if (extraLangParam) {
          params.set('language', extraLangParam);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const t0 = Date.now();

        try {
          const res = await fetch(`${WYZIE_BASE_URL}/search?${params.toString()}`, {
            headers: {
              Accept: 'application/json',
              'User-Agent': 'RosettaSubs/1.0'
            },
            signal: controller.signal
          });

          if (res.ok) {
            const data = (await res.json()) as WyzieSubItem[];
            const rawList = Array.isArray(data) ? data : [];
            if (active) {
              recordWyzieResponseHeaders(res.headers, active.key, false, 1);
              const prefix = extractWyzieClientPrefix(rawList[0]?.url);
              if (prefix) active.clientPrefix = prefix;
            }
            metrics.recordProviderCall('wyzie', Date.now() - t0, rawList.length, false);
            const compacted = compactWyzieItems(rawList);
            searchCache.set(
              upstreamCacheKey,
              compacted,
              compacted.length > 0 ? undefined : WYZIE_EMPTY_CACHE_TTL_MS,
              compacted.length > 0 ? SEARCH_COLD_TTL_MS : 0
            );
            return compacted;
          }

          if (res.status === 404) {
            if (active) {
              recordWyzieResponseHeaders(res.headers, active.key, false, 0);
            }
            metrics.recordProviderCall('wyzie', Date.now() - t0, 0, false);
            searchCache.set(upstreamCacheKey, [], WYZIE_EMPTY_CACHE_TTL_MS, 0);
            return [];
          }

          if (
            res.status === 401 ||
            res.status === 402 ||
            res.status === 403 ||
            res.status === 429
          ) {
            if (active) {
              recordWyzieResponseHeaders(res.headers, active.key, false, 0);
              markWyzieKeyHttpError(active.key, res.status, res.headers?.get?.('retry-after'));
            }
            metrics.recordProviderCall(
              'wyzie',
              Date.now() - t0,
              0,
              true,
              classifyProviderErrorReason(res.status),
              res.status
            );
            continue;
          }

          metrics.recordProviderCall(
            'wyzie',
            Date.now() - t0,
            0,
            true,
            classifyProviderErrorReason(res.status),
            res.status
          );
          return [];
        } catch (err) {
          metrics.recordProviderCall(
            'wyzie',
            Date.now() - t0,
            0,
            true,
            controller.signal.aborted ? 'timeout' : classifyProviderErrorReason(err)
          );
          return [];
        } finally {
          clearTimeout(timer);
        }
      }

      return [];
    })();
    inFlightWyzie.set(upstreamCacheKey, inflight);
    void inflight.finally(() => {
      inFlightWyzie.delete(upstreamCacheKey);
    });
  }

  return inflight;
}

function mapWyzieItemsToResults(
  rawItems: WyzieSubItem[],
  query: SubtitleQuery
): RawSubtitleResult[] {
  if (!rawItems || rawItems.length === 0) return [];
  const results: RawSubtitleResult[] = [];
  const langCounts = new Map<string, number>();

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item.url || !item.language || item.ai === true || item.source === 'ai') {
      continue;
    }

    const lang = parseSubtitleLanguage(item.language);
    if (!lang) continue;

    const iso1 = toIso639_1(lang);
    const langIdx = langCounts.get(lang) || 0;
    langCounts.set(lang, langIdx + 1);

    const fmtRaw = (item.format || 'srt').toLowerCase();
    const format =
      fmtRaw === 'vtt' || fmtRaw === 'ass' || fmtRaw === 'sub' ? fmtRaw : 'srt';

    const releaseCandidates =
      Array.isArray(item.releases) && item.releases.length > 0
        ? item.releases
        : [item.release, item.fileName, item.media].filter((x): x is string => Boolean(x));

    const bestReleaseScore =
      releaseCandidates.length > 0
        ? Math.max(
            ...releaseCandidates.map((r) => scoreReleaseMatch(query.filename, r, item.origin))
          )
        : 0;

    const releaseName =
      item.release || item.releases?.[0] || item.fileName || item.media || undefined;

    let score = 84 - Math.min(langIdx, 30);
    if (item.quality?.score === 100) score += 2;
    if (item.machine) score -= 15;
    score += bestReleaseScore;

    results.push({
      id: `wyzie-${item.id || i}-${lang}`,
      provider: 'wyzie',
      downloadUrl: item.url,
      lang,
      iso639_1: iso1,
      format,
      encoding: item.encoding || 'UTF-8',
      releaseName,
      hearingImpaired: Boolean(item.isHearingImpaired),
      hashMatch: false,
      score
    });
  }

  return results;
}

async function fetchWyzieDirect(
  query: SubtitleQuery,
  timeoutMs: number,
  extraLangParam?: string
): Promise<RawSubtitleResult[]> {
  const rawItems = await fetchWyzieItems(query, timeoutMs, extraLangParam);
  return mapWyzieItemsToResults(rawItems, query);
}

function mergeWyzieAndOsv3(
  wyzieResults: RawSubtitleResult[],
  osv3Results: RawSubtitleResult[]
): RawSubtitleResult[] {
  const combined: RawSubtitleResult[] = [];
  const seenUrls = new Set<string>();
  for (const item of [...wyzieResults, ...osv3Results]) {
    if (!seenUrls.has(item.downloadUrl)) {
      seenUrls.add(item.downloadUrl);
      combined.push(item);
    }
  }
  return combined;
}

async function racePeerWithGrace(
  peerPromise: Promise<RawSubtitleResult[]>,
  winnerResults: RawSubtitleResult[],
  mergeResults: (winner: RawSubtitleResult[], peer: RawSubtitleResult[]) => RawSubtitleResult[],
  onLateResults?: (merged: RawSubtitleResult[]) => void
): Promise<RawSubtitleResult[]> {
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fastPeer = await Promise.race<RawSubtitleResult[] | null>([
      peerPromise,
      new Promise<null>((resolve) => {
        graceTimer = setTimeout(() => resolve(null), WYZIE_SOFT_RACE_GRACE_MS);
        graceTimer.unref?.();
      })
    ]);
    if (fastPeer !== null) {
      return mergeResults(winnerResults, fastPeer);
    }
    void peerPromise
      .then((latePeer) => {
        if (latePeer.length > 0 && onLateResults) {
          onLateResults(mergeResults(winnerResults, latePeer));
        }
      })
      .catch(() => {});
    return winnerResults;
  } finally {
    if (graceTimer) clearTimeout(graceTimer);
  }
}

export async function searchWyzie(
  query: SubtitleQuery,
  timeoutMs = 5000,
  options?: {
    onLateResults?: (merged: RawSubtitleResult[]) => void;
    onLateWyzieResults?: (merged: RawSubtitleResult[]) => void;
  }
): Promise<RawSubtitleResult[]> {
  if (!query.imdbId || !/^tt\d+$/i.test(query.imdbId.trim())) return [];

  const states = ensureKeyStates();
  if (states.length > 0 && states.every((s) => s.depleted)) {
    triggerDebouncedUsageSync();
  }

  const canCallWyzie = process.env.NODE_ENV === 'test' || hasActiveWyzieKey();
  const langParam = buildWyzieLanguageParam(query.languages);
  const wyziePromise: Promise<RawSubtitleResult[]> = canCallWyzie
    ? fetchWyzieDirect(query, Math.min(timeoutMs, WYZIE_SEARCH_TIMEOUT_MS), langParam).catch(
        () => [] as RawSubtitleResult[]
      )
    : Promise.resolve([]);
  const osv3Promise = searchStremioOsV3(query, Math.min(timeoutMs, OSV3_SEARCH_TIMEOUT_MS)).catch(
    () => [] as RawSubtitleResult[]
  );

  if (!canCallWyzie) {
    return osv3Promise;
  }

  const first = await Promise.race([
    osv3Promise.then((items) => ({ source: 'osv3' as const, items })),
    wyziePromise.then((items) => ({ source: 'wyzie' as const, items }))
  ]);

  const onLateMerged = options?.onLateResults ?? options?.onLateWyzieResults;

  if (first.source === 'osv3') {
    if (first.items.length > 0) {
      return racePeerWithGrace(
        wyziePromise,
        first.items,
        (osv3Items, wyzieItems) => mergeWyzieAndOsv3(wyzieItems, osv3Items),
        onLateMerged
      );
    }
    const wyzieResults = await wyziePromise;
    return mergeWyzieAndOsv3(wyzieResults, first.items);
  }

  if (first.items.length > 0) {
    return racePeerWithGrace(
      osv3Promise,
      first.items,
      (wyzieItems, osv3Items) => mergeWyzieAndOsv3(wyzieItems, osv3Items),
      onLateMerged
    );
  }
  const osv3Results = await osv3Promise;
  return mergeWyzieAndOsv3(first.items, osv3Results);
}
