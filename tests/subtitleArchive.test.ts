import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PersistentSubtitleCache } from '../src/cache';
import { metrics } from '../src/metrics';
import { fetchAndNormalizeSubtitle } from '../src/providers/fetcher';
import { fetchRawSubtitles } from '../src/providers';
import { SubtitleArchiveStore, subtitleArchive } from '../src/subtitleArchive';

describe('SubtitleArchiveStore (hybrid SQLite index + sha256 blobs)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('deduplicates identical subtitle content across URLs and serves metadata lookup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-arch-'));
    const dbPath = path.join(dir, 'index.db');
    const blobsDir = path.join(dir, 'blobs');
    const store = new SubtitleArchiveStore({ dbPath, blobsDir, enabledInTest: true });
    try {
      const srt = '1\n00:00:01,000 --> 00:00:03,000\nOlá mundo\n';

      // Movies (season/episode undefined -> normalized to -1)
      const r1 = store.recordSubtitle({
        imdbId: 'tt0133093',
        lang: 'pob',
        provider: 'wyzie',
        canonicalUrl: 'wyzie://id/123?format=srt&encoding=UTF-8&lang=pt-br',
        srt,
        cueCount: 1,
        qaOk: true
      });
      expect(r1.stored).toBe(true);
      expect(r1.deduplicated).toBe(false);
      expect(r1.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Second mirror serves byte-identical SRT -> deduplicated to 1 blob!
      const r2 = store.recordSubtitle({
        imdbId: 'tt0133093',
        lang: 'pob',
        provider: 'osv3',
        canonicalUrl: 'https://subs5.strem.io/en/download/file/123',
        srt,
        cueCount: 1,
        qaOk: true
      });
      expect(r2.stored).toBe(true);
      expect(r2.deduplicated).toBe(true);
      expect(r2.sha256).toBe(r1.sha256);

      // Failed QA entry must NOT enter the archive
      const bad = store.recordSubtitle({
        imdbId: 'tt0133093',
        lang: 'pob',
        provider: 'subdl',
        canonicalUrl: 'https://dl.subdl.com/subtitle/bad.zip',
        srt: 'corrupt',
        cueCount: 0,
        qaOk: false
      });
      expect(bad.stored).toBe(false);

      // Series episode lookup
      const ep = store.recordSubtitle({
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        lang: 'eng',
        videoHash: 'abcdef1234567890',
        provider: 'osv3',
        canonicalUrl: 'https://subs5.strem.io/en/download/file/999',
        srt: '1\n00:00:02,000 --> 00:00:04,000\nSay my name\n',
        cueCount: 1,
        qaOk: true
      });
      expect(ep.stored).toBe(true);

      const movieHits = store.findByMedia({ imdbId: 'tt0133093', lang: 'pob' });
      expect(movieHits).toHaveLength(2);
      expect(store.readBlob(movieHits[0].blobSha256)).toBe(srt);

      const epHits = store.findByMedia({ imdbId: 'tt0903747', season: 1, episode: 2, lang: 'eng' });
      expect(epHits).toHaveLength(1);
      expect(epHits[0].videoHash).toBe('abcdef1234567890');

      expect(store.stats()).toMatchObject({
        enabled: true,
        open: true,
        paused: false,
        blobs: 2,
        entries: 3
      });

      // Handoff close/reopen keeps all rows intact
      store.pauseAndClose();
      expect(store.stats().open).toBe(false);
      store.resumeAndOpen();
      expect(store.stats().blobs).toBe(2);
      expect(store.stats().entries).toBe(3);
    } finally {
      store.pauseAndClose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never expires or deletes old shards when diskTtlMs is 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-cold0-'));
    try {
      const c1 = new PersistentSubtitleCache(1000, 10, dir, 0);
      c1.set('sub:test:1:1', '1\n00:00:01,000 --> 00:00:02,000\nPersistent\n');
      c1.flushToDisk(true);
      c1.dispose();

      // Age every .srt.gz file by 2 years
      const oldDate = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000);
      const walk = (d: string) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (full.endsWith('.srt.gz')) fs.utimesSync(full, oldDate, oldDate);
        }
      };
      walk(dir);

      const c2 = new PersistentSubtitleCache(1000, 10, dir, 0);
      expect(c2.get('sub:test:1:1')).toContain('Persistent');
      c2.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves archive:// directly without network and fast-paths exact videoHash searches', async () => {
    const fakeSha = 'a'.repeat(64);
    const srt = '1\n00:00:01,000 --> 00:00:03,000\nFrom local archive\n';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not fetch'));
    vi.spyOn(subtitleArchive, 'readBlob').mockReturnValue(srt);
    vi.spyOn(subtitleArchive, 'findByMedia').mockReturnValue([
      {
        imdbId: 'tt0133093',
        season: null,
        episode: null,
        lang: 'pob',
        videoHash: 'deadbeef12345678',
        provider: 'osv3',
        canonicalUrl: 'https://subs5.strem.io/en/download/file/1',
        blobSha256: fakeSha,
        cueCount: 1,
        createdAt: Date.now()
      }
    ]);

    const before = metrics.prometheusLatencyMetrics();
    const serveMatch = before.match(/rosettasubs_subtitle_archive_serves_total (\d+)/);
    const searchMatch = before.match(/rosettasubs_subtitle_archive_search_hits_total (\d+)/);
    const beforeServes = serveMatch ? Number(serveMatch[1]) : 0;
    const beforeSearchHits = searchMatch ? Number(searchMatch[1]) : 0;

    // 1. Direct archive:// download hits zero network calls
    const served = await fetchAndNormalizeSubtitle({
      u: `archive://${fakeSha}`,
      f: 'srt',
      l: 'pob',
      id: 'tt0133093'
    });
    expect(served).toContain('From local archive');
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Exact videoHash search fast-paths directly to local archive
    const results = await fetchRawSubtitles(
      {
        type: 'movie',
        imdbId: 'tt0133093',
        videoHash: 'deadbeef12345678',
        languages: ['pob']
      },
      {
        languages: ['pob'],
        providers: ['wyzie'],
        aiMode: 'off',
        aiProvider: 'gemini',
        dualSubtitles: false,
        dualSubtitlesNativeLang: 'eng',
        includeHearingImpaired: true,
        proxySubtitles: true
      }
    );
    expect(results).toHaveLength(1);
    expect(results[0].downloadUrl).toBe(`archive://${fakeSha}`);
    expect(results[0].hashMatch).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    const after = metrics.prometheusLatencyMetrics();
    expect(after).toContain(`rosettasubs_subtitle_archive_serves_total ${beforeServes + 1}`);
    expect(after).toContain(
      `rosettasubs_subtitle_archive_search_hits_total ${beforeSearchHits + 1}`
    );
  });

  it('persists skippedByDiskGuard and writeErrors counters across archive reopen', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rosetta-archive-cnt-'));
    const dbPath = path.join(tmpDir, 'index.db');
    const blobsDir = path.join(tmpDir, 'blobs');
    try {
      const store1 = new SubtitleArchiveStore({
        dbPath,
        blobsDir,
        maxDiskRatio: 0.0001,
        enabledInTest: true
      });
      const res = store1.recordSubtitle({
        imdbId: 'tt0133093',
        lang: 'pob',
        provider: 'osv3',
        canonicalUrl: 'https://example.com/guard.srt',
        srt: '1\n00:00:01,000 --> 00:00:02,000\nHello\n',
        cueCount: 1,
        qaOk: true
      });
      expect(res.stored).toBe(false);
      expect(store1.stats().skippedByDiskGuard).toBe(1);
      store1.pauseAndClose();

      const store2 = new SubtitleArchiveStore({
        dbPath,
        blobsDir,
        maxDiskRatio: 0.99,
        enabledInTest: true
      });
      expect(store2.stats().skippedByDiskGuard).toBe(1);
      store2.pauseAndClose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
