import { RawSubtitleResult, SubtitleQuery } from '../types';
import { toIso639_1, toIso639_2, toSubdlCode } from '../languages';
import { searchCache } from '../cache';
import { metrics } from '../metrics';
import { scoreReleaseMatch } from './releaseScorer';

interface SubdlSubtitleItem {
  release_name?: string;
  name?: string;
  lang?: string;
  language?: string;
  url?: string;
  hi?: boolean;
  season?: number | null;
  episode?: number | null;
  episode_from?: number | null;
  episode_end?: number | null;
  full_season?: boolean;
}

interface SubdlResponse {
  status?: boolean;
  subtitles?: SubdlSubtitleItem[];
}

const SUBDL_API_BASE = process.env.SUBDL_API_URL || 'https://api.subdl.com/api/v1/subtitles';
const SUBDL_DL_BASE = process.env.SUBDL_DL_URL || 'https://dl.subdl.com';

let subdlFallbackCooldownUntil = 0;
let subdlDownloadRateLimitedUntil = 0;

export function isSubdlFallbackCoolingDown(): boolean {
  return Date.now() < subdlFallbackCooldownUntil;
}

export function isSubdlDownloadRateLimited(): boolean {
  return Date.now() < subdlDownloadRateLimitedUntil;
}

export function markSubdlDownloadRateLimited(retryAfterSeconds?: number): void {
  if (process.env.NODE_ENV === 'test') return;
  const durationMs =
    retryAfterSeconds && retryAfterSeconds > 0
      ? Math.min(retryAfterSeconds * 1000, 6 * 3600 * 1000)
      : 15 * 60 * 1000;
  subdlDownloadRateLimitedUntil = Date.now() + durationMs;
}

export async function searchSubdl(
  query: SubtitleQuery,
  apiKey?: string,
  timeoutMs = 7000
): Promise<RawSubtitleResult[]> {
  if (!apiKey || !query.imdbId) return [];

  const sharedKey = `subdl-shared:${query.type}:${query.imdbId}:${query.season ?? ''}:${query.episode ?? ''}`;
  const isServerFallbackKey = apiKey === process.env.SUBDL_API_KEY?.trim();
  const subdlLangs = new Set(query.languages.map((l) => toSubdlCode(l)));
  if (query.languages.includes('pob') || query.languages.includes('por')) {
    subdlLangs.add('BR_PT');
    subdlLangs.add('PT');
  }
  if (query.languages.includes('zho')) {
    subdlLangs.add('ZH');
    subdlLangs.add('ZH_BG');
  }
  const langParam = Array.from(subdlLangs).sort().join(',');
  const exactQueryKey = `subdl-q:${query.type}:${query.imdbId}:${query.season ?? ''}:${query.episode ?? ''}:${langParam}`;

  if (isServerFallbackKey) {
    const cachedExact = searchCache.get(exactQueryKey) as RawSubtitleResult[] | undefined;
    if (cachedExact !== undefined) {
      return cachedExact;
    }
    const cachedShared = searchCache.get(sharedKey) as RawSubtitleResult[] | undefined;
    if (cachedShared && cachedShared.length > 0) {
      if (query.languages.length === 0) {
        return cachedShared;
      }
      const requestedSet = new Set(query.languages);
      const matching = cachedShared.filter((r) => requestedSet.has(r.lang));
      if (matching.length > 0) {
        return cachedShared;
      }
    }
    if (isSubdlFallbackCoolingDown()) {
      return cachedShared || [];
    }
  }

  const params = new URLSearchParams({
    api_key: apiKey,
    imdb_id: query.imdbId.startsWith('tt') ? query.imdbId : `tt${query.imdbId}`,
    type: query.type === 'series' ? 'tv' : 'movie',
    subs_per_page: '30'
  });
  if (langParam) {
    params.set('languages', langParam);
  }

  if (query.type === 'series' && query.season !== undefined && query.episode !== undefined) {
    params.set('season_number', String(query.season));
    params.set('episode_number', String(query.episode));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();

  try {
    let res = await fetch(`${SUBDL_API_BASE}?${params.toString()}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'StremioMultimodalSubtitles/1.0'
      },
      signal: controller.signal
    });

    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 850));
      res = await fetch(`${SUBDL_API_BASE}?${params.toString()}`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'StremioMultimodalSubtitles/1.0'
        },
        signal: controller.signal
      });
    }

    if (!res.ok) {
      if (isServerFallbackKey) {
        if (res.status === 429) {
          subdlFallbackCooldownUntil = Date.now() + 20 * 1000;
        } else if (res.status === 403) {
          subdlFallbackCooldownUntil = Date.now() + 5 * 60 * 1000;
        }
      }
      metrics.recordProviderCall('subdl', Date.now() - t0, 0, true);
      return [];
    }

    const json = (await res.json()) as SubdlResponse;
    if (!json.status || !Array.isArray(json.subtitles)) {
      metrics.recordProviderCall('subdl', Date.now() - t0, 0, false);
      searchCache.set(exactQueryKey, []);
      return [];
    }
    metrics.recordProviderCall('subdl', Date.now() - t0, json.subtitles.length, false);

    const results: RawSubtitleResult[] = [];
    const langCounts = new Map<string, number>();
    for (let i = 0; i < json.subtitles.length; i++) {
      const sub = json.subtitles[i];
      if (!sub.url) continue;

      const cleanUrlPath = sub.url.split('?')[0];
      if (!cleanUrlPath || /\.rar$/i.test(cleanUrlPath)) continue;

      const rawLang = sub.language || sub.lang || 'english';
      const lang = toIso639_2(rawLang);
      const iso1 = toIso639_1(lang);
      const langIdx = langCounts.get(lang) || 0;
      langCounts.set(lang, langIdx + 1);

      const downloadUrl = cleanUrlPath.startsWith('http')
        ? cleanUrlPath
        : `${SUBDL_DL_BASE}${cleanUrlPath.startsWith('/') ? '' : '/'}${cleanUrlPath}`;

      const releaseName = sub.release_name || sub.name;
      let score = 68 - Math.min(langIdx, 30);
      score += scoreReleaseMatch(query.filename, releaseName);

      if (query.type === 'series' && query.episode !== undefined) {
        if (sub.episode === query.episode) {
          score += 8;
        } else if (typeof sub.episode === 'number' && sub.episode !== query.episode && !sub.episode_end) {
          score -= 35;
        }
        const combinedName = `${sub.name || ''} ${sub.release_name || ''}`;
        const epMatch = combinedName.match(/S\d{1,2}E(\d{1,3})\b/i);
        if (epMatch) {
          const parsedEp = Number(epMatch[1]);
          if (parsedEp === query.episode) {
            score += 6;
          } else {
            score -= 40;
          }
        }
      }

      results.push({
        id: `subdl-${i}-${lang}`,
        provider: 'subdl',
        downloadUrl,
        lang,
        iso639_1: iso1,
        format: downloadUrl.toLowerCase().endsWith('.zip') ? 'zip' : 'srt',
        encoding: 'UTF-8',
        releaseName,
        hearingImpaired: Boolean(sub.hi),
        hashMatch: false,
        score
      });
    }

    results.sort((a, b) => b.score - a.score);
    searchCache.set(exactQueryKey, results);

    if (results.length > 0) {
      const prev = (searchCache.get(sharedKey) as RawSubtitleResult[] | undefined) || [];
      const seen = new Set(prev.map((p) => p.downloadUrl));
      const merged = [...prev];
      for (const r of results) {
        if (!seen.has(r.downloadUrl)) {
          seen.add(r.downloadUrl);
          merged.push(r);
        }
      }
      searchCache.set(sharedKey, merged);
    }

    return results;
  } catch {
    metrics.recordProviderCall('subdl', Date.now() - t0, 0, true);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function searchSubdlByFilmName(
  filmName: string,
  apiKey?: string,
  timeoutMs = 6000,
  season?: number,
  episode?: number
): Promise<RawSubtitleResult[]> {
  const cleanTitle = filmName.trim();
  if (!apiKey || cleanTitle.length < 3) return [];

  const exactKey = `subdl-film:${cleanTitle.toLowerCase()}:${season ?? ''}:${episode ?? ''}`;
  const isServerFallbackKey = apiKey === process.env.SUBDL_API_KEY?.trim();
  if (isServerFallbackKey) {
    const cached = searchCache.get(exactKey) as RawSubtitleResult[] | undefined;
    if (cached !== undefined) return cached;
    if (isSubdlFallbackCoolingDown()) return [];
  }

  const params = new URLSearchParams({
    api_key: apiKey,
    film_name: cleanTitle,
    subs_per_page: '30'
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();

  try {
    let res = await fetch(`${SUBDL_API_BASE}?${params.toString()}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'StremioMultimodalSubtitles/1.0'
      },
      signal: controller.signal
    });

    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 850));
      res = await fetch(`${SUBDL_API_BASE}?${params.toString()}`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'StremioMultimodalSubtitles/1.0'
        },
        signal: controller.signal
      });
    }

    if (!res.ok) {
      if (isServerFallbackKey) {
        if (res.status === 429) {
          subdlFallbackCooldownUntil = Date.now() + 20 * 1000;
        } else if (res.status === 403) {
          subdlFallbackCooldownUntil = Date.now() + 5 * 60 * 1000;
        }
      }
      metrics.recordProviderCall('subdl', Date.now() - t0, 0, true);
      return [];
    }

    const json = (await res.json()) as SubdlResponse;
    if (!json.status || !Array.isArray(json.subtitles)) {
      metrics.recordProviderCall('subdl', Date.now() - t0, 0, false);
      searchCache.set(exactKey, []);
      return [];
    }
    metrics.recordProviderCall('subdl', Date.now() - t0, json.subtitles.length, false);

    const results: RawSubtitleResult[] = [];
    for (let i = 0; i < json.subtitles.length; i++) {
      const sub = json.subtitles[i];
      if (!sub.url) continue;
      if (
        episode !== undefined &&
        typeof sub.episode === 'number' &&
        sub.episode > 0 &&
        sub.episode !== episode &&
        !sub.full_season
      ) {
        continue;
      }
      const combinedName = `${sub.name || ''} ${sub.release_name || ''}`;
      const epMatch = combinedName.match(/S(\d{1,2})E(\d{1,3})\b/i);
      if (epMatch && episode !== undefined) {
        const parsedSe = Number(epMatch[1]);
        const parsedEp = Number(epMatch[2]);
        if ((season !== undefined && parsedSe !== season) || parsedEp !== episode) {
          continue;
        }
      }

      const cleanUrlPath = sub.url.split('?')[0];
      if (!cleanUrlPath || /\.rar$/i.test(cleanUrlPath)) continue;

      const rawLang = sub.language || sub.lang || 'english';
      const lang = toIso639_2(rawLang);
      const iso1 = toIso639_1(lang);
      const downloadUrl = cleanUrlPath.startsWith('http')
        ? cleanUrlPath
        : `${SUBDL_DL_BASE}${cleanUrlPath.startsWith('/') ? '' : '/'}${cleanUrlPath}`;

      results.push({
        id: `subdl-fn-${i}-${lang}`,
        provider: 'subdl',
        downloadUrl,
        lang,
        iso639_1: iso1,
        format: downloadUrl.toLowerCase().endsWith('.zip') ? 'zip' : 'srt',
        encoding: 'UTF-8',
        releaseName: sub.release_name || sub.name,
        hearingImpaired: Boolean(sub.hi),
        hashMatch: false,
        score: 80 - Math.min(i, 25)
      });
    }

    searchCache.set(exactKey, results);
    return results;
  } catch {
    metrics.recordProviderCall('subdl', Date.now() - t0, 0, true);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
