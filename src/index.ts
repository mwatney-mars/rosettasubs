import 'dotenv/config';
import dns from 'dns';
import { createApp, createStatsApp } from './app';

dns.setDefaultResultOrder('ipv4first');
import { getDefaultConfig } from './config';
import { searchCache, subtitleContentCache } from './cache';
import { accessLogger } from './accessLog';
import { metrics } from './metrics';
import { syncFeedback } from './providers/syncFeedback';
import { subtitleArchive } from './subtitleArchive';
import { markActiveSlot, shouldStartPaused } from './handoff';
import { fetchRawSubtitles, parseStremioSubtitleRequest } from './providers';
import { syncAllWyzieKeysUsage } from './providers/wyzie';

const port = Number(process.env.PORT) || 7000;
const statsPort = Number(process.env.STATS_PORT) || 7001;
const isRenderEdge = Boolean(process.env.REDIRECT_TO_URL || process.env.RENDER === 'true');
const app = createApp();

const WARMUP_TARGETS: Array<[string, string]> = [
  ['movie', 'tt0111161'],
  ['movie', 'tt0133093'],
  ['movie', 'tt0468569'],
  ['movie', 'tt1375666'],
  ['movie', 'tt15398776'],
  ['movie', 'tt1392170'],
  ['movie', 'tt4154796'],
  ['series', 'tt0108778:1:1'],
  ['series', 'tt0903747:1:1'],
  ['series', 'tt0944947:1:1'],
  ['series', 'tt4574334:1:1']
];

async function warmupPopularCache() {
  if (process.env.REDIRECT_TO_URL || process.env.RENDER === 'true') return;
  const cfg = getDefaultConfig();
  await Promise.allSettled(
    WARMUP_TARGETS.map(([type, id]) =>
      fetchRawSubtitles(parseStremioSubtitleRequest(type, id, undefined, cfg.languages), cfg)
    )
  );
}

const waitForPromote = shouldStartPaused();
let backgroundStarted = false;
let usageTimer: ReturnType<typeof setInterval> | null = null;

function startBackgroundTasks(): void {
  if (backgroundStarted || isRenderEdge || process.env.NODE_ENV === 'test') return;
  backgroundStarted = true;
  void syncAllWyzieKeysUsage();
  usageTimer = setInterval(() => void syncAllWyzieKeysUsage(), 10 * 60_000);
  usageTimer.unref();
  void warmupPopularCache();
}

const server = app.listen(port, '0.0.0.0', () => {
  process.stdout.write(`Stremio Multimodal Subtitles Add-on listening on http://localhost:${port}\n`);
  process.stdout.write(`Manifest URL: http://localhost:${port}/manifest.json\n`);
  process.stdout.write(`Configure URL: http://localhost:${port}/configure\n`);
  if (!waitForPromote) {
    startBackgroundTasks();
  } else {
    process.stdout.write('Waiting for blue/green promotion before enabling disk writes\n');
  }
});

let statsServer: ReturnType<typeof app.listen> | null = null;
if (!isRenderEdge) {
  const statsApp = createStatsApp({
    onPrepareHandoff: () => {
      accessLogger.flushSync();
      metrics.flushToDisk();
      metrics.pausePersistence();
      syncFeedback.flushToDisk();
      syncFeedback.pausePersistence();
      searchCache.flushToDisk(true);
      searchCache.pausePersistence();
      subtitleContentCache.flushToDisk(true);
      subtitleContentCache.pausePersistence();
      subtitleArchive.pauseAndClose();
      process.stdout.write('[HANDOFF] Flushed and paused disk persistence\n');
    },
    onPromote: () => {
      metrics.resumePersistence(true);
      syncFeedback.resumePersistence(true);
      searchCache.resumePersistence(true);
      subtitleContentCache.resumePersistence(true);
      subtitleArchive.resumeAndOpen();
      markActiveSlot();
      startBackgroundTasks();
      process.stdout.write('[HANDOFF] Promoted to active and resumed disk persistence\n');
    },
    onCancelHandoff: () => {
      metrics.resumePersistence(false);
      syncFeedback.resumePersistence(false);
      searchCache.resumePersistence(false);
      subtitleContentCache.resumePersistence(false);
      subtitleArchive.resumeAndOpen();
      process.stdout.write('[HANDOFF] Cancelled handoff and resumed disk persistence\n');
    }
  });
  statsServer = statsApp.listen(statsPort, '0.0.0.0', () => {
    process.stdout.write(`Private Observability Dashboard listening on http://localhost:${statsPort}\n`);
  });
}

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  if (usageTimer) clearInterval(usageTimer);

  const finalize = () => {
    accessLogger.flushSync();
    accessLogger.dispose();
    metrics.flushToDisk();
    syncFeedback.flushToDisk();
    searchCache.flushToDisk(true);
    searchCache.dispose();
    subtitleContentCache.flushToDisk(true);
    subtitleContentCache.dispose();
    subtitleArchive.pauseAndClose();
    process.exit(0);
  };

  const forceTimer = setTimeout(finalize, 10_000);
  forceTimer.unref();

  let pending = statsServer ? 2 : 1;
  const done = () => {
    pending -= 1;
    if (pending <= 0) {
      clearTimeout(forceTimer);
      finalize();
    }
  };
  server.close(done);
  if (statsServer) statsServer.close(done);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, shutdown);
}
