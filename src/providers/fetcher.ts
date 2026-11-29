import { ProxyTokenPayload, RawSubtitleResult } from '../types';
import { deadUrlCache, searchCache, subtitleContentCache } from '../cache';
import { toIso639_2 } from '../languages';
import {
  decodeSubtitleBuffer,
  extractSubtitleFromZip,
  isZipBuffer,
  normalizeToSrt
} from '../subtitleConverter';
import { resolveOpenSubtitlesDownloadUrl } from './opensubtitles';
import {
  isSubdlFallbackCoolingDown,
  searchSubdl,
  searchSubdlByFilmName
} from './subdl';
import { translateSrtContent } from '../ai/multimodal';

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
  hintLang?: string
): CachedUrlContext {
  let imdbId: string | undefined;
  let season: number | undefined;
  let episode: number | undefined;
  let detectedLang = hintLang;
  let releaseName: string | undefined;
  const sameLangCandidates: Array<{ u: string; f?: string }> = [];
  const engCandidates: Array<{ u: string; f?: string }> = [];

  const entries = searchCache.entries();
  // First pass: find imdbId/season/episode/lang for targetUrl
  for (const [key, val] of entries) {
    if (!Array.isArray(val)) continue;
    if (!key.startsWith('osv3-raw:') && !key.startsWith('raw:')) continue;

    for (const item of val as Array<Record<string, unknown>>) {
      const itemUrl = String(item.downloadUrl || item.url || '');
      if (itemUrl === targetUrl) {
        if (!detectedLang && typeof item.lang === 'string') {
          detectedLang = toIso639_2(item.lang);
        }
        if (!releaseName) {
          const rel = item.releaseName || item.movieReleaseName || item.subtitleFileName;
          if (typeof rel === 'string' && rel.trim()) {
            releaseName = rel.trim();
          }
        }
        if (key.startsWith('raw:')) {
          // raw:<type>:<imdbId>:<season>:<episode>:...
          const parts = key.split(':');
          if (parts[2]) imdbId = parts[2];
          if (parts[3]) season = Number(parts[3]);
          if (parts[4]) episode = Number(parts[4]);
        } else if (key.startsWith('osv3-raw:')) {
          // osv3-raw:<type>:<imdbId>[:<season>:<episode>]:<hash>
          const parts = key.split(':');
          if (parts[2]) imdbId = parts[2];
          if (parts.length >= 6 && parts[3] && parts[4]) {
            season = Number(parts[3]);
            episode = Number(parts[4]);
          }
        }
        break;
      }
    }
    if (imdbId) break;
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

  for (const [key, val] of entries) {
    if (!Array.isArray(val)) continue;
    if (!key.includes(imdbId)) continue;
    if (
      season !== undefined &&
      episode !== undefined &&
      !key.includes(`:${season}:${episode}:`)
    ) {
      continue;
    }

    for (const item of val as Array<Partial<RawSubtitleResult> & { url?: string; movieReleaseName?: string; subtitleFileName?: string }>) {
      if (!releaseName) {
        const rel = item.releaseName || item.movieReleaseName || item.subtitleFileName;
        if (typeof rel === 'string' && rel.trim()) {
          releaseName = rel.trim();
        }
      }
      const u = String(item.downloadUrl || item.url || '');
      if (!u || u.startsWith('os://') || deadUrlCache.get(u)) continue;
      const itemLang = item.lang ? toIso639_2(String(item.lang)) : '';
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
  }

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
  timeoutMs: number
): Promise<string> {
  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${parsedUrl.protocol}`);
  }
  if (parsedUrl.hostname === 'dl.subdl.com') {
    parsedUrl.search = '';
  }
  const cleanUrl = parsedUrl.toString();

  if (deadUrlCache.get(cleanUrl)) {
    throw new Error('Upstream subtitle fetch failed with HTTP 469 (cached dead URL)');
  }

  let lastErr: Error | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(cleanUrl, {
        headers: {
          'User-Agent': 'StremioMultimodalSubtitles/1.0',
          Accept: '*/*'
        },
        signal: controller.signal
      });

      if (!res.ok) {
        if (res.status === 404 || res.status === 410 || res.status === 469) {
          deadUrlCache.set(cleanUrl, true);
        }
        const err = new Error(`Upstream subtitle fetch failed with HTTP ${res.status}`);
        if ((res.status === 429 || res.status >= 500) && attempt === 0) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, res.status === 429 ? 650 : 250));
          continue;
        }
        throw err;
      }

      const arrayBuf = await res.arrayBuffer();
      let buffer: Buffer = Buffer.from(arrayBuf);
      let effectiveFormat = formatHint;

      if (effectiveFormat === 'zip' || isZipBuffer(buffer)) {
        const extracted = extractSubtitleFromZip(buffer, se, ep);
        if (!extracted) {
          throw new Error('No valid subtitle file found inside ZIP archive');
        }
        buffer = extracted.buffer;
        const extMatch = extracted.filename.match(/\.(srt|vtt|ass|ssa|sub)$/i);
        effectiveFormat = extMatch ? extMatch[1].toLowerCase() : 'srt';
      }

      const decoded = decodeSubtitleBuffer(buffer, encodingHint);
      const srt = normalizeToSrt(decoded, effectiveFormat);
      if (!srt.trim()) {
        throw new Error('Decoded subtitle content is empty');
      }

      return srt;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      const isRetryable =
        attempt === 0 &&
        !/HTTP 4(?!29)\d\d/.test(lastErr.message) &&
        !lastErr.message.includes('cached dead URL') &&
        !lastErr.message.includes('ZIP archive');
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

export async function fetchAndNormalizeSubtitle(
  payload: ProxyTokenPayload,
  timeoutMs = 12000,
  options?: { allowAnyLangRescue?: boolean }
): Promise<string> {
  const cacheKey = `sub:${payload.u}:${payload.se ?? ''}:${payload.ep ?? ''}`;
  const cached = subtitleContentCache.get(cacheKey);
  if (cached) return cached;

  if (deadUrlCache.get(cacheKey)) {
    throw new Error('Upstream subtitle fetch failed with HTTP 469 (cached dead URL)');
  }

  const existing = inFlightFetches.get(cacheKey);
  if (existing) return existing;

  const job = (async (): Promise<string> => {
    let primaryError: Error | undefined;

    try {
      let targetUrl = payload.u;
      if (targetUrl.startsWith('os://')) {
        const fileId = targetUrl.replace(/^os:\/\//, '');
        const resolved = await resolveOpenSubtitlesDownloadUrl(
          fileId,
          payload.osKey,
          Math.min(timeoutMs, 6000)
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
        timeoutMs
      );
      subtitleContentCache.set(cacheKey, srt);
      return srt;
    } catch (err) {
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
          timeoutMs
        );
        subtitleContentCache.set(cacheKey, srt);
        return srt;
      } catch (fbErr) {
        if (!primaryError) {
          primaryError = fbErr instanceof Error ? fbErr : new Error(String(fbErr));
        }
      }
    }

    // Recover context (imdbId, season, episode, lang, and other cached candidates) even for older tokens without payload.id
    const cachedCtx = lookupUrlContextInSearchCache(payload.u, payload.l);
    const effectiveImdbId = payload.id || cachedCtx.imdbId;
    const effectiveSe = payload.se ?? cachedCtx.season;
    const effectiveEp = payload.ep ?? cachedCtx.episode;
    const targetLang = payload.l || cachedCtx.lang || 'eng';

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
          timeoutMs
        );
        subtitleContentCache.set(cacheKey, srt);
        return srt;
      } catch {
        // continue
      }
    }

    // Last-resort on-demand rescue via server-level SUBDL_API_KEY when all subs5.strem.io candidates failed (e.g. HTTP 469)
    const fallbackSubdlKey = process.env.SUBDL_API_KEY?.trim();
    if (fallbackSubdlKey && effectiveImdbId) {
      const rescueLangs =
        targetLang === 'pob' || targetLang === 'por' ? ['pob', 'por'] : [targetLang];
      const queryType = effectiveSe !== undefined || effectiveEp !== undefined ? 'series' : 'movie';
      const combinedQueryLangs = Array.from(new Set([...rescueLangs, 'eng']));
      let subdlResults: RawSubtitleResult[] = [];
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
            timeoutMs
          );
          subtitleContentCache.set(cacheKey, srt);
          return srt;
        } catch {
          // try next SubDL rescue candidate
        }
      }

      // If targetLang !== 'eng' (or allowAnyLangRescue is set for /translate) and all native-language files are dead/missing,
      // rescue via English or any available SubDL subtitle and auto-translate if needed
      if (targetLang !== 'eng' || options?.allowAnyLangRescue) {
        const crossLangPool: Array<{ u: string; f?: string; lang: string }> = [
          ...cachedCtx.engCandidates.slice(0, 2).map((c) => ({ ...c, lang: 'eng' }))
        ];
        const engSubdl = subdlResults.filter((r) => r.lang === 'eng');
        const otherSubdl = subdlResults.filter(
          (r) => r.lang !== 'eng' && !rescueLangs.includes(r.lang)
        );
        for (const r of [...engSubdl, ...otherSubdl].slice(0, 3)) {
          if (!seenUrls.has(r.downloadUrl)) {
            crossLangPool.push({ u: r.downloadUrl, f: r.format, lang: r.lang });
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
              timeoutMs
            );
            if (options?.allowAnyLangRescue || cand.lang === targetLang) {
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
              subtitleContentCache.set(cacheKey, translated);
              return translated;
            }
          } catch {
            // try next candidate
          }
        }
      }
    }

    if (!isSubdlFallbackCoolingDown()) {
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
