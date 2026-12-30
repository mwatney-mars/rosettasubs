import { TTLCache } from '../cache';
import { getDefaultConfig } from '../config';
import { subtitleArchive } from '../subtitleArchive';
import { fetchAndNormalizeSubtitle, isDeadSubtitleUrl } from './fetcher';
import { fetchRawSubtitles } from './index';
import { isOsv3RateLimited } from './wyzie';

export interface NextEpisodePrefetchInput {
  imdbId: string;
  season: number;
  episode: number;
  lang: string;
}

const PREFETCH_DEDUPE_TTL_MS = 6 * 60 * 60 * 1000;
const PREFETCH_DEDUPE_MAX = 10_000;
const MAX_QUEUE_SIZE = 100;
const DEFAULT_DAILY_CAP = 500;
const DEFAULT_INTERVAL_MS = 1_000;

const seenPrefetches = new TTLCache<true>(PREFETCH_DEDUPE_TTL_MS, PREFETCH_DEDUPE_MAX);
const queue: NextEpisodePrefetchInput[] = [];
let draining = false;
let currentDayKey = '';
let dailyCount = 0;

function getDailyCap(): number {
  const raw = process.env.EP_PREFETCH_DAILY_CAP;
  if (raw === undefined || raw.trim() === '') return DEFAULT_DAILY_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_DAILY_CAP;
}

function getIntervalMs(): number {
  const raw = process.env.EP_PREFETCH_INTERVAL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_INTERVAL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_INTERVAL_MS;
}

function ensureDayCounter(): void {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== currentDayKey) {
    currentDayKey = today;
    dailyCount = 0;
  }
}

export function resetNextEpisodePrefetchForTest(): void {
  queue.length = 0;
  seenPrefetches.clear();
  draining = false;
  currentDayKey = '';
  dailyCount = 0;
}

async function runPrefetchItem(item: NextEpisodePrefetchInput): Promise<void> {
  if (isOsv3RateLimited()) return;
  const existing = subtitleArchive.findByMedia({
    imdbId: item.imdbId,
    season: item.season,
    episode: item.episode,
    lang: item.lang,
    limit: 1
  });
  if (existing.length > 0) return;

  const baseCfg = getDefaultConfig();
  const results = await fetchRawSubtitles(
    {
      type: 'series',
      imdbId: item.imdbId,
      season: item.season,
      episode: item.episode,
      languages: [item.lang]
    },
    {
      ...baseCfg,
      languages: [item.lang],
      providers: ['wyzie'],
      aiMode: 'off'
    }
  );
  const candidate = results.find(
    (r) => !r.downloadUrl.startsWith('archive://') && !isDeadSubtitleUrl(r.downloadUrl)
  );
  if (!candidate) return;

  await fetchAndNormalizeSubtitle(
    {
      u: candidate.downloadUrl,
      f: candidate.format,
      l: item.lang,
      id: item.imdbId,
      se: item.season,
      ep: item.episode,
      ...(candidate.releaseName ? { rn: candidate.releaseName.trim().slice(0, 100) } : {})
    },
    8000
  );
}

function drainQueue(): void {
  if (draining) return;
  draining = true;
  void (async () => {
    try {
      while (queue.length > 0) {
        ensureDayCounter();
        if (dailyCount >= getDailyCap() || isOsv3RateLimited()) {
          queue.length = 0;
          break;
        }
        const item = queue.shift()!;
        dailyCount++;
        try {
          await runPrefetchItem(item);
        } catch {
          // best-effort background prefetch
        }
        const delayMs = getIntervalMs();
        if (queue.length > 0 && delayMs > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, delayMs);
            t.unref();
          });
        }
      }
    } finally {
      draining = false;
    }
  })();
}

export function scheduleNextEpisodePrefetch(
  input: NextEpisodePrefetchInput,
  options?: { force?: boolean }
): boolean {
  if (!options?.force && (process.env.NODE_ENV === 'test' || process.env.EP_PREFETCH_ENABLED === 'false')) {
    return false;
  }
  const imdbId = input.imdbId?.trim().toLowerCase();
  const lang = input.lang?.trim().toLowerCase();
  const nextEp = input.episode;
  const season = input.season;
  if (!imdbId || !/^tt\d+$/i.test(imdbId) || !lang || !Number.isInteger(season) || season < 0 || !Number.isInteger(nextEp) || nextEp < 1) {
    return false;
  }

  ensureDayCounter();
  if (dailyCount >= getDailyCap() || queue.length >= MAX_QUEUE_SIZE || isOsv3RateLimited()) {
    return false;
  }

  const key = `${imdbId}:${season}:${nextEp}:${lang}`;
  if (seenPrefetches.get(key)) return false;
  seenPrefetches.set(key, true);

  const existing = subtitleArchive.findByMedia({
    imdbId,
    season,
    episode: nextEp,
    lang,
    limit: 1
  });
  if (existing.length > 0) return false;

  queue.push({ imdbId, season, episode: nextEp, lang });
  drainQueue();
  return true;
}
