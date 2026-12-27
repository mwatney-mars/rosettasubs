import 'dotenv/config';
import dns from 'dns';
import { createApp, createStatsApp } from './app';

dns.setDefaultResultOrder('ipv4first');
import { getDefaultConfig } from './config';
import { searchCache, subtitleContentCache } from './cache';
import { accessLogger } from './accessLog';
import { metrics } from './metrics';
import { syncFeedback } from './providers/syncFeedback';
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

app.listen(port, '0.0.0.0', () => {
  process.stdout.write(`Stremio Multimodal Subtitles Add-on listening on http://localhost:${port}\n`);
  process.stdout.write(`Manifest URL: http://localhost:${port}/manifest.json\n`);
  process.stdout.write(`Configure URL: http://localhost:${port}/configure\n`);
  if (!isRenderEdge && process.env.NODE_ENV !== 'test') {
    void syncAllWyzieKeysUsage();
    const usageTimer = setInterval(() => void syncAllWyzieKeysUsage(), 10 * 60_000);
    usageTimer.unref();
  }
  void warmupPopularCache();
});

if (!isRenderEdge) {
  const statsApp = createStatsApp();
  statsApp.listen(statsPort, '0.0.0.0', () => {
    process.stdout.write(`Private Observability Dashboard listening on http://localhost:${statsPort}\n`);
  });
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    accessLogger.flushSync();
    accessLogger.dispose();
    metrics.flushToDisk();
    syncFeedback.flushToDisk();
    searchCache.flushToDisk(true);
    searchCache.dispose();
    subtitleContentCache.flushToDisk(true);
    subtitleContentCache.dispose();
    process.exit(0);
  });
}
