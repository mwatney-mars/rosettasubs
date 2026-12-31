import { ProxyTokenPayload, RawSubtitleResult } from '../types';
import { TTLCache, deadUrlCache, searchCache, subtitleContentCache } from '../cache';
import { parseSubtitleLanguage, toIso639_2 } from '../languages';
import {
  decodeSubtitleBuffer,
  extractSubtitleFromZip,
  isZipBuffer,
  normalizeToSrt
} from '../subtitleConverter';
import { inspectSubtitleSanity, inspectTranslationQuality } from '../subtitleQa';
import { subtitleArchive } from '../subtitleArchive';
import { metrics } from '../metrics';
import { resolveOpenSubtitlesDownloadUrl } from './opensubtitles';
import {
  isSubdlDownloadRateLimited,
  isSubdlFallbackCoolingDown,
  markSubdlDownloadRateLimited,
  searchSubdl,
  searchSubdlByFilmName
} from './subdl';
import {
  isWyzieHostname,
  isWyzieUrlDepleted,
  markWyzieDownloadHttpError,
  recordWyzieResponseHeaders,
  searchWyzie
} from './wyzie';
import { translateSrtContent } from '../ai/multimodal';
import { UnsafeUrlError, assertSafeExternalUrl } from '../urlSafety';

const MAX_UPSTREAM_SUBTITLE_BYTES = 20 * 1024 * 1024;
const REPEATED_502_WINDOW_MS = 5 * 60 * 1000;
const REPEATED_502_THRESHOLD = 2;
const TRANSIENT_DEAD_502_TTL_MS = 15 * 60 * 1000;
const transient502Counts = new TTLCache<number>(REPEATED_502_WINDOW_MS, 2_000);
const transientDead502Cache = new TTLCache<boolean>(TRANSIENT_DEAD_502_TTL_MS, 2_000);

export function clearTransient502Caches(): void {
  transient502Counts.clear();
  transientDead502Cache.clear();
}

function recordUpstream502(cleanUrl: string): void {
  const next = (transient502Counts.get(cleanUrl) || 0) + 1;
  transient502Counts.set(cleanUrl, next);
  if (next >= REPEATED_502_THRESHOLD) {
    transientDead502Cache.set(cleanUrl, true);
  }
}

async function readResponseBodyLimited(response: Response): Promise<Buffer> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPSTREAM_SUBTITLE_BYTES) {
    throw new Error('Upstream subtitle exceeds maximum download size');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_UPSTREAM_SUBTITLE_BYTES) {
        await reader.cancel();
        throw new Error('Upstream subtitle exceeds maximum download size');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function canonicalSubtitleCacheUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (isWyzieHostname(host)) {
      const idMatch = parsed.pathname.match(/\/id\/([^/?#]+)/i);
      if (idMatch) {
        const fmt = parsed.searchParams.get('format') || 'srt';
        const enc = parsed.searchParams.get('encoding') || 'UTF-8';
        const lang = parsed.searchParams.get('lang') || '';
        return `wyzie://id/${idMatch[1]}?format=${fmt}&encoding=${enc}&lang=${lang}`;
      }
    }
  } catch {
    // Non-URL schemes (e.g. os://) fall through as-is
  }
  return rawUrl;
}

export function isDeadSubtitleUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (deadUrlCache.get(rawUrl)) return true;
  const canon = canonicalSubtitleCacheUrl(rawUrl);
  return canon !== rawUrl ? Boolean(deadUrlCache.get(canon)) : false;
}

function markDeadSubtitleUrl(rawUrl: string): void {
  deadUrlCache.set(rawUrl, true);
  const canon = canonicalSubtitleCacheUrl(rawUrl);
  if (canon !== rawUrl) {
    deadUrlCache.set(canon, true);
  }
}

export function isSubdlDownloadRateLimitError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return text.includes('Upstream subtitle fetch failed with HTTP 429 (SubDL download quota active)');
}

export function isPermanentSubtitleUnavailableError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  return (
    /Upstream subtitle fetch failed with HTTP (?:404|410|422|469)\b/.test(text) ||
    text.includes('cached dead URL') ||
    text.includes('No valid subtitle file found inside ZIP archive') ||
    text.includes('Decoded subtitle content is empty')
  );
}

interface CachedUrlContext {
  imdbId?: string;
  season?: number;
  episode?: number;
  lang?: string;
  releaseName?: string;
  sameLangCandidates: Array<{ u: string; f?: string }>;
  engCandidates: Array<{ u: string; f?: string }>;
}

function extractCleanTitleFromRelease(releaseName?: string): string | undefined {
  if (!releaseName) return undefined;
  const normalized = releaseName
    .replace(/\.(srt|vtt|ass|ssa|sub|zip)$/i, '')
    .replace(/[._]+/g, ' ')
    .trim();
  const cutoffMatch = normalized.match(
    /^(.*?)\s+(?:(?:19|20)\d{2}\b|S\d{1,2}E\d{1,3}\b|720p\b|1080p\b|2160p\b|WEBRip\b|WEB-DL\b|WEB\b|BluRay\b|NF\b|AMZN\b|DSNP\b)/i
  );
  const title = (cutoffMatch ? cutoffMatch[1] : normalized).trim();
  return title.length >= 4 ? title : undefined;
}

function lookupUrlContextInSearchCache(
  targetUrl: string,
  hintLang?: string,
  hintImdbId?: string,
  hintSe?: number,
  hintEp?: number
): CachedUrlContext {
  let imdbId: string | undefined = hintImdbId;
  let season: number | undefined = hintSe;
  let episode: number | undefined = hintEp;
  let detectedLang = hintLang;
  let releaseName: string | undefined;
  const sameLangCandidates: Array<{ u: string; f?: string }> = [];
  const engCandidates: Array<{ u: string; f?: string }> = [];

  if (!imdbId || !detectedLang) {
    // First pass: find imdbId/season/episode/lang for targetUrl if not already provided
    searchCache.forEachEntry((key, val) => {
      if (!Array.isArray(val)) return;
      if (
        !key.startsWith('osv3-raw:') &&
        !key.startsWith('osv3-hash:') &&
        !key.startsWith('wyzie-raw:') &&
        !key.startsWith('raw:') &&
        !key.startsWith('subdl-')
      ) {
        return;
      }

      for (const item of val as Array<Record<string, unknown>>) {
        const itemUrl = String(item.downloadUrl || item.url || '');
        if (itemUrl === targetUrl) {
          const rawItemLang = item.lang ?? item.language;
          if (!detectedLang && typeof rawItemLang === 'string') {
            detectedLang = parseSubtitleLanguage(rawItemLang) || toIso639_2(rawItemLang);
          }
          if (!releaseName) {
            const rel = item.releaseName || item.movieReleaseName || item.subtitleFileName;
            if (typeof rel === 'string' && rel.trim()) {
              releaseName = rel.trim();
            }
          }
          if (key.startsWith('raw:') || key.startsWith('wyzie-raw:')) {
            const parts = key.split(':');
            if (!imdbId && parts[2]) imdbId = parts[2];
            if (season === undefined && parts[3]) season = Number(parts[3]);
            if (episode === undefined && parts[4]) episode = Number(parts[4]);
          } else if (key.startsWith('osv3-raw:') || key.startsWith('osv3-hash:')) {
            const parts = key.split(':');
            if (!imdbId && parts[2]) imdbId = parts[2];
            if (parts.length >= 6 && parts[3] && parts[4]) {
              if (season === undefined) season = Number(parts[3]);
              if (episode === undefined) episode = Number(parts[4]);
            }
          } else if (key.startsWith('subdl-q:') || key.startsWith('subdl-shared:')) {
            const parts = key.split(':');
            if (!imdbId && parts[2]) imdbId = parts[2];
            if (season === undefined && parts[3]) season = Number(parts[3]);
            if (episode === undefined && parts[4]) episode = Number(parts[4]);
          }
          break;
        }
      }
      if (imdbId && detectedLang && releaseName) return false;
    });
  }

  if (!imdbId) {
    return { releaseName, sameLangCandidates, engCandidates };
  }

  const targetLangs =
    detectedLang === 'pob' || detectedLang === 'por'
      ? new Set(['pob', 'por'])
      : new Set(detectedLang ? [detectedLang] : []);

  const seenSame = new Set<string>([targetUrl]);
  const seenEng = new Set<string>([targetUrl]);
  const episodeSeg = season !== undefined && episode !== undefined ? `:${season}:${episode}` : '';

  searchCache.forEachEntry((key, val) => {
    if (!Array.isArray(val)) return;
    if (!key.includes(imdbId!)) return;
    if (episodeSeg && !key.includes(`${episodeSeg}:`) && !key.endsWith(episodeSeg)) {
      return;
    }

    for (const item of val as Array<Partial<RawSubtitleResult> & { url?: string; movieReleaseName?: string; subtitleFileName?: string }>) {
      if (!releaseName) {
        const rel = item.releaseName || item.movieReleaseName || item.subtitleFileName;
        if (typeof rel === 'string' && rel.trim()) {
          releaseName = rel.trim();
        }
      }
      const u = String(item.downloadUrl || item.url || '');
      if (
        !u ||
        u.startsWith('os://') ||
        isDeadSubtitleUrl(u) ||
        (isSubdlDownloadRateLimited() && u.includes('dl.subdl.com'))
      ) {
        continue;
      }
      const rawLang = item.lang || (item as { language?: string }).language;
      const itemLang = rawLang
        ? parseSubtitleLanguage(String(rawLang)) || toIso639_2(String(rawLang))
        : '';
      const fmt = typeof item.format === 'string' ? item.format : 'srt';

      if (targetLangs.has(itemLang) && !seenSame.has(u)) {
        seenSame.add(u);
        sameLangCandidates.push({ u, f: fmt });
      }
      if (itemLang === 'eng' && !seenEng.has(u)) {
        seenEng.add(u);
        engCandidates.push({ u, f: fmt });
      }
    }
  });

  // Sort free OSv3 candidates first, then Wyzie, then dl.subdl.com
  const rankUrl = (u: string): number =>
    u.includes('dl.subdl.com') ? 2 : u.includes('wyzie.') ? 1 : 0;
  sameLangCandidates.sort((a, b) => rankUrl(a.u) - rankUrl(b.u));
  engCandidates.sort((a, b) => rankUrl(a.u) - rankUrl(b.u));

  return {
    imdbId,
    season,
    episode,
    lang: detectedLang,
    releaseName,
    sameLangCandidates,
    engCandidates
  };
}

async function downloadAndDecodeSingleUrl(
  rawUrl: string,
  formatHint: string | undefined,
  encodingHint: string | undefined,
  se: number | undefined,
  ep: number | undefined,
  timeoutMs: number,
  maxAttempts = 2
): Promise<string> {
  const parsedUrl = await assertSafeExternalUrl(rawUrl);
  if (parsedUrl.hostname === 'dl.subdl.com') {
    parsedUrl.search = '';
    if (isSubdlDownloadRateLimited()) {
      throw new Error('Upstream subtitle fetch failed with HTTP 429 (SubDL download quota active)');
    }
  }
  const cleanUrl = parsedUrl.toString();

  if (isDeadSubtitleUrl(cleanUrl)) {
    throw new Error('Upstream subtitle unavailable (cached dead URL)');
  }
  if (transientDead502Cache.get(cleanUrl)) {
    metrics.recordDeadUrl502Skip(classifySubtitleProvider(cleanUrl));
    throw new Error('Upstream subtitle unavailable (cached repeated 502)');
  }
  if (isWyzieUrlDepleted(cleanUrl)) {
    throw new Error('Upstream subtitle fetch failed with HTTP 402 (Wyzie balance depleted)');
  }

  let lastErr: Error | undefined;
  const attempts = Math.max(1, maxAttempts);
  const maxRedirects = 4;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let currentFetchUrl = cleanUrl;
      let currentHost = parsedUrl.hostname;
      let res: Response | undefined;

      for (let hop = 0; hop <= maxRedirects; hop++) {
        res = await fetch(currentFetchUrl, {
          headers: {
            'User-Agent': 'StremioMultimodalSubtitles/1.0',
            Accept: '*/*'
          },
          redirect: 'manual',
          signal: controller.signal
        });

        if (
          res.status === 301 ||
          res.status === 302 ||
          res.status === 303 ||
          res.status === 307 ||
          res.status === 308
        ) {
          const location = res.headers?.get?.('location');
          if (!location) {
            throw new Error(`Upstream subtitle redirect (${res.status}) missing Location header`);
          }
          if (hop === maxRedirects) {
            throw new Error('Upstream subtitle exceeded maximum redirects');
          }
          const resolvedNext = new URL(location, currentFetchUrl).toString();
          const safeNext = await assertSafeExternalUrl(resolvedNext);
          if (safeNext.hostname === 'dl.subdl.com') {
            safeNext.search = '';
          }
          currentFetchUrl = safeNext.toString();
          currentHost = safeNext.hostname;
          continue;
        }
        break;
      }

      if (!res) {
        throw new Error('Subtitle fetch returned no response');
      }

      const isWyzieHost = isWyzieHostname(currentHost);
      if (isWyzieHost) {
        recordWyzieResponseHeaders(res.headers, undefined, res.ok, res.ok ? 1 : 0);
      }

      if (!res.ok) {
        if (
          isWyzieHost &&
          (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429)
        ) {
          markWyzieDownloadHttpError(currentFetchUrl, res.status, res.headers);
        }
        if (
          res.status === 404 ||
          res.status === 410 ||
          res.status === 422 ||
          res.status === 469
        ) {
          markDeadSubtitleUrl(cleanUrl);
        }
        if (res.status === 429 && currentHost === 'dl.subdl.com') {
          const retryAfter = Number(res.headers?.get?.('retry-after') || 0);
          const remaining = res.headers?.get?.('x-ratelimit-remaining');
          if (remaining === '0' || retryAfter > 60) {
            markSubdlDownloadRateLimited(retryAfter || 3600);
            throw new Error(
              'Upstream subtitle fetch failed with HTTP 429 (SubDL download quota active)'
            );
          }
        }
        const err = new Error(`Upstream subtitle fetch failed with HTTP ${res.status}`);
        if ((res.status === 429 || res.status >= 500) && attempt + 1 < attempts) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, res.status === 429 ? 650 : 250));
          continue;
        }
        if (res.status === 502) {
          recordUpstream502(cleanUrl);
        }
        if (res.status === 429 && currentHost === 'dl.subdl.com') {
          markSubdlDownloadRateLimited(900);
          throw new Error(
            'Upstream subtitle fetch failed with HTTP 429 (SubDL download quota active)'
          );
        }
        throw err;
      }

      let buffer = await readResponseBodyLimited(res);
      let effectiveFormat = formatHint;

      if (effectiveFormat === 'zip' || isZipBuffer(buffer)) {
        const extracted = extractSubtitleFromZip(buffer, se, ep);
        if (!extracted) {
          markDeadSubtitleUrl(cleanUrl);
          throw new Error('No valid subtitle file found inside ZIP archive');
        }
        buffer = extracted.buffer;
        const extMatch = extracted.filename.match(/\.(srt|vtt|ass|ssa|sub)$/i);
        effectiveFormat = extMatch ? extMatch[1].toLowerCase() : 'srt';
      }

      const decoded = decodeSubtitleBuffer(buffer, encodingHint);
      const srt = normalizeToSrt(decoded, effectiveFormat);
      if (!srt.trim()) {
        markDeadSubtitleUrl(cleanUrl);
        throw new Error('Decoded subtitle content is empty');
      }

      transient502Counts.delete(cleanUrl);
      return srt;
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw err;
      }
      lastErr = err instanceof Error ? err : new Error(String(err));
      const isRetryable =
        attempt + 1 < attempts &&
        !lastErr.message.includes('maximum download size') &&
        !/HTTP 4(?!29)\d\d/.test(lastErr.message) &&
        !lastErr.message.includes('cached dead URL') &&
        !lastErr.message.includes('ZIP archive') &&
        !lastErr.message.includes('Decoded subtitle content is empty');
      if (isRetryable) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr || new Error('Subtitle fetch failed');
}

const inFlightFetches = new Map<string, Promise<string>>();

function classifySubtitleProvider(rawUrl: string): string {
  const lower = (rawUrl || '').toLowerCase();
  if (lower.startsWith('os://')) return 'opensubtitles';
  if (lower.includes('wyzie.')) return 'wyzie';
  if (lower.includes('strem.io')) return 'osv3';
  if (lower.includes('subdl.com')) return 'subdl';
  if (lower.includes('opensubtitles.')) return 'opensubtitles';
  return 'other';
}

export class SubtitleRateLimitError extends Error {
  public readonly code: 'rate_limited' | 'repeat_rate_limited';
  public readonly scope: string;
  public readonly retryAfterSec: number;

  constructor(params: {
    code: 'rate_limited' | 'repeat_rate_limited';
    message: string;
    scope: string;
    retryAfterSec: number;
  }) {
    super(params.message);
    this.name = 'SubtitleRateLimitError';
    this.code = params.code;
    this.scope = params.scope;
    this.retryAfterSec = params.retryAfterSec;
  }
}

export async function fetchAndNormalizeSubtitle(
  payload: ProxyTokenPayload,
  timeoutMs = 12000,
  options?: {
    allowAnyLangRescue?: boolean;
    checkMissRateLimit?: () => {
      code: 'rate_limited' | 'repeat_rate_limited';
      message: string;
      scope: string;
      retryAfterSec: number;
    } | null;
  }
): Promise<string> {
  const cacheKey = `sub:${canonicalSubtitleCacheUrl(payload.u)}:${payload.se ?? ''}:${payload.ep ?? ''}`;
  const isMovie = Boolean(payload.id && payload.se === undefined && payload.ep === undefined);
  if (payload.u.startsWith('archive://')) {
    const sha256 = payload.u.slice('archive://'.length);
    const archivedSrt = subtitleArchive.readBlob(sha256);
    if (archivedSrt) {
      metrics.recordLocalArchiveServe();
      metrics.recordSubtitleDownload('archive');
      return archivedSrt;
    }
    if (!payload.fb && (!payload.fbs || payload.fbs.length === 0)) {
      throw new Error('Upstream subtitle unavailable (archive blob missing)');
    }
  }
  const cached = subtitleContentCache.get(cacheKey);
  if (cached) {
    const cachedQa = inspectSubtitleSanity(cached, { expectedLang: payload.l, isMovie });
    if (cachedQa.ok) {
      metrics.recordSubtitleDownload('cache');
      return cached;
    }
  }

  if (deadUrlCache.get(cacheKey)) {
    throw new Error('Upstream subtitle unavailable (cached dead URL)');
  }

  const existing = inFlightFetches.get(cacheKey);
  if (existing) return existing;

  const rateLimitBlock = options?.checkMissRateLimit?.();
  if (rateLimitBlock) {
    throw new SubtitleRateLimitError(rateLimitBlock);
  }

  const hasFallbacks = Boolean(payload.fb || (payload.fbs && payload.fbs.length > 0) || payload.id);
  const candidateTimeoutMs = Math.min(timeoutMs, 4500);

  const job = (async (): Promise<string> => {
    let primaryError: Error | undefined;
    let firstBadSrt: string | undefined = cached;
    let firstBadMeta: { provider: string; issues: string[] } | undefined;
    if (cached) {
      const cachedQa = inspectSubtitleSanity(cached, { expectedLang: payload.l, isMovie });
      if (!cachedQa.ok) {
        firstBadMeta = {
          provider: classifySubtitleProvider(payload.u),
          issues: cachedQa.issues.filter((i) => i !== 'truncated' && i !== 'fps_drift')
        };
      }
    }

    const acceptSubtitle = (srt: string, candidateUrl: string): string | null => {
      const qa = inspectSubtitleSanity(srt, { expectedLang: payload.l, isMovie });
      if (qa.ok) {
        if (firstBadMeta) {
          metrics.recordQaRescue(firstBadMeta.provider, firstBadMeta.issues);
        }
        const sourceProvider = classifySubtitleProvider(candidateUrl);
        metrics.recordSubtitleDownload(sourceProvider);
        subtitleContentCache.set(cacheKey, srt);
        if (payload.id && payload.l) {
          subtitleArchive.recordSubtitle({
            imdbId: payload.id,
            season: payload.se,
            episode: payload.ep,
            lang: payload.l,
            provider: sourceProvider,
            canonicalUrl: canonicalSubtitleCacheUrl(candidateUrl),
            releaseName:
              canonicalSubtitleCacheUrl(candidateUrl) === canonicalSubtitleCacheUrl(payload.u)
                ? payload.rn
                : undefined,
            srt,
            cueCount: qa.cueCount,
            qaOk: true
          });
        }
        return srt;
      }
      if (!firstBadSrt && srt.trim()) {
        firstBadSrt = srt;
      }
      if (!firstBadMeta) {
        firstBadMeta = {
          provider: classifySubtitleProvider(candidateUrl),
          issues: qa.issues.filter((i) => i !== 'truncated' && i !== 'fps_drift')
        };
      }
      return null;
    };

    try {
      let targetUrl = payload.u;
      if (targetUrl.startsWith('os://')) {
        const fileId = targetUrl.replace(/^os:\/\//, '');
        const resolved = await resolveOpenSubtitlesDownloadUrl(
          fileId,
          payload.osKey,
          Math.min(timeoutMs, 3500)
        );
        if (!resolved) {
          throw new Error(`Failed to resolve OpenSubtitles download link for file ${fileId}`);
        }
        targetUrl = resolved;
      }

      const srt = await downloadAndDecodeSingleUrl(
        targetUrl,
        payload.f,
        payload.e,
        payload.se,
        payload.ep,
        hasFallbacks ? Math.min(timeoutMs, 3500) : Math.min(timeoutMs, 8000),
        hasFallbacks ? 1 : 2
      );
      const accepted = acceptSubtitle(srt, targetUrl);
      if (accepted) return accepted;
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw err;
      }
      primaryError = err instanceof Error ? err : new Error(String(err));
    }

    const fallbackList: Array<{ u: string; f?: string }> = [];
    const seenUrls = new Set<string>([payload.u]);
    if (payload.fb && !payload.fb.startsWith('os://') && !seenUrls.has(payload.fb)) {
      seenUrls.add(payload.fb);
      fallbackList.push({ u: payload.fb, f: payload.fbf || 'srt' });
    }
    if (Array.isArray(payload.fbs)) {
      for (const item of payload.fbs) {
        if (item?.u && !item.u.startsWith('os://') && !seenUrls.has(item.u)) {
          seenUrls.add(item.u);
          fallbackList.push({ u: item.u, f: item.f || 'srt' });
        }
      }
    }

    for (const fbItem of fallbackList) {
      try {
        const srt = await downloadAndDecodeSingleUrl(
          fbItem.u,
          fbItem.f || 'srt',
          'UTF-8',
          payload.se,
          payload.ep,
          candidateTimeoutMs,
          1
        );
        const accepted = acceptSubtitle(srt, fbItem.u);
        if (accepted) return accepted;
      } catch (fbErr) {
        if (!primaryError) {
          primaryError = fbErr instanceof Error ? fbErr : new Error(String(fbErr));
        }
      }
    }

    // Recover context (imdbId, season, episode, lang, and other cached candidates) even for older tokens without payload.id
    const cachedCtx = lookupUrlContextInSearchCache(
      payload.u,
      payload.l,
      payload.id,
      payload.se,
      payload.ep
    );
    const effectiveImdbId = payload.id || cachedCtx.imdbId;
    const effectiveSe = payload.se ?? cachedCtx.season;
    const effectiveEp = payload.ep ?? cachedCtx.episode;
    const targetLang = payload.l || cachedCtx.lang || 'eng';
    const rescueLangs =
      targetLang === 'pob' || targetLang === 'por' ? ['pob', 'por'] : [targetLang];
    const queryType = effectiveSe !== undefined || effectiveEp !== undefined ? 'series' : 'movie';

    // Try any remaining alive same-language candidates from searchCache
    for (const cand of cachedCtx.sameLangCandidates.slice(0, 3)) {
      if (seenUrls.has(cand.u)) continue;
      seenUrls.add(cand.u);
      try {
        const srt = await downloadAndDecodeSingleUrl(
          cand.u,
          cand.f || 'srt',
          'UTF-8',
          effectiveSe,
          effectiveEp,
          candidateTimeoutMs,
          1
        );
        const accepted = acceptSubtitle(srt, cand.u);
        if (accepted) return accepted;
      } catch {
        // continue
      }
    }

    // If primary was dl.subdl.com (or searchCache had no osv3 candidates yet) and we know imdbId, rescue via Stremio OpenSubtitles v3 (searchWyzie)
    let osv3Results: RawSubtitleResult[] = [];
    if (effectiveImdbId && (payload.u.includes('dl.subdl.com') || cachedCtx.sameLangCandidates.length === 0)) {
      try {
        osv3Results = await searchWyzie(
          {
            type: queryType,
            imdbId: effectiveImdbId,
            season: effectiveSe,
            episode: effectiveEp,
            languages: Array.from(new Set([...rescueLangs, 'eng']))
          },
          Math.min(timeoutMs, 4000)
        );
      } catch {
        // ignore osv3 rescue error
      }

      const osv3SameLang = osv3Results
        .filter((r) => rescueLangs.includes(r.lang) && !seenUrls.has(r.downloadUrl) && !isDeadSubtitleUrl(r.downloadUrl))
        .slice(0, 4);
      for (const cand of osv3SameLang) {
        if (seenUrls.has(cand.downloadUrl)) continue;
        seenUrls.add(cand.downloadUrl);
        try {
          const srt = await downloadAndDecodeSingleUrl(
            cand.downloadUrl,
            cand.format || 'srt',
            'UTF-8',
            effectiveSe,
            effectiveEp,
            candidateTimeoutMs,
            1
          );
          const accepted = acceptSubtitle(srt, cand.downloadUrl);
          if (accepted) return accepted;
        } catch {
          // try next osv3 candidate
        }
      }
    }

    // Last-resort on-demand rescue via server-level SUBDL_API_KEY when all subs5.strem.io candidates failed (e.g. HTTP 469) and dl.subdl.com is not rate-limited
    const fallbackSubdlKey = process.env.SUBDL_API_KEY?.trim();
    let subdlResults: RawSubtitleResult[] = [];
    if (fallbackSubdlKey && effectiveImdbId && !isSubdlDownloadRateLimited() && !payload.u.includes('dl.subdl.com')) {
      const combinedQueryLangs = Array.from(new Set([...rescueLangs, 'eng']));
      try {
        subdlResults = await searchSubdl(
          {
            type: queryType,
            imdbId: effectiveImdbId,
            season: effectiveSe,
            episode: effectiveEp,
            languages: combinedQueryLangs
          },
          fallbackSubdlKey,
          Math.min(timeoutMs, 6000)
        );
      } catch {
        // ignore SubDL rescue error
      }

      // If imdbId + season/episode returned 0 results and we have a release title (e.g. anthology docuseries like Untold), try film_name once
      if (subdlResults.length === 0 && cachedCtx.releaseName) {
        const cleanTitle = extractCleanTitleFromRelease(cachedCtx.releaseName);
        if (cleanTitle) {
          const titleVariants = Array.from(
            new Set([cleanTitle, cleanTitle.replace(/\band\b/gi, '&')])
          );
          for (const variant of titleVariants) {
            try {
              subdlResults = await searchSubdlByFilmName(
                variant,
                fallbackSubdlKey,
                Math.min(timeoutMs, 6000),
                effectiveSe,
                effectiveEp
              );
              if (subdlResults.length > 0) break;
            } catch {
              // ignore
            }
          }
        }
      }

      const rescueCandidates = subdlResults
        .filter((r) => rescueLangs.includes(r.lang) && !seenUrls.has(r.downloadUrl))
        .slice(0, 4);
      for (const cand of rescueCandidates) {
        if (seenUrls.has(cand.downloadUrl)) continue;
        seenUrls.add(cand.downloadUrl);
        try {
          const srt = await downloadAndDecodeSingleUrl(
            cand.downloadUrl,
            cand.format,
            'UTF-8',
            effectiveSe,
            effectiveEp,
            candidateTimeoutMs,
            1
          );
          const accepted = acceptSubtitle(srt, cand.downloadUrl);
          if (accepted) return accepted;
        } catch {
          // try next SubDL rescue candidate
        }
      }
    }

    // If all native-language files are dead/missing/rate-limited,
    // rescue via English or any available OSv3 / SubDL subtitle and auto-translate if needed
    if (effectiveImdbId) {
      const crossLangPool: Array<{ u: string; f?: string; lang: string }> = [
        ...(targetLang !== 'eng'
          ? cachedCtx.engCandidates.slice(0, 2).map((c) => ({ ...c, lang: 'eng' }))
          : [])
      ];
      const engOsv3 =
        targetLang !== 'eng'
          ? osv3Results.filter((r) => r.lang === 'eng' && !isDeadSubtitleUrl(r.downloadUrl))
          : [];
      const otherOsv3 = osv3Results.filter(
        (r) => r.lang !== 'eng' && !rescueLangs.includes(r.lang) && !isDeadSubtitleUrl(r.downloadUrl)
      );
      for (const r of [...engOsv3, ...otherOsv3].slice(0, 3)) {
        if (!seenUrls.has(r.downloadUrl)) {
          crossLangPool.push({ u: r.downloadUrl, f: r.format, lang: r.lang });
        }
      }
      if (!isSubdlDownloadRateLimited()) {
        const engSubdl = subdlResults.filter((r) => r.lang === 'eng');
        const otherSubdl = subdlResults.filter(
          (r) => r.lang !== 'eng' && !rescueLangs.includes(r.lang)
        );
        for (const r of [...engSubdl, ...otherSubdl].slice(0, 3)) {
          if (!seenUrls.has(r.downloadUrl)) {
            crossLangPool.push({ u: r.downloadUrl, f: r.format, lang: r.lang });
          }
        }
      }

      for (const cand of crossLangPool) {
        if (seenUrls.has(cand.u)) continue;
        seenUrls.add(cand.u);
        try {
          const rawSrt = await downloadAndDecodeSingleUrl(
            cand.u,
            cand.f || 'srt',
            'UTF-8',
            effectiveSe,
            effectiveEp,
            candidateTimeoutMs,
            1
          );
          if (options?.allowAnyLangRescue || cand.lang === targetLang) {
            metrics.recordSubtitleDownload(classifySubtitleProvider(cand.u));
            subtitleContentCache.set(cacheKey, rawSrt);
            return rawSrt;
          }
          const translated = await translateSrtContent({
            srtContent: rawSrt,
            fromLang: cand.lang,
            toLang: targetLang,
            aiProvider: 'gemini'
          });
          if (translated.trim()) {
            const trQa = inspectTranslationQuality(rawSrt, translated, cand.lang, targetLang);
            if (trQa.ok) {
              if (firstBadMeta) {
                metrics.recordQaRescue(firstBadMeta.provider, firstBadMeta.issues);
              }
              metrics.recordSubtitleDownload(classifySubtitleProvider(cand.u));
              subtitleContentCache.set(cacheKey, translated);
              return translated;
            }
            if (!firstBadSrt) {
              firstBadSrt = translated;
            }
          }
        } catch {
          // try next candidate
        }
      }
    }

    if (firstBadSrt) {
      return firstBadSrt;
    }

    const isRateLimitErr = primaryError?.message?.includes('HTTP 429');
    const isBillingErr = primaryError?.message?.includes('HTTP 402');
    if (
      !isSubdlFallbackCoolingDown() &&
      !isSubdlDownloadRateLimited() &&
      !isRateLimitErr &&
      !isBillingErr
    ) {
      // Negative-cache unrecoverable fetch for 2 minutes to absorb client retry bursts without locking out the title
      deadUrlCache.set(cacheKey, true, 2 * 60 * 1000);
    }
    throw primaryError || new Error('Subtitle fetch failed');
  })();

  inFlightFetches.set(cacheKey, job);
  try {
    return await job;
  } finally {
    inFlightFetches.delete(cacheKey);
  }
}
