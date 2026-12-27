import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  SyncFeedbackStore,
  buildSyncContextKey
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
});
