import crypto from 'crypto';
import { RawSubtitleResult, SubtitleQuery } from '../types';
import { toIso639_1, toIso639_2 } from '../languages';
import { searchCache } from '../cache';
import { classifyProviderErrorReason, metrics } from '../metrics';
import { scoreReleaseMatch } from './releaseScorer';

interface OpenSubtitlesFile {
  file_id?: number;
  file_name?: string;
}

interface OpenSubtitlesAttributes {
  subtitle_id?: string;
  language?: string;
  download_count?: number;
  hearing_impaired?: boolean;
  moviehash_match?: boolean;
  release?: string;
  files?: OpenSubtitlesFile[];
}

interface OpenSubtitlesItem {
  id?: string;
  attributes?: OpenSubtitlesAttributes;
}

interface OpenSubtitlesSearchResponse {
  data?: OpenSubtitlesItem[];
}

const OS_API_BASE = process.env.OPENSUBTITLES_API_URL || 'https://api.opensubtitles.com/api/v1';
const USER_AGENT = 'StremioMultimodalSubtitles v1.0.0';

const MAX_KEY_CACHE_ENTRIES = 1000;
const invalidOsKeys = new Map<string, number>();
const rateLimitedOsKeys = new Map<string, number>();

function setBoundedKeyExpiry(map: Map<string, number>, keyHash: string, expiresAt: number): void {
  const now = Date.now();
  if (map.size >= MAX_KEY_CACHE_ENTRIES) {
    for (const [k, until] of map) {
      if (now >= until) map.delete(k);
    }
    if (map.size >= MAX_KEY_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.set(keyHash, expiresAt);
}
const inFlightOsSearches = new Map<string, Promise<RawSubtitleResult[]>>();

function hashKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

function isKeyBlocked(map: Map<string, number>, keyHash: string): boolean {
  if (process.env.NODE_ENV === 'test') return false;
  const until = map.get(keyHash);
  if (!until) return false;
  if (Date.now() >= until) {
    map.delete(keyHash);
    return false;
  }
  return true;
}

export async function searchOpenSubtitles(
  query: SubtitleQuery,
  apiKey?: string,
  timeoutMs = 7000
): Promise<RawSubtitleResult[]> {
  const cleanKey = apiKey?.trim();
  if (!cleanKey || !query.imdbId || !/^(?:tt)?\d+$/i.test(query.imdbId.trim())) {
    return [];
  }

  const numericImdb = parseInt(query.imdbId.replace(/^tt/i, ''), 10);
  if (Number.isNaN(numericImdb) || numericImdb <= 0) return [];

  const keyHash = hashKey(cleanKey);
  if (isKeyBlocked(invalidOsKeys, keyHash) || isKeyBlocked(rateLimitedOsKeys, keyHash)) {
    return [];
  }

  const iso1Langs = new Set(query.languages.map((l) => toIso639_1(l).toLowerCase()));
  if (query.languages.includes('pob') || query.languages.includes('por')) {
    iso1Langs.add('pt-br');
    iso1Langs.add('pt-pt');
  }
  if (query.languages.includes('zho')) {
    iso1Langs.add('zh-cn');
    iso1Langs.add('zh-tw');
    iso1Langs.add('ze');
    iso1Langs.add('zh-ca');
  }
  if (query.languages.includes('spa')) {
    iso1Langs.add('es');
    iso1Langs.add('ea');
    iso1Langs.add('sp');
  }

  const sortedLangs = Array.from(iso1Langs).sort().join(',');
  const cleanHash =
    query.videoHash && /^[0-9a-f]{16}$/i.test(query.videoHash.trim())
      ? query.videoHash.trim().toLowerCase()
      : undefined;

  // OpenSubtitles Cloudflare cache requires query parameter keys AND language codes sorted alphabetically to avoid 301 redirects
  const rawEntries: Array<[string, string]> = [['languages', sortedLangs]];
  if (query.type === 'series' && query.season !== undefined && query.episode !== undefined) {
    rawEntries.push(['episode_number', String(query.episode)]);
    rawEntries.push(['parent_imdb_id', String(numericImdb)]);
    rawEntries.push(['season_number', String(query.season)]);
  } else {
    rawEntries.push(['imdb_id', String(numericImdb)]);
  }
  if (cleanHash) {
    rawEntries.push(['moviehash', cleanHash]);
  }
  rawEntries.sort((a, b) => a[0].localeCompare(b[0]));
  const queryString = new URLSearchParams(rawEntries).toString();

  const cacheKey = `osv1-q:${queryString}`;
  const cached = searchCache.get(cacheKey) as RawSubtitleResult[] | undefined;
  if (cached !== undefined) {
    return cached;
  }

  const inFlightKey = `${keyHash}:${queryString}`;
  const existing = inFlightOsSearches.get(inFlightKey);
  if (existing) {
    return existing;
  }

  const job = (async (): Promise<RawSubtitleResult[]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = Date.now();

    try {
      let res = await fetch(`${OS_API_BASE}/subtitles?${queryString}`, {
        headers: {
          'Api-Key': cleanKey,
          'User-Agent': USER_AGENT,
          Accept: 'application/json'
        },
        signal: controller.signal
      });

      if (res.status === 429 && !controller.signal.aborted) {
        await new Promise((r) => setTimeout(r, 600));
        if (!controller.signal.aborted) {
          res = await fetch(`${OS_API_BASE}/subtitles?${queryString}`, {
            headers: {
              'Api-Key': cleanKey,
              'User-Agent': USER_AGENT,
              Accept: 'application/json'
            },
            signal: controller.signal
          });
        }
      }

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          // Invalid or unauthorized user BYOK key: cache for 6h and do not count user config typos as upstream provider outages
          setBoundedKeyExpiry(invalidOsKeys, keyHash, Date.now() + 6 * 60 * 60 * 1000);
          return [];
        }
        if (res.status === 429) {
          setBoundedKeyExpiry(rateLimitedOsKeys, keyHash, Date.now() + 30 * 1000);
        }
        metrics.recordProviderCall(
          'opensubtitles',
          Date.now() - t0,
          0,
          true,
          classifyProviderErrorReason(res.status),
          res.status
        );
        return [];
      }

      const json = (await res.json()) as OpenSubtitlesSearchResponse;
      if (!Array.isArray(json.data)) {
        metrics.recordProviderCall('opensubtitles', Date.now() - t0, 0, false);
        searchCache.set(cacheKey, [], 15 * 60 * 1000);
        return [];
      }
      metrics.recordProviderCall('opensubtitles', Date.now() - t0, json.data.length, false);

      const results: RawSubtitleResult[] = [];
      const langCounts = new Map<string, number>();
      for (let i = 0; i < json.data.length; i++) {
        const item = json.data[i];
        const attrs = item.attributes;
        if (!attrs || !attrs.language || !Array.isArray(attrs.files) || attrs.files.length === 0) {
          continue;
        }

        const file = attrs.files[0];
        if (!file.file_id) continue;

        const lang = toIso639_2(attrs.language);
        const iso1 = toIso639_1(lang);
        const langIdx = langCounts.get(lang) || 0;
        langCounts.set(lang, langIdx + 1);

        const hashMatch = Boolean(attrs.moviehash_match);
        const releaseName = attrs.release || file.file_name;

        let score = 68 - Math.min(langIdx, 30);
        if (hashMatch) score += 50;
        score += scoreReleaseMatch(query.filename, releaseName);

        results.push({
          id: `os-${file.file_id}-${lang}`,
          provider: 'opensubtitles',
          downloadUrl: `os://${file.file_id}`,
          lang,
          iso639_1: iso1,
          format: 'srt',
          encoding: 'UTF-8',
          releaseName,
          hearingImpaired: Boolean(attrs.hearing_impaired),
          hashMatch,
          score
        });
      }

      searchCache.set(cacheKey, results, results.length > 0 ? undefined : 15 * 60 * 1000);
      return results;
    } catch (err) {
      metrics.recordProviderCall(
        'opensubtitles',
        Date.now() - t0,
        0,
        true,
        controller.signal.aborted ? 'timeout' : classifyProviderErrorReason(err)
      );
      return [];
    } finally {
      clearTimeout(timer);
    }
  })();

  inFlightOsSearches.set(inFlightKey, job);
  try {
    return await job;
  } finally {
    inFlightOsSearches.delete(inFlightKey);
  }
}

export async function resolveOpenSubtitlesDownloadUrl(
  fileId: string,
  apiKey?: string,
  timeoutMs = 7000
): Promise<string | null> {
  const key = (apiKey || process.env.OPENSUBTITLES_API_KEY)?.trim();
  if (!key) return null;

  const keyHash = hashKey(key);
  if (isKeyBlocked(invalidOsKeys, keyHash) || isKeyBlocked(rateLimitedOsKeys, keyHash)) {
    return null;
  }

  const resolvedCacheKey = `osv1-dl:${keyHash}:${fileId}`;
  const cachedLink = searchCache.get(resolvedCacheKey) as string | undefined;
  if (cachedLink) return cachedLink;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${OS_API_BASE}/download`, {
      method: 'POST',
      headers: {
        'Api-Key': key,
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ file_id: Number(fileId) }),
      signal: controller.signal
    });

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        setBoundedKeyExpiry(invalidOsKeys, keyHash, Date.now() + 6 * 60 * 60 * 1000);
      } else if (res.status === 429) {
        setBoundedKeyExpiry(rateLimitedOsKeys, keyHash, Date.now() + 30 * 1000);
      }
      return null;
    }
    const data = (await res.json()) as { link?: string };
    if (data.link) {
      searchCache.set(resolvedCacheKey, data.link, 2 * 60 * 60 * 1000);
    }
    return data.link || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
