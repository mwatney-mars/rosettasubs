import crypto from 'crypto';
import {
  AddonConfig,
  ProxyTokenPayload,
  RawSubtitleResult,
  StremioSubtitle,
  SubtitleQuery
} from '../types';
import { metrics, type SearchLatencyExperimentArm } from '../metrics';
import { searchCache } from '../cache';
import {
  encodeDualToken,
  encodeProxyToken,
  encodeTranslateToken,
  getServerAiConfig
} from '../config';
import { canonicalSubtitleCacheUrl, isDeadSubtitleUrl } from './fetcher';
import { buildSyncContextKey, syncFeedback } from './syncFeedback';
import { hasActiveWyzieKey, isOsv3RateLimited, searchWyzie } from './wyzie';
import { areSameBaseLanguage, toIso639_1 } from '../languages';
import { subtitleArchive } from '../subtitleArchive';
import { searchOpenSubtitles } from './opensubtitles';
import { isSubdlDownloadRateLimited, searchSubdl } from './subdl';
import { scoreReleaseMatch } from './releaseScorer';

const LANG_SHORT_LABELS: Record<string, string> = {
  pob: 'PT-BR',
  por: 'PT-PT',
  eng: 'EN',
  spa: 'ES',
  fre: 'FR',
  ger: 'DE',
  ita: 'IT',
  jpn: 'JA',
  kor: 'KO',
  chi: 'ZH',
  rus: 'RU',
  ara: 'AR',
  hin: 'HI',
  tur: 'TR',
  pol: 'PL',
  dut: 'NL',
  swe: 'SV',
  nor: 'NO',
  dan: 'DA',
  fin: 'FI'
};

function formatLangShort(code: string): string {
  return LANG_SHORT_LABELS[code.toLowerCase()] || code.toUpperCase();
}

interface RankedSubtitle extends RawSubtitleResult {
  syncVerified?: boolean;
  releaseMatchScore?: number;
  isClosest?: boolean;
}

export function formatSubtitleLabel(
  sub: RankedSubtitle,
  rank?: number,
  descriptiveLang: boolean = false
): string {
  const parts: string[] = [];
  if (descriptiveLang) {
    parts.push(formatLangShort(sub.originalLang || sub.lang));
  }
  const head = rank !== undefined ? `#${rank}` : undefined;
  if (head) parts.push(head);
  if (sub.syncVerified) {
    parts.push('Verified');
  } else if (sub.hashMatch) {
    parts.push('Exact');
  } else if ((sub.releaseMatchScore ?? 0) >= 30) {
    parts.push('Best Match');
  } else if (sub.isClosest) {
    parts.push('Closest');
  } else if (rank === 1) {
    parts.push('Top Pick');
  }
  if (!descriptiveLang && sub.originalLang && sub.originalLang !== sub.lang) {
    parts.push(formatLangShort(sub.originalLang));
  }
  if (sub.hearingImpaired) {
    parts.push('SDH');
  }
  return parts.join(' • ') || 'Sub';
}

export function parseStremioSubtitleRequest(
  type: string,
  id: string,
  extraRaw?: string,
  languages: string[] = ['eng']
): SubtitleQuery {
  const decodedId = decodeURIComponent(id);
  const parts = decodedId.split(':');
  const imdbId = parts[0];
  let season: number | undefined;
  let episode: number | undefined;

  if (parts.length >= 3) {
    const s = parseInt(parts[1], 10);
    const e = parseInt(parts[2], 10);
    if (!Number.isNaN(s)) season = s;
    if (!Number.isNaN(e)) episode = e;
  }

  let videoHash: string | undefined;
  let videoSize: number | undefined;
  let filename: string | undefined;

  if (extraRaw) {
    const cleanExtra = extraRaw.replace(/\.json$/i, '');
    const params = new URLSearchParams(cleanExtra);
    videoHash = params.get('videoHash') || undefined;
    const sizeStr = params.get('videoSize');
    if (sizeStr && !Number.isNaN(Number(sizeStr))) {
      videoSize = Number(sizeStr);
    }
    filename = params.get('filename') || undefined;
  }

  return {
    type,
    imdbId,
    season,
    episode,
    videoHash,
    videoSize,
    filename,
    languages
  };
}

const EMPTY_RAW_SEARCH_TTL_MS = 15 * 60 * 1000;
const MAX_RAW_RESULTS_PER_LANG = 15;
export interface RawSubtitleSearchOptions {
  experimentArm?: SearchLatencyExperimentArm;
  responseBudgetMs?: number;
}

function trimCombinedResults(
  combined: RawSubtitleResult[],
  requestedSet: Set<string>
): RawSubtitleResult[] {
  const keepLangs = new Set([...requestedSet, 'eng']);
  const perLang = new Map<string, number>();
  const trimmed: RawSubtitleResult[] = [];
  let hasEnglish = false;

  for (const sub of combined) {
    if (!keepLangs.has(sub.lang)) continue;
    const count = perLang.get(sub.lang) || 0;
    if (count >= MAX_RAW_RESULTS_PER_LANG) continue;
    perLang.set(sub.lang, count + 1);
    if (sub.lang === 'eng') hasEnglish = true;
    trimmed.push(sub);
  }

  if (!hasEnglish) {
    let fallbackSources = 0;
    for (const sub of combined) {
      if (keepLangs.has(sub.lang)) continue;
      trimmed.push(sub);
      if (++fallbackSources >= 5) break;
    }
  }

  return trimmed;
}

function dedupeAndTrimResults(
  lists: RawSubtitleResult[][],
  requestedSet: Set<string>
): RawSubtitleResult[] {
  const combined: RawSubtitleResult[] = [];
  const seenUrls = new Set<string>();
  for (const list of lists) {
    for (const sub of list) {
      if (!seenUrls.has(sub.downloadUrl) && !isDeadSubtitleUrl(sub.downloadUrl)) {
        seenUrls.add(sub.downloadUrl);
        combined.push(sub);
      }
    }
  }
  combined.sort((a, b) => b.score - a.score);
  return trimCombinedResults(combined, requestedSet);
}

const LOCAL_ARCHIVE_FAST_PATH_MIN_PER_LANG = 2;

function getLocalArchiveResults(query: SubtitleQuery): {
  results: RawSubtitleResult[];
  coveredAllLangs: boolean;
  allExactHash: boolean;
} {
  const results: RawSubtitleResult[] = [];
  const seenBlobs = new Set<string>();
  const queryHash = query.videoHash?.trim().toLowerCase();
  let coveredAllLangs = query.languages.length > 0;
  let allExactHash = query.languages.length > 0 && Boolean(queryHash);

  for (const lang of query.languages) {
    const targetLangs = lang === 'pob' || lang === 'por' ? ['pob', 'por'] : [lang];
    const exactLangBlobs = new Set<string>();
    let langExact = false;
    for (const code of targetLangs) {
      const hits = subtitleArchive.findByMedia({
        imdbId: query.imdbId,
        season: query.season,
        episode: query.episode,
        lang: code,
        limit: 10
      });
      for (const hit of hits) {
        if (hit.lang === lang) exactLangBlobs.add(hit.blobSha256);
        const hashMatch = Boolean(queryHash && hit.videoHash && hit.videoHash === queryHash);
        if (hashMatch) langExact = true;
        if (seenBlobs.has(hit.blobSha256)) continue;
        seenBlobs.add(hit.blobSha256);
        const providerName =
          hit.provider === 'wyzie' ||
          hit.provider === 'opensubtitles' ||
          hit.provider === 'subdl'
            ? hit.provider
            : 'wyzie';
        const releaseScore =
          query.filename && hit.releaseName
            ? scoreReleaseMatch(query.filename, hit.releaseName)
            : 0;
        results.push({
          id: `arch-${hit.blobSha256.slice(0, 12)}`,
          provider: providerName,
          lang: hit.lang,
          iso639_1: toIso639_1(hit.lang) || hit.lang.slice(0, 2),
          downloadUrl: `archive://${hit.blobSha256}`,
          format: 'srt',
          hearingImpaired: false,
          releaseName: hit.releaseName || undefined,
          hashMatch,
          score: (hashMatch ? 120 : 70) + releaseScore
        });
      }
    }
    if (exactLangBlobs.size < LOCAL_ARCHIVE_FAST_PATH_MIN_PER_LANG) coveredAllLangs = false;
    if (!langExact) allExactHash = false;
  }

  results.sort((a, b) => b.score - a.score);
  return { results, coveredAllLangs, allExactHash };
}

export async function fetchRawSubtitles(
  query: SubtitleQuery,
  config: AddonConfig,
  options?: RawSubtitleSearchOptions
): Promise<RawSubtitleResult[]> {
  if (!query.imdbId || !/^(?:tt)?\d+$/i.test(query.imdbId.trim())) {
    return [];
  }
  const osKey = (config.openSubtitlesApiKey || process.env.OPENSUBTITLES_API_KEY)?.trim();
  const userSubdlKey = config.subdlApiKey?.trim();
  const fallbackSubdlKey = process.env.SUBDL_API_KEY?.trim();
  const osTag = osKey
    ? `os:${crypto.createHash('sha256').update(osKey).digest('hex').slice(0, 8)}`
    : 'os0';
  const sdTag = userSubdlKey
    ? `sd:${crypto.createHash('sha256').update(userSubdlKey).digest('hex').slice(0, 8)}`
    : 'sd0';
  const wzTag = hasActiveWyzieKey() ? 'wz1' : 'wz0';
  const cacheKey = [
    'raw',
    query.type,
    query.imdbId.trim().toLowerCase(),
    query.season ?? '',
    query.episode ?? '',
    query.videoHash ?? '',
    config.providers.slice().sort().join(','),
    query.languages.slice().sort().join(','),
    osTag,
    sdTag,
    wzTag,
    ...(options?.experimentArm ? [`ab-${options.experimentArm}`] : [])
  ].join(':');

  const requestedSet = new Set(query.languages);
  if (requestedSet.has('pob') || requestedSet.has('por')) {
    requestedSet.add('pob');
    requestedSet.add('por');
  }

  const localArchive = getLocalArchiveResults(query);
  const localArchiveFastPath = process.env.LOCAL_ARCHIVE_FAST_PATH !== 'false';
  if (
    localArchive.results.length > 0 &&
    (localArchive.allExactHash ||
      (localArchive.coveredAllLangs &&
        (isOsv3RateLimited() || (localArchiveFastPath && !query.videoHash))))
  ) {
    metrics.recordLocalArchiveSearchHit();
    return localArchive.results;
  }

  const cached = searchCache.get(cacheKey) as RawSubtitleResult[] | undefined;
  if (cached !== undefined) {
    if (cached.length === 0) return localArchive.results;
    const alive = cached.filter((r) => !isDeadSubtitleUrl(r.downloadUrl));
    if (alive.length > 0) {
      return localArchive.results.length > 0
        ? dedupeAndTrimResults([localArchive.results, alive], requestedSet)
        : alive;
    }
  }

  let settledLists: RawSubtitleResult[][] | null = null;
  let pendingLateWyzie: RawSubtitleResult[] | null = null;
  const tasks: Promise<RawSubtitleResult[]>[] = [];

  if (config.providers.includes('wyzie')) {
    const localArchiveLangs = new Set(localArchive.results.map((r) => r.lang));
    tasks.push(
      searchWyzie(query, undefined, {
        coveredLangs: localArchiveLangs,
        onLateResults: (lateMerged) => {
          if (settledLists === null) {
            pendingLateWyzie = lateMerged;
            return;
          }
          const upgraded = dedupeAndTrimResults([lateMerged, ...settledLists], requestedSet);
          if (upgraded.length > 0) {
            searchCache.set(cacheKey, upgraded, undefined, 0);
          }
        }
      })
    );
  }
  if (config.providers.includes('opensubtitles') && osKey) {
    tasks.push(searchOpenSubtitles(query, osKey, 3500));
  }
  if (config.providers.includes('subdl') && userSubdlKey && !isSubdlDownloadRateLimited()) {
    tasks.push(searchSubdl(query, userSubdlKey, 3500));
  }

  const taskResults: Array<RawSubtitleResult[] | undefined> = new Array(tasks.length);
  tasks.forEach((task, index) => {
    void task.then(
      (value) => {
        taskResults[index] = Array.isArray(value) ? value : [];
      },
      () => {
        taskResults[index] = [];
      }
    );
  });

  const completeSearch = (async (): Promise<RawSubtitleResult[]> => {
    const settled = await Promise.allSettled(tasks);
    const resultLists: RawSubtitleResult[][] = [];
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i];
      if (item.status === 'fulfilled' && Array.isArray(item.value)) {
        resultLists.push(item.value);
      } else if (taskResults[i]) {
        resultLists.push(taskResults[i]!);
      }
    }

    let trimmed = dedupeAndTrimResults(
      localArchive.results.length > 0 ? [localArchive.results, ...resultLists] : resultLists,
      requestedSet
    );
    // Keep the quota fallback in the background if the response budget expires.
    const hasRequestedLiveResult = trimmed.some((sub) => requestedSet.has(sub.lang));
    if (
      !hasRequestedLiveResult &&
      !userSubdlKey &&
      fallbackSubdlKey &&
      config.providers.includes('subdl') &&
      !isSubdlDownloadRateLimited()
    ) {
      const fallbackSubs = await searchSubdl(query, fallbackSubdlKey, 2800);
      if (fallbackSubs.length > 0) {
        resultLists.push(fallbackSubs);
        trimmed = dedupeAndTrimResults(resultLists, requestedSet);
      }
    }

    settledLists = resultLists;
    if (pendingLateWyzie) {
      trimmed = dedupeAndTrimResults([pendingLateWyzie, ...resultLists], requestedSet);
    }

    searchCache.set(
      cacheKey,
      trimmed,
      trimmed.length > 0 ? undefined : EMPTY_RAW_SEARCH_TTL_MS,
      0
    );
    return trimmed;
  })();

  const responseBudgetMs = options?.responseBudgetMs;
  if (!responseBudgetMs || !Number.isFinite(responseBudgetMs) || responseBudgetMs <= 0) {
    return completeSearch;
  }

  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol('search-response-budget-expired');
  try {
    const result = await Promise.race([
      completeSearch,
      new Promise<typeof timedOut>((resolve) => {
        budgetTimer = setTimeout(() => resolve(timedOut), responseBudgetMs);
        budgetTimer.unref?.();
      })
    ]);
    if (result !== timedOut) return result;

    const partialLists = taskResults.filter(
      (value): value is RawSubtitleResult[] => Array.isArray(value)
    );
    return dedupeAndTrimResults(partialLists, requestedSet);
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }
}

const MAX_PROXY_PAYLOAD_JSON_BYTES = 520;

function toProxyPayload(
  sub: RawSubtitleResult,
  query: SubtitleQuery,
  config: AddonConfig,
  fallbackSub?: RawSubtitleResult,
  extraFallbacks?: RawSubtitleResult[]
): ProxyTokenPayload {
  const normFormat = sub.format && sub.format.toLowerCase() !== 'srt' ? sub.format : undefined;
  const normEnc =
    sub.encoding && sub.encoding.toUpperCase() !== 'UTF-8' ? sub.encoding : undefined;

  const payload: ProxyTokenPayload = {
    u: sub.downloadUrl,
    ...(normFormat ? { f: normFormat } : {}),
    ...(normEnc ? { e: normEnc } : {}),
    ...(sub.provider === 'opensubtitles' && config.openSubtitlesApiKey
      ? { osKey: config.openSubtitlesApiKey }
      : {}),
    id: query.imdbId,
    l: sub.originalLang || sub.lang,
    ...(query.season !== undefined ? { se: query.season } : {}),
    ...(query.episode !== undefined ? { ep: query.episode } : {}),
    ...(config.removeAds === false ? { ca: 0 as const } : {})
  };

  if (fallbackSub && fallbackSub.downloadUrl !== sub.downloadUrl) {
    const fbFormat =
      fallbackSub.format && fallbackSub.format.toLowerCase() !== 'srt'
        ? fallbackSub.format
        : undefined;
    const withFb: ProxyTokenPayload = {
      ...payload,
      fb: fallbackSub.downloadUrl,
      ...(fbFormat ? { fbf: fbFormat } : {})
    };
    if (Buffer.byteLength(JSON.stringify(withFb), 'utf8') <= MAX_PROXY_PAYLOAD_JSON_BYTES) {
      payload.fb = withFb.fb;
      if (fbFormat) payload.fbf = fbFormat;
    }
  }

  if (extraFallbacks && extraFallbacks.length > 0 && payload.fb) {
    const keptFbs: NonNullable<ProxyTokenPayload['fbs']> = [];
    for (const c of extraFallbacks) {
      if (
        c.downloadUrl === sub.downloadUrl ||
        c.downloadUrl === payload.fb ||
        c.downloadUrl.startsWith('os://')
      ) {
        continue;
      }
      const nextItem: NonNullable<ProxyTokenPayload['fbs']>[number] =
        c.format && c.format.toLowerCase() !== 'srt'
          ? { u: c.downloadUrl, f: c.format }
          : { u: c.downloadUrl };
      const candidate: ProxyTokenPayload = { ...payload, fbs: [...keptFbs, nextItem] };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > MAX_PROXY_PAYLOAD_JSON_BYTES) {
        break;
      }
      keptFbs.push(nextItem);
      if (keptFbs.length >= 3) break;
    }
    if (keptFbs.length > 0) {
      payload.fbs = keptFbs;
    }
  }

  const trimmedRelease = sub.releaseName?.trim().slice(0, 100);
  if (trimmedRelease && !sub.downloadUrl.startsWith('archive://')) {
    const withRn: ProxyTokenPayload = { ...payload, rn: trimmedRelease };
    if (Buffer.byteLength(JSON.stringify(withRn), 'utf8') <= MAX_PROXY_PAYLOAD_JSON_BYTES) {
      payload.rn = trimmedRelease;
    }
  }

  return payload;
}

function pickFallbackSubs(
  primary: RawSubtitleResult,
  directCandidates: RawSubtitleResult[],
  offset = 0,
  maxCount = 4
): RawSubtitleResult[] {
  const distinct = directCandidates.filter(
    (c) =>
      c.downloadUrl !== primary.downloadUrl &&
      !isDeadSubtitleUrl(c.downloadUrl) &&
      (!isSubdlDownloadRateLimited() || !c.downloadUrl.includes('dl.subdl.com'))
  );
  if (distinct.length === 0) return [];
  // Prefer free OSv3 fallbacks first, then Wyzie, then SubDL to conserve paid/rate-limited download quotas
  const rankFallback = (c: RawSubtitleResult): number => {
    if (c.provider === 'subdl' || c.downloadUrl.includes('dl.subdl.com')) return 2;
    if (c.downloadUrl.includes('wyzie.')) return 1;
    return 0;
  };
  const ordered = [...distinct].sort((a, b) => rankFallback(a) - rankFallback(b));
  const result: RawSubtitleResult[] = [];
  for (let i = 0; i < Math.min(maxCount, ordered.length); i++) {
    result.push(ordered[(offset + i) % ordered.length]);
  }
  return result;
}

function pickFallbackSub(
  primary: RawSubtitleResult,
  directCandidates: RawSubtitleResult[],
  offset = 0
): RawSubtitleResult | undefined {
  return pickFallbackSubs(primary, directCandidates, offset, 1)[0];
}

function selectBestCompanion(
  primary: RawSubtitleResult,
  candidates: RawSubtitleResult[]
): RawSubtitleResult {
  if (primary.hashMatch) {
    const hashMatched = candidates.find((c) => c.hashMatch);
    if (hashMatched) return hashMatched;
  }
  if (primary.releaseName) {
    const normPrimary = primary.releaseName.trim().toLowerCase();
    const releaseMatched = candidates.find(
      (c) => c.releaseName && c.releaseName.trim().toLowerCase() === normPrimary
    );
    if (releaseMatched) return releaseMatched;
  }
  return candidates[0];
}

export async function getStremioSubtitles(
  query: SubtitleQuery,
  config: AddonConfig,
  baseUrl: string,
  options?: {
    descriptiveLang?: boolean;
    viaRender?: boolean;
    searchExperimentArm?: SearchLatencyExperimentArm;
    searchResponseBudgetMs?: number;
    onLanguageCoverage?: (lang: string, providerCount: number, aiOffered: boolean) => void;
  }
): Promise<StremioSubtitle[]> {
  const descriptiveLang = Boolean(options?.descriptiveLang);
  const viaSuffix = options?.viaRender ? '?via=render' : '';
  const nativeLang = config.dualSubtitlesNativeLang || 'eng';
  const effectiveQuery: SubtitleQuery =
    config.dualSubtitles && !query.languages.includes(nativeLang)
      ? {
          ...query,
          languages: Array.from(new Set([...query.languages, nativeLang]))
        }
      : query;

  const searchStartedAt = Date.now();
  const rawResults = await fetchRawSubtitles(effectiveQuery, config, {
    experimentArm: options?.searchExperimentArm,
    responseBudgetMs: options?.searchResponseBudgetMs
  });

  const nonSubdlAlive = rawResults.filter(
    (r) => !isDeadSubtitleUrl(r.downloadUrl) && !r.downloadUrl.includes('dl.subdl.com')
  );
  const activePool =
    isSubdlDownloadRateLimited() && nonSubdlAlive.length > 0
      ? nonSubdlAlive
      : rawResults.filter((r) => !isDeadSubtitleUrl(r.downloadUrl));

  const filtered = config.includeHearingImpaired
    ? activePool
    : activePool.filter((r) => !r.hearingImpaired);

  const requestedLangs = new Set(config.languages);
  const groupingLangs = new Set(
    config.dualSubtitles ? [...config.languages, nativeLang] : config.languages
  );
  const byLang = new Map<string, RankedSubtitle[]>();

  for (const sub of filtered) {
    let targetLang = sub.lang;
    let langPenalty = 0;
    if (!groupingLangs.has(targetLang)) {
      if (targetLang === 'por' && groupingLangs.has('pob')) {
        targetLang = 'pob';
        langPenalty = 12;
      } else if (targetLang === 'pob' && groupingLangs.has('por')) {
        targetLang = 'por';
        langPenalty = 12;
      } else {
        continue;
      }
    }
    const feedbackDelta = query.videoHash
      ? syncFeedback.getScoreAdjustment(
          buildSyncContextKey(query.imdbId, query.season, query.episode, targetLang, query.videoHash),
          canonicalSubtitleCacheUrl(sub.downloadUrl)
        )
      : 0;
    const list = byLang.get(targetLang) || [];
    list.push({
      ...sub,
      originalLang: sub.originalLang || sub.lang,
      lang: targetLang,
      score: sub.score - langPenalty + feedbackDelta,
      ...(feedbackDelta > 0 ? { syncVerified: true } : {}),
      ...(query.filename && sub.releaseName
        ? { releaseMatchScore: scoreReleaseMatch(query.filename, sub.releaseName) }
        : {})
    });
    byLang.set(targetLang, list);
  }

  for (const list of byLang.values()) {
    list.sort((a, b) => b.score - a.score);
  }

  const cleanBaseUrl = baseUrl.replace(/\/+$/, '');
  const stremioSubs: StremioSubtitle[] = [];
  const serverAi = getServerAiConfig();
  const aiDisplayName = serverAi.aiProvider === 'openai' ? 'OpenAI' : 'Gemini';

  if (config.dualSubtitles) {
    const secondaryCandidates = byLang.get(nativeLang) || [];
    const secondaryDirect = secondaryCandidates.filter((m) => !m.downloadUrl.startsWith('os://'));
    for (const lang of config.languages) {
      if (lang === nativeLang) continue;
      const primaryCandidates = byLang.get(lang) || [];
      const primaryDirect = primaryCandidates.filter((m) => !m.downloadUrl.startsWith('os://'));

      if (primaryCandidates.length > 0 && secondaryCandidates.length > 0) {
        const bestPrimary = primaryCandidates[0];
        const bestSecondary = selectBestCompanion(bestPrimary, secondaryCandidates);
        const primaryFbs = pickFallbackSubs(bestPrimary, primaryDirect);
        const secondaryFbs = pickFallbackSubs(bestSecondary, secondaryDirect);
        const dualToken = encodeDualToken({
          primary: toProxyPayload(
            bestPrimary,
            query,
            config,
            primaryFbs[0],
            primaryFbs.slice(1)
          ),
          secondary: toProxyPayload(
            bestSecondary,
            query,
            config,
            secondaryFbs[0],
            secondaryFbs.slice(1)
          ),
          primaryLang: lang,
          secondaryLang: nativeLang
        });
        const label = descriptiveLang
          ? `${formatLangShort(lang)}+${formatLangShort(nativeLang)} • Dual`
          : `Dual ${formatLangShort(nativeLang)}`;
        stremioSubs.push({
          id: `dual-${lang}-${nativeLang}-${bestPrimary.id}`,
          url: `${cleanBaseUrl}/dual/${dualToken}.srt${viaSuffix}`,
          lang: descriptiveLang ? label : lang,
          label
        });
      } else if (config.aiMode !== 'off') {
        if (primaryCandidates.length > 0 && secondaryCandidates.length === 0) {
          const bestPrimary = primaryCandidates[0];
          const primaryFbs = pickFallbackSubs(bestPrimary, primaryDirect);
          const dualToken = encodeDualToken({
            primary: toProxyPayload(
              bestPrimary,
              query,
              config,
              primaryFbs[0],
              primaryFbs.slice(1)
            ),
            primaryLang: lang,
            secondaryLang: nativeLang
          });
          const label = descriptiveLang
            ? `${formatLangShort(lang)}+${formatLangShort(nativeLang)} • Dual • AI`
            : `Dual ${formatLangShort(nativeLang)} • AI`;
          stremioSubs.push({
            id: `dual-ai-${lang}-${nativeLang}-${bestPrimary.id}`,
            url: `${cleanBaseUrl}/dual/${dualToken}.srt${viaSuffix}`,
            lang: descriptiveLang ? label : lang,
            label
          });
        } else if (primaryCandidates.length === 0 && secondaryCandidates.length > 0) {
          const bestSecondary = secondaryCandidates[0];
          const secondaryFbs = pickFallbackSubs(bestSecondary, secondaryDirect);
          const dualToken = encodeDualToken({
            secondary: toProxyPayload(
              bestSecondary,
              query,
              config,
              secondaryFbs[0],
              secondaryFbs.slice(1)
            ),
            primaryLang: lang,
            secondaryLang: nativeLang
          });
          const label = descriptiveLang
            ? `${formatLangShort(lang)}+${formatLangShort(nativeLang)} • Dual • AI`
            : `Dual ${formatLangShort(nativeLang)} • AI`;
          stremioSubs.push({
            id: `dual-ai-${lang}-${nativeLang}-${bestSecondary.id}`,
            url: `${cleanBaseUrl}/dual/${dualToken}.srt${viaSuffix}`,
            lang: descriptiveLang ? label : lang,
            label
          });
        }
      }
    }
  }

  for (const lang of config.languages) {
    const allMatches = byLang.get(lang) || [];
    const directFallbacks = allMatches.filter((m) => !m.downloadUrl.startsWith('os://'));
    const matches =
      directFallbacks.length >= 2
        ? allMatches.filter((m) => !m.downloadUrl.startsWith('os://') || m.hashMatch)
        : allMatches;
    const exactMatches = matches.filter((m) => (m.originalLang || m.lang) === lang);
    const visibleMatches =
      exactMatches.length >= 3
        ? matches.filter((m) => (m.originalLang || m.lang) === lang || m.hashMatch || m.syncVerified)
        : matches;
    let fbIdx = 0;
    let closestAssigned = false;
    const topMatches = visibleMatches.slice(0, 5);
    for (let idx = 0; idx < topMatches.length; idx++) {
      const rawSub = topMatches[idx];
      const hasStrongTag =
        Boolean(rawSub.syncVerified) ||
        Boolean(rawSub.hashMatch) ||
        (rawSub.releaseMatchScore ?? 0) >= 30;
      const markClosest =
        !closestAssigned && !hasStrongTag && (rawSub.releaseMatchScore ?? 0) > 0;
      if (markClosest) closestAssigned = true;
      const sub: RankedSubtitle = markClosest ? { ...rawSub, isClosest: true } : rawSub;
      const isWyzieDirect = sub.downloadUrl.includes('wyzie.');
      const needsProxy =
        Boolean(options?.viaRender) ||
        config.proxySubtitles ||
        isWyzieDirect ||
        sub.downloadUrl.startsWith('os://') ||
        sub.downloadUrl.startsWith('archive://') ||
        sub.format !== 'srt' ||
        (sub.encoding && sub.encoding.toUpperCase() !== 'UTF-8');

      let url = sub.downloadUrl;
      if (needsProxy) {
        const fbs = pickFallbackSubs(sub, directFallbacks, fbIdx++);
        const proxyPayload = toProxyPayload(sub, query, config, fbs[0], fbs.slice(1));
        url = `${cleanBaseUrl}/sub/${encodeProxyToken(proxyPayload)}.srt${viaSuffix}`;
      }

      const label = formatSubtitleLabel(sub, idx + 1, descriptiveLang);
      if (descriptiveLang && idx === 0) {
        // Emit standard ISO 639-2 entry first so TV/native players auto-select preferred language
        stremioSubs.push({
          id: `${sub.id}-auto`,
          url,
          lang: sub.lang,
          label
        });
      }

      stremioSubs.push({
        id: sub.id,
        url,
        lang: descriptiveLang ? label : sub.lang,
        label
      });
    }
  }

  const aiOfferedLangs = new Set<string>();
  // AI Fallback / Multimodal Translation tracks (works out-of-the-box via keyless translation, or upgraded with user's AI API key)
  if (config.aiMode !== 'off') {
    const hashMatchedSource =
      filtered.find((s) => s.hashMatch && s.lang === 'eng') ||
      filtered.find((s) => s.hashMatch);

    const langsNeedingAi = config.languages.filter((targetLang) => {
      const targetMatches = byLang.get(targetLang) || [];
      if (config.aiMode === 'always' || targetMatches.length === 0) {
        return true;
      }
      // Synced AI upgrade: when target has no hash-matched track but another language
      // already has a verified videoHash match, offer 1 sync-preserving translation.
      return Boolean(
        config.aiMode === 'fallback' &&
          hashMatchedSource &&
          !areSameBaseLanguage(hashMatchedSource.lang, targetLang) &&
          !targetMatches.some((s) => s.hashMatch)
      );
    });

    if (langsNeedingAi.length > 0) {
      let allSourcePool = filtered.filter((s) => !s.downloadUrl.startsWith('os://'));
      const missingAnyTarget = langsNeedingAi.some(
        (targetLang) => config.aiMode === 'always' || (byLang.get(targetLang) || []).length === 0
      );
      let englishSource =
        allSourcePool.find((s) => s.hashMatch && s.lang === 'eng') ||
        allSourcePool.find((s) => s.lang === 'eng') ||
        filtered.find((s) => s.hashMatch && s.lang === 'eng') ||
        filtered.find((s) => s.lang === 'eng');
      if (missingAnyTarget && !englishSource && !requestedLangs.has('eng')) {
        const remainingBudgetMs =
          options?.searchResponseBudgetMs !== undefined
            ? options.searchResponseBudgetMs - (Date.now() - searchStartedAt)
            : undefined;
        if (remainingBudgetMs !== undefined && remainingBudgetMs <= 50) {
          void fetchRawSubtitles(
            { ...query, languages: ['eng'] },
            { ...config, languages: ['eng'] },
            { experimentArm: options?.searchExperimentArm }
          ).catch(() => {});
        } else {
          const engRaw = await fetchRawSubtitles(
            { ...query, languages: ['eng'] },
            { ...config, languages: ['eng'] },
            {
              experimentArm: options?.searchExperimentArm,
              responseBudgetMs: remainingBudgetMs
            }
          );
          const engLive = engRaw.filter(
            (r) =>
              !isDeadSubtitleUrl(r.downloadUrl) &&
              (!isSubdlDownloadRateLimited() || !r.downloadUrl.includes('dl.subdl.com'))
          );
          const engFiltered = config.includeHearingImpaired
            ? engLive
            : engLive.filter((r) => !r.hearingImpaired);
          englishSource = engFiltered.find((s) => s.lang === 'eng') || engFiltered[0];
          allSourcePool = [
            ...engFiltered.filter((s) => !s.downloadUrl.startsWith('os://')),
            ...allSourcePool
          ];
        }
      }
      // Local archive source rescue: when upstream has no usable source (or budget expired),
      // check SQLite for any QA-OK archived subtitle (preferring eng) to power AI translation.
      if (missingAnyTarget && !englishSource && allSourcePool.length === 0) {
        const archiveAny = subtitleArchive.findAnyByMedia({
          imdbId: query.imdbId,
          season: query.season,
          episode: query.episode,
          limit: 6
        });
        if (archiveAny.length > 0) {
          const queryHash = query.videoHash?.trim().toLowerCase();
          const mapped: RawSubtitleResult[] = archiveAny.map((hit) => {
            const hashMatch = Boolean(queryHash && hit.videoHash && hit.videoHash === queryHash);
            const providerName =
              hit.provider === 'wyzie' ||
              hit.provider === 'opensubtitles' ||
              hit.provider === 'subdl'
                ? hit.provider
                : 'wyzie';
            const releaseScore =
              query.filename && hit.releaseName
                ? scoreReleaseMatch(query.filename, hit.releaseName)
                : 0;
            return {
              id: `arch-${hit.blobSha256.slice(0, 12)}`,
              provider: providerName,
              lang: hit.lang,
              iso639_1: toIso639_1(hit.lang) || hit.lang.slice(0, 2),
              downloadUrl: `archive://${hit.blobSha256}`,
              format: 'srt',
              hearingImpaired: false,
              releaseName: hit.releaseName || undefined,
              hashMatch,
              score: (hashMatch ? 120 : 70) + releaseScore
            };
          });
          englishSource = mapped.find((s) => s.lang === 'eng') || mapped[0];
          allSourcePool = mapped;
        }
      }
      const bestSource = hashMatchedSource || englishSource || allSourcePool[0] || filtered[0];

      for (const targetLang of langsNeedingAi) {
        const sourceForTarget =
          bestSource && !areSameBaseLanguage(bestSource.lang, targetLang)
            ? bestSource
            : englishSource && !areSameBaseLanguage(englishSource.lang, targetLang)
              ? englishSource
              : allSourcePool.find((s) => !areSameBaseLanguage(s.lang, targetLang)) ||
                filtered.find((s) => !areSameBaseLanguage(s.lang, targetLang));
        if (sourceForTarget) {
          const isHashSyncRescue =
            config.aiMode === 'fallback' &&
            Boolean(sourceForTarget.hashMatch) &&
            (byLang.get(targetLang) || []).length > 0;
          const sameLangDirect = allSourcePool.filter((s) => s.lang === sourceForTarget.lang);
          const otherLangDirect = allSourcePool.filter(
            (s) => s.lang !== sourceForTarget.lang && !areSameBaseLanguage(s.lang, targetLang)
          );
          const srcCandidates = [...sameLangDirect, ...otherLangDirect];
          const srcFbs = pickFallbackSubs(sourceForTarget, srcCandidates, 0, 4);
          const srcPayload = toProxyPayload(
            sourceForTarget,
            query,
            config,
            srcFbs[0],
            srcFbs.slice(1)
          );

          const translateToken = encodeTranslateToken({
            src: srcPayload,
            fromLang: sourceForTarget.lang,
            toLang: targetLang
          });

          const baseLabel = descriptiveLang
            ? `${formatLangShort(targetLang)} • AI ${formatLangShort(sourceForTarget.lang)}`
            : `AI ${formatLangShort(sourceForTarget.lang)}`;
          const label = isHashSyncRescue ? `${baseLabel} • Exact` : baseLabel;
          const url = `${cleanBaseUrl}/translate/${translateToken}.srt${viaSuffix}`;
          const aiId = isHashSyncRescue
            ? `ai-sync-${serverAi.aiProvider}-${targetLang}-${sourceForTarget.id}`
            : `ai-${serverAi.aiProvider}-${targetLang}-${sourceForTarget.id}`;

          if (descriptiveLang && (byLang.get(targetLang) || []).length === 0) {
            stremioSubs.push({
              id: `${aiId}-auto`,
              url,
              lang: targetLang,
              label
            });
          }

          stremioSubs.push({
            id: aiId,
            url,
            lang: descriptiveLang ? label : targetLang,
            label
          });
          aiOfferedLangs.add(targetLang);
        }
      }
    }
  }

  if (options?.onLanguageCoverage) {
    for (const lang of config.languages) {
      options.onLanguageCoverage(
        lang,
        (byLang.get(lang) || []).length,
        aiOfferedLangs.has(lang)
      );
    }
  }

  return stremioSubs;
}
