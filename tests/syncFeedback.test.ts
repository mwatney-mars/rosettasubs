import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApp } from '../src/app';
import { encodeProxyToken } from '../src/config';
import { subtitleContentCache } from '../src/cache';
import {
  SyncFeedbackStore,
  buildSyncContextKey,
  normalizeSyncSubIdentity,
  syncFeedback
} from '../src/providers/syncFeedback';

describe('SyncFeedbackStore smart learning', () => {
  const tempDirs: string[] = [];

  function makeTempStorePath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosettasubs-sync-'));
    tempDirs.push(dir);
    return path.join(dir, 'sync-signals.json');
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('requires at least 2 distinct users before adjusting subtitle scores and isolates by videoHash', () => {
    const file = makeTempStorePath();
    const store = new SyncFeedbackStore({ persistPath: file, persistInTest: true });
    const t0 = Date.now() - 120_000;
    const vhA = 'aaaa1111bbbb2222';
    const vhB = 'cccc3333dddd4444';
    const subBad = 'https://example.com/bad.srt';
    const subGood = 'https://example.com/good.srt';
    const ctxA = buildSyncContextKey('tt0111161', undefined, undefined, 'pob', vhA);
    const ctxB = buildSyncContextKey('tt0111161', undefined, undefined, 'pob', vhB);

    // User 1 switches bad -> good (only 1 distinct user -> score stays 0)
    store.rememberVideoHash('user1', 'tt0111161', undefined, undefined, vhA, t0);
    store.recordSubtitlePick({
      clientHash: 'user1',
      imdbId: 'tt0111161',
      lang: 'pob',
      canonicalUrl: subBad,
      now: t0 + 1_000
    });
    const sw1 = store.recordSubtitlePick({
      clientHash: 'user1',
      imdbId: 'tt0111161',
      lang: 'pob',
      canonicalUrl: subGood,
      now: t0 + 15_000
    });
    expect(sw1.recordedSwitch).toBe(true);
    expect(store.getScoreAdjustment(ctxA, subBad, t0 + 20_000)).toBe(0);
    expect(store.getScoreAdjustment(ctxA, subGood, t0 + 20_000)).toBe(0);

    // User 1 repeating bad -> good must NOT count as a second distinct user
    store.recordSubtitlePick({
      clientHash: 'user1',
      imdbId: 'tt0111161',
      lang: 'pob',
      canonicalUrl: subBad,
      now: t0 + 25_000
    });
    store.recordSubtitlePick({
      clientHash: 'user1',
      imdbId: 'tt0111161',
      lang: 'pob',
      canonicalUrl: subGood,
      now: t0 + 35_000
    });
    expect(store.getScoreAdjustment(ctxA, subBad, t0 + 40_000)).toBe(0);
    expect(store.getScoreAdjustment(ctxA, subGood, t0 + 40_000)).toBe(0);

    // User 2 switches bad -> good (2 distinct users -> demote bad, promote good on vhA only!)
    store.rememberVideoHash('user2', 'tt0111161', undefined, undefined, vhA, t0 + 45_000);
    store.recordSubtitlePick({
      clientHash: 'user2',
      imdbId: 'tt0111161',
      lang: 'pob',
      canonicalUrl: subBad,
      now: t0 + 46_000
    });
    const sw2 = store.recordSubtitlePick({
      clientHash: 'user2',
      imdbId: 'tt0111161',
      lang: 'pob',
      canonicalUrl: subGood,
      now: t0 + 60_000
    });
    expect(sw2.recordedSwitch).toBe(true);
    expect(store.getScoreAdjustment(ctxA, subBad, t0 + 65_000)).toBe(-16);
    expect(store.getScoreAdjustment(ctxA, subGood, t0 + 65_000)).toBe(12);
    // Different videoHash must NOT be affected
    expect(store.getScoreAdjustment(ctxB, subBad, t0 + 65_000)).toBe(0);

    // Persistence round-trip
    store.flushToDisk();
    const reloaded = new SyncFeedbackStore({ persistPath: file, persistInTest: true });
    expect(reloaded.getScoreAdjustment(ctxA, subBad, t0 + 70_000)).toBe(-16);
    expect(reloaded.getScoreAdjustment(ctxA, subGood, t0 + 70_000)).toBe(12);
    expect(reloaded.snapshot()).toMatchObject({
      trackedContexts: 1,
      promotedSubs: 1,
      demotedSubs: 1,
      activeAdjustments: 2
    });
  });

  it('ignores instant (<2s) double prefetches, stale (>15m) switches, and missing videoHash contexts', () => {
    const store = new SyncFeedbackStore();
    const t0 = Date.now() - 120_000;

    // Missing videoHash -> ignored
    expect(
      store.recordSubtitlePick({
        clientHash: 'u1',
        imdbId: 'tt9999999',
        lang: 'eng',
        canonicalUrl: 'https://example.com/a.srt',
        now: t0
      }).recordedSwitch
    ).toBe(false);

    store.rememberVideoHash('u1', 'tt9999999', 1, 2, 'hash1234', t0);
    store.recordSubtitlePick({
      clientHash: 'u1',
      imdbId: 'tt9999999',
      season: 1,
      episode: 2,
      lang: 'eng',
      canonicalUrl: 'https://example.com/a.srt',
      now: t0 + 1_000
    });
    // 500ms apart -> double prefetch, ignored
    expect(
      store.recordSubtitlePick({
        clientHash: 'u1',
        imdbId: 'tt9999999',
        season: 1,
        episode: 2,
        lang: 'eng',
        canonicalUrl: 'https://example.com/b.srt',
        now: t0 + 1_500
      }).recordedSwitch
    ).toBe(false);
    // 20 min later -> stale session, ignored
    expect(
      store.recordSubtitlePick({
        clientHash: 'u1',
        imdbId: 'tt9999999',
        season: 1,
        episode: 2,
        lang: 'eng',
        canonicalUrl: 'https://example.com/c.srt',
        now: t0 + 1_500 + 20 * 60_000
      }).recordedSwitch
    ).toBe(false);
    expect(store.snapshot().switchesDetected).toBe(0);
  });

  it('deduplicates Wyzie and Stremio mirrors of the same numeric OpenSubtitles ID', () => {
    const store = new SyncFeedbackStore();
    const t0 = Date.now() - 120_000;
    const wyzieUrl = 'wyzie://id/1958617705?format=srt&encoding=UTF-8&lang=ar';
    const stremioUrl = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/1958617705';
    const otherUrl = 'https://subs5.strem.io/en/download/subencoding-stremio-utf8/src-api/file/9999999999';

    expect(normalizeSyncSubIdentity(wyzieUrl)).toBe('osid:1958617705');
    expect(normalizeSyncSubIdentity(stremioUrl)).toBe('osid:1958617705');
    expect(normalizeSyncSubIdentity('wyzie://id/custom-slug?format=srt')).toBe(
      'wyzie://id/custom-slug?format=srt'
    );
    expect(normalizeSyncSubIdentity('wyzie://id/12345?format=srt')).toBe(
      'wyzie://id/12345?format=srt'
    );
    expect(
      normalizeSyncSubIdentity('https://subs5.strem.io/en/download/src-api/file/12345')
    ).toBe('https://subs5.strem.io/en/download/src-api/file/12345');

    store.rememberVideoHash('u1', 'tt2293002', 1, 4, '1b8b648eb69fe5ed', t0);
    store.recordSubtitlePick({
      clientHash: 'u1',
      imdbId: 'tt2293002',
      season: 1,
      episode: 4,
      lang: 'ara',
      canonicalUrl: wyzieUrl,
      now: t0 + 1_000
    });
    const mirrorSwitch = store.recordSubtitlePick({
      clientHash: 'u1',
      imdbId: 'tt2293002',
      season: 1,
      episode: 4,
      lang: 'ara',
      canonicalUrl: stremioUrl,
      now: t0 + 15_000
    });
    expect(mirrorSwitch.recordedSwitch).toBe(false);
    expect(store.snapshot().switchesDetected).toBe(0);

    // Real switch to a different ID still counts and applies across both mirrors
    const realSwitch = store.recordSubtitlePick({
      clientHash: 'u1',
      imdbId: 'tt2293002',
      season: 1,
      episode: 4,
      lang: 'ara',
      canonicalUrl: otherUrl,
      now: t0 + 30_000
    });
    expect(realSwitch.recordedSwitch).toBe(true);
    expect(store.snapshot().switchesDetected).toBe(1);

    // Second distinct user repeats switch -> score adjustment applies to Wyzie mirror too
    store.rememberVideoHash('u2', 'tt2293002', 1, 4, '1b8b648eb69fe5ed', t0 + 35_000);
    store.recordSubtitlePick({
      clientHash: 'u2',
      imdbId: 'tt2293002',
      season: 1,
      episode: 4,
      lang: 'ara',
      canonicalUrl: stremioUrl,
      now: t0 + 36_000
    });
    store.recordSubtitlePick({
      clientHash: 'u2',
      imdbId: 'tt2293002',
      season: 1,
      episode: 4,
      lang: 'ara',
      canonicalUrl: otherUrl,
      now: t0 + 50_000
    });
    const ctx = buildSyncContextKey('tt2293002', 1, 4, 'ara', '1b8b648eb69fe5ed');
    expect(store.getScoreAdjustment(ctx, wyzieUrl, t0 + 55_000)).toBe(-16);
    expect(store.getScoreAdjustment(ctx, stremioUrl, t0 + 55_000)).toBe(-16);
    expect(store.getScoreAdjustment(ctx, otherUrl, t0 + 55_000)).toBe(12);
  });

  it('does not record /sub picks when upstream fetch fails or sanity check fails', async () => {
    syncFeedback.clearForTests();
    subtitleContentCache.clear();
    const nowSpy = vi.spyOn(Date, 'now');
    const base = 1_800_000_000_000;
    nowSpy.mockReturnValue(base);

    const goodArabic = Array.from(
      { length: 12 },
      (_, i) => `${i + 1}\n00:00:${String(i + 10).padStart(2, '0')},000 --> 00:00:${String(i + 11).padStart(2, '0')},000\nهذا نص تجريبي باللغة العربية لاختبار جودة الترجمة ${i}`
    ).join('\n\n');
    const badScriptEnglish = Array.from(
      { length: 12 },
      (_, i) => `${i + 1}\n00:00:${String(i + 10).padStart(2, '0')},000 --> 00:00:${String(i + 11).padStart(2, '0')},000\nThis is English dialogue line number ${i} for testing`
    ).join('\n\n');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fail-502')) {
        return new Response('boom', { status: 502 });
      }
      if (url.includes('bad-script')) {
        return new Response(badScriptEnglish, { status: 200 });
      }
      return new Response(goodArabic, { status: 200 });
    });

    const app = createApp({ enablePrewarm: false });
    const reqIp = '203.0.113.42';
    // Seed videoHash context via /subtitles/
    await request(app)
      .get('/subtitles/movie/tt0133093/videoHash=abcdef0123456789.json')
      .set('CF-Connecting-IP', reqIp);

    const tokA = encodeProxyToken({ u: 'https://example.com/a.srt', id: 'tt0133093', l: 'ara' });
    const tokFail = encodeProxyToken({ u: 'https://example.com/fail-502.srt', id: 'tt0133093', l: 'ara' });
    const tokBad = encodeProxyToken({ u: 'https://example.com/bad-script.srt', id: 'tt0133093', l: 'ara' });
    const tokC = encodeProxyToken({ u: 'https://example.com/c.srt', id: 'tt0133093', l: 'ara' });

    nowSpy.mockReturnValue(base + 1_000);
    expect((await request(app).get(`/sub/${tokA}.srt`).set('CF-Connecting-IP', reqIp)).status).toBe(200);

    // 502 fetch -> ignored (no switch)
    nowSpy.mockReturnValue(base + 10_000);
    expect((await request(app).get(`/sub/${tokFail}.srt`).set('CF-Connecting-IP', reqIp)).status).toBe(502);
    expect(syncFeedback.snapshot().switchesDetected).toBe(0);

    // Bad sanity (wrong_script) -> ignored (no switch)
    nowSpy.mockReturnValue(base + 20_000);
    expect((await request(app).get(`/sub/${tokBad}.srt`).set('CF-Connecting-IP', reqIp)).status).toBe(200);
    expect(syncFeedback.snapshot().switchesDetected).toBe(0);

    // Valid C -> records clean A -> C switch
    nowSpy.mockReturnValue(base + 30_000);
    expect((await request(app).get(`/sub/${tokC}.srt`).set('CF-Connecting-IP', reqIp)).status).toBe(200);
    expect(syncFeedback.snapshot().switchesDetected).toBe(1);

    vi.restoreAllMocks();
    syncFeedback.clearForTests();
    subtitleContentCache.clear();
  });
});
