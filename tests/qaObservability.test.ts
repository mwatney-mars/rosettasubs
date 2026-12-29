import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildAccessLogRecord } from '../src/accessLog';
import {
  PersistentSearchCache,
  PersistentSubtitleCache,
  deadUrlCache,
  subtitleContentCache
} from '../src/cache';
import { MetricsCollector, metrics } from '../src/metrics';
import {
  areSameBaseLanguage,
  parseSubtitleLanguage,
  toIso639_1,
  toSubdlCode
} from '../src/languages';
import { translateSrtContent } from '../src/ai/multimodal';
import { inspectTranslationQuality } from '../src/subtitleQa';
import { clearTransient502Caches, fetchAndNormalizeSubtitle } from '../src/providers/fetcher';

describe('QA observability & repeated-502 short-TTL dead-URL cache', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearTransient502Caches();
    deadUrlCache.clear();
    subtitleContentCache.clear();
  });

  it('tracks translate QA per target language, persists it, and exports Prometheus counters', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-qa-lang-'));
    const persistPath = path.join(dir, 'metrics.json');
    try {
      const m1 = new MetricsCollector({ persistPath, persistInTest: true });
      m1.recordQualityCheck('translate', true, [], { lang: 'por' });
      m1.recordQualityCheck('translate', false, ['mostly_untranslated'], { lang: 'por' });
      m1.recordQualityCheck('translate', false, ['wrong_script'], { lang: 'ara' });
      m1.recordDeadUrl502Skip('wyzie');
      m1.flushToDisk();

      const m2 = new MetricsCollector({ persistPath, persistInTest: true });
      const snap = m2.snapshot();
      expect(snap.qualityQa.translate.byLang?.por).toEqual({
        checked: 2,
        passed: 1,
        failed: 1,
        issues: { mostly_untranslated: 1 }
      });
      expect(snap.qualityQa.translate.byLang?.ara).toEqual({
        checked: 1,
        passed: 0,
        failed: 1,
        issues: { wrong_script: 1 }
      });
      expect(snap.deadUrl502Skips).toEqual({
        total: 1,
        byProvider: { wyzie: 1 }
      });

      const prom = m2.prometheusLatencyMetrics();
      expect(prom).toContain('rosettasubs_translate_qa_by_lang_total{lang="por",result="pass"} 1');
      expect(prom).toContain('rosettasubs_translate_qa_by_lang_total{lang="por",result="fail"} 1');
      expect(prom).toContain(
        'rosettasubs_translate_qa_issues_by_lang_total{lang="ara",issue="wrong_script"} 1'
      );
      expect(prom).toContain('rosettasubs_subtitle_dead_url_502_skips_total 1');
      expect(prom).toContain(
        'rosettasubs_subtitle_dead_url_502_skips_by_provider_total{provider="wyzie"} 1'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes structured qa fields in buildAccessLogRecord when provided', () => {
    const req = {
      method: 'GET',
      path: '/translate/tok.srt',
      originalUrl: '/translate/tok.srt',
      protocol: 'https',
      httpVersion: '1.1',
      headers: {},
      query: {},
      socket: { remoteAddress: '198.51.100.10' }
    } as never;
    const res = {
      statusCode: 200,
      getHeader: () => undefined
    } as never;

    const record = buildAccessLogRecord({
      req,
      res,
      durationMs: 42,
      bytesSent: 500,
      bytesReceived: 0,
      context: {
        qa: {
          kind: 'translate',
          ok: false,
          issues: ['mostly_untranslated'],
          lang: 'pob',
          fromLang: 'eng',
          unchangedRatio: 0.72
        }
      },
      salt: 'test-salt'
    });

    expect(record.qa).toEqual({
      kind: 'translate',
      ok: false,
      issues: ['mostly_untranslated'],
      lang: 'pob',
      fromLang: 'eng',
      unchangedRatio: 0.72
    });
  });

  it('skips repeated upstream 502 URL directly to fallback without poisoning permanent deadUrlCache', async () => {
    const primaryUrl = 'https://bad-upstream.example.com/repeated-502.srt';
    const fallbackUrl = 'https://good-mirror.example.com/ok.srt';
    const validSrt = '1\n00:00:01,000 --> 00:00:03,000\nHello world\n';
    const beforeSkips = metrics.snapshot().deadUrl502Skips.total;

    let primaryCalls = 0;
    let fallbackCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === primaryUrl) {
        primaryCalls++;
        return new Response('Bad Gateway', { status: 502 });
      }
      if (url === fallbackUrl) {
        fallbackCalls++;
        return new Response(validSrt, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const payload = { u: primaryUrl, f: 'srt', fb: fallbackUrl, fbf: 'srt', l: 'eng' };

    // Call 1: hits primary (502 #1), falls back to mirror (cached in subtitleContentCache -> clear between calls)
    expect(await fetchAndNormalizeSubtitle(payload)).toContain('Hello world');
    subtitleContentCache.clear();
    expect(primaryCalls).toBe(1);
    expect(deadUrlCache.get(primaryUrl)).toBeUndefined();

    // Call 2: hits primary (502 #2 -> marks transient 15m 502 cache), falls back to mirror
    expect(await fetchAndNormalizeSubtitle(payload)).toContain('Hello world');
    subtitleContentCache.clear();
    expect(primaryCalls).toBe(2);
    expect(deadUrlCache.get(primaryUrl)).toBeUndefined();

    // Call 3: primary skipped straight to fallback!
    expect(await fetchAndNormalizeSubtitle(payload)).toContain('Hello world');
    expect(primaryCalls).toBe(2);
    expect(fallbackCalls).toBe(3);
    expect(metrics.snapshot().deadUrl502Skips.total).toBe(beforeSkips + 1);
  });

  it('maps extended ISO-639-2 aliases to real ISO-639-1 and SubDL codes instead of falling back to en', () => {
    const cases: Array<[string, string, string]> = [
      ['sqi', 'sq', 'SQ'],
      ['alb', 'sq', 'SQ'],
      ['bos', 'bs', 'BS'],
      ['mkd', 'mk', 'MK'],
      ['msa', 'ms', 'MS'],
      ['may', 'ms', 'MS'],
      ['fas', 'fa', 'FA'],
      ['per', 'fa', 'FA'],
      ['ben', 'bn', 'BN'],
      ['tgl', 'tl', 'TL'],
      ['cat', 'ca', 'CA'],
      ['isl', 'is', 'IS'],
      ['urd', 'ur', 'UR'],
      ['uzb', 'uz', 'UZ'],
      ['uz', 'uz', 'UZ'],
      ['kaz', 'kk', 'KK'],
      ['aze', 'az', 'AZ'],
      ['geo', 'ka', 'KA'],
      ['arm', 'hy', 'HY'],
      ['bel', 'be', 'BE'],
      ['nep', 'ne', 'NE'],
      ['sin', 'si', 'SI']
    ];
    for (const [input, expectedIso1, expectedSubdl] of cases) {
      expect(toIso639_1(input)).toBe(expectedIso1);
      expect(toSubdlCode(input)).toBe(expectedSubdl);
    }
  });

  it('treats por and pob as the same base language without matching unknown codes to eng', async () => {
    expect(areSameBaseLanguage('por', 'pob')).toBe(true);
    expect(areSameBaseLanguage('pob', 'por')).toBe(true);
    expect(areSameBaseLanguage('pt-BR', 'pt-PT')).toBe(true);
    expect(areSameBaseLanguage('eng', 'por')).toBe(false);
    expect(areSameBaseLanguage('uzb', 'eng')).toBe(false);
    expect(areSameBaseLanguage('xyz', 'eng')).toBe(false);
    expect(areSameBaseLanguage('xx', 'eng')).toBe(false);
    for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(parseSubtitleLanguage(protoKey)).toBeNull();
      expect(parseSubtitleLanguage(`${protoKey}-en`)).toBeNull();
      expect(areSameBaseLanguage(protoKey, 'eng')).toBe(false);
      expect(toIso639_1(protoKey)).toBe('en');
      expect(toSubdlCode(protoKey)).toBe('EN');
    }

    const srt = Array.from(
      { length: 12 },
      (_, i) =>
        `${i + 1}\n00:00:${String(i * 2 + 1).padStart(2, '0')},000 --> 00:00:${String(i * 2 + 2).padStart(2, '0')},000\nOlá, como estás no episódio ${i}?`
    ).join('\n\n');

    const ptQa = inspectTranslationQuality(srt, srt, 'por', 'pob');
    expect(ptQa.ok).toBe(true);
    expect(ptQa.issues).toEqual([]);
    expect(ptQa.unchangedRatio).toBe(0);

    const uzbQa = inspectTranslationQuality(srt, srt, 'uzb', 'eng');
    expect(uzbQa.ok).toBe(false);
    expect(uzbQa.issues).toContain('mostly_untranslated');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const out = await translateSrtContent({
      srtContent: srt,
      fromLang: 'por',
      toLang: 'pob',
      aiProvider: 'gemini'
    });
    expect(out).toBe(srt);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('respects SUBTITLE_BOOT_PRELOAD_MAX=0 by preserving counters and lazy disk reads without boot stall', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-preload-'));
    const prev = process.env.SUBTITLE_BOOT_PRELOAD_MAX;
    try {
      const c1 = new PersistentSubtitleCache(60_000, 10, dir, 60_000);
      c1.set('k1', 'hello subtitle');
      expect(c1.get('k1')).toBe('hello subtitle');
      c1.flushToDisk(true);
      c1.dispose();

      process.env.SUBTITLE_BOOT_PRELOAD_MAX = '0';
      const c2 = new PersistentSubtitleCache(60_000, 10, dir, 60_000);
      expect(c2.stats().size).toBe(0);
      expect(c2.stats().hits).toBe(1);
      expect(c2.get('k1')).toBe('hello subtitle');
      expect(c2.stats().size).toBe(1);
      expect(c2.stats().hits).toBe(2);
      c2.dispose();
    } finally {
      if (prev === undefined) {
        delete process.env.SUBTITLE_BOOT_PRELOAD_MAX;
      } else {
        process.env.SUBTITLE_BOOT_PRELOAD_MAX = prev;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams large v2 NDJSON search-cache.json.gz files without single-buffer gunzip limits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-search-stream-'));
    const persistFile = path.join(dir, 'search-cache.json.gz');
    const prev = process.env.SEARCH_CACHE_SYNC_MAX_BYTES;
    try {
      const c1 = new PersistentSearchCache(60_000, 10, persistFile);
      c1.set('k1', { title: 'one' });
      c1.set('k2', { title: 'two' });
      expect(c1.get('k1')).toEqual({ title: 'one' });
      c1.flushToDisk(true);
      c1.dispose();

      process.env.SEARCH_CACHE_SYNC_MAX_BYTES = '0';
      const c2 = new PersistentSearchCache(60_000, 10, persistFile);
      // Live write before stream finishes must not be overwritten by older disk snapshot
      c2.set('k1', { title: 'live' });
      await vi.waitFor(() => {
        expect(c2.stats().hits).toBeGreaterThanOrEqual(1);
        expect(c2.stats().size).toBe(2);
      });

      expect(c2.get('k1')).toEqual({ title: 'live' });
      expect(c2.get('k2')).toEqual({ title: 'two' });
      expect(c2.stats().hits).toBeGreaterThanOrEqual(3);
      c2.dispose();
    } finally {
      if (prev === undefined) {
        delete process.env.SEARCH_CACHE_SYNC_MAX_BYTES;
      } else {
        process.env.SEARCH_CACHE_SYNC_MAX_BYTES = prev;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts reordered v2 JSON headers and discards corrupt, invalid-header, oversized, or cleared loads', async () => {
    const zlib = await import('zlib');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-search-stream-err-'));
    const persistFile = path.join(dir, 'search-cache.json.gz');
    const prevSync = process.env.SEARCH_CACHE_SYNC_MAX_BYTES;
    const prevMax = process.env.SEARCH_CACHE_MAX_STREAM_BYTES;
    try {
      process.env.SEARCH_CACHE_SYNC_MAX_BYTES = '0';
      const future = Date.now() + 60_000;

      // 1. Reordered v2 header keys must load cleanly in streaming mode
      const reordered = `${JSON.stringify({ hits: 7, misses: 2, v: 2 })}\n${JSON.stringify(['ok-key', { value: { ok: 1 }, expiresAt: future }])}\n`;
      fs.writeFileSync(persistFile, zlib.gzipSync(Buffer.from(reordered, 'utf8')));
      const cReordered = new PersistentSearchCache(60_000, 10, persistFile);
      await vi.waitFor(() => {
        expect(cReordered.stats().size).toBe(1);
      });
      expect(cReordered.stats().hits).toBe(7);
      expect(cReordered.stats().misses).toBe(2);
      expect(cReordered.get('ok-key')).toEqual({ ok: 1 });
      cReordered.dispose();

      // 2. clear() during streaming load must prevent stale commit
      const cClear = new PersistentSearchCache(60_000, 10, persistFile);
      cClear.clear();
      await new Promise((r) => setTimeout(r, 40));
      expect(cClear.stats().size).toBe(0);
      expect(cClear.stats().hits).toBe(0);
      cClear.dispose();

      // 3. Invalid header version (v: 99) must be rejected without committing staged entries
      const badHeader = `${JSON.stringify({ v: 99, hits: 50, misses: 10 })}\n${JSON.stringify(['bad-key', { value: { ok: 1 }, expiresAt: future }])}\n`;
      fs.writeFileSync(persistFile, zlib.gzipSync(Buffer.from(badHeader, 'utf8')));
      const cBadHdr = new PersistentSearchCache(60_000, 10, persistFile);
      cBadHdr.set('live-only', { ok: true });
      await new Promise((r) => setTimeout(r, 40));
      expect(cBadHdr.stats().size).toBe(1);
      expect(cBadHdr.stats().hits).toBe(0);
      cBadHdr.dispose();

      // 4. Corrupt / truncated gzip must discard partial state and keep live writes intact
      fs.writeFileSync(persistFile, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0x00]));
      const cCorrupt = new PersistentSearchCache(60_000, 10, persistFile);
      cCorrupt.set('live-only', { ok: true });
      await new Promise((r) => setTimeout(r, 40));
      expect(cCorrupt.stats().size).toBe(1);
      expect(cCorrupt.stats().hits).toBe(0);
      expect(cCorrupt.get('live-only')).toEqual({ ok: true });
      cCorrupt.dispose();

      // 5. Oversized stream must abort before committing staged entries or counters
      const cSeed = new PersistentSearchCache(60_000, 10, persistFile);
      for (let i = 0; i < 8; i++) {
        cSeed.set(`big-${i}`, { pad: 'x'.repeat(200) });
      }
      expect(cSeed.get('big-0')).toBeDefined();
      cSeed.flushToDisk(true);
      cSeed.dispose();

      process.env.SEARCH_CACHE_MAX_STREAM_BYTES = '120';
      const cOverflow = new PersistentSearchCache(60_000, 10, persistFile);
      cOverflow.set('after-boot', { ok: true });
      await new Promise((r) => setTimeout(r, 40));
      expect(cOverflow.stats().size).toBe(1);
      expect(cOverflow.get('after-boot')).toEqual({ ok: true });
      expect(cOverflow.get('big-0')).toBeUndefined();
      expect(cOverflow.stats().hits).toBe(1);
      cOverflow.dispose();

      // 6. Full-cache merge keeps live entries and does not throw
      delete process.env.SEARCH_CACHE_MAX_STREAM_BYTES;
      const cFull = new PersistentSearchCache(60_000, 2, persistFile);
      cFull.set('live-1', { v: 1 });
      cFull.set('live-2', { v: 2 });
      await vi.waitFor(() => {
        expect(cFull.stats().hits).toBeGreaterThanOrEqual(1);
      });
      expect(cFull.stats().size).toBe(2);
      expect(cFull.get('live-1')).toEqual({ v: 1 });
      expect(cFull.get('live-2')).toEqual({ v: 2 });
      cFull.dispose();
    } finally {
      if (prevSync === undefined) delete process.env.SEARCH_CACHE_SYNC_MAX_BYTES;
      else process.env.SEARCH_CACHE_SYNC_MAX_BYTES = prevSync;
      if (prevMax === undefined) delete process.env.SEARCH_CACHE_MAX_STREAM_BYTES;
      else process.env.SEARCH_CACHE_MAX_STREAM_BYTES = prevMax;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists archiveHits in metrics.json and reloads cache counters monotonically on promote', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-promote-cnt-'));
    const metricsPath = path.join(dir, 'metrics.json');
    const subDir = path.join(dir, 'sub');
    const searchFile = path.join(dir, 'search-cache.json.gz');
    try {
      // 1. archiveHits persisted and reloaded via MetricsCollector
      const m1 = new MetricsCollector({ persistPath: metricsPath, persistInTest: true });
      m1.recordLocalArchiveSearchHit();
      m1.recordLocalArchiveSearchHit();
      m1.recordLocalArchiveServe();
      m1.flushToDisk();

      const m2 = new MetricsCollector({ persistPath: metricsPath, persistInTest: true });
      const prom = m2.prometheusLatencyMetrics();
      expect(prom).toContain('rosettasubs_subtitle_archive_search_hits_total 2');
      expect(prom).toContain('rosettasubs_subtitle_archive_serves_total 1');

      // 2. Subtitle cache reloads newer counters on resumePersistence(true)
      const subOld = new PersistentSubtitleCache(60_000, 10, subDir, 60_000);
      subOld.set('a', 'srt-a');
      subOld.get('a');
      subOld.get('missing-1');
      subOld.get('missing-2');
      subOld.flushToDisk(true);

      const subNew = new PersistentSubtitleCache(60_000, 10, subDir, 60_000);
      expect(subNew.stats().misses).toBe(2);
      // Old active slot records 3 more misses right before handoff
      subOld.get('missing-3');
      subOld.get('missing-4');
      subOld.get('missing-5');
      subOld.flushToDisk(true);

      subNew.resumePersistence(true);
      expect(subNew.stats().misses).toBe(5);
      subOld.dispose();
      subNew.dispose();

      // 3. Search cache reloads newer counters from header via resumePersistence(true)
      const sOld = new PersistentSearchCache(60_000, 10, searchFile);
      sOld.set('s1', { ok: 1 });
      sOld.get('s1');
      sOld.get('s-miss-1');
      sOld.flushToDisk(true);

      const sNew = new PersistentSearchCache(60_000, 10, searchFile);
      expect(sNew.stats().misses).toBe(1);
      sOld.get('s-miss-2');
      sOld.get('s-miss-3');
      sOld.get('s-miss-4');
      sOld.set('s2', { ok: 2 });
      sOld.flushToDisk(true);

      sNew.resumePersistence(true);
      expect(sNew.stats().misses).toBe(4);
      sOld.dispose();
      sNew.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
