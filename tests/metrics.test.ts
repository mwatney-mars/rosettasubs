import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Request } from 'express';
import {
  MAX_TRACKED_USERS,
  MetricsCollector,
  classifyAiErrorReason,
  classifyProviderErrorReason,
  compactRequestPathForLog,
  extractClientHashAndCountry,
  isPrivateLanRequest
} from '../src/metrics';

function makeReq(ip: string, reqPath = '/manifest.json'): Request {
  return {
    path: reqPath,
    originalUrl: reqPath,
    method: 'GET',
    headers: {
      'cf-connecting-ip': ip,
      'cf-ipcountry': 'US'
    },
    socket: { remoteAddress: '127.0.0.1' },
    ip,
    query: {}
  } as unknown as Request;
}

describe('MetricsCollector persistence and eviction', () => {
  const tempDirs: string[] = [];

  function makeTempMetricsPath(): { dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosettasubs-metrics-'));
    tempDirs.push(dir);
    return { dir, file: path.join(dir, 'metrics.json') };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refreshes user LRU on repeat hits, persists monotonic lifetimeUnique, and avoids 50% truncation or leftover tmp files', () => {
    const { dir, file } = makeTempMetricsPath();
    const collector = new MetricsCollector({
      persistPath: file,
      maxUsers: 4,
      maxMedia: 4,
      persistInTest: true
    });

    const recordHit = (ip: string) =>
      collector.recordRequest({
        req: makeReq(ip),
        status: 200,
        durationMs: 12,
        bytesSent: 100,
        bytesReceived: 0
      });

    recordHit('198.51.100.1');
    recordHit('198.51.100.2');
    recordHit('198.51.100.3');
    recordHit('198.51.100.4');
    // Touch .1 again so .2 becomes the least-recently-used user
    recordHit('198.51.100.1');
    // Adding .5 must evict .2, retaining .1
    recordHit('198.51.100.5');

    const beforeReload = collector.snapshot();
    expect(beforeReload.users.totalUnique).toBe(4);
    expect(beforeReload.users.lifetimeUnique).toBe(5);

    collector.flushToDisk();
    const filesInDir = fs.readdirSync(dir);
    expect(filesInDir).toEqual(['metrics.json']);

    const reloaded = new MetricsCollector({
      persistPath: file,
      maxUsers: 4,
      maxMedia: 4,
      persistInTest: true
    });
    const afterReload = reloaded.snapshot();
    expect(afterReload.users.totalUnique).toBe(4);
    expect(afterReload.users.lifetimeUnique).toBe(5);

    // Repeating .1 should NOT increment lifetimeUnique and should NOT evict anyone
    reloaded.recordRequest({
      req: makeReq('198.51.100.1'),
      status: 200,
      durationMs: 10,
      bytesSent: 50,
      bytesReceived: 0
    });
    expect(reloaded.snapshot().users.lifetimeUnique).toBe(5);

    // Adding a brand new user .6 increments lifetimeUnique monotonically while keeping totalUnique capped at 4
    reloaded.recordRequest({
      req: makeReq('198.51.100.6'),
      status: 200,
      durationMs: 10,
      bytesSent: 50,
      bytesReceived: 0
    });
    expect(reloaded.snapshot().users.totalUnique).toBe(4);
    expect(reloaded.snapshot().users.lifetimeUnique).toBe(6);
  });

  it('retains highest-count topMedia entries on eviction and across flush/reload', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({
      persistPath: file,
      maxUsers: 10,
      maxMedia: 3,
      persistInTest: true
    });

    // Popular title inserted first
    for (let i = 0; i < 5; i++) collector.recordSubtitleQuery('movie', 'tt0111161', ['eng']);
    // Second popular title
    for (let i = 0; i < 3; i++) collector.recordSubtitleQuery('series', 'tt0944947:1:1', ['eng']);
    // Low-count title
    collector.recordSubtitleQuery('movie', 'tt0000001', ['eng']);
    // New title exceeds maxMedia=3 -> must evict tt0000001 (count 1), NOT tt0111161 (count 5)
    for (let i = 0; i < 2; i++) collector.recordSubtitleQuery('movie', 'tt0000002', ['eng']);

    const topBefore = collector.snapshot().topMedia.map((m) => [m.imdbId, m.count]);
    expect(topBefore).toEqual([
      ['tt0111161', 5],
      ['tt0944947', 3],
      ['tt0000002', 2]
    ]);

    collector.flushToDisk();
    const reloaded = new MetricsCollector({
      persistPath: file,
      maxUsers: 10,
      maxMedia: 3,
      persistInTest: true
    });
    const topAfter = reloaded.snapshot().topMedia.map((m) => [m.imdbId, m.count]);
    expect(topAfter).toEqual([
      ['tt0111161', 5],
      ['tt0944947', 3],
      ['tt0000002', 2]
    ]);
  });

  it('reports process uptime in uptimeSeconds even when persisted startedAt is days old', () => {
    const { file } = makeTempMetricsPath();
    const tenDaysAgo = Date.now() - 10 * 24 * 3600 * 1000;
    fs.writeFileSync(
      file,
      JSON.stringify({
        startedAt: tenDaysAgo,
        totalRequests: 42,
        totalBytesSent: 1000,
        totalBytesReceived: 0,
        byRoute: {},
        byStatus: { '2xx': 42, '3xx': 0, '4xx': 0, '5xx': 0 },
        users: [],
        topLanguages: [],
        topMedia: []
      }),
      'utf8'
    );

    const reloaded = new MetricsCollector({
      persistPath: file,
      persistInTest: true
    });
    const snap = reloaded.snapshot();
    expect(snap.startedAt).toBe(new Date(tenDaysAgo).toISOString());
    expect(snap.uptimeSeconds).toBeLessThan(30);
    expect(snap.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('compacts config prefixes without swallowing /subtitles/:type/:id segments', () => {
    const stdB64WithSlash = 'eyJsYW5ndWFnZXMiOlsiZW5nIl0sInByb3ZpZGVycyI6WyJ3eXppZSJdfQ/extraSeg';
    expect(
      compactRequestPathForLog(
        `/${stdB64WithSlash}/subtitles/movie/tt31036941/videoHash=5f49751aa6933efb.json`
      )
    ).toBe('/<cfg>/subtitles/movie/tt31036941/videoHash=5f49751aa6933efb.json');

    const urlSafeCfg = 'eyJsYW5ndWFnZXMiOlsiZW5nIiwic3BhIl0sInByb3ZpZGVycyI6WyJ3eXppZSJdfQ';
    expect(
      compactRequestPathForLog(`/${urlSafeCfg}/subtitles/series/tt0903747:1:3/filename=BB.mkv.json`)
    ).toBe('/<cfg>/subtitles/series/tt0903747:1:3/filename=BB.mkv.json');
    expect(compactRequestPathForLog(`/${urlSafeCfg}/widgets.json`)).toBe('/<cfg>/widgets.json');
  });

  it('tracks config flags, playback vs prewarm splits, language coverage, and AI token totals across persistence', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({
      persistPath: file,
      persistInTest: true
    });

    const userReq = makeReq('203.0.113.10', '/cfg/subtitles/movie/tt0111161.json');
    collector.recordConfigFlags(userReq, {
      configHash: 'abc123def0',
      dualSubtitles: true,
      dualSubtitlesAnnotate: true,
      aiMode: 'fallback',
      hasByokAi: true,
      hasOsKey: false,
      hasSubdlKey: true,
      proxySubtitles: true,
      numLanguages: 2
    });
    collector.recordPlaybackEvent(userReq, 'search');
    collector.recordPlaybackEvent(userReq, 'subFetch', { lang: 'spa' });
    collector.recordPlaybackEvent(userReq, 'translate', { cacheHit: true, lang: 'jpn', origin: 'user' });
    collector.recordPlaybackEvent(userReq, 'dual', { cacheHit: true, lang: 'jpn+eng', origin: 'user' });
    const searchOnlyReq = makeReq('203.0.113.11', '/cfg/subtitles/movie/tt0111161.json');
    collector.recordPlaybackEvent(searchOnlyReq, 'search');
    collector.recordPlaybackEvent(null, 'translate', { origin: 'prewarm' });
    collector.recordPlaybackEvent(null, 'dual', { origin: 'prewarm' });
    collector.recordTranslation('cacheHit', 1, false, 'user');
    collector.recordTranslation('dualCacheHit', 1, false, 'user');
    collector.recordTranslation('geminiByok', 420, false, 'prewarm');
    collector.recordTranslation('geminiByok', 310, false, 'user');
    collector.recordLanguageCoverage('jpn', 0, true);
    collector.recordLanguageCoverage('jpn', 4, false);
    collector.recordAiUsage({
      task: 'translate',
      durationMs: 310,
      inputTokens: 1200,
      outputTokens: 800,
      origin: 'user'
    });
    collector.recordAiUsage({
      task: 'annotate',
      durationMs: 500,
      inputTokens: 2000,
      outputTokens: 450,
      origin: 'user'
    });
    collector.recordAiUsage({
      task: 'transcribe',
      durationMs: 1500,
      inputTokens: 3000,
      outputTokens: 600,
      origin: 'user'
    });
    collector.recordAiUsage({
      task: 'translate',
      durationMs: 420,
      inputTokens: 900,
      outputTokens: 550,
      origin: 'prewarm'
    });

    collector.flushToDisk();
    const reloaded = new MetricsCollector({
      persistPath: file,
      persistInTest: true
    });
    const snap = reloaded.snapshot();

    expect(snap.features.active7d).toMatchObject({
      dual: 1,
      annotate: 1,
      aiFallback: 1,
      hasByokAi: 1,
      hasOsKey: 0,
      hasSubdlKey: 1,
      uniqueConfigs: 1,
      usersWithSubFetch: 1,
      usersWithTranslate: 1,
      usersWithDual: 1,
      uniqueDownloaders: 1,
      usersSubOnly: 0,
      usersMultiDownload: 1,
      usersSearchOnly: 1
    });
    expect(snap.downloaders.active7d).toEqual({
      unique: 1,
      subOnly: 0,
      multiDownload: 1,
      searchOnly: 1,
      conversionPercent: 50
    });
    expect(snap.playback).toEqual({
      searches: 2,
      subFetches: 1,
      translateUserHits: 1,
      translateCacheHits: 1,
      dualUserHits: 1,
      dualCacheHits: 1,
      prewarmTranslateStarted: 1,
      prewarmDualStarted: 1,
      transcribeRequests: 0
    });
    expect(snap.translations.cacheHit.count).toBe(1);
    expect(snap.translations.dualCacheHit.count).toBe(1);
    expect(snap.translationByOrigin.user.count).toBe(1);
    expect(snap.translationByOrigin.prewarm.count).toBe(1);
    expect(snap.playedLanguages).toEqual([
      { lang: 'spa', count: 1 },
      { lang: 'jpn', count: 1 },
      { lang: 'jpn+eng', count: 1 }
    ]);
    expect(snap.languageCoverage).toEqual([
      { lang: 'jpn', queries: 2, providerEmpty: 1, aiOffered: 1, emptyRatePercent: 50 }
    ]);
    expect(snap.aiUsage.translate).toMatchObject({
      calls: 2,
      inputTokens: 2100,
      outputTokens: 1350,
      userCalls: 1,
      prewarmCalls: 1
    });
    expect(snap.aiUsage.annotate.calls).toBe(1);
    expect(snap.aiUsage.transcribe.calls).toBe(1);

    const prom = reloaded.prometheusLatencyMetrics();
    expect(prom).toContain('rosettasubs_playback_events_total{kind="prewarm_translate"} 1');
    expect(prom).toContain('rosettasubs_ai_tokens_total{task="translate",direction="input"} 2100');
    expect(prom).toContain('rosettasubs_language_provider_empty_total{lang="jpn"} 1');
    expect(prom).toContain('rosettasubs_language_ai_offered_total{lang="jpn"} 1');
    expect(prom).toContain('rosettasubs_played_languages_total{lang="jpn+eng"} 1');
    expect(prom).toContain('rosettasubs_translation_engine_total{engine="dualCacheHit"} 1');
    expect(prom).toContain('rosettasubs_translation_origin_total{origin="prewarm"} 1');
    expect(prom).toContain('rosettasubs_feature_users{window="7d",feature="dual"} 1');
    expect(prom).toContain('rosettasubs_feature_users{window="7d",feature="unique_downloaders"} 1');
    expect(prom).toContain('rosettasubs_unique_downloaders{window="7d"} 1');
    expect(prom).toContain('rosettasubs_search_only_users{window="7d"} 1');
    expect(prom).toContain('rosettasubs_downloader_conversion_percent{window="7d"} 50');
    expect(prom).toContain('rosettasubs_retention_rate_percent{window="d1"}');
    expect(prom).toContain('rosettasubs_user_requests_quantile{scope="daily",quantile="0.95"}');
  });

  it('computes rolling D1/D7/D30 cohort retention and daily request quantiles', () => {
    const { file } = makeTempMetricsPath();
    const now = Date.now();
    const dayMs = 86_400_000;
    const todayDay = Math.floor(now / dayMs);
    const makeUser = (
      hash: string,
      firstDaysAgo: number,
      lastDaysAgo: number,
      todayReqs: number,
      peakReqs: number,
      totalReqs: number
    ) => [
      hash,
      {
        firstSeen: (todayDay - firstDaysAgo) * dayMs + 1000,
        lastSeen: (todayDay - lastDaysAgo) * dayMs + 1000,
        requests: totalReqs,
        bytesSent: 100,
        country: 'US',
        activeDays: [todayDay - firstDaysAgo, todayDay - lastDaysAgo].filter(
          (v, idx, arr) => arr.indexOf(v) === idx
        ),
        lastDay: lastDaysAgo === 0 ? todayDay : todayDay - lastDaysAgo,
        lastDayRequests: lastDaysAgo === 0 ? todayReqs : 1,
        peakDayRequests: peakReqs
      }
    ];

    fs.writeFileSync(
      file,
      JSON.stringify({
        startedAt: now - 40 * dayMs,
        totalRequests: 100,
        totalBytesSent: 1000,
        totalBytesReceived: 0,
        byRoute: {},
        byStatus: { '2xx': 100, '3xx': 0, '4xx': 0, '5xx': 0 },
        users: [
          makeUser('u1', 35, 0, 10, 12, 50), // D1, D7, D30 retained
          makeUser('u2', 10, 2, 0, 5, 20), // D1, D7 retained; not D30 eligible
          makeUser('u3', 3, 3, 0, 2, 2), // D1 eligible & churned; not D7 eligible
          makeUser('u4', 0, 0, 4, 4, 4) // not eligible yet
        ],
        topLanguages: [],
        topMedia: []
      }),
      'utf8'
    );

    const reloaded = new MetricsCollector({
      persistPath: file,
      persistInTest: true
    });
    const snap = reloaded.snapshot();

    expect(snap.retention.retentionMode).toBe('rolling_on_or_after');
    expect(snap.retention.d1).toEqual({ eligible: 3, retained: 2, ratePercent: 66.7 });
    expect(snap.retention.d7).toEqual({ eligible: 2, retained: 2, ratePercent: 100 });
    expect(snap.retention.d30).toEqual({ eligible: 1, retained: 1, ratePercent: 100 });
    expect(snap.retention.weeklyCohorts.length).toBeGreaterThanOrEqual(2);
    expect(snap.usageQuantiles.activeTodayUsers).toBe(2);
    expect(snap.usageQuantiles.dailyRequests).toEqual({
      p50: 10,
      p90: 10,
      p95: 10,
      p99: 10,
      max: 10
    });
    expect(snap.usageQuantiles.peakDailyRequests.max).toBe(12);
    expect(snap.usageQuantiles.lifetimeRequests.max).toBe(50);
  });

  it('defaults MAX_TRACKED_USERS well above 50k and honors METRICS_MAX_USERS override', () => {
    expect(MAX_TRACKED_USERS).toBeGreaterThanOrEqual(250_000);

    const { file } = makeTempMetricsPath();
    const prev = process.env.METRICS_MAX_USERS;
    process.env.METRICS_MAX_USERS = '3';
    try {
      const collector = new MetricsCollector({ persistPath: file, persistInTest: false });
      for (let i = 1; i <= 5; i++) {
        collector.recordRequest({
          req: makeReq(`198.51.100.${i}`),
          status: 200,
          durationMs: 5,
          bytesSent: 50,
          bytesReceived: 0
        });
      }
      const snap = collector.snapshot();
      expect(snap.users.totalUnique).toBe(3);
      expect(snap.users.active7d).toBe(3);
      expect(snap.users.lifetimeUnique).toBe(5);
    } finally {
      if (prev === undefined) delete process.env.METRICS_MAX_USERS;
      else process.env.METRICS_MAX_USERS = prev;
    }
  });

  it('classifies, persists, and exports upstream provider error reasons', () => {
    expect(classifyProviderErrorReason(429)).toBe('rate_limit');
    expect(classifyProviderErrorReason(401)).toBe('auth');
    expect(classifyProviderErrorReason(503)).toBe('http_5xx');
    expect(classifyProviderErrorReason(422)).toBe('http_4xx');
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    expect(classifyProviderErrorReason(abortErr)).toBe('timeout');
    expect(classifyProviderErrorReason(new Error('fetch failed'))).toBe('network');

    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({ persistPath: file, persistInTest: true });
    collector.recordProviderCall('wyzie', 2500, 0, true, 'timeout');
    collector.recordProviderCall('wyzie', 120, 0, true, 'http_5xx', 502);
    collector.recordProviderCall('osv3', 1200, 0, true, 'timeout');
    collector.recordProviderCall('wyzie', 150, 10, false);
    collector.flushToDisk();

    const reloaded = new MetricsCollector({ persistPath: file, persistInTest: true });
    const snap = reloaded.snapshot();
    expect(snap.providers.wyzie.errors).toBe(2);
    expect(snap.providers.wyzie.errorReasons).toEqual({ timeout: 1, http_5xx: 1 });
    expect(snap.providers.osv3.errorReasons).toEqual({ timeout: 1 });

    const prom = reloaded.prometheusLatencyMetrics();
    expect(prom).toContain('rosettasubs_provider_errors_by_reason_total{provider="wyzie",reason="timeout"} 1');
    expect(prom).toContain('rosettasubs_provider_errors_by_reason_total{provider="wyzie",reason="http_5xx"} 1');
    expect(prom).toContain('rosettasubs_provider_errors_by_reason_total{provider="osv3",reason="timeout"} 1');
  });

  it('exports bounded rosettasubs_users_by_country (top 15 + OTHER) for 1h and 24h windows', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({ persistPath: file, persistInTest: false });
    const countries = [
      'US', 'BR', 'PT', 'DE', 'FR', 'ES', 'GB', 'IT',
      'NL', 'PL', 'TR', 'CA', 'MX', 'AR', 'SE', 'NO', 'FI'
    ];
    for (let i = 0; i < countries.length; i++) {
      const req = {
        path: '/manifest.json',
        originalUrl: '/manifest.json',
        method: 'GET',
        headers: {
          'cf-connecting-ip': `203.0.113.${i + 1}`,
          'cf-ipcountry': countries[i]
        },
        socket: { remoteAddress: '127.0.0.1' },
        ip: `203.0.113.${i + 1}`,
        query: {}
      } as unknown as Request;
      collector.recordRequest({
        req,
        status: 200,
        durationMs: 5,
        bytesSent: 50,
        bytesReceived: 0
      });
    }
    const prom = collector.prometheusLatencyMetrics();
    expect(prom).toContain('rosettasubs_users_by_country{window="1h",country="US"} 1');
    expect(prom).toContain('rosettasubs_users_by_country{window="24h",country="BR"} 1');
    expect(prom).toContain('rosettasubs_users_by_country{window="1h",country="OTHER"} 2');
    expect(prom).toContain('rosettasubs_users_by_country{window="24h",country="OTHER"} 2');
  });

  it('sanitizes country/imdbId/type, ignores spoofed x-real-client-* on direct CF requests, and checks STATS_TOKEN safely', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({ persistPath: file });
    collector.recordSubtitleQuery('<script>alert(1)</script>', 'tt1"onclick="alert(1)', ['eng']);
    collector.recordSubtitleQuery('movie', 'tt0133093', ['eng']);
    expect(collector.snapshot().topMedia.map((m) => `${m.imdbId}:${m.type}`)).toEqual(['tt0133093:movie']);

    collector.recordSubtitleQuery('bad/type!', 'tt0111161', ['eng']);
    expect(collector.snapshot().topMedia.find((m) => m.imdbId === 'tt0111161')?.type).toBe('other');

    const spoofedCfReq = {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'cf-ipcountry': 'BR',
        'x-real-client-ip': '198.51.100.99',
        'x-real-client-country': '<img src=x onerror=alert(1)>'
      },
      socket: { remoteAddress: '127.0.0.1' },
      query: {}
    } as unknown as Request;
    const directCfReq = {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'cf-ipcountry': 'BR'
      },
      socket: { remoteAddress: '127.0.0.1' },
      query: {}
    } as unknown as Request;
    expect(extractClientHashAndCountry(spoofedCfReq)).toEqual(extractClientHashAndCountry(directCfReq));

    const badRenderCountry = {
      headers: {
        'x-real-client-country': '<svg onload=alert(1)>'
      },
      socket: { remoteAddress: '127.0.0.1' },
      query: { via: 'render' }
    } as unknown as Request;
    expect(extractClientHashAndCountry(badRenderCountry).country).toBe('XX');

    // Without RENDER_PROXY_SECRET, ?via=render preserves legacy Render attribution only with a valid IP
    const spoofedViaRender = {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'cf-ipcountry': 'BR',
        'x-real-client-ip': '198.51.100.99',
        'x-real-client-country': 'DE'
      },
      socket: { remoteAddress: '127.0.0.1' },
      query: { via: 'render' }
    } as unknown as Request;
    expect(extractClientHashAndCountry(spoofedViaRender).country).toBe('DE');

    const invalidIpViaRender = {
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'cf-ipcountry': 'BR',
        'x-real-client-ip': 'not-an-ip',
        'x-real-client-country': 'DE'
      },
      socket: { remoteAddress: '127.0.0.1' },
      query: { via: 'render' }
    } as unknown as Request;
    expect(extractClientHashAndCountry(invalidIpViaRender)).toEqual(extractClientHashAndCountry(directCfReq));

    const prevRenderSecret = process.env.RENDER_PROXY_SECRET;
    try {
      process.env.RENDER_PROXY_SECRET = 'render-hmac-test';
      const trustedRender = {
        headers: {
          'cf-connecting-ip': '203.0.113.10',
          'cf-ipcountry': 'US',
          'x-real-client-ip': '198.51.100.99',
          'x-real-client-country': 'DE',
          'x-render-proxy-secret': 'render-hmac-test'
        },
        socket: { remoteAddress: '127.0.0.1' },
        query: { via: 'render' }
      } as unknown as Request;
      expect(extractClientHashAndCountry(trustedRender).country).toBe('DE');
      // With RENDER_PROXY_SECRET configured, ?via=render alone is strictly rejected
      expect(extractClientHashAndCountry(spoofedViaRender).country).toBe('BR');
    } finally {
      if (prevRenderSecret === undefined) delete process.env.RENDER_PROXY_SECRET;
      else process.env.RENDER_PROXY_SECRET = prevRenderSecret;
    }

    // compactRequestPathForLog redacts slash/encoded/trailingless /eyJ configs and passkey=
    expect(compactRequestPathForLog('/eyJabc/def%2Fghi==')).toBe('/<cfg>');
    expect(compactRequestPathForLog('/eyJabc/def/manifest.json')).toBe('/<cfg>/manifest.json');
    expect(compactRequestPathForLog('/sub/shorttok')).toBe('/sub/<token>');
    expect(compactRequestPathForLog('/subtitles/movie/tt1?passkey=mysecret')).toBe('/subtitles/movie/tt1?passkey=<redacted>');

    const prevToken = process.env.STATS_TOKEN;
    try {
      process.env.STATS_TOKEN = 's3cr3t-tok';
      expect(
        isPrivateLanRequest({
          headers: { 'cf-connecting-ip': '203.0.113.1', authorization: 'Bearer s3cr3t-tok' },
          socket: { remoteAddress: '203.0.113.1' },
          query: {}
        } as unknown as Request)
      ).toBe(true);
      expect(
        isPrivateLanRequest({
          headers: { 'cf-connecting-ip': '203.0.113.1', authorization: 'Bearer wrong' },
          socket: { remoteAddress: '203.0.113.1' },
          query: {}
        } as unknown as Request)
      ).toBe(false);
    } finally {
      if (prevToken === undefined) delete process.env.STATS_TOKEN;
      else process.env.STATS_TOKEN = prevToken;
    }
  });

  it('classifies AI error reasons, tracks downloader-only quantiles, bot suspects, and translate cache-hit user split', () => {
    expect(classifyAiErrorReason(429)).toBe('rate_limit');
    expect(classifyAiErrorReason(new Error('Gemini API error (400): API_KEY_INVALID'))).toBe('auth');
    expect(classifyAiErrorReason(new Error('Request timed out'))).toBe('timeout');
    expect(classifyAiErrorReason(new Error('AI translation returned empty JSON batch'))).toBe('parse_empty');
    expect(classifyAiErrorReason(503)).toBe('http_5xx');
    expect(classifyAiErrorReason(400)).toBe('http_4xx');
    expect(classifyAiErrorReason(new Error('socket hang up'))).toBe('network');

    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({ persistPath: file, persistInTest: true });

    const humanReq = makeReq('203.0.113.20', '/cfg/subtitles/movie/tt1.json');
    for (let i = 0; i < 3; i++) {
      collector.recordRequest({ req: humanReq, status: 200, durationMs: 10, bytesSent: 50, bytesReceived: 0 });
    }
    collector.recordPlaybackEvent(humanReq, 'translate', { cacheHit: true, lang: 'spa', origin: 'user' });
    collector.recordPlaybackEvent(humanReq, 'translate', { cacheHit: false, lang: 'spa', origin: 'user' });

    const botReq = makeReq('198.51.100.99', '/subtitles/movie/tt1.json');
    for (let i = 0; i < 502; i++) {
      collector.recordRequest({ req: botReq, status: 200, durationMs: 5, bytesSent: 50, bytesReceived: 0 });
    }
    collector.recordPlaybackEvent(botReq, 'search');

    collector.recordAiUsage({
      task: 'annotate',
      durationMs: 250,
      isError: true,
      errorReason: 'rate_limit',
      origin: 'user'
    });

    const snap = collector.snapshot();
    expect(snap.features.active7d.usersWithTranslateCacheHit).toBe(1);
    expect(snap.features.active7d.usersWithTranslateMiss).toBe(1);
    expect(snap.usageQuantiles.botSuspectUsers).toBe(1);
    expect(snap.usageQuantiles.downloaderActiveTodayUsers).toBe(1);
    expect(snap.usageQuantiles.dailyRequests.max).toBe(502);
    expect(snap.usageQuantiles.downloaderDailyRequests.max).toBe(3);
    expect(snap.aiUsage.annotate.errorReasons).toEqual({ rate_limit: 1 });

    const prom = collector.prometheusLatencyMetrics();
    expect(prom).toContain('rosettasubs_ai_error_reasons_total{task="annotate",reason="rate_limit"} 1');
    expect(prom).toContain('rosettasubs_bot_suspect_users 1');
    expect(prom).toContain('rosettasubs_downloader_active_today_users 1');
    expect(prom).toContain('rosettasubs_downloader_requests_quantile{scope="daily",quantile="max"} 3');
    expect(prom).toContain('rosettasubs_feature_users{window="7d",feature="users_with_translate_cache_hit"} 1');
    expect(prom).toContain('rosettasubs_feature_users{window="7d",feature="users_with_translate_miss"} 1');
  });

  it('separates /go/ routes from configure, persists funnel counts, and exports Prometheus star metrics', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({ persistPath: file, persistInTest: true });

    collector.recordRequest({
      req: makeReq('203.0.113.31', '/configure'),
      status: 200,
      durationMs: 12,
      bytesSent: 5000,
      bytesReceived: 0
    });
    collector.recordConfigureView(false);
    collector.recordConfigureView(true);
    collector.recordInstallClick('stremio');
    collector.recordInstallClick('web');
    collector.recordInstallClick('invalid-method');

    const installReq = makeReq('203.0.113.31', '/go/install');
    collector.recordRequest({
      req: installReq,
      status: 204,
      durationMs: 2,
      bytesSent: 0,
      bytesReceived: 0
    });
    collector.recordRequest({
      req: { ...makeReq('203.0.113.31', '/configure'), method: 'HEAD' } as Request,
      status: 200,
      durationMs: 1,
      bytesSent: 0,
      bytesReceived: 0
    });
    collector.recordRequest({
      req: makeReq('203.0.113.31', '/configure/'),
      status: 200,
      durationMs: 8,
      bytesSent: 5000,
      bytesReceived: 0
    });

    const starReq = makeReq('203.0.113.31', '/go/star');
    collector.recordRequest({
      req: starReq,
      status: 302,
      durationMs: 3,
      bytesSent: 0,
      bytesReceived: 0
    });
    expect(collector.recordStarClick(starReq, 'returning')).toBe('returning');
    expect(collector.recordStarClick(starReq, 'github')).toBe('github');

    collector.flushToDisk();
    const reloaded = new MetricsCollector({ persistPath: file, persistInTest: true });
    const snap = reloaded.snapshot();

    expect(snap.traffic.byRoute.configure.count).toBe(2);
    expect(snap.traffic.byRoute.installClick.count).toBe(1);
    expect(snap.traffic.byRoute.starClick.count).toBe(1);
    expect(snap.starClicks.total).toBe(2);
    expect(snap.starClicks.marketplaceTotal).toBe(1);
    expect(snap.starClicks.uniqueUsers).toBe(1);
    expect(snap.starClicks.bySource.returning).toBe(1);
    expect(snap.starClicks.bySource.github).toBe(1);
    expect(snap.configureFunnel).toEqual({
      views: { fresh: 1, returning: 1, total: 2 },
      installClicks: {
        total: 3,
        byMethod: { stremio: 2, web: 1, nuvio: 0, copy: 0 }
      }
    });

    const prom = reloaded.prometheusLatencyMetrics();
    expect(prom).toContain('rosettasubs_star_clicks_total 2');
    expect(prom).toContain('rosettasubs_star_clicks_by_source_total{source="returning"} 1');
    expect(prom).toContain('rosettasubs_star_clicks_by_source_total{source="github"} 1');
    expect(prom).toContain('rosettasubs_star_clicks_unique_users 1');
    expect(prom).toContain('rosettasubs_configure_views_total{kind="fresh"} 1');
    expect(prom).toContain('rosettasubs_configure_views_total{kind="returning"} 1');
    expect(prom).toContain('rosettasubs_install_clicks_total{method="stremio"} 2');
    expect(prom).toContain('rosettasubs_install_clicks_total{method="web"} 1');
  });

  it('tracks and persists subtitleDownloads by source and exposes Prometheus series', () => {
    const { file } = makeTempMetricsPath();
    const collector = new MetricsCollector({ persistPath: file, persistInTest: true });
    collector.recordSubtitleDownload('osv3');
    collector.recordSubtitleDownload('osv3');
    collector.recordSubtitleDownload('wyzie');
    collector.recordSubtitleDownload('cache');
    collector.recordSubtitleDownload('archive');

    collector.flushToDisk();
    const reloaded = new MetricsCollector({ persistPath: file, persistInTest: true });
    expect(reloaded.snapshot().subtitleDownloads).toEqual({
      total: 5,
      bySource: { osv3: 2, wyzie: 1, cache: 1, archive: 1 }
    });
    const prom = reloaded.prometheusLatencyMetrics();
    expect(prom).toContain('rosettasubs_subtitle_downloads_total{source="osv3"} 2');
    expect(prom).toContain('rosettasubs_subtitle_downloads_total{source="wyzie"} 1');
    expect(prom).toContain('rosettasubs_subtitle_downloads_total{source="cache"} 1');
    expect(prom).toContain('rosettasubs_subtitle_downloads_total{source="archive"} 1');
  });
});
