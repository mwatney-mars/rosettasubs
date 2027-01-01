import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import dns from 'dns';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import request from 'supertest';
import zlib from 'zlib';
import iconv from 'iconv-lite';
import { createApp, createStatsApp } from '../src/app';
import {
  decodeConfig,
  encodeConfig,
  encodeDualToken,
  encodeProxyToken,
  encodeTranslateToken
} from '../src/config';
import { toIso639_1, toIso639_2, toSubdlCode, getLanguageName, parseSubtitleLanguage } from '../src/languages';
import {
  getWyzieQuotaSnapshot,
  resetWyzieStateForTests,
  searchWyzie,
  syncAllWyzieKeysUsage
} from '../src/providers/wyzie';
import {
  PersistentSearchCache,
  PersistentSubtitleCache,
  TTLCache,
  deadUrlCache,
  searchCache,
  subtitleContentCache
} from '../src/cache';
import {
  assToSrt,
  decodeSubtitleBuffer,
  extractSubtitleFromZip,
  mergeDualSrt,
  normalizeToSrt,
  parseSrt,
  subToSrt,
  vttToSrt
} from '../src/subtitleConverter';
import { fetchRawSubtitles, formatSubtitleLabel, parseStremioSubtitleRequest } from '../src/providers';
import { subtitleArchive } from '../src/subtitleArchive';
import { scoreReleaseMatch } from '../src/providers/releaseScorer';
import { clearModelCooldowns, translateSrtContent } from '../src/ai/multimodal';
import { fetchAndNormalizeSubtitle } from '../src/providers/fetcher';
import { UnsafeUrlError, assertSafeExternalUrl } from '../src/urlSafety';
import { getSearchLatencyExperimentArm, metrics } from '../src/metrics';

function createMockZip(filename: string, content: string): Buffer {
  const fileData = Buffer.from(content, 'utf8');
  const compressed = zlib.deflateRawSync(fileData);
  const nameBuf = Buffer.from(filename, 'utf8');

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // Deflate
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(fileData.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  return Buffer.concat([localHeader, nameBuf, compressed]);
}

describe('Language Utilities', () => {
  it('scores release similarity by source family, release group, and penalizes screeners', () => {
    const webFile = 'Breathe 2017 1080p AMZN WEB-DL DDP5 1 H 264 DUAL-BiOMA.mkv';
    expect(scoreReleaseMatch(webFile, 'Breathe.2017.1080p.WEB-DL.x264-BiOMA', 'WEB-DL')).toBeGreaterThan(40);
    expect(scoreReleaseMatch(webFile, 'Breathe.2017.1080p.BluRay.x264-DRONES', 'BluRay')).toBeLessThan(0);
    expect(scoreReleaseMatch('Lone Survivor (2013).mkv', 'Lone.Survivor.2013.DVDSCR.XVID-Snake1')).toBeLessThan(-20);
  });

  it('maps between ISO 639-1, ISO 639-2, and SubDL codes', () => {
    expect(toIso639_2('en')).toBe('eng');
    expect(toIso639_2('es')).toBe('spa');
    expect(toIso639_2('pt-BR')).toBe('pob');
    expect(toIso639_2('Brazillian Portuguese')).toBe('pob');
    expect(toIso639_2('BR_PT')).toBe('pob');
    expect(toIso639_1('pob')).toBe('pt-br');
    expect(toIso639_2('French')).toBe('fre');
    expect(toIso639_1('spa')).toBe('es');
    expect(toSubdlCode('pob')).toBe('BR_PT');
    expect(getLanguageName('jpn')).toBe('Japanese');
    expect(parseSubtitleLanguage('fa')).toBe('fas');
    expect(parseSubtitleLanguage('tl')).toBe('tgl');
    expect(parseSubtitleLanguage('fil')).toBe('tgl');
    expect(parseSubtitleLanguage('ms')).toBe('msa');
    expect(parseSubtitleLanguage('ca')).toBe('cat');
    expect(parseSubtitleLanguage('uk')).toBe('ukr');
    expect(parseSubtitleLanguage('es-419')).toBe('spa');
    expect(parseSubtitleLanguage('zh-Hans')).toBe('zho');
    expect(parseSubtitleLanguage('zh-Hant')).toBe('zho');
    expect(parseSubtitleLanguage('zu')).toBeNull();
    expect(parseSubtitleLanguage('xx')).toBeNull();
  });
});

describe('Config & Token Encoding', () => {
  it('round-trips AddonConfig via base64url and ignores legacy AI BYOK fields', () => {
    const encoded = encodeConfig({
      languages: ['eng', 'jpn'],
      providers: ['wyzie', 'opensubtitles'],
      openSubtitlesApiKey: 'os-secret',
      aiMode: 'always',
      proxySubtitles: true,
      includeHearingImpaired: false,
      ...({ aiApiKey: 'gem-secret', aiBaseUrl: 'https://evil.example.com' } as Record<string, unknown>)
    } as Parameters<typeof encodeConfig>[0]);

    const decoded = decodeConfig(encoded) as unknown as Record<string, unknown>;
    expect(decoded.languages).toEqual(['eng', 'jpn']);
    expect(decoded.providers).toEqual(['wyzie', 'opensubtitles']);
    expect(decoded.openSubtitlesApiKey).toBe('os-secret');
    expect(decoded.aiApiKey).toBeUndefined();
    expect(decoded.aiBaseUrl).toBeUndefined();
    expect(decoded.aiMode).toBe('always');
    expect(decoded.includeHearingImpaired).toBe(false);
  });
});

describe('TTLCache', () => {
  it('stores, expires, and evicts LRU entries', async () => {
    const cache = new TTLCache<string>(50, 2);
    cache.set('a', '1');
    cache.set('b', '2');
    expect(cache.get('a')).toBe('1'); // refreshes 'a', so 'b' is oldest
    cache.set('c', '3'); // evicts 'b'
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    expect(cache.get('c')).toBe('3');

    await new Promise((r) => setTimeout(r, 70));
    expect(cache.get('a')).toBeUndefined();
  });

  it('persists compressed .srt.gz entries to disk and reloads them across instances', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-sub-cache-'));
    try {
      const cache1 = new PersistentSubtitleCache(60_000, 10, tmpDir, 60_000);
      const srt = '1\n00:00:01,000 --> 00:00:03,000\nPersisted on disk\n';
      cache1.set('sub:https://example.com/1.srt::', srt);
      expect(cache1.stats().diskFiles).toBe(1);
      expect(cache1.stats().diskBytes).toBeGreaterThan(0);

      const cache2 = new PersistentSubtitleCache(60_000, 10, tmpDir, 60_000);
      expect(cache2.stats().size).toBe(1);
      expect(cache2.stats().diskFiles).toBe(1);

      for (const entry of fs.readdirSync(tmpDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          fs.rmSync(path.join(tmpDir, entry.name), { recursive: true, force: true });
        }
      }

      expect(cache2.get('sub:https://example.com/1.srt::')).toBe(srt);
      expect(cache2.stats().hits).toBe(1);
      expect(cache2.stats().size).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves hits, misses, and LRU eviction order up to maxEntries across PersistentSubtitleCache restarts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-sub-cache-'));
    try {
      const cache1 = new PersistentSubtitleCache(60_000, 2, tmpDir, 60_000);
      cache1.set('sub:https://example.com/1.srt::', 'srt-1');
      cache1.set('sub:https://example.com/2.srt::', 'srt-2');
      expect(cache1.get('sub:https://example.com/1.srt::')).toBe('srt-1');
      expect(cache1.get('sub:https://example.com/missing.srt::')).toBeUndefined();
      cache1.flushToDisk();

      const cache2 = new PersistentSubtitleCache(60_000, 2, tmpDir, 60_000);
      expect(cache2.stats()).toEqual({
        size: 2,
        hits: 1,
        misses: 1,
        maxEntries: 2,
        diskFiles: 2,
        diskBytes: expect.any(Number)
      });

      cache2.set('sub:https://example.com/3.srt::', 'srt-3');
      expect(cache2.entries().map(([k]) => k)).toEqual([
        'sub:https://example.com/1.srt::',
        'sub:https://example.com/3.srt::'
      ]);
      expect(cache2.get('sub:https://example.com/2.srt::')).toBe('srt-2');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips expired RAM entries on restart while keeping valid 30-day .srt.gz cold-tier fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-sub-cache-'));
    try {
      const cache1 = new PersistentSubtitleCache(40, 10, tmpDir, 60_000);
      const srt = '1\n00:00:01,000 --> 00:00:02,000\nCold tier only\n';
      cache1.set('sub:https://example.com/cold.srt::', srt);
      await new Promise((r) => setTimeout(r, 65));

      const cache2 = new PersistentSubtitleCache(60_000, 10, tmpDir, 60_000);
      expect(cache2.stats().size).toBe(0);
      expect(cache2.stats().diskFiles).toBe(1);
      expect(cache2.get('sub:https://example.com/cold.srt::')).toBe(srt);
      expect(cache2.stats().size).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('flushes pending async .srt.gz writes synchronously during flushToDisk in production mode', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-sub-cache-'));
    const prevEnv = process.env.NODE_ENV;
    let cache1: PersistentSubtitleCache | undefined;
    let cache2: PersistentSubtitleCache | undefined;
    try {
      process.env.NODE_ENV = 'production';
      cache1 = new PersistentSubtitleCache(60_000, 10, tmpDir, 60_000);
      cache1.set('sub:https://example.com/async.srt::', 'srt-async');
      cache1.flushToDisk();

      cache2 = new PersistentSubtitleCache(60_000, 10, tmpDir, 60_000);
      expect(cache2.stats().size).toBe(1);
      expect(cache2.stats().diskFiles).toBe(1);
      expect(cache2.get('sub:https://example.com/async.srt::')).toBe('srt-async');
    } finally {
      process.env.NODE_ENV = prevEnv;
      cache1?.dispose();
      cache2?.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists PersistentSearchCache asynchronously on background flush, enforces maxEntries and drops legacy :all bloat on load', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-search-cache-'));
    const persistFile = path.join(tmpDir, 'search-cache.json.gz');
    let cache1: PersistentSearchCache | undefined;
    let cache2: PersistentSearchCache | undefined;
    try {
      const futureExp = Date.now() + 60_000;
      const hugeRaw = Array.from({ length: 100 }, (_, i) => ({ id: `r-${i}` }));
      const seedPayload = JSON.stringify({
        hits: 5,
        misses: 2,
        entries: [
          ['wyzie-raw:movie:tt1:::all', { value: [{ id: 'legacy-all' }], expiresAt: futureExp }],
          ['raw:movie:tt1:::wyzie::os0:sd0:wz1', { value: hugeRaw, expiresAt: futureExp }],
          ['keep-1', { value: [1], expiresAt: futureExp }],
          ['keep-2', { value: [2], expiresAt: futureExp }]
        ]
      });
      fs.writeFileSync(persistFile, zlib.gzipSync(Buffer.from(seedPayload, 'utf8')));

      cache1 = new PersistentSearchCache(60_000, 3, persistFile);
      expect(cache1.stats().size).toBeLessThanOrEqual(3);
      expect(cache1.get('wyzie-raw:movie:tt1:::all')).toBeUndefined();
      const loadedRaw = cache1.get('raw:movie:tt1:::wyzie::os0:sd0:wz1') as unknown[];
      expect(Array.isArray(loadedRaw)).toBe(true);
      expect(loadedRaw.length).toBeLessThanOrEqual(60);

      cache1.set('fresh-key', { ok: true });
      cache1.flushToDisk(false);
      await new Promise((r) => setTimeout(r, 120));

      const asyncRaw = zlib.gunzipSync(fs.readFileSync(persistFile)).toString('utf8');
      expect(asyncRaw.startsWith('{"v":2,')).toBe(true);

      cache2 = new PersistentSearchCache(60_000, 3, persistFile);
      expect(cache2.get('fresh-key')).toEqual({ ok: true });
      expect(cache2.stats().hits).toBeGreaterThanOrEqual(5);

      for (let i = 0; i < 450; i++) {
        cache2.set(`batch-${i}`, { i });
      }
      cache2.flushToDisk(true);
      const syncRaw = zlib.gunzipSync(fs.readFileSync(persistFile)).toString('utf8');
      expect(syncRaw.startsWith('{"v":2,')).toBe(true);

      cache2.dispose();
      cache2 = new PersistentSearchCache(60_000, 3, persistFile);
      expect(cache2.stats().size).toBe(3);
      expect(cache2.get('batch-449')).toEqual({ i: 449 });
    } finally {
      cache1?.dispose();
      cache2?.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers LRU-evicted search entries from cold disk shards, enforces per-entry disk TTL, and avoids rewriting persistFile on reads', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-search-cold-'));
    const persistFile = path.join(tmpDir, 'search-cache.json.gz');
    const coldDir = path.join(tmpDir, 'search-cold');
    let cache1: PersistentSearchCache | undefined;
    let cache2: PersistentSearchCache | undefined;
    try {
      cache1 = new PersistentSearchCache(60_000, 2, persistFile, coldDir, 60_000);
      cache1.set('osv3-raw:movie:tt1001:', [{ id: 'osv3-1', lang: 'eng' }], 40, 60_000);
      cache1.set('wyzie-raw:movie:tt1001:::en', [{ id: 'wyz-1', language: 'en' }], 45);
      cache1.set('wyzie-ram-only:movie:tt1001', [{ id: 'wyz-ram' }], 60_000, 0);
      cache1.set('raw:movie:tt1002:::wyzie:eng', [{ id: 'r-2' }], 60_000);
      cache1.set('raw:movie:tt1003:::wyzie:eng', [{ id: 'r-3' }], 60_000);
      cache1.flushToDisk(true);

      expect(cache1.stats().size).toBe(2);
      expect(cache1.stats().diskFiles).toBe(4);

      const mtimeBeforeRead = fs.statSync(persistFile).mtimeMs;
      await new Promise((r) => setTimeout(r, 15));
      expect(cache1.get('raw:movie:tt1002:::wyzie:eng')).toEqual([{ id: 'r-2' }]);
      cache1.flushToDisk(true);
      expect(fs.statSync(persistFile).mtimeMs).toBe(mtimeBeforeRead);

      // Wait for short 40-45ms RAM/token TTL to expire while 60s cold disk TTL stays alive
      await new Promise((r) => setTimeout(r, 50));

      cache2 = new PersistentSearchCache(60_000, 2, persistFile, coldDir, 60_000);
      // Signed-token Wyzie entry (no extended diskTtlMs) must expire cleanly at 45ms
      expect(cache2.get('wyzie-raw:movie:tt1001:::en')).toBeUndefined();
      // diskTtlMs=0 entry must never persist to cold disk shards once evicted from RAM
      expect(cache2.get('wyzie-ram-only:movie:tt1001')).toBeUndefined();
      // Permanent tokenless OSv3 base entry (60s diskTtlMs) must survive RAM expiry & eviction
      expect(cache2.get('osv3-raw:movie:tt1001:')).toEqual([{ id: 'osv3-1', lang: 'eng' }]);
    } finally {
      cache1?.dispose();
      cache2?.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Subtitle Encoding & Format Normalization', () => {
  it('decodes Windows-1252 and UTF-16LE buffers to UTF-8', () => {
    const win1252Buf = iconv.encode('1\r\n00:00:01,000 --> 00:00:02,000\r\n¡Hola señor!\r\n', 'win1252');
    const decoded1252 = decodeSubtitleBuffer(win1252Buf);
    expect(decoded1252).toContain('¡Hola señor!');
    expect(decoded1252).not.toContain('\r');

    const utf16Payload = iconv.encode('1\n00:00:01,000 --> 00:00:02,000\nBonjour\n', 'utf16-le');
    const bomUtf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16Payload]);
    expect(decodeSubtitleBuffer(bomUtf16)).toContain('Bonjour');
  });

  it('converts WebVTT to SRT', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:01.500 --> 00:03.250 align:start',
      '<v Speaker>Hello <c.yellow>world</c>!</v>',
      '',
      '00:01:05.000 --> 00:01:07.800',
      'Second cue'
    ].join('\n');

    const srt = vttToSrt(vtt);
    const cues = parseSrt(srt);
    expect(cues).toHaveLength(2);
    expect(cues[0].startTime).toBe('00:00:01,500');
    expect(cues[0].endTime).toBe('00:00:03,250');
    expect(cues[0].text).toBe('[Speaker] Hello world!');
    expect(cues[1].startTime).toBe('00:01:05,000');
  });

  it('converts ASS/SSA to SRT', () => {
    const ass = [
      '[Script Info]',
      'Title: Sample',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:02.15,0:00:04.90,Default,,0,0,0,,{\\an8\\i1}Hello there!\\NGeneral Kenobi!'
    ].join('\n');

    const srt = assToSrt(ass);
    const cues = parseSrt(srt);
    expect(cues).toHaveLength(1);
    expect(cues[0].startTime).toBe('00:00:02,150');
    expect(cues[0].endTime).toBe('00:00:04,900');
    expect(cues[0].text).toBe('Hello there!\nGeneral Kenobi!');
  });

  it('converts MicroDVD .sub to SRT', () => {
    const sub = '{24}{72}First line|Second line';
    const srt = subToSrt(sub, 24);
    const cues = parseSrt(srt);
    expect(cues).toHaveLength(1);
    expect(cues[0].startTime).toBe('00:00:01,000');
    expect(cues[0].endTime).toBe('00:00:03,000');
    expect(cues[0].text).toBe('First line\nSecond line');
  });

  it('extracts episode-matching SRT from a ZIP buffer', () => {
    const zipBuf = createMockZip(
      'Show.S01E02.srt',
      '1\n00:00:01,000 --> 00:00:02,000\nFrom ZIP\n'
    );
    const extracted = extractSubtitleFromZip(zipBuf, 1, 2);
    expect(extracted).not.toBeNull();
    expect(normalizeToSrt(extracted!.buffer.toString('utf8'))).toContain('From ZIP');
  });

  it('refuses ZIP subtitle entries whose inflated output exceeds the size limit', () => {
    const zipBuf = createMockZip('large.srt', 'x'.repeat(10 * 1024 * 1024 + 1));
    expect(extractSubtitleFromZip(zipBuf)).toBeNull();
  });

  it('caps cumulative ZIP subtitle extraction across multiple entries', () => {
    const zipBuf = Buffer.concat([
      createMockZip('one.srt', 'a'.repeat(10 * 1024 * 1024)),
      createMockZip('two.srt', 'b'.repeat(10 * 1024 * 1024)),
      createMockZip('Show.S01E02.srt', 'c'.repeat(1024))
    ]);
    const extracted = extractSubtitleFromZip(zipBuf, 1, 2);
    expect(extracted?.filename).toBe('one.srt');
  });

  it('timestamp-aligns and merges two SRT tracks into a dual-language SRT', () => {
    const primary = [
      '1',
      '00:00:01,000 --> 00:00:03,000',
      '目が覚めたか、ネオ。',
      '',
      '2',
      '00:00:05,000 --> 00:00:08,500',
      '白ウサギを追え。'
    ].join('\n');

    const secondary = [
      '1',
      '00:00:01,150 --> 00:00:02,900',
      'Wake up, Neo.',
      '',
      '2',
      '00:00:05,000 --> 00:00:06,600',
      'Follow the',
      '',
      '3',
      '00:00:06,700 --> 00:00:08,400',
      'white rabbit.'
    ].join('\n');

    const merged = mergeDualSrt(primary, secondary);
    const cues = parseSrt(merged);
    expect(cues).toHaveLength(2);
    expect(cues[0].text).toBe('<b>目が覚めたか、ネオ。</b>\n<font color="#999999">Wake up, Neo.</font>');
    expect(cues[1].text).toBe('<b>白ウサギを追え。</b>\n<font color="#999999">Follow the white rabbit.</font>');
  });
});

describe('Express Stremio Add-on Routes & Multimodal AI Flow', () => {
  const app = createApp();

  beforeEach(() => {
    searchCache.clear();
    subtitleContentCache.clear();
    deadUrlCache.clear();
    clearModelCooldowns();
    resetWyzieStateForTests();
    delete process.env.WYZIE_API_KEY;
    delete process.env.WYZIE_API_KEYS;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.SUBTITLE_SEARCH_AB_TEST_UNTIL;
    delete process.env.SUBTITLE_SEARCH_AB_TEST_SALT;
    delete process.env.SUBTITLE_SEARCH_AB_TEST_BUDGET_PERCENT;
    delete process.env.SUBTITLE_SEARCH_AB_TEST_BUDGET_MS;
  });

  it('parses Stremio series id and extra parameters', () => {
    const parsed = parseStremioSubtitleRequest(
      'series',
      'tt0944947:1:2',
      'videoHash=abcdef1234567890&videoSize=1048576&filename=GOT.S01E02.mkv',
      ['eng', 'spa']
    );
    expect(parsed.imdbId).toBe('tt0944947');
    expect(parsed.season).toBe(1);
    expect(parsed.episode).toBe(2);
    expect(parsed.videoHash).toBe('abcdef1234567890');
    expect(parsed.videoSize).toBe(1048576);
    expect(parsed.filename).toBe('GOT.S01E02.mkv');
  });

  it('serves /manifest.json, /:config/manifest.json, and /logo.svg', async () => {
    const res1 = await request(app).get('/manifest.json');
    expect(res1.status).toBe(200);
    expect(res1.body.id).toBe('org.stremio.rosettasubs');
    expect(res1.body.version).toBe('1.3.0');
    expect(res1.body.resources).toContain('subtitles');
    expect(res1.body.logo).toContain('/logo.svg');
    expect(res1.body.description).toContain('dual-language immersion');
    expect(res1.body.description).toContain('ad & credit cleaning');
    expect(res1.body.description).toContain('smart sync learning');

    const logoRes = await request(app).get('/logo.svg');
    expect(logoRes.status).toBe(200);
    expect(logoRes.headers['content-type']).toContain('image/svg+xml');
    expect(Buffer.from(logoRes.body).toString('utf8')).toContain('<svg');

    const cfg = encodeConfig({ languages: ['jpn'], providers: ['wyzie'], dualSubtitles: true });
    const res2 = await request(app).get(`/${cfg}/manifest.json`);
    expect(res2.status).toBe(200);
    expect(res2.body.description).toContain('Japanese');
    expect(res2.body.description).toContain('Dual-language immersion enabled');
  });

  it('serves /configure HTML UI without removed AI BYOK fields and with valid inline script', async () => {
    const res = await request(app).get('/configure');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('RosettaSubs');
    expect(res.text).not.toContain('id="byokDrawer"');
    expect(res.text).not.toContain('id="aiApiKey"');

    const scriptMatch = res.text.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    expect(() => new vm.Script(scriptMatch![1])).not.toThrow();

    const cfg = encodeConfig({ languages: ['spa'] });
    const cfgRes = await request(app).get(`/${cfg}/configure`);
    expect(cfgRes.status).toBe(200);
    const cfgScriptMatch = cfgRes.text.match(/<script>([\s\S]*?)<\/script>/);
    expect(cfgScriptMatch).not.toBeNull();
    expect(() => new vm.Script(cfgScriptMatch![1])).not.toThrow();
  });

  it('aggregates provider subtitles and adds AI fallback track for missing target language', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) {
        return new Response(
          JSON.stringify([
            {
              id: 'w1',
              url: 'https://example.com/sub-en.srt',
              language: 'en',
              format: 'srt',
              encoding: 'UTF-8'
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const cfg = encodeConfig({
      languages: ['eng', 'jpn'],
      providers: ['wyzie'],
      aiProvider: 'gemini',
      aiApiKey: 'test-gemini-key',
      aiMode: 'fallback',
      proxySubtitles: true
    });

    const res = await request(app).get(`/${cfg}/subtitles/movie/tt0133093.json`);
    expect(res.status).toBe(200);
    expect(res.body.subtitles).toHaveLength(2);

    const engSub = res.body.subtitles.find((s: { lang: string }) => s.lang === 'eng');
    const jpnAiSub = res.body.subtitles.find((s: { lang: string }) => s.lang === 'jpn');

    expect(engSub).toBeDefined();
    expect(engSub.url).toContain('/sub/');
    expect(engSub.label).toBe('#1 • Top Pick');
    expect(jpnAiSub).toBeDefined();
    expect(jpnAiSub.id).toContain('ai-gemini-jpn');
    expect(jpnAiSub.url).toContain('/translate/');
    expect(jpnAiSub.label).toBe('AI EN');

    const tvRes = await request(app).get(
      `/${cfg}/subtitles/movie/tt0133093.json?descriptiveLang=1`
    );
    expect(tvRes.status).toBe(200);
    expect(tvRes.body.subtitles.some((s: { lang: string }) => s.lang === 'EN • #1 • Top Pick')).toBe(
      true
    );
    expect(
      tvRes.body.subtitles.some((s: { lang: string }) => s.lang === 'JA • AI EN')
    ).toBe(true);
  });

  it('proxies and normalizes upstream VTT subtitles to UTF-8 SRT via /sub/:token.srt', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nProxied subtitle line\n', {
        status: 200
      })
    );

    const token = encodeProxyToken({
      u: 'https://example.com/test.vtt',
      f: 'vtt'
    });

    const res = await request(app).get(`/sub/${token}.srt`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-subrip');
    expect(res.text).toContain('00:00:01,000 --> 00:00:02,500');
    expect(res.text).toContain('Proxied subtitle line');
  });

  it('marks HTTP 469 upstream URLs as dead without retrying and falls back through fbs candidates', async () => {
    let calls469 = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://subs5.strem.io/file/dead1') {
        calls469++;
        return new Response('dead1 subtitle file doesnt exists', { status: 469 });
      }
      if (url === 'https://subs5.strem.io/file/dead2') {
        calls469++;
        return new Response('dead2 subtitle file doesnt exists', { status: 469 });
      }
      if (url === 'https://subs5.strem.io/file/working3') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nRecovered from fbs[0]\n', {
          status: 200
        });
      }
      return new Response('', { status: 404 });
    });

    const token = encodeProxyToken({
      u: 'https://subs5.strem.io/file/dead1',
      f: 'srt',
      fb: 'https://subs5.strem.io/file/dead2',
      fbf: 'srt',
      fbs: [{ u: 'https://subs5.strem.io/file/working3', f: 'srt' }]
    });

    const res = await request(app).get(`/sub/${token}.srt`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Recovered from fbs[0]');
    // Each 469 URL is tried only once (never retried) and marked dead
    expect(calls469).toBe(2);
    expect(deadUrlCache.get('https://subs5.strem.io/file/dead1')).toBe(true);
    expect(deadUrlCache.get('https://subs5.strem.io/file/dead2')).toBe(true);
  });

  it('translates upstream subtitles on-the-fly via /translate/:token.srt', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://example.com/source.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nWake up, Neo.\n', {
          status: 200
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify([{ i: 1, t: 'Despierta, Neo.' }]) }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('', { status: 404 });
    });

    const prevGemini = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-key';
    try {
      const token = encodeTranslateToken({
        src: { u: 'https://example.com/source.srt', f: 'srt' },
        fromLang: 'eng',
        toLang: 'spa'
      });

      const res = await request(app).get(`/translate/${token}.srt`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('00:00:01,000 --> 00:00:03,000');
      expect(res.text).toContain('Despierta, Neo.');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
    }
  });

  it('auto-upgrades retired gemini-2.0-flash, strips models/ prefix, and routes server AQ. keys to Gemini', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === 'https://example.com/source.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nWake up, Neo.\n', {
          status: 200
        });
      }
      if (url.includes('gemini-2.5-flash:generateContent')) {
        return new Response(
          JSON.stringify({
            error: { code: 404, message: 'Model not found' }
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('gemini-3.8-flash:generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify([{ i: 1, t: 'استيقظ يا نيو.' }]) }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('', { status: 404 });
    });

    const prevGemini = process.env.GEMINI_API_KEY;
    const prevModel = process.env.AI_MODEL;
    process.env.GEMINI_API_KEY = 'AQ.Ab8RN_test_google_key';
    process.env.AI_MODEL = 'models/gemini-2.0-flash';
    try {
      const token = encodeTranslateToken({
        src: { u: 'https://example.com/source.srt', f: 'srt' },
        fromLang: 'eng',
        toLang: 'ara'
      });

      const res = await request(app).get(`/translate/${token}.srt`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('استيقظ يا نيو.');
      expect(calledUrls.some((u) => u.includes('models%2F'))).toBe(false);
      expect(calledUrls.some((u) => u.includes('api.openai.com'))).toBe(false);
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevModel === undefined) delete process.env.AI_MODEL;
      else process.env.AI_MODEL = prevModel;
    }
  });

  it('uses Google Free first with server AI key, shares cache, and rescues Google 429 via Gemini cooldowns and quotaFallback', async () => {
    let geminiCalls = 0;
    let gtxCalls = 0;
    let gtxStatus = 200;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://example.com/quota-test.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nHello world\n', {
          status: 200
        });
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        gtxCalls++;
        if (gtxStatus === 429) {
          return new Response('Rate limited', { status: 429 });
        }
        return new Response(JSON.stringify(['Salut Lume']), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        return new Response(
          JSON.stringify({
            error: { code: 429, message: 'You exceeded your current quota' }
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('', { status: 404 });
    });

    const prevGemini = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSy_server_quota_key';
    try {
      // 1. Even with server key set, Google Free runs first and populates sharedKey
      const tok1 = encodeTranslateToken({
        src: { u: 'https://example.com/quota-test.srt', f: 'srt' },
        fromLang: 'eng',
        toLang: 'ron'
      });
      const tok2 = encodeTranslateToken({
        src: { u: 'https://example.com/quota-test.srt', f: 'srt' },
        fromLang: 'eng',
        toLang: 'ron'
      });

      const [res1, res2] = await Promise.all([
        request(app).get(`/translate/${tok1}.srt`),
        request(app).get(`/translate/${tok2}.srt`)
      ]);
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(res1.text).toContain('Salut Lume');
      expect(res2.text).toContain('Salut Lume');
      expect(gtxCalls).toBe(1);
      expect(geminiCalls).toBe(0);

      // 2a. When Google Free returns 429 and all Gemini models fail with 429, sets cooldowns and returns 502
      subtitleContentCache.clear();
      vi.restoreAllMocks();
      geminiCalls = 0;
      gtxCalls = 0;
      let googleRecovered = false;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url === 'https://example.com/quota-test.srt') {
          return new Response('1\n00:00:01,000 --> 00:00:03,000\nHello world\n', {
            status: 200
          });
        }
        if (url.includes('clients5.google.com/translate_a/t')) {
          gtxCalls++;
          if (!googleRecovered) {
            return new Response('Rate limited', { status: 429 });
          }
          return new Response(JSON.stringify(['Salut Lume 2']), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.includes('generativelanguage.googleapis.com')) {
          geminiCalls++;
          return new Response(
            JSON.stringify({
              error: { code: 429, message: 'You exceeded your current quota' }
            }),
            { status: 429, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('', { status: 404 });
      });

      const rescueRes1 = await request(app).get(`/translate/${tok1}.srt`);
      expect(rescueRes1.status).toBe(502);
      expect(gtxCalls).toBe(1);
      expect(geminiCalls).toBeGreaterThan(1);

      // 2b. When Google Free starts on cooldown and server Gemini models are already cooled down,
      // skips Gemini immediately and one quotaFallback rescues
      googleRecovered = true;
      const geminiBefore2b = geminiCalls;
      const rescueRes2 = await request(app).get(`/translate/${tok2}.srt`);
      expect(rescueRes2.status).toBe(200);
      expect(rescueRes2.text).toContain('Salut Lume 2');
      expect(geminiCalls - geminiBefore2b).toBe(0);
      expect(gtxCalls).toBe(2);
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
    }
  });

  it('emits and translates fallback tracks via translateBatchViaGoogleFree even when the user does not provide an AI API key', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) {
        return new Response(
          JSON.stringify([
            {
              id: 'w-en-only',
              url: 'https://example.com/keyless-source.srt',
              language: 'en',
              format: 'srt',
              encoding: 'UTF-8'
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://example.com/keyless-source.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nGood morning\n', {
          status: 200
        });
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        return new Response(JSON.stringify(['Bom dia']), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('', { status: 404 });
    });

    const cfg = encodeConfig({
      languages: ['pob'],
      providers: ['wyzie'],
      aiMode: 'fallback'
      // No aiApiKey provided!
    });

    const listRes = await request(app).get(`/${cfg}/subtitles/movie/tt0133093.json`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.subtitles).toHaveLength(1);
    expect(listRes.body.subtitles[0].url).toContain('/translate/');

    const trPath = listRes.body.subtitles[0].url.replace(/^https?:\/\/[^/]+/, '');
    const trRes = await request(app).get(trPath);
    expect(trRes.status).toBe(200);
    expect(trRes.text).toContain('Bom dia');
  });

  it('returns 404 for removed POST /api/multimodal/transcribe endpoint', async () => {
    const res = await request(app)
      .post('/api/multimodal/transcribe')
      .send({ mediaBase64: 'ZmFrZQ==', mimeType: 'audio/mp3' });
    expect(res.status).toBe(404);
  });

  it('rejects upstream subtitle downloads with oversized Content-Length headers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': String(21 * 1024 * 1024) }),
      body: null
    } as Response);
    await expect(fetchAndNormalizeSubtitle({ u: 'https://example.com/large.srt' }))
      .rejects.toThrow('exceeds maximum download size');
  });

  it('assigns stable, balanced client cohorts while the search experiment is active', () => {
    process.env.SUBTITLE_SEARCH_AB_TEST_UNTIL = new Date(Date.now() + 60_000).toISOString();
    process.env.SUBTITLE_SEARCH_AB_TEST_SALT = 'test-salt';
    const arms = new Set<string>();
    for (let i = 1; i <= 30; i++) {
      const req = {
        headers: { 'x-real-client-ip': `198.51.100.${i}` },
        socket: { remoteAddress: '127.0.0.1' },
        query: {}
      } as unknown as import('express').Request;
      const arm = getSearchLatencyExperimentArm(req);
      expect(arm).toBe(getSearchLatencyExperimentArm(req));
      arms.add(arm!);
    }
    expect(arms).toEqual(new Set(['control', 'budget']));
    expect(
      getSearchLatencyExperimentArm({ headers: {}, socket: { remoteAddress: '127.0.0.1' }, query: {} } as unknown as import('express').Request, Date.now() + 60_001)
    ).toBeUndefined();
  });

  it('returns budget-arm search results on deadline and fills the cache when slow providers finish', async () => {
    searchCache.clear();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('opensubtitles-v3.strem.io') && url.includes('tt8888801')) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return new Response(JSON.stringify({ subtitles: [{
          id: 'late-osv3',
          url: 'https://subs5.strem.io/en/sub/late-osv3.srt',
          lang: 'eng'
        }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('sub.wyzie.io/search')) return new Response('[]', { status: 200 });
      return new Response('[]', { status: 200 });
    });

    const query = parseStremioSubtitleRequest('movie', 'tt8888801', undefined, ['eng']);
    const config = decodeConfig(encodeConfig({ languages: ['eng'], providers: ['wyzie'], aiMode: 'off' }));
    const start = Date.now();
    const earlyResults = await fetchRawSubtitles(query, config, {
      experimentArm: 'budget',
      responseBudgetMs: 40
    });
    expect(Date.now() - start).toBeLessThan(200);
    expect(earlyResults).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 300));
    const cachedEntry = searchCache.entries().find(([key]) =>
      key.startsWith('raw:movie:tt8888801') && key.endsWith(':ab-budget')
    );
    expect(cachedEntry?.[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: expect.stringContaining('osv3-late'), provider: 'wyzie' })
    ]));

    // Control arm also uses an isolated aggregate cache key (:ab-control) to prevent pre-warmed cache bias
    const controlResults = await fetchRawSubtitles(query, config, {
      experimentArm: 'control'
    });
    expect(controlResults.length).toBeGreaterThan(0);
    const controlCached = searchCache.entries().find(([key]) =>
      key.startsWith('raw:movie:tt8888801') && key.endsWith(':ab-control')
    );
    expect(controlCached).toBeDefined();
  });

  it('exposes route, provider, and experiment latency distributions for dashboards and Prometheus', async () => {
    metrics.recordProviderCall('subdl', 123, 1);
    metrics.recordSearchExperimentOutcome('budget', 0);
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('rosettasubs_route_latency_p95_ms{route="subtitles"}');
    expect(res.text).toContain('rosettasubs_provider_latency_p95_ms{provider="subdl"}');
    expect(res.text).toContain('rosettasubs_search_experiment_latency_p95_ms{arm="budget"}');
    expect(res.text).toContain('rosettasubs_search_experiment_empty_responses_total{arm="budget"}');
    expect(metrics.snapshot().latencyDistributions.providers.subdl.sampleCount).toBeGreaterThan(0);
    expect(metrics.snapshot().latencyDistributions.searchExperimentOutcomes.budget.emptyResponses).toBeGreaterThan(0);
  });

  it('emits dual-language subtitle tracks and merges + annotates via /dual/:token.srt', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) {
        return new Response(
          JSON.stringify([
            {
              id: 'w-es',
              url: 'https://example.com/sub-es.srt',
              language: 'es',
              format: 'srt',
              encoding: 'UTF-8'
            },
            {
              id: 'w-en',
              url: 'https://example.com/sub-en.srt',
              language: 'en',
              format: 'srt',
              encoding: 'UTF-8'
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://example.com/sub-es.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nNo manches, güey.\n', {
          status: 200
        });
      }
      if (url === 'https://example.com/sub-en.srt') {
        return new Response('1\n00:00:01,100 --> 00:00:02,900\nNo way, dude.\n', {
          status: 200
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify([
                        { i: 1, t: 'No manches, güey. [no manches: no way / kidding me]' }
                      ])
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const prevGemini = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    try {
      const cfg = encodeConfig({
        languages: ['spa', 'eng'],
        providers: ['wyzie'],
        aiMode: 'fallback',
        proxySubtitles: true,
        dualSubtitles: true,
        dualSubtitlesNativeLang: 'eng'
      });

      const listRes = await request(app).get(`/${cfg}/subtitles/movie/tt0133093.json`);
      expect(listRes.status).toBe(200);

      const dualTrack = listRes.body.subtitles.find((s: { id: string }) =>
        s.id.startsWith('dual-spa-eng-')
      );
      expect(dualTrack).toBeDefined();
      expect(dualTrack.url).toContain('/dual/');

      // Legacy dual token carrying annotate: true still serves a valid unannotated dual track
      const dualToken = encodeDualToken({
        primary: { u: 'https://example.com/sub-es.srt', f: 'srt' },
        secondary: { u: 'https://example.com/sub-en.srt', f: 'srt' },
        primaryLang: 'spa',
        secondaryLang: 'eng',
        ...({ annotate: true } as Record<string, unknown>)
      } as Parameters<typeof encodeDualToken>[0]);

      const dualRes = await request(app).get(`/dual/${dualToken}.srt`);
      expect(dualRes.status).toBe(200);
      expect(dualRes.text).toContain('<b>No manches, güey.</b>');
      expect(dualRes.text).toContain('<font color="#999999">No way, dude.</font>');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
    }
  });

  it('serves private observability dashboard on LAN and hides it from public Cloudflare requests', async () => {
    const lanDashboard = await request(app).get('/stats');
    expect(lanDashboard.status).toBe(200);
    expect(lanDashboard.text).toContain('RosettaSubs Observability');

    const starClickRes = await request(app).get('/go/star?src=pre');
    expect(starClickRes.status).toBe(302);
    expect(starClickRes.headers.location).toBe('https://stremio-addons.net/addons/rosettasubs');

    const returningStarRes = await request(app).get('/go/star?src=returning');
    expect(returningStarRes.status).toBe(302);
    expect(returningStarRes.headers.location).toBe('https://stremio-addons.net/addons/rosettasubs');

    const botStarBefore = (await request(app).get('/api/stats')).body.starClicks.total;
    const botStarRes = await request(app)
      .get('/go/star?src=pre')
      .set('User-Agent', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');
    expect(botStarRes.status).toBe(302);
    const botStarAfter = (await request(app).get('/api/stats')).body.starClicks.total;
    expect(botStarAfter).toBe(botStarBefore);

    const headStarRes = await request(app).head('/go/star?src=pre');
    expect(headStarRes.status).toBe(302);
    expect((await request(app).get('/api/stats')).body.starClicks.total).toBe(botStarBefore);

    const robotsRes = await request(app).get('/robots.txt');
    expect(robotsRes.text).toContain('Disallow: /go/');

    const installBeaconRes = await request(app).post('/go/install?method=web');
    expect(installBeaconRes.status).toBe(204);

    const installAfterReal = (await request(app).get('/api/stats')).body.configureFunnel
      .installClicks.byMethod.web;
    const botInstallRes = await request(app)
      .post('/go/install?method=web')
      .set('User-Agent', 'curl/8.3.0');
    expect(botInstallRes.status).toBe(204);
    expect((await request(app).get('/api/stats')).body.configureFunnel.installClicks.byMethod.web).toBe(
      installAfterReal
    );

    const crossOriginInstall = await request(app)
      .post('/go/install?method=web')
      .set('Origin', 'https://evil.example');
    expect(crossOriginInstall.status).toBe(403);

    const invalidMethodInstall = await request(app).post('/go/install?method=bogus');
    expect(invalidMethodInstall.status).toBe(400);

    const statsBeforeCfg = await request(app).get('/api/stats');
    const freshBefore = statsBeforeCfg.body.configureFunnel.views.fresh;
    const returningBefore = statsBeforeCfg.body.configureFunnel.views.returning;
    const cfgRouteBefore = statsBeforeCfg.body.traffic.byRoute.configure.count;
    await request(app)
      .head('/configure')
      .set('User-Agent', 'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)');
    await request(app)
      .get('/configure')
      .set('User-Agent', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');
    const statsAfterBotCfg = await request(app).get('/api/stats');
    expect(statsAfterBotCfg.body.configureFunnel.views.fresh).toBe(freshBefore);
    expect(statsAfterBotCfg.body.traffic.byRoute.configure.count).toBe(cfgRouteBefore);

    await request(app).get('/configure/');
    await request(app).get('/not-a-token/configure');
    const statsAfterBogusCfg = await request(app).get('/api/stats');
    expect(statsAfterBogusCfg.body.configureFunnel.views.returning).toBe(returningBefore);
    expect(statsAfterBogusCfg.body.configureFunnel.views.fresh).toBe(freshBefore + 2);

    await request(app).get('/eyJsYW5ndWFnZXMiOlsiZW5nIl0sInByb3ZpZGVycyI6WyJ3eXppZSJdfQ/configure');
    const statsAfterRealCfg = await request(app).get('/api/stats');
    expect(statsAfterRealCfg.body.configureFunnel.views.returning).toBe(returningBefore + 1);

    const lanStats = await request(app).get('/api/stats');
    expect(lanStats.status).toBe(200);
    expect(lanStats.body.traffic.totalRequests).toBeGreaterThan(0);
    expect(lanStats.body.users.totalUnique).toBeGreaterThan(0);
    expect(lanStats.body.starClicks.total).toBeGreaterThanOrEqual(2);
    expect(lanStats.body.starClicks.marketplaceTotal).toBeGreaterThanOrEqual(2);
    expect(lanStats.body.starClicks.bySource.pre).toBeGreaterThanOrEqual(1);
    expect(lanStats.body.starClicks.bySource.returning).toBeGreaterThanOrEqual(1);
    expect(lanStats.body.configureFunnel.installClicks.byMethod.web).toBeGreaterThanOrEqual(1);

    const metricsRes = await request(app).get('/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain('rosettasubs_star_clicks_total ');
    expect(metricsRes.text).toContain('rosettasubs_star_clicks_by_source_total{source="returning"} ');
    expect(metricsRes.text).toContain('rosettasubs_install_clicks_total{method="web"} ');

    const publicBlocked = await request(app)
      .get('/api/stats')
      .set('cf-connecting-ip', '203.0.113.42');
    expect(publicBlocked.status).toBe(404);
  });

  it('redirects /configure to new frontend and proxies Stremio API requests to new backend when REDIRECT_TO_URL is set', async () => {
    process.env.REDIRECT_TO_URL = 'https://rosettasubs.mwatney.com/';
    try {
      const cfgRedirect = await request(app).get('/myconfig/configure');
      expect(cfgRedirect.status).toBe(307);
      expect(cfgRedirect.headers.location).toBe(
        'https://rosettasubs.mwatney.com/myconfig/configure?via=render'
      );

      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (input) => {
        expect(String(input)).toBe(
          'https://rosettasubs.mwatney.com/subtitles/movie/tt0133093.json?via=render'
        );
        return new Response(
          JSON.stringify({
            subtitles: [
              {
                id: 'osv3-1',
                url: 'https://rosettasubs.mwatney.com/sub/tok.srt?via=render',
                lang: 'eng'
              }
            ]
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
          }
        );
      });

      const proxiedSubRes = await request(app).get('/subtitles/movie/tt0133093.json');
      expect(proxiedSubRes.status).toBe(200);
      expect(proxiedSubRes.headers['access-control-allow-origin']).toBe('*');
      expect(proxiedSubRes.body.subtitles[0].url).toBe(
        'https://rosettasubs.mwatney.com/sub/tok.srt?via=render'
      );

      const healthRes = await request(app).get('/health');
      expect(healthRes.status).toBe(200);
    } finally {
      delete process.env.REDIRECT_TO_URL;
    }

    await request(app).get('/manifest.json?via=render');
    const statsRes = await request(app).get('/api/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.render.redirectRequests).toBeGreaterThanOrEqual(1);
    expect(statsRes.body.render.legacyUsersTotal).toBeGreaterThanOrEqual(1);
  });

  it('conserves server-level SUBDL_API_KEY during normal searches and rescues HTTP 469 failures on-demand', async () => {
    process.env.SUBDL_API_KEY = 'subdl_fallback_test_key';
    let subdlApiCalls = 0;

    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('opensubtitles-v3.strem.io')) {
          return new Response(
            JSON.stringify({
              subtitles: [
                {
                  id: 'dead-osv3-1',
                  url: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1924200010',
                  lang: 'eng'
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('subs5.strem.io')) {
          return new Response('[CRITICAL ERROR] Subtitle file 1924200010.gz was not found on hdd (2)', {
            status: 469
          });
        }
        if (url.includes('api.subdl.com')) {
          subdlApiCalls++;
          return new Response(
            JSON.stringify({
              status: true,
              subtitles: [
                {
                  sd_id: 777,
                  release_name: 'Rescued.Via.SubDL.1080p',
                  lang: 'English',
                  url: '/subtitle/777-rescued.srt'
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('dl.subdl.com/subtitle/777-rescued.srt')) {
          return new Response('1\n00:00:01,000 --> 00:00:03,000\nRescued from SubDL fallback!\n', {
            status: 200
          });
        }
        return new Response('[]', { status: 200 });
      });

      const cfg = encodeConfig({
        languages: ['eng'],
        providers: ['wyzie', 'subdl'],
        aiProvider: 'gemini',
        aiMode: 'off',
        proxySubtitles: true
      });

      const listRes = await request(app).get(`/${cfg}/subtitles/movie/tt9988776.json`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.subtitles.length).toBeGreaterThan(0);
      // Must NOT burn SubDL quota during search when OSv3 returned candidates
      expect(subdlApiCalls).toBe(0);

      // When the user clicks the subtitle and subs5.strem.io returns HTTP 469, rescue via SUBDL_API_KEY
      const rawSubUrl = String(listRes.body.subtitles[0].url);
      const subPath = rawSubUrl.slice(rawSubUrl.indexOf('/sub/'));
      const subRes = await request(app).get(subPath);
      expect(subRes.status).toBe(200);
      expect(subRes.text).toContain('Rescued from SubDL fallback!');
      expect(subdlApiCalls).toBe(1);

      // Even a legacy token without payload.id recovers context from searchCache and rescues via SubDL
      const legacyToken = encodeProxyToken({
        u: 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1924200010',
        f: 'srt'
      });
      subtitleContentCache.clear();
      const legacyRes = await request(app).get(`/sub/${legacyToken}.srt`);
      expect(legacyRes.status).toBe(200);
      expect(legacyRes.text).toContain('Rescued from SubDL fallback!');
    } finally {
      delete process.env.SUBDL_API_KEY;
    }
  });

  it('deduplicates repeated cues, skips non-letter cues, and skips cooled-down Gemini models immediately', async () => {
    const sentTexts: string[] = [];
    let geminiCalls = 0;
    let gtxCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === 'https://example.com/cooldown-src.srt') {
        return new Response(
          [
            '1',
            '00:00:01,000 --> 00:00:02,000',
            'Hello.',
            '',
            '2',
            '00:00:03,000 --> 00:00:04,000',
            '♪ ♪',
            '',
            '3',
            '00:00:05,000 --> 00:00:06,000',
            '...',
            '',
            '4',
            '00:00:07,000 --> 00:00:08,000',
            'Hello.'
          ].join('\n'),
          { status: 200 }
        );
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        if (url.includes('gemini-2.5-flash:generateContent')) {
          return new Response(
            JSON.stringify({
              error: { code: 429, message: 'Quota exceeded' }
            }),
            { status: 429, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify([{ i: 1, t: 'Hola.' }]) }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        gtxCalls++;
        if (url.includes('tl=es') || url.includes('tl=fr')) {
          return new Response('Rate limited', { status: 429 });
        }
        const params = new URLSearchParams(String(init?.body || ''));
        const qs = params.getAll('q');
        sentTexts.push(...qs);
        return new Response(JSON.stringify(qs.map((q) => (q === 'Hello.' ? 'Olá.' : q))), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('', { status: 404 });
    });

    const sampleSrt = [
      '1',
      '00:00:01,000 --> 00:00:02,000',
      'Hello.',
      '',
      '2',
      '00:00:03,000 --> 00:00:04,000',
      '♪ ♪',
      '',
      '3',
      '00:00:05,000 --> 00:00:06,000',
      '...',
      '',
      '4',
      '00:00:07,000 --> 00:00:08,000',
      'Hello.'
    ].join('\n');

    const directOut = await translateSrtContent({
      srtContent: sampleSrt,
      fromLang: 'eng',
      toLang: 'por',
      aiProvider: 'gemini'
    });
    expect(sentTexts).toEqual(['Hello.']);
    const directCues = parseSrt(directOut);
    expect(directCues).toHaveLength(4);
    expect(directCues[0].text).toBe('Olá.');
    expect(directCues[1].text).toBe('♪ ♪');
    expect(directCues[2].text).toBe('...');
    expect(directCues[3].text).toBe('Olá.');

    const prevGemini = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSy_cooldown_fast_skip_test';
    try {
      // First request hits Google 429, puts gemini-2.5-flash on cooldown, and succeeds via fallback Gemini model
      const token1 = encodeTranslateToken({
        src: { u: 'https://example.com/cooldown-src.srt', f: 'srt' },
        fromLang: 'eng',
        toLang: 'spa'
      });
      const res1 = await request(app).get(`/translate/${token1}.srt`);
      expect(res1.status).toBe(200);
      expect(res1.text).toContain('Hola.');
      const geminiCallsAfterFirst = geminiCalls;
      expect(geminiCallsAfterFirst).toBe(2);

      // Second request skips cooled-down Google Free and cooled-down gemini-2.5-flash immediately (1 Gemini call)
      const token2 = encodeTranslateToken({
        src: { u: 'https://example.com/cooldown-src.srt', f: 'srt' },
        fromLang: 'eng',
        toLang: 'fre'
      });
      const res2 = await request(app).get(`/translate/${token2}.srt`);
      expect(res2.status).toBe(200);
      expect(geminiCalls - geminiCallsAfterFirst).toBe(1);
      expect(gtxCalls).toBe(2);
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
    }
  });

  it('splits Google Free into 50-cue chunks and fires a 1500ms straggler hedge that aborts the slow attempt', async () => {
    const chunkLengths: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('clients5.google.com/translate_a/t')) {
        const params = new URLSearchParams(String(init?.body || ''));
        const qs = params.getAll('q');
        chunkLengths.push(qs.length);
        return new Response(JSON.stringify(qs.map((q) => `ES:${q}`)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('', { status: 404 });
    });

    const cues120 = Array.from(
      { length: 120 },
      (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nLine ${i + 1}`
    ).join('\n\n');

    const out120 = await translateSrtContent({
      srtContent: cues120,
      fromLang: 'eng',
      toLang: 'spa',
      aiProvider: 'gemini'
    });
    expect(chunkLengths).toEqual([50, 50, 20]);
    expect(out120).toContain('ES:Line 120');

    // Straggler hedge test with fake timers
    vi.restoreAllMocks();
    clearModelCooldowns();
    vi.useFakeTimers();
    try {
      let attemptCount = 0;
      let firstAborted = false;
      vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input);
        if (url.includes('clients5.google.com/translate_a/t')) {
          attemptCount++;
          if (attemptCount === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                firstAborted = true;
                reject(new DOMException('Aborted', 'AbortError'));
              });
            });
          }
          return Promise.resolve(
            new Response(JSON.stringify(['Hedged line']), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          );
        }
        return Promise.resolve(new Response('', { status: 404 }));
      });

      const hedgePromise = translateSrtContent({
        srtContent: '1\n00:00:01,000 --> 00:00:02,000\nSlow line\n',
        fromLang: 'eng',
        toLang: 'spa',
        aiProvider: 'gemini'
      });

      await vi.advanceTimersByTimeAsync(1500);
      const hedgeOut = await hedgePromise;
      expect(attemptCount).toBe(2);
      expect(firstAborted).toBe(true);
      expect(hedgeOut).toContain('Hedged line');
    } finally {
      vi.useRealTimers();
    }

    // 16-chunk wave (800 unique cues) must not emit MaxListenersExceededWarning on AbortSignal
    vi.restoreAllMocks();
    clearModelCooldowns();
    const warnSpy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes('clients5.google.com/translate_a/t')) {
          await new Promise((r) => setTimeout(r, 10));
          const params = new URLSearchParams(String(init?.body || ''));
          const qs = params.getAll('q');
          return new Response(JSON.stringify(qs.map((q) => `ES:${q}`)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response('', { status: 404 });
      });

      const cues800 = Array.from(
        { length: 800 },
        (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nWave line ${i + 1}`
      ).join('\n\n');

      const out800 = await translateSrtContent({
        srtContent: cues800,
        fromLang: 'eng',
        toLang: 'spa',
        aiProvider: 'gemini'
      });
      expect(out800).toContain('ES:Wave line 800');
      const maxListenerWarnings = warnSpy.mock.calls.filter((args) =>
        args.some((a) => String(a).includes('MaxListenersExceededWarning') || String(a).includes('abort listeners'))
      );
      expect(maxListenerWarnings).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('fails over from primary upstream 503 to fallback without retrying primary when fallbacks exist', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === 'https://example.com/hanging-or-503.srt') {
        primaryCalls++;
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url === 'https://example.com/fast-backup.srt') {
        fallbackCalls++;
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nFast backup track\n', {
          status: 200
        });
      }
      return new Response('', { status: 404 });
    });

    const token = encodeProxyToken({
      u: 'https://example.com/hanging-or-503.srt',
      f: 'srt',
      fb: 'https://example.com/fast-backup.srt',
      fbf: 'srt'
    });

    const res = await request(app).get(`/sub/${token}.srt`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Fast backup track');
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(1);
  });

  it('prewarms /translate and unannotated /dual tracks only when videoHash is present, and skips non-videoHash or annotated /dual prewarm', async () => {
    const prewarmApp = createApp({ enablePrewarm: true });
    let gtxCalls = 0;
    let geminiCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) {
        return new Response(
          JSON.stringify([
            {
              id: 'w-en',
              url: 'https://example.com/prewarm-en.srt',
              language: 'en',
              format: 'srt',
              encoding: 'UTF-8'
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://example.com/prewarm-en.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nHello prewarm\n', {
          status: 200
        });
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        gtxCalls++;
        return new Response(JSON.stringify(['Hola prewarm']), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ text: JSON.stringify([{ i: 1, t: 'Hola prewarm [note]' }]) }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    // 1. Passive browse without videoHash must NOT trigger background prewarm
    const cfgUnannotated = encodeConfig({
      languages: ['spa'],
      providers: ['wyzie'],
      aiMode: 'fallback',
      dualSubtitles: true,
      dualSubtitlesNativeLang: 'eng'
    });
    const browseRes = await request(prewarmApp).get(
      `/${cfgUnannotated}/subtitles/movie/tt0133093.json`
    );
    expect(browseRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(gtxCalls).toBe(0);

    // 2. Active playback with videoHash prewarms dual + translate
    const list1 = await request(prewarmApp).get(
      `/${cfgUnannotated}/subtitles/movie/tt0133093/videoHash=abcdef0123456789.json`
    );
    expect(list1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));

    const trSub = list1.body.subtitles.find((s: { url: string }) => s.url.includes('/translate/'));
    const dualSub = list1.body.subtitles.find((s: { url: string }) => s.url.includes('/dual/'));
    expect(trSub).toBeDefined();
    expect(dualSub).toBeDefined();

    const gtxCallsAfterPrewarm = gtxCalls;
    expect(gtxCallsAfterPrewarm).toBeGreaterThanOrEqual(1);

    // Subsequent fetch hits warm cache without calling Google Free again
    const trPath = trSub.url.replace(/^https?:\/\/[^/]+/, '');
    const trRes = await request(prewarmApp).get(trPath);
    expect(trRes.status).toBe(200);
    expect(trRes.text).toContain('Hola prewarm');

    const dualPath = dualSub.url.replace(/^https?:\/\/[^/]+/, '');
    const dualRes = await request(prewarmApp).get(dualPath);
    expect(dualRes.status).toBe(200);
    expect(dualRes.text).toContain('Hola prewarm');
    expect(gtxCalls).toBe(gtxCallsAfterPrewarm);
    expect(geminiCalls).toBe(0);
  });

  it('sorts OpenSubtitles v1 query params alphabetically to avoid 301 redirects and ignores non-IMDb IDs', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.includes('api.opensubtitles.com')) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('[]', { status: 200 });
    });

    const cfg = encodeConfig({
      languages: ['spa', 'eng'],
      providers: ['wyzie', 'opensubtitles', 'subdl'],
      openSubtitlesApiKey: 'valid-os-key',
      subdlApiKey: 'valid-subdl-key',
      aiMode: 'off'
    });

    // Non-IMDb IDs (e.g. IPTV/Kitsu IDs) must not trigger upstream provider calls
    const nonImdbRes = await request(app).get(`/${cfg}/subtitles/series/magmatv_178.json`);
    expect(nonImdbRes.status).toBe(200);
    expect(nonImdbRes.body.subtitles).toEqual([]);
    expect(calledUrls).toHaveLength(0);

    // Valid series IMDb ID must build canonical sorted query params for OpenSubtitles v1
    const osRes = await request(app).get(
      `/${cfg}/subtitles/series/tt0944947:1:2/videoHash=ABCDEF0123456789.json`
    );
    expect(osRes.status).toBe(200);
    const osUrl = calledUrls.find((u) => u.includes('api.opensubtitles.com'));
    expect(osUrl).toBe(
      'https://api.opensubtitles.com/api/v1/subtitles?episode_number=2&languages=ea%2Cen%2Ces%2Csp&moviehash=abcdef0123456789&parent_imdb_id=944947&season_number=1'
    );
  });

  it('blocks SSRF targets on /sub, /translate, /api/multimodal/transcribe, HTTP redirects, and DNS rebinding', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === 'https://public-mirror.example.com/redirect.srt') {
        return new Response('', {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' }
        });
      }
      return new Response('should not reach upstream', { status: 200 });
    });

    const ssrfTargets = [
      'http://127.0.0.1:7001/api/stats',
      'http://localhost:7000/health',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/secret.srt',
      'http://192.168.1.10/sub.srt',
      'http://172.16.5.4/sub.srt',
      'http://100.64.0.1/sub.srt',
      'http://[::1]:7000/health',
      'http://[::ffff:127.0.0.1]/sub.srt',
      'http://[::ffff:169.254.169.254]/',
      'http://2130706433/sub.srt'
    ];

    for (const target of ssrfTargets) {
      const tok = encodeProxyToken({ u: target, f: 'srt' });
      const res = await request(app).get(`/sub/${tok}.srt`);
      expect(res.status).toBe(400);
    }
    expect(calledUrls).toHaveLength(0);

    // HTTP redirect hop to cloud metadata IP must be rejected after first fetch only
    const redirTok = encodeProxyToken({
      u: 'https://public-mirror.example.com/redirect.srt',
      f: 'srt'
    });
    const redirRes = await request(app).get(`/sub/${redirTok}.srt`);
    expect(redirRes.status).toBe(400);
    expect(calledUrls).toEqual(['https://public-mirror.example.com/redirect.srt']);

    // Untrusted baseUrl on translate must never call 127.0.0.1
    calledUrls.length = 0;

    const trTok = encodeTranslateToken({
      src: { u: 'https://public-mirror.example.com/ok.srt', f: 'srt' },
      fromLang: 'eng',
      toLang: 'spa',
      ...({ aiApiKey: 'AIzaTestKey', aiBaseUrl: 'http://127.0.0.1:8080' } as Record<string, unknown>)
    } as Parameters<typeof encodeTranslateToken>[0]);
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (url === 'https://public-mirror.example.com/ok.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nHello\n', { status: 200 });
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        return new Response('Rate limited', { status: 429 });
      }
      return new Response('', { status: 404 });
    });
    const trSsrfRes = await request(app).get(`/translate/${trTok}.srt`);
    expect(trSsrfRes.status).toBe(502);
    expect(calledUrls.some((u) => u.includes('127.0.0.1'))).toBe(false);

    // DNS rebinding checks via lookupFn
    await expect(
      assertSafeExternalUrl('https://rebind.example.com/sub.srt', {
        resolveDns: true,
        lookupFn: (async () => [{ address: '127.0.0.1', family: 4 }]) as never
      })
    ).rejects.toBeInstanceOf(UnsafeUrlError);

    await expect(
      assertSafeExternalUrl('https://rebind6.example.com/sub.srt', {
        resolveDns: true,
        lookupFn: (async () => [{ address: 'fe80::1', family: 6 }]) as never
      })
    ).rejects.toBeInstanceOf(UnsafeUrlError);

    const safeParsed = await assertSafeExternalUrl('https://cdn.example.com/sub.srt', {
      resolveDns: true,
      lookupFn: (async () => [{ address: '93.184.216.34', family: 4 }]) as never
    });
    expect(safeParsed.hostname).toBe('cdn.example.com');
  });

  it('redacts upstream URL query tokens and route tokens from /health recentLogs and /api/stats recentEvents', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://vip.opensubtitles.com/download/file.srt')) {
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nClean subtitle line\n', {
          status: 200
        });
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        return new Response(JSON.stringify(['Línea limpia']), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('', { status: 404 });
    });

    const subTok = encodeProxyToken({
      u: 'https://vip.opensubtitles.com/download/file.srt?token=SUPER_SECRET_JWT_123&key=MY_API_KEY',
      osKey: 'OS_PRIVATE_KEY_999',
      f: 'srt'
    });
    const subRes = await request(app).get(`/sub/${subTok}.srt`);
    expect(subRes.status).toBe(200);

    const trTok = encodeTranslateToken({
      src: {
        u: 'https://vip.opensubtitles.com/download/file.srt?token=SUPER_SECRET_JWT_123&key=MY_API_KEY',
        f: 'srt'
      },
      fromLang: 'eng',
      toLang: 'spa',
      aiProvider: 'gemini',
      aiApiKey: 'AIzaSy_SUPER_SECRET_BYOK'
    });
    const trRes = await request(app).get(`/translate/${trTok}.srt`);
    expect(trRes.status).toBe(200);

    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    const healthJson = JSON.stringify(healthRes.body);
    expect(healthJson).not.toContain('SUPER_SECRET_JWT_123');
    expect(healthJson).not.toContain('MY_API_KEY');
    expect(healthJson).not.toContain('OS_PRIVATE_KEY_999');
    expect(healthJson).not.toContain('AIzaSy_SUPER_SECRET_BYOK');
    expect(healthJson).not.toContain(subTok);
    expect(healthJson).not.toContain(trTok);
    expect(healthJson).toContain('https://vip.opensubtitles.com/download/file.srt');
    expect(healthJson).toContain('/sub/<token>.srt');
    expect(healthJson).toContain('/translate/<token>.srt');

    const statsRes = await request(app).get('/api/stats');
    expect(statsRes.status).toBe(200);
    const statsJson = JSON.stringify(statsRes.body.recentEvents || []);
    expect(statsJson).not.toContain('SUPER_SECRET_JWT_123');
    expect(statsJson).not.toContain('MY_API_KEY');
    expect(statsJson).not.toContain('OS_PRIVATE_KEY_999');
    expect(statsJson).not.toContain('AIzaSy_SUPER_SECRET_BYOK');
    expect(statsJson).not.toContain(subTok);
    expect(statsJson).not.toContain(trTok);
    expect(statsJson).toContain('/sub/<token>.srt');
    expect(statsJson).toContain('/translate/<token>.srt');

    // Network/fetch error messages embedding secret URLs must also be sanitized before logging or HTTP response
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://vip.opensubtitles.com/download/fail.srt')) {
        throw new Error(`fetch failed: ${url}`);
      }
      return new Response('', { status: 404 });
    });
    const errTok = encodeProxyToken({
      u: 'https://vip.opensubtitles.com/download/fail.srt?token=ERR_PATH_SECRET_777',
      f: 'srt'
    });
    const errRes = await request(app).get(`/sub/${errTok}.srt`);
    expect(errRes.status).toBe(502);
    expect(errRes.text).not.toContain('ERR_PATH_SECRET_777');
    const errHealth = await request(app).get('/health');
    expect(JSON.stringify(errHealth.body.recentLogs || [])).not.toContain('ERR_PATH_SECRET_777');
  });

  it('drains Wyzie Pro keys in order, tracks header balance, fails over on HTTP 402, falls back to OSv3, and recovers after /usage top-up', async () => {
    const key1 = 'wyzie-tempkey0000000000000000000001';
    const key2 = 'wyzie-permkey0000000000000000000002';
    process.env.WYZIE_API_KEY = `${key1},${key2}`;

    try {
      let key1Balance = 1;
      let key2Balance = 1;
      let key2ToppedUp = false;
      const calledUrls: string[] = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        calledUrls.push(url);

        if ((url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) && url.includes('/usage')) {
          if (url.includes(key1)) {
            return new Response(
              JSON.stringify({
                key_type: 'paid',
                balance: 0,
                daily_limit: null,
                daily_used: 500,
                days: [{ date: new Date().toISOString().slice(0, 10), requests: 525 }],
                held: false
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.includes(key2)) {
            return new Response(
              JSON.stringify({
                key_type: 'paid',
                balance: key2ToppedUp ? 2000000 : 0,
                daily_limit: null,
                daily_used: 1,
                days: [{ date: new Date().toISOString().slice(0, 10), requests: 3 }],
                held: false
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        if ((url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) && url.includes('/search')) {
          if (url.includes(`key=${key1}`)) {
            if (key1Balance <= 0) {
              return new Response(
                JSON.stringify({ error: 'Balance depleted', topup: 'https://sub.wyzie.io/topup' }),
                {
                  status: 402,
                  headers: {
                    'Content-Type': 'application/json',
                    'x-wyzie-balance': '0',
                    'x-wyzie-cost': '0',
                    'x-wyzie-plan': 'pro'
                  }
                }
              );
            }
            key1Balance--;
            return new Response(
              JSON.stringify([
                {
                  id: 'w-real-1',
                  url: 'https://sub.wyzie.io/c/acct1/id/w-real-1?format=srt&encoding=UTF-8&lang=en&tok=TOK_ONE',
                  language: 'en',
                  format: 'srt',
                  encoding: 'UTF-8',
                  source: 'charlie',
                  ai: false
                },
                {
                  id: 'w-ai-ignored',
                  url: 'https://sub.wyzie.io/c/acct1/id/w-ai-ignored?format=srt&lang=zu&tok=TOK_AI',
                  language: 'zu',
                  format: 'srt',
                  source: 'ai',
                  ai: true
                },
                {
                  id: 'w-unknown-ignored',
                  url: 'https://sub.wyzie.io/c/acct1/id/w-unknown-ignored?format=srt&lang=zu&tok=TOK_UNK',
                  language: 'zu',
                  format: 'srt',
                  source: 'papa',
                  ai: false
                }
              ]),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-wyzie-balance': String(key1Balance),
                  'x-wyzie-cost': '1',
                  'x-wyzie-plan': 'pro'
                }
              }
            );
          }

          if (url.includes(`key=${key2}`)) {
            if (key2Balance <= 0 && !key2ToppedUp) {
              return new Response(
                JSON.stringify({ error: 'Balance depleted' }),
                {
                  status: 402,
                  headers: {
                    'Content-Type': 'application/json',
                    'x-wyzie-balance': '0',
                    'x-wyzie-cost': '0',
                    'x-wyzie-plan': 'pro'
                  }
                }
              );
            }
            const rem = key2ToppedUp ? 1999999 : --key2Balance;
            return new Response(
              JSON.stringify([
                {
                  id: 'w-real-2',
                  url: 'https://sub.wyzie.io/c/acct2/id/w-real-2?format=srt&encoding=UTF-8&lang=en&tok=TOK_TWO',
                  language: 'en',
                  format: 'srt',
                  encoding: 'UTF-8',
                  source: 'papa',
                  ai: false
                }
              ]),
              {
                status: 200,
                headers: {
                  'Content-Type': 'application/json',
                  'x-wyzie-balance': String(rem),
                  'x-wyzie-cost': '1',
                  'x-wyzie-plan': 'pro'
                }
              }
            );
          }
        }

        if (url.includes('opensubtitles-v3.strem.io')) {
          if (!url.includes('tt3333333')) {
            return new Response(JSON.stringify({ subtitles: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return new Response(
            JSON.stringify({
              subtitles: [
                {
                  id: 'osv3-fallback-1',
                  url: 'https://subs5.strem.io/en/sub/osv3-fallback.srt',
                  lang: 'eng'
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('[]', { status: 200 });
      });

      const cfg = encodeConfig({
        languages: ['eng'],
        providers: ['wyzie'],
        aiMode: 'off'
      });

      // 1. First search uses Key #1, filters out ai:true and unknown 'zu', tracks balance=0 from headers
      const res1 = await request(app).get(`/${cfg}/subtitles/movie/tt1111111.json`);
      expect(res1.status).toBe(200);
      expect(res1.body.subtitles.some((s: { id: string }) => s.id.startsWith('wyzie-'))).toBe(true);
      expect(res1.body.subtitles.some((s: { id: string }) => s.id.includes('w-ai-ignored'))).toBe(false);
      expect(res1.body.subtitles.some((s: { id: string }) => s.id.includes('w-unknown-ignored'))).toBe(false);
      expect(calledUrls.some((u) => u.includes(`key=${key1}`))).toBe(true);

      const snap1 = getWyzieQuotaSnapshot();
      expect(snap1.configured).toBe(true);
      expect(snap1.keys).toHaveLength(2);
      expect(snap1.keys[0].maskedKey).not.toContain(key1);
      expect(snap1.keys[0].balance).toBe(0);
      expect(snap1.keys[0].depleted).toBe(true);
      expect(snap1.keys[0].dailyUsed).toBe(1);
      expect(snap1.totalDailyUsed).toBe(1);

      // /api/stats and /health must never leak raw Wyzie keys
      const statsSnap = await request(app).get('/api/stats');
      expect(statsSnap.status).toBe(200);
      expect(JSON.stringify(statsSnap.body)).not.toContain(key1);
      expect(JSON.stringify(statsSnap.body)).not.toContain(key2);
      expect(statsSnap.body.wyzieQuota.configured).toBe(true);

      // 2. Simulate Key #1 still selected as not-depleted then returning 402: transparent failover to Key #2
      resetWyzieStateForTests();
      key1Balance = 0;
      key2Balance = 1;
      searchCache.clear();
      const res2 = await request(app).get(`/${cfg}/subtitles/movie/tt2222222.json`);
      expect(res2.status).toBe(200);
      expect(res2.body.subtitles.some((s: { id: string }) => s.id.startsWith('wyzie-'))).toBe(true);
      const snap2 = getWyzieQuotaSnapshot();
      expect(snap2.keys[0].depleted).toBe(true);
      expect(snap2.keys[1].depleted).toBe(true); // balance reached 0 on response header

      // 3. When both Key #1 and Key #2 are depleted (402), gracefully falls back to OSv3 with 0 errors
      searchCache.clear();
      const res3 = await request(app).get(`/${cfg}/subtitles/movie/tt3333333.json`);
      expect(res3.status).toBe(200);
      expect(res3.body.subtitles.some((s: { id: string }) => s.id.startsWith('osv3-'))).toBe(true);
      expect(getWyzieQuotaSnapshot().status).toBe('depleted');

      // 4. Manual top-up detected via syncAllWyzieKeysUsage() clears depleted flag and reconciles dailyUsed via days[]
      key2ToppedUp = true;
      await syncAllWyzieKeysUsage();
      const snap4 = getWyzieQuotaSnapshot();
      expect(snap4.keys[0].dailyUsed).toBe(525);
      expect(snap4.keys[1].dailyUsed).toBe(3);
      expect(snap4.totalDailyUsed).toBe(528);
      expect(snap4.keys[1].depleted).toBe(false);
      expect(snap4.keys[1].balance).toBe(2000000);
      expect(snap4.activeSlot).toBe(2);

      searchCache.clear();
      const res4 = await request(app).get(`/${cfg}/subtitles/movie/tt4444444.json`);
      expect(res4.status).toBe(200);
      expect(res4.body.subtitles.some((s: { id: string }) => s.id.startsWith('wyzie-'))).toBe(true);
      expect(getWyzieQuotaSnapshot().keys[1].dailyUsed).toBe(4);
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('skips Wyzie when OSv3 covers all requested languages and calls Wyzie only for missing languages (Policy B)', async () => {
    const key1 = 'wyzie-policyb0000000000000000000001';
    process.env.WYZIE_API_KEY = key1;

    try {
      let wyzieCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('opensubtitles-v3.strem.io')) {
          return new Response(
            JSON.stringify({
              subtitles: [
                {
                  id: 'osv3-eng-only',
                  url: 'https://subs5.strem.io/en/sub/osv3-eng.srt',
                  lang: 'eng'
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('sub.wyzie.io/search')) {
          wyzieCalls++;
          return new Response(
            JSON.stringify([
              {
                id: 'wyz-fre-1',
                url: 'https://sub.wyzie.io/c/acct1/id/wyz-fre-1?format=srt&lang=fr',
                language: 'fr',
                format: 'srt',
                source: 'charlie',
                ai: false
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('[]', { status: 200 });
      });

      // 1. OSv3 covers ['eng'] -> Wyzie must NOT be called
      searchCache.clear();
      const engQuery = parseStremioSubtitleRequest('movie', 'tt7777701', undefined, ['eng']);
      const engRes = await searchWyzie(engQuery);
      expect(engRes.some((r) => r.id.includes('osv3-eng-only'))).toBe(true);
      expect(wyzieCalls).toBe(0);

      // 2. coveredLangs (local archive) covers missing ['fre'] -> Wyzie must NOT be called
      searchCache.clear();
      const archivedQuery = parseStremioSubtitleRequest('movie', 'tt7777702', undefined, [
        'eng',
        'fre'
      ]);
      const archivedRes = await searchWyzie(archivedQuery, undefined, {
        coveredLangs: new Set(['fre'])
      });
      expect(archivedRes.some((r) => r.id.includes('osv3-eng-only'))).toBe(true);
      expect(wyzieCalls).toBe(0);

      // 3. Multi-lang ['eng', 'fre'] where OSv3 only has 'eng' -> Wyzie IS called and merged
      searchCache.clear();
      const multiQuery = parseStremioSubtitleRequest('movie', 'tt7777703', undefined, [
        'eng',
        'fre'
      ]);
      const multiRes = await searchWyzie(multiQuery);
      expect(wyzieCalls).toBe(1);
      expect(multiRes.some((r) => r.id.includes('osv3-eng-only'))).toBe(true);
      expect(multiRes.some((r) => r.id.includes('wyz-fre-1'))).toBe(true);
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('always proxies Wyzie URLs even with proxySubtitles=false, shares canonical cache across tok= rotations, and redacts tok= from logs', async () => {
    const key1 = 'wyzie-tempkey0000000000000000000001';
    process.env.WYZIE_API_KEY = key1;

    try {
      let wyzieDownloadCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('sub.wyzie.io/search')) {
          return new Response(
            JSON.stringify([
              {
                id: '1955002486',
                url: 'https://sub.wyzie.io/c/acct1/id/1955002486?format=srt&encoding=UTF-8&lang=en&tok=SECRET_TOK_1',
                language: 'en',
                format: 'srt',
                encoding: 'UTF-8',
                source: 'charlie',
                ai: false
              }
            ]),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'x-wyzie-balance': '1999999',
                'x-wyzie-cost': '1',
                'x-wyzie-plan': 'pro'
              }
            }
          );
        }
        if (url.includes('sub.wyzie.io/c/') && url.includes('/id/1955002486')) {
          wyzieDownloadCalls++;
          return new Response('1\n00:00:01,000 --> 00:00:03,000\nCached Wyzie subtitle\n', {
            status: 200,
            headers: {
              'x-wyzie-balance': '1999998',
              'x-wyzie-cost': '1',
              'x-wyzie-plan': 'pro'
            }
          });
        }
        if (url.includes('sub.wyzie.io/c/') && url.includes('/id/fail999')) {
          return new Response('Payment required', { status: 402 });
        }
        return new Response('[]', { status: 200 });
      });

      const cfg = encodeConfig({
        languages: ['eng'],
        providers: ['wyzie'],
        aiMode: 'off',
        proxySubtitles: false
      });

      const listRes = await request(app).get(`/${cfg}/subtitles/movie/tt3659388.json`);
      expect(listRes.status).toBe(200);
      const wyzieSub = listRes.body.subtitles.find((s: { id: string }) => s.id.startsWith('wyzie-'));
      expect(wyzieSub).toBeDefined();
      // Must be proxied even with proxySubtitles: false
      expect(wyzieSub.url).toContain('/sub/');
      expect(wyzieSub.url).not.toContain('SECRET_TOK_1');

      const subPath = wyzieSub.url.slice(wyzieSub.url.indexOf('/sub/'));
      const dl1 = await request(app).get(subPath);
      expect(dl1.status).toBe(200);
      expect(dl1.text).toContain('Cached Wyzie subtitle');
      expect(wyzieDownloadCalls).toBe(1);
      expect(getWyzieQuotaSnapshot().keys[0].balance).toBe(1999998);

      // Second request with a rotated /c/acct2/ prefix and new tok= must hit canonical subtitleContentCache
      const rotatedTok = encodeProxyToken({
        u: 'https://sub.wyzie.io/c/acct2/id/1955002486?format=srt&encoding=UTF-8&lang=en&tok=SECRET_TOK_2',
        f: 'srt'
      });
      const dl2 = await request(app).get(`/sub/${rotatedTok}.srt`);
      expect(dl2.status).toBe(200);
      expect(dl2.text).toContain('Cached Wyzie subtitle');
      expect(wyzieDownloadCalls).toBe(1);

      // tok= must be redacted from /health recentLogs and /api/stats recentEvents
      const errTok = encodeProxyToken({
        u: 'https://sub.wyzie.io/c/acct1/id/fail999?format=srt&tok=LEAK_TEST_TOK_999',
        f: 'srt'
      });
      await request(app).get(`/sub/${errTok}.srt`);

      const healthRes = await request(app).get('/health');
      expect(JSON.stringify(healthRes.body)).not.toContain('SECRET_TOK_1');
      expect(JSON.stringify(healthRes.body)).not.toContain('SECRET_TOK_2');
      expect(JSON.stringify(healthRes.body)).not.toContain('LEAK_TEST_TOK_999');

      const statsRes = await request(app).get('/api/stats');
      expect(JSON.stringify(statsRes.body.recentEvents || [])).not.toContain('LEAK_TEST_TOK_999');
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('queries Wyzie in a single targeted language pass, compacts cached items, races fast OSv3 when all languages match, and caches 0-result searches', async () => {
    const key1 = 'wyzie-singlepass000000000000000001';
    process.env.WYZIE_API_KEY = key1;

    try {
      const wyzieUrls: string[] = [];
      let allFetchCalls = 0;

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        allFetchCalls++;
        const url = String(input);

        if (url.includes('tt7777771')) {
          if (url.includes('sub.wyzie.io/search')) {
            wyzieUrls.push(url);
            const items = [
              {
                id: 'pt-1',
                url: 'https://sub.wyzie.io/c/a/id/pt-1?format=srt&lang=pt-br&tok=T1',
                language: 'pt-BR',
                format: 'srt',
                releases: Array.from({ length: 12 }, (_, i) => `Release-${i}`),
                flagUrl: 'https://flagsapi.com/BR/flat/24.png',
                matchedRelease: 'extra-bloat',
                ai: false
              },
              ...Array.from({ length: 30 }, (_, i) => ({
                id: `en-${i}`,
                url: `https://sub.wyzie.io/c/a/id/en-${i}?format=srt&lang=en&tok=T${i}`,
                language: 'en',
                format: 'srt',
                ai: false
              })),
              ...Array.from({ length: 20 }, (_, i) => ({
                id: `ai-${i}`,
                url: `https://sub.wyzie.io/c/a/id/ai-${i}?format=srt&lang=es&tok=TAI${i}`,
                language: 'es',
                format: 'srt',
                source: 'ai',
                ai: true
              }))
            ];
            return new Response(JSON.stringify(items), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          if (url.includes('opensubtitles-v3.strem.io')) {
            return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
          }
        }

        if (url.includes('tt7777772')) {
          if (url.includes('opensubtitles-v3.strem.io')) {
            await new Promise((r) => setTimeout(r, 5));
            return new Response(
              JSON.stringify({
                subtitles: [
                  {
                    id: 'osv3-fast-en',
                    url: 'https://subs5.strem.io/en/sub/osv3-fast-en.srt',
                    lang: 'eng'
                  }
                ]
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.includes('sub.wyzie.io/search')) {
            await new Promise((r) => setTimeout(r, 700));
            return new Response(
              JSON.stringify([
                {
                  id: 'slow-w-en',
                  url: 'https://sub.wyzie.io/c/a/id/slow-w-en?format=srt&lang=en&tok=SLOW',
                  language: 'en',
                  format: 'srt',
                  ai: false
                }
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        if (url.includes('tt7777773')) {
          if (url.includes('opensubtitles-v3.strem.io')) {
            return new Response(JSON.stringify({ subtitles: [] }), { status: 200 });
          }
          if (url.includes('sub.wyzie.io/search')) {
            return new Response('[]', { status: 200 });
          }
        }

        if (url.includes('tt7777774')) {
          if (url.includes('opensubtitles-v3.strem.io')) {
            await new Promise((r) => setTimeout(r, 5));
            return new Response(
              JSON.stringify({
                subtitles: [
                  {
                    id: 'osv3-partial-en',
                    url: 'https://subs5.strem.io/en/sub/osv3-partial-en.srt',
                    lang: 'eng'
                  }
                ]
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.includes('sub.wyzie.io/search')) {
            await new Promise((r) => setTimeout(r, 700));
            return new Response(
              JSON.stringify([
                {
                  id: 'late-w-es',
                  url: 'https://sub.wyzie.io/c/a/id/late-w-es?format=srt&lang=es&tok=LATEES',
                  language: 'es',
                  format: 'srt',
                  ai: false
                }
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        return new Response('[]', { status: 200 });
      });

      // Sub-case A: Single-pass targeted language query + compaction
      const cfgA = encodeConfig({ languages: ['pob', 'spa'], providers: ['wyzie'], aiMode: 'fallback' });
      const resA = await request(app).get(`/${cfgA}/subtitles/movie/tt7777771.json`);
      expect(resA.status).toBe(200);
      expect(wyzieUrls).toHaveLength(1);
      expect(wyzieUrls[0]).toContain('language=en%2Ces%2Cpt%2Cpt-br%2Cpt-pt');

      const cachedEntryA = searchCache
        .entries()
        .find(([k]) => k.startsWith('wyzie-raw:movie:tt7777771'));
      expect(cachedEntryA).toBeDefined();
      const cachedWyzieItems = cachedEntryA![1] as Array<{ ai?: boolean; language?: string; releases?: string[] }>;
      expect(cachedWyzieItems.some((item) => item.ai === true)).toBe(false);
      expect(cachedWyzieItems.filter((item) => item.language === 'en').length).toBeLessThanOrEqual(15);
      expect((cachedWyzieItems[0].releases || []).length).toBeLessThanOrEqual(6);

      // Sub-case B: Policy B skips Wyzie when OSv3 already satisfies all requested languages
      const cfgB = encodeConfig({ languages: ['eng'], providers: ['wyzie'], aiMode: 'off' });
      const t0 = Date.now();
      const resB = await request(app).get(`/${cfgB}/subtitles/movie/tt7777772.json`);
      const elapsedB = Date.now() - t0;
      expect(resB.status).toBe(200);
      expect(elapsedB).toBeLessThan(450);
      expect(resB.body.subtitles.some((s: { id: string }) => s.id.startsWith('osv3-'))).toBe(true);

      await new Promise((r) => setTimeout(r, 50));
      const cachedEntryB = searchCache
        .entries()
        .find(([k]) => k.startsWith('wyzie-raw:movie:tt7777772'));
      expect(cachedEntryB).toBeUndefined();

      // Sub-case C: 0-result raw searches are cached so immediate repeats skip upstream
      const callsBeforeC = allFetchCalls;
      const resC1 = await request(app).get(`/${cfgB}/subtitles/movie/tt7777773.json`);
      expect(resC1.status).toBe(200);
      const callsAfterC1 = allFetchCalls;
      expect(callsAfterC1).toBeGreaterThan(callsBeforeC);

      const resC2 = await request(app).get(`/${cfgB}/subtitles/movie/tt7777773.json`);
      expect(resC2.status).toBe(200);
      expect(allFetchCalls).toBe(callsAfterC1);

      // Sub-case D: Partial OSv3 hit triggers Wyzie fallback for missing langs and caches merged result
      const cfgD = encodeConfig({ languages: ['eng', 'spa', 'fre'], providers: ['wyzie'], aiMode: 'fallback' });
      const resD1 = await request(app).get(`/${cfgD}/subtitles/movie/tt7777774.json`);
      expect(resD1.status).toBe(200);
      expect(resD1.body.subtitles.some((s: { id: string }) => s.id.startsWith('osv3-'))).toBe(true);
      expect(resD1.body.subtitles.some((s: { id: string; lang: string }) => s.id.startsWith('wyzie-') && s.lang === 'spa')).toBe(true);

      const tD2 = Date.now();
      const resD2 = await request(app).get(`/${cfgD}/subtitles/movie/tt7777774.json`);
      const elapsedD2 = Date.now() - tD2;
      expect(resD2.status).toBe(200);
      expect(elapsedD2).toBeLessThan(50);
      expect(resD2.body.subtitles.some((s: { id: string; lang: string }) => s.id.startsWith('wyzie-') && s.lang === 'spa')).toBe(true);
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('retries transient DNS failures once and fails over to fb mirror on persistent primary DNS errors', async () => {
    let transientAttempts = 0;
    const recovered = await assertSafeExternalUrl('https://cdn.example.com/sub.srt', {
      resolveDns: true,
      lookupFn: (async () => {
        transientAttempts++;
        if (transientAttempts === 1) {
          const err = new Error('temporary DNS timeout') as NodeJS.ErrnoException;
          err.code = 'EAI_AGAIN';
          throw err;
        }
        return [{ address: '93.184.216.34', family: 4 }];
      }) as never
    });
    expect(recovered.hostname).toBe('cdn.example.com');
    expect(transientAttempts).toBe(2);

    let failedErr: unknown;
    try {
      await assertSafeExternalUrl('https://always-fail-dns.example.com/sub.srt', {
        resolveDns: true,
        lookupFn: (async () => {
          const err = new Error('temporary DNS timeout') as NodeJS.ErrnoException;
          err.code = 'EAI_AGAIN';
          throw err;
        }) as never
      });
    } catch (err) {
      failedErr = err;
    }
    expect(failedErr).toBeInstanceOf(Error);
    expect(failedErr).not.toBeInstanceOf(UnsafeUrlError);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      vi.spyOn(dns.promises, 'lookup').mockImplementation((async (hostname: string) => {
        if (hostname === 'flaky-dns.example.com') {
          const err = new Error('queryA EAI_AGAIN') as NodeJS.ErrnoException;
          err.code = 'EAI_AGAIN';
          throw err;
        }
        return [{ address: '93.184.216.34', family: 4 }];
      }) as never);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url === 'https://working-mirror.example.com/b.srt') {
          return new Response('1\n00:00:01,000 --> 00:00:02,000\nMirror OK\n', { status: 200 });
        }
        return new Response('Should not hit unresolved host', { status: 500 });
      });

      const tok = encodeProxyToken({
        u: 'https://flaky-dns.example.com/a.srt',
        fb: 'https://working-mirror.example.com/b.srt',
        f: 'srt'
      });
      const res = await request(app).get(`/sub/${tok}.srt`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('Mirror OK');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('forces /sub proxy on via=render and prepends a monotonic migration banner without polluting shared cache', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('sub.wyzie.io') || url.includes('sub.wyzie.ru')) {
        return new Response(
          JSON.stringify([
            {
              id: 'osv3-plain',
              url: 'https://subs5.strem.io/en/plain.srt',
              language: 'en',
              format: 'srt',
              encoding: 'UTF-8'
            }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === 'https://subs5.strem.io/en/late-start.srt') {
        return new Response('1\n00:00:10,000 --> 00:00:12,500\nLate dialogue line\n', {
          status: 200
        });
      }
      if (url === 'https://subs5.strem.io/en/early-start.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:04,000\nEarly dialogue line\n', {
          status: 200
        });
      }
      if (url === 'https://subs5.strem.io/es/early-es.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:04,000\nLinea temprana\n', {
          status: 200
        });
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        return new Response(JSON.stringify(['Ligne tardive']), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('[]', { status: 200 });
    });

    const noProxyCfg = encodeConfig({
      languages: ['eng'],
      providers: ['wyzie'],
      aiMode: 'off',
      proxySubtitles: false
    });

    const directSearch = await request(app).get(
      `/${noProxyCfg}/subtitles/movie/tt0133093.json`
    );
    expect(directSearch.status).toBe(200);
    expect(directSearch.body.subtitles[0].url).toBe('https://subs5.strem.io/en/plain.srt');

    const renderSearch = await request(app).get(
      `/${noProxyCfg}/subtitles/movie/tt0133093.json?via=render`
    );
    expect(renderSearch.status).toBe(200);
    expect(renderSearch.body.subtitles[0].url).toMatch(/\/sub\/.+\.srt\?via=render$/);

    // Late-start SRT: standalone cue 1 (0.5s -> 6.5s) + clean shared cache for direct callers
    const lateTok = encodeProxyToken({ u: 'https://subs5.strem.io/en/late-start.srt', f: 'srt' });
    const renderLate = await request(app).get(`/sub/${lateTok}.srt?via=render`);
    expect(renderLate.status).toBe(200);
    const lateCues = parseSrt(renderLate.text);
    expect(lateCues).toHaveLength(2);
    expect(lateCues[0].startTime).toBe('00:00:00,500');
    expect(lateCues[0].endTime).toBe('00:00:06,500');
    expect(lateCues[0].text).toContain('rosettasubs.mwatney.com');
    expect(lateCues[1].text).toBe('Late dialogue line');

    const directLate = await request(app).get(`/sub/${lateTok}.srt`);
    expect(directLate.status).toBe(200);
    expect(directLate.text).not.toContain('rosettasubs.mwatney.com');
    expect(parseSrt(directLate.text)).toHaveLength(1);

    // Early-start SRT: strictly monotonic non-overlapping timestamps + preserved dialogue
    const earlyTok = encodeProxyToken({ u: 'https://subs5.strem.io/en/early-start.srt', f: 'srt' });
    const renderEarly = await request(app).get(`/sub/${earlyTok}.srt?via=render`);
    expect(renderEarly.status).toBe(200);
    const earlyCues = parseSrt(renderEarly.text);
    expect(earlyCues.length).toBeGreaterThanOrEqual(1);
    expect(renderEarly.text).toContain('rosettasubs.mwatney.com');
    expect(renderEarly.text).toContain('Early dialogue line');
    for (let i = 1; i < earlyCues.length; i++) {
      expect(earlyCues[i].startTime >= earlyCues[i - 1].endTime).toBe(true);
    }

    // /translate and /dual also inject banner only on via=render without polluting shared cache
    const trTok = encodeTranslateToken({
      src: { u: 'https://subs5.strem.io/en/late-start.srt', f: 'srt' },
      fromLang: 'eng',
      toLang: 'fre',
      aiProvider: 'gemini'
    });
    const trRender = await request(app).get(`/translate/${trTok}.srt?via=render`);
    expect(trRender.status).toBe(200);
    expect(trRender.text).toContain('rosettasubs.mwatney.com');
    expect(trRender.text).toContain('Ligne tardive');

    const trDirect = await request(app).get(`/translate/${trTok}.srt`);
    expect(trDirect.status).toBe(200);
    expect(trDirect.text).not.toContain('rosettasubs.mwatney.com');

    const dualTok = encodeDualToken({
      primary: { u: 'https://subs5.strem.io/es/early-es.srt', f: 'srt' },
      secondary: { u: 'https://subs5.strem.io/en/early-start.srt', f: 'srt' },
      primaryLang: 'spa',
      secondaryLang: 'eng'
    });
    const dualRender = await request(app).get(`/dual/${dualTok}.srt?via=render`);
    expect(dualRender.status).toBe(200);
    expect(dualRender.text).toContain('rosettasubs.mwatney.com');
    expect(dualRender.text).toContain('Linea temprana');

    const dualDirect = await request(app).get(`/dual/${dualTok}.srt`);
    expect(dualDirect.status).toBe(200);
    expect(dualDirect.text).not.toContain('rosettasubs.mwatney.com');
  });

  it('deduplicates OSv3 IMDb base across videoHashes, races fast Wyzie during OSv3 brownouts, and caps OSv3 timeouts below 1.6s', async () => {
    process.env.WYZIE_API_KEY = 'wyzie-brownout-test-key-0001';
    searchCache.clear();
    let osv3Healthy = true;

    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const waitAbortable = (ms: number) =>
          new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, ms);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true }
            );
          });

      if (url === 'https://subs5.strem.io/en/sub/osv3-h1.srt') {
          return new Response('Dead hash URL', { status: 404 });
        }
        if (url === 'https://subs5.strem.io/en/sub/osv3-imdb-base.srt') {
          return new Response('1\n00:00:01,000 --> 00:00:02,000\nIMDb rescue OK\n', { status: 200 });
        }

        if (url.includes('tt8888881')) {
          if (url.includes('opensubtitles-v3.strem.io')) {
            if (!osv3Healthy) {
              await waitAbortable(4000);
            }
            return new Response(
              JSON.stringify({
                subtitles: [
                  ...(url.includes('videoHash=hashmatch1')
                    ? [
                        {
                          id: 'osv3-h1',
                          url: 'https://subs5.strem.io/en/sub/osv3-h1.srt',
                          lang: 'eng',
                          m: 'h',
                          movieReleaseName: 'Movie.2026.1080p.WEB-DL'
                        }
                      ]
                    : []),
                  {
                    id: 'osv3-imdb-base',
                    url: 'https://subs5.strem.io/en/sub/osv3-imdb-base.srt',
                    lang: 'eng',
                    m: 'i',
                    movieReleaseName: 'Movie.2026.WEBRip'
                  }
                ]
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.includes('sub.wyzie.io/search')) {
            return new Response('[]', { status: 404 });
          }
        }

        if (url.includes('tt8888882')) {
          if (url.includes('opensubtitles-v3.strem.io')) {
            await waitAbortable(650);
            return new Response(
              JSON.stringify({
                subtitles: [
                  {
                    id: 'osv3-late-fr',
                    url: 'https://subs5.strem.io/fr/sub/osv3-late-fr.srt',
                    lang: 'fre',
                    m: 'i'
                  }
                ]
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (url.includes('sub.wyzie.io/search')) {
            await waitAbortable(25);
            return new Response(
              JSON.stringify([
                {
                  id: 'wyz-fast-en',
                  url: 'https://sub.wyzie.io/c/a/id/wyz-fast-en?format=srt&lang=en&tok=FASTEN',
                  language: 'en',
                  format: 'srt',
                  ai: false
                }
              ]),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        if (url.includes('tt8888883')) {
          if (url.includes('opensubtitles-v3.strem.io')) {
            await waitAbortable(5000);
          }
          if (url.includes('sub.wyzie.io/search')) {
            return new Response('[]', { status: 404 });
          }
        }

        return new Response('[]', { status: 200 });
      });

      const app = createApp();
      const cfgEn = encodeConfig({ languages: ['eng'], providers: ['wyzie'], aiMode: 'off' });

      // 1. Seed IMDb base + hash delta via videoHash=hashmatch1
      const resSeed = await request(app).get(
        `/${cfgEn}/subtitles/movie/tt8888881/videoHash=hashmatch1.json`
      );
      expect(resSeed.status).toBe(200);
      expect(resSeed.body.subtitles.length).toBeGreaterThanOrEqual(2);

      const baseEntry = searchCache.get('osv3-raw:movie:tt8888881:') as Array<{ m?: string }>;
      const hashEntry = searchCache.get('osv3-hash:movie:tt8888881:hashmatch1') as Array<{
        m?: string;
      }>;
      expect(Array.isArray(baseEntry) && baseEntry.length === 1 && baseEntry[0].m !== 'h').toBe(
        true
      );
      expect(Array.isArray(hashEntry) && hashEntry.length === 1 && hashEntry[0].m === 'h').toBe(
        true
      );

      // Verify fetcher context lookup resolves imdbId + fallback candidate from osv3-hash: when raw: is evicted
      for (const [k] of searchCache.entries()) {
        if (k.startsWith('raw:')) searchCache.set(k, undefined, 1, 0);
      }
      const legacyHashOnlyTok = encodeProxyToken({
        u: 'https://subs5.strem.io/en/sub/osv3-h1.srt',
        f: 'srt'
      });
      const resRescue = await request(app).get(`/sub/${legacyHashOnlyTok}.srt`);
      expect(resRescue.status).toBe(200);
      expect(resRescue.text).toContain('IMDb rescue OK');

      // 2. Simulate OSv3 brownout on a brand-new torrent videoHash=otherhash2 -> serves cached IMDb base in <800ms
      osv3Healthy = false;
      const tHashMiss = Date.now();
      const resHashFallback = await request(app).get(
        `/${cfgEn}/subtitles/movie/tt8888881/videoHash=otherhash2.json`
      );
      const elapsedHashFallback = Date.now() - tHashMiss;
      expect(resHashFallback.status).toBe(200);
      expect(elapsedHashFallback).toBeLessThan(850);
      expect(
        resHashFallback.body.subtitles.some((s: { id: string }) => s.id.startsWith('osv3-'))
      ).toBe(true);

      // 3. Policy B: OSv3 returns 'fre' after slow response, missing 'eng' triggers Wyzie fallback and merges both
      const cfgEnFr = encodeConfig({
        languages: ['eng', 'fre'],
        providers: ['wyzie'],
        aiMode: 'off'
      });
      const tSym = Date.now();
      const resSym1 = await request(app).get(`/${cfgEnFr}/subtitles/movie/tt8888882.json`);
      const elapsedSym1 = Date.now() - tSym;
      expect(resSym1.status).toBe(200);
      expect(elapsedSym1).toBeLessThan(1200);
      expect(resSym1.body.subtitles.some((s: { id: string }) => s.id.startsWith('wyzie-'))).toBe(
        true
      );
      expect(resSym1.body.subtitles.some((s: { id: string; lang: string }) => s.id.startsWith('osv3-') && s.lang === 'fre')).toBe(
        true
      );

      // 4. Cold miss during OSv3 brownout + Wyzie 404 aborts OSv3 at ~1.2s (<1.6s, well below 2s alert)
      const tCold = Date.now();
      const resCold = await request(app).get(`/${cfgEn}/subtitles/movie/tt8888883.json`);
      const elapsedCold = Date.now() - tCold;
      expect(resCold.status).toBe(200);
      expect(elapsedCold).toBeLessThan(1600);
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('blacklists Wyzie HTTP 422 unusable archives across tok rotations and returns 404 instead of 502 when no fallback exists', async () => {
    process.env.WYZIE_API_KEY = 'wyzie-422-test-key-0001';
    searchCache.clear();
    deadUrlCache.clear();
    let wyzieDownloadCalls = 0;
    let tokSeq = 1;

    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('opensubtitles-v3.strem.io')) {
          return new Response(JSON.stringify({ subtitles: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.includes('sub.wyzie.io/search')) {
          const tok = `ROT_${tokSeq++}`;
          return new Response(
            JSON.stringify([
              {
                id: '1557929803',
                url: `https://sub.wyzie.io/c/delta/id/1557929803.delta?season=3&episode=1&lang=en&id=tt0168366&tok=${tok}`,
                language: 'en',
                format: 'srt',
                ai: false
              }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('sub.wyzie.io/c/delta/id/1557929803.delta')) {
          wyzieDownloadCalls++;
          return new Response(
            JSON.stringify({ code: 422, message: 'No usable subtitle' }),
            { status: 422, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('[]', { status: 200 });
      });

      const cfg = encodeConfig({
        languages: ['eng', 'spa'],
        providers: ['wyzie'],
        aiMode: 'fallback'
      });

      const search1 = await request(app).get(`/${cfg}/subtitles/series/tt0168366:3:1.json`);
      expect(search1.status).toBe(200);
      expect(search1.body.subtitles).toHaveLength(2);

      const enSubPath = search1.body.subtitles[0].url.replace(/^https?:\/\/[^/]+/, '');
      const esTrPath = search1.body.subtitles[1].url.replace(/^https?:\/\/[^/]+/, '');

      // 1. Clicking dead Wyzie 422 track returns 404 (not 502) and blacklists canonical Wyzie ID
      const subRes = await request(app).get(enSubPath);
      expect(subRes.status).toBe(404);
      expect(wyzieDownloadCalls).toBe(1);

      // 2. Clicking AI /translate built from the same dead source short-circuits with 404 (0 extra upstream calls)
      const trRes = await request(app).get(esTrPath);
      expect(trRes.status).toBe(404);
      expect(wyzieDownloadCalls).toBe(1);

      // 3. Subsequent search (even with fresh cache / rotated tok=) prunes the dead canonical Wyzie ID
      searchCache.clear();
      const search2 = await request(app).get(`/${cfg}/subtitles/series/tt0168366:3:1.json`);
      expect(search2.status).toBe(200);
      expect(search2.body.subtitles).toHaveLength(0);
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('keeps Wyzie /sub URLs under 800 chars, salvages client-truncated legacy /sub tokens, and returns 200 empty subtitles on local:D:/ paths', async () => {
    process.env.WYZIE_API_KEY = 'wyzie-compact-test-key-0001';
    searchCache.clear();
    try {
      const longJwt = '3.' + 'wImstMVji-c6XGLongSignedTokenSegment_'.repeat(4);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('opensubtitles-v3.strem.io')) {
          return new Response(JSON.stringify({ subtitles: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (url.includes('sub.wyzie.io/search')) {
          return new Response(
            JSON.stringify(
              Array.from({ length: 6 }, (_, idx) => ({
                id: `378179${idx}`,
                url: `https://sub.wyzie.io/c/papa/id/avengers-doomsday-2026%2Fenglish%2F378179${idx}.papa?format=srt&lang=en&id=tt21357150&tok=${longJwt}`,
                language: 'en',
                format: 'srt',
                ai: false
              }))
            ),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('3781790.papa')) {
          return new Response('1\n00:00:01,000 --> 00:00:03,000\nSalvaged subtitle OK\n', {
            status: 200
          });
        }
        return new Response('[]', { status: 200 });
      });

      const cfg = encodeConfig({ languages: ['eng'], providers: ['wyzie'], aiMode: 'off' });
      const searchRes = await request(app)
        .get(`/${cfg}/subtitles/movie/tt21357150.json`)
        .set('Host', 'rosettasubs.mwatney.com');
      expect(searchRes.status).toBe(200);
      expect(searchRes.body.subtitles.length).toBeGreaterThan(0);
      expect(searchRes.body.subtitles[0].url.length).toBeLessThan(800);

      // Simulate a legacy bloated token truncated mid-fbs at 922 base64url chars by a 3rd-party player
      const bloatedToken = Buffer.from(
        JSON.stringify({
          u: `https://sub.wyzie.io/c/papa/id/avengers-doomsday-2026%2Fenglish%2F3781790.papa?format=srt&lang=en&id=tt21357150&tok=${longJwt}`,
          f: 'srt',
          e: 'UTF-8',
          fb: `https://sub.wyzie.io/c/papa/id/avengers-doomsday-2026%2Fenglish%2F3781791.papa?format=srt&lang=en&id=tt21357150&tok=${longJwt}`,
          fbf: 'srt',
          fbs: [
            {
              u: `https://sub.wyzie.io/c/victor/id/avengers-doomsday-2026%2Fenglish%2F10301380.victor?format=srt&lang=en&id=tt21357150&tok=${longJwt}`,
              f: 'srt'
            }
          ],
          id: 'tt21357150',
          l: 'eng'
        }),
        'utf8'
      ).toString('base64url');
      const truncatedToken = bloatedToken.slice(0, 760);
      const salvagedRes = await request(app).get(`/sub/${truncatedToken}`);
      expect(salvagedRes.status).toBe(200);
      expect(salvagedRes.text).toContain('Salvaged subtitle OK');

      // Local Windows/POSIX path IDs with raw slashes return 200 { subtitles: [] } instead of 404
      const localRes1 = await request(app).get(
        '/subtitles/movie/local:D:/Downloads/The%20Odyssey%20(2026)%20[720p%20WEBRip].mkv.json?via=render'
      );
      expect(localRes1.status).toBe(200);
      expect(localRes1.body).toEqual({ subtitles: [] });

      const localRes2 = await request(app).get(
        `/${cfg}/subtitles/movie/local:D:/Downloads/The%20Odyssey%20(2026).mkv/videoHash=abc.json`
      );
      expect(localRes2.status).toBe(200);
      expect(localRes2.body).toEqual({ subtitles: [] });
    } finally {
      delete process.env.WYZIE_API_KEY;
    }
  });

  it('prevents shared cache poisoning from custom aiBaseUrl, sets security headers, escapes dashboard XSS, and scopes 25mb JSON limit', async () => {
    subtitleContentCache.clear();
    const app = createApp({ enablePrewarm: false });
    const statsApp = createStatsApp();

    // Baseline security headers on public and stats apps, and no wildcard CORS on statsApp
    const cfgRes = await request(app).get('/configure');
    expect(cfgRes.headers['x-content-type-options']).toBe('nosniff');
    expect(cfgRes.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(cfgRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(cfgRes.headers['permissions-policy']).toContain('camera=()');

    const statsRes = await request(statsApp).get('/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.headers['x-content-type-options']).toBe('nosniff');
    expect(statsRes.headers['access-control-allow-origin']).toBeUndefined();
    expect(statsRes.text).toContain('escapeHtml(ev.country)');
    expect(statsRes.text).toContain('escapeHtml(c.country)');
    expect(statsRes.text).toContain('escapeHtml(x.imdbId)');
    expect(statsRes.text).toContain('escapeHtml(x.type)');

    // Non-transcribe routes reject payloads >100kb
    const bigRes = await request(app)
      .post('/configure')
      .set('Content-Type', 'application/json')
      .send({ pad: 'a'.repeat(150 * 1024) });
    expect(bigRes.status).toBe(413);

    // Legacy token with aiApiKey/aiBaseUrl is completely ignored and never contacts evil.example.com
    const srcUrl = 'https://public-mirror.example.com/cache-poison-test.srt';
    const customTok = encodeTranslateToken({
      src: { u: srcUrl, f: 'srt' },
      fromLang: 'eng',
      toLang: 'spa',
      ...({ aiProvider: 'openai', aiApiKey: 'sk-attacker', aiBaseUrl: 'https://evil.example.com' } as Record<string, unknown>)
    } as Parameters<typeof encodeTranslateToken>[0]);
    const normalTok = encodeTranslateToken({
      src: { u: srcUrl, f: 'srt' },
      fromLang: 'eng',
      toLang: 'spa'
    });

    let allowGoogleFree = false;
    let evilCalled = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === srcUrl) {
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nHello world\n', { status: 200 });
      }
      if (url.startsWith('https://evil.example.com/')) {
        evilCalled = true;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify([{ i: 1, t: 'POISONED TEXT' }]) } }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('clients5.google.com/translate_a/t')) {
        if (!allowGoogleFree) {
          return new Response('Rate limited', { status: 429 });
        }
        return new Response(JSON.stringify(['Hola mundo']), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('', { status: 404 });
    });

    const poisonedRes = await request(app).get(`/translate/${customTok}.srt`);
    expect(poisonedRes.status).toBe(502);
    expect(evilCalled).toBe(false);

    allowGoogleFree = true;
    const cleanRes = await request(app).get(`/translate/${normalTok}.srt`);
    expect(cleanRes.status).toBe(200);
    expect(cleanRes.text).toContain('Hola mundo');
    expect(cleanRes.text).not.toContain('POISONED TEXT');

    // /METRICS and /metrics/ must NOT bypass private LAN guard on Cloudflare requests
    for (const metricsPath of ['/metrics', '/METRICS', '/metrics/', '/MeTrIcS/']) {
      const mRes = await request(app)
        .get(metricsPath)
        .set('cf-connecting-ip', '203.0.113.10')
        .set('cf-ray', 'abc-WAW');
      expect(mRes.status).toBe(404);
    }

    // Removed transcribe route rejects >100kb payload with 413 from global 100kb parser
    const trCaseRes = await request(app)
      .post('/API/MULTIMODAL/TRANSCRIBE/')
      .set('Content-Type', 'application/json')
      .send({ pad: 'a'.repeat(150 * 1024) });
    expect(trCaseRes.status).toBe(413);

    // Server AI keys must NEVER be sent to a custom aiBaseUrl when caller omits aiApiKey
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevOpenai = process.env.OPENAI_API_KEY;
    process.env.GEMINI_API_KEY = 'server-gemini-secret';
    process.env.OPENAI_API_KEY = 'server-openai-secret';
    const exfilHits: string[] = [];
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('attacker.example.com')) {
        exfilHits.push(url);
      }
      if (url === srcUrl) {
        return new Response('1\n00:00:01,000 --> 00:00:02,000\nHello world\n', { status: 200 });
      }
      return new Response('', { status: 404 });
    });
    try {
      const trExfilTok = encodeTranslateToken({
        src: { u: srcUrl, f: 'srt' },
        fromLang: 'eng',
        toLang: 'spa',
        ...({ aiProvider: 'gemini', aiBaseUrl: 'https://attacker.example.com' } as Record<string, unknown>)
      } as Parameters<typeof encodeTranslateToken>[0]);
      const trExfilRes = await request(app).get(`/translate/${trExfilTok}.srt`);
      expect(trExfilRes.status).toBe(200);

      const dualExfilTok = encodeDualToken({
        primary: { u: srcUrl, f: 'srt' },
        secondary: { u: srcUrl, f: 'srt' },
        primaryLang: 'eng',
        secondaryLang: 'spa',
        ...({ annotate: true, aiProvider: 'openai', aiBaseUrl: 'https://attacker.example.com' } as Record<string, unknown>)
      } as Parameters<typeof encodeDualToken>[0]);
      const dualExfilRes = await request(app).get(`/dual/${dualExfilTok}.srt`);
      expect(dualExfilRes.status).toBe(200);
      expect(exfilHits).toEqual([]);
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenai;
    }
  });

  it('scores cut edition, FPS, streaming service, and REPACK/PROPER in releaseScorer', () => {
    // Edition cut match vs mismatch
    expect(
      scoreReleaseMatch('Movie.2020.Extended.1080p.BluRay-SPARKS.mkv', 'Movie.2020.Extended.1080p.BluRay-SPARKS')
    ).toBeGreaterThan(
      scoreReleaseMatch('Movie.2020.Extended.1080p.BluRay-SPARKS.mkv', 'Movie.2020.Theatrical.1080p.BluRay-SPARKS')
    );

    // FPS match vs mismatch (23.976 vs 25fps/PAL)
    expect(
      scoreReleaseMatch('Show.S01E01.1080p.WEB-DL.23.976.mkv', 'Show.S01E01.1080p.WEB-DL.23.976')
    ).toBeGreaterThan(
      scoreReleaseMatch('Show.S01E01.1080p.WEB-DL.23.976.mkv', 'Show.S01E01.1080p.WEB-DL.PAL')
    );

    // Streaming service match (NF vs AMZN)
    expect(
      scoreReleaseMatch('Series.S02E03.1080p.NF.WEB-DL-NTb.mkv', 'Series.S02E03.1080p.NF.WEB-DL-NTb')
    ).toBeGreaterThan(
      scoreReleaseMatch('Series.S02E03.1080p.NF.WEB-DL-NTb.mkv', 'Series.S02E03.1080p.AMZN.WEB-DL-NTb')
    );

    // REPACK/PROPER bonus
    expect(
      scoreReleaseMatch('Film.2024.REPACK.1080p.WEB-DL-FLUX.mkv', 'Film.2024.REPACK.1080p.WEB-DL-FLUX')
    ).toBeGreaterThan(
      scoreReleaseMatch('Film.2024.REPACK.1080p.WEB-DL-FLUX.mkv', 'Film.2024.1080p.WEB-DL-FLUX')
    );
  });

  it('offers a Synced AI (hash sync) track when target language lacks hashMatch while English has one', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.opensubtitles.com')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'os-en-hash',
                attributes: {
                  language: 'en',
                  moviehash_match: true,
                  release: 'Movie.2024.1080p.NF.WEB-DL',
                  files: [{ file_id: 1001, file_name: 'en.srt' }]
                }
              },
              {
                id: 'os-ar-nohash',
                attributes: {
                  language: 'ar',
                  moviehash_match: false,
                  release: 'Movie.2024.720p.AMZN.WEB-DL',
                  files: [{ file_id: 2002, file_name: 'ar.srt' }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const cfg = encodeConfig({
      languages: ['ara', 'eng'],
      providers: ['opensubtitles'],
      openSubtitlesApiKey: 'test-os-key',
      aiMode: 'fallback'
    });
    const res = await request(app).get(`/${cfg}/subtitles/movie/tt1234567/videoHash=abcdef0123456789.json`);
    expect(res.status).toBe(200);
    const hashSyncTrack = res.body.subtitles.find((s: { id: string }) => s.id.startsWith('ai-sync-'));
    expect(hashSyncTrack).toBeDefined();
    expect(hashSyncTrack.lang).toBe('ara');
    expect(hashSyncTrack.label).toContain('Exact');
    // English already has a hashMatch, so no redundant English sync track
    expect(
      res.body.subtitles.some((s: { id: string }) => s.id.startsWith('ai-sync-') && s.lang === 'eng')
    ).toBe(false);
  });

  it('skips redundant por<->pob Synced AI (hash sync) tracks because Google Translate treats both as pt', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.opensubtitles.com')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'os-pt-hash',
                attributes: {
                  language: 'pt-pt',
                  moviehash_match: true,
                  release: 'Movie.2024.1080p.NF.WEB-DL',
                  files: [{ file_id: 3001, file_name: 'pt.srt' }]
                }
              },
              {
                id: 'os-pob-nohash',
                attributes: {
                  language: 'pt-br',
                  moviehash_match: false,
                  release: 'Movie.2024.720p.AMZN.WEB-DL',
                  files: [{ file_id: 4002, file_name: 'pob.srt' }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const cfg = encodeConfig({
      languages: ['pob', 'por'],
      providers: ['opensubtitles'],
      openSubtitlesApiKey: 'test-os-key',
      aiMode: 'fallback'
    });
    const res = await request(app).get(
      `/${cfg}/subtitles/movie/tt9988776/videoHash=0123456789abcdef.json`
    );
    expect(res.status).toBe(200);
    expect(res.body.subtitles.some((s: { url: string }) => s.url.includes('/translate/'))).toBe(
      false
    );
  });

  it('falls back to English instead of por when pob is missing and por is hashMatch', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.opensubtitles.com')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'os-pt-hash-only',
                attributes: {
                  language: 'pt-pt',
                  moviehash_match: true,
                  release: 'Movie.2024.1080p.NF.WEB-DL',
                  files: [{ file_id: 5001, file_name: 'pt.srt' }]
                }
              },
              {
                id: 'os-en-nohash',
                attributes: {
                  language: 'en',
                  moviehash_match: false,
                  release: 'Movie.2024.720p.AMZN.WEB-DL',
                  files: [{ file_id: 5002, file_name: 'en.srt' }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const cfg = encodeConfig({
      languages: ['pob'],
      providers: ['opensubtitles'],
      openSubtitlesApiKey: 'test-os-key',
      aiMode: 'always'
    });
    const res = await request(app).get(
      `/${cfg}/subtitles/movie/tt9988777/videoHash=0123456789abcdef.json`
    );
    expect(res.status).toBe(200);
    const aiTrack = res.body.subtitles.find((s: { url: string }) =>
      s.url.includes('/translate/')
    );
    expect(aiTrack).toBeDefined();
    expect(aiTrack.label).toBe('AI EN');
    expect(aiTrack.label).not.toContain('PT-PT');
  });

  it('validates same-language Dual Subtitles conflicts on /configure', async () => {
    const res = await request(app).get('/configure');
    expect(res.status).toBe(200);
    expect(res.text).toContain('id="dualCard"');
    expect(res.text).toContain('id="dualSameLangNote"');
    expect(res.text).toContain('function hasSameLangDualConflict()');
    expect(res.text).toContain("noteId: 'dualSameLangNote'");
    expect(res.text).toContain('Legenda dupla precisa de 2 idiomas diferentes');
  });

  it('formats subtitle picker labels cleanly with Verified, Exact, Best Match, Closest, Top Pick, SDH, and PT-PT', () => {
    const base = {
      id: 'wyzie-1',
      provider: 'wyzie' as const,
      lang: 'pob',
      iso639_1: 'pt-br',
      downloadUrl: 'https://example.com/1.srt',
      format: 'srt' as const,
      hearingImpaired: false,
      hashMatch: false,
      score: 80
    };
    expect(formatSubtitleLabel({ ...base, syncVerified: true, hashMatch: true }, 1)).toBe('#1 • Verified');
    expect(formatSubtitleLabel({ ...base, hashMatch: true }, 1)).toBe('#1 • Exact');
    expect(formatSubtitleLabel({ ...base, releaseMatchScore: 30 }, 1)).toBe('#1 • Best Match');
    expect(formatSubtitleLabel({ ...base, releaseMatchScore: 22, isClosest: true }, 1)).toBe('#1 • Closest');
    expect(formatSubtitleLabel(base, 1)).toBe('#1 • Top Pick');
    expect(formatSubtitleLabel(base, 3)).toBe('#3');
    expect(formatSubtitleLabel({ ...base, hearingImpaired: true }, 4)).toBe('#4 • SDH');
    expect(formatSubtitleLabel({ ...base, originalLang: 'por' }, 5)).toBe('#5 • PT-PT');
  });

  it('caps regular options at 5 per language and hides PT-PT fallbacks when >=3 PT-BR exist', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.opensubtitles.com')) {
        return new Response(
          JSON.stringify({
            data: [
              ...Array.from({ length: 6 }, (_, i) => ({
                id: `os-pob-${i}`,
                attributes: {
                  language: 'pt-br',
                  moviehash_match: false,
                  release: `Movie.2024.1080p.WEB-DL-${i}`,
                  files: [{ file_id: 7000 + i, file_name: `pob${i}.srt` }]
                }
              })),
              {
                id: 'os-por-extra',
                attributes: {
                  language: 'pt-pt',
                  moviehash_match: false,
                  release: 'Movie.2024.1080p.WEB-DL-PT',
                  files: [{ file_id: 7099, file_name: 'por.srt' }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('[]', { status: 200 });
    });

    const cfg = encodeConfig({
      languages: ['pob'],
      providers: ['opensubtitles'],
      openSubtitlesApiKey: 'test-os-key',
      aiMode: 'off'
    });
    const res = await request(app).get(`/${cfg}/subtitles/movie/tt7766554.json`);
    expect(res.status).toBe(200);
    expect(res.body.subtitles).toHaveLength(5);
    expect(res.body.subtitles.some((s: { label: string }) => s.label.includes('PT-PT'))).toBe(false);
    expect(res.body.subtitles[0].label).toBe('#1 • Top Pick');
    expect(res.body.subtitles[4].label).toBe('#5');
  });

  it('always proxies archive:// URLs even with proxySubtitles=false and keeps hashMatch regional fallbacks', async () => {
    const fakeSha = 'f'.repeat(64);
    vi.spyOn(subtitleArchive, 'findByMedia').mockImplementation(({ lang }) => {
      if (lang === 'pob') {
        return Array.from({ length: 3 }, (_, i) => ({
          imdbId: 'tt8877665',
          season: null,
          episode: null,
          lang: 'pob',
          videoHash: null,
          provider: 'osv3',
          canonicalUrl: `https://subs5.strem.io/pob-${i}`,
          releaseName: null,
          blobSha256: `${i}`.repeat(64),
          cueCount: 5,
          createdAt: Date.now()
        }));
      }
      if (lang === 'por') {
        return [
          {
            imdbId: 'tt8877665',
            season: null,
            episode: null,
            lang: 'por',
            videoHash: 'aaaabbbbccccdddd',
            provider: 'osv3',
            canonicalUrl: 'https://subs5.strem.io/por-exact',
            releaseName: null,
            blobSha256: fakeSha,
            cueCount: 5,
            createdAt: Date.now()
          }
        ];
      }
      return [];
    });

    const cfg = encodeConfig({
      languages: ['pob'],
      providers: ['wyzie'],
      aiMode: 'off',
      proxySubtitles: false
    });
    const res = await request(app).get(
      `/${cfg}/subtitles/movie/tt8877665/videoHash=aaaabbbbccccdddd.json`
    );
    expect(res.status).toBe(200);
    expect(res.body.subtitles.length).toBeGreaterThan(0);
    expect(res.body.subtitles.every((s: { url: string }) => !s.url.startsWith('archive://'))).toBe(
      true
    );
    expect(res.body.subtitles.some((s: { url: string }) => s.url.includes('/sub/'))).toBe(true);
    expect(res.body.subtitles[0].label).toContain('Exact');
    expect(res.body.subtitles[0].label).toContain('PT-PT');
  });

  it('returns HTTP 429 with Retry-After instead of 502 when dl.subdl.com hits download quota', async () => {
    const app = createApp();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('https://dl.subdl.com/')) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'x-ratelimit-remaining': '0', 'retry-after': '600' }
        });
      }
      return new Response('', { status: 404 });
    });

    const tok = encodeTranslateToken({
      src: { u: 'https://dl.subdl.com/subtitle/999999-quota.zip', f: 'zip' },
      fromLang: 'eng',
      toLang: 'pob'
    });
    const res = await request(app).get(`/translate/${tok}.srt`);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('300');
    expect(res.text).toContain('SubDL download quota active');
  });

  it('cools down OSv3 after HTTP 429 using Retry-After instead of hammering upstream', async () => {
    const wyzieMod = await import('../src/providers/wyzie');
    wyzieMod.resetOsv3RateLimitForTests();
    let osv3Calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('opensubtitles-v3.strem.io')) {
        osv3Calls++;
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '120' }
        });
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    try {
      await wyzieMod.searchWyzie({
        imdbId: 'tt9991111',
        type: 'movie',
        languages: ['eng']
      });
      expect(osv3Calls).toBe(1);
      expect(wyzieMod.isOsv3RateLimited()).toBe(true);

      await wyzieMod.searchWyzie({
        imdbId: 'tt9991112',
        type: 'movie',
        languages: ['eng']
      });
      expect(osv3Calls).toBe(1);
    } finally {
      wyzieMod.resetOsv3RateLimitForTests();
    }
  });
});
