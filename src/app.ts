import crypto from 'crypto';
import express, { Request, Response } from 'express';
import cors from 'cors';
import {
  decodeConfig,
  decodeDualToken,
  decodeProxyToken,
  decodeTranslateToken
} from './config';
import { buildManifest } from './manifest';
import { renderConfigurePage } from './ui/configureHtml';
import { renderDashboardPage } from './ui/dashboardHtml';
import { LOGO_PNG, LOGO_SVG } from './ui/logo';
import { getStremioSubtitles, parseStremioSubtitleRequest } from './providers';
import {
  canonicalSubtitleCacheUrl,
  fetchAndNormalizeSubtitle,
  isPermanentSubtitleUnavailableError
} from './providers/fetcher';
import { annotateSrtIdioms, transcribeMediaToSrt, translateSrtContent } from './ai/multimodal';
import { mergeDualSrt, prependRenderMigrationBanner } from './subtitleConverter';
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
import { RateLimitOptions, RateLimiter } from './rateLimit';
import {
  JobOrigin,
  compactRequestPathForLog,
  getSearchLatencyExperimentArm,
  isPrivateLanRequest,
  metrics,
  sanitizeErrorMessageForLog,
  sanitizeUpstreamUrlForLog
} from './metrics';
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

function hasCustomAiBaseUrl(aiBaseUrl?: string): boolean {
  const clean = (aiBaseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return false;
  const defaultBase = (process.env.AI_BASE_URL || '').trim().replace(/\/+$/, '');
  return clean !== defaultBase;
}

function normalizePath(reqPath: string): string {
  return (reqPath || '/').replace(/\/+$/, '').toLowerCase() || '/';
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
  const defaultJson = express.json({ limit: '100kb' });
  const transcribeJson = express.json({ limit: '25mb' });
  app.use((req: Request, res: Response, next) => {
    if (req.method === 'POST' && normalizePath(req.path) === '/api/multimodal/transcribe') {
      next();
      return;
    }
    defaultJson(req, res, next);
  });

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
      metrics.recordRequest({
        req,
        status: res.statusCode,
        durationMs,
        bytesSent: contentLen,
        bytesReceived: reqBytes,
        searchExperiment: res.locals.searchExperiment
      });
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
        'Disallow: /api/'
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

  app.get(['/configure', '/:config/configure', '/*/configure'], (req: Request, res: Response) => {
    const config = resolveRequestConfig(req);
    const isConfigured = req.path !== '/configure';
    getAccessLogContext(res).config = buildAccessLogConfig(
      config,
      isConfigured,
      computeConfigHash(config, isConfigured)
    );
    const baseUrl = resolveBaseUrl(req);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(renderConfigurePage(config, baseUrl));
  });

  app.get('/go/star', (req: Request, res: Response) => {
    const srcRaw = typeof req.query.src === 'string' ? req.query.src : 'pre';
    const src = metrics.recordStarClick(req, srcRaw);
    getAccessLogContext(res).starSource = src;
    const target =
      src === 'github'
        ? 'https://github.com/mwatney-mars/rosettasubs'
        : 'https://stremio-addons.net/addons/rosettasubs';
    logEvent(`[STAR-CLICK] src=${src} -> ${target}`);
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
  let activePrewarms = 0;
  const envPrewarmMax = Number(process.env.PREWARM_MAX_CONCURRENT);
  const MAX_CONCURRENT_PREWARMS =
    Number.isFinite(envPrewarmMax) && envPrewarmMax >= 0 ? Math.floor(envPrewarmMax) : 2;
  const prewarmEnvEnabled = process.env.PREWARM_ENABLED !== 'false';

  const prepareTranslationJob = (payload: TranslateTokenPayload, origin: JobOrigin = 'user') => {
    const canonSrc = canonicalSubtitleCacheUrl(payload.src.u);
    const customBaseUrl = hasCustomAiBaseUrl(payload.aiBaseUrl);
    const baseUrlKey = customBaseUrl
      ? crypto.createHash('sha256').update(payload.aiBaseUrl!.trim()).digest('hex').slice(0, 12)
      : '';
    const cacheKey = `tr:${payload.aiProvider}:${payload.aiModel ?? ''}:${baseUrlKey}:${payload.fromLang}:${payload.toLang}:${canonSrc}:${payload.src.se ?? ''}:${payload.src.ep ?? ''}`;
    const sharedKey = `tr:shared:${payload.fromLang}:${payload.toLang}:${canonSrc}:${payload.src.se ?? ''}:${payload.src.ep ?? ''}`;
    const cached = customBaseUrl
      ? subtitleContentCache.get(cacheKey)
      : subtitleContentCache.get(sharedKey) || subtitleContentCache.get(cacheKey);
    const jobKey = payload.aiApiKey || customBaseUrl ? cacheKey : sharedKey;

    const getOrStartJob = (): Promise<string> => {
      let job = inFlightJobs.get(jobKey);
      if (!job) {
        job = (async () => {
          const sourceSrt = await fetchAndNormalizeSubtitle(
            {
              ...payload.src,
              l: payload.src.l || payload.fromLang
            },
            8000,
            { allowAnyLangRescue: true }
          );
          const translatedSrt = await translateSrtContent({
            srtContent: sourceSrt,
            fromLang: payload.fromLang,
            toLang: payload.toLang,
            aiProvider: payload.aiProvider,
            apiKey: payload.aiApiKey,
            model: payload.aiModel,
            baseUrl: payload.aiBaseUrl,
            origin
          });

          if (translatedSrt.trim()) {
            if (!customBaseUrl && !payload.aiApiKey) {
              subtitleContentCache.set(sharedKey, translatedSrt);
            }
            if (payload.aiApiKey || customBaseUrl) {
              subtitleContentCache.set(cacheKey, translatedSrt);
            }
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

    return { cached, jobKey, getOrStartJob };
  };

  const prepareDualJob = (payload: DualTokenPayload, origin: JobOrigin = 'user') => {
    const customBaseUrl = hasCustomAiBaseUrl(payload.aiBaseUrl);
    const baseUrlKey = customBaseUrl
      ? crypto.createHash('sha256').update(payload.aiBaseUrl!.trim()).digest('hex').slice(0, 12)
      : '';
    const usesAi = !payload.primary || !payload.secondary || Boolean(payload.annotate);
    const cacheKey = [
      'dual',
      canonicalSubtitleCacheUrl(payload.primary?.u ?? ''),
      canonicalSubtitleCacheUrl(payload.secondary?.u ?? ''),
      payload.primaryLang,
      payload.secondaryLang,
      payload.annotate ? 'ann1' : 'ann0',
      payload.annotate ? (payload.aiProvider ?? '') : '',
      payload.annotate ? (payload.aiModel ?? '') : '',
      usesAi ? baseUrlKey : '',
      payload.primary?.se ?? payload.secondary?.se ?? '',
      payload.primary?.ep ?? payload.secondary?.ep ?? ''
    ].join(':');
    const cached = subtitleContentCache.get(cacheKey);
    const jobKey =
      (payload.aiApiKey && payload.annotate) || (usesAi && customBaseUrl)
        ? `${cacheKey}:${(payload.aiApiKey || '').slice(-8)}`
        : cacheKey;

    const getOrStartJob = (): Promise<string> => {
      let job = inFlightJobs.get(jobKey);
      if (!job) {
        job = (async () => {
          const aiProvider = payload.aiProvider || 'gemini';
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
              aiProvider,
              apiKey: payload.aiApiKey,
              model: payload.aiModel,
              baseUrl: payload.aiBaseUrl,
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
              aiProvider,
              apiKey: payload.aiApiKey,
              model: payload.aiModel,
              baseUrl: payload.aiBaseUrl,
              origin
            });
          }

          if (payload.annotate) {
            try {
              primarySrt = await annotateSrtIdioms({
                srtContent: primarySrt,
                fromLang: payload.primaryLang,
                toLang: payload.secondaryLang,
                aiProvider,
                apiKey: payload.aiApiKey,
                model: payload.aiModel,
                baseUrl: payload.aiBaseUrl,
                origin
              });
            } catch (annErr) {
              if (annErr instanceof UnsafeUrlError) {
                throw annErr;
              }
              const annMsg = annErr instanceof Error ? annErr.message : String(annErr);
              logEvent(
                `[DUAL-WARN] annotate failed (${payload.primaryLang}->${payload.secondaryLang}), serving unannotated dual track: "${annMsg.replace(/\s+/g, ' ').slice(0, 200)}"`
              );
            }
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

    return { cached, jobKey, getOrStartJob };
  };

  const handleSubtitles = async (req: Request, res: Response) => {
    let searchExperimentArm: ReturnType<typeof getSearchLatencyExperimentArm>;
    try {
      const config = resolveRequestConfig(req);
      const { type } = req.params;
      const rawId = req.params.id.replace(/\.json$/i, '');
      const rawExtra = req.params.extra;

      const query = parseStremioSubtitleRequest(type, rawId, rawExtra, config.languages);
      metrics.recordSubtitleQuery(type, query.imdbId, config.languages);
      const isConfiguredSubtitlesReq = !req.path.startsWith('/subtitles/');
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
        dualSubtitlesAnnotate: Boolean(config.dualSubtitlesAnnotate),
        aiMode: config.aiMode,
        hasByokAi: Boolean(config.aiApiKey),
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
          (prewarmDualPayload.primary || prewarmDualPayload.secondary) &&
          !prewarmDualPayload.annotate &&
          !prewarmDualPayload.aiApiKey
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
          prewarmPayload.toLang &&
          !prewarmPayload.aiApiKey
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

      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Cache-Control',
        searchExperimentArm
          ? 'private, no-store'
          : 'public, max-age=900, s-maxage=3600, stale-while-revalidate=86400'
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
    res.setHeader('Cache-Control', viaRender ? 'public, max-age=3600' : directCacheControl);
    res.send(body);
  };

  const resolveSubtitleErrorStatus = (err: unknown): number =>
    err instanceof UnsafeUrlError
      ? 400
      : isPermanentSubtitleUnavailableError(err)
        ? 404
        : 502;

  app.get('/sub/:token', async (req: Request, res: Response) => {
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
    metrics.recordPlaybackEvent(req, 'subFetch', { lang: payload.l });
    try {
      const srt = await fetchAndNormalizeSubtitle(payload);
      logEvent(
        `[SUB-OK] u=${sanitizeUpstreamUrlForLog(payload.u)} fb=${sanitizeUpstreamUrlForLog(payload.fb)} bytes=${Buffer.byteLength(srt, 'utf8')} se=${payload.se ?? '-'} ep=${payload.ep ?? '-'}`
      );
      sendSubtitleResponse(req, res, srt, 'public, max-age=86400, s-maxage=604800, immutable');
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Subtitle fetch failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = resolveSubtitleErrorStatus(err);
      logCtx.error = { code: `http_${status}`, message: msg };
      logEvent(
        `[SUB-ERR] u=${sanitizeUpstreamUrlForLog(payload.u)} fb=${sanitizeUpstreamUrlForLog(payload.fb)} err="${msg}"`
      );
      res.status(status).send(msg);
    }
  });

  app.get('/translate/:token', async (req: Request, res: Response) => {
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

    const { cached, getOrStartJob } = prepareTranslationJob(payload, 'user');
    logCtx.translation = {
      fromLang: payload.fromLang ?? null,
      toLang: payload.toLang,
      aiProvider: payload.aiProvider ?? null,
      aiModel: payload.aiModel ?? null,
      hasByokAi: Boolean(payload.aiApiKey),
      cacheHit: Boolean(cached),
      upstreamHost: extractUpstreamHost(payload.src.u),
      validToken: true
    };
    metrics.recordPlaybackEvent(req, 'translate', {
      cacheHit: Boolean(cached),
      lang: payload.toLang,
      origin: 'user'
    });
    if (cached) {
      metrics.recordTranslation('cacheHit', 1, false, 'user');
      sendSubtitleResponse(req, res, cached, 'public, max-age=86400');
      return;
    }

    try {
      const translatedSrt = await getOrStartJob();

      logEvent(
        `[TRANSLATE-OK] provider=${payload.aiProvider} ${payload.fromLang}->${payload.toLang} u=${sanitizeUpstreamUrlForLog(payload.src.u)} bytes=${Buffer.byteLength(translatedSrt, 'utf8')}`
      );
      sendSubtitleResponse(req, res, translatedSrt, 'public, max-age=86400');
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Subtitle translation failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = resolveSubtitleErrorStatus(err);
      logCtx.error = { code: `http_${status}`, message: msg };
      logEvent(
        `[TRANSLATE-ERR] provider=${payload.aiProvider} ${payload.fromLang}->${payload.toLang} u=${sanitizeUpstreamUrlForLog(payload.src.u)} err="${msg.replace(/\s+/g, ' ').slice(0, 500)}"`
      );
      res.status(status).send(msg);
    }
  });

  app.get('/dual/:token', async (req: Request, res: Response) => {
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

    const { cached, getOrStartJob } = prepareDualJob(payload, 'user');
    logCtx.dual = {
      primaryLang: payload.primaryLang,
      secondaryLang: payload.secondaryLang,
      hasPrimary: Boolean(payload.primary),
      hasSecondary: Boolean(payload.secondary),
      annotate: Boolean(payload.annotate),
      aiProvider: payload.aiProvider ?? null,
      hasByokAi: Boolean(payload.aiApiKey),
      cacheHit: Boolean(cached),
      upstreamHost: extractUpstreamHost(payload.primary?.u || payload.secondary?.u),
      validToken: true
    };
    metrics.recordPlaybackEvent(req, 'dual', {
      cacheHit: Boolean(cached),
      lang: `${payload.primaryLang}+${payload.secondaryLang}`,
      origin: 'user'
    });
    if (cached) {
      metrics.recordTranslation('dualCacheHit', 1, false, 'user');
      sendSubtitleResponse(req, res, cached, 'public, max-age=86400');
      return;
    }

    try {
      const merged = await getOrStartJob();

      logEvent(
        `[DUAL-OK] ${payload.primaryLang}+${payload.secondaryLang} bytes=${Buffer.byteLength(merged, 'utf8')}`
      );
      sendSubtitleResponse(req, res, merged, 'public, max-age=86400');
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Dual subtitle generation failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = resolveSubtitleErrorStatus(err);
      logCtx.error = { code: `http_${status}`, message: msg };
      logEvent(
        `[DUAL-ERR] ${payload.primaryLang}+${payload.secondaryLang} u=${sanitizeUpstreamUrlForLog(payload.primary?.u || payload.secondary?.u)} err="${msg.replace(/\s+/g, ' ').slice(0, 500)}"`
      );
      res.status(status).send(msg);
    }
  });

  app.post('/api/multimodal/transcribe', transcribeJson, async (req: Request, res: Response) => {
    const { mediaBase64, mimeType, targetLang, apiKey, model, baseUrl } = req.body || {};
    const logCtx = getAccessLogContext(res);
    logCtx.transcribe = {
      targetLang: String(targetLang || 'eng'),
      mimeType: typeof mimeType === 'string' ? mimeType.slice(0, 64) : 'unknown',
      model: typeof model === 'string' && model.trim() ? model.trim().slice(0, 64) : null,
      hasByokAi: typeof apiKey === 'string' && Boolean(apiKey.trim()),
      mediaBytes: null
    };
    if (!mediaBase64 || !mimeType) {
      logCtx.error = { code: 'missing_media', message: 'mediaBase64 and mimeType are required' };
      res.status(400).json({ error: 'mediaBase64 and mimeType are required' });
      return;
    }
    // This route is public, so only accept caller-owned keys; never spend the
    // deployment's shared Gemini quota on an unauthenticated request.
    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      logCtx.error = { code: 'missing_api_key', message: 'apiKey is required for transcription' };
      res.status(401).json({ error: 'apiKey is required for transcription' });
      return;
    }
    const encodedMedia = String(mediaBase64);
    const maxEncodedBytes = 4 * Math.ceil((16 * 1024 * 1024) / 3);
    if (Buffer.byteLength(encodedMedia, 'utf8') > maxEncodedBytes) {
      logCtx.error = { code: 'payload_too_large', message: 'Media exceeds the 16 MiB limit' };
      res.status(413).json({ error: 'Media exceeds the 16 MiB limit' });
      return;
    }
    const decodedMedia = Buffer.from(encodedMedia, 'base64');
    if (decodedMedia.toString('base64') !== encodedMedia) {
      logCtx.error = { code: 'invalid_base64', message: 'mediaBase64 must be valid base64' };
      res.status(400).json({ error: 'mediaBase64 must be valid base64' });
      return;
    }
    if (decodedMedia.length > 16 * 1024 * 1024) {
      logCtx.error = { code: 'payload_too_large', message: 'Media exceeds the 16 MiB limit' };
      res.status(413).json({ error: 'Media exceeds the 16 MiB limit' });
      return;
    }
    logCtx.transcribe.mediaBytes = decodedMedia.length;

    metrics.recordPlaybackEvent(req, 'transcribe', { lang: String(targetLang || 'eng') });
    try {
      const srt = await transcribeMediaToSrt({
        mediaBase64: encodedMedia,
        mimeType: String(mimeType),
        targetLang: String(targetLang || 'eng'),
        apiKey: apiKey ? String(apiKey) : undefined,
        model: model ? String(model) : undefined,
        baseUrl: baseUrl ? String(baseUrl) : undefined
      });
      res.json({ srt });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Multimodal transcription failed';
      const msg = sanitizeErrorMessageForLog(rawMsg);
      const status = err instanceof UnsafeUrlError ? 400 : 502;
      logCtx.error = { code: `http_${status}`, message: msg };
      res.status(status).json({ error: msg });
    }
  });

  return app;
}

export function createStatsApp() {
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

  return statsApp;
}
