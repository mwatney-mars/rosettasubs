import { ProxyTokenPayload } from '../types';
import { deadUrlCache, subtitleContentCache } from '../cache';
import {
  decodeSubtitleBuffer,
  extractSubtitleFromZip,
  isZipBuffer,
  normalizeToSrt
} from '../subtitleConverter';
import { resolveOpenSubtitlesDownloadUrl } from './opensubtitles';
import { searchSubdl } from './subdl';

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
  timeoutMs = 12000
): Promise<string> {
  const cacheKey = `sub:${payload.u}:${payload.se ?? ''}:${payload.ep ?? ''}`;
  const cached = subtitleContentCache.get(cacheKey);
  if (cached) return cached;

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

    // Last-resort on-demand rescue via server-level SUBDL_API_KEY when all subs5.strem.io candidates failed (e.g. HTTP 469)
    const fallbackSubdlKey = process.env.SUBDL_API_KEY?.trim();
    if (fallbackSubdlKey && payload.id) {
      const targetLang = payload.l || 'eng';
      const rescueLangs =
        targetLang === 'pob' || targetLang === 'por' ? ['pob', 'por'] : [targetLang];
      const queryType = payload.se !== undefined || payload.ep !== undefined ? 'series' : 'movie';
      try {
        const subdlResults = await searchSubdl(
          {
            type: queryType,
            imdbId: payload.id,
            season: payload.se,
            episode: payload.ep,
            languages: rescueLangs
          },
          fallbackSubdlKey,
          Math.min(timeoutMs, 6000)
        );
        const rescueCandidates = subdlResults
          .filter((r) => rescueLangs.includes(r.lang) && !seenUrls.has(r.downloadUrl))
          .slice(0, 2);
        for (const cand of rescueCandidates) {
          if (seenUrls.has(cand.downloadUrl)) continue;
          seenUrls.add(cand.downloadUrl);
          try {
            const srt = await downloadAndDecodeSingleUrl(
              cand.downloadUrl,
              cand.format,
              'UTF-8',
              payload.se,
              payload.ep,
              timeoutMs
            );
            subtitleContentCache.set(cacheKey, srt);
            return srt;
          } catch {
            // try next SubDL rescue candidate
          }
        }
      } catch {
        // ignore SubDL rescue error and throw original error
      }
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
