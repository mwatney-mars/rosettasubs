import crypto from 'crypto';
import express, { Request, Response } from 'express';
import cors from 'cors';
import {
  decodeConfig,
  decodeDualToken,
  decodeProxyToken,
  decodeTranslateToken,
  getGeoDefaultLanguages,
  getServerAiConfig
} from './config';
import { buildManifest } from './manifest';
import { renderConfigurePage } from './ui/configureHtml';
import { renderDashboardPage } from './ui/dashboardHtml';
import { LOGO_PNG, LOGO_SVG } from './ui/logo';
import { getStremioSubtitles, parseStremioSubtitleRequest } from './providers';
import {
  SubtitleRateLimitError,
  canonicalSubtitleCacheUrl,
  fetchAndNormalizeSubtitle,
  isPermanentSubtitleUnavailableError,
  isSubdlDownloadRateLimitError
} from './providers/fetcher';
import { scheduleNextEpisodePrefetch } from './providers/nextEpisodePrefetch';
import { translateSrtContent } from './ai/multimodal';
import { mergeDualSrt, prependRenderMigrationBanner } from './subtitleConverter';
import { cleanSubtitleAdsAndCreditsWithStats } from './subtitleCleaner';
import {
  checkFpsDriftAgainstReference,
  inspectSubtitleSanity,
  inspectTranslationQuality
} from './subtitleQa';
import { searchCache, subtitleContentCache } from './cache';
import {
  AccessLogContext,
  AccessLogger,
  accessLogger as defaultAccessLogger,
  buildAccessLogConfig,
  computeConfigHash,
  extractCfColo,
  extractUpstreamHost
} from './accessLog';
import {
  RateLimitOptions,
  RateLimiter,
  extractRateLimitClientIp,
  sendRateLimited
} from './rateLimit';
import {
  JobOrigin,
  StarClickSource,
  compactRequestPathForLog,
  extractClientHashAndCountry,
  getSearchLatencyExperimentArm,
  isPrivateLanRequest,
  metrics,
  sanitizeErrorMessageForLog,
  sanitizeUpstreamUrlForLog
} from './metrics';
import { syncFeedback } from './providers/syncFeedback';
import { DualTokenPayload, TranslateTokenPayload } from './types';
import { UnsafeUrlError } from './urlSafety';

function resolveBaseUrl(req: Request): string {
  const configuredUrl = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (configuredUrl) {
    return configuredUrl.replace(/\/+$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host') || 'localhost:7000';
  return `${proto}://${host}`;
}

function setSecurityHeaders(_req: Request, res: Response, next: () => void): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
}

function normalizePath(reqPath: string): string {
  return (reqPath || '/').replace(/\/+$/, '').toLowerCase() || '/';
}

const LIKELY_BOT_UA_RE =
  /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|whatsapp|telegram|discordbot|headless|lighthouse|uptime|monitor|curl|wget|python-requests|aiohttp|go-http-client|axios|node-fetch|duckduckbot|yandex|baiduspider|applebot|amazonbot|gptbot|claudebot|bytespider|semrush|ahrefs|mj12|petalbot|meta-externalagent|prerender|phantomjs|puppeteer|playwright/i;

function isLikelyBotUserAgent(ua: string): boolean {
  return Boolean(ua) && LIKELY_BOT_UA_RE.test(ua);
}

export function createApp(options?: {
  enablePrewarm?: boolean;
  accessLogger?: AccessLogger;
  rateLimit?: RateLimitOptions;
}) {
  const app = express();
  const prewarmEnabled = options?.enablePrewarm ?? process.env.NODE_ENV !== 'test';
  const accessLog = options?.accessLogger ?? defaultAccessLogger;
  const rateLimiter = new RateLimiter(options?.rateLimit);
  const manifestRateLimit = rateLimiter.middleware('manifest');
  const subtitlesRateLimit = rateLimiter.middleware('subtitles');
  const subRateLimit = rateLimiter.middleware('sub');
  const translateRateLimit = rateLimiter.middleware('translate');
  const dualRateLimit = rateLimiter.middleware('dual');
  const getAccessLogContext = (res: Response): AccessLogContext => {
    if (!res.locals.accessLog) {
      res.locals.accessLog = {} as AccessLogContext;
    }
    return res.locals.accessLog as AccessLogContext;
  };
  const recentLogs: string[] = [];
  const logEvent = (msg: string) => {
    const entry = `${new Date().toISOString()} ${msg}`;
    recentLogs.push(entry);
    if (recentLogs.length > 100) recentLogs.shift();
    if (process.env.NODE_ENV !== 'test') {
      process.stdout.write(`${entry}\n`);
    }
  };

  app.set('trust proxy', true);
  app.use(setSecurityHeaders);
  app.use(cors());
  app.use(express.json({ limit: '100kb' }));

  app.use(async (req: Request, res: Response, next) => {
    const normPath = normalizePath(req.path);
    if (normPath === '/metrics') {
      if (!isPrivateLanRequest(req)) {
        res.status(404).send('Not found');
        return;
      }
      next();
      return;
    }
    const redirectBase = (
      process.env.REDIRECT_TO_URL ||
      (process.env.RENDER === 'true' ? 'https://rosettasubs.mwatney.com' : '')
    )
      .trim()
      .replace(/\/+$/, '');
    if (
      !redirectBase ||
      normPath === '/health' ||
      normPath === '/metrics' ||
      normPath === '/robots.txt' ||
      normPath === '/favicon.ico' ||
      normPath === '/logo.svg' ||
      normPath === '/logo.png' ||
      normPath === '/icon.png' ||
      normPath === '/apple-touch-icon.png'
    ) {
      next();
      return;
    }
    const orig = req.originalUrl || '/';
    const sep = orig.includes('?') ? '&' : '?';
    const targetPath =
      req.path === '/'
        ? '/configure'
        : orig;
    const targetSep = targetPath.includes('?') ? '&' : '?';
    const targetUrl = targetPath.includes('via=render')
      ? `${redirectBase}${targetPath}`
      : `${redirectBase}${targetPath}${targetSep}via=render`;

    const isConfigureUi = req.path === '/' || req.path === '/configure' || req.path.endsWith('/configure');
    if (isConfigureUi) {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.redirect(307, targetUrl);
      return;
    }

    // For Stremio Add-on API & Subtitle routes (/manifest.json, /subtitles/*, /sub/*, /translate/*, /dual/*),
    // transparently proxy to the new backend so legacy Stremio clients on *.onrender.com work with 100%
    // backward compatibility (no cross-origin redirect issues) while executing on rosettasubs.mwatney.com.
    try {
      const clientIp =
        (req.headers['cf-connecting-ip'] as string)?.trim() ||
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        req.socket?.remoteAddress ||
        '';
      const clientCountry = ((req.headers['cf-ipcountry'] as string) || '').trim();
      const clientContinent = ((req.headers['cf-ipcontinent'] as string) || '').trim();
      const clientRegion = ((req.headers['cf-region-code'] as string) || '').trim();
      const clientTimezone = ((req.headers['cf-timezone'] as string) || '').trim();
      const clientCfColo = extractCfColo(((req.headers['cf-ray'] as string) || '').trim());
      const upstreamHeaders: Record<string, string> = {
        Accept: (req.headers.accept as string) || '*/*',
        'User-Agent': (req.headers['user-agent'] as string) || 'RosettaSubs-RenderProxy/1.1'
      };
      if (clientIp) upstreamHeaders['x-real-client-ip'] = clientIp;
      if (clientCountry) upstreamHeaders['x-real-client-country'] = clientCountry;
      if (clientContinent) upstreamHeaders['x-real-client-continent'] = clientContinent;
      if (clientRegion) upstreamHeaders['x-real-client-region'] = clientRegion;
      if (clientTimezone) upstreamHeaders['x-real-client-timezone'] = clientTimezone;
      if (clientCfColo) upstreamHeaders['x-real-client-cf-colo'] = clientCfColo;
      const renderProxySecret = process.env.RENDER_PROXY_SECRET?.trim();
      if (renderProxySecret) upstreamHeaders['x-render-proxy-secret'] = renderProxySecret;
      if (req.headers['content-type']) {
        upstreamHeaders['Content-Type'] = String(req.headers['content-type']);
      }

      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: upstreamHeaders,
        body:
          req.method !== 'GET' && req.method !== 'HEAD' && req.body
            ? JSON.stringify(req.body)
            : undefined
      });

      const contentType = upstreamRes.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);
      const cacheControl = upstreamRes.headers.get('cache-control');
      if (cacheControl) res.setHeader('Cache-Control', cacheControl);

      const buf = Buffer.from(await upstreamRes.arrayBuffer());
      res.status(upstreamRes.status).send(buf);
    } catch {
      const fallbackUrl = orig.includes('via=render')
        ? `${redirectBase}${orig}`
        : `${redirectBase}${orig}${sep}via=render`;
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.redirect(307, fallbackUrl);
    }
  });

  app.use((req: Request, res: Response, next) => {
    const normPath = normalizePath(req.path);
    if (
      normPath === '/health' ||
      normPath === '/metrics' ||
      normPath === '/logo.svg' ||
      normPath === '/logo.png' ||
      normPath === '/icon.png' ||
      normPath === '/apple-touch-icon.png' ||
      normPath === '/robots.txt' ||
      normPath === '/favicon.ico' ||
      normPath.startsWith('/stats') ||
      normPath.startsWith('/api/stats')
    ) {
      next();
      return;
    }
    const start = Date.now();
    const reqBytes = Number(req.headers['content-length']) || 0;
    res.on('finish', () => {
      const durationMs = Date.now() - start;
      const contentLen = Number(res.getHeader('content-length')) || 0;
      const reqUa = String(req.headers['user-agent'] || '');
      const isUiOrGoRoute =
        normPath === '/' || normPath.endsWith('/configure') || normPath.startsWith('/go/');
      if (req.method !== 'HEAD' && !(isUiOrGoRoute && isLikelyBotUserAgent(reqUa))) {
        metrics.recordRequest({
          req,
          status: res.statusCode,
          durationMs,
          bytesSent: contentLen,
          bytesReceived: reqBytes,
          searchExperiment: res.locals.searchExperiment
        });
      }
      accessLog.record({
        req,
        res,
        durationMs,
        bytesSent: contentLen,
        bytesReceived: reqBytes,
        context: res.locals.accessLog as AccessLogContext | undefined
      });
      const ua = String(req.headers['user-agent'] || '-').replace(/[\r\n\x00-\x1f\x7f]/g, ' ');
      const compactUrl = compactRequestPathForLog(req.originalUrl);
      const shortPath =
        compactUrl.length > 140 ? `${compactUrl.slice(0, 140)}...` : compactUrl;
      logEvent(
        `[HTTP] ${req.method} ${shortPath} -> ${res.statusCode} (${durationMs}ms) ua="${ua}"`
      );
    });
    next();
  });

  app.get('/', (_req: Request, res: Response) => {
    res.redirect('/configure');
  });

  app.get('/health', (req: Request, res: Response) => {
    const isPrivate = isPrivateLanRequest(req);
    res.json({
      status: 'ok',
      cache: {
        search: searchCache.stats(),
        subtitles: subtitleContentCache.stats()
      },
      ...(isPrivate ? { recentLogs } : {})
    });
  });

  app.get('/metrics', (req: Request, res: Response) => {
    if (!isPrivateLanRequest(req)) {
      res.status(404).send('Not found');
      return;
    }
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`${metrics.prometheusLatencyMetrics()}${accessLog.prometheusMetrics()}`);
  });

  app.get('/stats', (req: Request, res: Response) => {
    if (!isPrivateLanRequest(req)) {
      res.status(404).send('Not found');
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(renderDashboardPage());
  });

  app.get('/api/stats', (req: Request, res: Response) => {
    if (!isPrivateLanRequest(req)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ ...metrics.snapshot(), accessLog: accessLog.stats() });
  });

  app.get(['/logo.svg', '/:config/logo.svg'], (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(LOGO_SVG);
  });

  app.get(
    [
      '/logo.png',
      '/icon.png',
      '/apple-touch-icon.png',
      '/:config/logo.png',
      '/:config/icon.png',
      '/:config/apple-touch-icon.png'
    ],
    (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(LOGO_PNG);
    }
  );

  app.get(['/favicon.ico', '/:config/favicon.ico'], (_req: Request, res: Response) => {
    res.redirect(301, '/logo.svg');
  });

  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(
      [
        'User-agent: *',
        'Allow: /configure',
        'Allow: /manifest.json',
        'Disallow: /subtitles/',
        'Disallow: /sub/',
        'Disallow: /translate/',
        'Disallow: /dual/',
        'Disallow: /stats',
        'Disallow: /api/',
        'Disallow: /go/'
      ].join('\n') + '\n'
    );
  });

  const resolveRequestConfig = (req: Request) => {
    if (req.params.config) {
      return decodeConfig(req.params.config);
    }
    const cleaned = req.path
      .replace(/\/manifest\.json$/i, '')
      .replace(/\/configure$/i, '')
      .replace(/\/subtitles\/.*$/i, '')
      .replace(/^\/+|\/+$/g, '');
    if (!cleaned) {
      return decodeConfig(undefined);
    }
    const directSegment = cleaned.split('/').find((seg) => seg.startsWith('eyJ'));
    if (directSegment && !cleaned.includes('/')) {
      return decodeConfig(directSegment);
    }
    // Handle standard base64 tokens containing '/' or paths with trailing '/configure'
    const withoutKeywords = cleaned
      .split('/')
      .filter((seg) => seg && seg !== 'configure' && seg !== 'manifest.json')
      .join('/');
    return decodeConfig(withoutKeywords || directSegment);
  };

  const hasEncodedConfigToken = (reqPath: string): boolean => {
    const cleaned = reqPath
      .replace(/\/configure\/?$/i, '')
      .replace(/^\/+|\/+$/g, '');
    return Boolean(cleaned) && /(?:^|\/)eyJ[A-Za-z0-9+/=_-]+/.test(cleaned);
  };

  app.get(['/configure', '/:config/configure', '/*/configure'], (req: Request, res: Response) => {
    const config = resolveRequestConfig(req);
    const isConfigured = hasEncodedConfigToken(req.path);
    const ua = String(req.headers['user-agent'] || '');
    if (req.method !== 'HEAD' && !isLikelyBotUserAgent(ua)) {
      metrics.recordConfigureView(isConfigured);
    }
    getAccessLogContext(res).config = buildAccessLogConfig(
      config,
      isConfigured,
      computeConfigHash(config, isConfigured)
    );
    const baseUrl = resolveBaseUrl(req);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderConfigurePage(config, baseUrl));
  });

  app.post('/go/install', manifestRateLimit, (req: Request, res: Response) => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHeader) {
      let originHost = '';
      let expectedHost = '';
      try {
        originHost = new URL(originHeader).host.toLowerCase();
        expectedHost = new URL(resolveBaseUrl(req)).host.toLowerCase();
      } catch {
        res.status(403).end();
        return;
      }
      if (!originHost || originHost !== expectedHost) {
        res.status(403).end();
        return;
      }
    }
    const methodRaw = typeof req.query.method === 'string' ? req.query.method : '';
    if (
      methodRaw !== 'stremio' &&
      methodRaw !== 'web' &&
      methodRaw !== 'nuvio' &&
      methodRaw !== 'copy'
    ) {
      res.status(400).end();
      return;
    }
    const ua = String(req.headers['user-agent'] || '');
    const isLikelyBot = isLikelyBotUserAgent(ua);
    if (!isLikelyBot) {
      metrics.recordInstallClick(methodRaw);
    }
    logEvent(`[INSTALL-CLICK] method=${methodRaw} bot=${isLikelyBot ? 1 : 0}`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.status(204).end();
  });

  app.get('/go/star', (req: Request, res: Response) => {
    const srcRaw = typeof req.query.src === 'string' ? req.query.src : 'pre';
    const src: StarClickSource =
      srcRaw === 'post' ||
      srcRaw === 'returning' ||
      srcRaw === 'topbar' ||
      srcRaw === 'github'
        ? srcRaw
        : 'pre';
    const ua = String(req.headers['user-agent'] || '');
    const isLikelyBot = isLikelyBotUserAgent(ua);
    if (req.method !== 'HEAD' && !isLikelyBot) {
      metrics.recordStarClick(req, src);
      getAccessLogContext(res).starSource = src;
    }
    const target =
      src === 'github'
        ? 'https://github.com/mwatney-mars/rosettasubs'
        : 'https://stremio-addons.net/addons/rosettasubs';
    logEvent(`[STAR-CLICK] src=${src} bot=${isLikelyBot ? 1 : 0} -> ${target}`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.redirect(302, target);
  });

  app.get(
    ['/manifest.json', '/:config/manifest.json', '/*/manifest.json'],
    manifestRateLimit,
    (req: Request, res: Response) => {
      const config = resolveRequestConfig(req);
      const isConfigured = req.path !== '/manifest.json';
      getAccessLogContext(res).config = buildAccessLogConfig(
        config,
        isConfigured,
        computeConfigHash(config, isConfigured)
      );
      res.setHeader(
        'Cache-Control',
        'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400'
      );
      res.json(buildManifest(config, isConfigured, resolveBaseUrl(req)));
    }
  );

  const inFlightJobs = new Map<string, Promise<string>>();
  const recentTranslateQa = new Map<
    string,
    { ok: boolean; issues: string[]; unchangedRatio: number }
  >();
  let activePrewarms = 0;
  const envPrewarmMax = Number(process.env.PREWARM_MAX_CONCURRENT);
  const MAX_CONCURRENT_PREWARMS =
    Number.isFinite(envPrewarmMax) && envPrewarmMax >= 0 ? Math.floor(envPrewarmMax) : 2;
  const prewarmEnvEnabled = process.env.PREWARM_ENABLED !== 'false';

  const prepareTranslationJob = (payload: TranslateTokenPayload, origin: JobOrigin = 'user') => {
    const serverAi = getServerAiConfig();
    const canonSrc = canonicalSubtitleCacheUrl(payload.src.u);
    const sharedKey = `tr:shared:${payload.fromLang}:${payload.toLang}:${canonSrc}:${payload.src.se ?? ''}:${payload.src.ep ?? ''}`;
    const cached = subtitleContentCache.get(sharedKey);
    const jobKey = sharedKey;

    const getOrStartJob = (): Promise<string> => {
      let job = inFlightJobs.get(jobKey);
      if (!job) {
        job = (async () => {
          const rawSourceSrt = await fetchAndNormalizeSubtitle(
            {
              ...payload.src,
              l: payload.src.l || payload.fromLang
            },
            8000,
            { allowAnyLangRescue: true }
          );
          let sourceSrt = rawSourceSrt;
          if (payload.src.ca !== 0) {
            const cleanRes = cleanSubtitleAdsAndCreditsWithStats(rawSourceSrt);
            metrics.recordAdClean(cleanRes);
            sourceSrt = cleanRes.srt;
          }
          const translatedSrt = await translateSrtContent({
            srtContent: sourceSrt,
            fromLang: payload.fromLang,
            toLang: payload.toLang,
            aiProvider: serverAi.aiProvider,
            apiKey: serverAi.apiKey,
            model: serverAi.model,
            baseUrl: serverAi.baseUrl,
            origin
          });

          if (translatedSrt.trim()) {
            const qa = inspectTranslationQuality(
              sourceSrt,
              translatedSrt,
              payload.fromLang,
              payload.toLang
            );
            metrics.recordQualityCheck('translate', qa.ok, qa.issues, { lang: payload.toLang });
            recentTranslateQa.set(jobKey, {
              ok: qa.ok,
              issues: qa.issues,
              unchangedRatio: qa.unchangedRatio
            });
            if (recentTranslateQa.size > 200) {
              const oldest = recentTranslateQa.keys().next().value;
              if (oldest !== undefined) recentTranslateQa.delete(oldest);
            }
            if (qa.ok) {
              subtitleContentCache.set(sharedKey, translatedSrt);
            } else {
              logEvent(
                `[TRANSLATE-QA-SKIP] ${payload.fromLang}->${payload.toLang} issues=${qa.issues.join(',')} unchanged=${qa.unchangedRatio}`
              );
            }
          } else {
            recentTranslateQa.set(jobKey, {
              ok: false,
              issues: ['empty'],
              unchangedRatio: 0
            });
          }
          return translatedSrt;
        })();
        inFlightJobs.set(jobKey, job);
        void job.catch(() => {}).finally(() => {
          inFlightJobs.delete(jobKey);
        });
      }
      return job;
    };

    return { cached, jobKey, inFlight: inFlightJobs.has(jobKey), getOrStartJob };
  };

  const prepareDualJob = (payload: DualTokenPayload, origin: JobOrigin = 'user') => {
    const serverAi = getServerAiConfig();
    const cacheKey = [
      'dual',
      canonicalSubtitleCacheUrl(payload.primary?.u ?? ''),
      canonicalSubtitleCacheUrl(payload.secondary?.u ?? ''),
      payload.primaryLang,
      payload.secondaryLang,
      payload.primary?.se ?? payload.secondary?.se ?? '',
      payload.primary?.ep ?? payload.secondary?.ep ?? ''
    ].join(':');
    const cached = subtitleContentCache.get(cacheKey);
    const jobKey = cacheKey;

    const getOrStartJob = (): Promise<string> => {
      let job = inFlightJobs.get(jobKey);
      if (!job) {
        job = (async () => {
          let primarySrt = '';
          let secondarySrt = '';

          if (payload.primary && payload.secondary) {
            [primarySrt, secondarySrt] = await Promise.all([
              fetchAndNormalizeSubtitle({
                ...payload.primary,
                l: payload.primary.l || payload.primaryLang
              }),
              fetchAndNormalizeSubtitle({
                ...payload.secondary,
                l: payload.secondary.l || payload.secondaryLang
              })
            ]);
          } else if (payload.primary) {
            primarySrt = await fetchAndNormalizeSubtitle({
              ...payload.primary,
              l: payload.primary.l || payload.primaryLang
            });
            secondarySrt = await translateSrtContent({
              srtContent: primarySrt,
              fromLang: payload.primaryLang,
              toLang: payload.secondaryLang,
              aiProvider: serverAi.aiProvider,
              apiKey: serverAi.apiKey,
              model: serverAi.model,
              baseUrl: serverAi.baseUrl,
              origin
            });
          } else if (payload.secondary) {
            secondarySrt = await fetchAndNormalizeSubtitle({
              ...payload.secondary,
              l: payload.secondary.l || payload.secondaryLang
            });
            primarySrt = await translateSrtContent({
              srtContent: secondarySrt,
              fromLang: payload.secondaryLang,
              toLang: payload.primaryLang,
              aiProvider: serverAi.aiProvider,
              apiKey: serverAi.apiKey,
              model: serverAi.model,
              baseUrl: serverAi.baseUrl,
              origin
            });
          }

          const merged = mergeDualSrt(primarySrt, secondarySrt);
          if (merged.trim()) {
            subtitleContentCache.set(cacheKey, merged);
          }
          return merged;
        })();
        inFlightJobs.set(jobKey, job);
        void job.catch(() => {}).finally(() => {
          inFlightJobs.delete(jobKey);
        });
      }
      return job;
    };

    return { cached, jobKey, inFlight: inFlightJobs.has(jobKey), getOrStartJob };
  };

  const handleSubtitles = async (req: Request, res: Response) => {
    let searchExperimentArm: ReturnType<typeof getSearchLatencyExperimentArm>;
    try {
      const baseConfig = resolveRequestConfig(req);
      const isConfiguredSubtitlesReq = !req.path.startsWith('/subtitles/');
      const { clientHash, country } = extractClientHashAndCountry(req);
      const geoDefaultLangs = !isConfiguredSubtitlesReq
        ? getGeoDefaultLanguages(country)
        : null;
      const config = geoDefaultLangs
        ? { ...baseConfig, languages: geoDefaultLangs }
        : baseConfig;
      const { type } = req.params;
      const rawId = req.params.id.replace(/\.json$/i, '');
      const rawExtra = req.params.extra;

      const query = parseStremioSubtitleRequest(type, rawId, rawExtra, config.languages);
      metrics.recordSubtitleQuery(type, query.imdbId, config.languages);
      const configHash = computeConfigHash(config, isConfiguredSubtitlesReq);
      const logCtx = getAccessLogContext(res);
      logCtx.config = buildAccessLogConfig(config, isConfiguredSubtitlesReq, configHash);
      logCtx.media = {
        type,
        imdbId: query.imdbId,
        season: query.season ?? null,
        episode: query.episode ?? null,
        hasVideoHash: Boolean(query.videoHash),
        videoSize: query.videoSize ?? null,
        hasFilename: Boolean(query.filename)
      };
      metrics.recordConfigFlags(req, {
        configHash,
        dualSubtitles: config.dualSubtitles,
        dualSubtitlesAnnotate: false,
        aiMode: config.aiMode,
        hasByokAi: false,
        hasOsKey: Boolean(config.openSubtitlesApiKey),
        hasSubdlKey: Boolean(config.subdlApiKey),
        proxySubtitles: config.proxySubtitles,
        numLanguages: config.languages.length
      });
      metrics.recordPlaybackEvent(req, 'search');
      const baseUrl = resolveBaseUrl(req);
      const descriptiveLang = req.query.descriptiveLang === '1';
      const viaRender = req.query.via === 'render';
      searchExperimentArm = getSearchLatencyExperimentArm(req);
      const configuredBudget = Number(process.env.SUBTITLE_SEARCH_AB_TEST_BUDGET_MS);
      const searchResponseBudgetMs =
        searchExperimentArm === 'budget'
          ? Number.isFinite(configuredBudget)
            ? Math.max(100, Math.min(3500, Math.round(configuredBudget)))
            : 1000
          : undefined;
      res.locals.searchExperiment = searchExperimentArm;
      if (query.videoHash) {
        syncFeedback.rememberVideoHash(
          clientHash,
          query.imdbId,
          query.season,
          query.episode,
          query.videoHash
        );
      }
      const subtitles = await getStremioSubtitles(query, config, baseUrl, {
        descriptiveLang,
        viaRender,
        searchExperimentArm,
        searchResponseBudgetMs,
        onLanguageCoverage: (lang, providerCount, aiOffered) => {
          metrics.recordLanguageCoverage(lang, providerCount, aiOffered);
        }
      });
      const providerSubCount = subtitles.filter(
        (s) => !s.url.includes('/dual/') && !s.url.includes('/translate/')
      ).length;
      const shouldPrewarmTranslate =
        isConfiguredSubtitlesReq || providerSubCount === 0;
      if (
        prewarmEnabled &&
        prewarmEnvEnabled &&
        Boolean(query.videoHash) &&
        (config.aiMode !== 'off' || config.dualSubtitles) &&
        activePrewarms < MAX_CONCURRENT_PREWARMS
      ) {
        const tryStartPrewarm = (
          jobKey: string,
          cached: string | undefined,
          startFn: () => Promise<string>,
          logLabel: string
        ) => {
          if (!cached && !inFlightJobs.has(jobKey) && activePrewarms < MAX_CONCURRENT_PREWARMS) {
            activePrewarms++;
            void startFn()
              .then(() => logEvent(`[PREWARM-OK] ${logLabel}`))
              .catch(() => {})
              .finally(() => {
                activePrewarms = Math.max(0, activePrewarms - 1);
              });
          }
        };

        const firstDualSub = subtitles.find((s) => s.url.includes('/dual/'));
        const dualTokenMatch = firstDualSub?.url.match(/\/dual\/([^/?]+?)(?:\.srt)?(?:$|\?)/);
        const prewarmDualPayload = dualTokenMatch ? decodeDualToken(dualTokenMatch[1]) : null;
        if (
          prewarmDualPayload &&
          (prewarmDualPayload.primary || prewarmDualPayload.secondary)
        ) {
          const { cached, jobKey, getOrStartJob } = prepareDualJob(prewarmDualPayload, 'prewarm');
          if (!cached && !inFlightJobs.has(jobKey) && activePrewarms < MAX_CONCURRENT_PREWARMS) {
            metrics.recordPlaybackEvent(null, 'dual', { origin: 'prewarm' });
          }
          tryStartPrewarm(
            jobKey,
            cached,
            getOrStartJob,
            `dual ${prewarmDualPayload.primaryLang}+${prewarmDualPayload.secondaryLang}`
          );
        }

        const firstTranslateSub = subtitles.find((s) => s.url.includes('/translate/'));
        const tokenMatch = firstTranslateSub?.url.match(
          /\/translate\/([^/?]+?)(?:\.srt)?(?:$|\?)/
        );
        const prewarmPayload = tokenMatch ? decodeTranslateToken(tokenMatch[1]) : null;
        if (
          shouldPrewarmTranslate &&
          prewarmPayload &&
          prewarmPayload.src &&
          prewarmPayload.toLang
        ) {
          const { cached, jobKey, getOrStartJob } = prepareTranslationJob(prewarmPayload, 'prewarm');
          if (!cached && !inFlightJobs.has(jobKey) && activePrewarms < MAX_CONCURRENT_PREWARMS) {
            metrics.recordPlaybackEvent(null, 'translate', { origin: 'prewarm' });
          }
          tryStartPrewarm(
            jobKey,
            cached,
            getOrStartJob,
            `${prewarmPayload.fromLang}->${prewarmPayload.toLang} u=${sanitizeUpstreamUrlForLog(prewarmPayload.src.u)}`
          );
        }
      }

      const dualCount = subtitles.filter((s) => s.url.includes('/dual/')).length;
      const aiCount = subtitles.filter((s) => s.url.includes('/translate/')).length;
      const langsReturned = Array.from(new Set(subtitles.map((s) => s.lang))).slice(0, 20);
      logCtx.subtitles = {
        count: subtitles.length,
        providerCount: Math.max(0, subtitles.length - dualCount - aiCount),
        aiCount,
        dualCount,
        empty: subtitles.length === 0,
        descriptiveLang,
        searchExperimentArm: searchExperimentArm ?? null,
        langsReturned
      };

      logEvent(
        `[SUBTITLES] type=${type} id=${rawId} extra=${rawExtra || '-'} langs=${config.languages.join(',')} count=${subtitles.length} sample=${subtitles
          .slice(0, 5)
          .map((s) => `${s.id}(${s.lang})`)
          .join(',')}`
      );

      res.setHeader('Vary', isConfiguredSubtitlesReq ? 'Origin' : 'Origin, CF-IPCountry');
      res.setHeader(
        'Cache-Control',
        searchExperimentArm
          ? 'private, no-store'
          : isConfiguredSubtitlesReq
            ? 'public, max-age=900, s-maxage=3600, stale-while-revalidate=86400'
            : 'private, max-age=300'
      );
      if (searchExperimentArm) {
        metrics.recordSearchExperimentOutcome(searchExperimentArm, subtitles.length);
      }
      res.json({
        subtitles,
        cacheMaxAge: searchExperimentArm ? 0 : 900,
        staleRevalidate: searchExperimentArm ? 0 : 1800,
        staleError: searchExperimentArm ? 0 : 86400
      });
    } catch (err) {
      if (searchExperimentArm) {
        metrics.recordSearchExperimentOutcome(searchExperimentArm, 0);
      }
      getAccessLogContext(res).error = {
        message: err instanceof Error ? err.message : String(err)
      };
      logEvent(`[SUBTITLES-ERR] ${err instanceof Error ? err.message : String(err)}`);
      res.json({ subtitles: [] });
    }
  };

  app.get('/subtitles/:type/:id/:extra.json', subtitlesRateLimit, handleSubtitles);
  app.get('/subtitles/:type/:id.json', subtitlesRateLimit, handleSubtitles);
  app.get('/:config/subtitles/:type/:id/:extra.json', subtitlesRateLimit, handleSubtitles);
  app.get('/:config/subtitles/:type/:id.json', subtitlesRateLimit, handleSubtitles);
  app.get('/*/subtitles/:type/:id/:extra.json', subtitlesRateLimit, handleSubtitles);
  app.get('/*/subtitles/:type/:id.json', subtitlesRateLimit, handleSubtitles);
  app.get(
    ['/subtitles/:type/*', '/:config/subtitles/:type/*', '/*/subtitles/:type/*'],
    (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
      res.json({ subtitles: [] });
    }
   );

  app.get(['/stream/*', '/:config/stream/*', '/*/stream/*'], (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    res.json({ streams: [] });
  });

  app.get(['/catalog/*', '/:config/catalog/*', '/*/catalog/*'], (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    res.json({ metas: [] });
  });

  app.get(['/meta/*', '/:config/meta/*', '/*/meta/*'], (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
    res.json({ meta: null });
  });

  const sendSubtitleResponse = (
    req: Request,
    res: Response,
    srt: string,
    directCacheControl: string
  ) => {
    const viaRender = req.query.via === 'render';
    const body = viaRender ? prependRenderMigrationBanner(srt) : srt;
    res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
    res.setHeader(
      'Cache-Control',
      directCacheControl === 'no-store'
        ? 'no-store'
        : viaRender
          ? 'public, max-age=3600'
          : directCacheControl
    );
    res.send(body);
  };

  const resolveSubtitleErrorStatus = (err: unknown): number =>
    err instanceof UnsafeUrlError
      ? 400
      : isPermanentSubtitleUnavailableError(err)
        ? 404
        : isSubdlDownloadRateLimitError(err)
          ? 429
          : 502;

  app.get('/sub/:token', subRateLimit, async (req: Request, res: Response) => {
    const payload = decodeProxyToken(req.params.token);
    const logCtx = getAccessLogContext(res);
    if (!payload || !payload.u) {
      logCtx.subFetch = {
        lang: null,
        format: null,
        hasFallback: false,
        fallbackCount: 0,
        imdbId: null,
        season: null,
        episode: null,
        upstreamHost: null,
        validToken: false
      };
      logCtx.error = { code: 'invalid_token', message: 'Invalid subtitle token' };
      logEvent(`[SUB-400] invalid token (len=${req.params.token.length})`);
      res.status(400).send('Invalid subtitle token');
      return;
    }

    logCtx.subFetch = {
      lang: payload.l ?? null,
      format: payload.f ?? null,
      hasFallback: Boolean(payload.fb || (payload.fbs && payload.fbs.length > 0)),
      fallbackCount: (payload.fb ? 1 : 0) + (payload.fbs?.length ?? 0),
      imdbId: payload.id ?? null,
      season: payload.se ?? null,
      episode: payload.ep ?? null,
      upstreamHost: extractUpstreamHost(payload.u),
      validToken: true
    };
    const { clientHash: subClientHash } = extractClientHashAndCountry(req);
    try {
      const srt = await fetchAndNormalizeSubtitle(payload, 12000, {
        checkMissRateLimit: () =>
          rateLimiter.checkMiss('sub', extractRateLimitClientIp(req), req.params.token)
      });
      metrics.recordPlaybackEvent(req, 'subFetch', { lang: payload.l });
      const sanity = inspectSubtitleSanity(srt, {
        expectedLang: payload.l,
        isMovie: Boolean(payload.id && payload.se === undefined && payload.ep === undefined)
      });
      const qaIssues = [...sanity.issues];
      if (sanity.ok && payload.id) {
        const titleKey = `${payload.id}:${payload.se ?? ''}:${payload.ep ?? ''}`;
        const fpsDrift = checkFpsDriftAgainstReference(titleKey, payload.l, srt);
        if (fpsDrift.drifted) {
          qaIssues.push('fps_drift');
          logEvent(
            `[SUB-FPS-DRIFT] id=${titleKey} lang=${payload.l ?? '-'} ref=${fpsDrift.referenceLang ?? '-'} ratio=${fpsDrift.ratio}`
          );
        }
      }
      metrics.recordQualityCheck('sub', sanity.ok, qaIssues);
      logCtx.qa = {
        kind: 'sub',
        ok: sanity.ok,
        issues: qaIssues,
        lang: payload.l ?? null
      };
      if (sanity.ok) {
        syncFeedback.recordSubtitlePick({
          clientHash: subClientHash,
          imdbId: payload.id,
          season: payload.se,
          episode: payload.ep,
          lang: payload.l,
          canonicalUrl: canonicalSubtitleCacheUrl(payload.u)
        });
        if (payload.id && payload.se !== undefined && payload.ep !== undefined && payload.l) {
          scheduleNextEpisodePrefetch({
            imdbId: payload.id,
            season: payload.se,
            episode: payload.ep + 1,
            lang: payload.l
          });
        }
      }
      logEvent(
        `[SUB-OK] u=${sanitizeUpstreamUrlForLog(payload.u)} fb=${sanitizeUpstreamUrlForLog(payload.fb)} bytes=${Buffer.byteLength(srt, 'utf8')} se=${payload.se ?? '-'} ep=${payload.ep ?? '-'}`
      );
      let outputSrt = srt;
      if (payload.ca !== 0) {
        const cleanRes = cleanSubtitleAdsAndCreditsWithStats(srt);
        metrics.recordAdClean(cleanRes);
        outputSrt = cleanRes.srt;
      }
      sendSubtitleResponse(
        req,
        res,
        outputSrt,
        !sanity.ok || !outputSrt.trim()
          ? 'no-store'
          : 'public, max-age=86400, s-maxage=604800, immutable'
      );
    } catch (err) {
      if (err instanceof SubtitleRateLimitError) {
        sendRateLimited(res, err);
        return;
      }
      const rawMsg = err instanceof Error ? err.message : 'Subtitle fetch failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = resolveSubtitleErrorStatus(err);
      if (status === 429) res.setHeader('Retry-After', '300');
      logCtx.error = { code: `http_${status}`, message: msg };
      logEvent(
        `[SUB-ERR] u=${sanitizeUpstreamUrlForLog(payload.u)} fb=${sanitizeUpstreamUrlForLog(payload.fb)} err="${msg}"`
      );
      res.status(status).send(msg);
    }
  });

  app.get('/translate/:token', translateRateLimit, async (req: Request, res: Response) => {
    const payload = decodeTranslateToken(req.params.token);
    const logCtx = getAccessLogContext(res);
    if (!payload || !payload.src || !payload.toLang) {
      logCtx.translation = {
        fromLang: null,
        toLang: null,
        aiProvider: null,
        aiModel: null,
        hasByokAi: false,
        cacheHit: false,
        upstreamHost: null,
        validToken: false
      };
      logCtx.error = { code: 'invalid_token', message: 'Invalid translation token' };
      res.status(400).send('Invalid translation token');
      return;
    }

    const serverAi = getServerAiConfig();
    const { cached, jobKey, inFlight, getOrStartJob } = prepareTranslationJob(payload, 'user');
    logCtx.translation = {
      fromLang: payload.fromLang ?? null,
      toLang: payload.toLang,
      aiProvider: serverAi.aiProvider,
      aiModel: serverAi.model ?? null,
      hasByokAi: false,
      cacheHit: Boolean(cached),
      upstreamHost: extractUpstreamHost(payload.src.u),
      validToken: true
    };
    if (cached) {
      metrics.recordPlaybackEvent(req, 'translate', {
        cacheHit: true,
        lang: payload.toLang,
        origin: 'user'
      });
      metrics.recordTranslation('cacheHit', 1, false, 'user');
      sendSubtitleResponse(
        req,
        res,
        cached,
        'public, max-age=86400, s-maxage=604800, immutable'
      );
      return;
    }

    if (!inFlight) {
      const missLimitBlock = rateLimiter.checkMiss(
        'translate',
        extractRateLimitClientIp(req),
        req.params.token
      );
      if (missLimitBlock) {
        sendRateLimited(res, missLimitBlock);
        return;
      }
    }

    metrics.recordPlaybackEvent(req, 'translate', {
      cacheHit: false,
      lang: payload.toLang,
      origin: 'user'
    });

    try {
      const translatedSrt = await getOrStartJob();
      const trQa = recentTranslateQa.get(jobKey);
      if (trQa) {
        logCtx.qa = {
          kind: 'translate',
          ok: trQa.ok,
          issues: trQa.issues,
          lang: payload.toLang,
          fromLang: payload.fromLang ?? null,
          unchangedRatio: trQa.unchangedRatio
        };
      }

      logEvent(
        `[TRANSLATE-OK] provider=${serverAi.aiProvider} ${payload.fromLang}->${payload.toLang} u=${sanitizeUpstreamUrlForLog(payload.src.u)} bytes=${Buffer.byteLength(translatedSrt, 'utf8')}`
      );
      sendSubtitleResponse(
        req,
        res,
        translatedSrt,
        !translatedSrt.trim() || (trQa && !trQa.ok)
          ? 'no-store'
          : 'public, max-age=86400, s-maxage=604800, immutable'
      );
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Subtitle translation failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = resolveSubtitleErrorStatus(err);
      if (status === 429) res.setHeader('Retry-After', '300');
      logCtx.error = { code: `http_${status}`, message: msg };
      logEvent(
        `[TRANSLATE-ERR] provider=${serverAi.aiProvider} ${payload.fromLang}->${payload.toLang} u=${sanitizeUpstreamUrlForLog(payload.src.u)} err="${msg.replace(/\s+/g, ' ').slice(0, 500)}"`
      );
      res.status(status).send(msg);
    }
  });

  app.get('/dual/:token', dualRateLimit, async (req: Request, res: Response) => {
    const payload = decodeDualToken(req.params.token);
    const logCtx = getAccessLogContext(res);
    if (
      !payload ||
      (!payload.primary && !payload.secondary) ||
      !payload.primaryLang ||
      !payload.secondaryLang
    ) {
      logCtx.dual = {
        primaryLang: null,
        secondaryLang: null,
        hasPrimary: false,
        hasSecondary: false,
        annotate: false,
        aiProvider: null,
        hasByokAi: false,
        cacheHit: false,
        upstreamHost: null,
        validToken: false
      };
      logCtx.error = { code: 'invalid_token', message: 'Invalid dual subtitle token' };
      res.status(400).send('Invalid dual subtitle token');
      return;
    }

    const serverAi = getServerAiConfig();
    const { cached, inFlight, getOrStartJob } = prepareDualJob(payload, 'user');
    logCtx.dual = {
      primaryLang: payload.primaryLang,
      secondaryLang: payload.secondaryLang,
      hasPrimary: Boolean(payload.primary),
      hasSecondary: Boolean(payload.secondary),
      annotate: false,
      aiProvider: serverAi.aiProvider,
      hasByokAi: false,
      cacheHit: Boolean(cached),
      upstreamHost: extractUpstreamHost(payload.primary?.u || payload.secondary?.u),
      validToken: true
    };
    if (cached) {
      metrics.recordPlaybackEvent(req, 'dual', {
        cacheHit: true,
        lang: `${payload.primaryLang}+${payload.secondaryLang}`,
        origin: 'user'
      });
      metrics.recordTranslation('dualCacheHit', 1, false, 'user');
      sendSubtitleResponse(
        req,
        res,
        cached,
        'public, max-age=86400, s-maxage=604800, immutable'
      );
      return;
    }

    if (!inFlight) {
      const dualMissBlock = rateLimiter.checkMiss(
        'dual',
        extractRateLimitClientIp(req),
        req.params.token
      );
      if (dualMissBlock) {
        sendRateLimited(res, dualMissBlock);
        return;
      }
    }

    metrics.recordPlaybackEvent(req, 'dual', {
      cacheHit: false,
      lang: `${payload.primaryLang}+${payload.secondaryLang}`,
      origin: 'user'
    });

    try {
      const merged = await getOrStartJob();

      logEvent(
        `[DUAL-OK] ${payload.primaryLang}+${payload.secondaryLang} bytes=${Buffer.byteLength(merged, 'utf8')}`
      );
      sendSubtitleResponse(
        req,
        res,
        merged,
        !merged.trim() ? 'no-store' : 'public, max-age=86400, s-maxage=604800, immutable'
      );
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Dual subtitle generation failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = resolveSubtitleErrorStatus(err);
      if (status === 429) res.setHeader('Retry-After', '300');
      logCtx.error = { code: `http_${status}`, message: msg };
      logEvent(
        `[DUAL-ERR] ${payload.primaryLang}+${payload.secondaryLang} u=${sanitizeUpstreamUrlForLog(payload.primary?.u || payload.secondary?.u)} err="${msg.replace(/\s+/g, ' ').slice(0, 500)}"`
      );
      res.status(status).send(msg);
    }
  });

  return app;
}

export interface StatsAppCallbacks {
  onPrepareHandoff?: () => void;
  onPromote?: () => void;
  onCancelHandoff?: () => void;
}

export function createStatsApp(callbacks?: StatsAppCallbacks) {
  const statsApp = express();
  statsApp.use(setSecurityHeaders);
  statsApp.use((req: Request, res: Response, next) => {
    if (!isPrivateLanRequest(req)) {
      res.status(404).send('Not found');
      return;
    }
    next();
  });

  statsApp.get('/logo.svg', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.send(LOGO_SVG);
  });

  statsApp.get(['/', '/stats'], (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(renderDashboardPage());
  });

  statsApp.get('/api/stats', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ ...metrics.snapshot(), accessLog: defaultAccessLogger.stats() });
  });

  statsApp.get('/metrics', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`${metrics.prometheusLatencyMetrics()}${defaultAccessLogger.prometheusMetrics()}`);
  });

  if (callbacks?.onPrepareHandoff) {
    statsApp.post('/internal/prepare-handoff', (_req: Request, res: Response) => {
      callbacks.onPrepareHandoff!();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, state: 'prepared' });
    });
  }

  if (callbacks?.onPromote) {
    statsApp.post('/internal/promote', (_req: Request, res: Response) => {
      callbacks.onPromote!();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, state: 'active' });
    });
  }

  if (callbacks?.onCancelHandoff) {
    statsApp.post('/internal/cancel-handoff', (_req: Request, res: Response) => {
      callbacks.onCancelHandoff!();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, state: 'active' });
    });
  }

  return statsApp;
}
